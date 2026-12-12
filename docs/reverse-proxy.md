# HTTPS and a reverse proxy

On your home network you can use Slopify at `http://<server>:8080` as is. To
reach it from outside, put it behind a reverse proxy that adds HTTPS: the apps
send a sign-in token with every request, and that should never cross the
internet unencrypted.

What the proxy has to do:

- **Pass WebSockets on `/api/ws`.** That socket carries the shared session
  (what is playing, on which device, the queue). Without it the apps load and
  browse but playback control and Home Assistant's player stay dead.
- **Not buffer audio.** Songs are streamed with range requests; buffering
  makes seeking slow and long songs start late.
- **Forward the client address** (`X-Forwarded-For` or `X-Real-IP`). Configure
  `TRUSTED_PROXIES` with the IP/CIDR that Slopify sees as NPM's TCP peer and
  leave `TRUSTED_PROXY_HOPS=1` for NPM directly in front of Slopify. The app
  honors forwarding only from those peers; it resolves XFF from the right and
  ignores spoofable values on the left. Do not list the client LAN as a trusted
  proxy. If Cloudflare sits before NPM, NPM must sanitize/forward the visitor
  address and the actual trusted chain must be configured; do not enable
  `CF-Connecting-IP` unless that trust boundary is verified.
- **Gate server-discovered playback devices by network.** Add the visitor LAN
  and VPN ranges to `TRUSTED_NETWORKS` (for example
  `192.168.1.0/24,10.8.0.0/24`) or set them in Settings → Admin → Playback
  devices. Use the Connection check there to confirm peer and resolved IP.
  A Docker bridge address is the proxy peer, not proof that the visitor is
  local. Split DNS or VPN may be needed when hairpin NAT hides the LAN address.

Keep `PUBLIC_URL` pointed at the public HTTPS origin for SSO and share links.
Speakers fetch audio directly from `SPEAKER_URL`, which should be a LAN
address reachable from the speaker. DLNA/LinkPlay renderers such as WiiM need
plain HTTP, for example `http://192.168.1.10:8080`; Slopify detects this
address automatically with host networking.

Network rules are a convenience access boundary, not strong authentication:
any authenticated client whose resolved address falls inside a trusted CIDR
can use trusted-only server devices. Keep account authentication enabled and
trust only the actual proxy peers.

## Public shares

Public player and scoped media endpoints are all below `SHARE_PATH_PREFIX`
(default `/share`). Point `PUBLIC_URL` at the public HTTPS address so generated
links and Open Graph URLs work outside the LAN. Keep this location
unbuffered: stream responses are progressive and album/playlist archives are
streamed. The app itself enforces per-client limits using the resolved address; proxy
limits below are an additional coarse guard. Do not cache HTML or share API
responses, since passwords, expiry, revocation and play limits are checked at
request time. Cover responses are scoped too and intentionally not immutable.

Example nginx location (inside the `server` block above):

```nginx
location ^~ /share/ {
    proxy_pass http://192.168.1.10:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 30m;
    add_header X-Robots-Tag "noindex, nofollow" always;
}
```

Caddy can route the prefix separately without stripping it:

```caddy
music.example.com {
    @shares path /share/*
    handle @shares {
        reverse_proxy 192.168.1.10:8080 {
            flush_interval -1
        }
    }
    handle {
        reverse_proxy 192.168.1.10:8080 {
            flush_interval -1
        }
    }
}
```

For Traefik, add a dedicated router and attach the same service; a rate-limit
middleware can be scoped to that router. Keep the path unchanged:

```yaml
labels:
  - traefik.http.routers.slopify-share.rule=Host(`music.example.com`) && PathPrefix(`/share/`)
  - traefik.http.routers.slopify-share.entrypoints=websecure
  - traefik.http.routers.slopify-share.tls=true
  - traefik.http.routers.slopify-share.service=slopify
  - traefik.http.routers.slopify-share.middlewares=share-limit
  - traefik.http.middlewares.share-limit.ratelimit.average=40
  - traefik.http.middlewares.share-limit.ratelimit.period=1s
```

Adjust the proxy limit for your audience; Slopify's own limit is the
configurable `SHARE_RATE_MAX` and is substantially more generous to support
cover, lyrics and audio requests from ordinary listeners.

## Caddy

Caddy handles HTTPS certificates, WebSockets and forwarded headers on its own:

```
music.example.com {
	reverse_proxy 192.168.1.10:8080 {
		flush_interval -1
	}
}
```

## nginx

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name music.example.com;
    # ssl_certificate / ssl_certificate_key: from certbot or your own

    location / {
        proxy_pass http://192.168.1.10:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        # the live session socket
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 1h;
        # stream audio as it comes
        proxy_buffering off;
        # Spotify history imports (an extended history zip can be hundreds of MB)
        client_max_body_size 1g;
    }
}

# once, in the http block:
map $http_upgrade $connection_upgrade { default upgrade; '' close; }
```

## Traefik

```yaml
    labels:
      - traefik.enable=true
      - traefik.http.routers.slopify.rule=Host(`music.example.com`)
      - traefik.http.routers.slopify.tls.certresolver=letsencrypt
      - traefik.http.services.slopify.loadbalancer.server.port=8080
```

Traefik passes WebSockets without extra settings. With `network_mode: host`,
Traefik reaches the container through the host's address instead of a
Docker network: point a file-provider service at `http://192.168.1.10:8080`.

## Checking it

- `https://music.example.com/api/healthz` answers `{"ok":true}`.
- Sign in from your phone off Wi-Fi, play a song, and pause it from another
  device: if the pause arrives, WebSockets are passing.
