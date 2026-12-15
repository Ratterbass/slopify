import SwiftUI

/// Phone Settings (UI.md 7.2; web Library.jsx:748-878). Rows save to the account at once
/// (`patchPrefs`: optimistic, relayed to the other devices). Left out until built (DECISIONS 6):
/// theme colour pickers, Spotify import, admin settings, Logs. Log out lives in the drawer.
struct SettingsView: View {
    @Environment(Account.self) private var account
    @Environment(Navigator.self) private var nav
    @Environment(ThemeStore.self) private var themeStore: ThemeStore?
    @Environment(\.theme) private var theme
    @State private var sheet: AccountSettingsSheet?
    @State private var languagePick = Localizer.shared.userPick
    @State private var showIcons = false
    @State private var appIcon = AccountAppIcon.current
    @State private var showCloudflareHeaders = false
    @State private var cloudflareClientId = ""
    @State private var cloudflareClientSecret = ""
    private var appVersion: String {
        AccountSettingsLogic.appVersion(
            Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
            build: Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String,
        )
    }

    var body: some View {
        let prefs = account.prefs
        AccountSettingsScaffold(title: L("Settings")) {
            profileRow

            AccountSettingsHeading(L("Playback"))
            AccountSettingsRow(title: L("Streaming quality on phones"), subtitle: L(AccountSettingsLogic.quality(.phoneQuality, prefs: prefs).label)) {
                sheet = qualitySheet(.phoneQuality, prefs: prefs)
            }
            AccountSettingsRow(title: L("Streaming quality elsewhere"), subtitle: L(AccountSettingsLogic.quality(.quality, prefs: prefs).label)) {
                sheet = qualitySheet(.quality, prefs: prefs)
            }
            AccountSettingsRow(title: L("Download quality"), subtitle: L(AccountSettingsLogic.quality(.downloadQuality, prefs: prefs).label)) {
                sheet = qualitySheet(.downloadQuality, prefs: prefs)
            }
            AccountSettingsRow(title: L("Normalize volume"),
                        subtitle: AccountSettingsLogic.normalizeOn(prefs) ? L("On: every song at the same loudness") : L("Off"),
                        chevron: false) {
                save(AccountSettingsLogic.togglePatch("normalize", prefs: prefs))
            }
            // DECISIONS 3: crossfade and gapless run natively, so no "Not on iPhone yet".
            AccountSettingsRow(title: L("Crossfade"), subtitle: AccountSettingsLogic.crossfadeLabel(AccountSettingsLogic.crossfade(prefs))) {
                sheet = crossfadeSheet(prefs: prefs)
            }
            let shuffleSize = Int(min(750, max(1, prefs["shuffleAllSize"]?.double ?? 250)))
            AccountSettingsRow(title: L("Shuffle All size"), subtitle: shuffleSizeLabel(shuffleSize)) {
                let sizes = Set([25, 50, 100, 250, 500, 750, shuffleSize]).sorted()
                sheet = AccountSettingsSheet(
                    icon: .shuffle, title: L("Shuffle All size"),
                    subtitle: L("How many songs Shuffle All picks from your library."),
                    options: sizes.map { size in
                        AccountSettingsOption(label: shuffleSizeLabel(size), mark: size == shuffleSize ? .check : .none) {
                            save(["shuffleAllSize": .number(Double(size))])
                        }
                    })
            }
            AccountSettingsRow(title: L("Gapless playback"), subtitle: AccountSettingsLogic.gaplessOn(prefs) ? L("On") : L("Off"), chevron: false) {
                save(AccountSettingsLogic.togglePatch("gapless", prefs: prefs))
            }

            AccountSettingsHeading(L("Scrobbling"))
            AccountSettingsRow(title: L("Scrobbling"), subtitle: AccountSettingsLogic.scrobblingSubtitle(.init(prefs: prefs))) {
                nav.push(.scrobbling)
            }

            ArtistTourSettingsSection(api: account.api, userId: account.user?.id)

            AccountSettingsHeading(L("Connection"))
            AccountSettingsRow(title: L("Cloudflare Access"), subtitle: account.saved?.cloudflareClientId == nil ? L("Service token not configured") : L("Service token configured")) {
                cloudflareClientId = account.saved?.cloudflareClientId ?? ""
                cloudflareClientSecret = account.saved?.cloudflareClientSecret ?? ""
                showCloudflareHeaders = true
            }
            AccountSettingsRow(title: L("Sign in with browser"), subtitle: L("Authenticate with Cloudflare Access"), chevron: false) {
                Task { await account.reauthenticateCloudflareAccess() }
            }
            AccountSettingsCaption(L("Cloudflare Access opens in the system authentication browser, which supports passkeys. Service Auth credentials are an optional alternative. PocketID still handles your Slopify login."))

            AccountSettingsHeading(L("Language"))
            AccountSettingsRow(title: L("Language"), subtitle: AccountSettingsLogic.languageLabel(pick: languagePick)) {
                sheet = languageSheet()
            }

            AccountSettingsHeading(L("Appearance"))
            AccountSettingsRow(title: L("Theme"), subtitle: AccountSettingsLogic.themeLabel(colors)) {
                sheet = themeSheet()
            }
            AccountSettingsRow(title: L("App icon"), subtitle: appIcon.label) {
                showIcons = true
            }
            AccountSettingsRow(title: L("Reset to default"), subtitle: nil, chevron: false) {
                setTheme(.default)
            }
            .disabled(!AccountSettingsLogic.canReset(colors))
            AccountSettingsCaption(L("Saved to your account and applied to every Slopify you have open."))

            // TODO(lead): "Server" › "Server address" row (UI.md 7.2.2 #17) needs a native address screen to open.
            AccountSettingsHeading(L("About"))
            AccountSettingsRow(title: L("App version"), subtitle: appVersion, chevron: false) {}
            AccountAboutBlock()
        }
        .accountSettingsSheet($sheet)
        .sheet(isPresented: $showCloudflareHeaders) {
            CloudflareServiceTokenSettings(clientId: $cloudflareClientId, clientSecret: $cloudflareClientSecret) {
                account.setCloudflareServiceToken(clientId: cloudflareClientId, clientSecret: cloudflareClientSecret)
                showCloudflareHeaders = false
            }
        }
        .bottomSheet(isPresented: $showIcons, onDismiss: { appIcon = AccountAppIcon.current }) { AccountAppIconPicker() }
        .onAppear { languagePick = Localizer.shared.userPick }
        .onChange(of: account.pref("language")) { _, _ in languagePick = Localizer.shared.userPick }
    }

