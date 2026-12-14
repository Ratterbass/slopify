import Foundation
import Network
import UIKit
import CryptoKit
import Security

/// The signed-in account: server addresses, token, user, prefs. Owns the APIClient and
/// moves it between the main and the home address (API.md §4.4).
@MainActor @Observable
final class Account {
    struct Saved: Codable {
        var main: String
        var home: String?
        var homeAuto: Bool = true
        var homeOff: Bool = false
        var token: String
        var user: User
        /// Local last-known preferences keep theme and offline UI consistent without a server.
        var prefs: [String: JSONValue]? = nil
        var key: String?       // /api/server/addresses key, for the home proof
        var demo: Bool = false
        var cloudflareClientId: String? = nil
        var cloudflareClientSecret: String? = nil
    }

    enum State: Equatable { case signedOut, passwordChange, signedIn }

    private(set) var state: State = .signedOut
    private(set) var user: User?
    private(set) var saved: Saved?
    /// Base the app is using right now (main or home).
    private(set) var activeBase: URL?
    var onHome: Bool { saved?.home != nil && activeBase?.absoluteString == saved?.home }
    /// Shallow prefs object (API.md §16). Unknown keys are kept.
    private(set) var prefs: [String: JSONValue] = [:]
    private(set) var cloudflareAccessNeedsLogin = false
    private(set) var cloudflareAccessError: String?
    private var cloudflareAccessPromptSuppressed = false

    let api: APIClient
    /// Called after the base URL moves (the session reconnects there).
    var onBaseChanged: ((URL) -> Void)?
    /// Called after browser authentication succeeds so app-owned views can retry their loads.
    var onAccessRestored: (() -> Void)?
    /// Called after a prefs patch from this device, to relay it on the socket.
    var onPrefsPatched: (([String: JSONValue]) -> Void)?

    private let monitor = NWPathMonitor()
    private var path: NWPath?
    private static let key = "account"
    private struct PendingOIDC: Codable { let base: String; let verifier: String }
    private struct ProxyCredential: Codable { let clientId: String; let clientSecret: String }
    private static let oidcPendingKey = "oidc.pending"

    init() {
        api = APIClient(baseURL: URL(string: "http://localhost")!)
        api.onUnauthorized = { [weak self] in self?.signedOutRemotely() }
        api.onAccessRequired = { [weak self] in
            guard let self, !self.cloudflareAccessPromptSuppressed else { return }
            self.cloudflareAccessNeedsLogin = true
        }
        api.onPasswordChangeRequired = { [weak self] in self?.state = .passwordChange }
        Connectivity.shared.onManualChanged = { [weak self] enabled in
            guard !enabled else { return }
            Task { @MainActor in await self?.chooseAddress() }
        }
        if let s = Keychain.load(Saved.self, for: Self.key), let main = URL(string: s.main) {
            saved = s; user = s.user
            prefs = s.prefs ?? [:]
            api.baseURL = main; api.token = s.token; activeBase = main
            applyProxyHeaders(s)
            state = s.user.mustChangePassword == true ? .passwordChange : .signedIn
        }
        if let base = URL(string: api.baseURL.absoluteString),
           let access = Keychain.load(CloudflareManagedOAuth.Stored.self, for: Self.accessKey(base)), let tokens = access.tokens {
            api.accessToken = tokens.accessToken
        }
        api.refreshAccess = { [weak self] in await self?.refreshCloudflareAccess() ?? false }
        api.onReachability = { reachable in Connectivity.shared.note(reachable: reachable) }
        Connectivity.shared.healthCheck = { [weak self] timeout in
            guard let self, let base = self.activeBase else { return false }
            let probe = APIClient(baseURL: base, session: self.api.session)
            probe.token = self.api.token
            probe.accessToken = self.api.accessToken
            probe.onAccessRequired = { [weak self] in
                guard let self, !self.cloudflareAccessPromptSuppressed else { return }
                self.cloudflareAccessNeedsLogin = true
            }
            probe.refreshAccess = { [weak self, weak probe] in
                guard let self, await self.refreshCloudflareAccess() else { return false }
                probe?.accessToken = self.api.accessToken
                return true
            }
            return await probe.healthzOK(timeout: timeout)
        }
        monitor.pathUpdateHandler = { [weak self] p in
            Task { @MainActor in
                self?.path = p
                if Connectivity.shared.manual == false { await self?.chooseAddress() }
                Connectivity.shared.pathChanged(satisfied: p.status == .satisfied)
            }
        }
        monitor.start(queue: .global(qos: .utility))
    }

