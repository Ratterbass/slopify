package com.lukasbaxter.slopify.android.core

import com.lukasbaxter.slopify.android.core.model.Track
import com.lukasbaxter.slopify.android.core.stores.OfflineStore
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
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
            )
            File(dir, "index.json").writeText(json.encodeToString(index))

            val store = OfflineStore(root)
            store.attach(server, user)
            assertEquals(3L, store.downloadedBytes())
            assertTrue(audio.exists())

            store.removeAll()

            assertFalse(audio.exists())
            assertTrue(store.collections().isEmpty())
            assertEquals(0L, store.downloadedBytes())
            assertTrue(store.state.value.savedTrackIds.isEmpty())
        } finally {
            root.deleteRecursively()
        }
    }

    private fun key(value: String): String = MessageDigest.getInstance("SHA-256").digest(value.toByteArray()).take(16).joinToString("") { "%02x".format(it) }
}
