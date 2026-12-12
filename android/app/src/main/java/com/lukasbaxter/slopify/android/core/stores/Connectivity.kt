package com.lukasbaxter.slopify.android.core.stores

import com.lukasbaxter.slopify.android.core.attempt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/**
 * App-wide "offline" (web offline/net.js): the phone has no network path, or the server could
 * not be reached and consecutive health checks confirm it. Recovery also needs consecutive
 * successes; probes back off while offline so flapping links do not churn state or battery.
 */
class Connectivity(private val scope: CoroutineScope) {
    private val state = MutableStateFlow(false)
    val offline: StateFlow<Boolean> = state.asStateFlow()

    /** `GET /api/healthz` on the address in use, within the timeout (seconds). Set by Account. */
    @Volatile var healthCheck: (suspend (Double) -> Boolean)? = null
    /** Called on every change. */
    @Volatile var onChange: ((Boolean) -> Unit)? = null
    var retryInterval: Duration = 15.seconds
    var maxRetryInterval: Duration = 300.seconds
    var failureThreshold: Int = 2
    var successThreshold: Int = 2
    var confirmTimeout: Double = 4.0

    private val lock = Any()
    private var confirming: Job? = null
    private var retrying: Job? = null
    private var failures = 0
    private var successes = 0

    /** From the network monitor: no path is offline at once; a path back is checked first. */
    fun pathChanged(satisfied: Boolean) {
        if (!satisfied) {
            synchronized(lock) { failures = failureThreshold; successes = 0 }
            goOffline()
        } else if (state.value) scope.launch { check(8.0) }
    }

    /**
     * After every request: an answer ends offline; a failed connect is confirmed first, so one
     * failure on a jittery link does not flip the whole app.
     */
    fun note(reachable: Boolean) {
        if (reachable) {
            synchronized(lock) { confirming?.cancel(); confirming = null }
            observeSuccess()
        } else confirm()
    }

    /** Signed out: nothing to be offline from. */
    fun reset() {
        synchronized(lock) { failures = 0; successes = 0 }
        goOnline()
    }

    private fun confirm() {
        synchronized(lock) {
            if (confirming != null || state.value) return
            confirming = scope.launch {
                val ok = attempt { healthCheck?.invoke(confirmTimeout) } ?: false
                synchronized(lock) { confirming = null }
                if (ok) observeSuccess() else observeFailure()
            }
        }
    }

    private suspend fun check(timeout: Double): Boolean {
        val ok = attempt { healthCheck?.invoke(timeout) } ?: false
        if (ok) observeSuccess() else observeFailure()
        return ok
    }

    private fun observeSuccess() {
        var changed = false
        synchronized(lock) {
            failures = 0
            if (!state.value) { successes = 0; return }
            successes++
            if (successes >= successThreshold.coerceAtLeast(1)) {
                successes = 0
                retrying?.cancel(); retrying = null
                state.value = false
                changed = true
            }
        }
        if (changed) onChange?.invoke(false)
    }

    private fun observeFailure() {
        val shouldGoOffline = synchronized(lock) {
            successes = 0
            failures++
            failures >= failureThreshold.coerceAtLeast(1)
        }
        if (shouldGoOffline) goOffline()
    }

    private fun goOffline() {
        synchronized(lock) {
            if (state.value) { startRetryingLocked(); return }
            state.value = true
            successes = 0
            startRetryingLocked()
        }
        onChange?.invoke(true)
    }

    private fun startRetryingLocked() {
        if (retrying?.isActive == true) return
        retrying = scope.launch {
            var interval = retryInterval
            while (isActive && state.value) {
                delay(interval)
                if (!isActive) return@launch
                val ok = check(8.0)
                interval = if (ok) retryInterval else (interval * 2).coerceAtMost(maxRetryInterval)
            }
        }
    }

    private fun goOnline() {
        synchronized(lock) {
            retrying?.cancel(); retrying = null
            if (!state.value) return
            state.value = false
        }
        onChange?.invoke(false)
    }
}