    private var colors: ThemeColors { themeStore?.colors ?? ThemeColors(pref: account.pref("theme")) }

    private var profileRow: some View {
        AccountSettingsRow(title: account.user?.name ?? "", subtitle: L("View profile"), bold: true,
                    verticalPadding: (12, 16), action: { nav.push(.profile) }) {
            AccountAvatar(userId: account.user?.id, name: account.user?.name, size: 56,
                          background: Theme.Fixed.drawerAvatarFallback, initialSize: 22, initialColor: .white)
        }
    }

    // MARK: sheets

    private func qualitySheet(_ key: AccountSettingsLogic.QualityKey, prefs: [String: JSONValue]) -> AccountSettingsSheet {
        let cur = AccountSettingsLogic.quality(key, prefs: prefs)
        let phone = key == .phoneQuality
        let download = key == .downloadQuality
        return AccountSettingsSheet(
            icon: .play,
            title: download ? L("Download quality") : phone ? L("Streaming quality on phones") : L("Streaming quality elsewhere"),
            subtitle: download ? L("Used for offline downloads. Original file avoids server-side conversion.")
                : phone ? L("Applies from the next track on every phone signed in as you.")
                : L("Desktop and tablet. Applies from the next track. Speakers always get the original file."),
            options: AccountSettingsLogic.qualityChoices(key).map { q in
                AccountSettingsOption(label: L(q.label), mark: q.id == cur.id ? .check : .none) { save([key.rawValue: .string(q.id)]) }
            })
    }

    private func shuffleSizeLabel(_ size: Int) -> String {
        size == 1 ? L("1 song") : L("{n} songs", ["n": size])
    }

    private func crossfadeSheet(prefs: [String: JSONValue]) -> AccountSettingsSheet {
        let cur = AccountSettingsLogic.crossfade(prefs)
        return AccountSettingsSheet(
            icon: .play, title: L("Crossfade"),
            subtitle: L("Songs that end by themselves fade into the next. Albums played in order stay gapless."),
            options: AccountSettingsLogic.crossfades.map { s in
                AccountSettingsOption(label: AccountSettingsLogic.crossfadeLabel(s), mark: s == cur ? .check : .none) { save(["crossfade": .number(Double(s))]) }
            })
    }

