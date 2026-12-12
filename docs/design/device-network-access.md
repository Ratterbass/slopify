# Server-discovered playback device network access

## Phase 0 feasibility and enforcement inventory

**Verdict: feasible, with a deployment-sensitive client-IP boundary.** A
single NPM host works when its TCP peer address is configured in
`TRUSTED_PROXIES` and its forwarded client address is accurate. The application
now uses one resolver for Fastify, rate limits, audit records, diagnostics and
the device policy. A Docker gateway/private peer alone is not proof that the
visitor is local.

This is a network convenience boundary, not strong authentication. A trusted
LAN/VPN client remains an authenticated Slopify user, and an attacker who can
reach the proxy from a network included in `TRUSTED_NETWORKS` is considered
local. Empty `TRUSTED_NETWORKS` means no ordinary client is trusted; under the
requested admin exception, an administrator may still use trusted-only devices
when the admin override is on.

### Discovery and runtime storage

- Discovery is server-side in `server/src/speakers/discovery.ts`, wrapped by
  `registerSession` in `server/src/session.ts`. It uses mDNS/Bonjour for Cast,
  BluOS, Slopify speaker bridges and AirPlay, SSDP for DLNA/UPnP and Roku, plus
  an IPv4 `/24` sweep for selected speaker ports. Supported kinds are `cast`,
  `bluos`, `bridge`, `upnp`, `airplay`, and `roku`; TV agents are also found on
  the LAN. WiiM/LinkPlay capabilities are represented on discovered Cast/UPnP
  devices and group aliases.
- Docker discovery generally needs host networking; default bridge networking
  usually cannot receive multicast or scan the physical LAN. The quick-start
  compose uses `network_mode: host`; `server/src/startup.ts` warns when bridged.
- Discovered devices are held in memory in `Discovery.devices` and exposed to
  per-user virtual `ServerPlayer` instances. User-created speaker groups,
  AirPlay pairing material, volume offsets and related settings persist in
  SQLite (`speakerGroups` and `kv`); discovered device records themselves are
  not persisted. A per-device policy therefore needs a stable identifier and a
  settings store that survives discovery restarts.

### Exposure and command checklist

Every item below must be considered in enforcement. The inventory intentionally
distinguishes server-discovered devices from client-reported devices, which are
out of scope and must retain their current same-network behavior.

| Surface | Current path and behavior | Enforcement |
| --- | --- | --- |
| Admin device inventory | `GET /api/admin/status` in `server/src/admin.ts` returns `app.speakers.list()` including host/model/state. Admin only. | Remains admin-only; `/api/admin/device-access` is also admin-only and intentionally reachable remotely for configuration. |
| WebSocket roster/list | `/api/ws` hello and `rosterFor()` in `server/src/session.ts` emit `roster.lanDevices`. Per-user `server:<uid>` virtual client carries the server's discovery list. `broadcastRoster()` sends updates after discovery/state/group changes. TV agents can be synthesized as `tv:<host>`. | Filter per recipient; non-admin server device IDs are opaque stable HMAC aliases. Denied devices, names, addresses, groups and counts are omitted. Preserve client-detected entries. |
| WebSocket commands | `handle()` accepts `command` with `to`; commands are forwarded to a user's virtual server client, whose `send` calls `ServerPlayer.execute()`. `transferViaTv()` can open a Slopify TV agent and forward to that client. Server player actions include transfer/start, pause/resume, seek, stop, next/previous, volume, queue changes and polling/status. | Every command to the server player is authorized against its explicit device ID or the active session target. Unknown/denied requests produce a generic WebSocket error; no target data is returned. |
| WebSocket status/push | Discovery updates, `SpeakerStates` polls and player reports trigger rosters. Session/now-playing events expose active device id/name/kind but not its network address. | Do not push gated speaker state; represent a now-playing gated target as unavailable without naming it. Existing audio continues; a denied controller can pick another output. |
| Direct speaker state APIs | `POST /api/speakers/:id/volume`, `/input`, `/control` in `server/src/session.ts`; `SpeakerStates` in `server/src/speakers/state.ts` controls volume, inputs and play/pause/next/previous. | Re-authorize for each request; gated/missing IDs return the same generic 404. Non-admin callers use opaque IDs. |
| Group APIs | `GET/POST /api/speakers/groups`, `/clear`, `/unjoin` in `session.ts`; `speakerGroups` persists groups and `ServerPlayer.regroup()` mutates synchronized BluOS group membership. | Group operations require each member to be visible/allowed; group roster is filtered as a whole. |
| Admin pairing | `POST /api/admin/speakers/:id/pair` reads a discovered AirPlay ID and starts pairing, stores credentials/password in `kv`. | Keep settings access admin-only and reachable from any network as required; conceal unknown IDs with generic 404. This is configuration, not playback. |
| Admin status/settings | Admin endpoint reports the inventory, including host and state. No regular-user HTTP inventory endpoint was found. | Keep remote admin access for device configuration; do not reuse this endpoint for regular-user pickers. |
| Session state/queue | `GET /api/session` and WebSocket `session`, `queue`, `nowplaying`, `claim`, `sleep` messages share account session state. The saved session can retain a target device reference. | Gated active targets appear as `Device unavailable`; audio and queue continue on the renderer. Commands are rejected and rosters are re-filtered on discovery, speaker updates, and policy changes. |
| Share/public player | Public sharing routes are registered in `server/src/shares.ts`; speaker control endpoints require authenticated users and the session WebSocket requires a normal user token. | Keep share routes outside device discovery/session access; no shared player may get a device list or invoke device APIs. |
| Client-detected devices | WebSocket `devices` message populates each client `Client.devices`; roster currently shares them only with same-network clients. Native/browser casting can also operate locally. | Out of scope. Do not change their discovery or authorization behavior. |

