# Route reference

Every route den-edge answers, grouped by what it is for. The README's [Routes](../README.md#routes) table carries
the long-form detail (limits, error bodies) for the device routes; this page is the index: method, who may call it,
which host names answer it, and the den-spec contract it implements.

`cargo test --test routes_doc` checks this page against the router: a route label `src/handler.rs` can return that
no row here covers fails it.

Spec links point at [den-spec](https://github.com/oxyc/den-spec) `wire/`. A route with no link has no separate
contract: den-edge's code and tests are its definition.

## How a request is routed

1. **Cast host.** A request whose `Host` is `CAST_ORIGIN`'s host gets the Cast sender page and nothing else (not
   even `/health`).
2. **Feature switches.** With `DEN_PLAYBACK_ENABLED` off, the combined-Den playback routes and
   `/grant/den-install` / `/grant/den-configure` are `404`, with no preflight and no route label. `/den/migrate` is
   always `404`.
3. **Face.** The `Host` header picks a face: a `TV_WEB_HOSTS` name is **TV**, a `WEB_HOSTS` name **Web**, an
   `API_HOSTS` name **API**, and any other name (LAN address, tailnet name) **Both**. A malformed or duplicated
   `Host` is refused. What each face serves is in [Faces](#faces).
4. **Methods.** Each route has a fixed method set. `HEAD` passes wherever `GET` does; any other method is
   `405 method_not_allowed`. An `OPTIONS` with `Access-Control-Request-Method` from a `WEB_ORIGINS` origin gets the
   CORS preflight answer (never for `/metrics`).
5. **Body caps.** A declared body larger than the route's cap is refused before it is read (`413`): 256 KiB by
   default, 2 MiB for a library batch or rewrite rows, 2 KiB for diagnostics beacons, 4 MiB for atlas's
   `/recommend` through the relay.

Every response carries `x-request-id` (`rid`), and the request log line names a fixed route label, never a
key or a path segment.

### Credentials

| Name | Header | Proves |
|---|---|---|
| link key | `x-den-link` | a paired device's inbox queue |
| library token | `x-den-library-token` | write/read access to one library (set by its first write) |
| member | `x-den-library-member: <id>:<token>` | membership of a household library on this store |
| grant | `x-den-grant: <gid>:<secret>` | a live, redeemed guest grant |
| bearer | `Authorization: Bearer <access token>` | an MCP connector session (`/oauth/token`) |
| wake controller | `x-den-wake-controller: <id>.<secret>` | an enrolled wake controller |
| metrics | `Authorization: Bearer $METRICS_TOKEN` | the operator |

## Faces

| Face | Serves |
|---|---|
| Both (LAN, tailnet, any unlisted name) | everything |
| TV (`TV_WEB_HOSTS`) | everything, plus the hosted TV app's files instead of the web app's |
| API (`API_HOSTS`) | the device routes (`/link`, `/inbox`, `/pair/`, `/sync/`, `/lib/`, `/grant/`, `/recovery*`, `/assistant/*`, `/playback/receipts/*`, `/play/result*`, `/wake/*`, `/device-log`, `/metrics`), the shared proxies, and the routes every face answers. Never the web app or the addon relay |
| Web (`WEB_HOSTS`) | the web app, the addon relay, the device routes the web app calls (pairing, library, grants, recovery, assistant, receipts, play results, `/inbox/append`, `/inbox/pending`, `/inbox/listening`, `/inbox/drain`), the shared proxies, and the routes every face answers. Never `/link`, `/sync/`, `/wake/*`, `/device-log` or `/metrics` |

Every face answers `/health`, `/version`, `/routes` and `/config`. The shared proxies (`/tmdb/`, `/warnings/`,
`/ratings/`, `/metadata/`, `/skipdb/`), the diagnostics beacons and the MCP connector (`/mcp`, `/oauth/…`,
`/.well-known/oauth-…`) answer on every face. `/capabilities/profiles` answers only on Web and TV.

## Service and discovery

| Route | Methods | Auth | What it does | Contract |
|---|---|---|---|---|
| `/health` | GET | none | `{"status":"ok"}`, or `degraded` with `X-Den-Degraded: public_listener_unavailable` | |
| `/version`, `/manifest.json` | GET | none | `{"version"}` (`/manifest.json` exists so a deploy can read the `Cache-Tag`) | |
| `/config` | GET | none | the TV's kill switch and update gate, `features`, the Simkl client id | |
| `/capabilities/profiles` | GET | none | `{"enabled":true[,"preview":true]}` on a `PROFILES_HOSTS` / `PROFILES_PREVIEW_HOSTS` web name, else `404`; `x-den-born-households: 1` under `NEW_LIBRARIES=visitors` | [profiles-v1](https://github.com/oxyc/den-spec/blob/main/wire/profiles-v1.md) |
| `/routes` | GET | none | every address per service (`ROUTES`); Web, API and TV get `ROUTES_PUBLIC` instead when it is set | [routes-v1](https://github.com/oxyc/den-spec/blob/main/wire/routes-v1.md) |
| `/metrics` | GET | metrics | Prometheus text; `404` without the token, `405` for another method once authorized | |

## Pairing and the inbox

| Route | Methods | Auth | What it does | Contract |
|---|---|---|---|---|
| `/pair/new` | POST | none | a TV opens a pairing session: `{nameplate, expiresAt}` | [pairing-v1](https://github.com/oxyc/den-spec/blob/main/wire/pairing-v1.md) |
| `/pair/open` | POST | none | the joining device trades the nameplate for `{sid}` | pairing-v1 |
| `/pair/{sid}/{a–d}` | GET, PUT | session id | the four CPace messages, each written once | pairing-v1 |
| `/pair/{sid}` | DELETE | session id | either side ends a pairing | pairing-v1 |
| `/link` | DELETE | link key | unlinking erases the link's inbox, plugins and settings | |
| `/inbox/append` | POST | link key | a paired device's sealed message for the TV | [inbox-v1](https://github.com/oxyc/den-spec/blob/main/wire/inbox-v1.md) |
| `/inbox/drain` | GET, POST | link key(s) | take one queue (`GET`) or up to 16 (`POST {keys}`); `?wait=S` holds up to 25 s | inbox-v1 |
| `/inbox/pending` | POST | link key | whether the sender's own message is still queued (`{"queued": …}`), never a drain | inbox-v1 |
| `/inbox/listening` | POST | link key | whether a receiver currently holds a drain on that queue | inbox-v1 |
| `/sync/{id}` | DELETE | none | erases a backup a retired link left: `{deleted: true}` | |

## Library

All `/lib/{id}` routes take `x-den-library-token`; a library at wire minimum 3 or more also takes
`x-den-wire` (`426 upgrade_required` below it), and a write sends `x-den-generation`
(`409 generation_changed` when it differs).

| Route | Methods | What it does | Contract |
|---|---|---|---|
| `/lib/{id}/batch` | POST | transactional writes `{writes: [{k, base, v}]}` → `{head, applied, conflicts}`; budgeted per library | [library-v4](https://github.com/oxyc/den-spec/blob/main/wire/library-v4.md) |
| `/lib/{id}/changes` | GET | `?since=&limit=` (or `?before=`, or `?keys=`) → `{entries, head, more}`; `?wait=S` holds a `since` read up to 25 s | library-v4 |
| `/lib/{id}/member` | PUT | replaces the library's membership proof with the key the member header carries | library-v4 |
| `/lib/{id}` | DELETE | deletes a library (key reset); with `x-den-exclusive-attempt` + `x-den-successor`, the locked retirement of a compound reset | library-v4, [profiles-v1](https://github.com/oxyc/den-spec/blob/main/wire/profiles-v1.md) §9.1 |
| `/lib/{id}/rewrite` | POST | opens a staged rewrite | library-v4 |
| `/lib/{id}/rewrite/{rid}/rows` | POST | stages rows | library-v4 |
| `/lib/{id}/rewrite/{rid}/commit` | POST | commits the rewrite | library-v4 |
| `/lib/{id}/rewrite/{rid}` | DELETE | aborts it | library-v4 |
| `/lib/{id}/exclusive-operation` | POST | acquires a compound key-reset lock (or a journal-less recovery) | profiles-v1 §9.1 |
| `/lib/{id}/exclusive-operation/source` | GET | the household's reset state, `newAttempt` | profiles-v1 §9.1 |
| `/lib/{id}/exclusive-operation/{attempt}` | GET, DELETE | looks up or aborts an attempt | profiles-v1 §9.1 |
| `/lib/{id}/exclusive-operation/{attempt}/successor` | POST | the one successor-household commit | profiles-v1 §9.1 |

The retired owner-split routes (`/lib/{id}/profile-capability`, `/lib/{id}/profile-migration[/…]`) are `404`.

## Guests and grants

| Route | Methods | Auth | What it does |
|---|---|---|---|
| `/lib/{id}/grants` | GET, POST | member | list, or invite a named guest (`{gid, code, grant}`) |
| `/lib/{id}/grants/{gid}` | PUT, DELETE | member | edit or extend, or revoke |
| `/lib/{id}/grants/{gid}/code` | POST | member | a new invite link for the same guest |
| `/grant/redeem` | POST | invite code | `{code, secretHash}` → `{gid, name, addons, expiresAt}` |
| `/grant/addons` | GET | grant | the guest's virtual installs (`/<addon>/~<gid>`); `410 grant_expired` |
| `/grant/{gid}` | DELETE | grant | the guest leaves |
| `/grant/library` | POST | grant | reserves the one synced library the guest may start |
| `/grant/device-ticket` | POST | grant | a ticket another device spends for a slot |
| `/grant/device` | POST | ticket | spends a ticket |
| `/grant/usage` | POST | grant | counts one playback start against the grant |
| `/grant/den-install` | PUT, DELETE | grant | the guest's own sealed combined-Den config (`DEN_PLAYBACK_ENABLED`) |
| `/grant/den-configure` | POST | grant | opens the combined-Den configure page for the guest (`DEN_PLAYBACK_ENABLED`) |

A guest reaches a shared addon at `/<addon>/~<gid>/…` with `x-den-grant`; den-edge swaps in the host's real install
segment, strips the manifest's install id, and scrubs the segment from answers. Every refusal there is the same
`404`.

## Recovery codes

| Route | Methods | Auth | What it does | Contract |
|---|---|---|---|---|
| `/recovery` | GET, POST, DELETE | member | list, store `{locator, sealed}`, or delete `{locator}` | [recovery-code](https://github.com/oxyc/den-spec/blob/main/wire/recovery-code.md) §5 |
| `/recovery/open` | POST | none | a new device redeems a code: `{sealed}` or `404 unknown_code` | recovery-code |
| `/recovery/timing` | POST | none | one Argon2id timing the browser measured, for the log | |

## Assistant (MCP connector)

den-edge is the connector's OAuth 2.1 authorization server and relays `/mcp` to den-mcp. The household tools
behind it are described in [Assistant tools](#assistant-tools).

| Route | Methods | Auth | What it does | Contract |
|---|---|---|---|---|
| `/.well-known/oauth-authorization-server` | GET | none | RFC 8414 metadata: code flow, PKCE S256, public clients | |
| `/.well-known/oauth-protected-resource[/mcp]` | GET | none | relayed to den-mcp (RFC 9728) | |
| `/oauth/register` | POST | none | RFC 7591 dynamic client registration | |
| `/oauth/authorize` | GET | none | redirects to the web app's consent page, `/connect?request=<id>` | |
| `/oauth/request/{id}` | GET | none | the consent page's `{client, redirectHost, verified}` | |
| `/oauth/request/{id}/approve`, `…/deny` | POST | member or grant | the answer; a body `{write: {grant, key}}` and/or `{read: {grant, key, readKey}}` adds the library scopes (members only) | [assistant-v1](https://github.com/oxyc/den-spec/blob/main/wire/assistant-v1.md) |
| `/oauth/token` | POST | PKCE verifier or refresh token | `{access_token, refresh_token, expires_in}`; the access token is a 15-minute EdDSA `at+jwt` | |
| `/oauth/revoke` | POST | any token of the session | RFC 7009; ends the connection | |
| `/oauth/connections` | GET | member or grant | Settings › Assistants list | |
| `/oauth/connections/{sid}` | DELETE | member or grant | disconnects one | |
| `/mcp` | any | bearer | relayed to den-mcp, streamed; the session and its member or grant are checked on every call | |
| `/assistant/dropbox` | PUT / GET | member / bearer | the library's drop-box public key: a device puts it, den-mcp reads it | assistant-v1 §9 |
| `/assistant/append` | POST | bearer (write) | den-mcp queues a sealed request; `"queue": "tv"` and `"tv": <lane>` for plays | assistant-v1 §9, §16 |
| `/assistant/drain` | POST | member | every waiting request, oldest first; `?queue=tv`, `?tv=`, `?wait=S` | assistant-v1 §9, §16 |
| `/assistant/ack` | POST | member | removes requests up to a `seq` | assistant-v1 §9 |
| `/assistant/tv` | GET | bearer (write) | whether a TV is online or wakeable, and each TV lane | assistant-v1 §16 |
| `/assistant/request/{seq}` | GET | bearer (write) | whether a request still waits or a device took it (`?queue=`, `&tv=`) | assistant-v1 §16 |
| `/assistant/projection/{grant}` | PUT, DELETE | member | a device publishes or drops a read grant's sealed projection | assistant-v1 §15 |
| `/assistant/projection` | GET | bearer (read) | den-mcp fetches the session's projection | assistant-v1 §15 |

`OAUTH_ISSUER` and `OAUTH_SIGNING_KEY` together turn the connector on; without them every route here is `404`.
The write and read scopes need `MCP_WRITE_PUBLIC_KEY` as well.

### Assistant tools

The tools themselves are implemented in [den-mcp](https://github.com/oxyc/den-mcp); den-edge decides who may
connect, stores the opaque queue and projection, and gates every call. den-edge never opens a sealed request or a
projection.

| Tools | Scope | Who can grant it | What den-edge does for it |
|---|---|---|---|
| `den_search`, `den_filter_titles`, `den_filter_values`, `den_find_people`, `den_title`, `den_similar`, `den_open_facet`, `search`, `fetch` | `den:search` | a library member, or a guest with a live invite | relays `/mcp`; den-mcp asks den-atlas |
| `den_watchlist_add`, `den_watchlist_remove`, `den_mark_seen`, `den_rate`, `den_play_on_tv`, `den_play_trailer`, `den_tv_status`, `den_play_status` | `den:library.write` | a library member only ("Allow changes to my library and playing on my TV"); `403 write_not_for_guests` for a guest | serves `GET /assistant/dropbox`, takes `POST /assistant/append`, answers `/assistant/tv` and `/assistant/request/{seq}`; a TV or Den Web drains and applies |
| `den_watchlist`, `den_continue_watching`, `den_history`, `den_ratings`, `den_recommend` | `den:library.read` | a library member only ("Allow reading my watchlist and history"); `403 read_not_for_guests` for a guest | serves `GET /assistant/projection`, which a TV or Den Web published |

A guest's connection is capped at 5 per invite and ends with the grant; a library's at 50. A library key reset, a
revoked grant or a revoked connection stops the next `/mcp` call.

## Play on TV and wake controllers

| Route | Methods | Auth | What it does | Contract |
|---|---|---|---|---|
| `/play/result` | POST | member | a receiver stores one sealed play result (memory, ten minutes) | [play-results-v1](https://github.com/oxyc/den-spec/blob/main/wire/play-results-v1.md) |
| `/play/result/{address}` | GET | member or bearer | the requester reads results; `?wait=` holds for a new one | play-results-v1 |
| `/wake/controllers` | POST | member or bearer (write) | enrolls a wake controller for the library | [wake-controller-v1](https://github.com/oxyc/den-spec/blob/main/wire/wake-controller-v1.md) |
| `/wake/controllers/{id}` | DELETE | member or bearer (write) | removes one | wake-controller-v1 |
| `/wake/targets` | GET | member or bearer (write) | the library's controllers and their targets | wake-controller-v1 |
| `/wake/poll` | POST | wake controller | the controller's long poll (`?wait=`), with acks | wake-controller-v1 |

## Playback receipts

| Route | Methods | Auth | What it does | Contract |
|---|---|---|---|---|
| `/playback/receipts/callback` | POST | one-use capability | Hearth posts a sealed completion receipt | [playback-receipts-v1](https://github.com/oxyc/den-spec/blob/main/wire/playback-receipts-v1.md) |
| `/playback/receipts/drain` | POST | member | the household drains its receipt queue | playback-receipts-v1 |
| `/playback/receipts/ack` | POST | member | acknowledges receipt ids | playback-receipts-v1 |

## Shared proxies and caches

Each lends a household key the caller does not hold, and keeps answers on disk for every device. A visitor is
served what is kept; a member's request may ask upstream.

| Route | Methods | Auth | What it does |
|---|---|---|---|
| `/tmdb/3/…` | GET | none (members get a larger allowance) | TMDB with `TMDB_KEY` on an allowlist of paths; `404 tmdb_proxy_off` without the key |
| `/tmdb/warm` | POST | none | starts warming the TMDB cache: `204` |
| `/ratings/imdb/<tt>` | GET | none (member for upstream) | OMDb ratings with `OMDB_KEY` |
| `/warnings/imdb/<tt>` | GET | none (member for upstream) | doesthedogdie content warnings with `DOESTHEDOGDIE_KEY`, always `private`; anyone not a member, live grant or own `x-api-key` reads kept warnings at a browsing pace (`429` past it) |
| `/skipdb/<tt>[/<s>/<e>]` | GET | none | SkipDB skip segments, falling back to den-remux's detected segments (`SEGMENTS_KEY`) |
| `/metadata/title` | PUT | member | a client publishes allowlisted title metadata it observed |
| `/metadata/title/query` | POST | none | reads those observations |

## Addon relay

`ADDON_RELAY` mounts each `/<prefix>` on a LAN origin (`/scout`, `/atlas`, `/reel`, `/subtitles`, `/remux`, `/den`,
`/mcp`). The relay answers on Web, TV and Both, never on API. It passes `GET`, `HEAD` and `POST` (plus `PUT` on
combined-Den playback track selection and `DELETE` on a scout cancel or a receipt end), forwards only a short
allowlist of request and response headers (including `X-Den-Degraded` and `Server-Timing`), and keeps cookies and
redirects behind it. `/remux` and `/den` keep their prefix upstream; the others have it stripped.

| Mount | On Web and TV | Contract |
|---|---|---|
| `/atlas/…` | open to anyone, per-address budget; `/recommend` takes up to 4 MiB | [atlas-api-v1](https://github.com/oxyc/den-spec/blob/main/wire/atlas-api-v1.md) |
| `/scout/…` | members only (`404` otherwise) | |
| `/reel/…` | open; trailer media streams with ranges on its own budget. `/reel/transport` and `/reel/activate` are den-edge's own (POST): they open the signed media listener for the caller's address | |
| `/subtitles/…` | open | |
| `/remux/…` | members only, and only while `NEW_LIBRARIES` is not `open`; only its control routes (`/remux/health`, `/remux/session`, `/remux/releases`, `/remux/speed`, a session's `subtitle-resync`) plus den-edge's `/remux/grant` and a member's `/remux/segments/scan`; never video | |
| `/den/…` | members only, and only while `NEW_LIBRARIES` is not `open`; an install's `/den/{config}/manifest.json` is open | see below |

On Both (LAN, tailnet) the member gates do not apply. A refused member gate is the same `404` an unknown route
gets.

### Combined Den (`/den/{config}/…`)

These reach den-hearth's combined Den addon. `{config}` is an install segment, or `~<gid>` for a guest.

| Route | Methods | What it does | Contract |
|---|---|---|---|
| `/den/{config}/playback/capabilities` | GET | playback probe (`DEN_PLAYBACK_ENABLED`) | [playback-sessions-v1](https://github.com/oxyc/den-spec/blob/main/wire/playback-sessions-v1.md) |
| `/den/{config}/playback/preparations` | POST | prepares a release | playback-sessions-v1 |
| `/den/{config}/playback/preparations/{id}/{retry\|close}` | POST | | playback-sessions-v1 |
| `/den/{config}/playback/sessions` | POST | starts a session | playback-sessions-v1 |
| `/den/{config}/playback/sessions/{id}/{renew\|replace\|retry\|heartbeat\|close}` | POST | | playback-sessions-v1 |
| `/den/{config}/playback/sessions/{id}/tracks` | PUT | selects audio and subtitle tracks | playback-sessions-v1 |
| `/den/{config}/read/{addons\|catalog\|metadata\|sources\|subtitles}` | POST | provider-neutral reads | [read-resources-v1](https://github.com/oxyc/den-spec/blob/main/wire/read-resources-v1.md) |
| `/den/{config}/activity/capabilities` | GET | | [activity-events-v1](https://github.com/oxyc/den-spec/blob/main/wire/activity-events-v1.md) |
| `/den/{config}/activity/{settings\|events}` | POST | | activity-events-v1 |
| `/den/{config}/jobs` | GET, POST | durable Hearth jobs | [hearth-jobs-v1](https://github.com/oxyc/den-spec/blob/main/wire/hearth-jobs-v1.md) |
| `/den/{config}/jobs/targets/resolve` | POST | | hearth-jobs-v1 |
| `/den/{config}/jobs/{commands\|requests\|jobs}/{id}` | GET | | hearth-jobs-v1 |
| `/den/{config}/cast-subtitle` | POST | stages the chosen WebVTT for a Cast receiver under a random, expiring URL | |

A guest without a personal Den install gets `403 jobs_personal_install_required` on the jobs routes.

## Diagnostics beacons

Fire-and-forget `POST`s. All but `/device-log` are capped at 2 KiB, rate-limited per address and schema-checked
(an unknown field is `400`); they write the request log only, never the store.

| Route | What it reports |
|---|---|
| `/diagnostics/failure` | a client's terminal failure ([`contracts/failure-report-schema-v2.json`](../contracts/failure-report-schema-v2.json)) |
| `/playback/startup` | the web player's startup timing |
| `/playback/page-error` | a page that broke or never rendered |
| `/playback/load` | a load outcome |
| `/playback/outcome` | how a session ended |
| `/playback/route` | how playback was routed |
| `/playback/cast` | a Cast or AirPlay attempt |
| `/performance/event` | a performance event |
| `/device-log` | a personal build's redacted log batch, forwarded to `DEVICE_LOG_UPSTREAM` (API and Both only) |

## Cast

On `CAST_ORIGIN`'s host den-edge serves only the Cast sender and away-browser player from `CAST_DIR`. No API
route, web app or `/health` answers there.

## Web app files

Any other `GET` on Web, TV or Both is a file of the web app (`WEB_DIR`) or, on TV, of the hosted TV app
(`TV_WEB_DIR`); a path with no file behind it gets the app shell.
