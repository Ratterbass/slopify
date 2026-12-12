package com.lukasbaxter.slopify.android.player

import android.app.PendingIntent
import android.os.Bundle
import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.CommandButton
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionError
import androidx.media3.session.SessionResult
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.MoreExecutors
import com.lukasbaxter.slopify.android.design.L
import com.lukasbaxter.slopify.android.core.api.ApiClient
import com.lukasbaxter.slopify.android.core.api.album
import com.lukasbaxter.slopify.android.core.api.artist
import com.lukasbaxter.slopify.android.core.api.home
import com.lukasbaxter.slopify.android.core.api.playlist
import com.lukasbaxter.slopify.android.core.api.playlists
import com.lukasbaxter.slopify.android.core.api.search
import com.lukasbaxter.slopify.android.core.api.track
import com.lukasbaxter.slopify.android.core.model.Album
import com.lukasbaxter.slopify.android.core.model.Artist
import com.lukasbaxter.slopify.android.core.model.Playlist
import com.lukasbaxter.slopify.android.core.model.Page
import com.lukasbaxter.slopify.android.core.model.SearchResults
import com.lukasbaxter.slopify.android.core.model.Track
import com.google.common.util.concurrent.SettableFuture
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * The media session's home: foreground service (type mediaPlayback) with the playback
 * notification, lock screen controls, Bluetooth / headset buttons and an Android Auto
 * browse root for Android Auto and other MediaLibrary clients. The player it serves is the
 * app's [SessionPlayer]; this service never owns or releases it.
 */
@OptIn(UnstableApi::class)
class PlaybackService : MediaLibraryService() {
    private var session: MediaLibrarySession? = null

