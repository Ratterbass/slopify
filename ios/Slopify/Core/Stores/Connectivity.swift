import Foundation

/// App-wide "offline" (web offline/net.js): the phone has no network path, or the server could
/// not be reached and consecutive health checks confirm it. Recovery needs consecutive successes;
/// offline probes back off so a flapping link does not churn state or battery. Screens read `offline`; the toast
/// centre's offline pill follows it (AppModel).
@MainActor @Observable
final class Connectivity {
    static let shared = Connectivity()

    private(set) var offline = false

    /// `GET /api/healthz` on the address in use, within the timeout. Set by Account.
    @ObservationIgnored var healthCheck: ((TimeInterval) async -> Bool)?
    /// Called on every change.
    @ObservationIgnored var onChange: ((Bool) -> Void)?
    @ObservationIgnored var retryInterval: Duration = .seconds(15)
    @ObservationIgnored var confirmTimeout: TimeInterval = 4

    @ObservationIgnored private var confirming: Task<Void, Never>?
    @ObservationIgnored private var retrying: Task<Void, Never>?
    @ObservationIgnored var maxRetryInterval: Duration = .seconds(300)
    @ObservationIgnored var failureThreshold = 2
    @ObservationIgnored var successThreshold = 2
    @ObservationIgnored private var failures = 0
    @ObservationIgnored private var successes = 0

    /// From NWPathMonitor: no path is offline at once; a path back is checked first.
    func pathChanged(satisfied: Bool) {
        if !satisfied {
            failures = max(1, failureThreshold)
            successes = 0
            goOffline()
        } else if offline { Task { await check(timeout: 8) } }
    }

    /// After every request: an answer ends offline; a failed connect is confirmed first, so one
    /// failure on a jittery link does not flip the whole app.
    func note(reachable: Bool) {
        if reachable {
            confirming?.cancel(); confirming = nil
            observeSuccess()
        } else { confirm() }
    }

    /// Signed out: nothing to be offline from.
    func reset() {
        failures = 0; successes = 0
        goOnline()
    }

    private func confirm() {
        guard confirming == nil, !offline else { return }
        confirming = Task { [weak self] in
            guard let self else { return }
            let ok = await self.healthCheck?(self.confirmTimeout) ?? false
            self.confirming = nil
            if ok { self.observeSuccess() } else { self.observeFailure() }
        }
    }

    @discardableResult
    private func check(timeout: TimeInterval) async -> Bool {
        let ok = await healthCheck?(timeout) ?? false
        if ok { observeSuccess() } else { observeFailure() }
        return ok
    }

    private func observeSuccess() {
        failures = 0
        guard offline else { successes = 0; return }
        successes += 1
        guard successes >= max(1, successThreshold) else { return }
        successes = 0
        goOnline()
    }

    private func observeFailure() {
        successes = 0
        failures += 1
        if failures >= max(1, failureThreshold) { goOffline() }
    }

    private func goOffline() {
        guard !offline else { return }
        offline = true
        successes = 0
        onChange?(true)
        retrying?.cancel()
        retrying = Task { [weak self] in
            var interval = self?.retryInterval ?? .seconds(15)
            while let self, !Task.isCancelled, self.offline {
                try? await Task.sleep(for: interval)
                guard !Task.isCancelled else { return }
                let ok = await self.check(timeout: 8)
                interval = ok ? self.retryInterval : min(interval * 2, self.maxRetryInterval)
            }
        }
    }

    private func goOnline() {
        retrying?.cancel(); retrying = nil
        guard offline else { return }
        offline = false
        failures = 0
        onChange?(false)
    }
}
