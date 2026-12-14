@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package com.lukasbaxter.slopify.android.core

import com.lukasbaxter.slopify.android.core.auth.Account
import com.lukasbaxter.slopify.android.core.model.ItemKind
import com.lukasbaxter.slopify.android.core.stores.Connectivity
import com.lukasbaxter.slopify.android.core.stores.Likes
import com.lukasbaxter.slopify.android.core.storage.MemoryStore
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

class LikesTest {
    @Test fun setRollsBackAndThrows() = runTest {
        StubServer().use { s ->
            s.answers["/api/likes/t1"] = 500 to """{"error":"disk full"}"""
            val likes = Likes(); likes.attach(s.client())
            try { likes.set("t1", liked = true); fail("should throw") } catch (e: Exception) { assertEquals("disk full", e.message) }
            assertFalse(likes.isLiked("t1"))
            likes.toggle("t1") // swallows
            assertFalse(likes.isLiked("t1"))
        }
    }

    @Test fun toggleThrowingAndLoaded() = runTest {
        StubServer().use { s ->
            s.answers["/api/likes/t1"] = 200 to """{"ok":true,"at":42}"""
            s.answers["/api/likes/albums"] = 200 to """{"items":[{"id":"al","name":"A","artist":"B"}]}"""
            s.answers["/api/likes/artists"] = 200 to """{"items":[]}"""
            s.answers["/api/likes"] = 200 to """{"at":{"t9":1}}"""
            val likes = Likes(); likes.attach(s.client())
            assertFalse(likes.state.value.loaded)
            likes.toggleThrowing("t1")
            assertEquals(42.0, likes.state.value.tracks["t1"])
            likes.refresh()
            assertTrue(likes.state.value.loaded)
            assertTrue(likes.isLiked("al")); assertTrue(likes.isLiked("t9"))
            likes.reset()
            assertFalse(likes.state.value.loaded); assertTrue(likes.state.value.tracks.isEmpty())
        }
    }

    @Test fun albumsArtistsAndRemote() = runTest {
        StubServer().use { s ->
            s.answers["/api/likes/al"] = 200 to """{"ok":true,"album":true}"""
            s.answers["/api/likes/ar"] = 200 to """{"ok":true,"artist":true}"""
            val likes = Likes(now = { 7.0 }); likes.attach(s.client())
            likes.set("al", ItemKind.Album, true)
            likes.set("ar", ItemKind.Artist, true)
            likes.set("al", ItemKind.Album, true) // no-op
            assertEquals(2, s.seen.size)
            likes.set("ar", ItemKind.Artist, false)
            assertEquals("DELETE", s.seen.last().method)
            assertEquals(setOf("al"), likes.state.value.albums); assertTrue(likes.state.value.artists.isEmpty())
            likes.remote("t2", true)
            assertEquals(7.0, likes.state.value.tracks["t2"])
            likes.remote("t2", false)
            assertNull(likes.state.value.tracks["t2"])
        }
    }

    @Test fun noApiIsOffline() = runTest {
        try { Likes().set("x", liked = true); fail() } catch (_: com.lukasbaxter.slopify.android.core.api.ApiError.Offline) {}
    }
}

