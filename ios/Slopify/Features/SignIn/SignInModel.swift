import Foundation
import Observation

enum NativeOIDCCallback: Equatable {
    case ticket(String)
    case providerError
    case invalid

    static func parse(_ url: URL) -> NativeOIDCCallback {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == "slopify", parts.host == "oidc", parts.path == "/complete",
              parts.port == nil, parts.user == nil, parts.password == nil, parts.fragment == nil,
              parts.percentEncodedQuery?.removingPercentEncoding != nil || parts.percentEncodedQuery == nil else { return .invalid }
        let items = parts.queryItems ?? []
        if items.contains(where: { $0.name == "error" }) { return .providerError }
        let ticketItems = items.filter { $0.name == "ticket" }
        guard ticketItems.allSatisfy({ $0.value != nil }) else { return .invalid }
        let tickets = ticketItems.compactMap(\.value)
        guard tickets.count == 1, let ticket = tickets.first, !ticket.isEmpty, ticket.count <= 256 else { return .invalid }
        return .ticket(ticket)
    }
}

/// What the sign-in flow needs from the outside world. `Account` in the app, fakes in tests.
@MainActor
protocol SignInBackend: AnyObject {
    /// `GET {url}/api/healthz` answers `{ok: true}` within `timeout`.
    func probe(_ url: URL, timeout: TimeInterval) async -> Bool
    /// A demo server signs a guest straight in; false on a normal server.
    func tryDemo(base: URL) async -> Bool
    func signIn(base: URL, username: String, password: String) async throws
    func pair(base: URL, code: String) async throws
    func pair(base: URL, main: URL, code: String) async throws
    func passwordLoginEnabled(base: URL) async -> Bool
    func oidcConfig(base: URL) async -> (enabled: Bool, providerName: String?)
    func oidcSignIn(base: URL, main: URL?) async throws
    func register(base: URL, invite: String, username: String, password: String) async throws
    /// Through `base` (the home address), keeping `main` as the server address.
    func signIn(base: URL, main: URL, username: String, password: String) async throws
    func register(base: URL, main: URL, invite: String, username: String, password: String) async throws
    func changePassword(new: String) async throws
    /// A home address typed before sign-in, applied once signed in.
    func setHome(_ url: URL)
    func cloudflareAccessRequired(base: URL) -> Bool
    func cloudflareAccessSignIn(base: URL) async throws
    func completeCloudflareAccess(callback: URL, base: URL) async throws
}

extension SignInBackend {
    func pair(base: URL, code: String) async throws { throw NSError(domain: "SlopifyPairing", code: 1, userInfo: [NSLocalizedDescriptionKey: "Pairing is unavailable on this server."]) }
    func pair(base: URL, main: URL, code: String) async throws { try await pair(base: base, code: code) }
    func passwordLoginEnabled(base: URL) async -> Bool { true }
    func oidcConfig(base: URL) async -> (enabled: Bool, providerName: String?) { (false, nil) }
    func oidcSignIn(base: URL, main: URL?) async throws { throw NSError(domain: "SlopifyOIDC", code: 1) }
    func cloudflareAccessRequired(base: URL) -> Bool { false }
    func cloudflareAccessSignIn(base: URL) async throws { throw NSError(domain: "CloudflareAccess", code: 1) }
    func completeCloudflareAccess(callback: URL, base: URL) async throws { throw NSError(domain: "CloudflareAccess", code: 1) }
    func signIn(base: URL, main: URL, username: String, password: String) async throws {
        try await signIn(base: base, username: username, password: password)
    }
    func register(base: URL, main: URL, invite: String, username: String, password: String) async throws {
        try await register(base: base, invite: invite, username: username, password: password)
    }
}

/// State of the sign-in flow (UI.md 2.12): server address, demo check, sign-in / sign-up form,
/// first password. The forced password screen itself follows `Account.state`.
@MainActor @Observable
final class SignInModel {
    enum Stage: Equatable { case server, starting, login }

    private(set) var stage: Stage = .server

