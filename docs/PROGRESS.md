# Feature implementation progress

This is the verified implementation checklist for the current fork. Statuses
describe shipped code, not design intent. A slice is `done` only after its
implementation and relevant checks have been inspected or run.

## Sharing

- [x] **done — Standard share create/edit/stream flow.** Done when create, edit, revoke, list, public playback, range streaming, lyrics and authorization boundaries pass. Files: `server/src/shares.ts`, `server/src/shareService.ts`, `web/src/components/ShareDialog.jsx`, `web/src/components/ShareManagement.jsx`, `server/src/shares.test.ts`. Notes: `shareService.test.ts` and all five `shares.test.ts` cases pass.
- [x] **done — Preset expiry boundaries.** Done when every supported preset succeeds up to the configured lifetime without extending it materially, and invalid custom dates receive useful validation. Files: `web/src/components/ShareDialog.jsx`, `server/src/shareService.ts`, `server/src/shareService.test.ts`, `server/src/shares.test.ts`. Notes: accepts up to 60 seconds of request-time tolerance at the configured ceiling; verified genuine over-limit values still fail.
- [ ] **blocked — OpenSubsonic share adapter.** Done when an authenticated OpenSubsonic adapter can browse/play only shared resources. Files: `docs/design/subsonic-shares.md`. Notes: design document says “This is a design note only” (line 3); no implementation authorization or API contract exists in this task, so keep as a documented future design.

## UI polish

- [ ] **partial — Served-quality badge.** Done when the player reflects the server-reported active stream/file quality across web and mobile clients, including direct-file playback and transitions. Files: `server/src/session.ts`, `web/src/player/usePlayer.js`, `web/src/components/QualityBadge.jsx`, `android/app/src/main/java/com/lukasbaxter/slopify/android`, `ios/Slopify/Player`. Notes: server reporting exists; verify client propagation and native rendering.
- [ ] **partial — Available-quality library badge.** Done when library rows show available source quality next to queue state without obscuring titles, with accessible labels on mobile. Files: `web/src/components/TrackRow.jsx`, `web/src/styles`, `android/app/src/main/java/com/lukasbaxter/slopify/android/design/components/TrackRow.kt`, `ios/Slopify/Design/Components/TrackRow.swift`. Notes: web source badge is present; check truncation and native parity.
- [ ] **partial — Consistent share affordance.** Done when player bars and share dialogs use one export/share icon and the same share settings and expiry behavior across web and apps. Files: `web/src/components/FullScreen.jsx`, `web/src/components/Player.jsx`, `android/app/src/main/java/com/lukasbaxter/slopify/android`, `ios/Slopify/Features`. Notes: earlier icon consistency changes exist; verify current tree.

## SSO and hardening

- [ ] **partial — Native OIDC login and pairing.** Done when Android and iOS can complete browser-based OIDC with state validation, device pairing fallback, and secure token storage. Files: `android/app/src/main/java/com/lukasbaxter/slopify/android/features/signin`, `ios/Slopify/Features/SignIn`, `server/src/oidc.ts`, `docs/sso.md`. Notes: iOS flow and Android start endpoints exist; inspect completion/callback handling and correct stale docs.
- [ ] **partial — OIDC and auth security regression coverage.** Done when redirect/state/token validation, rate limits, recovery behavior and revocation tests pass. Files: `server/src/oidc.test.ts`, `server/src/oidc-flow.test.ts`, `server/src/auth.regression.test.ts`, `server/src/hardening.test.ts`, `docs/sso.md`. Notes: tests exist; run focused suites and compare configuration docs.

## Queue management and swipe actions