Server-side speaker playback is driven by `ServerPlayer` in
`server/src/speakers/player.ts` and protocol transports in `transports.ts`,
`upnp.ts`, `roku.ts`, `airplay.ts`, and `state.ts`. The renderer fetches stream
URLs from Slopify; playback already in progress is independent of whether the
controller remains connected.

This repository includes the web client, Android app (`android/`), desktop app
(`desktop/`) and the native iOS shell (`mobile/`). They all consume the shared
server roster/session protocol. This change only filters server-discovered
targets at that server boundary; local device discovery performed by a client
remains unchanged.

### Client IP and proxy trust today

The shared resolver in `server/src/proxy.ts` normalizes IPv4, IPv6 and
IPv4-mapped IPv6 addresses. `TRUSTED_PROXIES` is required before any forwarding
header is honored; default header source is XFF, resolved from the right while
skipping configured trusted hops. `TRUSTED_PROXY_HEADER=x-real-ip` selects the
single-value source. CF-Connecting-IP requires both explicit header selection
and `TRUST_CF_CONNECTING_IP=1`. Otherwise only the TCP peer is used. The same
resolver feeds Fastify's `req.ip`, rate limiting, audit events, diagnostics,
and device access checks.

In a typical NPM Docker deployment, Slopify sees the NPM container's address
as its TCP peer (often a private bridge address). NPM ordinarily forwards
`X-Forwarded-For` and `X-Real-IP`; installations in front of Cloudflare may
instead have NPM see a Cloudflare edge peer. A header is not trustworthy just
because it is present. The resolver must first match the TCP peer against
`TRUSTED_PROXIES`; otherwise it must ignore all forwarding headers and use the
peer address. `TRUSTED_PROXY_HOPS` and the proxy CIDRs must describe the actual
forwarding chain, not merely the number of network devices in the path.

### Reliability limits and edge cases

- **NPM, no special host needed:** one NPM host is sufficient if Slopify trusts
  NPM's actual source address/CIDR and NPM forwards the real client address.
  The application will support proxy peer allowlisting, safe right-to-left XFF
  resolution, configured `X-Real-IP` source, and opt-in CF-Connecting-IP only
  for trusted peers. Incorrect proxy ranges fail closed for network access.
- **NPM's XFF format matters:** common `$proxy_add_x_forwarded_for` appends the
  address NPM received to any incoming XFF. The resolver must walk from the
  right, skip known trusted proxy addresses, and must never trust the
  attacker-controlled leftmost entry. `X-Real-IP` is useful if NPM replaces it
  with its direct `$remote_addr`; it is not safe if a configuration merely
  passes a user-supplied value through.
- **Docker address replacement:** if NPM is the only proxy, its Docker bridge
  peer is a valid trusted proxy identity, not a local client identity. Trusting
  the whole bridge as a client LAN would make every internet request look
  local. Prefer a stable NPM address or narrowly scoped proxy network.
- **IPv4/IPv6:** IPv4, IPv6 and IPv4-mapped IPv6 must be normalized before
  address/CIDR comparison. IPv6 privacy addresses rotate; networks should be
  configured as appropriate prefixes, not a single temporary address.
- **Hairpin NAT:** a LAN client visiting the public hostname may be seen by the
  router/NPM as the router's own LAN address or as a public/NAT address. The
  app cannot recover an address that the upstream NAT/proxy has erased. If the
  observed client address is not in the configured LAN prefix, use split DNS
  or add the actual forwarded LAN/VPN prefix; do not infer LAN from the proxy
  address.
- **VPN:** WireGuard/Tailscale clients can be trusted by explicitly listing
  their stable VPN subnet. VPN egress NAT that collapses clients to the proxy
  or host address cannot distinguish them.
