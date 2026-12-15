import Foundation
import CryptoKit

/// Cloudflare Access public native client. Its token is deliberately separate from Slopify OIDC.
struct CloudflareManagedOAuth {
    static let callback = URL(string: "slopify://access/complete")!

    struct Pending: Codable {
        let clientId: String
        let verifier: String
        let state: String
        let authorizationEndpoint: URL
        let tokenEndpoint: URL
        let resource: String
    }
    struct Tokens: Codable {
        let accessToken: String
        let refreshToken: String?
        let expiresAt: Date
    }
    struct Stored: Codable { var pending: Pending; var tokens: Tokens? }

    static func start(base: URL, session: URLSession) async throws -> (URL, Pending) {
        guard base.scheme == "https", let host = base.host else { throw error("Cloudflare Access requires an HTTPS server address.") }
        var root = URLComponents(); root.scheme = "https"; root.host = host; root.port = base.port
        guard let origin = root.url else { throw error("Invalid server address.") }
        let metadataURL = origin.appending(path: ".well-known/oauth-authorization-server")
        let (data, response) = try await session.data(from: metadataURL)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            throw error("Cloudflare OAuth discovery failed (HTTP \((response as? HTTPURLResponse)?.statusCode ?? 0)). Confirm Managed OAuth is enabled for this Access application.")
        }
        let metadata: [String: Any]
        do { metadata = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:] }
        catch { throw Self.error("Cloudflare OAuth discovery returned a non-JSON response. Confirm the Access app is configured for Managed OAuth and that its discovery endpoint is reachable.") }
        guard let authText = metadata["authorization_endpoint"] as? String,
              let tokenText = metadata["token_endpoint"] as? String,
              let registrationText = metadata["registration_endpoint"] as? String,
              let auth = secure(authText), let token = secure(tokenText), let registration = secure(registrationText) else {
            throw error("Cloudflare Access did not provide valid OAuth endpoints.")
        }
        let pkce = makePKCE()
        let verifier = pkce.verifier
        let challenge = pkce.challenge
        let state = random(bytes: 24)
        let payload: [String: Any] = ["client_name": "Slopify iOS", "redirect_uris": [callback.absoluteString],
                                      "token_endpoint_auth_method": "none", "grant_types": ["authorization_code", "refresh_token"],
                                      "response_types": ["code"], "resource": origin.absoluteString]
        var request = URLRequest(url: registration)
        request.httpMethod = "POST"; request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (registered, registrationResponse) = try await session.data(for: request)
        let registrationStatus = (registrationResponse as? HTTPURLResponse)?.statusCode ?? 0
        guard registrationStatus == 200 || registrationStatus == 201 else {
            throw error("Cloudflare rejected native client registration (HTTP \(registrationStatus)). Enable dynamic client registration and allow the redirect URI \(callback.absoluteString) in the Access application.")
        }
        let registrationJSON: [String: Any]
        do { registrationJSON = try JSONSerialization.jsonObject(with: registered) as? [String: Any] ?? [:] }
        catch { throw Self.error("Cloudflare client registration returned a non-JSON response (HTTP \(registrationStatus)). Check Managed OAuth and Dynamic Client Registration for this Access app.") }
        guard let clientId = registrationJSON["client_id"] as? String, !clientId.isEmpty, clientId.count <= 512 else {
            throw error("Cloudflare client registration did not return a client_id. Check the Access app's dynamic client registration settings and allowed redirect URI.")
        }
        let pending = Pending(clientId: clientId, verifier: verifier, state: state, authorizationEndpoint: auth, tokenEndpoint: token, resource: origin.absoluteString)
        var c = URLComponents(url: auth, resolvingAgainstBaseURL: false)!
        c.queryItems = (c.queryItems ?? []) + [URLQueryItem(name: "client_id", value: clientId), URLQueryItem(name: "redirect_uri", value: callback.absoluteString),
            URLQueryItem(name: "response_type", value: "code"), URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "code_challenge", value: challenge), URLQueryItem(name: "code_challenge_method", value: "S256"), URLQueryItem(name: "resource", value: origin.absoluteString)]
        guard let url = c.url else { throw error("Could not build the Cloudflare Access sign-in URL.") }
        return (url, pending)
    }

    static func complete(callback url: URL, pending: Pending, session: URLSession) async throws -> Tokens {
        guard let code = callbackCode(url, expectedState: pending.state) else { throw error("Cloudflare Access sign-in response was invalid or incomplete.") }
        return try await tokenRequest(pending.tokenEndpoint, ["grant_type": "authorization_code", "client_id": pending.clientId, "code": code,
            "redirect_uri": callback.absoluteString, "code_verifier": pending.verifier, "resource": pending.resource], session: session)
    }

    static func callbackCode(_ url: URL, expectedState: String) -> String? {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false), parts.scheme == "slopify", parts.host == "access", parts.path == "/complete", parts.port == nil,
              parts.user == nil, parts.password == nil, parts.fragment == nil else { return nil }
        let items = parts.queryItems ?? []
        guard items.filter({ $0.name == "state" }).compactMap(\.value) == [expectedState],
              !items.contains(where: { $0.name == "error" }),
              let code = items.filter({ $0.name == "code" }).compactMap(\.value).only,
              !code.isEmpty, code.count <= 2048 else { return nil }
        return code
    }

    /// Cloudflare's authorization endpoint requires an S256 challenge whose first
    /// character is alphanumeric. Retry rather than sending a URL it may parse badly.
    static func makePKCE(verifierCandidates: () -> String = { random(bytes: 32) },
                         challengeFor: (String) -> String = { Data(SHA256.hash(data: Data($0.utf8))).base64URL }) -> (verifier: String, challenge: String) {
        while true {
            let verifier = verifierCandidates()
            let challenge = challengeFor(verifier)
            guard let first = challenge.utf8.first,
                  (first >= 48 && first <= 57) || (first >= 65 && first <= 90) || (first >= 97 && first <= 122) else { continue }
            return (verifier, challenge)
        }
    }

    static func refresh(_ pending: Pending, refreshToken: String, session: URLSession) async throws -> Tokens {
        try await tokenRequest(pending.tokenEndpoint, ["grant_type": "refresh_token", "client_id": pending.clientId, "refresh_token": refreshToken, "resource": pending.resource], session: session)
    }

    private static func tokenRequest(_ url: URL, _ values: [String: String], session: URLSession) async throws -> Tokens {
        var request = URLRequest(url: url); request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        var form = URLComponents(); form.queryItems = values.map { URLQueryItem(name: $0.key, value: $0.value) }
        request.httpBody = form.percentEncodedQuery?.data(using: .utf8)
        let (data, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let access = json["access_token"] as? String, !access.isEmpty, access.count <= 8192, !access.contains(where: \.isWhitespace) else {
            throw error("Cloudflare Access token exchange failed.")
        }
        let expires = (json["expires_in"] as? NSNumber)?.doubleValue ?? 900
        return Tokens(accessToken: access, refreshToken: json["refresh_token"] as? String, expiresAt: Date().addingTimeInterval(min(max(expires, 30), 86_400)))
    }

    private static func secure(_ text: String) -> URL? { guard let url = URL(string: text), url.scheme == "https", url.host != nil, url.user == nil, url.fragment == nil else { return nil }; return url }
    private static func random(bytes: Int) -> String { Data((0..<bytes).map { _ in UInt8.random(in: .min ... .max) }).base64URL }
    private static func error(_ message: String) -> NSError { NSError(domain: "CloudflareAccess", code: 1, userInfo: [NSLocalizedDescriptionKey: message]) }
}

private extension Data {
    var base64URL: String { base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "") }
}
private extension Array where Element == String { var only: String? { count == 1 ? first : nil } }
