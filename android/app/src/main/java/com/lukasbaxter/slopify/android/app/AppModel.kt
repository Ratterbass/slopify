package com.lukasbaxter.slopify.android.app

import android.content.Context
import android.os.Build
import android.provider.Settings
import com.lukasbaxter.slopify.android.core.auth.Account
import com.lukasbaxter.slopify.android.core.auth.AccountState
import com.lukasbaxter.slopify.android.core.auth.AndroidNetworkMonitor
import com.lukasbaxter.slopify.android.core.auth.NetworkMonitor
import com.lukasbaxter.slopify.android.core.model.Prefs
import com.lukasbaxter.slopify.android.core.session.OkHttpSocket
import com.lukasbaxter.slopify.android.core.session.SessionClient
import com.lukasbaxter.slopify.android.core.session.SocketTransport
import com.lukasbaxter.slopify.android.core.storage.KeyValueStore
import com.lukasbaxter.slopify.android.core.storage.KeystoreSecureStore
import com.lukasbaxter.slopify.android.core.storage.SecureStore
import com.lukasbaxter.slopify.android.core.storage.SharedPrefsStore
import com.lukasbaxter.slopify.android.core.stores.Connectivity
import com.lukasbaxter.slopify.android.core.stores.GenerateEvent
import com.lukasbaxter.slopify.android.core.stores.GeneratePlaylistStore
import com.lukasbaxter.slopify.android.core.stores.LibraryStore
import com.lukasbaxter.slopify.android.core.stores.Likes
import com.lukasbaxter.slopify.android.core.stores.LyricJobStore
import com.lukasbaxter.slopify.android.core.stores.OfflineStore
import com.lukasbaxter.slopify.android.design.Design
import com.lukasbaxter.slopify.android.design.i18n.Localizer
import com.lukasbaxter.slopify.android.design.overlay.ToastCenter
import com.lukasbaxter.slopify.android.design.theme.ThemeStore
import com.lukasbaxter.slopify.android.player.NoopPlayer
import com.lukasbaxter.slopify.android.player.Player
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.io.File
import java.util.concurrent.TimeUnit
import okhttp3.HttpUrl.Companion.toHttpUrl

/**
 * Owns the long-lived objects and wires them together (ios App/AppModel.swift). One per
 * process, created by [SlopifyApplication]; screens get it from `LocalAppModel`.
 */