    func setCloudflareServiceToken(clientId: String, clientSecret: String) {
        guard var s = saved else { return }
        let id = clientId.trimmingCharacters(in: .whitespacesAndNewlines)
        let secret = clientSecret.trimmingCharacters(in: .whitespacesAndNewlines)
        s.cloudflareClientId = id.isEmpty ? nil : id
        s.cloudflareClientSecret = secret.isEmpty ? nil : secret
        let credentialKey = Self.proxyKey(URL(string: s.main)!)
        if id.isEmpty || secret.isEmpty { Keychain.delete(credentialKey) }
        else { Keychain.save(ProxyCredential(clientId: id, clientSecret: secret), for: credentialKey) }
        saved = s
        applyProxyHeaders(s)
        Keychain.save(s, for: Self.key)
        cloudflareAccessPromptSuppressed = false
        cloudflareAccessNeedsLogin = false
    }

    private func applyProxyHeaders(_ saved: Saved) {
        api.proxyHeaderOrigin = URL(string: saved.main)
        let stored = URL(string: saved.main).flatMap { Keychain.load(ProxyCredential.self, for: Self.proxyKey($0)) }
        let id = stored?.clientId ?? saved.cloudflareClientId
        let secret = stored?.clientSecret ?? saved.cloudflareClientSecret
        guard let id, let secret,
              !id.isEmpty, !secret.isEmpty else { api.proxyHeaders = [:]; return }
        if stored == nil { Keychain.save(ProxyCredential(clientId: id, clientSecret: secret), for: Self.proxyKey(URL(string: saved.main)!)) }
        api.proxyHeaders = ["CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret]
    }

    private func useProxyHeaders(base: URL) {
        api.proxyHeaderOrigin = base
        guard let credential = Keychain.load(ProxyCredential.self, for: Self.proxyKey(base)) else { api.proxyHeaders = [:]; return }
        api.proxyHeaders = ["CF-Access-Client-Id": credential.clientId, "CF-Access-Client-Secret": credential.clientSecret]
    }

    private static func proxyKey(_ base: URL) -> String { "cloudflare.service.\(Address.origin(base))" }

    static var deviceName: String { UIDevice.current.name.isEmpty ? UIDevice.current.model : UIDevice.current.name }

    // MARK: sign in / out

    /// UI.md 2.12: 6 s for the main address, 3 s for home.
    nonisolated static let mainProbeTimeout: TimeInterval = 6
    nonisolated static let homeProbeTimeout: TimeInterval = 3

    /// Finds a Slopify server at what the user typed: every scheme guess probed in parallel,
    /// the first in guess order that answers wins.
    func findServer(_ typed: String, timeout: TimeInterval = Account.mainProbeTimeout) async -> URL? {
        await Self.findServer(typed, timeout: timeout) { [weak self] url, seconds in
            let client = APIClient(baseURL: url, session: self?.api.session)
            if let credential = Keychain.load(ProxyCredential.self, for: Self.proxyKey(url)) {
                client.proxyHeaderOrigin = url
                client.proxyHeaders = ["CF-Access-Client-Id": credential.clientId, "CF-Access-Client-Secret": credential.clientSecret]
            }
            return await client.healthzOK(timeout: seconds)
        }
    }

    static func findServer(_ typed: String, timeout: TimeInterval,
                           probe: @escaping @MainActor @Sendable (URL, TimeInterval) async -> Bool) async -> URL? {
        let tries = Address.candidates(typed)
        guard !tries.isEmpty else { return nil }
        var ok = Array(repeating: false, count: tries.count)
        await withTaskGroup(of: (Int, Bool).self) { g in
            for (i, u) in tries.enumerated() { g.addTask { (i, await probe(u, timeout)) } }
            for await (i, r) in g { ok[i] = r }
        }
        return ok.firstIndex(of: true).map { tries[$0] }
    }

    /// `GET {url}/api/healthz` answers `{ok: true}` within `timeout`.
    static func probe(_ url: URL, timeout: TimeInterval) async -> Bool {
        await APIClient(baseURL: url).healthzOK(timeout: timeout)
    }

    /// Signs in through `base`. `main` is the address to keep as the server address when it
    /// differs from `base` (set up at home: only the home address answered); `base` is then
    /// kept as the home address.
    func signIn(base: URL, main: URL? = nil, username: String, password: String) async throws {
        useProxyHeaders(base: base)
        api.baseURL = base; api.token = nil
        let r = try await api.login(username: username, password: password, device: Self.deviceName)
        adopt(r, base: base, main: main ?? base)
    }

    func pair(base: URL, main: URL? = nil, code: String) async throws {
        useProxyHeaders(base: base)
        api.baseURL = base; api.token = nil
        let r = try await api.pair(code: code, device: Self.deviceName)
        adopt(r, base: base, main: main ?? base)
    }

    func startOIDC(base: URL) async throws -> URL {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw NSError(domain: "SlopifyOIDC", code: 1, userInfo: [NSLocalizedDescriptionKey: "Could not prepare secure sign-in."])
        }
        let verifier = Self.base64URL(Data(bytes))
        let challenge = Self.base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
        useProxyHeaders(base: base)
        let client = APIClient(baseURL: base, session: api.session); client.accessToken = api.accessToken
        client.proxyHeaderOrigin = api.proxyHeaderOrigin; client.proxyHeaders = api.proxyHeaders
        client.proxyHeaderOrigin = api.proxyHeaderOrigin; client.proxyHeaders = api.proxyHeaders
        let start = try await client.startNativeOIDC(device: "Slopify · \(Self.deviceName)", challenge: challenge)
        Keychain.save(PendingOIDC(base: base.absoluteString, verifier: verifier), for: Self.oidcPendingKey)
        return start
    }