    override fun onCreate() {
        super.onCreate()
        val player = PlaybackBridge.sessionPlayer ?: return
        val launch = packageManager.getLaunchIntentForPackage(packageName)?.let {
            PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }
        val b = MediaLibrarySession.Builder(this, player, Callback(player))
        if (launch != null) b.setSessionActivity(launch)
        val s = b.build()
        session = s
        s.setMediaButtonPreferences(buttons(player.liked))
        player.onLiked = { liked -> session?.setMediaButtonPreferences(buttons(liked)) }
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? = session

    override fun onDestroy() {
        PlaybackBridge.sessionPlayer?.onLiked = null
        session?.release()
        session = null
        super.onDestroy()
    }

    private class Callback(private val player: SessionPlayer) : MediaLibrarySession.Callback {
        private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        private val searchCache = mutableMapOf<String, List<MediaItem>>()
        override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult {
            val commands = MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS.buildUpon().add(LIKE).add(UNLIKE).build()
            return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                .setAvailableSessionCommands(commands)
                .setMediaButtonPreferences(buttons(player.liked))
                .build()
        }

        override fun onCustomCommand(
            session: MediaSession, controller: MediaSession.ControllerInfo, customCommand: SessionCommand, args: Bundle,
        ): ListenableFuture<SessionResult> {
            val ok = when (customCommand.customAction) {
                LIKE.customAction -> player.like(true)
                UNLIKE.customAction -> player.like(false)
                else -> false
            }
            return Futures.immediateFuture(SessionResult(if (ok) SessionResult.RESULT_SUCCESS else SessionError.ERROR_NOT_SUPPORTED))
        }

        override fun onGetLibraryRoot(
            session: MediaLibrarySession, browser: MediaSession.ControllerInfo, params: LibraryParams?,
        ): ListenableFuture<LibraryResult<MediaItem>> = Futures.immediateFuture(LibraryResult.ofItem(ROOT, params))

        override fun onGetItem(
            session: MediaLibrarySession, browser: MediaSession.ControllerInfo, mediaId: String,
        ): ListenableFuture<LibraryResult<MediaItem>> = mapFuture(asyncResult {
            if (mediaId == ROOT.mediaId) ROOT else when (mediaId) {
                "recent", "playlists", "albums", "artists" -> folder(mediaId, if (mediaId == "recent") "Recent" else mediaId.replaceFirstChar(Char::uppercase))
                else -> null
            }
        }) { item -> item?.let { LibraryResult.ofItem(it, null) } ?: LibraryResult.ofError(SessionError.ERROR_BAD_VALUE) }

        override fun onGetChildren(
            session: MediaLibrarySession, browser: MediaSession.ControllerInfo, parentId: String, page: Int, pageSize: Int, params: LibraryParams?,
        ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> = mapFuture(asyncResult {
            val api = PlaybackBridge.api ?: return@asyncResult emptyList()
            val size = pageSize.coerceIn(1, 200)
            val from = page.coerceAtLeast(0) * size
            when {
                parentId == ROOT.mediaId -> listOf("recent", "playlists", "albums", "artists").map { id ->
                    folder(id, if (id == "recent") "Recent" else id.replaceFirstChar(Char::uppercase))
                }
                parentId == "recent" -> api.home().topTracks.drop(from).take(size).map { trackItem(api, it) }
                parentId == "albums" -> api.get<Page<Album>>("api/albums", mapOf("limit" to size.toString(), "offset" to from.toString())).items.map { albumItem(api, it) }
                parentId == "artists" -> api.get<Page<Artist>>("api/artists", mapOf("limit" to size.toString(), "offset" to from.toString())).items.map { artistItem(api, it) }
                parentId == "playlists" -> api.playlists().drop(from).take(size).map { playlistItem(api, it) }
                parentId.startsWith("album:") -> api.album(parentId.removePrefix("album:")).tracks.map { trackItem(api, it) }
                parentId.startsWith("artist:") -> api.artist(parentId.removePrefix("artist:")).tracks.map { trackItem(api, it) }
                parentId.startsWith("playlist:") -> api.playlist(parentId.removePrefix("playlist:")).tracks.map { trackItem(api, it) }
                else -> emptyList()
            }
        }) { items -> LibraryResult.ofItemList(ImmutableList.copyOf(items), params) }

        override fun onSearch(
            session: MediaLibrarySession, browser: MediaSession.ControllerInfo, query: String, params: LibraryParams?,
        ): ListenableFuture<LibraryResult<Void>> = asyncResult {
            val items = PlaybackBridge.api?.let { searchItems(it, query) }.orEmpty()
            synchronized(searchCache) { searchCache[query] = items }
            session.notifySearchResultChanged(browser, query, items.size, params)
            LibraryResult.ofVoid(params)
        }

        override fun onGetSearchResult(
            session: MediaLibrarySession, browser: MediaSession.ControllerInfo, query: String, page: Int, pageSize: Int, params: LibraryParams?,
        ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> = mapFuture(asyncResult {
            val size = pageSize.coerceIn(1, 200)
            val api = PlaybackBridge.api ?: return@asyncResult emptyList()
            val results = synchronized(searchCache) { searchCache[query] } ?: searchItems(api, query)
            results.drop(page.coerceAtLeast(0) * size).take(size)
        }) { items -> LibraryResult.ofItemList(ImmutableList.copyOf(items), params) }

        override fun onAddMediaItems(
            mediaSession: MediaSession, controller: MediaSession.ControllerInfo, mediaItems: List<MediaItem>,
        ): ListenableFuture<List<MediaItem>> {
            val future = SettableFuture.create<List<MediaItem>>()
            scope.launch {
                try {
                    val api = PlaybackBridge.api ?: error("Account is not connected")
                    val tracks = mutableListOf<Track>()
                    for (item in mediaItems) {
                        val query = item.requestMetadata.searchQuery?.takeIf { it.isNotBlank() }
                        val resolved = when {
                            item.mediaId.startsWith("track:") -> listOf(api.track(item.mediaId.removePrefix("track:")))
                            item.mediaId.startsWith("album:") -> api.album(item.mediaId.removePrefix("album:")).tracks
                            item.mediaId.startsWith("artist:") -> api.artist(item.mediaId.removePrefix("artist:")).tracks
                            item.mediaId.startsWith("playlist:") -> api.playlist(item.mediaId.removePrefix("playlist:")).tracks
                            query != null -> resolveSearch(api, query)
                            else -> emptyList()
                        }
                        tracks += resolved
                    }
                    // This MediaLibraryService adapts Android Auto into Slopify's
                    // server-managed queue. Returning items as well would ask
                    // Media3 to play a second, service-owned queue in parallel.
                    if (tracks.isNotEmpty()) PlaybackBridge.playTracks?.invoke(tracks, 0)
                    future.set(emptyList())
                } catch (e: Exception) { future.setException(e) }
            }
            return future
        }

        private fun <T> asyncResult(block: suspend () -> T): ListenableFuture<T> {
            val future = SettableFuture.create<T>()
            scope.launch { try { future.set(block()) } catch (e: Exception) { future.setException(e) } }
            return future
        }

        private fun <T, R> mapFuture(future: ListenableFuture<T>, transform: (T) -> R): ListenableFuture<R> =
            Futures.transform(future, com.google.common.base.Function { value -> transform(value) }, MoreExecutors.directExecutor())

        private suspend fun searchItems(api: ApiClient, query: String): List<MediaItem> {
            val result: SearchResults = api.search(query, limit = 200)
            return result.tracks.map { trackItem(api, it) } +
                result.albums.map { albumItem(api, it) } +
                result.artists.map { artistItem(api, it) }
        }

        /** Android Auto/Assistant sends play-from-search as request metadata. */
        private suspend fun resolveSearch(api: ApiClient, query: String): List<Track> {
            val result = api.search(query, limit = 200)
            val q = query.trim().lowercase()
            result.albums.firstOrNull { it.name.trim().lowercase() == q }?.let { return api.album(it.id).tracks }
            result.artists.firstOrNull { it.name.trim().lowercase() == q }?.let { return api.artist(it.id).tracks }
            result.tracks.firstOrNull { it.title.trim().lowercase() == q }?.let { return listOf(it) }
            result.tracks.firstOrNull()?.let { return listOf(it) }
            result.albums.firstOrNull()?.let { return api.album(it.id).tracks }
            result.artists.firstOrNull()?.let { return api.artist(it.id).tracks }
            return emptyList()
        }

        private fun folder(id: String, title: String) = MediaItem.Builder().setMediaId(id)
            .setMediaMetadata(MediaMetadata.Builder().setTitle(title).setIsBrowsable(true).setIsPlayable(false)
                .setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_MIXED).build()).build()

        private fun albumItem(api: ApiClient, album: Album) = browsable(api, "album:${album.id}", album.name, album.artist, album.cover, MediaMetadata.MEDIA_TYPE_ALBUM)
        private fun artistItem(api: ApiClient, artist: Artist) = browsable(api, "artist:${artist.id}", artist.name, null, artist.image, MediaMetadata.MEDIA_TYPE_ARTIST)
        private fun playlistItem(api: ApiClient, playlist: Playlist) = browsable(api, "playlist:${playlist.id}", playlist.name, "${playlist.trackCount ?: 0} songs", playlist.cover, MediaMetadata.MEDIA_TYPE_PLAYLIST)

        private fun browsable(api: ApiClient, id: String, title: String, subtitle: String?, imageId: String?, type: Int) =
            MediaItem.Builder().setMediaId(id).setMediaMetadata(MediaMetadata.Builder().setTitle(title).setArtist(subtitle)
                .setArtworkUri(imageId?.let { Uri.parse(api.url("api/image/$it", mapOf("size" to "320")).toString()) })
                .setIsBrowsable(true).setIsPlayable(true).setMediaType(type).build()).build()

        private fun trackItem(api: ApiClient, track: Track) = MediaItem.Builder().setMediaId("track:${track.id}")
            .setMediaMetadata(MediaMetadata.Builder().setTitle(track.title).setArtist(track.creditLine).setAlbumTitle(track.album)
                .setArtworkUri(track.cover?.let { Uri.parse(api.url("api/image/$it", mapOf("size" to "320")).toString()) })
                .setIsBrowsable(false).setIsPlayable(true).setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC).build()).build()
    }

    companion object {
        private val LIKE = SessionCommand("slopify.like", Bundle.EMPTY)
        private val UNLIKE = SessionCommand("slopify.unlike", Bundle.EMPTY)

        private val ROOT: MediaItem = MediaItem.Builder()
            .setMediaId("root")
            .setMediaMetadata(MediaMetadata.Builder().setIsBrowsable(true).setIsPlayable(false).setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_MIXED).build())
            .build()

        /** The heart, filled when the current song is liked. Hidden with nothing playing. */
        private fun buttons(liked: Boolean?): List<CommandButton> {
            if (liked == null) return emptyList()
            val b = if (liked) {
                CommandButton.Builder(CommandButton.ICON_HEART_FILLED).setDisplayName(L("Remove from Liked Songs")).setSessionCommand(UNLIKE)
            } else {
                CommandButton.Builder(CommandButton.ICON_HEART_UNFILLED).setDisplayName(L("Add to Liked Songs")).setSessionCommand(LIKE)
            }
            return listOf(b.setSlots(CommandButton.SLOT_OVERFLOW).build())
        }
    }
}

/** Hands the app's SessionPlayer to the service the system creates. */
internal object PlaybackBridge {
    @Volatile var sessionPlayer: SessionPlayer? = null
    @Volatile var api: ApiClient? = null
    @Volatile var playTracks: ((List<Track>, Int) -> Unit)? = null
}
