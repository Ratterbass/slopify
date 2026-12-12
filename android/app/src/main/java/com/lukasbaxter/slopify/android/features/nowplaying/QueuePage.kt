package com.lukasbaxter.slopify.android.features.nowplaying

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitLongPressOrCancellation
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import com.lukasbaxter.slopify.android.app.LocalAppModel
import com.lukasbaxter.slopify.android.app.Route
import com.lukasbaxter.slopify.android.core.model.Track
import com.lukasbaxter.slopify.android.design.L
import com.lukasbaxter.slopify.android.design.components.PressFeedback
import com.lukasbaxter.slopify.android.design.components.pressable
import com.lukasbaxter.slopify.android.design.components.rememberTrackMenuBuilder
import kotlin.math.abs
import com.lukasbaxter.slopify.android.design.icons.Icon
import com.lukasbaxter.slopify.android.design.icons.IconView
import com.lukasbaxter.slopify.android.design.image.CoverImage
import com.lukasbaxter.slopify.android.design.image.CoverPlaceholder
import com.lukasbaxter.slopify.android.design.image.CoverShape
import com.lukasbaxter.slopify.android.design.sheets.ContextMenuSheet
import com.lukasbaxter.slopify.android.design.sheets.MenuSheet
import com.lukasbaxter.slopify.android.design.theme.LocalTheme
import com.lukasbaxter.slopify.android.design.theme.Radius
import com.lukasbaxter.slopify.android.design.theme.Shell
import com.lukasbaxter.slopify.android.design.theme.TextStyles
import com.lukasbaxter.slopify.android.player.PlayerState
import kotlinx.coroutines.launch
import kotlin.math.min

private const val QUEUE_ROW_HEIGHT = 64f

/** Rows of a queue section, `pos` = absolute queue index. */
internal data class QueueSections(val nowPlaying: Int?, val queued: IntRange, val context: IntRange, val endOfQueue: Boolean) {
    companion object {
        /** Now playing / Next in queue (the `_queued` run after it) / Next from (at most 80). */
        fun of(p: PlayerState): QueueSections {
            val q = p.queue
            val idx = p.index
            val base = idx + 1
            var split = 0
            while (base + split < p.queuedFlags.size && base + split < q.size && p.queuedFlags[base + split]) split++
            val ctxStart = base + split
            val ctx = if (ctxStart < q.size) ctxStart until min(q.size, ctxStart + 80) else IntRange.EMPTY
            return QueueSections(
                nowPlaying = idx.takeIf { it in q.indices },
                queued = base until base + split,
                context = ctx,
                endOfQueue = split == 0 && ctxStart >= q.size,
            )
        }
    }
}

/**
 * The phone queue page (UI.md 3.3; RightPanel.jsx:43-262, 433-484; ios QueueView.swift). The
 * theme's own tokens (no dark island). Just the list (web v0.1.177: no pinned transport).
 * Reorder by the drag handle; remove from the long-press sheet; swipe down from the header or
 * the list at its top closes it.
 */
