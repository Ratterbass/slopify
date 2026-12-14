package com.lukasbaxter.slopify.android.core.stores

import com.lukasbaxter.slopify.android.core.attempt
import com.lukasbaxter.slopify.android.core.storage.KeyValueStore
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
class Connectivity(private val scope: CoroutineScope, private val kv: KeyValueStore? = null) {
    private val state = MutableStateFlow(false)
    private val manualState = MutableStateFlow(kv?.getString(MANUAL_KEY) == "1")
    private val offlineState = MutableStateFlow(manualState.value)
    val manual: StateFlow<Boolean> = manualState.asStateFlow()
    val offline: StateFlow<Boolean> = offlineState.asStateFlow()

    /** `GET /api/healthz` on the address in use, within the timeout (seconds). Set by Account. */
    @Volatile var healthCheck: (suspend (Double) -> Boolean)? = null
    /** Called on every change. */
    @Volatile var onChange: ((Boolean) -> Unit)? = null
    /** Called when the user explicitly changes forced-offline mode. */
    @Volatile var onManualChanged: ((Boolean) -> Unit)? = null
    var retryInterval: Duration = 15.seconds
    var maxRetryInterval: Duration = 300.seconds
    var failureThreshold: Int = 2
    var successThreshold: Int = 2
    var confirmTimeout: Double = 4.0
    var pathLossGrace: Duration = 2.seconds

    private val lock = Any()
    private var confirming: Job? = null
    private var retrying: Job? = null
    private var pathLossJob: Job? = null
    private var pathSatisfied = true
    private var failures = 0
    private var successes = 0

    /** Device-local forced-offline mode, persisted across launches. */
    fun setManual(enabled: Boolean) {
        if (manualState.value == enabled) return
        val wasOffline = offline.value
        manualState.value = enabled
        kv?.putString(MANUAL_KEY, if (enabled) "1" else null)
        updateOffline()
        synchronized(lock) {
            if (enabled) {
                confirming?.cancel(); confirming = null
                retrying?.cancel(); retrying = null
            } else if (state.value) {
                startRetryingLocked()
            }
        }
        if (!enabled && !pathSatisfied && !state.value) goOffline()
        if (wasOffline != offline.value) onChange?.invoke(offline.value)
        onManualChanged?.invoke(enabled)
    }

    /** Debounce path handoffs; a returning path is checked immediately. */
    fun pathChanged(satisfied: Boolean) {
        if (!satisfied) {
            synchronized(lock) {
                pathSatisfied = false
                pathLossJob?.cancel()
                pathLossJob = scope.launch {
                    delay(pathLossGrace)
                    val stillUnavailable = synchronized(lock) { !pathSatisfied }
                    if (stillUnavailable && !manualState.value) {
                        synchronized(lock) { failures = failureThreshold; successes = 0 }
                        goOffline()
                    }
                }
            }
        } else if (!manualState.value) {
            synchronized(lock) {
                pathSatisfied = true
                pathLossJob?.cancel(); pathLossJob = null
            }
            // Wi-Fi-to-cellular is still a satisfied path. Probe on every path change so an
            // expired Cloudflare Access session can request sign-in immediately.
            scope.launch {
                val recovered = check(8.0)
                if (recovered && offline.value) check(8.0)
            }
        } else {
            synchronized(lock) {
                pathSatisfied = true
                pathLossJob?.cancel(); pathLossJob = null
            }
        }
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
                val wasOffline = offline.value
                state.value = false
                updateOffline()
                changed = wasOffline != offline.value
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
        var changed = false
        synchronized(lock) {
            if (state.value) { startRetryingLocked(); return }
            val wasOffline = offline.value
            state.value = true
            updateOffline()
            successes = 0
            startRetryingLocked()
            changed = wasOffline != offline.value
        }
        if (changed) onChange?.invoke(true)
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
        var changed = false
        synchronized(lock) {
            retrying?.cancel(); retrying = null
            if (!state.value) return
            val wasOffline = offline.value
            state.value = false
            updateOffline()
            changed = wasOffline != offline.value
        }

        if (changed) onChange?.invoke(false)
    }

    private fun updateOffline() {
        offlineState.value = state.value || manualState.value
    }

    companion object {
        private const val MANUAL_KEY = "offline.manual"
    }
}