    func startCloudflareAccess(base: URL) async throws -> URL {
        let (url, pending) = try await CloudflareManagedOAuth.start(base: base, session: api.session)
        Keychain.save(CloudflareManagedOAuth.Stored(pending: pending), for: Self.accessKey(base))
        return url
    }

    func useCloudflareAccess(base: URL) {
        api.accessToken = Keychain.load(CloudflareManagedOAuth.Stored.self, for: Self.accessKey(base))?.tokens?.accessToken
    }

    func completeCloudflareAccess(callback: URL, base: URL) async throws {
        guard let stored = Keychain.load(CloudflareManagedOAuth.Stored.self, for: Self.accessKey(base)) else {
            throw NSError(domain: "CloudflareAccess", code: 2, userInfo: [NSLocalizedDescriptionKey: "Start Cloudflare Access sign-in again."])
        }
        let tokens = try await CloudflareManagedOAuth.complete(callback: callback, pending: stored.pending, session: api.session)
        Keychain.save(CloudflareManagedOAuth.Stored(pending: stored.pending, tokens: tokens), for: Self.accessKey(base))
        api.accessToken = tokens.accessToken
        cloudflareAccessNeedsLogin = false
        cloudflareAccessError = nil
        cloudflareAccessPromptSuppressed = false
        onAccessRestored?()
    }

    func dismissCloudflareAccessPrompt() {
        cloudflareAccessNeedsLogin = false
        cloudflareAccessPromptSuppressed = true
    }
    func dismissCloudflareAccessError() { cloudflareAccessError = nil }
    func retryCloudflareAccessLogin() {
        cloudflareAccessError = nil
        cloudflareAccessPromptSuppressed = false
        cloudflareAccessNeedsLogin = true
    }
    func reportCloudflareAccessError(_ error: Error) {
        cloudflareAccessNeedsLogin = false
        cloudflareAccessPromptSuppressed = true
        cloudflareAccessError = error.localizedDescription
    }

    /// Accept browser-only Access cookies for this app process, verify them, and keep them
    /// scoped to the exact server origin. The cookie is deliberately never written to Keychain.
    func acceptCloudflareAccessCookies(_ cookies: [HTTPCookie], base: URL) async throws {
        let allowed = Set(["CF_Authorization", "CF_Binding", "CF_AppSession", "CF_Session", "CF_Device", "cf_clearance"])
        let host = base.host?.lowercased() ?? ""
        let header = cookies.filter { cookie in
            let domain = cookie.domain.trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased()
            return allowed.contains(cookie.name) && (host == domain || host.hasSuffix(".\(domain)"))
        }
            .map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
        guard !header.isEmpty else {
            throw NSError(domain: "CloudflareAccess", code: 4, userInfo: [NSLocalizedDescriptionKey: "Cloudflare did not provide an Access session cookie for this server."])
        }
        api.accessCookieOrigin = base
        api.accessCookieHeader = header
        let probe = APIClient(baseURL: base, session: api.session)
        probe.accessCookieOrigin = base; probe.accessCookieHeader = header
        guard (try? await probe.healthz()) == true else {
            api.accessCookieOrigin = nil; api.accessCookieHeader = nil
            throw NSError(domain: "CloudflareAccess", code: 5, userInfo: [NSLocalizedDescriptionKey: "Cloudflare sign-in did not unlock the Slopify server. Check that you completed the Access login and try again."])
        }
        cloudflareAccessNeedsLogin = false
        cloudflareAccessError = nil
        cloudflareAccessPromptSuppressed = false
    }