- **Cloudflare before NPM:** NPM may see Cloudflare's edge IP, not the visitor.
  Trust Cloudflare's published proxy CIDRs only if the origin cannot be reached
  around Cloudflare and NPM sanitizes/forwards CF-Connecting-IP. Alternatively
  enable the explicit CF header source only after that boundary is verified.
  A single proxy hop configuration alone cannot make arbitrary Cloudflare
  headers trustworthy.
- **Network changes during a session:** the opening IP snapshot is not enough.
  Each HTTP command and each WebSocket command can be re-resolved from its
  request/socket peer, and roster updates can be filtered at send time. An
  established WebSocket's TCP peer does not change when a phone moves from Wi-Fi
  to mobile data; the old socket disconnects/reconnects on ordinary networks,
  but periodic revalidation is still needed for policy edits and unusual
  tunnels. Long-lived status subscriptions should stop transmitting gated
  updates once access is revoked.

### Proposed design

1. Use one shared normalized IP resolver configured by `TRUSTED_PROXIES`,
   `TRUSTED_PROXY_HOPS` (default 1), a forwarded-header source, and an explicit
   opt-in for CF-Connecting-IP. Use the same resolved address for Fastify
   `req.ip`, rate limits, diagnostics and policy decisions. Direct peers ignore
   forwarding headers. Invalid or ambiguous resolution is not local.
2. Resolve validated `TRUSTED_NETWORKS` from the admin setting unless the
   environment variable is set (environment wins). Authorization is evaluated
   at request/command/push time and is not cached between connections.
3. Persist global default, admin override, one-time migration notice state,
   and per-device overrides in `kv`, keyed by discovered IDs. New and existing
   devices default to `trusted_networks_only`; `everyone` and `admins_only` are
   also available. Admins can inspect/configure devices remotely. Their
   playback bypass is controlled by the admin override.
4. Centralize visibility and per-target control checks in session/device helper
   functions. Filter every roster and active-target presentation, and guard
   direct routes, group operations, transfer-to-device, nested TV-agent handoff
   and each command. Unknown and forbidden IDs have identical public responses.
5. On policy/network loss, audio already on a renderer continues. The socket
   loses the renderer's roster/status and commands are denied; its session target
   appears as unavailable until the user switches output. An administrator may
   stop playback from an eligible network or with admin override.
6. Add rate-limited audit events for policy/network changes and denied commands;
   add admin connection diagnostics that show peer/forwarded/resolved IP and
   plain-language warnings without exposing headers to non-admin users.

### Implemented APIs and operator behavior

- `GET/PUT /api/admin/device-access` reads or changes trusted CIDRs, global
  policy, admin override, notice state, and per-device overrides. It also
  returns the admin-only discovered-device inventory and whether the admin's
  resolved address is inside the trusted CIDRs. `TRUSTED_NETWORKS` from the
  environment is read-only and wins over the database value.
- Device response fields and control routes remain compatible. Non-admin
  server-device IDs are opaque stable strings so they cannot disclose a host;
  the server continues accepting legacy physical IDs from already-installed
  clients when that device is currently discovered and allowed. No client
  update is required.
- `GET /api/admin/connection-check` reports the admin request's TCP peer,
  relevant forwarded headers, resolved client IP, network match, and warnings.
  The page is available at Settings → Admin → Playback devices.
- `GET /api/speakers/groups` only returns groups whose members are all
  permitted. The existing authenticated direct speaker endpoints keep their
  request shape; non-admin list IDs are opaque aliases. Denied direct requests
  return generic 404 responses and denied WebSocket commands return a generic
  `device-error` event.
- Policy changes, trusted-network changes and denied controls are written to
  the existing audit log. Denied WebSocket attempts are rate-limited to one
  audit event per socket per minute.
- Admin inventory and connection diagnostics include network addresses by
  design; non-admin rosters do not. Client-detected devices, sharing routes,
  stream tokens, discovery, and takeover behavior are unchanged.
- A WebSocket cannot learn that a phone moved networks while its TCP connection
  remains alive: reverse-proxy forwarding headers are captured at upgrade and
  do not change with the socket. Normal network changes break the WebSocket and
  the reconnect is classified using its new IP. Policy changes immediately
  trigger filtered roster broadcasts. Existing audio continues after access is
  revoked; the client sees an unavailable target and can select another output.

Docker discovery usually requires host networking (as in `docker/compose.yml`)
to receive mDNS/SSDP multicast. For proxy IP resolution in a bridged setup,
configure the NPM container's stable IP or narrowly scoped Docker subnet in
`TRUSTED_PROXIES`; never add that subnet to `TRUSTED_NETWORKS` just because the
server sees it as its TCP peer.

The design cannot classify clients reliably if the proxy overwrites/removes all
usable client address information or if upstream NAT makes distinct networks
indistinguishable. In that case the safe result is fail-closed; configure a
reliable header source, split DNS, or a VPN subnet. Device-network access does
not protect against a compromised trusted client or replace account security.

