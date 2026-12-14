package com.lukasbaxter.slopify.android.core.auth

import com.lukasbaxter.slopify.android.core.api.ApiClient
import com.lukasbaxter.slopify.android.core.api.changePassword
import com.lukasbaxter.slopify.android.core.api.demoSignIn
import com.lukasbaxter.slopify.android.core.api.healthzOK
import com.lukasbaxter.slopify.android.core.api.healthz
import com.lukasbaxter.slopify.android.core.api.login
import com.lukasbaxter.slopify.android.core.api.logout
import com.lukasbaxter.slopify.android.core.api.exchangeOidc
import com.lukasbaxter.slopify.android.core.api.startNativeOidc
import com.lukasbaxter.slopify.android.core.api.me
import com.lukasbaxter.slopify.android.core.api.patchPrefs
import com.lukasbaxter.slopify.android.core.api.pair
import com.lukasbaxter.slopify.android.core.api.prefs
import com.lukasbaxter.slopify.android.core.api.register
import com.lukasbaxter.slopify.android.core.api.serverAddresses
import com.lukasbaxter.slopify.android.core.attempt
import com.lukasbaxter.slopify.android.core.model.LoginResponse
import com.lukasbaxter.slopify.android.core.model.Prefs
import com.lukasbaxter.slopify.android.core.model.User
import com.lukasbaxter.slopify.android.core.storage.SecureStore
import com.lukasbaxter.slopify.android.core.storage.loadJson
import com.lukasbaxter.slopify.android.core.storage.saveJson
import com.lukasbaxter.slopify.android.core.stores.Connectivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import java.security.MessageDigest
import java.security.SecureRandom
import android.util.Base64

enum class AccountState { SignedOut, PasswordChange, SignedIn }

/**
 * The signed-in account: server addresses, token, user, prefs. Owns the [ApiClient] and moves
 * it between the main and the home address (API.md §4.4) when the network changes.
 *
 * Call from the main thread (the app's scope); flows are safe to read anywhere.
 */