class FindServerTest {
    @Test fun bothSchemesInParallelFirstGuessWins() = runTest {
        val start = testScheduler.currentTime
        val found = Account.findServer("music.example.com", 6.0) { _, _ -> delay(200); true }
        assertEquals("https://music.example.com", found)
        assertEquals("probes run in parallel", 200L, testScheduler.currentTime - start)
        assertEquals("http://music.example.com", Account.findServer("music.example.com", 6.0) { url, _ -> url.startsWith("http:") })
        assertNull(Account.findServer("music.example.com", 6.0) { _, _ -> false })
        assertNull(Account.findServer("ftp://x", 6.0) { _, _ -> true })
        assertEquals(6.0, Account.MAIN_PROBE_TIMEOUT, 0.0)
        assertEquals(3.0, Account.HOME_PROBE_TIMEOUT, 0.0)
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class ConnectivityTest {
    @Test fun manualModePersistsAndOverridesNetworkState() = runTest {
        val kv = MemoryStore()
        val c = Connectivity(backgroundScope, kv)
        c.setManual(true)
        assertTrue(c.manual.value)
        assertTrue(c.offline.value)

        val again = Connectivity(backgroundScope, kv)
        assertTrue(again.manual.value)
        assertTrue(again.offline.value)
        again.setManual(false)
        assertFalse(again.manual.value)
        assertFalse(again.offline.value)
    }

    @Test fun failureIsConfirmedBeforeGoingOffline() = runTest {
        val c = Connectivity(backgroundScope)
        c.retryInterval = 60.seconds
        c.failureThreshold = 1
        c.successThreshold = 1
        var healthy = true
        val changes = mutableListOf<Boolean>()
        c.healthCheck = { healthy }
        c.onChange = { changes += it }
        c.note(false)
        runCurrent()
        assertFalse("the health check answered", c.offline.value)
        healthy = false
        c.note(false)
        runCurrent()
        assertTrue(c.offline.value)
        c.note(true)
        assertFalse(c.offline.value)
        assertEquals(listOf(true, false), changes)
    }

    @Test fun noPathIsOfflineAtOnceAndRetries() = runTest {
        val c = Connectivity(backgroundScope)
        c.pathLossGrace = 20.milliseconds
        c.retryInterval = 20.milliseconds
        c.successThreshold = 1
        var healthy = false
        var checks = 0
        c.healthCheck = { checks++; healthy }
        c.pathChanged(false)
        assertFalse("brief path loss is debounced", c.offline.value)
        advanceTimeBy(20); runCurrent()
        assertTrue(c.offline.value)
        advanceTimeBy(20); runCurrent()
        assertEquals(1, checks)
        advanceTimeBy(35); runCurrent()
        assertEquals("second delay doubles", 1, checks)
        advanceTimeBy(10); runCurrent()
        assertTrue(checks >= 2)
        assertTrue(c.offline.value)
        healthy = true
        advanceTimeBy(80); runCurrent()
        assertFalse("the 15 s retry (shortened here) ends it", c.offline.value)
    }

    @Test fun pathBackIsCheckedFirst() = runTest {
        val c = Connectivity(backgroundScope)
        c.pathLossGrace = 20.milliseconds
        c.retryInterval = 60.seconds
        c.successThreshold = 1
        c.healthCheck = { false }
        c.pathChanged(false)
        advanceTimeBy(20); runCurrent()
        c.pathChanged(true)
        runCurrent()
        assertTrue("no answer yet: still offline", c.offline.value)
        c.healthCheck = { true }
        c.pathChanged(true)
        runCurrent()
        assertFalse(c.offline.value)
        c.reset()
        assertFalse(c.offline.value)
    }

    @Test fun satisfiedPathChangeProbesWhileOnlineForAccessExpiry() = runTest {
        val c = Connectivity(backgroundScope)
        var probes = 0
        c.healthCheck = { probes++; true }
        c.pathChanged(true)
        runCurrent()
        assertEquals("a Wi-Fi/mobile path transition is checked even while online", 1, probes)
        assertFalse(c.offline.value)
    }

    @Test fun forcedOfflineDoesNotProbeOnPathChange() = runTest {
        val c = Connectivity(backgroundScope)
        var probes = 0
        c.healthCheck = { probes++; true }
        c.setManual(true)
        c.pathChanged(true)
        runCurrent()
        assertEquals(0, probes)
        assertTrue(c.offline.value)
    }

    @Test fun serverFailuresAndRecoveryUseHysteresis() = runTest {
        val c = Connectivity(backgroundScope)
        c.failureThreshold = 2
        c.successThreshold = 2
        c.retryInterval = 60.seconds
        c.healthCheck = { false }
        c.note(false)
        runCurrent()
        assertFalse("one failed confirmation does not flip offline", c.offline.value)
        c.note(false)
        runCurrent()
        assertTrue(c.offline.value)

        c.note(true)
        assertTrue("one good server answer does not flip online", c.offline.value)
        c.note(true)
        assertFalse(c.offline.value)
    }

    @Test fun retriesBackOffToConfiguredMaximum() = runTest {
        val c = Connectivity(backgroundScope)
        c.pathLossGrace = 1.milliseconds
        c.retryInterval = 20.milliseconds
        c.maxRetryInterval = 40.milliseconds
        var probes = 0
        c.healthCheck = { probes++; false }
        c.pathChanged(false)
        advanceTimeBy(1); runCurrent()
        runCurrent()
        advanceTimeBy(20); runCurrent()
        assertEquals(1, probes)
        advanceTimeBy(30); runCurrent()
        assertEquals("second delay doubles", 1, probes)
        advanceTimeBy(10); runCurrent()
        assertEquals(2, probes)
        advanceTimeBy(40); runCurrent()
        assertEquals("delay remains capped", 3, probes)
    }
}
