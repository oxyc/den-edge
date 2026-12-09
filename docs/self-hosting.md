# Self-hosting den-edge

den-edge is one static binary in a `scratch` image: the sync relay, the Den web app, the hosted TV app and the
Cast page. It keeps all its state under one directory and talks to your media node
([den-hearth](https://github.com/oxyc/den-hearth)) and dataset addon ([den-atlas](https://github.com/oxyc/den-atlas))
over plain HTTP on a private network. Put a TLS proxy in front of it for anything a browser outside your LAN uses.

Every route it answers is listed in [routes.md](routes.md); every variable in the README's
[Configuration](../README.md#configuration) table. This page is the subset a public deployment needs.

## Build the image

Some origins are compiled into the web bundles, so build your own image rather than running the published one,
which carries another deployment's origins. The build refuses to start without the required arguments:

| Build argument | Required | What it is |
|---|---|---|
| `DEN_VERSION` | yes | the release version, `X.Y.Z` (the repository's `VERSION` file) |
| `DEN_PARENT_ORIGINS` | yes | the exact origins, space-separated, that may frame the Cast sender: your web app's public origin, and `http://localhost:5173` if you develop against it |
| `DEN_PARENT_ORIGINS_EXTRA` | no | further exact origins for your own development faces |
| `DEN_TV_WEB_ORIGIN` | yes | the web app's public origin, which links opened from the hosted TV app name |
| `GIT_REVISION` | no | recorded as the image's `org.opencontainers.image.revision` label |

```sh
docker build \
  --build-arg DEN_VERSION="$(cat VERSION)" \
  --build-arg DEN_PARENT_ORIGINS="https://den.example" \
  --build-arg DEN_TV_WEB_ORIGIN="https://den.example" \
  -t den-edge:local .
```

The image listens on `8080`, runs as uid/gid `65532`, and keeps its state in `/data`. It contains no shell, so a
container health check has to come from outside (`curl http://<host>:8080/health`).

## Host names

den-edge decides what to serve from the request's `Host` ([Faces](routes.md#faces)):

| Variable | Example | Serves |
|---|---|---|
| `WEB_HOSTS` | `den.example` | the web app, the addon relay, the device routes the web app calls, and the MCP connector |
| `API_HOSTS` | `api.den.example` | the device API only, never the web app or the addon relay |
| `TV_WEB_HOSTS` | `tv.den.example` | the hosted LG/webOS TV app and every route it calls |

Any name in none of these lists (a LAN address, a tailnet name) serves everything. Set at least `WEB_HOSTS` on a
public deployment, so a stranger on the public name never reaches routes only a TV should call (`/link`, `/sync/`,
`/wake/*`) or `/metrics`.

`WEB_ORIGINS` lists browser origins allowed to call den-edge cross-origin. The web app served by den-edge itself is
same-origin and needs none.

## Who may start a library

`NEW_LIBRARIES` defaults to `open`: any first write starts a library. On a public name set it to:

- `members`: only a device that proves it holds another library here may start one (a TV moving to a new key), or
  the one library a live guest grant reserved. A stranger cannot use the store, and neither can a new household.
- `visitors`: anyone may start a library, held to smaller caps (`VISITOR_LIBRARY_MAX_*`) and daily limits
  (`VISITOR_LIBRARIES_*`), and never treated as a household.

The combined Den addon and Remux are relayed on the public faces only when this is `members` or `visitors`.

A store that lost its data needs `open` again for its TVs to write their libraries back.

## Addons behind den-edge

`ADDON_RELAY` maps a path on den-edge's own origin to an addon on the private network, so a browser on the public
name needs no CORS and no credential for the addon:

```
ADDON_RELAY=/den=http://hearth:8090,/remux=http://hearth:8090,/atlas=http://atlas:8080,/mcp=http://den-mcp:8096
```

Each value is a bare `http(s)://host[:port]` origin; an entry with a path is skipped. `/den` and `/remux` keep their
prefix upstream, which matches den-hearth's single-port layout. Every other mount has its prefix stripped, so
`/scout`, `/reel` and `/subtitles` need an origin that serves that addon at its root: den-hearth's per-service
listeners (`HEARTH_<SERVICE>_PORT`), which its self-host Compose file turns off.

On the public faces `/scout`, `/den` and `/remux` answer only a household member (`x-den-library-member`); a
refusal is `404`. `/atlas`, `/reel` and `/subtitles` are open, on a per-address budget.

For guest and managed playback through den-edge, set the same random `REMUX_EDGE_SECRET` here and in den-hearth.
`DEN_PLAYBACK_ENABLED=1` turns on the combined-Den playback routes.

## Addresses clients use

`ROUTES` is the table `GET /routes` serves ([routes-v1](https://github.com/oxyc/den-spec/blob/main/wire/routes-v1.md)):
every address for each service, in order, as `<service>=<entry> <entry>;<service>=…`. Services are `edge`, `scout`,
`play`, `subs`, `atlas`, `reel` and `remux`.

```
ROUTES=edge=http://192.0.2.10:8080 https://api.den.example;atlas=https://den.example/atlas;reel=https://den.example/reel
```

`edge` must carry at least one HTTPS entry: it is the only way a device with no stored table, or away from home,
reaches den-edge. `ROUTES_PUBLIC`, when set, is served instead on the Web, API and TV names, so the public names
need not publish your LAN addresses. HTTPS media origins in `ROUTES` are added to the web app's content security
policy; anything else the page fetches directly (a media CDN, a wildcard name) goes in `CSP_MEDIA_ORIGINS`.

## Behind a proxy

Every per-address limit (pairing, library creation, recovery, the relay budgets) keys on the visitor's address.
Behind a reverse proxy every visitor arrives from the proxy, so name it in `TRUSTED_PROXIES` (comma-separated IPs).
den-edge then reads the last `X-Forwarded-For` entry from those addresses. An entry written `cf:<ip>` marks a proxy
that sets `CF-Connecting-IP` itself (`cloudflared`), which is read first. Two kinds of proxy must reach den-edge from
different addresses, or the `cf:` trust covers both.

TLS terminates at the proxy; den-edge speaks plain HTTP. The proxy must pass the original `Host`, since faces are
chosen by it. Requests with two `Host` fields are refused.

## Keys and secrets

All optional. Each is a secret: keep it out of the image and out of the repository.

| Variable | Turns on |
|---|---|
| `TMDB_KEY` | `/tmdb/`: lends your TMDB key to devices without one (`TMDB_DAILY_MAX` caps it) |
| `OMDB_KEY` | `/ratings/`: IMDb, Rotten Tomatoes and Metacritic ratings (`OMDB_DAILY_MAX`) |
| `DOESTHEDOGDIE_KEY` | `/warnings/`: content warnings |
| `SEGMENTS_KEY` | intro and credits scans through den-remux for `/skipdb/` |
| `METRICS_TOKEN` | `/metrics` |
| `OAUTH_ISSUER` + `OAUTH_SIGNING_KEY` | the MCP connector: `OAUTH_ISSUER` is the public HTTPS origin assistants reach (normally the web app's), `OAUTH_SIGNING_KEY` an Ed25519 private key (32 bytes, unpadded base64url). The startup line prints the public key den-mcp's `TOKEN_PUBLIC_KEYS` must hold |
| `MCP_WRITE_PUBLIC_KEY` | assistant library writes and reads: den-mcp's X-Wing public key (`cargo run --example writekey` in den-mcp) |
| `REMUX_EDGE_SECRET` | guest remux sessions and ending a revoked guest's sessions |

`STORE_CAP_BYTES` (1 GiB by default) bounds the whole store on disk; a write past it is `507`.

## A minimal Compose file

Next to den-hearth's [`selfhost/compose.yaml`](https://github.com/oxyc/den-hearth/blob/main/selfhost/compose.yaml),
on one shared network:

```yaml
name: den

services:
  edge:
    image: den-edge:local          # built as above
    restart: unless-stopped
    cap_drop: [ALL]
    security_opt:
      - no-new-privileges:true
    ports:
      - "127.0.0.1:8080:8080"      # only the TLS proxy on this host reaches it
    environment:
      WEB_HOSTS: den.example
      API_HOSTS: api.den.example
      NEW_LIBRARIES: members
      TRUSTED_PROXIES: 127.0.0.1
      ADDON_RELAY: /den=http://hearth:8090,/remux=http://hearth:8090
      ROUTES: edge=https://api.den.example
      REMUX_EDGE_SECRET: ${REMUX_EDGE_SECRET}
    volumes:
      - edge-data:/data
    networks: [den]

  hearth:
    image: ghcr.io/oxyc/den-hearth:latest
    env_file: [hearth.env]          # den-hearth's selfhost/.env, from its init.sh
    environment:
      PORT: "8090"
      HEARTH_SCOUT_PORT: "0"
      HEARTH_REEL_PORT: "0"
      HEARTH_SUBS_PORT: "0"
      HEARTH_REMUX_PORT: "0"
      REMUX_EDGE_SECRET: ${REMUX_EDGE_SECRET}
    volumes:
      - hearth-cache:/cache
    networks: [den]

networks:
  den:

volumes:
  edge-data:
  hearth-cache:
```

A named volume is writable by the image's uid. A bind mount for `/data` must be owned by `65532:65532`.

With a Caddy on the host, one site block per public name is enough:

```
den.example, api.den.example {
    reverse_proxy 127.0.0.1:8080
}
```

## Backups

Back up `/data` except `generation` and `grants/`: a restored store mints a new generation, which tells every
device to re-read and write back what the snapshot lacks, and reissues its guest invites. The README's
[State](../README.md#state) section describes each directory.
