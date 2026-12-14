import AuthenticationServices
import UIKit

@MainActor
final class NativeOIDC: NSObject, ASWebAuthenticationPresentationContextProviding {
    static let shared = NativeOIDC()
    private var session: ASWebAuthenticationSession?

    func authenticate(_ url: URL, callbackHost: String = "oidc") async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            let auth = ASWebAuthenticationSession(url: url, callbackURLScheme: "slopify") { [weak self] callback, error in
                self?.session = nil
                if let error { continuation.resume(throwing: error); return }
                guard let callback,
                      callback.scheme == "slopify", callback.host == callbackHost, callback.path == "/complete" else {
                    continuation.resume(throwing: URLError(.badServerResponse)); return
                }
                continuation.resume(returning: callback)
            }
            auth.presentationContextProvider = self
            session = auth
            if !auth.start() {
                session = nil
                continuation.resume(throwing: URLError(.cannotOpenFile))
            }
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows).first(where: \.isKeyWindow) ?? UIWindow()
    }
}
