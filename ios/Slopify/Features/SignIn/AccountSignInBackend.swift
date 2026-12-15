import Foundation

/// The real backend: `Account` for sign-in state, throwaway `APIClient`s for pre-sign-in calls.
@MainActor
final class AccountSignInBackend: SignInBackend {
    private let account: Account

    init(account: Account) { self.account = account }

    private(set) var accessRequired = false
    func probe(_ url: URL, timeout: TimeInterval) async -> Bool {
        account.useCloudflareAccess(base: url)
        let client = client(base: url)
        client.onAccessRequired = { [weak self] in self?.accessRequired = true }
        return await client.healthzOK(timeout: timeout)
    }
    func cloudflareAccessRequired(base: URL) -> Bool { accessRequired }
    func cloudflareAccessSignIn(base: URL) async throws {
        let start = try await account.startCloudflareAccess(base: base)
        let callback = try await NativeOIDC.shared.authenticate(start, callbackHost: "access")
        try await account.completeCloudflareAccess(callback: callback, base: base)
        accessRequired = false
    }
    func completeCloudflareAccess(callback: URL, base: URL) async throws {
        try await account.completeCloudflareAccess(callback: callback, base: base)
        accessRequired = false
    }

    func tryDemo(base: URL) async -> Bool { await account.tryDemo(base: base) }

    func signIn(base: URL, username: String, password: String) async throws {
        try await account.signIn(base: base, username: username, password: password)
    }

    func signIn(base: URL, main: URL, username: String, password: String) async throws {
        try await account.signIn(base: base, main: main, username: username, password: password)
    }

    func pair(base: URL, code: String) async throws { try await account.pair(base: base, code: code) }
    func pair(base: URL, main: URL, code: String) async throws { try await account.pair(base: base, main: main, code: code) }
    func passwordLoginEnabled(base: URL) async -> Bool {
        let client = client(base: base)
        return (try? await client.passwordLoginEnabled()) ?? true
    }
    func oidcConfig(base: URL) async -> (enabled: Bool, providerName: String?) {
        let client = client(base: base)
        client.onAccessRequired = { [weak self] in self?.accessRequired = true }
        do {
            let config = try await client.oidcConfig()
            return (config.enabled, config.providerName)
        } catch {
            return (false, nil)
        }
    }
    func oidcSignIn(base: URL, main: URL?) async throws {
        let start = try await account.startOIDC(base: base)
        let callback = try await NativeOIDC.shared.authenticate(start)
        switch NativeOIDCCallback.parse(callback) {
        case .providerError:
            throw NSError(domain: "SlopifyOIDC", code: 2, userInfo: [NSLocalizedDescriptionKey: L("Single sign-on failed. Please try again.")])
        case .invalid:
            throw NSError(domain: "SlopifyOIDC", code: 3, userInfo: [NSLocalizedDescriptionKey: L("The sign-in response was incomplete.")])
        case .ticket(let ticket):
            try await account.completeOIDC(ticket: ticket, base: base, main: main)
        }
    }

    /// Web Login: register, then the normal sign-in (so the token carries this device's name).
    func register(base: URL, invite: String, username: String, password: String) async throws {
        try await account.register(base: base, invite: invite, username: username, password: password)
    }

    func register(base: URL, main: URL, invite: String, username: String, password: String) async throws {
        try await account.register(base: base, main: main, invite: invite, username: username, password: password)
    }

    func changePassword(new: String) async throws {
        try await account.changePassword(current: nil, new: new)
    }

    func setHome(_ url: URL) { account.setHome(url, off: false) }

    private func client(base: URL) -> APIClient {
        APIClient(baseURL: base, session: account.api.session).withAccess(from: account.api)
    }
}

private extension APIClient {
    func withAccess(from source: APIClient) -> APIClient {
        accessToken = source.accessToken
        proxyHeaders = source.proxyHeaders
        proxyHeaderOrigin = source.proxyHeaderOrigin
        return self
    }
}
