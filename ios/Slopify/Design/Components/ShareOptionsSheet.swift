import SwiftUI

/// Native counterpart to web ShareDialog: create a configured public link, then hand it to the
/// system share sheet. Reached centrally from TrackMenuBuilder so track and album shares match.
@MainActor
enum ShareOptionsPresenter {
    static func present(kind: String, id: String, title: String, by: String?, account: Account) {
        guard let top = ShareSheet.topController() else {
            ToastCenter.shared.show(L("Could not create the share")); return
        }
        let host = UIHostingController(rootView: ShareOptionsSheet(kind: kind, id: id, title: title, by: by, account: account) { url in
            top.dismiss(animated: true) {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                    ShareSheet.present(url: url, title: TrackMenu.shareTitle(title, by: by))
                }
            }
        })
        host.modalPresentationStyle = .pageSheet
        if let sheet = host.sheetPresentationController {
            sheet.detents = [.medium(), .large()]
            sheet.prefersGrabberVisible = true
            sheet.preferredCornerRadius = 20
        }
        top.present(host, animated: true)
    }
}

private struct ShareOptionsSheet: View {
    private enum Expiry: String, CaseIterable, Identifiable {
        case one = "1 day", seven = "7 days", thirty = "30 days", ninety = "90 days", custom = "Custom date"
        var id: String { rawValue }
        var days: Int? { switch self { case .one: 1; case .seven: 7; case .thirty: 30; case .ninety: 90; case .custom: nil } }
    }

    let kind: String
    let id: String
    let title: String
    let by: String?
    let account: Account
    let onCreated: (URL) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.theme) private var theme
    @State private var expiry: Expiry
    @State private var customDate: Date
    @State private var allowDownload: Bool
    @State private var allowOriginal: Bool
    @State private var password = ""
    @State private var maxPlays = ""
    @State private var advanced = false
    @State private var busy = false
    @State private var error: String?

    init(kind: String, id: String, title: String, by: String?, account: Account, onCreated: @escaping (URL) -> Void) {
        self.kind = kind; self.id = id; self.title = title; self.by = by; self.account = account; self.onCreated = onCreated
        let defaults = account.prefs["shareDefaults"]?.object ?? [:]
        let days = Int(defaults["expiryDays"]?.double ?? 7)
        _expiry = State(initialValue: [1: .one, 7: .seven, 30: .thirty, 90: .ninety][days] ?? .seven)
        _customDate = State(initialValue: Calendar.current.date(byAdding: .day, value: max(1, days), to: .now) ?? .now)
        _allowDownload = State(initialValue: defaults["allowDownload"]?.bool ?? false)
        _allowOriginal = State(initialValue: defaults["allowOriginal"]?.bool ?? false)
        _maxPlays = State(initialValue: defaults["maxPlays"]?.double.map { String(Int($0)) } ?? "")
    }

    private var expiresAt: Date {
        if expiry == .custom {
            return Calendar.current.date(bySettingHour: 23, minute: 59, second: 59, of: customDate) ?? customDate
        }
        return Date.now.addingTimeInterval(Double(expiry.days ?? 7) * 86_400)
    }

    private var validMaxPlays: Int? { Int(maxPlays).flatMap { $0 > 0 ? $0 : nil } }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(title).font(.headline).foregroundStyle(theme.fg)
                        Text([by, L(kind == "track" ? "Track" : kind == "album" ? "Album" : "Playlist")].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
                            .font(.subheadline).foregroundStyle(theme.fgSub)
                    }.padding(.vertical, 4)
                } header: { Text(L("Share music")) } footer: {
                    Text(L("Using your sharing defaults"))
                }

                Section(L("Link expires")) {
                    Picker(L("Link expires"), selection: $expiry) {
                        ForEach(Expiry.allCases) { value in Text(L(value.rawValue)).tag(value) }
                    }
                    if expiry == .custom {
                        DatePicker(L("Custom expiry date"), selection: $customDate, in: Date.now..., displayedComponents: .date)
                    }
                    Text(L("Expires on {date}", ["date": expiresAt.formatted(date: .abbreviated, time: .omitted)]))
                        .font(.footnote).foregroundStyle(theme.fgSub)
                }

                Section {
                    Toggle(L("Allow downloads"), isOn: $allowDownload)
                    Toggle(L("Allow original quality"), isOn: $allowOriginal)
                }

                Section {
                    DisclosureGroup(L("Advanced"), isExpanded: $advanced) {
                        SecureField(L("Password (optional)"), text: $password)
                            .textContentType(.newPassword)
                        TextField(L("Play limit (optional)"), text: $maxPlays)
                            .keyboardType(.numberPad)
                    }
                }

                if let error { Section { Text(error).foregroundStyle(.red) } }
            }
            .scrollContentBackground(.hidden)
            .background(theme.page)
            .navigationTitle(L("Share music"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L("Close")) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(busy ? L("Saving…") : L("Create link"), action: create).disabled(busy || (maxPlays.isEmpty == false && validMaxPlays == nil))
                }
            }
            .tint(theme.accent)
        }
        .presentationBackground(theme.page)
    }

    private func create() {
        guard !busy else { return }
        busy = true; error = nil
        Task {
            do {
                let result = try await account.api.createPublicShare(type: kind, resourceId: id,
                    expiresAt: Int64((expiresAt.timeIntervalSince1970 * 1000).rounded(.down)), allowDownload: allowDownload,
                    allowOriginal: allowOriginal, password: password, maxPlays: validMaxPlays)
                guard let url = URL(string: result.url) else { throw URLError(.badURL) }
                onCreated(url)
            } catch {
                self.error = error.localizedDescription
                busy = false
            }
        }
    }
}