    func reauthenticateCloudflareAccess() async {
        // Clear the prompt before starting so a failed preflight doesn't immediately reopen it.
        // The previous UI swallowed thrown errors, making a failed OAuth setup look like a dead
        // button and repeatedly presenting the same prompt.
        cloudflareAccessNeedsLogin = false
        cloudflareAccessError = nil
        cloudflareAccessPromptSuppressed = true
        do {
            guard let base = activeBase else {
                throw NSError(domain: "CloudflareAccess", code: 3,
                              userInfo: [NSLocalizedDescriptionKey: "The server address is unavailable. Try reconnecting to Slopify."])
            }
            let start = try await startCloudflareAccess(base: base)
            // Same system authentication web session used by Slopify SSO. It presents the
            // Cloudflare login page and returns to the app through slopify://access/complete.
            let callback = try await NativeOIDC.shared.authenticate(start, callbackHost: "access")
            try await completeCloudflareAccess(callback: callback, base: base)
        } catch {
            cloudflareAccessError = error.localizedDescription
        }
    }

    private func refreshCloudflareAccess() async -> Bool {
        let key = Self.accessKey(api.baseURL)
        guard let stored = Keychain.load(CloudflareManagedOAuth.Stored.self, for: key), let refresh = stored.tokens?.refreshToken else { return false }
        do {
            let refreshed = try await CloudflareManagedOAuth.refresh(stored.pending, refreshToken: refresh, session: api.session)
            let tokens = CloudflareManagedOAuth.Tokens(accessToken: refreshed.accessToken,
                refreshToken: refreshed.refreshToken ?? refresh, expiresAt: refreshed.expiresAt)
            Keychain.save(CloudflareManagedOAuth.Stored(pending: stored.pending, tokens: tokens), for: key)
            api.accessToken = tokens.accessToken
            return true
        } catch { return false }
    }

    private static func accessKey(_ base: URL) -> String {
        var c = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        c.path = ""; c.query = nil; c.fragment = nil
        return "cloudflare.access.\(c.string ?? base.absoluteString)"
    }

    func completeOIDC(ticket: String, base: URL, main: URL? = nil) async throws {
        let pending = Keychain.load(PendingOIDC.self, for: Self.oidcPendingKey)
        let verifier = pending?.base == base.absoluteString ? pending?.verifier : nil
        api.baseURL = base; api.token = nil
        useProxyHeaders(base: base)
        let r = try await api.exchangeOIDCTicket(ticket, verifier: verifier)
        adopt(r, base: base, main: main ?? base)
        if verifier != nil { Keychain.delete(Self.oidcPendingKey) }
    }

    private static func base64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    /// Invite sign-up, then the normal sign-in so the token carries this device's name.
    func register(base: URL, main: URL? = nil, invite: String, username: String, password: String) async throws {
        let client = APIClient(baseURL: base, session: api.session); client.accessToken = api.accessToken
        _ = try await client.register(invite: invite, username: username, password: password)
        try await signIn(base: base, main: main, username: username, password: password)
    }

    /// Demo servers hand out a guest; nil on a normal server.
    func tryDemo(base: URL) async -> Bool {
        useProxyHeaders(base: base)
        api.baseURL = base
        guard let r = try? await api.demoSignIn(device: Self.deviceName) else { return false }
        adopt(r, base: base); return true
    }

    private func adopt(_ r: LoginResponse, base: URL, main: URL? = nil) {
        let main = main ?? base
        let viaHome = Address.origin(main) != Address.origin(base) || main.path != base.path
        var s = Saved(main: main.absoluteString, home: viaHome ? base.absoluteString : nil, homeAuto: !viaHome,
                      token: r.token, user: r.user, demo: r.demo ?? false)
        let credential = Keychain.load(ProxyCredential.self, for: Self.proxyKey(main))
        s.cloudflareClientId = credential?.clientId
        s.cloudflareClientSecret = credential?.clientSecret
        saved = s; user = r.user; api.token = r.token; activeBase = base
        applyProxyHeaders(s)
        Keychain.save(s, for: Self.key)
        state = r.user.mustChangePassword == true ? .passwordChange : .signedIn
        Task { await refreshAfterSignIn() }
    }

