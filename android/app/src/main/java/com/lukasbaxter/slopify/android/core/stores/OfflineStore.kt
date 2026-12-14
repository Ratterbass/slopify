package com.lukasbaxter.slopify.android.core.stores

import com.lukasbaxter.slopify.android.core.api.ApiClient
import com.lukasbaxter.slopify.android.core.api.postPlayEvents
import com.lukasbaxter.slopify.android.core.model.PlaySession
import com.lukasbaxter.slopify.android.core.model.PlayMetadata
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
import java.io.FileOutputStream
import java.security.MessageDigest

/** Account-scoped offline audio. Network playback is deliberately not retained implicitly. */
class OfflineStore(
    private val root: File,
    private val freeSpace: () -> Long? = { root.usableSpace.takeIf { it > 0 } },
) {
    @Serializable data class Entry(val track: Track, val quality: String, val norm: String?, val file: String, val bytes: Long = 0, val sha256: String? = null, val etag: String? = null)
    @Serializable data class Collection(val id: String, val name: String, val kind: String, val trackIds: List<String>)
    @Serializable data class Play(
        val id: String,
        val at: Double,
        val eventId: String? = null,
        val listenedMs: Long = 0,
        val endMs: Long = 0,
        val durationMs: Long? = null,
        val completed: Boolean = false,
        val contextId: String? = null,
        val metadata: PlayMetadata? = null,
    )
    @Serializable data class Index(
        val entries: Map<String, Entry> = emptyMap(),
        val collections: List<Collection> = emptyList(),
        val plays: List<Play> = emptyList(),
        val pending: Set<String> = emptySet(),
    )
    data class Snapshot(
        val savedTrackIds: Set<String> = emptySet(),
        val downloading: String? = null,
        val completed: Int = 0,
        val total: Int = 0,
        val paused: Boolean = false,
        val pendingPlayCount: Int = 0,
        val playSyncError: String? = null,
        val downloadError: String? = null,
    )
    class NoRoom(val need: Long, val free: Long) :
        IllegalStateException("Not enough room: needs about %.1f GB, %.1f GB free".format(need / 1e9, free / 1e9))

    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val mutableState = MutableStateFlow(Snapshot())
    val state: StateFlow<Snapshot> = mutableState.asStateFlow()
    private var scopeDir: File? = null
    private var index = Index()
    private var generation = 0L
    private var activeJobId: String? = null

    @Synchronized fun attach(server: String?, userId: String?) {
        scopeDir = if (server != null && userId != null) File(root, "${key(server)}/${key(userId)}").also { it.mkdirs() } else null
        index = load()
        mutableState.value = Snapshot(
            downloadedIds(), total = index.entries.size, completed = downloadedIds().size,
            pendingPlayCount = index.plays.size,
        )
    }

    @Synchronized fun file(trackId: String): File? {
        val saved = index.entries[trackId] ?: return null
        return File(scopeDir ?: return null, saved.file).takeIf { it.isFile }
    }

    /** Album and artist ids represented by files on this device, including individual tracks. */
    @Synchronized fun downloadedLibraryIds(): Set<String> = index.entries.values
        .filter { it.file.isNotEmpty() }
        .flatMap { saved -> listOfNotNull(saved.track.albumId.takeIf(String::isNotEmpty)) + saved.track.artistIds }
        .toSet()

    /** Track metadata for every verified file, independent of collection/favorite membership. */
    @Synchronized fun downloadedTracks(): List<Track> = index.entries.values
        .filter { it.file.isNotEmpty() }
        .map { it.track }
        .sortedWith(compareBy<Track, String>(String.CASE_INSENSITIVE_ORDER) { track -> track.title }.thenBy { track -> track.id })

    /** Verify completed files before resuming the download queue; damaged copies become pending. */
    suspend fun repairFiles() = withContext(Dispatchers.IO) {
        val (dir, savedEntries) = synchronized(this@OfflineStore) { scopeDir to index.entries.toMap() }
        dir ?: return@withContext
        val invalid = savedEntries.filter { (_, entry) ->
            if (entry.file.isEmpty()) return@filter false
            val file = File(dir, entry.file)
            val validName = file.parentFile == dir && file.name == entry.file
            !(validName && file.isFile && file.length() == entry.bytes &&
                !entry.sha256.isNullOrBlank() && sha256(file) == entry.sha256)
        }
        if (invalid.isEmpty()) return@withContext
        synchronized(this@OfflineStore) {
            if (scopeDir != dir) return@synchronized
            val entries = index.entries.toMutableMap()
            var changed = false
            for ((id, observed) in invalid) {
                val entry = entries[id] ?: continue
                if (entry.file == observed.file && entry.sha256 == observed.sha256) {
                    val file = File(dir, entry.file)
                    if (file.parentFile == dir) file.delete()
                    entries[id] = entry.copy(file = "", bytes = 0, sha256 = null, etag = null)
                    changed = true
                }
            }
            if (changed) {
                index = index.copy(entries = entries)
                persist()
                mutableState.value = Snapshot(downloadedIds(), total = index.entries.size, completed = downloadedIds().size)
            }
        }
    }

    @Synchronized fun normalizationBaked(trackId: String): Boolean = index.entries[trackId]?.norm != null
    @Synchronized fun hasCollection(id: String): Boolean = index.collections.any { it.id == id }
    @Synchronized fun collections(): List<Collection> = index.collections.toList()
    @Synchronized internal fun pendingIds(): Set<String> = index.pending.toSet()
    internal fun estimateBytes(tracks: List<Track>, prefs: Map<String, kotlinx.serialization.json.JsonElement>): Long {
        val quality = prefs["downloadQuality"].asString() ?: "original"
        val rate = if (quality in setOf("high", "normal", "low")) 40_000 else 120_000
        return tracks.sumOf { (it.durationMs / 1000.0 * rate).toLong() }
    }
    @Synchronized fun downloadedBytes(): Long = index.entries.values.sumOf { it.bytes }
    @Synchronized fun downloadedBytes(collection: Collection): Long = collection.trackIds.sumOf { index.entries[it]?.bytes ?: 0L }
    @Synchronized fun tracks(collection: Collection): List<Track> = collection.trackIds.mapNotNull { id ->
        val saved = index.entries[id] ?: return@mapNotNull null
        if (File(scopeDir ?: return@mapNotNull null, saved.file).isFile) saved.track else null
    }

    suspend fun save(api: ApiClient, id: String, name: String, kind: String, tracks: List<Track>, prefs: Map<String, kotlinx.serialization.json.JsonElement>) {
        require(tracks.size <= MAX_TRACKS) { "A download can contain at most $MAX_TRACKS songs" }
        val dir = scopeDir ?: error("Sign in to save music offline")
        val need = estimateBytes(tracks, prefs)
        val free = freeSpace()
        if (free != null && free < need) throw NoRoom(need, free)
        val jobGeneration = synchronized(this) {
            require(activeJobId == null || activeJobId == id) { "Another offline download is already running" }
            activeJobId = id
            generation
        }
        val deduped = tracks.distinctBy { it.id }
        val qualityRaw = prefs["downloadQuality"].asString() ?: "original"
        val quality = qualityRaw.takeIf { it in setOf("original", "high", "normal", "low") } ?: "original"
        val profile = mapOf("high" to "aac-320", "normal" to "aac-160", "low" to "aac-96")[quality]
        val normalize = prefs["normalize"].asBool() != false
        val norm = if (profile != null && normalize) if (kind == "album") "album" else "track" else null
        synchronized(this) {
            val savedCollection = Collection(id, name, kind, deduped.map { it.id })
            index = index.copy(
                collections = listOf(savedCollection) + index.collections.filterNot { it.id == id },
                entries = index.entries + deduped.associate { track -> track.id to (index.entries[track.id]?.takeIf { old -> old.quality == quality && old.norm == norm && old.file.isNotEmpty() && File(dir, old.file).isFile } ?: Entry(track, quality, norm, "")) },
                pending = index.pending + id,
            )
            persist()
        }
        mutableState.value = Snapshot(downloadedIds(), id, 0, deduped.size, downloadError = null)
        try {
            for ((n, track) in deduped.withIndex()) {
                val old = synchronized(this) { index.entries[track.id] }
                if (old != null && old.quality == quality && old.norm == norm && File(dir, old.file).isFile) {
                    mutableState.value = Snapshot(downloadedIds(), id, n + 1, deduped.size)
                    continue
                }
                val base = key("${track.id}|$quality|${norm ?: "none"}")
                val temp = File(dir, "$base.part")
                val url = api.offlineDownloadUrl(track.id, profile ?: "original", norm)
                val result = withContext(Dispatchers.IO) {
                    val offset = temp.length()
                    val builder = okhttp3.Request.Builder().url(url).header("Accept", "*/*")
                    val accessHeaders = api.proxyHeadersFor(url.toString())
                    accessHeaders.forEach { (name, value) -> builder.header(name, value) }
                    val cookieMode = accessHeaders.containsKey("Cookie")
                    if (!cookieMode) api.accessToken?.let { builder.header("Authorization", "Bearer $it") }
                    api.token?.let { builder.header(if (api.accessToken == null && !cookieMode) "Authorization" else "X-Slopify-Token", if (api.accessToken == null && !cookieMode) "Bearer $it" else it) }
                    if (offset > 0) {
                        builder.header("Range", "bytes=$offset-")
                        temp.resolveSibling(temp.name + ".etag").takeIf { it.isFile }?.readText()?.takeIf { it.isNotBlank() }?.let { builder.header("If-Range", it) }
                    }
                    val request = builder.build()
                    api.http.newCall(request).execute().use { response ->
                        if (response.code == 416) { temp.delete(); error("Resume range is no longer valid") }
                        if (!response.isSuccessful) {
                            val detail = response.body?.string()?.take(240)?.trim().orEmpty()
                            error("Download failed (${response.code})${if (detail.isNotEmpty()) ": $detail" else ""}")
                        }
                        val body = response.body ?: error("Empty download")
                        if (offset > 0 && response.code == 200) temp.delete()
                        val append = offset > 0 && response.code == 206
                        val outFile = temp
                        response.header("ETag")?.let { outFile.resolveSibling(outFile.name + ".etag").writeText(it) }
                        val digest = MessageDigest.getInstance("SHA-256")
                        if (append) outFile.inputStream().use { prior ->
                            val priorBytes = ByteArray(64 * 1024)
                            while (true) { val n = prior.read(priorBytes); if (n < 0) break; digest.update(priorBytes, 0, n) }
                        }
                        var count = if (append) offset else 0L
                        body.byteStream().use { input -> FileOutputStream(outFile, append).use { output ->
                            val buffer = ByteArray(64 * 1024)
                            while (true) {
                                val n = input.read(buffer)
                                if (n < 0) break
                                output.write(buffer, 0, n); digest.update(buffer, 0, n); count += n
                            }
                        } }
                        val expected = response.header("Content-Range")?.substringAfterLast('/')?.toLongOrNull() ?: body.contentLength().takeIf { it >= 0 }?.let { it + if (append) offset else 0L }
                        if (expected != null && count != expected) error("Incomplete download")
                        val ext = when (response.header("Content-Type")?.substringBefore(';')?.lowercase()) {
                            "audio/flac", "audio/x-flac" -> "flac"
                            "audio/mpeg", "audio/mp3" -> "mp3"
                            "audio/wav", "audio/x-wav", "audio/wave" -> "wav"
                            "audio/aiff", "audio/x-aiff" -> "aiff"
                            "audio/aac", "audio/aacp" -> "aac"
                            else -> if (profile == null) "m4a" else "m4a"
                        }
                        val target = File(dir, "$base.$ext")
                        if (target.exists()) target.delete()
                        if (!temp.renameTo(target)) error("Could not save downloaded song")
                        target.resolveSibling(target.name + ".etag").delete()
                        Triple(target, count, digest.digest().joinToString("") { "%02x".format(it) })
                    }
                }
                synchronized(this) {
                    if (generation != jobGeneration) {
                        result.first.delete()
                        return
                    }
                    val previous = index.entries[track.id]?.file
                    index = index.copy(entries = index.entries + (track.id to Entry(track, quality, norm, result.first.name, result.second, result.third, null)))
                    persist()
                    if (!previous.isNullOrEmpty() && previous != result.first.name) File(dir, previous).delete()
                }
                mutableState.value = Snapshot(downloadedIds(), id, n + 1, deduped.size)
            }
            synchronized(this) {
                if (generation == jobGeneration) {
                    index = index.copy(pending = index.pending - id)
                }
                persist()
            }
        } finally {
            synchronized(this) {
                if (activeJobId == id) activeJobId = null
            }
            val paused = mutableState.value.paused
            mutableState.value = Snapshot(
                downloadedIds(),
                downloading = if (paused) id else null,
                total = index.entries.size,
                completed = downloadedIds().size,
                paused = paused,
                downloadError = mutableState.value.downloadError,
            )
        }
    }

    suspend fun resumeDownloads(api: ApiClient, prefs: Map<String, kotlinx.serialization.json.JsonElement>) {
        mutableState.value = mutableState.value.copy(paused = false)
        val pending = synchronized(this) {
            val missing = index.collections.filter { c -> c.trackIds.any { index.entries[it]?.file.isNullOrEmpty() } }.map { it.id }
            (index.pending + missing).mapNotNull { id -> index.collections.firstOrNull { it.id == id } }
        }
        for (collection in pending) {
            val tracks = synchronized(this) { collection.trackIds.mapNotNull { index.entries[it]?.track } }
            if (tracks.isNotEmpty()) runCatching { save(api, collection.id, collection.name, collection.kind, tracks, prefs) }
                .onFailure { error -> mutableState.value = mutableState.value.copy(downloadError = error.message ?: "Download failed") }
        }
    }

    /** Pause the active download without forgetting the pending collection. */
    @Synchronized fun pauseDownloads() {
        generation++
        mutableState.value = mutableState.value.copy(paused = true)
    }

    /** Cancel a collection's pending download and remove its saved collection. */
    fun cancelDownload(id: String) = removeCollection(id)

    @Synchronized fun removeCollection(id: String) {
        if (activeJobId == id) generation++
        val kept = index.collections.filterNot { it.id == id }
        val retainedIds = kept.flatMap { it.trackIds }.toSet()
        val removed = index.entries.filterKeys { it !in retainedIds }
        removed.values.forEach { if (it.file.isNotEmpty()) File(scopeDir ?: return, it.file).delete() }
        index = index.copy(entries = index.entries - removed.keys, collections = kept, pending = index.pending - id)
        persist()
        mutableState.value = Snapshot(
            downloadedIds(),
            total = index.entries.size,
            completed = downloadedIds().size,
            paused = mutableState.value.paused && index.pending.isNotEmpty(),
        )
    }

    @Synchronized fun removeAll() {
        val dir = scopeDir
        generation++
        if (dir != null) index.entries.values.forEach { entry -> if (entry.file.isNotEmpty()) File(dir, entry.file).delete() }
        index = index.copy(entries = emptyMap(), collections = emptyList(), pending = emptySet())
        persist()
        mutableState.value = Snapshot()
    }

    @Synchronized fun removeTrack(id: String) {
        index.entries[id]?.takeIf { it.file.isNotEmpty() }?.let { File(scopeDir ?: return, it.file).delete() }
        index = index.copy(entries = index.entries - id, collections = index.collections.map { it.copy(trackIds = it.trackIds - id) })
        persist()
        mutableState.value = Snapshot(downloadedIds(), total = index.entries.size, completed = downloadedIds().size)
    }

    @Synchronized fun recordPlay(session: PlaySession) {
        index = index.copy(plays = (index.plays + Play(
            session.trackId, session.startedAt.toDouble(), session.eventId, session.listenedMs,
            session.endMs, session.durationMs, session.completed, session.contextId, session.metadata,
        )).takeLast(500))
        persist()
        mutableState.value = mutableState.value.copy(pendingPlayCount = index.plays.size)
    }

    suspend fun flushPlays(api: ApiClient) {
        while (true) {
            val play = synchronized(this) { index.plays.firstOrNull() } ?: return
            try {
                api.postPlayEvents(listOf(PlaySession(
                    play.eventId ?: java.util.UUID.randomUUID().toString(), play.id, play.at.toLong(),
                    play.listenedMs, play.endMs, play.durationMs, play.completed, "offline",
                    play.contextId, play.metadata,
                )))
            } catch (e: Exception) {
                mutableState.value = mutableState.value.copy(playSyncError = e.message ?: e.toString())
                return
            }
            synchronized(this) {
                if (index.plays.firstOrNull() == play) {
                    index = index.copy(plays = index.plays.drop(1))
                    persist()
                }
            }
            mutableState.value = mutableState.value.copy(pendingPlayCount = index.plays.size, playSyncError = null)
        }
    }

    private fun load(): Index = try { File(scopeDir, "index.json").takeIf { it.isFile }?.readText()?.let { json.decodeFromString<Index>(it) } ?: Index() } catch (_: Exception) { Index() }
    private fun persist() {
        scopeDir?.let { dir ->
            val target = File(dir, "index.json")
            val temp = File(dir, "index.json.tmp")
            temp.writeText(json.encodeToString(index))
            try {
                java.nio.file.Files.move(temp.toPath(), target.toPath(), java.nio.file.StandardCopyOption.ATOMIC_MOVE, java.nio.file.StandardCopyOption.REPLACE_EXISTING)
            } catch (_: Exception) {
                java.nio.file.Files.move(temp.toPath(), target.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING)
            }
        }
    }
    @Synchronized private fun downloadedIds(): Set<String> = index.entries.filter { (id, entry) ->
        entry.file.isNotEmpty() && File(scopeDir ?: return@filter false, entry.file).isFile
    }.keys
    private fun key(value: String): String = MessageDigest.getInstance("SHA-256").digest(value.toByteArray()).take(16).joinToString("") { "%02x".format(it) }
    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().buffered().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    companion object { const val MAX_TRACKS = 2_000 }
}
