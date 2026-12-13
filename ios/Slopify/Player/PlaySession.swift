import Foundation

struct PlayMetadata: Codable, Hashable, Sendable {
    var title: String
    var artist: String
    var album: String?
}

struct PlaySession: Codable, Hashable, Sendable {
    var clientEventId: String
    var trackId: String
    var startedAt: Int64
    var listenedMs: Int64
    var endMs: Int64
    var durationMs: Int64?
    var completed: Bool
    var source: String
    var contextId: String?
    var metadata: PlayMetadata?

    init(trackId: String, startedAt: Int64, listenedMs: Int64 = 0, endMs: Int64 = 0,
         durationMs: Int64? = nil, completed: Bool = false, source: String = "offline",
         contextId: String? = nil, metadata: PlayMetadata? = nil,
         clientEventId: String = UUID().uuidString) {
        self.clientEventId = clientEventId; self.trackId = trackId; self.startedAt = startedAt
        self.listenedMs = listenedMs; self.endMs = endMs; self.durationMs = durationMs
        self.completed = completed; self.source = source; self.contextId = contextId; self.metadata = metadata
    }
}
