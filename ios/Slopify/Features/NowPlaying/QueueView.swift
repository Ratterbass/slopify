import SwiftUI
import UIKit

/// The phone queue page (UI.md 3.3; RightPanel.jsx:43-262, 433-484). Uses the theme's own
/// tokens (no dark island). Just the list (web v0.1.177: no pinned transport). Reorder by the drag
/// handle; remove from the long-press sheet; swipe down closes it (from the header, or the list at its top).
struct QueueView: View {
    @Environment(AppModel.self) private var app
    @Environment(Player.self) private var player
    @Environment(SessionClient.self) private var session
    @Environment(Navigator.self) private var nav
    @Environment(Likes.self) private var likes
    @Environment(Account.self) private var account
    @Environment(\.theme) private var theme
    @Environment(\.apiClient) private var envApi

    @State private var from: NowPlayingFrom = .fallback
    @State private var menu: MenuSheet?
    // Drag to reorder: absolute queue index lifted, finger travel, target slot.
    @State private var dragFrom: Int?
    @State private var dragDY: CGFloat = 0
    @State private var dragTo: Int?

    private let rowHeight: CGFloat = 64
    private var api: APIClient { envApi ?? account.api }

    // Swipe down to close (web v0.1.177): from the header, or the list at its top.
    @State private var drag: CGFloat = 0

