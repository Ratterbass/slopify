import Foundation

/// App-wide "offline" (web offline/net.js): the phone has no network path, or the server could
/// not be reached and consecutive health checks confirm it. Recovery needs consecutive successes;
/// offline probes back off so a flapping link does not churn state or battery. Screens read `offline`; the toast
/// centre's offline pill follows it (AppModel).
@MainActor @Observable
final class Connectivity {
    static let shared = Connectivity()

    private var actualOffline = false
    private(set) var manual: Bool
    var offline: Bool { actualOffline || manual }
    @ObservationIgnored private let saveManual: (Bool) -> Void

    /// `GET /api/healthz` on the address in use, within the timeout. Set by Account.
    @ObservationIgnored var healthCheck: ((TimeInterval) async -> Bool)?
    /// Called on every change.
    @ObservationIgnored var onChange: ((Bool) -> Void)?
    @ObservationIgnored var onManualChanged: ((Bool) -> Void)?
    @ObservationIgnored var retryInterval: Duration = .seconds(15)
    @ObservationIgnored var confirmTimeout: TimeInterval = 4
    @ObservationIgnored var pathLossGrace: Duration = .seconds(2)

    @ObservationIgnored private var confirming: Task<Void, Never>?
    @ObservationIgnored private var retrying: Task<Void, Never>?
    @ObservationIgnored private var pathLossTask: Task<Void, Never>?
    @ObservationIgnored private var pathSatisfied = true
    @ObservationIgnored var maxRetryInterval: Duration = .seconds(300)
    @ObservationIgnored var failureThreshold = 2
    @ObservationIgnored var successThreshold = 2
    @ObservationIgnored private var failures = 0
    @ObservationIgnored private var successes = 0

    init(
        manual: Bool = UserDefaults.standard.bool(forKey: "slopify.manualOffline"),
        saveManual: @escaping (Bool) -> Void = {
            UserDefaults.standard.set($0, forKey: "slopify.manualOffline")
        }
    ) {
        self.manual = manual
        self.saveManual = saveManual
    }

    /// Device-local forced-offline mode, persisted across launches.
    func setManual(_ enabled: Bool) {
        guard manual != enabled else { return }
        let wasOffline = offline
        manual = enabled
        saveManual(enabled)
        if enabled {
            confirming?.cancel(); confirming = nil
            retrying?.cancel(); retrying = nil
        } else if actualOffline {
            startRetrying()
        } else if !pathSatisfied {
            goOffline()
        }
        if wasOffline != offline { onChange?(offline) }
        onManualChanged?(enabled)
    }

    /// Debounce path handoffs; a returning path is checked immediately.
    func pathChanged(satisfied: Bool) {
        if !satisfied {
            pathSatisfied = false
            pathLossTask?.cancel()
            pathLossTask = Task { [weak self] in
                guard let self else { return }
                try? await Task.sleep(for: self.pathLossGrace)
                guard !Task.isCancelled, !self.pathSatisfied, !self.manual else { return }
                self.failures = max(1, self.failureThreshold)
                self.successes = 0
                self.goOffline()
            }
        } else if !manual {
            pathSatisfied = true
            pathLossTask?.cancel(); pathLossTask = nil
            // A Wi-Fi-to-cellular transition is still a satisfied path. Probe on every path
            // change so expired Cloudflare Access sessions can request sign-in immediately.
            Task {
                let recovered = await check(timeout: 8)
                if recovered && offline { await check(timeout: 8) }
            }
        } else {
            pathSatisfied = true
            pathLossTask?.cancel(); pathLossTask = nil
        }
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
        guard !actualOffline else { return }
        let wasOffline = offline
        actualOffline = true
        successes = 0
        if wasOffline != offline { onChange?(true) }
        startRetrying()
    }

    private func startRetrying() {
        retrying?.cancel()
        retrying = Task { [weak self] in
            var interval = self?.retryInterval ?? .seconds(15)
            while let self, !Task.isCancelled, self.actualOffline, !self.manual {
                try? await Task.sleep(for: interval)
                guard !Task.isCancelled else { return }
                let ok = await self.check(timeout: 8)
                interval = ok ? self.retryInterval : min(interval * 2, self.maxRetryInterval)
            }
        }
    }

    private func goOnline() {
        retrying?.cancel(); retrying = nil
        guard actualOffline else { return }
        let wasOffline = offline
        actualOffline = false
        failures = 0
        if wasOffline != offline { onChange?(false) }
    }
}