    // Server address screen
    var main = ""
    var home = ""
    private(set) var serverError: String?
    private(set) var probing = false
    /// The answering server; set once the server screen succeeds (or from memory / an invite).
    private(set) var base: URL?
    /// Home address typed on the server screen, set on the account after sign-in.
    private(set) var pendingHome: URL?
    /// Set up at home: only the home address answered, so `base` is home and this is the
    /// typed main address, kept as the server address at sign-in.
    private(set) var awayMain: URL?

    // Sign-in form
    var username = ""
    var password = ""
    var pairCode = ""
    private(set) var passwordLoginEnabled = true
    private(set) var oidcEnabled = false
    private(set) var oidcProviderName: String?
    private(set) var cloudflareAccessRequired = false
    private(set) var loginError: String?
    private(set) var busy = false
    /// Invite code from an invite link: the form becomes sign-up.
    private(set) var invite: String?

    // First password
    var newPassword = ""
    var again = ""
    private(set) var passwordError: String?
    private(set) var saving = false

    /// Main probe 6 s, home 3 s (UI.md 2.12).
    static let mainTimeout: TimeInterval = 6
    static let homeTimeout: TimeInterval = 3
    static let rememberKey = "slopify.signin.server"

    private let backend: SignInBackend
    private let defaults: UserDefaults

    init(backend: SignInBackend, defaults: UserDefaults = .standard) {
        self.backend = backend
        self.defaults = defaults
        if let s = defaults.string(forKey: Self.rememberKey), let u = URL(string: s) {
            base = u
            main = s
        }
    }