    func changePassword(current: String?, new: String) async throws {
        try await api.changePassword(current: current, new: new)
        user?.mustChangePassword = false
        if var s = saved { s.user.mustChangePassword = false; saved = s; Keychain.save(s, for: Self.key) }
        state = .signedIn
        await refreshAfterSignIn()
    }

    /// Web App.jsx `logOut`: the session goes at once; the logout call runs on its own
    /// (offline it would otherwise hold the button for the whole request timeout).
    func signOut() async {
        let ending = APIClient(baseURL: api.baseURL, token: api.token, session: api.session)
        clear()
        Task { try? await ending.logout() }
    }

    private func signedOutRemotely() { clear() }
    /// The socket said the token is dead (4003).
    func signedOutBySession() { clear() }

    private func clear() {
        Keychain.delete(Self.key)
        api.accessCookieHeader = nil; api.accessCookieOrigin = nil
        saved = nil; user = nil; prefs = [:]; api.token = nil; state = .signedOut
    }

    /// On launch and foreground: check the token, refresh addresses + prefs.
    func refreshAfterSignIn() async {
        guard state != .signedOut else { return }
        if let me = try? await api.me() { user = me; if var s = saved { s.user = me; saved = s; Keychain.save(s, for: Self.key) } }
        guard state == .signedIn else { return }
        if let a = try? await api.serverAddresses(), var s = saved {
            s.key = a.key
            if s.homeAuto, !s.homeOff, let lan = a.lan.flatMap(Address.normalise), Address.origin(lan) != Address.origin(URL(string: s.main)!) {
                s.home = lan.absoluteString
            }
            saved = s; Keychain.save(s, for: Self.key)
        }
        if let p = try? await api.prefs() { prefs = p; persistPrefs() }
        await chooseAddress()
    }

    // MARK: home / main

    func setHome(_ url: URL?, off: Bool) {
        guard var s = saved else { return }
        s.home = url?.absoluteString; s.homeAuto = url == nil && !off; s.homeOff = off
        saved = s; Keychain.save(s, for: Self.key)
        Task { await chooseAddress() }
    }

    /// API.md §4.4: use home when it proves itself, else main.
    func chooseAddress() async {
        guard let s = saved, state == .signedIn, let main = URL(string: s.main) else { return }
        var target = main
        if !s.homeOff, let homeS = s.home, let home = URL(string: homeS), let key = s.key {
            let cellularOnly = path?.usesInterfaceType(.cellular) == true && path?.usesInterfaceType(.wifi) != true && path?.usesInterfaceType(.wiredEthernet) != true
            if !(cellularOnly && Address.isLANOnly(home)),
               await HomeProof.check(home: home, userId: s.user.id, keyHex: key, timeout: 1.5) {
                target = home
            }
        }
        if target != activeBase {
            activeBase = target; api.baseURL = target
            applyProxyHeaders(s)
            useCloudflareAccess(base: target)
            onBaseChanged?(target)
        }
    }

    // MARK: prefs

    func pref(_ key: String) -> JSONValue? { prefs[key] }

    /// Shallow patch: top-level keys replace. Nested objects must be passed whole (API.md §16).
    /// A failed PATCH is dropped; `patchPrefsThrowing` reports it.
    func patchPrefs(_ patch: [String: JSONValue]) async {
        try? await patchPrefsThrowing(patch)
    }

    /// Shown and relayed at once; the server's error comes back (the local value stays, as on
    /// the web, which toasts 'Could not save settings: {error}').
    func patchPrefsThrowing(_ patch: [String: JSONValue]) async throws {
        for (k, v) in patch { prefs[k] = v }
        persistPrefs()
        onPrefsPatched?(patch)
        prefs = try await api.patchPrefs(patch)
        persistPrefs()
    }

    /// A patch from another device (socket `prefs`).
    func applyRemotePrefs(_ patch: [String: JSONValue]) {
        for (k, v) in patch where !k.hasPrefix("_") { prefs[k] = v }
        persistPrefs()
    }

    private func persistPrefs() {
        guard var s = saved else { return }
        s.prefs = prefs
        saved = s
        Keychain.save(s, for: Self.key)
    }
}
