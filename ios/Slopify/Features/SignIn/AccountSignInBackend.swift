import Foundation

/// The real backend: `Account` for sign-in state, throwaway `APIClient`s for pre-sign-in calls.
@MainActor
final class AccountSignInBackend: SignInBackend {
    private let account: Account

    init(account: Account) { self.account = account }

    func probe(_ url: URL, timeout: TimeInterval) async -> Bool { await Account.probe(url, timeout: timeout) }

    func tryDemo(base: URL) async -> Bool { await account.tryDemo(base: base) }

    func signIn(base: URL, username: String, password: String) async throws {
        try await account.signIn(base: base, username: username, password: password)
    }

    func signIn(base: URL, main: URL, username: String, password: String) async throws {
        try await account.signIn(base: base, main: main, username: username, password: password)
    }

    func pair(base: URL, code: String) async throws { try await account.pair(base: base, code: code) }
    func pair(base: URL, main: URL, code: String) async throws { try await account.pair(base: base, main: main, code: code) }
    func passwordLoginEnabled(base: URL) async -> Bool { (try? await APIClient(baseURL: base).passwordLoginEnabled()) ?? true }
    func oidcConfig(base: URL) async -> (enabled: Bool, providerName: String?) {
        guard let config = try? await APIClient(baseURL: base).oidcConfig() else { return (false, nil) }
        return (config.enabled, config.providerName)
    }
    func oidcSignIn(base: URL, main: URL?) async throws {
        let client = APIClient(baseURL: base)
        let start = try await client.startNativeOIDC(device: "Slopify · \(Account.deviceName)")
        let callback = try await NativeOIDC.shared.authenticate(start)
        let parts = URLComponents(url: callback, resolvingAgainstBaseURL: false)
        if parts?.queryItems?.contains(where: { $0.name == "error" }) == true {
            throw NSError(domain: "SlopifyOIDC", code: 2, userInfo: [NSLocalizedDescriptionKey: L("Single sign-on failed. Please try again.")])
        }
        guard let ticket = parts?.queryItems?.first(where: { $0.name == "ticket" })?.value, !ticket.isEmpty else {
            throw NSError(domain: "SlopifyOIDC", code: 3, userInfo: [NSLocalizedDescriptionKey: L("The sign-in response was incomplete.")])
        }
        try await account.completeOIDC(ticket: ticket, base: base, main: main)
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
}
