package com.lukasbaxter.slopify.android.features.signin

import com.lukasbaxter.slopify.android.core.api.ApiClient
import com.lukasbaxter.slopify.android.core.api.healthzOK
import com.lukasbaxter.slopify.android.core.api.passwordLoginEnabled
import com.lukasbaxter.slopify.android.core.api.oidcConfig
import com.lukasbaxter.slopify.android.core.auth.Account

/** The real backend: `Account` for sign-in state, throwaway `ApiClient`s for probes. */
internal class SignInAccountBackend(private val account: Account) : SignInBackend {
    @Volatile private var accessRequired = false
    override suspend fun probe(url: String, timeout: Double): Boolean {
        account.useCloudflareAccess(url)
        return client(url).also { it.onAccessRequired = { accessRequired = true } }.healthzOK(timeout)
    }

    override fun cloudflareAccessRequired(base: String): Boolean = accessRequired
    override fun cloudflareAccessCompleted() { accessRequired = false }
    override suspend fun startCloudflareAccess(base: String): String = account.startCloudflareAccess(base)
    override suspend fun completeCloudflareAccess(callback: String, base: String) = account.completeCloudflareAccess(callback, base)
    override suspend fun acceptCloudflareAccessCookies(cookieHeader: String, base: String) {
        account.acceptCloudflareAccessCookies(cookieHeader, base)
    }

    override suspend fun tryDemo(base: String): Boolean = account.tryDemo(base)

    override suspend fun signIn(base: String, main: String?, username: String, password: String) =
        account.signIn(base, main, username, password)

    override suspend fun pair(base: String, main: String?, code: String) = account.pair(base, main, code)
    override suspend fun passwordLoginEnabled(base: String): Boolean = runCatching { client(base).passwordLoginEnabled() }.getOrDefault(true)
    override suspend fun oidcConfig(base: String): Pair<Boolean, String?> = runCatching {
        client(base).oidcConfig().let { it.enabled to it.providerName }
    }.getOrDefault(false to null)
    override suspend fun startOidc(base: String): String = account.startOidc(base)
    override suspend fun completeOidc(ticket: String, base: String, main: String?) = account.completeOidc(ticket, base, main)

    /** Web Login: register, then the normal sign-in (so the token carries this device's name). */
    override suspend fun register(base: String, main: String?, invite: String, username: String, password: String) =
        account.register(base, main, invite, username, password)

    override suspend fun changePassword(new: String) = account.changePassword(null, new)

    override fun setHome(url: String) = account.setHome(url, off = false)

    private fun client(base: String) = ApiClient(base, http = account.api.http, accessToken = account.api.accessToken).also {
        it.accessCookieHeader = account.api.accessCookieHeader
        it.accessCookieOrigin = account.api.accessCookieOrigin
        it.proxyHeaders = account.api.proxyHeaders
        it.proxyHeaderOrigin = account.api.proxyHeaderOrigin
    }
}
