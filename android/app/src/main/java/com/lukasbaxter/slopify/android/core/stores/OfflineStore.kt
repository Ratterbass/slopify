package com.lukasbaxter.slopify.android.core.stores

import com.lukasbaxter.slopify.android.core.api.ApiClient
import com.lukasbaxter.slopify.android.core.api.postPlay
import com.lukasbaxter.slopify.android.core.model.Track
import com.lukasbaxter.slopify.android.core.model.asBool
import com.lukasbaxter.slopify.android.core.model.asString
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import java.security.MessageDigest

/** Account-scoped offline audio. Network playback is deliberately not retained implicitly. */
class OfflineStore(private val root: File) {
    @Serializable data class Entry(val track: Track, val quality: String, val norm: String?, val file: String)
    @Serializable data class Collection(val id: String, val name: String, val kind: String, val trackIds: List<String>)
    @Serializable data class Play(val id: String, val at: Double)
    @Serializable data class Index(val entries: Map<String, Entry> = emptyMap(), val collections: List<Collection> = emptyList(), val plays: List<Play> = emptyList())
    data class Snapshot(val savedTrackIds: Set<String> = emptySet(), val downloading: String? = null, val completed: Int = 0, val total: Int = 0)

    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val mutableState = MutableStateFlow(Snapshot())
    val state: StateFlow<Snapshot> = mutableState.asStateFlow()
    private var scopeDir: File? = null
    private var index = Index()

    @Synchronized fun attach(server: String?, userId: String?) {
        scopeDir = if (server != null && userId != null) File(root, "${key(server)}/${key(userId)}").also { it.mkdirs() } else null
        index = load()
        mutableState.value = Snapshot(index.entries.keys, total = index.entries.size, completed = index.entries.size)
    }

    @Synchronized fun file(trackId: String): File? {
        val saved = index.entries[trackId] ?: return null
        return File(scopeDir ?: return null, saved.file).takeIf { it.isFile }
    }

    @Synchronized fun normalizationBaked(trackId: String): Boolean = index.entries[trackId]?.norm != null
    @Synchronized fun hasCollection(id: String): Boolean = index.collections.any { it.id == id }
    @Synchronized fun collections(): List<Collection> = index.collections.toList()
    @Synchronized fun tracks(collection: Collection): List<Track> = collection.trackIds.mapNotNull { id ->
        val saved = index.entries[id] ?: return@mapNotNull null
        if (File(scopeDir ?: return@mapNotNull null, saved.file).isFile) saved.track else null
    }

    suspend fun save(api: ApiClient, id: String, name: String, kind: String, tracks: List<Track>, prefs: Map<String, kotlinx.serialization.json.JsonElement>) {
        require(tracks.size <= MAX_TRACKS) { "A download can contain at most $MAX_TRACKS songs" }
        val dir = scopeDir ?: error("Sign in to save music offline")
        val deduped = tracks.distinctBy { it.id }
        val qualityRaw = prefs["downloadQuality"].asString() ?: "original"
        val quality = qualityRaw.takeIf { it in setOf("original", "high", "normal", "low") } ?: "original"
        val profile = mapOf("high" to "aac-320", "normal" to "aac-160", "low" to "aac-96")[quality]
        val normalize = prefs["normalize"].asBool() != false
        val norm = if (profile != null && normalize) if (kind == "album") "album" else "track" else null
        mutableState.value = Snapshot(index.entries.keys, id, 0, deduped.size)
        try {
            for ((n, track) in deduped.withIndex()) {
                val old = synchronized(this) { index.entries[track.id] }
                if (old != null && old.quality == quality && old.norm == norm && File(dir, old.file).isFile) {
                    mutableState.value = Snapshot(index.entries.keys, id, n + 1, deduped.size)
                    continue
                }
                val target = File(dir, "${key(track.id)}.${if (profile == null) "audio" else "m4a"}")
                val temp = File(dir, target.name + ".part")
                val url = if (profile == null) api.downloadUrl(track.id) else api.wholeFileUrl(track.id, profile, norm)
                withContext(Dispatchers.IO) {
                    val request = okhttp3.Request.Builder().url(url).header("Accept", "*/*").build()
                    api.http.newCall(request).execute().use { response ->
                        if (!response.isSuccessful) error("Download failed (${response.code})")
                        val body = response.body ?: error("Empty download")
                        temp.outputStream().use { out -> body.byteStream().copyTo(out) }
                    }
                    if (!temp.renameTo(target)) error("Could not save downloaded song")
                }
                synchronized(this) {
                    index = index.copy(entries = index.entries + (track.id to Entry(track, quality, norm, target.name)))
                    persist()
                }
                mutableState.value = Snapshot(index.entries.keys, id, n + 1, deduped.size)
            }
            synchronized(this) {
                val old = index.collections.filterNot { it.id == id }
                index = index.copy(collections = listOf(Collection(id, name, kind, deduped.map { it.id })) + old)
                persist()
            }
        } finally {
            mutableState.value = Snapshot(index.entries.keys, total = index.entries.size, completed = index.entries.size)
        }
    }

    @Synchronized fun removeCollection(id: String) {
        val kept = index.collections.filterNot { it.id == id }
        val retainedIds = kept.flatMap { it.trackIds }.toSet()
        val removed = index.entries.filterKeys { it !in retainedIds }
        removed.values.forEach { File(scopeDir ?: return, it.file).delete() }
        index = index.copy(entries = index.entries - removed.keys, collections = kept)
        persist()
        mutableState.value = Snapshot(index.entries.keys, total = index.entries.size, completed = index.entries.size)
    }

    @Synchronized fun removeTrack(id: String) {
        index.entries[id]?.let { File(scopeDir ?: return, it.file).delete() }
        index = index.copy(entries = index.entries - id, collections = index.collections.map { it.copy(trackIds = it.trackIds - id) })
        persist()
        mutableState.value = Snapshot(index.entries.keys, total = index.entries.size, completed = index.entries.size)
    }

    @Synchronized fun recordPlay(trackId: String, at: Double) {
        index = index.copy(plays = (index.plays + Play(trackId, at)).takeLast(500))
        persist()
    }

    suspend fun flushPlays(api: ApiClient) {
        while (true) {
            val play = synchronized(this) { index.plays.firstOrNull() } ?: return
            try { api.postPlay(play.id, play.at, "offline") } catch (_: Exception) { return }
            synchronized(this) {
                if (index.plays.firstOrNull() == play) {
                    index = index.copy(plays = index.plays.drop(1))
                    persist()
                }
            }
        }
    }

    private fun load(): Index = try { File(scopeDir, "index.json").takeIf { it.isFile }?.readText()?.let { json.decodeFromString<Index>(it) } ?: Index() } catch (_: Exception) { Index() }
    private fun persist() { scopeDir?.let { File(it, "index.json").writeText(json.encodeToString(index)) } }
    private fun key(value: String): String = MessageDigest.getInstance("SHA-256").digest(value.toByteArray()).take(16).joinToString("") { "%02x".format(it) }

    companion object { const val MAX_TRACKS = 2_000 }
}