@Composable
internal fun QueuePage() {
    val app = LocalAppModel.current
    val theme = LocalTheme.current
    val scope = rememberCoroutineScope()
    val ps = rememberNowPlayingSession()
    val p = ps.player
    val from = rememberNowPlayingFrom(p.context)
    val builder = rememberTrackMenuBuilder { }
    var menu by remember { mutableStateOf<MenuSheet?>(null) }
    // Drag to reorder: absolute queue index lifted, finger travel (dp), target slot.
    var dragFrom by remember { mutableStateOf<Int?>(null) }
    var dragDY by remember { mutableFloatStateOf(0f) }
    var dragTo by remember { mutableStateOf<Int?>(null) }

    fun close() {
        app.nav.setQueueOpen(false)
        app.nav.setNowPlayingOpen(false)
    }

    fun openMenu(t: Track, pos: Int, current: Boolean) {
        menu = NowPlayingMenus(app, builder, scope).queueRow(t, pos, removable = !current)
    }

    Box(
        Modifier.fillMaxSize(),
    ) {
        Column(Modifier.fillMaxSize().background(theme.page)) {
            QueueHeader(from, ::close, Modifier.statusBarsPadding())
            LazyColumn(
                Modifier.fillMaxWidth().weight(1f).navigationBarsPadding(),
                contentPadding = PaddingValues(top = 8.dp, start = 16.dp, end = 16.dp, bottom = 24.dp),
            ) {
                val q = p.queue
                if (q.isEmpty()) {
                    item(key = "empty-queue") {
                        Column(Modifier.fillMaxWidth().padding(vertical = 32.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(L("Add to your queue"), style = TextStyles.bodyBold, color = theme.fg)
                            Text(L("Play an album or playlist, or use “Add to queue” on any song."), style = TextStyles.subLine, color = theme.fgSub, textAlign = TextAlign.Center)
                        }
                    }
                } else {
                    val sections = QueueSections.of(p)
                    fun addRow(pos: Int, current: Boolean) {
                        val track = q[pos]
                        item(key = "queue-$pos-${track.id}") {
                            val lifted = dragFrom == pos
                            val f = dragFrom
                            val to = dragTo
                            val shiftTarget = if (f != null && to != null && !lifted) NowPlayingMath.reorderShift(pos, f, to, QUEUE_ROW_HEIGHT) else 0f
                            val shift by animateFloatAsState(shiftTarget, if (dragFrom == null) snap() else tween(150), label = "shift")
                            QueueRow(
                                track, pos, current,
                                rec = p.recFlags.getOrNull(pos) == true,
                                lifted = lifted,
                                offsetY = if (lifted) dragDY else shift,
                                canMenu = dragFrom == null,
                                onSwipeAction = { remove -> if (remove) app.player.removeFromQueue(pos) else app.player.moveToNext(pos) },
                                onMenu = { openMenu(track, pos, current) },
                                onDragStart = { dragFrom = pos; dragTo = pos; dragDY = 0f },
                                onDrag = { dy ->
                                    dragDY = dy
                                    dragTo = NowPlayingMath.reorderTarget(pos, dy, QUEUE_ROW_HEIGHT, app.player.state.value.index, app.player.state.value.queue.size)
                                },
                                onDragEnd = {
                                    val a = dragFrom
                                    val b = dragTo
                                    if (a != null && b != null && a != b) app.player.moveInQueue(a, b)
                                    dragFrom = null; dragTo = null; dragDY = 0f
                                },
                            )
                        }
                    }

                    var hasSection = false
                    fun section(title: String, action: Pair<String, () -> Unit>? = null) {
                        if (hasSection) item(key = "queue-section-gap-$title") { Spacer(Modifier.height(24.dp)) }
                        hasSection = true
                        item(key = "queue-section-$title") { QueueSectionHeader(title, action) }
                    }

                    sections.nowPlaying?.let { idx -> section(L("Now playing")); addRow(idx, current = true) }
                    if (!sections.queued.isEmpty()) {
                        section(L("Next in queue"), L("Clear queue") to { app.player.clearQueued() })
                        sections.queued.forEach { addRow(it, current = false) }
                    }
                    if (!sections.context.isEmpty()) {
                        section(if (p.context != null) L("Next from: {name}", "name" to from.name) else L("Next up"))
                        sections.context.forEach { addRow(it, current = false) }
                    }
                    if (sections.endOfQueue) {
                        item(key = "queue-end") { Text(L("End of the queue."), Modifier.padding(vertical = 12.dp), style = TextStyles.subLine, color = theme.fgSub) }
                    }
                }
            }
        }
    }
    ContextMenuSheet(menu) { menu = null }
}

// Header (.panel-header)

@Composable
private fun QueueHeader(from: NowPlayingFrom, close: () -> Unit, modifier: Modifier) {
    val theme = LocalTheme.current
    Row(
        modifier.fillMaxWidth().heightIn(min = 56.dp).padding(top = 4.dp, start = 16.dp, end = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        NowPlayingTapTarget(L("Close panel"), onClick = close) { IconView(Icon.ChevronDown, size = 24.dp, tint = theme.fg) }
        Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
            Text(from.kind.uppercase(), style = NowPlayingType.fromKind, color = theme.fg(0.7), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(from.name, style = NowPlayingType.fromName, color = theme.fg, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Spacer(Modifier.size(44.dp))
    }
}

@Composable
private fun QueueSectionHeader(title: String, action: Pair<String, () -> Unit>? = null) {
    val theme = LocalTheme.current
    Row(Modifier.fillMaxWidth().heightIn(min = 32.dp).padding(bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(title, Modifier.weight(1f), style = TextStyles.bodyBold, color = theme.fg, maxLines = 1, overflow = TextOverflow.Ellipsis)
        action?.let { (label, run) ->
            Text(
                label, style = TextStyles.subLine.copy(fontWeight = FontWeight.Bold), color = theme.fg,
                modifier = Modifier.pressable(PressFeedback.Fade, onTap = run).padding(vertical = 8.dp),
            )
        }
    }
}

// Row (.qrow)

@Composable
private fun QueueRow(
    t: Track,
    pos: Int,
    current: Boolean,
    rec: Boolean,
    lifted: Boolean,
    offsetY: Float,
    canMenu: Boolean,
    onMenu: () -> Unit,
    onSwipeAction: (remove: Boolean) -> Unit,
    onDragStart: () -> Unit,
    onDrag: (dy: Float) -> Unit,
    onDragEnd: () -> Unit,
) {
    val app = LocalAppModel.current
    val theme = LocalTheme.current
    val density = LocalDensity.current
    var handle by remember { mutableStateOf<LayoutCoordinates?>(null) }
    var swipeX by remember(pos) { mutableFloatStateOf(0f) }
    var swipeAllowed by remember(pos) { mutableStateOf(false) }
    var swipeDragging by remember(pos) { mutableStateOf(false) }
    val shownSwipeX by animateFloatAsState(
        targetValue = if (swipeDragging) swipeX else 0f,
        animationSpec = spring(dampingRatio = 0.82f, stiffness = 420f),
        label = "queue-swipe",
    )
    val rowShape = RoundedCornerShape(Radius.row)
    Box(
        Modifier.fillMaxWidth().heightIn(min = Shell.trackRow)
            .background(when { swipeX < -8f -> Color(0x332D181C); swipeX > 8f -> Color(0x33215338); else -> Color.Transparent }),
    ) {
        if (swipeX > 8f) Text(L("Play next"), Modifier.align(Alignment.CenterStart).padding(start = 16.dp), color = Color(0xFF52D18A), style = TextStyles.subLine.copy(fontWeight = FontWeight.Bold))
        if (swipeX < -8f) Text(L("Remove"), Modifier.align(Alignment.CenterEnd).padding(end = 16.dp), color = Color(0xFFFF7278), style = TextStyles.subLine.copy(fontWeight = FontWeight.Bold))
        Row(
            Modifier.fillMaxWidth()
                .zIndex(if (lifted) 3f else 0f)
                .graphicsLayer { translationX = shownSwipeX; translationY = offsetY * density.density }
                .then(
                    if (lifted) Modifier.npBleed(8.dp).shadow(12.dp, rowShape, ambientColor = Color.Black, spotColor = Color.Black)
                        .background(theme.sheet, rowShape).padding(horizontal = 8.dp)
                    else Modifier,
                )
                .heightIn(min = Shell.trackRow)
                .pointerInput(pos, current) {
                    detectHorizontalDragGestures(
                        onDragStart = { swipeAllowed = !current && canMenu; swipeDragging = swipeAllowed },
                        onHorizontalDrag = { change, amount ->
                            if (swipeAllowed && canMenu) {
                                change.consume()
                                swipeX = (swipeX + amount).coerceIn(-size.width * 0.55f, size.width * 0.55f)
                            }
                        },
                        onDragEnd = {
                            if (swipeAllowed && NowPlayingMath.queueSwipeCommits(swipeX, size.width.toFloat())) onSwipeAction(swipeX < 0)
                            swipeAllowed = false; swipeDragging = false; swipeX = 0f
                        },
                        onDragCancel = { swipeAllowed = false; swipeDragging = false; swipeX = 0f },
                    )
                }
                .combinedClickable(onClick = {}, onDoubleClick = { if (!lifted) app.player.skipTo(pos) }, onLongClick = if (canMenu) onMenu else null),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
        CoverImage(
            NowPlayingCover.source(t), 48.dp,
            Modifier.size(48.dp),
            shape = CoverShape.Rounded(Radius.art), placeholder = CoverPlaceholder.CardHover,
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(
                Modifier,
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                if (rec) IconView(Icon.SmartPick, size = 12.dp, tint = theme.accentInk)
                Text(t.title, style = TextStyles.rowTitle, color = if (current) theme.accentInk else theme.fg, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            NowPlayingArtistLinks(t, TextStyles.subLine, theme.fgSub, onArtist = null)
        }
        if (!current) {
            val label = L("Drag to reorder")
            Box(
                Modifier.npOutset(end = 12.dp).size(44.dp)
                    .onGloballyPositioned { handle = it }
                    .semantics { contentDescription = label }
                    .pointerInput(pos) {
                        awaitEachGesture {
                            val down = awaitFirstDown(requireUnconsumed = false)
                            val held = awaitLongPressOrCancellation(down.id) ?: return@awaitEachGesture
                            held.consume()
                            val y0 = handle?.takeIf { it.isAttached }?.localToRoot(held.position)?.y ?: held.position.y
                            onDragStart()
                            while (true) {
                                val e = awaitPointerEvent()
                                val c = e.changes.firstOrNull { it.id == down.id } ?: break
                                if (!c.pressed) break
                                c.consume()
                                val y = handle?.takeIf { it.isAttached }?.localToRoot(c.position)?.y ?: c.position.y
                                onDrag((y - y0) / density.density)
                            }
                            onDragEnd()
                        }
                    },
                contentAlignment = Alignment.Center,
            ) { IconView(Icon.Handle, size = 24.dp, tint = theme.fgSub) }
        }
        }
    }
}
