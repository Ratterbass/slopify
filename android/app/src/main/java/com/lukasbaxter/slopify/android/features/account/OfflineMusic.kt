package com.lukasbaxter.slopify.android.features.account

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.clickable
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.lukasbaxter.slopify.android.app.LocalAppModel
import com.lukasbaxter.slopify.android.design.L
import com.lukasbaxter.slopify.android.design.components.DetailScaffold
import com.lukasbaxter.slopify.android.design.theme.LocalTheme
import com.lukasbaxter.slopify.android.design.theme.Spacing
import com.lukasbaxter.slopify.android.core.model.Album
import com.lukasbaxter.slopify.android.core.model.Playlist
import com.lukasbaxter.slopify.android.features.library.LibraryEntry
import com.lukasbaxter.slopify.android.features.library.LibraryListRow
import com.lukasbaxter.slopify.android.features.library.LibraryRowModel
import kotlinx.coroutines.launch

/** Local, persistent downloads. These remain available without a server connection. */
@Composable
internal fun OfflineMusicScreen() {
    val app = LocalAppModel.current
    val theme = LocalTheme.current
    val state by app.offline.state.collectAsStateWithLifecycle()
    val collections = app.offline.collections()
    val context = androidx.compose.ui.platform.LocalContext.current
    var confirmRemoveAll by remember { mutableStateOf(false) }
    val byteCount = android.text.format.Formatter.formatShortFileSize(context, app.offline.downloadedBytes())
    DetailScaffold(L("Offline music")) {
        item(key = "offline-summary") {
            Column(Modifier.fillMaxWidth().padding(horizontal = Spacing.gutter, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(L("{n} songs saved on this device", "n" to state.savedTrackIds.size), color = theme.fg, fontWeight = FontWeight.SemiBold)
                Text(L("Using {size}", "size" to byteCount), color = theme.fgSub)
                state.downloadError?.let { Text(it, color = theme.danger) }
                if (state.pendingPlayCount > 0) Text(
                    L("{n} play reports waiting to sync", "n" to state.pendingPlayCount),
                    color = theme.fgSub,
                )
                state.playSyncError?.let {
                    Text(L("Could not sync play history: {error}", "error" to it), color = theme.danger)
                }
            }
        }
        if (state.downloading != null) item(key = "offline-active") {
            Column(Modifier.fillMaxWidth().padding(horizontal = Spacing.gutter, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(L("Downloading {name}", "name" to (collections.firstOrNull { it.id == state.downloading }?.name ?: "")), color = theme.fg, fontWeight = FontWeight.SemiBold)
                LinearProgressIndicator(
                    progress = { if (state.total > 0) state.completed.toFloat() / state.total else 0f },
                    modifier = Modifier.fillMaxWidth(),
                    color = theme.green,
                )
                Text(L("{done} of {total} songs", "done" to state.completed, "total" to state.total), color = theme.fgSub)
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(onClick = {
                        if (state.paused) app.scope.launch {
                            app.offline.resumeDownloads(app.account.api, app.account.prefs.value)
                        } else app.offline.pauseDownloads()
                    }) { Text(if (state.paused) L("Resume") else L("Pause")) }
                    TextButton(onClick = { app.offline.cancelDownload(state.downloading!!) }) {
                        Text(L("Cancel"), color = theme.danger)
                    }
                }
            }
        }
        if (collections.isEmpty()) item(key = "offline-empty") {
            Text(L("Nothing saved for offline listening yet. Open an album, playlist, or track menu and choose Download for offline."), color = theme.fgSub, modifier = Modifier.padding(horizontal = Spacing.gutter, vertical = 20.dp))
        }
        items(collections, key = { it.id }) { collection ->
            val tracks = app.offline.tracks(collection)
            val albumTrack = tracks.firstOrNull()
            val entry = if (collection.kind == "album") {
                LibraryEntry.of(Album(collection.id, collection.name, albumTrack?.albumArtist.orEmpty(), trackCount = collection.trackIds.size, cover = albumTrack?.cover))
            } else {
                LibraryEntry.of(Playlist(collection.id, collection.name, trackCount = collection.trackIds.size))
            }
            val summary = L("{have} of {total} songs · {size}", "have" to tracks.size, "total" to collection.trackIds.size, "size" to android.text.format.Formatter.formatShortFileSize(context, app.offline.downloadedBytes(collection)))
            Row(Modifier.fillMaxWidth().padding(horizontal = Spacing.gutter), verticalAlignment = Alignment.CenterVertically) {
                androidx.compose.foundation.layout.Box(Modifier.weight(1f).clickable(enabled = tracks.isNotEmpty()) { app.player.play(tracks, context = collection.id) }) {
                    LibraryListRow(LibraryRowModel(entry, summary, pinned = false, downloaded = tracks.size >= collection.trackIds.size))
                }
                TextButton(onClick = { app.offline.removeCollection(collection.id) }) { Text(L("Remove"), color = theme.danger) }
            }
        }
        if (collections.isNotEmpty()) item(key = "offline-remove-all") {
            TextButton(onClick = { confirmRemoveAll = true }, modifier = Modifier.fillMaxWidth().padding(horizontal = Spacing.gutter, vertical = 8.dp)) {
                Text(L("Remove all downloads"), color = theme.danger)
            }
        }
    }
    if (confirmRemoveAll) AlertDialog(
        onDismissRequest = { confirmRemoveAll = false },
        title = { Text(L("Remove all downloads?")) },
        text = { Text(L("This removes all saved music from this device.")) },
        confirmButton = {
            TextButton(onClick = { app.offline.removeAll(); confirmRemoveAll = false }) { Text(L("Remove all"), color = theme.danger) }
        },
        dismissButton = { TextButton(onClick = { confirmRemoveAll = false }) { Text(L("Cancel")) } },
    )
}
