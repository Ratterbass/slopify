package com.lukasbaxter.slopify.android.features.account

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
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

/** Local, persistent downloads. These remain available without a server connection. */
@Composable
internal fun OfflineMusicScreen() {
    val app = LocalAppModel.current
    val theme = LocalTheme.current
    val state by app.offline.state.collectAsStateWithLifecycle()
    val collections = app.offline.collections()
    DetailScaffold(L("Offline music")) {
        item(key = "offline-summary") {
            Text(L("{n} songs saved on this device", "n" to state.savedTrackIds.size), color = theme.fgSub, modifier = Modifier.padding(horizontal = Spacing.gutter, vertical = 12.dp))
        }
        if (collections.isEmpty()) item(key = "offline-empty") {
            Text(L("Nothing saved for offline listening yet. Open an album, playlist, or track menu and choose Download for offline."), color = theme.fgSub, modifier = Modifier.padding(horizontal = Spacing.gutter, vertical = 20.dp))
        }
        items(collections, key = { it.id }) { collection ->
            val tracks = app.offline.tracks(collection)
            Row(Modifier.fillMaxWidth().padding(horizontal = Spacing.gutter, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Column(Modifier.weight(1f)) {
                    Text(collection.name, color = theme.fg, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(L("{n} songs", "n" to tracks.size), color = theme.fgSub)
                }
                TextButton(onClick = { if (tracks.isNotEmpty()) app.player.play(tracks, context = collection.id) }, enabled = tracks.isNotEmpty()) { Text(L("Play")) }
                TextButton(onClick = { app.offline.removeCollection(collection.id) }) { Text(L("Remove"), color = theme.danger) }
            }
        }
    }
}
