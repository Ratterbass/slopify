package com.lukasbaxter.slopify.android.core

import com.lukasbaxter.slopify.android.core.api.ApiClient
import com.lukasbaxter.slopify.android.core.model.Track
import com.lukasbaxter.slopify.android.core.stores.OfflineStore
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlinx.coroutines.runBlocking
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest

class OfflineStoreTest {
    private val json = Json { encodeDefaults = true }

    @Test fun removeAllClearsScopedLibraryAndFiles() {
        val root = Files.createTempDirectory("slopify-offline").toFile()
        try {
            val server = "https://music.example"
            val user = "user-1"
            val dir = File(root, "${key(server)}/${key(user)}").also { it.mkdirs() }
            val audio = File(dir, "song.m4a").apply { writeBytes(byteArrayOf(1, 2, 3)) }
            val track = Track(
                id = "track-1", title = "Song", artist = "Artist", artists = listOf("Artist"), artistIds = listOf("artist-1"),
                albumId = "album-1", album = "Album", albumArtist = "Artist", durationMs = 180_000,
            )
            val index = OfflineStore.Index(
                entries = mapOf(track.id to OfflineStore.Entry(track, "original", null, audio.name, audio.length())),
                collections = listOf(OfflineStore.Collection("album-1", "Album", "album", listOf(track.id))),
                plays = listOf(OfflineStore.Play(track.id, 1000.0)),
                pending = setOf("album-1"),
            )
            File(dir, "index.json").writeText(json.encodeToString(index))

            val store = OfflineStore(root)
            store.attach(server, user)
            assertEquals(3L, store.downloadedBytes())
            assertEquals(1, store.state.value.pendingPlayCount)
            assertTrue(audio.exists())

            store.removeAll()

            assertFalse(audio.exists())
            assertTrue(store.collections().isEmpty())
            assertTrue(store.pendingIds().isEmpty())
            assertEquals(0L, store.downloadedBytes())
            assertEquals(0, store.state.value.pendingPlayCount)
            assertTrue(store.state.value.savedTrackIds.isEmpty())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test fun pendingJobsSurviveRelaunchAndCancel() {
        val root = Files.createTempDirectory("slopify-offline-pending").toFile()
        try {
            val server = "https://music.example"
            val user = "user-1"
            val dir = File(root, "${key(server)}/${key(user)}").also { it.mkdirs() }
            val track = Track(
                id = "track-1", title = "Song", artist = "Artist", artists = listOf("Artist"), artistIds = listOf("artist-1"),
                albumId = "album-1", album = "Album", albumArtist = "Artist", durationMs = 180_000,
            )
            val index = OfflineStore.Index(
                entries = mapOf(track.id to OfflineStore.Entry(track, "original", null, "")),
                collections = listOf(OfflineStore.Collection("album-1", "Album", "album", listOf(track.id))),
                pending = setOf("album-1"),
            )
            File(dir, "index.json").writeText(json.encodeToString(index))

            val store = OfflineStore(root)
            store.attach(server, user)
            assertEquals(setOf("album-1"), store.pendingIds())

            store.pauseDownloads()
            assertEquals(setOf("album-1"), store.pendingIds())
            assertTrue(store.state.value.paused)
            store.cancelDownload("album-1")

            assertTrue(store.pendingIds().isEmpty())
            assertFalse(store.state.value.paused)
            assertTrue(store.collections().isEmpty())
            val again = OfflineStore(root)
            again.attach(server, user)
            assertTrue(again.pendingIds().isEmpty())
        } finally {
            root.deleteRecursively()
        }

    }

    @Test fun freeSpaceCheckRejectsTooLargeDownload() = runBlocking {
        val root = Files.createTempDirectory("slopify-offline-space").toFile()
        try {
            val store = OfflineStore(root) { 1 }
            store.attach("https://music.example", "user-1")
            val track = Track(
                id = "track-1", title = "Song", artist = "Artist", artists = listOf("Artist"), artistIds = listOf("artist-1"),
                albumId = "album-1", album = "Album", albumArtist = "Artist", durationMs = 180_000,
            )
            try {
                store.save(ApiClient("https://music.example"), "album-1", "Album", "album", listOf(track), emptyMap())
                throw AssertionError("expected no-room failure")
            } catch (e: OfflineStore.NoRoom) {
                assertTrue(e.need > e.free)
            }
        } finally {
            root.deleteRecursively()
        }
    }

    @Test fun repairMarksCorruptAndMissingFilesAsPending() = runBlocking {
        val root = Files.createTempDirectory("slopify-offline-repair").toFile()
        try {
            val server = "https://music.example"
            val user = "user-1"
            val dir = File(root, "${key(server)}/${key(user)}").also { it.mkdirs() }
            val corrupt = File(dir, "corrupt.m4a").apply { writeBytes(byteArrayOf(9, 8, 7)) }
            val track = Track(
                id = "track-1", title = "Song", artist = "Artist", artists = listOf("Artist"), artistIds = listOf("artist-1"),
                albumId = "album-1", album = "Album", albumArtist = "Artist", durationMs = 180_000,
            )
            val goodHash = MessageDigest.getInstance("SHA-256").digest(byteArrayOf(1, 2, 3)).joinToString("") { "%02x".format(it) }
            val index = OfflineStore.Index(
                entries = mapOf(
                    track.id to OfflineStore.Entry(track, "original", null, corrupt.name, 3, goodHash),
                    "missing" to OfflineStore.Entry(track.copy(id = "missing"), "original", null, "gone.m4a", 3, goodHash),
                ),
                collections = listOf(OfflineStore.Collection("album-1", "Album", "album", listOf(track.id, "missing"))),
            )
            File(dir, "index.json").writeText(json.encodeToString(index))

            val store = OfflineStore(root)
            store.attach(server, user)
            store.repairFiles()

            assertFalse(corrupt.exists())
            assertTrue(store.state.value.savedTrackIds.isEmpty())
            assertEquals(2, store.state.value.total)
            assertEquals(0, store.state.value.completed)
            assertEquals("", store.file("track-1")?.name ?: "")
            assertTrue(store.collections().single().trackIds.containsAll(listOf("track-1", "missing")))
        } finally {
            root.deleteRecursively()
        }
    }

    private fun key(value: String): String = MessageDigest.getInstance("SHA-256").digest(value.toByteArray()).take(16).joinToString("") { "%02x".format(it) }
}