    /// Cancel shows on the server screen only when a server is already known (editing).
    var canCancelServer: Bool { base != nil }
    var canLogIn: Bool { !busy && !username.isEmpty }
    var canPair: Bool { !busy && !pairCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    var canSavePassword: Bool { !saving && !newPassword.isEmpty }

    /// First appearance: check a remembered server for Access before loading its login options.
    func start() async {
        guard stage == .server, base != nil, !probing else { return }
        // A remembered address bypasses `connect()`, so detect an Access challenge before
        // loading login options. Otherwise the config request can be redirected to the
        // browser login page and the native UI incorrectly hides the OIDC button.
        if let base { _ = await backend.probe(base, timeout: Self.mainTimeout) }
        await enter()
    }

    // MARK: server address

    func connect() async {
        guard !probing else { return }
        if let e = SignInRules.serverFormError(main: main, home: home) { serverError = e; return }
        probing = true; serverError = nil
        let typedHome = !home.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        async let m = find(main, timeout: Self.mainTimeout)
        async let h = typedHome ? find(home, timeout: Self.homeTimeout) : nil
        let (mFound, hFound) = await (m, h)
        probing = false
        // Either answering is enough: set up at home, main may only answer from outside.
        guard let found = mFound ?? hFound else { serverError = SignInRules.noServerMessage(typed: main); return }
        base = found
        pendingHome = hFound.flatMap { $0 == found ? nil : $0 }
        awayMain = mFound == nil ? Address.candidates(main).first.flatMap { $0 == found ? nil : $0 } : nil
        defaults.set(found.absoluteString, forKey: Self.rememberKey)
        if let awayMain { main = awayMain.absoluteString } else { main = found.absoluteString }
        await enter()
    }

    func editServer() {
        guard !busy else { return }
        if let base { main = base.absoluteString }
        serverError = nil
        stage = .server
    }

    func cancelServerEdit() {
        guard base != nil, !probing else { return }
        serverError = nil
        stage = .login
    }

    /// A server found on the network: its address goes into the field (like "Use it").
    func use(_ address: URL) {
        main = address.absoluteString
        serverError = nil
    }

    /// Candidates tried in parallel; the first in guess order that answers wins.
    private func find(_ typed: String, timeout: TimeInterval) async -> URL? {
        let tries = Address.candidates(typed)
        guard !tries.isEmpty else { return nil }
        var ok = Array(repeating: false, count: tries.count)
        await withTaskGroup(of: (Int, Bool).self) { g in
            for (i, u) in tries.enumerated() { g.addTask { (i, await self.backend.probe(u, timeout: timeout)) } }
            for await (i, r) in g { ok[i] = r }
        }
        return ok.firstIndex(of: true).map { tries[$0] }
    }

    /// Demo check, then the form (web Login: `tryingDemo`). Invite links skip the demo check.
    private func enter() async {
        guard let base else { return }
        cloudflareAccessRequired = backend.cloudflareAccessRequired(base: base)
        if cloudflareAccessRequired { stage = .login; return }
        let oidc = await backend.oidcConfig(base: base)
        if backend.cloudflareAccessRequired(base: base) {
            cloudflareAccessRequired = true
            stage = .login
            return
        }
        oidcEnabled = oidc.enabled
        oidcProviderName = oidc.providerName
        if invite == nil {
            stage = .starting
            if await backend.tryDemo(base: base) { return }
        }
        stage = .login
    }

    func signInWithCloudflareAccess() async {
        guard !busy, let base else { return }
        busy = true; loginError = nil
        defer { busy = false }
        do { try await backend.cloudflareAccessSignIn(base: base); cloudflareAccessRequired = false; await enter() }
        catch { loginError = error.localizedDescription }
    }

    func completeCloudflareAccess(_ callback: URL) async {
        guard let base else { return }
        busy = true; loginError = nil
        defer { busy = false }
        do { try await backend.completeCloudflareAccess(callback: callback, base: base); cloudflareAccessRequired = false; await enter() }
        catch { loginError = error.localizedDescription }
    }

    // MARK: invite

    func acceptInvite(_ url: URL) async {
        guard let link = SignInRules.invite(from: url) else { return }
        invite = link.code
        base = link.base; main = link.base.absoluteString; awayMain = nil
        defaults.set(link.base.absoluteString, forKey: Self.rememberKey)
        loginError = nil
        await enter()
    }

    // MARK: sign in

    func logIn() async {
        guard canLogIn, let base else { return }
        busy = true; loginError = nil
        defer { busy = false }
        let name = username.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            if let invite {
                if let awayMain { try await backend.register(base: base, main: awayMain, invite: invite, username: name, password: password) }
                else { try await backend.register(base: base, invite: invite, username: name, password: password) }
                self.invite = nil
            } else if let awayMain {
                try await backend.signIn(base: base, main: awayMain, username: name, password: password)
            } else {
                try await backend.signIn(base: base, username: name, password: password)
            }
            awayMain = nil
            password = ""
            if let pendingHome { backend.setHome(pendingHome); self.pendingHome = nil }
        } catch {
            loginError = SignInRules.message(for: error)
        }
    }

    func signInWithOIDC() async {
        guard !busy, let base, oidcEnabled else { return }
        busy = true; loginError = nil
        do {
            try await backend.oidcSignIn(base: base, main: awayMain)
            awayMain = nil
            if let pendingHome { backend.setHome(pendingHome); self.pendingHome = nil }
        } catch {
            loginError = error.localizedDescription
        }
        busy = false
    }

    func pairDevice() async {
        guard canPair, let base else { return }
        busy = true; loginError = nil
        defer { busy = false }
        do {
            let code = pairCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
            if let awayMain { try await backend.pair(base: base, main: awayMain, code: code) }
            else { try await backend.pair(base: base, code: code) }
            pairCode = ""
            if let pendingHome { backend.setHome(pendingHome); self.pendingHome = nil }
        } catch { loginError = SignInRules.message(for: error) }
    }

    // MARK: first password

    func savePassword() async {
        guard canSavePassword else { return }
        if let e = SignInRules.newPasswordError(newPassword, again: again) { passwordError = e; return }
        saving = true; passwordError = nil
        defer { saving = false }
        do {
            try await backend.changePassword(new: newPassword)
            newPassword = ""; again = ""
        } catch {
            passwordError = SignInRules.message(for: error)
        }
    }
}