- [ ] **partial — Queue operation parity.** Done when play now, play next, remove, reorder, clear, repeat/shuffle and reconnect behavior have consistent semantics across web, Android and iOS. Files: `docs/queue-semantics.md`, `server/src/session.ts`, `web/src/player/usePlayer.js`, `android/app/src/main/java/com/lukasbaxter/slopify/android/player`, `ios/Slopify/Player`. Notes: server-managed queue is established; mobile behavior has recent fixes; audit all command paths.
- [ ] **partial — Mobile queue gestures and scrolling.** Done when vertical scroll, swipe cancellation, full-row gesture hitbox and smooth action transitions work together with accessible context-menu alternatives. Files: `web/src/components/TrackRow.jsx`, `android/app/src/main/java/com/lukasbaxter/slopify/android/design/components/SwipeToQueue.kt`, `ios/Slopify/Design/Components/SwipeToQueue.swift`, `e2e/queue-management.spec.ts`. Notes: user previously reported mobile scrolling and Play next issues; verify current code and tests.

## Device network access

- [ ] **partial — Trusted client IP resolution.** Done when trusted-proxy CIDR handling, right-to-left forwarded IP resolution, diagnostics and failure-closed behavior pass tests. Files: `server/src/proxy.ts`, `server/src/deviceAccess.ts`, `server/src/proxy.test.ts`, `server/src/deviceAccess.test.ts`, `docs/design/device-network-access.md`. Notes: documented as implemented; verify focused suites.
- [ ] **partial — Server-device visibility and command enforcement.** Done when every HTTP, WebSocket, group, transfer and status path applies per-request device policy while client-detected devices and shares remain unchanged. Files: `server/src/session.ts`, `server/src/speakers`, `server/src/deviceAccess.ts`, `server/src/deviceAccess.test.ts`. Notes: enforcement inventory is documented; run tests and check for unlisted command paths.
- [ ] **partial — Admin policy UI and operator docs.** Done when trusted networks, per-device policy, admin bypass, connection diagnostics and empty-network warnings are editable and clear. Files: `web/src/components/AdminSettings.jsx`, `server/src/admin.ts`, `docs/design/device-network-access.md`, `docs/configuration.md`. Notes: API/UI is documented as present; verify in code/tests.

## Native apps

- [ ] **partial — Android/iOS feature parity baseline.** Done when login, browse/search, server queue, lyrics, share settings, settings, background audio and media controls work on both mobile apps. Files: `android/`, `ios/`, `docs/design/native-apps.md`, `docs/native/android.md`, `docs/native/ios.md`. Notes: native apps are not feature-complete; verify claims against actual screens and flows.
- [ ] **partial — Client-local playback discovery.** Done when supported client-side discovery/control is implemented with per-user registration, TTL, sanitized data, no server outbound connections, and platform-specific permission handling. Files: `android/`, `ios/`, `desktop/`, `server/src/session.ts`, `docs/design/native-apps.md`. Notes: discovery remains a design gap; iOS SSDP is not available in default builds.
- [ ] **partial — Android Auto and CarPlay readiness.** Done when Android Auto browsing/search works with DHU validation and default iOS remote controls work, with CarPlay entitlement isolated behind opt-in. Files: `android/app/src/main`, `ios/Slopify/CarPlay`, `docs/native/android-auto.md`, `docs/carplay.md`. Notes: implementation exists; DHU/device and simulator validation remain.
- [ ] **partial — Desktop integration and distribution.** Done when tray/menu bar, media keys, deep links, single-instance behavior, safe update strategy and reproducible four-platform CI builds are documented and verified. Files: `desktop/`, `.github/workflows`, `docs/design/native-apps.md`, `docs/native`. Notes: Electron integrations exist; packaging/release and platform-specific validation require audit.

## Offline mode and downloads

