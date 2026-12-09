# Future OpenSubsonic sharing API: feasibility

This is a design note only. The public web-share feature remains a separate,
token-scoped surface; a Subsonic adapter should call the same share service
and must not expose the authenticated Slopify session queue.

## Minimum useful endpoint set

An OpenSubsonic-compatible client needs more than `createShare` and
`getShares` to play a share. The minimum read surface is:

- `ping` and `getLicense`, for client capability checks.
- `getMusicFolders`, `getIndexes` or `getArtists`, and the relevant
  `getArtist`, `getAlbum`, `getSong` methods for browse trees.
- `search3` for client search.
- `getCoverArt` for the scoped album cover.
- `stream` with byte-range support, plus `getLyrics` where the client
  supports it.
- `getPlaylists`, `getPlaylist`, and possibly `createPlaylist` only if the
  client is expected to edit its own playlist.
- Share management methods: `createShare`, `getShares`, `updateShare`, and
  `deleteShare`.

Slopify should expose only the current tracks inside a shared album or
playlist. Each browse, cover, lyrics, and stream lookup must verify membership
through the same share service used by the web player. A scoped adapter should
not use the normal library endpoints with an untrusted ID.

## Authentication

Classic Subsonic token authentication computes a value from the user's
plaintext password and a client salt. Slopify stores only Argon2id hashes, so
it cannot compute this response and should not weaken password storage to
support it.

OpenSubsonic API keys are the better fit: issue an independent random key per
user, store only its hash, allow revocation, and let clients send it over TLS.
Per-user app passwords are another option, but need a UI, audit trail and
revocation behavior. A user API key must be separate from a public share token:
the former authenticates an account, while the latter is limited to one
resource and its allowed actions.

## State and queues

Subsonic clients are stateless HTTP clients and generally maintain their own
queues. That fits public sharing well. A Subsonic adapter should not create or
modify Slopify's WebSocket session queue unless a future explicit integration
asks for that. If play tracking is supported, it can record listens against
the authenticated account or the share play-session table without changing
queue state.

## Field mapping

| Slopify share field | Subsonic representation |
| --- | --- |
| `expires_at` | Share expiry timestamp if the client implements OpenSubsonic share extensions; otherwise returned in a Slopify extension field |
| `description` | Share description/comment |
| `allow_download` | `downloadable` |
| `max_plays`, `play_count` | No standard equivalent; extension fields |
| `password_hash` | No standard equivalent; authenticate the share before listing or streaming |
| `revoked_at` | Omit the share from `getShares` or return an unavailable error |

The API needs an extension/version negotiation story because standard clients
do not agree on expiry, passwords, play limits or update/delete operations.

## Effort and recommendation

A read-only adapter for browse, search, artwork, lyrics and ranged streams is
roughly a medium project (several days including client compatibility tests).
Account API keys, playlist mutations and the four share-management calls add
another medium-sized piece. Supporting a broad set of clients reliably will
take longer than implementing the endpoints themselves because Subsonic
clients vary in their handling of extensions and authentication.

Recommended scope: first add per-user OpenSubsonic API keys, then a read-only
library adapter for authenticated users. Add share-specific browsing and
streaming through the existing share service, followed by management methods
only after testing against representative clients. Keep classic password
token authentication unsupported.