class Account(
    private val store: SecureStore,
    private val connectivity: Connectivity,
    private val network: NetworkMonitor?,
    private val scope: CoroutineScope,
    /** This phone's name for the server's device list (Settings > About > Device name). */
    val deviceName: String,
    val api: ApiClient = ApiClient(UNSET_BASE),
    /** The home proof; tests swap it. */
    private val homeCheck: suspend (home: String, userId: String, keyHex: String) -> Boolean = { home, uid, key ->
        HomeProof.check(api.http, home, uid, key, HOME_PROOF_TIMEOUT)
    },
) {
    /** What is kept between launches (secure storage). Addresses are normalised strings. */
    @Serializable
    data class Saved(
        val main: String,
        val home: String? = null,
        val homeAuto: Boolean = true,
        val homeOff: Boolean = false,
        val token: String,
        val user: User,
        /** Local last-known preferences keep theme and offline UI consistent without a server. */
        val prefs: Prefs = emptyMap(),
        /** `/api/server/addresses` key, for the home proof. */
        val key: String? = null,
        val demo: Boolean = false,
        val cloudflareClientId: String? = null,
        val cloudflareClientSecret: String? = null,
    )

    @Serializable
    private data class ProxyCredential(val clientId: String, val clientSecret: String)

    private val stateFlow = MutableStateFlow(AccountState.SignedOut)
    private val userFlow = MutableStateFlow<User?>(null)
    private val savedFlow = MutableStateFlow<Saved?>(null)
    private val activeBaseFlow = MutableStateFlow<String?>(null)
    private val prefsFlow = MutableStateFlow<Prefs>(emptyMap())
    private val cloudflareAccessRequiredFlow = MutableStateFlow(false)
    private val cloudflareAccessErrorFlow = MutableStateFlow<String?>(null)
    @Volatile private var cloudflareAccessPromptSuppressed = false

    val state: StateFlow<AccountState> = stateFlow.asStateFlow()
    val user: StateFlow<User?> = userFlow.asStateFlow()
    val saved: StateFlow<Saved?> = savedFlow.asStateFlow()
    /** Base the app is using right now (main or home). */
    val activeBase: StateFlow<String?> = activeBaseFlow.asStateFlow()
    /** Shallow prefs object (API.md §16). Unknown keys are kept. */
    val prefs: StateFlow<Prefs> = prefsFlow.asStateFlow()
    val cloudflareAccessRequired: StateFlow<Boolean> = cloudflareAccessRequiredFlow.asStateFlow()
    val cloudflareAccessError: StateFlow<String?> = cloudflareAccessErrorFlow.asStateFlow()

    val onHome: Boolean get() = savedFlow.value?.home != null && activeBaseFlow.value == savedFlow.value?.home

    /** Called after the base URL moves (the session reconnects there). */
    var onBaseChanged: ((String) -> Unit)? = null
    var onAccessRestored: (() -> Unit)? = null
    /** Called after a prefs patch from this device, to relay it on the socket. */
    var onPrefsPatched: ((Prefs) -> Unit)? = null

    private val choosing = Mutex()

    init {
        api.onUnauthorized = { clear() }
        api.onAccessRequired = { requestCloudflareAccessPrompt() }
        api.onPasswordChangeRequired = { stateFlow.value = AccountState.PasswordChange }
        store.loadJson(STORE_KEY, Saved.serializer())?.let { s ->
            savedFlow.value = s; userFlow.value = s.user
            prefsFlow.value = s.prefs
            api.baseUrl = s.main; api.token = s.token; activeBaseFlow.value = s.main
            applyProxyHeaders(s)
            stateFlow.value = if (s.user.mustChangePassword == true) AccountState.PasswordChange else AccountState.SignedIn
        }
        store.loadJson(accessStoreKey(api.baseUrl), CloudflareManagedOAuth.Stored.serializer())?.tokens?.let {
            api.accessToken = it.accessToken
        }
        api.refreshAccess = { refreshCloudflareAccess() }
        api.onReachability = { connectivity.note(it) }
        connectivity.onManualChanged = { enabled ->
            if (!enabled) scope.launch { chooseAddress() }
        }
        connectivity.healthCheck = { timeout ->
            activeBaseFlow.value?.let { base ->
                val probe = ApiClient(base, token = api.token, http = api.http, accessToken = api.accessToken)
                probe.proxyHeaders = api.proxyHeaders
                probe.proxyHeaderOrigin = api.proxyHeaderOrigin
                probe.onAccessRequired = { requestCloudflareAccessPrompt() }
                probe.refreshAccess = {
                    val refreshed = refreshCloudflareAccess()
                    if (refreshed) probe.accessToken = api.accessToken
                    refreshed
                }
                probe.healthzOK(timeout)
            } ?: false
        }
        network?.let { n ->
            scope.launch {
                n.path.filterNotNull().collect { p ->
                    if (!connectivity.manual.value) chooseAddress()
                    connectivity.pathChanged(p.satisfied)
                }
            }
        }
    }

    fun setCloudflareServiceToken(clientId: String, clientSecret: String) {
        val s = savedFlow.value ?: return
        val id = clientId.trim().ifEmpty { null }
        val secret = clientSecret.trim().ifEmpty { null }
        val proxyKey = proxyStoreKey(s.main)
        if (id.isNullOrBlank() || secret.isNullOrBlank()) store.delete(proxyKey)
        else store.saveJson(proxyKey, ProxyCredential.serializer(), ProxyCredential(id, secret))
        val updated = s.copy(cloudflareClientId = id, cloudflareClientSecret = secret)
        savedFlow.value = updated
        persist(updated)
        applyProxyHeaders(updated)
        cloudflareAccessPromptSuppressed = false
        cloudflareAccessRequiredFlow.value = false
    }

    private fun applyProxyHeaders(saved: Saved) {
        api.proxyHeaderOrigin = runCatching { Address.origin(saved.main) }.getOrNull()
        val credential = store.loadJson(proxyStoreKey(saved.main), ProxyCredential.serializer())
            ?: if (!saved.cloudflareClientId.isNullOrBlank() && !saved.cloudflareClientSecret.isNullOrBlank()) ProxyCredential(saved.cloudflareClientId, saved.cloudflareClientSecret) else null
        if (credential != null && store.load(proxyStoreKey(saved.main)) == null) store.saveJson(proxyStoreKey(saved.main), ProxyCredential.serializer(), credential)
        api.proxyHeaders = credential?.let { mapOf("CF-Access-Client-Id" to it.clientId, "CF-Access-Client-Secret" to it.clientSecret) } ?: emptyMap()
    }

    private fun useProxyHeaders(base: String) {
        val origin = runCatching { Address.origin(base) }.getOrNull()
        api.proxyHeaderOrigin = origin
        val credential = store.loadJson(proxyStoreKey(base), ProxyCredential.serializer())
        api.proxyHeaders = credential?.let { mapOf("CF-Access-Client-Id" to it.clientId, "CF-Access-Client-Secret" to it.clientSecret) } ?: emptyMap()
    }

    private fun proxyStoreKey(base: String) = "cloudflare.service.${Address.origin(base)}"

    // Sign in / out

    /** Finds a Slopify server at what the user typed: every scheme guess probed in parallel. */
    suspend fun findServer(typed: String, timeout: Double = MAIN_PROBE_TIMEOUT): String? =
        findServer(typed, timeout) { url, t ->
            val probe = ApiClient(url, http = api.http)
            val credential = store.loadJson(proxyStoreKey(url), ProxyCredential.serializer())
            if (credential != null) {
                probe.proxyHeaderOrigin = Address.origin(url)
                probe.proxyHeaders = mapOf("CF-Access-Client-Id" to credential.clientId, "CF-Access-Client-Secret" to credential.clientSecret)
            }
            probe.healthzOK(t)
        }

    /**
     * Signs in through `base`. `main` is the address to keep as the server address when it
     * differs from `base` (set up at home: only the home address answered); `base` is then
     * kept as the home address.
     */
    suspend fun signIn(base: String, main: String? = null, username: String, password: String) {
        useProxyHeaders(base)
        api.baseUrl = base; api.token = null
        val r = api.login(username, password, deviceName)
        adopt(r, base, main ?: base)
    }

    suspend fun pair(base: String, main: String? = null, code: String) {
        useProxyHeaders(base)
        api.baseUrl = base; api.token = null
        val r = api.pair(code, deviceName)
        adopt(r, base, main ?: base)
    }

    suspend fun startOidc(base: String): String {
        val verifier = ByteArray(32).also { SecureRandom().nextBytes(it) }.base64Url()
        val challenge = MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.UTF_8)).base64Url()
        useProxyHeaders(base)
        val client = ApiClient(base, http = api.http, accessToken = api.accessToken)
        client.proxyHeaderOrigin = api.proxyHeaderOrigin; client.proxyHeaders = api.proxyHeaders
        val url = client.startNativeOidc("Slopify · $deviceName", challenge)
        store.save("oidc.pending", "$base\n$verifier")
        return url
    }

    suspend fun startCloudflareAccess(base: String): String = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
        val started = CloudflareManagedOAuth.start(base, api.http)
        store.saveJson(accessStoreKey(base), CloudflareManagedOAuth.Stored.serializer(), CloudflareManagedOAuth.Stored(started.pending))
        started.authorizationUrl
    }

    fun useCloudflareAccess(base: String) {
        api.accessToken = store.loadJson(accessStoreKey(base), CloudflareManagedOAuth.Stored.serializer())?.tokens?.accessToken
    }

    private fun requestCloudflareAccessPrompt() {
        if (!cloudflareAccessPromptSuppressed) cloudflareAccessRequiredFlow.value = true
    }
    fun dismissCloudflareAccessPrompt() {
        cloudflareAccessPromptSuppressed = true
        cloudflareAccessRequiredFlow.value = false
    }
    suspend fun acceptCloudflareAccessCookies(cookieHeader: String, base: String): Boolean {
        val allowed = setOf("CF_Authorization", "CF_Binding", "CF_AppSession", "CF_Session", "CF_Device", "cf_clearance")
        val filtered = cookieHeader.split(';').map(String::trim).filter { part ->
            val name = part.substringBefore('=', "")
            name in allowed && part.contains('=')
        }.joinToString("; ")
        if (filtered.isBlank()) throw IllegalStateException("Cloudflare did not provide an Access session cookie for this server.")
        api.accessCookieOrigin = runCatching { Address.origin(base) }.getOrNull()
            ?: throw IllegalArgumentException("The configured server address is invalid.")
        api.accessCookieHeader = filtered
        val probe = ApiClient(base, http = api.http).apply {
            accessCookieOrigin = api.accessCookieOrigin
            accessCookieHeader = filtered
        }
        if (runCatching { probe.healthz() }.getOrDefault(false).not()) {
            api.accessCookieHeader = null; api.accessCookieOrigin = null
            throw IllegalStateException("Cloudflare sign-in did not unlock the Slopify server. Check that you completed the Access login and try again.")
        }
        cloudflareAccessRequiredFlow.value = false
        cloudflareAccessErrorFlow.value = null
        cloudflareAccessPromptSuppressed = false
        onAccessRestored?.invoke()
        return true
    }
    fun dismissCloudflareAccessError() { cloudflareAccessErrorFlow.value = null }
    fun retryCloudflareAccessLogin() {
        cloudflareAccessErrorFlow.value = null
        cloudflareAccessPromptSuppressed = false
        cloudflareAccessRequiredFlow.value = true
    }
    fun reportCloudflareAccessError(error: Throwable) {
        cloudflareAccessPromptSuppressed = true
        cloudflareAccessRequiredFlow.value = false
        cloudflareAccessErrorFlow.value = error.message?.takeIf(String::isNotBlank)
            ?: "Cloudflare Access sign-in did not complete. Please try again."
    }

    suspend fun completeCloudflareAccess(callback: String, base: String) = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
        val saved = store.loadJson(accessStoreKey(base), CloudflareManagedOAuth.Stored.serializer())
            ?: throw IllegalStateException("Start Cloudflare Access sign-in again.")
        val tokens = CloudflareManagedOAuth.complete(callback, saved.pending, api.http)
        store.saveJson(accessStoreKey(base), CloudflareManagedOAuth.Stored.serializer(), CloudflareManagedOAuth.Stored(saved.pending, tokens))
        api.accessToken = tokens.accessToken
        cloudflareAccessRequiredFlow.value = false
        cloudflareAccessErrorFlow.value = null
        cloudflareAccessPromptSuppressed = false
    }

    private suspend fun refreshCloudflareAccess(): Boolean = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
        val base = api.baseUrl
        val key = accessStoreKey(base)
        val saved = store.loadJson(key, CloudflareManagedOAuth.Stored.serializer()) ?: return@withContext false
        val refresh = saved.tokens?.refreshToken ?: return@withContext false
        runCatching {
            val tokens = CloudflareManagedOAuth.refresh(saved.pending, refresh, api.http).let {
                if (it.refreshToken == null) it.copy(refreshToken = refresh) else it
            }
            store.saveJson(key, CloudflareManagedOAuth.Stored.serializer(), CloudflareManagedOAuth.Stored(saved.pending, tokens))
            api.accessToken = tokens.accessToken
            true
        }.getOrDefault(false)
    }

    private fun accessStoreKey(base: String): String = "cloudflare.access.${java.net.URI(base).let { "${it.scheme}://${it.authority}" }}"

    suspend fun completeOidc(ticket: String, base: String, main: String? = null) {
        val pending = store.load("oidc.pending")?.split('\n', limit = 2)
        val proof = pending?.takeIf { it.size == 2 && it[0] == base }?.get(1)
        useProxyHeaders(base)
        api.baseUrl = base; api.token = null
        adopt(api.exchangeOidc(ticket, proof), base, main ?: base)
        if (proof != null) store.delete("oidc.pending")
    }

    private fun ByteArray.base64Url(): String = Base64.encodeToString(this, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)

    /** Invite sign-up, then the normal sign-in so the token carries this device's name. */
    suspend fun register(base: String, main: String? = null, invite: String, username: String, password: String) {
        useProxyHeaders(base)
        val client = ApiClient(base, http = api.http, accessToken = api.accessToken)
        client.proxyHeaderOrigin = api.proxyHeaderOrigin; client.proxyHeaders = api.proxyHeaders
        client.register(invite, username, password)
        signIn(base, main, username, password)
    }

    /** Demo servers hand out a guest; false on a normal server. */
    suspend fun tryDemo(base: String): Boolean {
        useProxyHeaders(base)
        api.baseUrl = base
        val r = attempt { api.demoSignIn(deviceName) } ?: return false
        adopt(r, base, base); return true
    }

    private fun adopt(r: LoginResponse, base: String, main: String) {
        val viaHome = Address.origin(main) != Address.origin(base) || Address.path(main) != Address.path(base)
        val credential = store.loadJson(proxyStoreKey(main), ProxyCredential.serializer())
        val s = Saved(main = main, home = if (viaHome) base else null, homeAuto = !viaHome, token = r.token, user = r.user, demo = r.demo ?: false,
            cloudflareClientId = credential?.clientId, cloudflareClientSecret = credential?.clientSecret)
        savedFlow.value = s; userFlow.value = r.user; api.token = r.token; activeBaseFlow.value = base
        applyProxyHeaders(s)
        persist(s)
        stateFlow.value = if (r.user.mustChangePassword == true) AccountState.PasswordChange else AccountState.SignedIn
        scope.launch { refreshAfterSignIn() }
    }

    suspend fun changePassword(current: String?, new: String) {
        api.changePassword(current, new)
        userFlow.update { it?.copy(mustChangePassword = false) }
        savedFlow.value?.let { s -> s.copy(user = s.user.copy(mustChangePassword = false)).also { savedFlow.value = it; persist(it) } }
        stateFlow.value = AccountState.SignedIn
        refreshAfterSignIn()
    }

    /**
     * Web App.jsx `logOut`: the session goes at once; the logout call runs on its own
     * (offline it would otherwise hold the button for the whole request timeout).
     */
    fun signOut() {
        val ending = ApiClient(api.baseUrl, api.token, api.http)
        clear()
        scope.launch { attempt { ending.logout() } }
    }

    /** The socket said the token is dead (4003). */
    fun signedOutBySession() = clear()

    private fun clear() {
        store.delete(STORE_KEY)
        api.accessCookieHeader = null; api.accessCookieOrigin = null
        savedFlow.value = null; userFlow.value = null; prefsFlow.value = emptyMap(); api.token = null
        stateFlow.value = AccountState.SignedOut
    }

    /** On launch and foreground: check the token, refresh addresses + prefs, re-choose the address. */
    suspend fun refreshAfterSignIn() {
        if (stateFlow.value == AccountState.SignedOut) return
        attempt { api.me() }?.let { me ->
            userFlow.value = me
            savedFlow.value?.let { s -> s.copy(user = me).also { savedFlow.value = it; persist(it) } }
        }
        if (stateFlow.value != AccountState.SignedIn) return
        val a = attempt { api.serverAddresses() }
        val s0 = savedFlow.value
        if (a != null && s0 != null) {
            var s = s0.copy(key = a.key)
            val lan = a.lan?.let { Address.normalise(it) }
            if (s.homeAuto && !s.homeOff && lan != null && Address.origin(lan) != Address.origin(s.main)) s = s.copy(home = lan)
            savedFlow.value = s; persist(s)
        }
        attempt { api.prefs() }?.let { prefsFlow.value = it; persistPrefs() }
        chooseAddress()
    }

    // Home / main

    /** `url` null + `off` false = automatic (the server's LAN address). */
    fun setHome(url: String?, off: Boolean) {
        val s = savedFlow.value ?: return
        val next = s.copy(home = url, homeAuto = url == null && !off, homeOff = off)
        savedFlow.value = next; persist(next)
        scope.launch { chooseAddress() }
    }

    /** API.md §4.4: use home when it proves itself, else main. */
    suspend fun chooseAddress() = choosing.withLock {
        val s = savedFlow.value ?: return@withLock
        if (stateFlow.value != AccountState.SignedIn) return@withLock
        var target = s.main
        val home = s.home
        val key = s.key
        if (!s.homeOff && home != null && key != null) {
            val cellularOnly = network?.path?.value?.cellularOnly == true
            if (!(cellularOnly && Address.isLanOnly(home)) && homeCheck(home, s.user.id, key)) target = home
        }
        if (target != activeBaseFlow.value) {
            activeBaseFlow.value = target; api.baseUrl = target
            savedFlow.value?.let(::applyProxyHeaders)
            useCloudflareAccess(target)
            onBaseChanged?.invoke(target)
        }
    }

    // Prefs

    fun pref(key: String): JsonElement? = prefsFlow.value[key]

    /** Shallow patch: top-level keys replace; nested objects go whole (API.md §16). Failures dropped. */
    suspend fun patchPrefs(patch: Prefs) {
        attempt { patchPrefsThrowing(patch) }
    }

    /**
     * Shown and relayed at once; the server's error comes back (the local value stays, as on
     * the web, which toasts 'Could not save settings: {error}').
     */
    suspend fun patchPrefsThrowing(patch: Prefs) {
        prefsFlow.update { it + patch }
        persistPrefs()
        onPrefsPatched?.invoke(patch)
        prefsFlow.value = api.patchPrefs(patch)
        persistPrefs()
    }

    /** A patch from another device (socket `prefs`). Keys starting with `_` are signals, not prefs. */
    fun applyRemotePrefs(patch: Prefs) {
        prefsFlow.update { it + patch.filterKeys { k -> !k.startsWith("_") } }
        persistPrefs()
    }

    private fun persistPrefs() {
        savedFlow.value?.let { s -> s.copy(prefs = prefsFlow.value).also { savedFlow.value = it; persist(it) } }
    }

    private fun persist(s: Saved) = store.saveJson(STORE_KEY, Saved.serializer(), s)

    companion object {
        private const val STORE_KEY = "account"
        /** Never resolves (RFC 2606): the client's base before anyone signs in. */
        const val UNSET_BASE = "http://unset.invalid"
        /** UI.md 2.12: 6 s for the main address, 3 s for home. */
        const val MAIN_PROBE_TIMEOUT = 6.0
        const val HOME_PROBE_TIMEOUT = 3.0
        /** Runs on every network change. */
        const val HOME_PROOF_TIMEOUT = 1.5

        /** Every candidate of `typed` probed in parallel; the first in guess order that answers wins. */
        suspend fun findServer(typed: String, timeout: Double, probe: suspend (String, Double) -> Boolean): String? {
            val tries = Address.candidates(typed)
            if (tries.isEmpty()) return null
            val ok = coroutineScope { tries.map { async { probe(it, timeout) } }.awaitAll() }
            return tries.indices.firstOrNull { ok[it] }?.let { tries[it] }
        }
    }
}
