import SwiftUI

/// Local downloads on this device. This page reads only the account-scoped offline index, so it
/// remains useful when the server is unreachable or the sign-in token has expired.
struct OfflineMusicView: View {
    @Environment(OfflineStore.self) private var offline
    @Environment(Player.self) private var player
    @Environment(\.theme) private var theme
    @State private var confirm: ConfirmDialog?

    private var collections: [OfflineCollection] { offline.index.collections }

    var body: some View {
        DetailScaffold(title: L("Offline music"), barStyle: .solid) {
            VStack(alignment: .leading, spacing: 20) {
                storageSummary

                if let active = offline.active {
                    activeDownload(active)
                } else if offline.paused {
                    pausedDownload
                }

                if collections.isEmpty {
                    emptyState
                } else {
                    ForEach(OfflineKind.allCases, id: \.rawValue) { kind in
                        let rows = collections.filter { $0.kind == kind }
                        if !rows.isEmpty {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(sectionTitle(kind))
                                    .font(.system(size: 18, weight: .bold))
                                    .foregroundStyle(theme.fg)
                                    .accessibilityAddTraits(.isHeader)
                                ForEach(rows) { collection in collectionRow(collection) }
                            }
                        }
                    }
                    Button(role: .destructive) {
                        confirm = ConfirmDialog(message: L("Remove all downloaded music from this device?"), confirm: L("Remove all"), destructive: true) {
                            offline.removeAll()
                        }
                    } label: {
                        Text(L("Remove all downloads"))
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(theme.danger)
                            .frame(maxWidth: .infinity, minHeight: 48)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.pressFade)
                    .padding(.top, 4)
                }
            }
            .padding(.horizontal, Spacing.gutter)
            .padding(.top, 12)
            .padding(.bottom, 24)
        }
        .confirmDialog($confirm)
    }

    private var storageSummary: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(L("{n} songs saved on this device", ["n": offline.downloaded.count]))
                .font(.system(size: 16, weight: .semibold)).foregroundStyle(theme.fg)
            Text(L("Using {size}", ["size": Self.byteCount(offline.index.bytes)]))
                .font(.system(size: 14)).foregroundStyle(theme.fgSub)
            if let error = offline.downloadError {
                Text(error).font(.system(size: 14)).foregroundStyle(theme.danger)
                    .textSelection(.enabled)
            }
            if offline.pendingPlayCount > 0 {
                Text(L("{n} play reports waiting to sync", ["n": offline.pendingPlayCount]))
                    .font(.system(size: 14)).foregroundStyle(theme.fgSub)
            }
            if let error = offline.playSyncError {
                Text(L("Could not sync play history: {error}", ["error": error]))
                    .font(.system(size: 14)).foregroundStyle(theme.danger)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(theme.card, in: RoundedRectangle(cornerRadius: Radius.card))
        .accessibilityElement(children: .combine)
    }

    private func activeDownload(_ progress: OfflineProgress) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(L("Downloading {name}", ["name": progress.name]))
                    .font(.system(size: 14, weight: .semibold)).foregroundStyle(theme.fg)
                    .lineLimit(1)
                Spacer()
                Text("\(progress.done)/\(progress.total)")
                    .font(.system(size: 13, weight: .medium, design: .monospaced)).foregroundStyle(theme.fgSub)
            }
            ProgressView(value: progress.total == 0 ? 0 : Double(progress.done) / Double(progress.total))
                .tint(theme.green)
                .accessibilityLabel(L("Download progress"))
            if progress.failed > 0 {
                Text(L("{n} songs could not be downloaded", ["n": progress.failed]))
                    .font(.system(size: 13)).foregroundStyle(theme.fgSub)
                if let reason = progress.failureReason {
                    Text(reason).font(.system(size: 13)).foregroundStyle(theme.danger)
                        .textSelection(.enabled)
                }
            }
            HStack {
                Spacer()
                Button(L("Pause")) { offline.pause() }
                .font(.system(size: 14, weight: .semibold)).foregroundStyle(theme.accentInk)
                Button(L("Cancel"), role: .destructive) { offline.remove(progress.id) }
                    .font(.system(size: 14, weight: .semibold)).foregroundStyle(theme.danger)
            }
        }
        .padding(16)
        .background(theme.card, in: RoundedRectangle(cornerRadius: Radius.card))
    }

    private var pausedDownload: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(L("Downloads paused"))
                .font(.system(size: 14, weight: .semibold)).foregroundStyle(theme.fg)
            HStack {
                Spacer()
                Button(L("Resume")) { offline.resume() }
                    .font(.system(size: 14, weight: .semibold)).foregroundStyle(theme.accentInk)
                Button(L("Cancel"), role: .destructive) { offline.removeAll() }
                    .font(.system(size: 14, weight: .semibold)).foregroundStyle(theme.danger)
            }
        }
        .padding(16)
        .background(theme.card, in: RoundedRectangle(cornerRadius: Radius.card))
    }

    private func collectionRow(_ collection: OfflineCollection) -> some View {
        let summary = offline.summary(collection.id) ?? OfflineSummary(have: 0, total: collection.trackIds.count)
        let tracks = offline.downloadedTracks(of: collection.id)
        let artTrack = collection.trackIds.compactMap { offline.index.tracks[$0]?.track }.first
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 12) {
                CoverImage(artTrack.map { CoverSource($0) } ?? .url(nil), size: 48)
                VStack(alignment: .leading, spacing: 3) {
                    Text(collection.name).font(.system(size: 15, weight: .semibold)).foregroundStyle(theme.fg)
                        .lineLimit(2)
                    Text(L("{have} of {total} songs downloaded", ["have": summary.have, "total": summary.total]))
                        .font(.system(size: 13)).foregroundStyle(theme.fgSub)
                }
                Spacer(minLength: 4)
                Button {
                    confirm = ConfirmDialog(message: L("Remove the downloaded songs of \"{name}\" from this device?", ["name": collection.name]), confirm: L("Remove"), destructive: true) {
                        offline.remove(collection.id)
                    }
                } label: {
                    IconView(.trash, size: 20).foregroundStyle(theme.fgSub).frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.pressFade)
                .accessibilityLabel(L("Remove download for {name}", ["name": collection.name]))
            }
            HStack(spacing: 10) {
                Button {
                    offline.playPage(tracks, context: collection.id, player: player)
                } label: {
                    Label(L("Play"), systemImage: "play.fill")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(theme.fg)
                        .padding(.horizontal, 14).frame(minHeight: 38)
                        .background(theme.chip, in: Capsule())
                }
                .buttonStyle(.pressFade)
                .disabled(tracks.isEmpty)
                .accessibilityLabel(L("Play downloaded songs from {name}", ["name": collection.name]))
                Text(Self.byteCount(collection.trackIds.reduce(Int64(0)) { $0 + (offline.index.tracks[$1]?.bytes ?? 0) }))
                    .font(.system(size: 13)).foregroundStyle(theme.fgSub)
            }
        }
        .padding(14)
        .background(theme.card, in: RoundedRectangle(cornerRadius: Radius.card))
    }

    private var emptyState: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(L("No offline music yet"))
                .font(.system(size: 18, weight: .bold)).foregroundStyle(theme.fg)
            Text(L("Open an album, playlist, or track menu and choose Download for offline. Saved music can play without a connection."))
                .font(.system(size: 15)).foregroundStyle(theme.fgSub)
        }
        .padding(.vertical, 12)
        .accessibilityElement(children: .combine)
    }

    private func sectionTitle(_ kind: OfflineKind) -> String {
        switch kind {
        case .playlist: L("Playlists")
        case .album: L("Albums")
        case .liked: L("Tracks")
        }
    }

    private static func byteCount(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
    }
}