    var body: some View {
        GeometryReader { g in
            VStack(spacing: 0) {
                header
                ScrollView {
                    VStack(alignment: .leading, spacing: 24) { sections }
                    // The list is the whole page now: no space kept for a transport (.panel-body 8 16 24).
                    .padding(.top, 8)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 24)
                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                }
            }
            .frame(width: g.size.width, height: g.size.height)
            .background(theme.page.ignoresSafeArea())
            .offset(y: drag)
            // A reorder drag has lifted its row by the time this may begin (its gesture starts at 0 pt).
            .swipeToDismiss(offset: $drag, distance: Gestures.nowPlayingDismissDistance, rubberBand: false,
                            canBegin: { _ in menu == nil && dragFrom == nil }) {
                SwipeDismiss.slideOut($drag, to: g.size.height + g.safeAreaInsets.top + g.safeAreaInsets.bottom) { close() }
            }
        }
        .presentationBackground(.clear)
        .contextMenuSheet($menu)
        .task(id: player.context) { from = NowPlayingFrom.immediate(player.context) ?? from; from = await NowPlayingFrom.resolve(player.context, api: api) }
    }

    // MARK: Header (.panel-header)

    private var header: some View {
        HStack(spacing: 0) {
            Button { close() } label: {
                IconView(.chevronDown, size: 24).foregroundStyle(theme.fg).frame(width: 44, height: 44)
            }
            .buttonStyle(.pressFade)
            .accessibilityLabel(L("Close panel"))
            VStack(spacing: 0) {
                Text(from.kind.uppercased()).font(.system(size: 11, weight: .medium)).tracking(0.88).foregroundStyle(theme.fg(0.7))
                Text(from.name).font(.system(size: 13, weight: .bold)).foregroundStyle(theme.fg)
            }
            .lineLimit(1)
            .frame(minWidth: 0, maxWidth: .infinity)
            Color.clear.frame(width: 44, height: 44)
        }
        .padding(.top, 4)
        .padding(.horizontal, 16)
        .frame(minHeight: 56)
    }


    /// The web unmounts now playing as the queue opens, so closing the queue lands on the page.
    private func close() {
        nav.queueOpen = false
        nav.nowPlayingOpen = false
    }

    // MARK: Sections

    @ViewBuilder
    private var sections: some View {
        let q = player.queue, idx = player.index
        if q.isEmpty {
            VStack(spacing: 8) {
                Text(L("Add to your queue")).font(.system(size: 16, weight: .bold)).foregroundStyle(theme.fg)
                Text(L("Play an album or playlist, or use “Add to queue” on any song.")).font(.system(size: 13)).foregroundStyle(theme.fgSub)
                    .multilineTextAlignment(.center)
            }
            .frame(minWidth: 0, maxWidth: .infinity)
            .padding(.vertical, 32)
        } else {
            let base = idx + 1
            let split = queuedRun(from: base)
            if q.indices.contains(idx) {
                section(L("Now playing")) {
                    row(q[idx], pos: idx, current: true)
                }
            }
            if split > 0 {
                section(L("Next in queue"), action: (L("Clear queue"), { player.clearQueued() })) {
                    ForEach(base..<(base + split), id: \.self) { i in row(q[i], pos: i, current: false) }
                }
            }
            let ctxStart = base + split
            if ctxStart < q.count {
                section(player.context != nil ? L("Next from: {name}", ["name": from.name]) : L("Next up")) {
                    ForEach(ctxStart..<min(q.count, ctxStart + 80), id: \.self) { i in row(q[i], pos: i, current: false) }
                }
            }
            if split == 0 && ctxStart >= q.count {
                Text(L("End of the queue.")).font(.system(size: 13)).foregroundStyle(theme.fgSub).padding(.vertical, 12)
            }
        }
    }

    private func queuedRun(from base: Int) -> Int {
        let flags = player.queuedFlags
        var n = 0
        while base + n < flags.count, flags[base + n] { n += 1 }
        return n
    }

    private func section<C: View>(_ title: String, action: (String, () -> Void)? = nil, @ViewBuilder rows: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(title).font(.system(size: 16, weight: .bold)).foregroundStyle(theme.fg).lineLimit(1)
                Spacer()
                if let action {
                    Button(action.0, action: action.1)
                        .font(.system(size: 13, weight: .bold)).foregroundStyle(theme.fg)
                        .padding(.vertical, 8)
                        .buttonStyle(.pressFade)
                }
            }
            .frame(minHeight: 32)
            .padding(.bottom, 4)
            rows()
        }
    }

    // MARK: Row (.qrow)

    /// Smart-shuffle picks (`_rec`). Only the local queue knows them.
    private func isRec(_ pos: Int) -> Bool { player.recFlags.indices.contains(pos) && player.recFlags[pos] }

    private func row(_ t: Track, pos: Int, current: Bool) -> some View {
        let lifted = dragFrom == pos
        let shift: CGFloat = {
            guard let f = dragFrom, let to = dragTo, !lifted else { return 0 }
            return NowPlayingMath.reorderShift(row: pos, from: f, to: to, rowHeight: rowHeight)
        }()
        return HStack(spacing: 12) {
            CoverImage(NowPlayingCover.source(t), size: 48, shape: .rounded(Radius.art), placeholder: .cardHover)
                .frame(width: 48, height: 48)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    if isRec(pos) { IconView(.smartPick, size: 12).foregroundStyle(theme.accentInk) }
                    Text(t.title).font(.system(size: 16)).foregroundStyle(current ? theme.accentInk : theme.fg).lineLimit(1)
                }
                .contentShape(Rectangle())
                NowPlayingArtistLinks(track: t, interactive: false) { _ in }
                    .font(.system(size: 13)).foregroundStyle(theme.fgSub)
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
            if !current {
                IconView(.handle, size: 24).foregroundStyle(theme.fgSub)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
                    .padding(.trailing, -12)
                    .gesture(reorderGesture(pos))
                    .accessibilityLabel(L("Drag to reorder"))
            }
        }
        .frame(minHeight: rowHeight)
        .padding(.horizontal, lifted ? 8 : 0)
        .background {
            if lifted {
                RoundedRectangle(cornerRadius: Radius.row).fill(theme.sheet)
                    .shadow(color: .black.opacity(0.5), radius: 12, y: 8)
            }
        }
        .padding(.horizontal, lifted ? -8 : 0)
        .offset(y: lifted ? dragDY : shift)
        .animation(lifted ? nil : .easeOut(duration: 0.15), value: shift)
        .zIndex(lifted ? 3 : 0)
        .onLongPressMenu { if dragFrom == nil { openMenu(t, pos: pos, current: current) } }
        .onTapGesture(count: 2) { if dragFrom == nil { player.skip(to: pos) } }
        .modifier(QueueSwipeActions(enabled: !current && dragFrom == nil, remove: { player.removeFromQueue(at: pos) }, playNext: { player.moveToNext(at: pos) }))
    }

    private func reorderGesture(_ pos: Int) -> some Gesture {
        DragGesture(minimumDistance: 12, coordinateSpace: .global)
            .onChanged { v in
                guard abs(v.translation.height) > abs(v.translation.width) else { return }
                if dragFrom == nil { dragFrom = pos; dragTo = pos }
                guard dragFrom == pos else { return }
                dragDY = v.translation.height
                dragTo = NowPlayingMath.reorderTarget(from: pos, dy: v.translation.height, rowHeight: rowHeight,
                                                     current: player.index, count: player.queue.count)
            }
            .onEnded { _ in
                guard dragFrom == pos else { return }
                if let f = dragFrom, let to = dragTo, f != to { player.moveInQueue(from: f, to: to) }
                var t = Transaction(); t.disablesAnimations = true
                withTransaction(t) { dragFrom = nil; dragTo = nil; dragDY = 0 }
            }
    }

    private func openMenu(_ t: Track, pos: Int, current: Bool) {
        let menus = NowPlayingMenus(menus: TrackMenuBuilder(app: app) { _ in })
        menu = menus.queueRow(t, at: pos, removable: !current)
    }
}