    private func languageSheet() -> AccountSettingsSheet {
        let all = [(code: "", name: L("Automatic"))] + Localizer.languages
        return AccountSettingsSheet(
            icon: .gear, title: L("Language"),
            subtitle: L("Saved to your account. Automatic follows the server, then this device."),
            options: all.map { l in
                AccountSettingsOption(label: l.name, mark: l.code == languagePick ? .check : .none) { pickLanguage(l.code) }
            })
    }

    private func themeSheet() -> AccountSettingsSheet {
        let current = ThemePreset.matching(colors)
        return AccountSettingsSheet(
            icon: .photo, title: L("Theme"), subtitle: L("Applied to every Slopify you have open, instantly."),
            options: ThemePreset.all.map { p in
                AccountSettingsOption(label: p.label, mark: current?.name == p.name ? .check : .dot(RGB(hex: p.colors.accent)?.color ?? theme.accent)) {
                    setTheme(p.colors)
                }
            })
    }

    // MARK: saving

    /// App.jsx:611: a refused save toasts; the setting stays as picked.
    private func save(_ patch: [String: JSONValue]) {
        Task {
            do { try await account.patchPrefsThrowing(patch) }
            catch { ToastCenter.shared.show(L("Could not save settings: {error}", ["error": error.localizedDescription])) }
        }
    }

    private func setTheme(_ c: ThemeColors) {
        if let themeStore { Task { await themeStore.set(c) } } else { save(["theme": c.prefValue]) }
    }

    /// The pick switches strings live here (no reload), then saves to the account.
    private func pickLanguage(_ code: String) {
        Localizer.shared.setUserPick(code)
        languagePick = code
        save(["language": .string(code)])
    }
}

private struct CloudflareServiceTokenSettings: View {
    @Environment(\.dismiss) private var dismiss
    @Binding var clientId: String
    @Binding var clientSecret: String
    let save: () -> Void

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(L("Client ID"), text: $clientId).textInputAutocapitalization(.never).autocorrectionDisabled()
                    SecureField(L("Client Secret"), text: $clientSecret).textInputAutocapitalization(.never).autocorrectionDisabled()
                } header: {
                    Text(L("Cloudflare Service Token"))
                } footer: {
                    Text(L("Use a Cloudflare Access Service Auth policy for this app. The token is stored in the device Keychain and sent only to this server address. Clearing both fields removes it."))
                }
                Section {
                    Button(L("Remove service token"), role: .destructive) { clientId = ""; clientSecret = ""; save() }
                }
            }
            .navigationTitle(L("Cloudflare Access"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L("Cancel")) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button(L("Save"), action: save) }
            }
        }
    }
}

private struct ArtistTourSettingsSection: View {
    let api: APIClient
    let userId: String?
    @Environment(\.theme) private var theme
    @State private var settings = ArtistTourPreferences()
    @State private var city = ""
    @State private var country = ""
    @State private var radius = "100"
    @State private var tracked = TrackedTourArtists()
    @State private var saving = false

    var body: some View {
        AccountSettingsHeading(L("Concerts")).task(id: userId) { await load() }
        Text(L("Choose a city or country to see dates for artists you follow or have liked. Your location stays private to your account."))
            .font(.caption).foregroundStyle(theme.fgSub).padding(.horizontal, Spacing.gutter)
        TextField(L("City"), text: $city).textFieldStyle(.roundedBorder).padding(.horizontal, Spacing.gutter)
        TextField(L("Country code (for example DE)"), text: $country).textInputAutocapitalization(.characters).textFieldStyle(.roundedBorder).padding(.horizontal, Spacing.gutter)
        Toggle(L("Show upcoming concerts"), isOn: $settings.enabled).padding(.horizontal, Spacing.gutter)
        Toggle(L("Show events worldwide"), isOn: $settings.worldwide).padding(.horizontal, Spacing.gutter)
        if !settings.worldwide { TextField(L("Radius (km)"), text: $radius).keyboardType(.numberPad).textFieldStyle(.roundedBorder).padding(.horizontal, Spacing.gutter) }
        Toggle(L("Include artists I follow"), isOn: $settings.includeFollows).padding(.horizontal, Spacing.gutter)
        Toggle(L("Include artists from liked tracks"), isOn: $settings.includeLikedTracks).padding(.horizontal, Spacing.gutter)
        Toggle(L("Include artists from liked albums"), isOn: $settings.includeLikedAlbums).padding(.horizontal, Spacing.gutter)
        Toggle(L("Include featured artists"), isOn: $settings.includeFeatured).padding(.horizontal, Spacing.gutter)
        AccountSettingsRow(title: saving ? L("Saving…") : L("Save concert settings"), subtitle: L("Used for your Upcoming concerts shelf"), chevron: false) { save() }
        if !tracked.items.isEmpty {
            Text(L("Hidden artists")).font(.subheadline).foregroundStyle(theme.fgSub).padding(.leading, Spacing.gutter).padding(.top, 12)
            ForEach(tracked.items) { artist in
                let muted = tracked.muted.contains(artist.id)
                AccountSettingsRow(title: artist.name, subtitle: muted ? L("Muted · tap to show concerts") : L("Tap to hide concerts"), chevron: false) {
                    Task {
                        do {
                            try await api.setTourArtistMuted(artist.id, muted: !muted)
                            if muted { tracked.muted.removeAll { $0 == artist.id } } else { tracked.muted.append(artist.id) }
                        } catch { ToastCenter.shared.show(L("Could not update artist")) }
                    }
                }
            }
        }
    }

