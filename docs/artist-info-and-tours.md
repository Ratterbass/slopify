# Artist information and concerts

Artist information and tour dates are under development and are disabled by
default. The artist provider adapter is server-side; web and native clients do
not call outside data providers directly.

## Provider setup

Set `ARTIST_INFO_ENABLED=1` and/or `TOURS_ENABLED=1` only after configuring the
relevant providers. `TICKETMASTER_ENABLED=1` requires a private developer key in
`TICKETMASTER_API_KEY` or `TICKETMASTER_API_KEY_FILE`. Do not add credentials to
compose examples, logs, screenshots or the public repository. Ticketmaster's
current Discovery API page reports 5 requests/second and 5,000/day, while its FAQ
reports 2 requests/second and 5,000/day. Slopify uses 2 requests/second until
Ticketmaster confirms the quota for the particular key. Coverage varies by
market and ticketing partner; local gigs and small independent venues can be
missing. Ticketmaster attribution is shown with its results and returned links
are retained without adding affiliate parameters.
Ticketmaster's API terms allow Event Content storage only for a reasonable
period to provide the service and require removal within 24 hours of an owner
request. The planned cache TTL is 12 hours and will have an explicit
invalidation path. Ticket inventory/pricing is not retained as durable data.

### Bandsintown: explicit written permission required

The provider ships disabled. Its current help page says artist/team API keys
are linked to one artist unless Bandsintown authorizes otherwise; broader
platform use requires an API access request, and the service says it does not
accept personal/educational project requests or provide public keys. An app ID
does not grant permission to use data for a Slopify instance. Before enabling,
the operator must obtain written approval that covers the Slopify application,
the requested artists, display in the self-hosted web and native clients, and
the required data handling. If permission is restricted to certain artists,
set `BANDSINTOWN_ARTIST_ALLOWLIST` with those Slopify artist IDs or canonical
names. The provider will refuse other artists.

Configuration requires all three conditions:

- `BANDSINTOWN_ENABLED=1`
- `BANDSINTOWN_APP_ID` or `BANDSINTOWN_APP_ID_FILE`
- `BANDSINTOWN_PERMISSION_ACKNOWLEDGED=1`

The admin page states: **“Bandsintown access requires approval from
Bandsintown; you confirm you have it.”** This is an operator attestation, not a
permission grant. A missing app ID or acknowledgement prevents startup when the
provider is enabled. A rejected app ID (401/403) disables its provider instance
and reports the failure. The server never logs the app ID.

Bandsintown's Data Applications Terms (last updated 2019-02-25) permit
session-based caching only if Bandsintown is notified and cached material is
updated when applicable metadata changes. They prohibit transfer, redistribution
or retransmission outside the granted use, reserve discretion over request
quotas, require attribution, prohibit indistinguishable aggregation with other
providers, and reserve the right to require cached data deletion and to impose
fees. No numeric API rate limit is published in the reviewed docs. Slopify does
not write Bandsintown payloads into a durable cache or expose them through public
shares, exports, calendar feeds, integrations or other third-party services.
Returned event, ticket and artist URLs are preserved exactly as supplied,
including `app_id`, `came_from`, and UTM parameters. Bandsintown results must
remain clearly attributed and source-distinct. Notify Bandsintown about
session-based caching before using the adapter. Written authorization must
explicitly cover any broader cache or display path before it is added.

## Identity and privacy

Artist IDs inside Slopify are stable catalog IDs, not MusicBrainz IDs. The
scanner currently reads recording/release MBIDs but not artist MBIDs. Matching
will prefer artist MBIDs from file tags when supported, then use conservative
MusicBrainz matching. Ambiguous names stay unmatched until corroborated or
manually confirmed; fuzzy matches are not displayed as facts. Bandsintown's
documented artist endpoint identifies by name, Bandsintown ID or Facebook page
ID, and its reviewed schema does not establish an MBID field, so the adapter
does not accept an exact-name response as a high-confidence identity.

Provider calls contain only artist identity and, where needed, a coarse region.
They do not contain usernames, account IDs, listening history, exact location,
client IPs or auth tokens. Location preferences are private to each user and
should store country/city or city-level rounded coordinates, not location
history. Wikipedia text must retain article/license attribution (CC BY-SA), be
sanitized to plain text, and link to its source. Commons images require checking
the individual media license and showing its required attribution.

## Availability and limitations

The current app has artist profiles and home sections but no concert data
endpoint yet. Tour-date results, concert regional settings and offline caches
are not enabled until the provider, API and UI slices are complete. Ticketmaster
is the first generally usable event source after an admin supplies its key.
Bandsintown use is limited to written permission and is not assumed to be
available for personal instances. Songkick does not currently expose an
actionable public API key request flow. Setlist.fm is for historical setlists,
not upcoming events. Artist biographies and images are omitted when their
license/attribution cannot be established.

## Source references

- [Ticketmaster FAQ](https://developer.ticketmaster.com/support/faq/)
- [Ticketmaster Discovery API](https://developer.ticketmaster.com/products-and-docs/apis/discovery/v2/)
- [Bandsintown API documentation](https://help.artists.bandsintown.com/en/articles/9186477-api-documentation)
- [Bandsintown API access and app ID](https://help.artists.bandsintown.com/en/articles/7053475-what-is-the-bandsintown-api)
- [Bandsintown Data Applications Terms](https://new-corp.squarespace.com/data-applications-terms)
- [Bandsintown Terms of Use](https://corp.bandsintown.com/terms)
- [Bandsintown API usage guidance](https://help.artists.bandsintown.com/en/articles/13142424-optimizing-api-usage)
- [MusicBrainz API](https://musicbrainz.org/doc/MusicBrainz_API)
- [MusicBrainz rate limiting](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting)
- [Wikimedia API policies](https://www.mediawiki.org/wiki/Wikimedia_APIs/Access_policy)