- [ ] **partial — Server manifests and progressive download policy.** Done when manifests, validators, range/resume, quotas/limits, device revocation handling and bounded transcodes work and are covered. Files: `server/src/nativeOffline.ts`, `server/src/stream.ts`, `server/src/nativeOffline.test.ts`, `docs/design/offline-mode.md`, `docs/downloads.md`. Notes: endpoints and basic enablement exist; aggregate quotas and token/device policy are incomplete.
- [ ] **partial — Mobile download storage and integrity.** Done when persisted resumable jobs, reference-counted files, repair, storage limits and account isolation work on Android/iOS. Files: `android/app/src/main/java/com/lukasbaxter/slopify/android/core/stores/OfflineStore.kt`, `ios/Slopify/Core/Stores/OfflineStore.swift`, `docs/design/offline-mode.md`. Notes: Android partial resume and iOS background URLSession exist; persistent job state and storage limits are incomplete.
- [ ] **partial — Downloads management UI and settings.** Done when both apps expose collection/track controls, progress/errors, pause/resume/cancel, storage overview and quality/network/limit settings. Files: `android/app/src/main/java/com/lukasbaxter/slopify/android/features/account/OfflineMusic.kt`, `ios/Slopify/Features/Account/OfflineMusicView.swift`, `docs/downloads.md`. Notes: basic screen and collection removal exist; full manager/settings are incomplete.
- [ ] **partial — Offline state and library behavior.** Done when automatic and forced offline modes, local search/library filtering, startup without network, and clear feature gating work on both platforms. Files: `android/app/src/main/java/com/lukasbaxter/slopify/android/core/stores/Connectivity.kt`, `ios/Slopify/Core/Stores/Connectivity.swift`, `android/app/src/main/java/com/lukasbaxter/slopify/android/app/AppModel.kt`, `ios/Slopify/App/AppModel.swift`, `docs/design/offline-mode.md`. Notes: cache-first Android startup and hysteresis/backoff are implemented; manual mode and complete offline library are not.
- [ ] **partial — Offline queue transformation and reconnect merge.** Done when the server queue is snapshotted, unavailable tracks removed, downloaded fillers appended, queue persisted locally and reconnect conflicts resolved without silent overwrite. Files: `android/.../player`, `ios/Slopify/Player`, `docs/queue-semantics.md`, `docs/design/offline-mode.md`. Notes: current filtering is not the specified queue transform or merge.

## Offline play reporting and scrobbling

- [ ] **partial — Durable client play sessions.** Done when Android/iOS record monotonic listened time, pause/seek/repeat semantics, crash recovery, privacy state and idempotent play IDs from every playback source. Files: `android/app/src/main/java/com/lukasbaxter/slopify/android/player`, `ios/Slopify/Player`, `docs/design/offline-mode.md`. Notes: current clients keep only track ID and timestamp.
- [ ] **partial — Versioned ingestion and history idempotency.** Done when batch uploads validate auth/device/timestamps, deduplicate retries, preserve backdated stats and return per-event results. Files: `server/src/nativeOffline.ts`, `server/src/playEvents.ts`, `server/src/playEvents.regression.test.ts`, `server/src/db.ts`. Notes: a versioned endpoint and exact event-ID uniqueness exist; live-path ID unification and complete validation need audit.
- [ ] **partial — Provider scrobble forwarding and user-visible sync.** Done when eligible historical events use server-held credentials, provider limits/retries are handled, expired events are explained, and client pending counts/errors are visible. Files: `server/src/lastfm.ts`, `server/src/explore.ts`, `server/src/nativeOffline.ts`, `android/`, `ios/`, `docs/design/offline-mode.md`. Notes: Last.fm/ListenBrainz integrations exist; durable retry and native reporting UI are incomplete.

## Assumptions

- Only files inside `/Users/jorishenke/Documents/GitHub/Personal/slopify` are the intended checkout. The untracked `AGENTS.md` was supplied in the working tree and is not part of feature commits.
- The OpenSubsonic adapter remains a future design item because `docs/design/subsonic-shares.md:3` explicitly labels itself a design note only.
- “Done” means code path and relevant automated coverage were checked; a design document alone is not proof of implementation.

## Session notes

- 2026-12-12: Started audit from `main` at `a5730f2`; checkout was clean except for the supplied untracked `AGENTS.md`. Created this progress checklist. Fixed the share max-lifetime boundary and verified focused share tests (8 passed) plus root ESLint. Node 26 could not build the pinned `better-sqlite3`; used a local Node 22 runtime for tests. The two existing `no-control-regex` lint findings were documented with narrow suppressions because both regexes intentionally strip control characters from untrusted input. Next: audit the served-quality badge path and test propagation.