    private func load() async {
        guard userId != nil else { return }
        async let prefs = try? api.artistTourPreferences()
        async let artists = try? api.trackedTourArtists()
        if let prefs = await prefs { settings = prefs; city = prefs.city ?? ""; country = prefs.countryCode ?? ""; radius = String(prefs.radiusKm) }
        if let artists = await artists { tracked = artists }
    }

    private func save() {
        guard !saving else { return }
        saving = true
        settings.city = city.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : city.trimmingCharacters(in: .whitespacesAndNewlines)
        settings.countryCode = country.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : country.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        settings.radiusKm = min(1000, max(5, Int(radius) ?? settings.radiusKm))
        Task {
            defer { saving = false }
            do { settings = try await api.saveArtistTourPreferences(settings); ToastCenter.shared.show(L("Concert settings saved")) }
            catch { ToastCenter.shared.show(L("Could not save settings")) }
        }
    }
}

/// About (UI.md 7.6.3, web components/About.jsx), phone variant: two hint paragraphs.
private struct AccountAboutBlock: View {
    @Environment(Account.self) private var account
    @Environment(\.theme) private var theme
    @State private var info: Info?

    struct Info: Decodable { var version: String?; var source: String? }

    static let defaultSource = "https://github.com/lukasbaxter/slopify"
    static let license = "https://www.gnu.org/licenses/agpl-3.0.html"

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(AccountAboutText.paragraph(version: info?.version, source: info?.source, fg: theme.fg))
                .padding(.top, 6)
            Text(L("Not affiliated with Spotify.")).padding(.top, 14)
        }
        .font(.system(size: 14))
        .foregroundStyle(theme.fgDim)
        .tint(theme.fg)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.top, 24)
        .task { info = try? await account.api.get("api/server") }
    }
}

enum AccountAboutText {
    /// `{app} is free software under the <a>GNU AGPL v3</a>.` + ` Source code · What leaves your server`.
    static func paragraph(version: String?, source: String?, fg: Color) -> AttributedString {
        let app = "Slopify" + (version.map { $0.isEmpty ? "" : " " + $0 } ?? "")
        let src = (source?.isEmpty == false ? source! : "https://github.com/lukasbaxter/slopify")
        var out = linked(L("{app} is free software under the <a>GNU AGPL v3</a>.", ["app": app]),
                         url: URL(string: "https://www.gnu.org/licenses/agpl-3.0.html"), fg: fg)
        out += AttributedString(" ")
        out += link(L("Source code"), URL(string: src), fg: fg)
        out += AttributedString(" · ")
        out += link(L("What leaves your server"), URL(string: src + "/blob/main/docs/PRIVACY.md"), fg: fg)
        return out
    }

    /// `<a>x</a>` in a translated string becomes a link.
    static func linked(_ s: String, url: URL?, fg: Color) -> AttributedString {
        guard let open = s.range(of: "<a>"), let close = s.range(of: "</a>", range: open.upperBound..<s.endIndex) else {
            return AttributedString(s)
        }
        var out = AttributedString(String(s[..<open.lowerBound]))
        out += link(String(s[open.upperBound..<close.lowerBound]), url, fg: fg)
        out += AttributedString(String(s[close.upperBound...]))
        return out
    }

    private static func link(_ text: String, _ url: URL?, fg: Color) -> AttributedString {
        var a = AttributedString(text)
        a.link = url
        a.underlineStyle = .single
        a.foregroundColor = fg
        return a
    }
}
