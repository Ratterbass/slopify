import AVFoundation
import Foundation
import UniformTypeIdentifiers

/// AVPlayer's native HTTP stack has no supported per-request header API. Route each HLS
/// playlist/segment through AVAssetResourceLoader so the Cloudflare bearer never enters a URL.
final class CloudflareAssetLoader: NSObject, AVAssetResourceLoaderDelegate, @unchecked Sendable {
    private let session: URLSession
    private let accessToken: @MainActor @Sendable () -> String?
    private let slopifyToken: @MainActor @Sendable () -> String?
    private let proxyHeaders: @MainActor @Sendable (URL) -> [String: String]
    private let refresh: @MainActor @Sendable () async -> String?

    init(accessToken: @escaping @MainActor @Sendable () -> String?, slopifyToken: @escaping @MainActor @Sendable () -> String?, proxyHeaders: @escaping @MainActor @Sendable (URL) -> [String: String] = { _ in [:] }, refresh: @escaping @MainActor @Sendable () async -> String?) {
        self.accessToken = accessToken
        self.slopifyToken = slopifyToken
        self.proxyHeaders = proxyHeaders
        self.refresh = refresh
        let config = URLSessionConfiguration.default
        config.waitsForConnectivity = false
        config.timeoutIntervalForRequest = 45
        self.session = URLSession(configuration: config)
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader, shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest) -> Bool {
        Task { await load(request) }
        return true
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader, didCancel request: AVAssetResourceLoadingRequest) { }

    private func load(_ loading: AVAssetResourceLoadingRequest) async {
        guard let requested = loading.request.url, let url = originURL(requested) else {
            loading.finishLoading(with: URLError(.badURL)); return
        }
        var request = URLRequest(url: url)
        if let dataRequest = loading.dataRequest, dataRequest.requestsAllDataToEndOfResource || dataRequest.requestedLength > 0 {
            let start = max(dataRequest.currentOffset, dataRequest.requestedOffset)
            let end = dataRequest.requestsAllDataToEndOfResource ? nil : start + Int64(dataRequest.requestedLength) - 1
            request.setValue(end.map { "bytes=\(start)-\($0)" } ?? "bytes=\(start)-", forHTTPHeaderField: "Range")
        }
        let accessHeaders = await proxyHeaders(url)
        let cookieMode = accessHeaders["Cookie"] != nil
        if !cookieMode, let token = await accessToken() {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            if let slopify = await slopifyToken() { request.setValue(slopify, forHTTPHeaderField: "X-Slopify-Token") }
        }
        for (name, value) in accessHeaders { request.setValue(value, forHTTPHeaderField: name) }
        do {
            var (data, response) = try await session.data(for: request)
            if !cookieMode, (response as? HTTPURLResponse)?.statusCode == 401, let renewed = await refresh() {
                request.setValue("Bearer \(renewed)", forHTTPHeaderField: "Authorization")
                if let slopify = await slopifyToken() { request.setValue(slopify, forHTTPHeaderField: "X-Slopify-Token") }
                (data, response) = try await session.data(for: request)
            }
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                loading.finishLoading(with: URLError(.badServerResponse)); return
            }
            if let info = loading.contentInformationRequest {
                let mime = http.mimeType ?? "application/octet-stream"
                info.contentType = UTType(mimeType: mime)?.identifier ?? "public.data"
                let total = http.value(forHTTPHeaderField: "Content-Range")?.split(separator: "/").last.flatMap { Int64($0) }
                info.contentLength = total ?? http.expectedContentLength
                info.isByteRangeAccessSupported = true
            }
            if isPlaylist(response: response, url: url) {
                data = rewritePlaylist(data, baseURL: url)
            }
            loading.dataRequest?.respond(with: data)
            loading.finishLoading()
        } catch { loading.finishLoading(with: error) }
    }

    private func originURL(_ url: URL) -> URL? {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false), parts.scheme == "slopify-access" else { return nil }
        parts.scheme = "https"
        return parts.url
    }

    private func isPlaylist(response: URLResponse, url: URL) -> Bool {
        url.pathExtension.lowercased() == "m3u8" || (response.mimeType?.lowercased().contains("mpegurl") ?? false)
    }

    private func rewritePlaylist(_ data: Data, baseURL: URL) -> Data {
        guard var text = String(data: data, encoding: .utf8) else { return data }
        let lines = text.components(separatedBy: .newlines).map { line -> String in
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, !trimmed.hasPrefix("#"), let url = URL(string: trimmed, relativeTo: baseURL)?.absoluteURL else { return line }
            return customURL(url)?.absoluteString ?? line
        }
        text = lines.joined(separator: "\n")
        guard let regex = try? NSRegularExpression(pattern: #"URI="([^"]+)""#) else { return Data(text.utf8) }
        let ns = text as NSString
        let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length)).reversed()
        for match in matches where match.numberOfRanges == 2 {
            let range = match.range(at: 1), value = ns.substring(with: range)
            guard let url = URL(string: value, relativeTo: baseURL)?.absoluteURL, let replacement = customURL(url)?.absoluteString else { continue }
            text = (text as NSString).replacingCharacters(in: range, with: replacement)
        }
        return Data(text.utf8)
    }

    private func customURL(_ url: URL) -> URL? {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false), ["http", "https"].contains(parts.scheme?.lowercased() ?? "") else { return nil }
        parts.scheme = "slopify-access"
        return parts.url
    }
}
