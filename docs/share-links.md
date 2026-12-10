# Public share links

## Share defaults

Share defaults are stored in the user's existing preferences JSON. Read or update
them through the existing authenticated `GET /api/prefs` and `PATCH /api/prefs`
routes using the `shareDefaults` object:

```json
{
  "shareDefaults": {
    "expiryDays": 7,
    "allowDownload": false,
    "allowOriginal": false,
    "showSharedBy": true,
    "maxPlays": null
  }
}
```

The server clamps the expiry to `SHARE_MAX_LIFETIME_DAYS` (built-in default: 365)
and rejects invalid expiry or play limits. No password is stored in preferences.

`POST /api/shares` accepts `resourceType` and `resourceId`, plus optional
`expiresAt`, `allowDownload`, `allowOriginal`, `password`, `description`, and
`maxPlays`. When a field is omitted, the server uses the saved user's defaults,
then the built-in defaults. Explicit request fields win. This lets native clients
create tokenized public shares without embedding preference logic. The route
returns the canonical public URL in `url` (`/share/<token>` by default). Existing
share list, edit, revoke, delete, public player, and download endpoints are
unchanged.

The public share metadata response also includes `libraryUrl`, a Slopify app
link that opens the shared track, album, or playlist for users signed into that
server. Playlist deep links use `/?playlist=<id>` and resolve the user's saved
playlist before opening it.

## Older native links

Previous iOS and Android clients generated `/?track=<id>`, `/?album=<id>`, or
`/?artist=<id>` on the main server address locally. These are authenticated
Slopify deep links, not public share records, and have no expiry/password or
public-player behavior. New clients ask `POST /api/shares` for track, album, and
playlist shares and pass the server-returned URL to the native share sheet.
Artist links remain the old deep-link format because public share records do not
support artists. Older installed clients continue opening their existing deep
links through the existing app route; no migration is needed because they were
never rows in the shares table. The API change is additive.

## Player implementation

See [player-foundation.md](player-foundation.md) for the public player library
choice and the HLS decision.