class AppModel(
    /** App-lifetime scope (Main): work that must outlive a screen. */
    val scope: CoroutineScope,
    secureStore: SecureStore,
    /** Small device-local settings (SharedPreferences in the app). */
    val kv: KeyValueStore,
    network: NetworkMonitor?,
    deviceName: String,
    form: String,
    makeSocket: ((String) -> SocketTransport)? = null,
    val player: Player = NoopPlayer(),
    /** Where the library's per-user local copy lives; null keeps nothing on disk. */
    cacheDir: File? = null,
    offlineDir: File? = null,
) {
    val connectivity = Connectivity(scope, kv)
    val account = Account(secureStore, connectivity, network, scope, deviceName)
    val session = SessionClient(
        scope, kv, deviceName, form,
        makeSocket ?: { url -> OkHttpSocket(account.api.http.newBuilder().readTimeout(0, TimeUnit.MILLISECONDS).build(), url, { account.api.accessToken }, { account.api.proxyHeadersFor(url) }) },
    )
    val likes = Likes()
    val nav = Navigator()
    val lyricJobs = LyricJobStore(scope)
    /** Colours from `prefs.theme`, live (design root). */
    val themeStore = ThemeStore(account, scope)
    /** Your Library's data (playlists, saved albums, followed artists, layout) for every screen. */
    val library = LibraryStore(scope, cacheDir)
    val offline = OfflineStore(offlineDir ?: File(cacheDir ?: File("."), "offline"))
    /** The "Generated playlist (AI)" dialog and its server job (outlives the dialog: Hide). */
    val generate = GeneratePlaylistStore(scope)

    private val libraryChangedFlow = MutableSharedFlow<Prefs?>(extraBufferCapacity = 8)
    /**
     * Playlists / layout changed on another device: re-fetch the library. Carries the socket's
     * prefs patch (so a store can skip its own layout rev), or null.
     */
    val libraryChanged: SharedFlow<Prefs?> = libraryChangedFlow.asSharedFlow()

    private var onlineSyncJob: Job? = null

    init {
        com.lukasbaxter.slopify.android.design.image.ImageLoader.shared.accessAuthorization = {
            runCatching { Triple(account.api.baseUrl.toHttpUrl().newBuilder().encodedPath("/").query(null).fragment(null).build().toString().trimEnd('/'), account.api.accessToken, account.api.proxyHeadersFor(account.api.baseUrl)) }.getOrNull()
        }
        connectivity.onChange = { offline ->
            player.offlineChanged(offline)
            if (!offline) syncOnline()
        }
        account.onBaseChanged = { base -> session.move(base) }
        account.onAccessRestored = { scope.launch { start() } }
        account.onPrefsPatched = { patch -> session.sendPrefs(patch) }
        session.onLike = { id, liked -> likes.remote(id, liked) }
        session.onPrefs = { patch ->
            account.applyRemotePrefs(patch)
            if (patch.containsKey("_libraryLayout") || patch.containsKey("_libraryChanged")) libraryChangedFlow.tryEmit(patch)
        }
        session.onSignedOut = { account.signedOutBySession() }
        library.onLibraryChanged = { libraryChangedHere() }
        scope.launch {
            // The patch's `_libraryLayout` rev lets the store skip its own change coming back.
            libraryChanged.collect { patch -> library.remoteChange((patch?.get("_libraryLayout") as? JsonPrimitive)?.contentOrNull) }
        }
        scope.launch { library.events.collect { ToastCenter.shared.show(it.toastText()) } }
        scope.launch { generate.events.collect { generateDone(it) } }
        likes.attach(account.api)
        player.likes = likes
        player.localFile = offline::file
        player.localNormalizationBaked = offline::normalizationBaked
        player.onOfflinePlay = offline::recordPlay
        player.offlineTracks = {
            offline.collections().flatMap { offline.tracks(it) }.distinctBy { it.id }
        }
        player.offlineContextTracks = { context ->
            offline.collections().firstOrNull { it.id == context }?.let { offline.tracks(it) }.orEmpty()
        }
        player.attach(account, session)
        // Follows sign-in itself: resumes this account's unfinished jobs, forgets them on sign-out.
        lyricJobs.attach(account)
        // Design roots: words follow prefs.language, the pills follow offline and lyric jobs.
        Localizer.shared.follow(account.prefs, scope)
        ToastCenter.shared.follow(connectivity, lyricJobs, scope)
        scope.launch {
            account.state.collect { s ->
                when (s) {
                    AccountState.SignedIn -> start()
                    AccountState.SignedOut -> stop()
                    AccountState.PasswordChange -> Unit
                }
            }
        }
    }

    /** Tell other devices this one changed the library (prefs signal). */
    fun libraryChangedHere() = session.sendPrefs(mapOf("_libraryChanged" to JsonPrimitive(System.currentTimeMillis())))

    /**
     * A generated playlist is ready, or failed after Hide (App.jsx:1785-1805): refresh Your
     * Library, tell the other devices, then open the playlist and / or toast.
     */
    private suspend fun generateDone(e: GenerateEvent) {
        when (e) {
            is GenerateEvent.Failed -> ToastCenter.shared.show(GenerateDone.failedText(e.error))
            is GenerateEvent.Done -> {
                val r = e.result
                library.refreshPlaylists()
                libraryChangedHere()
                val plan = GenerateDone.plan(r, e.hidden, onScreen = nav.state.value.top?.route == Route.Playlist(r.playlistId))
                // The old songs never linger: an open page of it reloads, its kept copy goes.
                if (r.regenerated) library.playlistChanged(r.playlistId)
                if (plan.open) nav.open(Route.Playlist(r.playlistId))
                plan.toast?.let { ToastCenter.shared.show(it) }
            }
        }
    }

    /** Signed in: on launch, after sign-in, and on every foreground. */
    suspend fun start() {
        if (account.state.value != AccountState.SignedIn) return
        if (account.api.token == null) return
        library.attach(account.api, account.user.value?.id)
        // Attach the on-device index before any server request. A cold start with no network
        // must still expose downloaded music immediately, even if the cached token has expired.
        offline.attach(account.saved.value?.main, account.user.value?.id)
        offline.repairFiles()
        player.offlineChanged(connectivity.offline.value)
        syncOnline()
    }

    /** Server work never blocks the first offline render; every retry is scoped to the current account and reachability. */
    private fun syncOnline() {
        if (connectivity.offline.value || account.state.value != AccountState.SignedIn || onlineSyncJob?.isActive == true) return
        onlineSyncJob = scope.launch {
            val token = account.api.token ?: return@launch
            account.activeBase.value?.let { base ->
                session.connect(base, token)
            }
            account.refreshAfterSignIn()
            if (connectivity.offline.value || account.state.value != AccountState.SignedIn) return@launch
            offline.repairFiles()
            offline.resumeDownloads(account.api, account.prefs.value)
            if (connectivity.offline.value) return@launch
            offline.flushPlays(account.api)
            Localizer.shared.refreshServerDefault(account.api)
            likes.refresh()
            // Menus offer playlists without waiting for the Library tab.
            library.attach(account.api, account.user.value?.id)
            library.refresh()
        }
    }

    /** Signed out: nothing of the last account stays in memory (App.jsx `signOut`). */
    fun stop() {
        onlineSyncJob?.cancel(); onlineSyncJob = null
        session.disconnect()
        nav.reset()
        likes.reset()
        generate.reset()
        library.attach(account.api, null)
        offline.attach(null, null)
        connectivity.reset()
    }

    /** The process came to the foreground. */
    fun foreground() {
        session.onForeground()
        scope.launch { start() }
    }

    /** The process went to the background. */
    fun background() = session.onBackground()

    companion object {
        fun create(context: Context, scope: CoroutineScope): AppModel {
            val app = context.applicationContext
            Design.install(app, SharedPrefsStore(app))
            return AppModel(
                scope = scope,
                secureStore = KeystoreSecureStore(app),
                kv = SharedPrefsStore(app),
                network = AndroidNetworkMonitor(app),
                deviceName = deviceName(app),
                form = if (app.resources.configuration.smallestScreenWidthDp >= 600) "tablet" else "phone",
                player = com.lukasbaxter.slopify.android.player.AndroidPlayer.create(app, scope),
                cacheDir = app.cacheDir,
                offlineDir = File(app.filesDir, "offline"),
            )
        }

        /** The name the owner gave the phone, else its model. */
        fun deviceName(context: Context): String =
            Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME)?.takeIf { it.isNotBlank() }
                ?: Build.MODEL

    }
}