enum QueueSwipeAction {
    /// Half the row leaves a visible cancel zone while avoiding accidental short swipes.
    static let commitWidthShare: CGFloat = 0.48

    static func commits(offset: CGFloat, width: CGFloat) -> Bool {
        width > 0 && abs(offset) >= width * commitWidthShare
    }

    static func shouldBegin(velocity: CGPoint) -> Bool {
        abs(velocity.x) > abs(velocity.y) * 1.25
    }
}

private struct QueueSwipeActions: ViewModifier {
    let enabled: Bool
    let remove: () -> Void
    let playNext: () -> Void
    @State private var offset: CGFloat = 0

    func body(content: Content) -> some View {
        GeometryReader { geo in
            content
                .frame(maxWidth: .infinity, minHeight: 64, alignment: .leading)
                .background {
                    HStack {
                        if offset > 0 { swipeLabel("▶", "Play next", tint: Color(red: 0.14, green: 0.78, blue: 0.42)) }
                        Spacer(minLength: 0)
                        if offset < 0 { swipeLabel("×", "Remove", tint: Color(red: 0.9, green: 0.25, blue: 0.28)) }
                    }
                }
                .offset(x: offset)
                .contentShape(Rectangle())
                .gesture(QueueHorizontalPan(
                    changed: { dx in
                        guard enabled else { return }
                        offset = min(geo.size.width * 0.55, max(-geo.size.width * 0.55, dx))
                    },
                    ended: {
                        guard enabled else { withAnimation(.spring(response: 0.3, dampingFraction: 0.82)) { offset = 0 }; return }
                        let commit = QueueSwipeAction.commits(offset: offset, width: geo.size.width)
                        let direction = offset
                        withAnimation(.spring(response: 0.32, dampingFraction: 0.82)) { offset = 0 }
                        guard commit else { return }
                        if direction < 0 { remove() } else { playNext() }
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    },
                    cancelled: { withAnimation(.spring(response: 0.3, dampingFraction: 0.82)) { offset = 0 } }
                ))
        }
        .frame(minHeight: 64)
    }

    private func swipeLabel(_ glyph: String, _ title: String, tint: Color) -> some View {
        HStack(spacing: 7) {
            Text(glyph).font(.system(size: 20, weight: .bold))
            Text(L(title)).font(.system(size: 12, weight: .semibold))
        }
        .foregroundStyle(tint)
        .padding(.horizontal, 14)
    }
}

/// A swipe recognizer that declines vertical pans before recognition so the enclosing ScrollView
/// owns them. Simultaneous recognition preserves taps, long presses and scroll view arbitration.
private struct QueueHorizontalPan: UIGestureRecognizerRepresentable {
    var changed: (CGFloat) -> Void
    var ended: () -> Void
    var cancelled: () -> Void

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return false }
            return QueueSwipeAction.shouldBegin(velocity: pan.velocity(in: pan.view))
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool { true }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.maximumNumberOfTouches = 1
        pan.delegate = context.coordinator
        return pan
    }

    func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
        switch pan.state {
        case .began, .changed: changed(pan.translation(in: pan.view).x)
        case .ended: ended()
        case .cancelled, .failed: cancelled()
        default: break
        }
    }
}
