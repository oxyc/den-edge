//! Routing, and what every request goes through: the per-route method allowlist and body cap, the request
//! id, the request log and the metrics.

use crate::AppState;
use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::Response;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// A request remains charged until its response body's final frame. The bulk share leaves sixteen positions for
/// small control/state work while still allowing the concurrency-64 throughput harness to queue briefly rather
/// than multiplying memory under a burst.
pub const REQUESTS: usize = 64;
pub const BULK_REQUESTS: usize = 48;
pub const CONTROL_REQUESTS: usize = REQUESTS - BULK_REQUESTS;
const _: () = assert!(CONTROL_REQUESTS > 0);
const ADMISSION_WAIT: Duration = Duration::from_millis(25);

/// Body ceiling for every route that takes one except a library batch: clears every real inbox and pairing body
/// with room to spare.
pub const MAX_BODY_BYTES: usize = 256 * 1024;

/// The TV's kill-switch and update gate, and the public client configuration a browser needs to offer what it
/// can offer. Nothing in it is a secret: it is what any client of this box may know about itself.
fn config(state: &AppState) -> String {
    let mut config = json!({
        "minSupportedVersion": "0.1.0",
        "recommendedVersion": "0.1.0",
        "features": { "addonModule": true, "aiReco": false },
    });
    // Whether the Apple TV offers profiles. `false` is the operator's rollback signal and `true` the switch-on;
    // absent (the default) leaves the TV "unavailable".
    if let Some(on) = state.profiles_tv {
        config["features"]["profiles"] = Value::Bool(on);
    }
    // SIMKL's PIN flow runs in the browser and needs only the app's public client id. Left out when unset, so
    // the web app hides a sign-in it could not complete rather than offering one that fails.
    if let Some(id) = &state.simkl_client_id {
        config["simklClientId"] = Value::String(id.clone());
    }
    // The address an assistant is connected with (Settings › Assistants); absent while it is off.
    if let Some(oauth) = &state.oauth {
        config["mcpUrl"] = Value::String(oauth.resource.clone());
    }
    // The cast page's origin, so the player can ask it whether a Chromecast is on the network while its own video
    // keeps playing, before moving playback anywhere. Absent while casting is off.
    if let Some(origin) = &state.cast_origin {
        config["castOrigin"] = Value::String(origin.clone());
    }
    config.to_string()
}

/// Immutable public discovery answers. Configuration cannot change after `AppState` is shared, so serialize and
/// hash these three small representations once instead of doing both again on every client startup.
pub(crate) struct PreparedPublicJson {
    config: PreparedJson,
    routes: PreparedJson,
    routes_public: Option<PreparedJson>,
}

struct PreparedJson {
    body: Bytes,
    etag: HeaderValue,
}

impl PreparedJson {
    fn new(body: String) -> Self {
        let body = Bytes::from(body);
        let etag = crate::cache::tag(&body);
        Self { body, etag }
    }
}

impl PreparedPublicJson {
    pub(crate) fn new(state: &AppState) -> Self {
        Self {
            config: PreparedJson::new(config(state)),
            routes: PreparedJson::new(crate::routes::to_json(&state.routes).to_string()),
            routes_public: state
                .routes_public
                .as_ref()
                .map(|routes| PreparedJson::new(crate::routes::to_json(routes).to_string())),
        }
    }

    fn routes(&self, face: Face) -> &PreparedJson {
        match (face, &self.routes_public) {
            (Face::Web | Face::Api | Face::Tv, Some(public)) => public,
            _ => &self.routes,
        }
    }
}

pub async fn handle(State(state): State<Arc<AppState>>, mut req: Request) -> Response {
    let started = Instant::now();
    // In the answer and in the log line, so a device's report can be matched to this request.
    let rid = crate::hex(&crate::random_bytes::<8>());
    if request_host(&req)
        .is_ok_and(|host| host.is_some_and(|host| crate::cast::is_host(state.cast_origin.as_deref(), &host)))
    {
        return cast(&state, req, started, &rid).await;
    }
    let method = req.method().clone();
    let path = req.uri().path().to_owned();
    let library_request = path.starts_with("/lib/");
    let den_disabled = (den_playback_path(&path)
        || matches!(path.as_str(), "/grant/den-install" | "/grant/den-configure"))
        && !state.den_playback_enabled;
    let route_disabled = den_disabled || path == "/den/migrate";
    // A disabled feature is not a route. In particular, do not disclose its method/body contract in metrics or
    // let the generic preflight answer advertise its private candidate-token header. Exclusive-operation is
    // different: its authenticated source reports admission while continuation/recovery remains a route.
    let route = if route_disabled { "other" } else { route_label(&path) };
    let origin = allowed_origin(&state, &req);
    let bulk = !is_control(route, &method);
    let admission = admit(&state, bulk)
        .await
        .map(|admission| AdmissionSlot { admission: Arc::new(std::sync::Mutex::new(Some(admission))), bulk });
    if admission.is_err() {
        state.metrics.request_refused(bulk);
    }
    let mut resp = match admission.as_ref() {
        Err(()) => busy(),
        Ok(slot) => match &origin {
            Some(_)
                if method == Method::OPTIONS
                    && !route_disabled
                    && route != "/metrics"
                    && req.headers().contains_key(header::ACCESS_CONTROL_REQUEST_METHOD) =>
            {
                preflight()
            }
            _ => {
                req.extensions_mut().insert(slot.clone());
                dispatch(&state, req, route, &rid, route_disabled).await
            }
        },
    };
    if method == Method::HEAD {
        *resp.body_mut() = Body::empty();
    }
    if library_request {
        let headers = resp.headers_mut();
        if !headers.contains_key("x-den-wire-min") {
            headers.insert("x-den-wire-min", HeaderValue::from_static("2"));
        }
        if !headers.contains_key("x-den-generation") {
            headers.insert("x-den-generation", HeaderValue::from_static("0"));
        }
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    // Cloudflare keeps this host's HTML and JSON by a Cache Rule: a GET of `/` answered `no-cache` reports
    // `cf-cache-status: REVALIDATED`, where HTML outside any rule reports `DYNAMIC`. Cloudflare documents that such a
    // rule keeps an answer naming no policy for a default edge TTL (not measured here), which would hand one member's
    // answer to whoever asks next. So every answer names one, and only a handler that means its answer to be kept
    // says anything else.
    if !resp.headers().contains_key(header::CACHE_CONTROL) {
        resp.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    if let Some(origin) = origin {
        resp.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        resp.headers_mut().insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("x-den-wire-min, x-den-generation, x-den-skipdb"),
        );
    }
    if !state.web_origins.is_empty() {
        resp.headers_mut().append(header::VARY, HeaderValue::from_static("origin"));
    }
    harden(resp.headers_mut());
    if let Ok(id) = HeaderValue::from_str(&rid) {
        resp.headers_mut().insert("x-request-id", id);
    }
    let status = resp.status().as_u16();
    state.metrics.record(route, status);
    if state.log_requests {
        let tags: Vec<(&str, &str)> = [
            ("err", resp.extensions().get::<ErrorCode>().map(|c| c.0.as_str())),
            ("why", resp.extensions().get::<Why>().map(|w| w.0)),
            ("scope", resp.extensions().get::<ListenerScope>().map(|s| s.0)),
            ("tmdb", resp.headers().get("x-den-tmdb").and_then(|v| v.to_str().ok())),
            ("file", resp.extensions().get::<crate::web::Served>().map(|s| s.0)),
            ("startup", resp.extensions().get::<StartupTag>().map(|s| s.0.as_str())),
            ("field", resp.extensions().get::<ReportField>().map(|s| s.0.as_str())),
            ("pageErr", resp.extensions().get::<PageErrorTag>().map(|s| s.0.as_str())),
            ("failure", resp.extensions().get::<FailureTag>().map(|s| s.0.as_str())),
            ("load", resp.extensions().get::<LoadTag>().map(|s| s.0.as_str())),
            ("perf", resp.extensions().get::<PerformanceTag>().map(|s| s.0.as_str())),
            ("playback", resp.extensions().get::<PlaybackOutcomeTag>().map(|s| s.0.as_str())),
            ("playbackRoute", resp.extensions().get::<PlaybackRouteTag>().map(|s| s.0.as_str())),
            ("cast", resp.extensions().get::<CastTag>().map(|s| s.0.as_str())),
            ("src", resp.extensions().get::<SrcTag>().map(|s| s.0)),
            ("at", (route == "/den").then(|| den_route(&path))),
        ]
        .into_iter()
        .filter_map(|(name, value)| Some((name, value?)))
        .collect();
        let ms = started.elapsed().as_millis();
        eprintln!("{}", log_line(&method, route, status, ms, &rid, &tags));
    }
    if let Ok(slot) = admission {
        let admission = crate::lock(&slot.admission).take();
        resp = resp.map(|body| Body::new(Admitted { body, admission }));
    }
    resp
}

/// A request for the Cast page's own name (`cast.rs`), before any route sees it. Admitted and counted like any
/// other, and logged as `/cast` whatever its path, but answered with the page's own headers alone: none of
/// `harden`'s, no CORS, no request id.
async fn cast(state: &AppState, req: Request, started: Instant, rid: &str) -> Response {
    let method = req.method().clone();
    let resp = match admit(state, true).await {
        Err(()) => {
            state.metrics.request_refused(true);
            busy()
        }
        Ok(admission) => {
            let mut resp = crate::cast::serve(state, &method, req.uri().path()).await;
            if method == Method::HEAD {
                *resp.body_mut() = Body::empty();
            }
            resp.map(|body| Body::new(Admitted { body, admission: Some(admission) }))
        }
    };
    let status = resp.status().as_u16();
    state.metrics.record("/cast", status);
    if state.log_requests {
        eprintln!("{}", log_line(&method, "/cast", status, started.elapsed().as_millis(), rid, &[]));
    }
    resp
}

pub(crate) fn busy() -> Response {
    retry_after(StatusCode::SERVICE_UNAVAILABLE, &error("server_busy"), 1_000)
}

/// A request's admission, shared with its handler (a request extension) so a held request (`hold.rs`) gives it back
/// while it only waits and takes it again before it answers: a waiting request holds no slot of `REQUESTS`.
#[derive(Clone)]
pub(crate) struct AdmissionSlot {
    admission: Arc<std::sync::Mutex<Option<Admission>>>,
    bulk: bool,
}

impl AdmissionSlot {
    /// Run `wait` without this request's admission, then admit it again. False when no slot came free; the request
    /// is then answered `server_busy`, as one that never got in is. Without a slot — a handler called directly —
    /// it only waits.
    pub(crate) async fn wait_out(
        slot: Option<&Self>,
        state: &AppState,
        wait: impl std::future::Future<Output = ()>,
    ) -> bool {
        let Some(slot) = slot else {
            wait.await;
            return true;
        };
        drop(crate::lock(&slot.admission).take());
        wait.await;
        match admit(state, slot.bulk).await {
            Ok(admission) => {
                *crate::lock(&slot.admission) = Some(admission);
                true
            }
            Err(()) => {
                state.metrics.request_refused(slot.bulk);
                false
            }
        }
    }
}

struct Admission {
    _request: tokio::sync::OwnedSemaphorePermit,
    _bulk: Option<tokio::sync::OwnedSemaphorePermit>,
    metrics: Arc<crate::metrics::Metrics>,
    bulk: bool,
}

impl Drop for Admission {
    fn drop(&mut self) {
        self.metrics.request_released(self.bulk);
    }
}

/// Control is deliberately an allowlist. An unknown path, a newly added route, or a typo must not inherit the
/// reserved lane merely because it was not classified yet.
fn is_control(route: &str, method: &Method) -> bool {
    if route == "/metrics" {
        return matches!(*method, Method::GET | Method::HEAD);
    }
    matches!(
        route,
        "/health"
            | "/version"
            | "/config"
            | "/capabilities/profiles"
            | "/routes"
            | "/link"
            | "/inbox/append"
            | "/inbox/pending"
            | "/inbox/listening"
            | "/inbox/drain"
            | "/pair/new"
            | "/pair/open"
            | "/pair/:sid"
            | "/pair/:sid/:slot"
            | "/sync/:id"
            | "/grant/redeem"
            | "/grant/addons"
            | "/grant/usage"
            | "/grant/library"
            | "/grant/device-ticket"
            | "/grant/device"
            | "/grant/den-configure"
            | "/grant/:gid"
            | "/reel/transport"
            | "/reel/activate"
            | "/lib/:id/grants"
            | "/lib/:id/grants/:gid"
            | "/lib/:id/grants/:gid/code"
            | "/lib/:id"
            | "/recovery"
            | "/recovery/open"
            | "/oauth/authorize"
            | "/oauth/register"
            | "/oauth/token"
            | "/oauth/revoke"
            | "/oauth/connections"
            | "/oauth/connections/:sid"
            | "/oauth/request"
            | "/.well-known/oauth"
            | "/assistant/dropbox"
            | "/assistant/append"
            | "/assistant/drain"
            | "/assistant/ack"
            | "/assistant/tv"
            | "/assistant/request"
            | "/playback/receipts/callback"
            | "/playback/receipts/drain"
            | "/playback/receipts/ack"
            | "/wake/controllers"
            | "/wake/poll"
            | "/wake/targets"
    )
}

async fn permit(
    semaphore: &Arc<tokio::sync::Semaphore>,
) -> Result<(tokio::sync::OwnedSemaphorePermit, bool), ()> {
    match Arc::clone(semaphore).try_acquire_owned() {
        Ok(permit) => Ok((permit, false)),
        Err(tokio::sync::TryAcquireError::NoPermits) => {
            tokio::time::timeout(ADMISSION_WAIT, Arc::clone(semaphore).acquire_owned())
                .await
                .map_err(|_| ())?
                .map(|permit| (permit, true))
                .map_err(|_| ())
        }
        Err(tokio::sync::TryAcquireError::Closed) => Err(()),
    }
}

async fn admit(state: &AppState, bulk: bool) -> Result<Admission, ()> {
    // Take the subcap first: bulk waiters must never occupy the positions reserved for control work.
    let (bulk_permit, bulk_waited) = if bulk {
        let (permit, waited) = permit(&state.bulk_request_slots).await?;
        (Some(permit), waited)
    } else {
        (None, false)
    };
    let (request, request_waited) = permit(&state.request_slots).await?;
    state.metrics.request_admitted(bulk, bulk_waited || request_waited);
    Ok(Admission { _request: request, _bulk: bulk_permit, metrics: Arc::clone(&state.metrics), bulk })
}

/// The admission guard is part of the response body rather than the handler future. Hyper may spend far longer
/// delivering a file or stream than constructing its headers, and dropping an unread body releases both permits.
struct Admitted {
    body: Body,
    admission: Option<Admission>,
}

impl Admitted {
    fn release(&mut self) {
        drop(self.admission.take());
    }
}

impl http_body::Body for Admitted {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Result<http_body::Frame<Self::Data>, Self::Error>>> {
        let frame = std::pin::Pin::new(&mut self.body).poll_frame(cx);
        if matches!(frame, std::task::Poll::Ready(None | Some(Err(_)))) {
            self.release();
        }
        frame
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }

    fn size_hint(&self) -> http_body::SizeHint {
        self.body.size_hint()
    }
}

impl Drop for Admitted {
    fn drop(&mut self) {
        self.release();
    }
}

/// An error answer's `error` code, carried on the response for the request log. An extension, not a header: it
/// never leaves this server.
#[derive(Clone)]
pub struct ErrorCode(pub String);

/// Which check produced an error answer whose code alone is shared by several (`bad_request`), for the request log
/// as `why=`. A fixed label, never anything from the request.
#[derive(Clone, Copy)]
pub struct Why(pub &'static str);

/// The media listener grant a public remux session asked for (`browser`, `hint`, `wide:cast`, `wide:ipv6`), carried on
/// the response for the request log like `ErrorCode`.
#[derive(Clone, Copy)]
pub struct ListenerScope(pub &'static str);

/// A browser's playback-startup timing (`startup.rs`), carried on the response for the request log like
/// `ErrorCode`. Already joined into `name:value,name:value` text by the typed, allowlisted fields it came
/// from — never a title, a URL or a token, by construction rather than by scrubbing.
#[derive(Clone)]
pub struct StartupTag(pub String);

/// A browser's page error (`diagnostics.rs`), carried on the response for the request log like `StartupTag`.
#[derive(Clone)]
pub struct PageErrorTag(pub String);

/// A privacy-minimized client failure (`diagnostics.rs`), made only from closed enums and bounded identifiers.
#[derive(Clone)]
pub struct FailureTag(pub String);

/// A browser's page-load timing (`diagnostics.rs`), carried on the response for the request log like `StartupTag`.
#[derive(Clone)]
pub struct LoadTag(pub String);

/// A native client's identity-free performance boundary (`diagnostics.rs`).
#[derive(Clone)]
pub struct PerformanceTag(pub String);

/// The field a refused report failed on (`diagnostics.rs`): a name of a few letters, never its value.
#[derive(Clone)]
pub struct ReportField(pub String);

/// A browser's playback-session outcome (`diagnostics.rs`), carried on the response for the request log like
/// `StartupTag`.
#[derive(Clone)]
pub struct PlaybackOutcomeTag(pub String);

/// A browser player's source-routing decision (`diagnostics.rs`), kept separate from a session outcome because a
/// final managed failure may never open a session at all.
#[derive(Clone)]
pub struct PlaybackRouteTag(pub String);

/// A browser's cast or AirPlay attempt (`diagnostics.rs`), carried on the response for the request log like
/// `StartupTag`.
#[derive(Clone)]
pub struct CastTag(pub String);

/// Where a `/skipdb` answer came from when it was not SkipDB (`detected`, or the `pending`/`unknown` miss that
/// followed asking den-remux), for the request log as `src=`.
#[derive(Clone)]
pub struct SrcTag(pub &'static str);

/// Which Hearth route a `/den` request was for, for the request log as `at=`: the metric label stays one `/den`, and
/// a fixed label never carries the install segment or a guest id.
fn den_route(path: &str) -> &'static str {
    let rest = path.strip_prefix("/den/").unwrap_or("");
    let (first, tail) = rest.split_once('/').unwrap_or((rest, ""));
    // The owner's setup routes sit straight under `/den`; everything else is under an install or `~<gid>`.
    match first {
        "configure" => return "configure",
        "config-key" => return "config-key",
        "validate" => return "validate",
        "_receipt" => return "playback/receipt",
        _ => {}
    }
    match tail.split('/').next().unwrap_or("") {
        "configure" => "install/configure",
        "config-key" => "install/config-key",
        "validate" => "install/validate",
        "config" => "install/config",
        "availability" => "install/availability",
        "manifest.json" => "install/manifest",
        "stream" => "install/stream",
        "subtitles" | "subtitle" => "install/subtitles",
        "meta" => "install/meta",
        _ => "other",
    }
}

/// The one line each request is logged as. Tags go on the end as `name=value`: an error answer's code, so a
/// refusal can be told from another with the same status; a public session's listener scope; whether a TMDB
/// answer came from the cache (`x-den-tmdb`); which kind of web-app file was served; a browser's playback-
/// startup timing (`startup.rs`); and a page error, a playback outcome or a cast attempt (`diagnostics.rs`).
/// Nothing of the request's body or address does.
fn log_line(method: &Method, route: &str, status: u16, ms: u128, rid: &str, tags: &[(&str, &str)]) -> String {
    let mut line = format!("{method} {route} {status} {ms}ms rid={rid}");
    for (name, value) in tags {
        line.push_str(&format!(" {name}={value}"));
    }
    line
}

/// Tags a JSON answer with its `error` code, when it has one, for the request log.
fn with_error_code(mut resp: Response, body: &Value) -> Response {
    if let Some(code) = body.get("error").and_then(Value::as_str) {
        resp.extensions_mut().insert(ErrorCode(code.to_owned()));
    }
    resp
}

/// What every answer carries, for the day one is opened as a page or embedded elsewhere: no type sniffing, no
/// referrer (a TMDB image request would otherwise carry this host's name), this origin only, and none of the
/// powerful browser features. An API answer is data, so it also gets a policy under which, rendered, it can do
/// nothing. A page's own policy (the web app's) is left as it is.
fn harden(headers: &mut HeaderMap) {
    for (name, value) in [
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::STRICT_TRANSPORT_SECURITY, "max-age=31536000"),
        (HeaderName::from_static("cross-origin-opener-policy"), "same-origin"),
        (HeaderName::from_static("cross-origin-resource-policy"), "same-origin"),
        (
            HeaderName::from_static("permissions-policy"),
            "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
        ),
    ] {
        if !headers.contains_key(&name) {
            headers.insert(name, HeaderValue::from_static(value));
        }
    }
    let is_json =
        headers.get(header::CONTENT_TYPE).is_some_and(|v| v.as_bytes().starts_with(b"application/json"));
    if is_json && !headers.contains_key(header::CONTENT_SECURITY_POLICY) {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("default-src 'none'; frame-ancestors 'none'; sandbox"),
        );
    }
}

/// The request's `Origin` when it is one of `WEB_ORIGINS` — the Den web app, which the browser serves from
/// another origin than den-edge's. Credentials travel only in explicit headers this allow-list permits.
fn allowed_origin(state: &AppState, req: &Request) -> Option<HeaderValue> {
    let origin = req.headers().get(header::ORIGIN)?;
    let value = origin.to_str().ok()?;
    state.web_origins.iter().any(|o| o == value).then(|| origin.clone())
}

/// The answer to an allowed origin's CORS preflight: the methods the routes take and the headers that carry
/// the keys, remembered for a day.
fn preflight() -> Response {
    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::NO_CONTENT;
    let headers = resp.headers_mut();
    // Neutral playback carries an explicit contract/client tuple on capability and control requests. The packaged
    // TV origin therefore preflights even GET; all four names must be authorized together.
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, PUT, POST, DELETE, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(
            "content-type, x-den-link, x-den-library-token, x-den-library-member, \
             x-den-exclusive-attempt, x-den-successor-token, x-den-grant, \
             x-den-wire, x-den-wire-min, x-den-generation, idempotency-key, \
             x-den-playback-sessions, x-den-read-resources, x-den-addon-activity, \
             x-den-library-wire, x-den-client, x-den-client-version, \
             x-den-client-generation, x-den-interface-locale",
        ),
    );
    headers.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    resp
}

/// `rid` is this request's id, the one the log line and the answer both carry. It travels on to an addon the
/// relay asks, so a line here and a line there can be put side by side — without it the two halves of one
/// request were two unrelated entries in two journals.
async fn dispatch(
    state: &Arc<AppState>,
    req: Request,
    route: &'static str,
    rid: &str,
    route_disabled: bool,
) -> Response {
    // This precedes method validation and declared/body length checks so every shape of the dormant surface is
    // uniformly absent. `handle` also labels it as `other` and suppresses preflight before reaching here.
    if route_disabled {
        return bare_json(StatusCode::NOT_FOUND, &error("not_found"));
    }
    let path = req.uri().path().to_owned();
    let face = Face::of(state, &req);
    if !face.serves(&path) {
        return bare_json(StatusCode::NOT_FOUND, &error("not_found"));
    }
    if route == "/metrics" {
        return metrics_response(state, &req);
    }
    // The hosted TV app calls its own origin, so this name answers every route a device or the web app may call,
    // as the LAN and tailnet names do, and serves the TV bundle's files where no route matches. Every request
    // the app made to another name was cross-origin and paid a CORS preflight per distinct URL — one per title on
    // Home, about 200 ms each from a TV away from the box.
    if let Some(allowed) = allowed_methods(route) {
        let m = req.method();
        // A HEAD is a GET without the body, so it passes only where a GET does. Neither it nor an OPTIONS passes
        // anywhere else: `/inbox/drain` took any method but POST for a drain and `/sync/{id}` any method for a
        // delete, so a HEAD emptied a queue and a preflight from an origin not on the list erased a backup.
        if !(allowed.contains(m) || m == Method::HEAD && allowed.contains(&Method::GET)) {
            return bare_json(StatusCode::METHOD_NOT_ALLOWED, &error("method_not_allowed"));
        }
    }
    // Refused before a byte of the body is read; `read_json` holds the same cap for a body that declares
    // no length.
    if declared_length(&req).is_some_and(|n| n > body_cap(route) as u64) {
        return bare_json(StatusCode::PAYLOAD_TOO_LARGE, &error("payload_too_large"));
    }
    let path_and_query = req.uri().path_and_query().map_or_else(|| path.clone(), |pq| pq.as_str().to_owned());
    // The selected WebVTT is staged here before the addon relay sees its `/den/<install>/` mount. The same member
    // or matching guest proof that fetched it authorizes the upload; only its random, expiring URL leaves Den.
    if crate::cast::is_stage_path(&path) {
        return crate::cast::stage(state, req).await;
    }
    // A guest's `/<addon>/~<gid>/…` and its `/remux` control calls, on every face: the grant is the gate, and it
    // comes before the member gate below, which a guest never passes.
    let req = match crate::relay::guest(state, req, rid, face).await {
        Ok(resp) => return resp,
        Err(req) => *req,
    };
    if path.starts_with("/grant/") || crate::grants::is_host_path(&path) {
        return crate::grants::handle(state, req).await;
    }
    if crate::recovery::is_path(&path) {
        return crate::recovery::handle(state, req).await;
    }
    // The MCP connector's authorization server and den-mcp behind it, before the addon relay: `/mcp` is streamed
    // and gated on the token's session, which the addon relay does neither of.
    if crate::oauth::is_path(&path) {
        return crate::oauth::handle(state, req, rid).await;
    }
    // Edge owns transport selection rather than forwarding it to Reel. A valid, short-lived signed `/m/s`
    // capability is checked by Reel over the LAN before the root-owned helper leases this exact visitor address.
    // Metadata and the fallback relay remain on this origin.
    if path == crate::relay::REEL_TRANSPORT {
        return crate::relay::transport_reel(state, req, rid, face).await;
    }
    if path == crate::relay::REEL_ACTIVATE {
        return crate::relay::activate_reel(state, req, rid).await;
    }
    if let Some(target) = crate::relay::target(&state.relays, &path_and_query) {
        return crate::relay::relay(state, req, target, rid, face).await;
    }
    if path.starts_with("/tmdb/") {
        return crate::tmdb::handle(state, req, rid).await;
    }
    // doesthedogdie's content warnings, which a browser cannot ask for itself: they answer no CORS preflight.
    if path.starts_with("/warnings/") {
        return crate::warnings::handle(state, req, rid).await;
    }
    // Allowlisted title metadata learned by a paired client. Provenance keeps direct TMDB observations apart
    // from Atlas's existing JustWatch-sourced IMDb score.
    if path == "/metadata/title" || path == "/metadata/title/query" {
        return crate::title_metadata::handle(state, req).await;
    }
    // OMDb's ratings, kept for every device the same way.
    if path.starts_with("/ratings/") {
        return crate::ratings::handle(state, req, rid).await;
    }
    // SkipDB's skip segments, kept the same way, for the web app alone: the Apple TV asks SkipDB itself and
    // keeps its own answers on the device.
    if path.starts_with("/skipdb/") {
        return crate::skipdb::handle(state, req, rid).await;
    }
    // Fire-and-forget: a browser's own playback-startup timing, for the request log alone (den-edge#234).
    if path == "/playback/startup" {
        return crate::startup::handle(state, req).await;
    }
    // Fire-and-forget: a page error, a playback session's outcome, or a cast/AirPlay attempt — den-edge's own
    // log otherwise sees none of them (den-edge#262).
    if path == "/playback/page-error" {
        return Box::pin(crate::diagnostics::handle_page_error(state, req)).await;
    }
    if path == "/diagnostics/failure" {
        return Box::pin(crate::diagnostics::handle_failure(state, req)).await;
    }
    if path == "/playback/load" {
        return Box::pin(crate::diagnostics::handle_load(state, req)).await;
    }
    if path == "/performance/event" {
        return Box::pin(crate::diagnostics::handle_performance(state, req)).await;
    }
    if path == crate::device_log::PATH {
        return Box::pin(crate::device_log::handle(state, req)).await;
    }
    if path == "/playback/outcome" {
        return Box::pin(crate::diagnostics::handle_playback_outcome(state, req)).await;
    }
    if path == "/playback/route" {
        return Box::pin(crate::diagnostics::handle_playback_route(state, req)).await;
    }
    if path == "/playback/cast" {
        return Box::pin(crate::diagnostics::handle_cast(state, req)).await;
    }
    if path.starts_with("/link") {
        return crate::link::handle(state, req).await;
    }
    if path.starts_with("/inbox") {
        return crate::inbox::handle(state, req).await;
    }
    if crate::assistant::is_path(&path) {
        return Box::pin(crate::assistant::handle(state, req)).await;
    }
    if crate::playback_receipts::is_path(&path) {
        return Box::pin(crate::playback_receipts::handle(state, req)).await;
    }
    if crate::play_result::is_path(&path) {
        return Box::pin(crate::play_result::handle(state, req)).await;
    }
    if crate::controller::is_path(&path) {
        return Box::pin(crate::controller::handle(state, req)).await;
    }
    if path.starts_with("/pair/") {
        return crate::pair::handle(state, req).await;
    }
    if path.starts_with("/sync/") {
        return crate::sync::handle(state, req).await;
    }
    if path.starts_with("/lib/") {
        return crate::library::handle(state, req).await;
    }
    match path.as_str() {
        "/health" => health(state),
        // `/manifest.json` is where the host's `den-update` reads a service's `Cache-Tag` after a deploy, to purge
        // Cloudflare's copies (`cache::CACHE_TAG`). den-edge has no manifest of its own; before this it answered 404,
        // which `den-update`'s `curl -f` reads as no tags, so nothing of den-edge's was ever purged.
        "/version" | "/manifest.json" => revalidated(
            json!({ "version": crate::release_version() }).to_string(),
            req.headers(),
            crate::cache::RELEASE_EDGE,
        ),
        "/config" => state.prepared_public_json.as_ref().map_or_else(
            || revalidated(config(state), req.headers(), ENV_EDGE),
            |prepared| revalidated_prepared(&prepared.config, req.headers()),
        ),
        // A separate, uncached discovery surface keeps a host-scoped canary out of `/config`, whose one prepared
        // representation is deliberately shared by the web, API and LAN faces. Empty means absent, and a listed
        // name still has to be a WEB_HOSTS name: a typo must not expose the capability on the LAN fallback.
        "/capabilities/profiles" => profile_capability(state, &req, face),
        // Both public names get the public table when the deployment built one: a stranger at either has no use
        // for the LAN addresses or the tailnet name, and publishing the homelab's shape to anyone who asks is
        // not part of answering them. The LAN and the tailnet keep the whole table, which is what a TV at home
        // and a phone on the tailnet read.
        //
        // The device API was deliberately exempt from this for a while, and the reason it no longer needs to be
        // is worth recording. A TV does not merely READ this table: it matches its own URLs against it and
        // rewrites them to whatever works from where it is standing, and an away fetch OVERWRITES its stored
        // copy — so a public-only answer here used to make it discard the one `edge` entry keeping its sync and
        // pairing reachable, by its own hand. What changed is on the TV: it now addresses den-edge by the public
        // name to begin with and takes its table from the LAN face at home, so nothing it needs comes from this
        // answer. Trailers are the case that looks alarming and is not — the routes table only ever OVERRIDES a
        // URL that matches an entry, so an addon installed by an address that already works is simply not
        // rewritten, and reel at home lands on the same LAN address either way.
        //
        // What is still load-bearing here is `edge` itself carrying at least one https entry. It is the only
        // bootstrap a device with no stored table has, and the only fallback when the LAN cannot be reached:
        // losing it strands a TV, where losing reel would only cost it a trailer.
        "/routes" => {
            if let Some(prepared) = &state.prepared_public_json {
                return revalidated_prepared(prepared.routes(face), req.headers());
            }
            let table = match (face, &state.routes_public) {
                (Face::Web | Face::Api | Face::Tv, Some(public)) => public,
                _ => &state.routes,
            };
            revalidated(crate::routes::to_json(table).to_string(), req.headers(), ENV_EDGE)
        }
        p => match if face == Face::Tv { &state.tv_web_dir } else { &state.web_dir } {
            Some(_) if matches!(*req.method(), Method::GET | Method::HEAD) => {
                let query = req.uri().query().map(str::to_owned);
                crate::web::serve(state, p, query.as_deref(), req.headers(), face).await
            }
            _ => bare_json(StatusCode::NOT_FOUND, &error("not_found")),
        },
    }
}

/// Which half of den-edge a request's `Host` names. The web app's public name and the device API's
/// each serve only their own half, so neither public name answers the other's routes; route authorization protects
/// the operations on both. Any other name — the LAN address, the tailnet's — serves both, as it always has.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Face {
    Web,
    Api,
    Tv,
    Both,
    Invalid,
}

impl Face {
    fn of(state: &AppState, req: &Request) -> Face {
        let host = match request_host(req) {
            Ok(host) => host,
            Err(()) => return Face::Invalid,
        };
        let named = |names: &[String]| {
            host.as_ref()
                .is_some_and(|h| names.iter().any(|n| n.trim_end_matches('.').eq_ignore_ascii_case(h)))
        };
        if named(&state.tv_web_hosts) {
            Face::Tv
        } else if named(&state.web_hosts) {
            Face::Web
        } else if named(&state.api_hosts) {
            Face::Api
        } else {
            Face::Both
        }
    }

    /// `/health`, `/version`, `/routes` and `/config` answer on every name; the device routes and `/metrics`
    /// only where devices call; the web app's files only where browsers load it. The web app is a device too:
    /// the routes it calls on its own origin — pairing, the library log, sending to the TV — answer on its name
    /// as well. What only a TV does (unlinking) stays off it.
    ///
    /// That includes draining an inbox: a browser that hosts a pairing drains it to learn the joiner's name. Off
    /// this name every drain was a 404, so Settings › Connections never learned the name and retried each unnamed
    /// link eight times every thirty seconds for as long as it was open. The inbox key is the drain's only
    /// credential, the same on d-api, where the route is already public, so answering here opens nothing new.
    ///
    /// `/config` was a TV's alone until the web app needed the same public client configuration — the SIMKL
    /// client id it must have to offer a sign-in. It carries no secret and never has.
    fn serves(self, path: &str) -> bool {
        let device =
            ["/link", "/inbox", "/pair/", "/sync/", "/lib/", "/grant/"].iter().any(|p| path.starts_with(p))
                || path == "/metrics"
                || path == crate::device_log::PATH
                || crate::recovery::is_path(path)
                || crate::assistant::is_path(path)
                || crate::playback_receipts::is_path(path)
                || crate::play_result::is_path(path)
                || crate::controller::is_path(path);
        // Recovery codes are made and redeemed mostly in the web app (den-spec `wire/recovery-code.md`). The web app
        // also keeps a library's assistant drop-box key here and drains its requests while it is open.
        let web_app_calls = crate::assistant::is_path(path)
            || crate::playback_receipts::is_path(path)
            // "Play on TV" reads the TV's results, and an LG or Samsung TV posts its own.
            || crate::play_result::is_path(path)
            || path.starts_with("/pair/")
            || path.starts_with("/lib/")
            || path.starts_with("/grant/")
            || crate::recovery::is_path(path)
            || path == "/inbox/append"
            // "Play on TV" then asks whether the TV has taken it yet, to say so in its toast.
            || path == "/inbox/pending"
            || path == "/inbox/listening"
            || path == "/inbox/drain";
        // TMDB, the content warnings and the ratings through this origin answer on every name: a browser asks them
        // on the public one, and a TV on the LAN or the device API. They lend a key and read nothing of this box, so
        // neither half owns them.
        let tmdb = path.starts_with("/tmdb/")
            || path.starts_with("/warnings/")
            || path.starts_with("/ratings/")
            || path.starts_with("/metadata/")
            || path.starts_with("/skipdb/")
            // The player's startup-timing beacon, and its sibling reports (`diagnostics.rs`): wherever it plays
            // from (home, the tailnet, away), not just this half.
            || path == "/playback/startup"
            || path == "/playback/page-error"
            || path == "/diagnostics/failure"
            || path == "/playback/load"
            || path == "/performance/event"
            || path == "/playback/outcome"
            || path == "/playback/route"
            || path == "/playback/cast"
            // An assistant's server asks for tokens and calls `/mcp` on whichever public name it was given, and its
            // person approves in the web app: the connector answers on every name, its own gate being the token.
            || crate::oauth::is_path(path);
        match (self, path) {
            (Face::Invalid, _) => false,
            (Face::Web | Face::Tv, "/capabilities/profiles") => true,
            (_, "/capabilities/profiles") => false,
            (_, "/health" | "/version" | "/routes" | "/config") | (Face::Both | Face::Tv, _) => true,
            _ if tmdb => true,
            (Face::Api, _) => device,
            (Face::Web, _) if crate::controller::is_path(path) => false,
            (Face::Web, _) => !device || web_app_calls,
        }
    }
}

/// A normalized request host, shared by face selection and exact-host feature gates. A port and a DNS root dot
/// are authority syntax, not a different host; malformed or duplicate Host fields are refused.
fn request_host(req: &Request) -> Result<Option<String>, ()> {
    let mut fields = req.headers().get_all(header::HOST).iter();
    let first = fields.next();
    if fields.next().is_some() {
        return Err(());
    }
    let raw = match first {
        Some(h) => match h.to_str() {
            Ok(h) => Some(h),
            Err(_) => return Err(()),
        },
        None => req.uri().authority().map(|a| a.as_str()),
    };
    match raw {
        Some(raw) => match raw.parse::<axum::http::uri::Authority>() {
            Ok(a) if !raw.contains('@') && (a.port().is_none() || a.port_u16().is_some()) => {
                let name = a.host().trim_end_matches('.').to_ascii_lowercase();
                if name.is_empty() {
                    return Err(());
                }
                Ok(Some(name))
            }
            _ => Err(()),
        },
        None => Ok(None),
    }
}

fn profile_capability(state: &AppState, req: &Request, face: Face) -> Response {
    let host = matches!(face, Face::Web | Face::Tv).then(|| request_host(req).ok().flatten()).flatten();
    let allowed = |hosts: &[String]| {
        host.as_ref().is_some_and(|host| {
            hosts.iter().any(|allowed| allowed.trim_end_matches('.').eq_ignore_ascii_case(host))
        })
    };
    if allowed(&state.profiles_preview_hosts) {
        bare_json(StatusCode::OK, &json!({ "enabled": true, "preview": true }))
    } else if allowed(&state.profiles_hosts) {
        let mut resp = bare_json(StatusCode::OK, &json!({ "enabled": true }));
        // A browser with no TV may start its own household here only where a stranger's library is
        // visitor-tier. A header rather than a member: every deployed client reads the body's exact shape.
        if state.new_libraries == crate::library::NewLibraries::Visitors {
            resp.headers_mut().insert(BORN_HOUSEHOLDS_HEADER, HeaderValue::from_static("1"));
        }
        resp
    } else {
        bare_json(StatusCode::NOT_FOUND, &error("not_found"))
    }
}

/// On `/capabilities/profiles`: this host lets a browser with no TV start its own profile household.
const BORN_HOUSEHOLDS_HEADER: &str = "x-den-born-households";

/// reel's own route inside the relay mount.
///
/// Every relayed request used to log as `other`, which left a hero's ask indistinguishable from a
/// press's warm-up, and a master fetch from a segment — most of what there is to know when a trailer
/// is slow. The config segment is optional, so a verb is found by name rather than by position, and an
/// unknown `/m/<kind>` is still named rather than collapsed: a kind falling through to the JSON path
/// was the 0.133.0 bug, and a label that hides it would hide the next one too.
fn reel_route(rest: &str) -> &'static str {
    let mut rest = rest;
    loop {
        let (segment, tail) = rest.split_once('/').unwrap_or((rest, ""));
        let mut beyond = tail.split('/');
        let (next, then) = (beyond.next().unwrap_or(""), beyond.next().unwrap_or(""));
        match segment {
            "transport" if tail.is_empty() => return "/reel/transport",
            "activate" if tail.is_empty() => return "/reel/activate",
            "m" if next == "n" => return "/reel/m/n",
            "m" if next == "s" && then == "seg" => return "/reel/m/s/seg",
            "m" if next == "s" => return "/reel/m/s",
            "m" => return "/reel/m",
            "sources" => return "/reel/sources",
            "meta" => return "/reel/meta",
            "play" => return "/reel/play",
            "hls" if next == "seg" => return "/reel/hls/seg",
            "hls" => return "/reel/hls",
            "seg" => return "/reel/seg",
            "progressive" => return "/reel/progressive",
            "direct" => return "/reel/direct",
            "crop" => return "/reel/crop",
            _ => {}
        }
        if tail.is_empty() {
            return "/reel";
        }
        rest = tail;
    }
}

/// A configured or virtual combined-Den install's neutral playback operation. The operation labels contain no
/// opaque handles, so neither a scoped source/session id nor a config segment can become a metric label.
pub(crate) fn den_playback_route(path: &str) -> Option<&'static str> {
    let rest = path.strip_prefix("/den/")?;
    let (config, operation) = rest.split_once('/')?;
    if config.is_empty() || config.contains('/') {
        return None;
    }
    let segments: Vec<_> = operation.split('/').collect();
    match segments.as_slice() {
        ["playback", "capabilities"] => Some("/den/:config/playback/capabilities"),
        ["playback", "preparations"] => Some("/den/:config/playback/preparations"),
        ["playback", "preparations", handle, action]
            if !handle.is_empty() && matches!(*action, "retry" | "close") =>
        {
            Some("/den/:config/playback/preparations/:id/:action")
        }
        ["playback", "sessions"] => Some("/den/:config/playback/sessions"),
        ["playback", "sessions", handle, "tracks"] if !handle.is_empty() => {
            Some("/den/:config/playback/sessions/:id/tracks")
        }
        ["playback", "sessions", handle, action]
            if !handle.is_empty()
                && matches!(*action, "renew" | "replace" | "retry" | "heartbeat" | "close") =>
        {
            Some("/den/:config/playback/sessions/:id/:action")
        }
        _ => None,
    }
}

pub(crate) fn den_playback_path(path: &str) -> bool {
    den_playback_route(path).is_some()
}

/// A configured or virtual combined-Den install's provider-neutral read projection. Keep the operation set closed:
/// Edge promotes the authenticated profile context into Hearth's private overlay only for these routes.
pub(crate) fn den_read_route(path: &str) -> Option<&'static str> {
    let rest = path.strip_prefix("/den/")?;
    let (config, operation) = rest.split_once('/')?;
    if config.is_empty() || config.contains('/') {
        return None;
    }
    match operation {
        "read/addons" => Some("/den/:config/read/addons"),
        "read/catalog" => Some("/den/:config/read/catalog"),
        "read/metadata" => Some("/den/:config/read/metadata"),
        "read/sources" => Some("/den/:config/read/sources"),
        "read/subtitles" => Some("/den/:config/read/subtitles"),
        _ => None,
    }
}

/// A configured or virtual combined-Den install's addon activity consent and event routes (`activity-events-v1`).
/// Keep the operation set closed: Edge promotes the authenticated profile context into Hearth's private overlay
/// only for `/activity/settings` and `/activity/events`.
pub(crate) fn den_activity_route(path: &str) -> Option<&'static str> {
    let rest = path.strip_prefix("/den/")?;
    let (config, operation) = rest.split_once('/')?;
    if config.is_empty() || config.contains('/') {
        return None;
    }
    match operation {
        "activity/capabilities" => Some("/den/:config/activity/capabilities"),
        "activity/settings" => Some("/den/:config/activity/settings"),
        "activity/events" => Some("/den/:config/activity/events"),
        _ => None,
    }
}

/// A configured or virtual combined-Den install's durable Hearth jobs routes (`hearth-jobs-v1`).
/// Keep the route set closed so only declared read, target-resolve, and command routes are relayed.
pub(crate) fn den_jobs_route(path: &str) -> Option<&'static str> {
    let rest = path.strip_prefix("/den/")?;
    let (config, operation) = rest.split_once('/')?;
    if config.is_empty() || config.contains('/') {
        return None;
    }
    if operation == "jobs" {
        return Some("/den/:config/jobs");
    }
    let tail = operation.strip_prefix("jobs/")?;
    if tail == "targets/resolve" {
        return Some("/den/:config/jobs/targets/resolve");
    }
    let (collection, id) = tail.split_once('/')?;
    let valid_id = !id.is_empty()
        && id.len() <= 128
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
        && id != "."
        && id != "..";
    if !valid_id {
        return None;
    }
    match collection {
        "commands" => Some("/den/:config/jobs/commands/:id"),
        "requests" => Some("/den/:config/jobs/requests/:id"),
        "jobs" => Some("/den/:config/jobs/jobs/:id"),
        _ => None,
    }
}

/// A stable label per route, so a key in a path never becomes a metric label or a log field.
pub fn route_label(path: &str) -> &'static str {
    if let Some(rest) = path.strip_prefix("/reel/") {
        return reel_route(rest);
    }
    if let Some(playback) = den_playback_route(path) {
        return playback;
    }
    if let Some(read) = den_read_route(path) {
        return read;
    }
    if let Some(activity) = den_activity_route(path) {
        return activity;
    }
    if let Some(jobs) = den_jobs_route(path) {
        return jobs;
    }
    match path {
        "/health" => "/health",
        "/version" => "/version",
        "/config" => "/config",
        "/capabilities/profiles" => "/capabilities/profiles",
        "/routes" => "/routes",
        "/metrics" => "/metrics",
        "/link" => "/link",
        "/inbox/append" => "/inbox/append",
        "/inbox/pending" => "/inbox/pending",
        "/inbox/listening" => "/inbox/listening",
        "/inbox/drain" => "/inbox/drain",
        "/assistant/dropbox" => "/assistant/dropbox",
        "/assistant/append" => "/assistant/append",
        "/assistant/drain" => "/assistant/drain",
        "/assistant/ack" => "/assistant/ack",
        "/assistant/tv" => "/assistant/tv",
        "/playback/receipts/callback" => "/playback/receipts/callback",
        "/playback/receipts/drain" => "/playback/receipts/drain",
        "/playback/receipts/ack" => "/playback/receipts/ack",
        "/wake/controllers" => "/wake/controllers",
        p if p.starts_with("/wake/controllers/") => "/wake/controllers/:id",
        "/wake/poll" => "/wake/poll",
        "/wake/targets" => "/wake/targets",
        "/play/result" => "/play/result",
        // The address in the path never becomes a label.
        p if p.starts_with("/play/result/") => "/play/result/:address",
        p if p.starts_with("/assistant/request/") => "/assistant/request",
        // A grant id never becomes a label: every projection call counts as one route.
        p if p == "/assistant/projection" || p.starts_with("/assistant/projection/") => {
            "/assistant/projection"
        }
        "/pair/new" => "/pair/new",
        "/pair/open" => "/pair/open",
        p if p.starts_with("/pair/") && p.matches('/').count() == 3 => "/pair/:sid/:slot",
        p if p.starts_with("/pair/") => "/pair/:sid",
        p if p.starts_with("/sync/") => "/sync/:id",
        "/grant/redeem" => "/grant/redeem",
        "/grant/addons" => "/grant/addons",
        "/grant/usage" => "/grant/usage",
        "/grant/library" => "/grant/library",
        "/grant/device-ticket" => "/grant/device-ticket",
        "/grant/device" => "/grant/device",
        "/grant/den-configure" => "/grant/den-configure",
        "/grant/den-install" => "/grant/den-install",
        p if p.starts_with("/grant/") && p.matches('/').count() == 2 => "/grant/:gid",
        // Before the `/lib/:id/…` labels below: `/lib/<id>/grants/<gid>` has four slashes and would read as "other".
        p if crate::grants::is_host_path(p) && p.matches('/').count() == 3 => "/lib/:id/grants",
        p if crate::grants::is_host_path(p) && p.matches('/').count() == 4 => "/lib/:id/grants/:gid",
        p if crate::grants::is_host_path(p) => "/lib/:id/grants/:gid/code",
        p if p.starts_with("/lib/") && p.ends_with("/batch") => "/lib/:id/batch",
        p if p.starts_with("/lib/") && p.ends_with("/changes") => "/lib/:id/changes",
        p if p.starts_with("/lib/") && p.ends_with("/exclusive-operation") => "/lib/:id/exclusive-operation",
        p if p.starts_with("/lib/") && p.ends_with("/exclusive-operation/source") => {
            "/lib/:id/exclusive-operation/source"
        }
        p if p.starts_with("/lib/") && p.contains("/exclusive-operation/") && p.ends_with("/successor") => {
            "/lib/:id/exclusive-operation/:attempt/successor"
        }
        p if p.starts_with("/lib/") && p.contains("/exclusive-operation/") => {
            "/lib/:id/exclusive-operation/:attempt"
        }
        p if p.starts_with("/lib/") && p.ends_with("/rows") && p.contains("/rewrite/") => {
            "/lib/:id/rewrite/:rid/rows"
        }
        p if p.starts_with("/lib/") && p.ends_with("/commit") && p.contains("/rewrite/") => {
            "/lib/:id/rewrite/:rid/commit"
        }
        p if p.starts_with("/lib/") && p.ends_with("/rewrite") => "/lib/:id/rewrite",
        p if p.starts_with("/lib/") && p.contains("/rewrite/") => "/lib/:id/rewrite/:rid",
        p if p.starts_with("/lib/") && p.matches('/').count() == 2 => "/lib/:id",
        "/recovery" => "/recovery",
        "/recovery/open" => "/recovery/open",
        "/recovery/timing" => "/recovery/timing",
        "/tmdb/warm" => "/tmdb/warm",
        p if p.starts_with("/tmdb/") => "/tmdb",
        p if p.starts_with("/warnings/") => "/warnings",
        "/metadata/title" => "/metadata/title",
        "/metadata/title/query" => "/metadata/title/query",
        p if p.starts_with("/ratings/") => "/ratings",
        p if p.starts_with("/skipdb/") => "/skipdb",
        "/playback/startup" => "/playback/startup",
        "/playback/page-error" => "/playback/page-error",
        "/diagnostics/failure" => "/diagnostics/failure",
        "/playback/load" => "/playback/load",
        "/performance/event" => "/performance/event",
        "/device-log" => "/device-log",
        "/playback/outcome" => "/playback/outcome",
        "/playback/route" => "/playback/route",
        "/playback/cast" => "/playback/cast",
        // One label each: what happens inside them is their own repo's log to keep.
        p if p.starts_with("/scout/") => "/scout",
        p if p.starts_with("/atlas/") => "/atlas",
        p if p.starts_with("/subtitles/") => "/subtitles",
        p if crate::cast::is_stage_path(p) => "/den/:config/cast-subtitle",
        p if p == "/den" || p.starts_with("/den/") => "/den",
        p if p.starts_with("/remux/") => "/remux",
        "/mcp" => "/mcp",
        "/oauth/authorize" => "/oauth/authorize",
        "/oauth/register" => "/oauth/register",
        "/oauth/token" => "/oauth/token",
        "/oauth/revoke" => "/oauth/revoke",
        "/oauth/connections" => "/oauth/connections",
        p if p.starts_with("/oauth/connections/") => "/oauth/connections/:sid",
        p if p.starts_with("/oauth/request/") => "/oauth/request",
        p if p.starts_with("/.well-known/oauth-") => "/.well-known/oauth",
        _ => "other",
    }
}

fn allowed_methods(route: &str) -> Option<&'static [Method]> {
    const GET: &[Method] = &[Method::GET];
    const GET_PUT: &[Method] = &[Method::GET, Method::PUT];
    const POST: &[Method] = &[Method::POST];
    const PUT: &[Method] = &[Method::PUT];
    const DELETE: &[Method] = &[Method::DELETE];
    const GET_POST: &[Method] = &[Method::GET, Method::POST];
    const PUT_DELETE: &[Method] = &[Method::PUT, Method::DELETE];
    const GET_POST_DELETE: &[Method] = &[Method::GET, Method::POST, Method::DELETE];
    match route {
        "/recovery" => Some(GET_POST_DELETE),
        "/recovery/open" | "/recovery/timing" => Some(POST),
        // A drain is one queue by its header (GET) or several by their keys in the body (POST).
        "/lib/:id/grants" | "/inbox/drain" => Some(GET_POST),
        "/lib/:id/exclusive-operation/:attempt" => Some(&[Method::GET, Method::DELETE]),
        "/lib/:id/grants/:gid" => Some(PUT_DELETE),
        "/lib/:id/grants/:gid/code" => Some(POST),
        "/grant/redeem"
        | "/reel/transport"
        | "/reel/activate"
        | "/grant/usage"
        | "/grant/library"
        | "/grant/device-ticket"
        | "/grant/device"
        | "/grant/den-configure" => Some(POST),
        "/grant/den-install" => Some(PUT_DELETE),
        "/grant/addons" => Some(GET),
        "/health"
        | "/version"
        | "/config"
        | "/capabilities/profiles"
        | "/metrics"
        | "/lib/:id/exclusive-operation/source"
        | "/lib/:id/changes"
        | "/tmdb" => Some(GET),
        "/pair/:sid/:slot" | "/assistant/dropbox" => Some(GET_PUT),
        "/assistant/append"
        | "/assistant/drain"
        | "/assistant/ack"
        | "/playback/receipts/callback"
        | "/playback/receipts/drain"
        | "/playback/receipts/ack"
        | "/wake/controllers"
        | "/wake/poll" => Some(POST),
        "/wake/targets" | "/play/result/:address" => Some(GET),
        "/play/result" => Some(POST),
        "/wake/controllers/:id" => Some(DELETE),
        "/assistant/projection" => Some(&[Method::GET, Method::PUT, Method::DELETE]),
        "/assistant/tv" | "/assistant/request" => Some(GET),
        "/inbox/append"
        | "/inbox/pending"
        | "/inbox/listening"
        | "/lib/:id/batch"
        | "/lib/:id/rewrite"
        | "/lib/:id/rewrite/:rid/rows"
        | "/lib/:id/rewrite/:rid/commit"
        | "/lib/:id/exclusive-operation"
        | "/lib/:id/exclusive-operation/:attempt/successor"
        | "/pair/new"
        | "/pair/open" => Some(POST),
        "/metadata/title/query"
        | "/tmdb/warm"
        | "/playback/startup"
        | "/playback/page-error"
        | "/diagnostics/failure"
        | "/playback/load"
        | "/performance/event"
        | "/playback/outcome"
        | "/playback/route"
        | "/playback/cast"
        | "/device-log" => Some(POST),
        "/den/:config/playback/capabilities" => Some(GET),
        "/den/:config/playback/preparations"
        | "/den/:config/playback/preparations/:id/:action"
        | "/den/:config/playback/sessions"
        | "/den/:config/playback/sessions/:id/:action" => Some(POST),
        "/den/:config/playback/sessions/:id/tracks" => Some(PUT),
        "/den/:config/cast-subtitle" => Some(POST),
        "/metadata/title" => Some(PUT),
        "/link" | "/pair/:sid" | "/lib/:id" | "/lib/:id/rewrite/:rid" | "/sync/:id" | "/grant/:gid" => {
            Some(DELETE)
        }
        _ => None,
    }
}

fn body_cap(route: &str) -> usize {
    match route {
        "/lib/:id/batch" | "/lib/:id/rewrite/:rid/rows" => crate::library::BATCH_MAX_BODY_BYTES,
        // The relay holds each atlas path to its own cap (`relay::is_recommend`); this only refuses what no atlas
        // path takes.
        "/atlas" => crate::relay::RECOMMEND_BODY_BYTES,
        // A dozen durations and a few short labels: a few hundred bytes, generously.
        "/reel/transport" | "/reel/activate" => crate::relay::REEL_TRANSPORT_BYTES,
        "/playback/startup"
        | "/playback/page-error"
        | "/diagnostics/failure"
        | "/playback/load"
        | "/performance/event"
        | "/playback/outcome"
        | "/playback/route"
        | "/playback/cast" => 2048,
        route if route.starts_with("/den/:config/playback/") => 16 * 1024,
        "/den/:config/cast-subtitle" => crate::cast::MAX_SUBTITLE_BYTES,
        "/assistant/dropbox" | "/assistant/drain" | "/assistant/ack" => crate::assistant::DROPBOX_BODY_BYTES,
        "/assistant/append" => crate::assistant::APPEND_BODY_BYTES,
        "/assistant/projection" => crate::assistant::PROJECTION_BODY_BYTES,
        "/playback/receipts/callback" | "/playback/receipts/drain" | "/playback/receipts/ack" => {
            crate::playback_receipts::BODY_BYTES
        }
        "/wake/controllers" | "/wake/poll" => crate::controller::BODY_BYTES,
        "/device-log" => crate::device_log::MAX_BODY_BYTES,
        _ => MAX_BODY_BYTES,
    }
}

fn declared_length(req: &Request) -> Option<u64> {
    req.headers().get(header::CONTENT_LENGTH)?.to_str().ok()?.trim().parse().ok()
}

fn metrics_authorized(state: &AppState, req: &Request) -> bool {
    let (Some(want), Some(given)) = (
        state.metrics_token.as_deref(),
        req.headers().get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()),
    ) else {
        return false;
    };
    let Some(given) = given.strip_prefix("Bearer ") else { return false };
    constant_time_eq(given.trim().as_bytes(), want.as_bytes())
}

fn metrics_response(state: &AppState, req: &Request) -> Response {
    if !metrics_authorized(state, req) {
        return bare_json(StatusCode::NOT_FOUND, &error("not_found"));
    }
    let mut response = match *req.method() {
        Method::GET => {
            Response::new(Body::from(state.metrics.render() + &crate::library::visitor_metrics(state)))
        }
        Method::HEAD => Response::new(Body::empty()),
        _ => {
            let mut response = bare_json(StatusCode::METHOD_NOT_ALLOWED, &error("method_not_allowed"));
            response.headers_mut().insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
            return response;
        }
    };
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; version=0.0.4; charset=utf-8"));
    response
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub fn error(msg: &str) -> Value {
    json!({ "error": msg })
}

/// A route handler's answer: JSON, never cached — pairing slots, drains and backups are real-time, and a
/// cached one replays stale state.
pub fn json_reply(status: StatusCode, body: &Value) -> Response {
    with_error_code(raw_json(status, Body::from(body.to_string()), true), body)
}

/// How long Cloudflare keeps `/config` and `/routes`, and hands out its copy past that. They are built partly from
/// this process's environment (`ROUTES`, `SIMKL_CLIENT_ID`, the cast and MCP origins), which a restart changes with
/// no image deployed and so with no purge. A copy kept until a purge someone forgot would strand a TV away from home
/// on a moved address; a minute keeps it prompt with no purge at all. The copy Cloudflare hands out while this origin
/// is down (`STALE_IF_ERROR`) is the last kill-switch and table it gave: nothing newer exists until it answers again.
const ENV_EDGE: (u64, u64) = (60, 600);

/// `/config`, `/routes` and `/version`: asked again every time, and a 304 while unchanged. A client reads them on
/// every start, and a kill-switch or a moved address must reach it soon after the change that makes it — at
/// Cloudflare, by `edge` or by a deploy's purge — but the answer is the same bytes nearly always, and a TV away from
/// home is fetching them over the device API.
fn revalidated(body: String, request: &HeaderMap, edge: (u64, u64)) -> Response {
    let mut resp = raw_json(StatusCode::OK, Body::from(body.clone()), false);
    crate::cache::release_bound(resp.headers_mut(), edge);
    crate::cache::validated(resp, body.as_bytes(), None, request)
}

/// `/config` and `/routes`, prepared once at startup.
fn revalidated_prepared(prepared: &PreparedJson, request: &HeaderMap) -> Response {
    // Validate an empty response first. A matching request never even clones the body Bytes into a Hyper body.
    let mut resp = raw_json(StatusCode::OK, Body::empty(), false);
    crate::cache::release_bound(resp.headers_mut(), ENV_EDGE);
    resp.headers_mut().insert(header::ETAG, prepared.etag.clone());
    let mut resp = crate::cache::revalidate(resp, request);
    if resp.status() == StatusCode::OK {
        *resp.body_mut() = Body::from(prepared.body.clone());
    }
    resp
}

/// Always 200 while this process answers. Degraded, with the reason in the body and in `X-Den-Degraded`, while the
/// public media listener's helper is configured and its last request went unanswered. Read from state the relay
/// already keeps, so a poll costs nothing and never wakes the helper.
fn health(state: &AppState) -> Response {
    let unanswered = state.public_media_socket.is_some()
        && state.public_listener_unanswered.load(std::sync::atomic::Ordering::Relaxed);
    if !unanswered {
        return bare_json(StatusCode::OK, &json!({ "status": "ok" }));
    }
    let reason = "public_listener_unavailable";
    let mut resp = bare_json(StatusCode::OK, &json!({ "status": "degraded", "reason": reason }));
    resp.headers_mut().insert("x-den-degraded", HeaderValue::from_static(reason));
    resp
}

/// Router answers must not pin health, a credential refusal, or an error in an intermediary cache.
fn bare_json(status: StatusCode, body: &Value) -> Response {
    with_error_code(raw_json(status, Body::from(body.to_string()), true), body)
}

/// A refusal that says when to come back: the same JSON, plus `Retry-After` in seconds.
///
/// Rounded UP and never below one, because `Retry-After: 0` invites an immediate retry — which is the very
/// thing being refused — and a sub-second wait rounded down to zero says exactly that.
pub fn retry_after(status: StatusCode, body: &Value, after_ms: u64) -> Response {
    let mut resp = json_reply(status, body);
    let secs = after_ms.div_ceil(1000).max(1);
    if let Ok(value) = HeaderValue::from_str(&secs.to_string()) {
        resp.headers_mut().insert(header::RETRY_AFTER, value);
    }
    resp
}

pub fn raw_json(status: StatusCode, body: Body, no_store: bool) -> Response {
    let mut resp = Response::new(body);
    *resp.status_mut() = status;
    resp.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if no_store {
        resp.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    resp
}

pub fn method_not_allowed() -> Response {
    json_reply(StatusCode::METHOD_NOT_ALLOWED, &error("method_not_allowed"))
}

/// A storage failure: logged with what failed, answered as a plain 500 — or a 507 when the store is at its cap.
pub fn internal(what: &str, e: std::io::Error) -> Response {
    eprintln!("{what}: {e}");
    if e.kind() == std::io::ErrorKind::StorageFull {
        return bare_json(StatusCode::INSUFFICIENT_STORAGE, &error("storage_full"));
    }
    bare_json(StatusCode::INTERNAL_SERVER_ERROR, &error("internal_error"))
}

/// The request body, within `cap` bytes. A body over the cap is a 413.
pub async fn read_body(req: Request, cap: usize) -> Result<Bytes, Box<Response>> {
    axum::body::to_bytes(req.into_body(), cap)
        .await
        .map_err(|_| Box::new(bare_json(StatusCode::PAYLOAD_TOO_LARGE, &error("payload_too_large"))))
}

/// The request body as JSON, within `cap` bytes. A body over the cap is a 413; one that isn't JSON a 400.
pub async fn read_json(req: Request, cap: usize) -> Result<Value, Box<Response>> {
    let bytes = read_body(req, cap).await?;
    serde_json::from_slice(&bytes)
        .map_err(|_| Box::new(json_reply(StatusCode::BAD_REQUEST, &error("bad_request"))))
}

/// A query parameter's first value, percent-decoded — what `URLSearchParams.get` answers.
pub fn query_param(req: &Request, name: &str) -> Option<String> {
    url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes())
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.into_owned())
}

/// The link's inbox key from the `x-den-link` header. A header keeps the key out of URLs, which end up in
/// logs, proxies and history — a CDN's included — so the `?inboxKey=` form older clients sent is no longer
/// read. A body's `inboxKey` still is: bodies aren't logged.
pub fn header_key(req: &Request) -> Option<String> {
    req.headers().get("x-den-link").and_then(|v| v.to_str().ok()).map(str::to_owned)
}

/// The link's inbox key on a request without a body: the header, or nothing.
pub fn link_key(req: &Request) -> String {
    header_key(req).unwrap_or_default()
}

/// The visitor's address, for the per-address limits. den-edge is reached directly on the LAN, or through
/// `tailscale serve` and `cloudflared`, which connect from their own address — so behind a proxy listed in
/// `TRUSTED_PROXIES` the address is the one that proxy reports: `CF-Connecting-IP` from one listed as `cf:`
/// (Cloudflare sets it), else the last `X-Forwarded-For` entry, the one the proxy added. From anyone else those
/// headers are ignored: they could say anything. `tailscale serve` is one of those for `CF-Connecting-IP`: it is
/// assumed to pass on whatever a tailnet peer wrote there (inferred, not measured). Proxies are told apart only by
/// the address they connect from, so this holds only while `cloudflared` and `tailscale serve` reach den-edge from
/// different addresses.
pub fn client_ip(state: &AppState, req: &Request) -> String {
    client_addr(state, req).map_or_else(|| "unknown".to_owned(), rate_limit_key)
}

/// The actual visitor address reported by a trusted proxy. Unlike `client_ip`, IPv6 is not collapsed to a
/// rate-limit /64: this value is forwarded to den-remux and to the public-listener helper as an address.
pub fn client_addr(state: &AppState, req: &Request) -> Option<std::net::IpAddr> {
    let peer = req.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip())?;
    if state.trusted_proxies.contains(&peer) {
        let reported = state
            .cloudflare_proxies
            .contains(&peer)
            .then(|| header_value(req, "cf-connecting-ip"))
            .flatten()
            .or_else(|| header_value(req, "x-forwarded-for").and_then(|v| v.rsplit(',').next()))
            .and_then(|v| v.trim().parse::<std::net::IpAddr>().ok());
        if reported.is_some() {
            return reported;
        }
    }
    Some(peer)
}

/// The address as a RATE-LIMIT bucket: an IPv4 host, or an IPv6 /64.
///
/// Every per-IP limit in this service — pair minting, pair opening, the inbox, the relay, the TMDB proxy —
/// is only as good as what it counts. A residential IPv6 customer is handed a /64 as a matter of course,
/// which is 18 quintillion addresses: one visitor can spend a fresh source address on every request and
/// never meet a limit keyed on the full address. Anything narrower than /64 is not a person, and anything
/// wider would put unrelated households in one bucket.
///
/// IPv4 is left whole: a /24 there is a genuinely different set of people.
pub fn rate_limit_key(ip: std::net::IpAddr) -> String {
    match ip {
        std::net::IpAddr::V4(v4) => v4.to_string(),
        std::net::IpAddr::V6(v6) => {
            let o = v6.octets();
            // The routing prefix, zeroed below /64, written back as an address so the key stays readable
            // in a log: 2001:db8:1:2::/64.
            let prefix = std::net::Ipv6Addr::from([
                o[0], o[1], o[2], o[3], o[4], o[5], o[6], o[7], 0, 0, 0, 0, 0, 0, 0, 0,
            ]);
            format!("{prefix}/64")
        }
    }
}

fn header_value<'a>(req: &'a Request, name: &str) -> Option<&'a str> {
    req.headers().get(name)?.to_str().ok()
}

/// A link credential: hex, at least 16 characters (a paired link's is 48).
pub fn valid_inbox_key(key: &str) -> bool {
    key.len() >= 16 && key.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

    /// `GET other` for every relayed request is what made a slow trailer unreadable in the log: a hero's
    /// ask, a press's warm-up, a master and a segment all arrived under the same name. The config
    /// segment is optional, so the ones that carry it are spelled both ways here.
    #[test]
    fn a_relayed_reel_request_names_the_route_it_asked_for() {
        assert_eq!(route_label("/reel/transport"), "/reel/transport");
        assert_eq!(route_label("/reel/activate"), "/reel/activate");
        assert_eq!(route_label("/reel/sources/dQw4w9WgXcQ.json"), "/reel/sources");
        assert_eq!(route_label("/reel/cfg/sources/dQw4w9WgXcQ.json"), "/reel/sources");
        assert_eq!(route_label("/reel/m/n/AbC123"), "/reel/m/n");
        assert_eq!(route_label("/reel/cfg/m/n/AbC123"), "/reel/m/n");
        assert_eq!(route_label("/reel/m/s/AbC123"), "/reel/m/s");
        // The carried segments arrive in bulk where a native master's never touch this box at all, so
        // telling the two apart is most of what the log is for.
        assert_eq!(route_label("/reel/m/s/seg"), "/reel/m/s/seg");
        assert_eq!(route_label("/reel/cfg/meta/movie/tmdb:550.json"), "/reel/meta");
        assert_eq!(route_label("/reel/hls/abc.m3u8"), "/reel/hls");
        assert_eq!(route_label("/reel/hls/seg"), "/reel/hls/seg");
        assert_eq!(route_label("/reel/play/abc.mp4"), "/reel/play");
        assert_eq!(route_label("/reel/progressive/abc.mp4"), "/reel/progressive");

        // A kind this build has never heard of is still reel's, and still named. One falling through to
        // the JSON path was the 0.133.0 bug; a label reading `other` would have hidden the next one too.
        assert_eq!(route_label("/reel/m/x/AbC123"), "/reel/m");
        assert_eq!(route_label("/reel/whatever"), "/reel");

        // The set stays closed: a video id, a config or a ticket must never become a metric label.
        assert_eq!(route_label("/scout/cfg/manifest.json"), "/scout");
        assert_eq!(route_label("/atlas/recommend"), "/atlas");
        assert_eq!(route_label("/den/sealed/read/catalog"), "/den/:config/read/catalog");
        assert_eq!(route_label("/den/sealed/read/metadata/opaque"), "/den");
        assert_eq!(route_label("/nope"), "other");
    }

    #[test]
    fn reel_transport_is_a_bounded_post_control_route() {
        assert_eq!(route_label("/reel/transport"), "/reel/transport");
        assert_eq!(allowed_methods("/reel/transport"), Some(&[Method::POST][..]));
        assert_eq!(body_cap("/reel/transport"), crate::relay::REEL_TRANSPORT_BYTES);
        assert!(is_control("/reel/transport", &Method::POST));
    }

    #[test]
    fn profiles_capability_is_a_get_only_control_route() {
        assert_eq!(route_label("/capabilities/profiles"), "/capabilities/profiles");
        assert_eq!(allowed_methods("/capabilities/profiles"), Some(&[Method::GET][..]));
        assert!(is_control("/capabilities/profiles", &Method::GET));
        assert!(Face::Web.serves("/capabilities/profiles"));
        for face in [Face::Api, Face::Both, Face::Invalid] {
            assert!(!face.serves("/capabilities/profiles"), "{face:?}");
        }
    }

    #[test]
    fn library_rewrite_routes_have_stable_labels_and_the_large_body_cap() {
        let root = "/lib/0123456789abcdef/rewrite";
        let action = format!("{root}/abcdef0123456789");
        assert_eq!(route_label(root), "/lib/:id/rewrite");
        assert_eq!(route_label(&format!("{action}/rows")), "/lib/:id/rewrite/:rid/rows");
        assert_eq!(route_label(&format!("{action}/commit")), "/lib/:id/rewrite/:rid/commit");
        assert_eq!(route_label(&action), "/lib/:id/rewrite/:rid");
        assert_eq!(body_cap("/lib/:id/rewrite/:rid/rows"), crate::library::BATCH_MAX_BODY_BYTES);
    }

    #[test]
    fn playback_startup_is_a_small_post_only_route_on_every_face() {
        assert_eq!(route_label("/playback/startup"), "/playback/startup");
        assert_eq!(allowed_methods("/playback/startup"), Some(&[Method::POST][..]));
        assert_eq!(body_cap("/playback/startup"), 2048);
        for face in [Face::Web, Face::Api, Face::Both] {
            assert!(face.serves("/playback/startup"), "{face:?} must answer the startup beacon");
        }
        assert!(!Face::Invalid.serves("/playback/startup"));
    }

    #[test]
    fn play_result_has_stable_labels_and_methods() {
        assert_eq!(route_label("/play/result"), "/play/result");
        assert_eq!(allowed_methods("/play/result"), Some(&[Method::POST][..]));
        // An address never becomes a label.
        let address = "0123456789abcdef0123456789abcdef";
        assert_eq!(route_label(&format!("/play/result/{address}")), "/play/result/:address");
        assert_eq!(allowed_methods("/play/result/:address"), Some(&[Method::GET][..]));
    }

    #[tokio::test]
    async fn play_result_refuses_the_wrong_method_before_its_handler() {
        let h = Harness::new();
        assert_eq!(h.send("GET", "/play/result", None, &[]).await.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(
            h.send("POST", "/play/result/0123456789abcdef0123456789abcdef", None, &[]).await.status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
    }

    #[test]
    fn den_playback_and_guest_install_have_fixed_bounded_routes() {
        for (suffix, label, method) in [
            ("capabilities", "/den/:config/playback/capabilities", Method::GET),
            ("preparations", "/den/:config/playback/preparations", Method::POST),
            (
                "preparations/prep_opaque/retry",
                "/den/:config/playback/preparations/:id/:action",
                Method::POST,
            ),
            ("sessions", "/den/:config/playback/sessions", Method::POST),
            ("sessions/session_opaque/renew", "/den/:config/playback/sessions/:id/:action", Method::POST),
            ("sessions/session_opaque/heartbeat", "/den/:config/playback/sessions/:id/:action", Method::POST),
            ("sessions/session_opaque/tracks", "/den/:config/playback/sessions/:id/tracks", Method::PUT),
        ] {
            let path = format!("/den/sealed-config/playback/{suffix}");
            assert!(den_playback_path(&path));
            assert_eq!(route_label(&path), label);
            assert!(allowed_methods(label).is_some_and(|methods| methods.contains(&method)));
            assert_eq!(body_cap(label), 16 * 1024);
        }
        for path in ["/den/sealed-config/cast-subtitle", "/den/~deadbeef/cast-subtitle"] {
            assert_eq!(route_label(path), "/den/:config/cast-subtitle");
        }
        assert!(!den_playback_path("/den/sealed-config/playback"));
        assert!(!den_playback_path("/den/sealed-config/playback/sessions/id/delete"));
        assert_eq!(allowed_methods("/den/:config/cast-subtitle"), Some(&[Method::POST][..]));
        assert_eq!(body_cap("/den/:config/cast-subtitle"), crate::cast::MAX_SUBTITLE_BYTES);
        assert!(!is_control("/den/:config/playback/sessions", &Method::POST));
        for (path, at) in [
            ("/den/configure", "configure"),
            ("/den/validate", "validate"),
            ("/den/~deadbeef/configure", "install/configure"),
            ("/den/~deadbeef/validate", "install/validate"),
            ("/den/sealed-config/availability", "install/availability"),
            ("/den/~deadbeef/stream/movie/tt1.json", "install/stream"),
            ("/den/~deadbeef/whatever", "other"),
        ] {
            assert_eq!(route_label(path), "/den", "{path}");
            assert_eq!(den_route(path), at, "{path}");
        }
        assert_eq!(route_label("/grant/den-install"), "/grant/den-install");
        assert_eq!(allowed_methods("/grant/den-install"), Some(&[Method::PUT, Method::DELETE][..]));
    }

    #[tokio::test]
    async fn den_playback_capability_probe_is_default_off() {
        let h = Harness::new();
        assert_eq!(
            h.send("GET", "/den/sealed/playback/capabilities", None, &[]).await.status(),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn a_startup_tag_goes_on_its_log_line_and_nowhere_else() {
        assert_eq!(
            log_line(&Method::POST, "/playback/startup", 204, 3, "ab12", &[("startup", "session:1234")]),
            "POST /playback/startup 204 3ms rid=ab12 startup=session:1234"
        );
    }

    #[test]
    fn the_diagnostics_reports_are_small_post_only_routes_on_every_face() {
        for route in [
            "/playback/page-error",
            "/playback/load",
            "/performance/event",
            "/playback/outcome",
            "/playback/route",
            "/playback/cast",
        ] {
            assert_eq!(route_label(route), route);
            assert_eq!(allowed_methods(route), Some(&[Method::POST][..]));
            assert_eq!(body_cap(route), 2048);
            for face in [Face::Web, Face::Api, Face::Both] {
                assert!(face.serves(route), "{face:?} must answer {route}");
            }
            assert!(!Face::Invalid.serves(route));
        }
    }

    #[test]
    fn a_diagnostics_tag_goes_on_its_own_named_log_field() {
        assert_eq!(
            log_line(&Method::POST, "/playback/page-error", 204, 1, "ab12", &[("pageErr", "kind:uncaught")]),
            "POST /playback/page-error 204 1ms rid=ab12 pageErr=kind:uncaught"
        );
        assert_eq!(
            log_line(&Method::POST, "/playback/outcome", 204, 1, "ab12", &[("playback", "engine:native")]),
            "POST /playback/outcome 204 1ms rid=ab12 playback=engine:native"
        );
        assert_eq!(
            log_line(
                &Method::POST,
                "/playback/route",
                204,
                1,
                "ab12",
                &[("playbackRoute", "event:failed,requested:managed")],
            ),
            "POST /playback/route 204 1ms rid=ab12 playbackRoute=event:failed,requested:managed"
        );
        assert_eq!(
            log_line(&Method::POST, "/playback/cast", 204, 1, "ab12", &[("cast", "kind:airplay")]),
            "POST /playback/cast 204 1ms rid=ab12 cast=kind:airplay"
        );
    }

    #[test]
    fn a_client_failure_correlation_is_a_dedicated_request_log_field() {
        assert_eq!(
            log_line(
                &Method::POST,
                "/diagnostics/failure",
                204,
                1,
                "ab12",
                &[("failure", "operation:session,correlation:0123456789abcdef")],
            ),
            "POST /diagnostics/failure 204 1ms rid=ab12 failure=operation:session,correlation:0123456789abcdef"
        );
    }

    /// A 503 is refused for several reasons, and the request log is where the box's operator has to tell them
    /// apart: the code goes on the line, and stays off the wire.
    #[test]
    fn an_error_answers_code_goes_on_its_log_line_and_nowhere_else() {
        let code = |resp: &Response| resp.extensions().get::<ErrorCode>().map(|c| c.0.clone());
        let refused = json_reply(StatusCode::SERVICE_UNAVAILABLE, &error("public_media_ipv6"));
        assert_eq!(code(&refused).as_deref(), Some("public_media_ipv6"));
        assert!(
            refused.headers().values().all(|v| !v.as_bytes().ends_with(b"public_media_ipv6")),
            "the code is not a header"
        );
        let busy = retry_after(StatusCode::SERVICE_UNAVAILABLE, &error("relay_busy"), 1);
        assert_eq!(code(&busy).as_deref(), Some("relay_busy"));
        assert_eq!(code(&internal("test", std::io::Error::other("x"))).as_deref(), Some("internal_error"));
        assert_eq!(code(&json_reply(StatusCode::OK, &json!({ "ok": true }))), None);

        assert_eq!(
            log_line(&Method::POST, "/remux", 503, 0, "ab12", &[("err", "public_media_ipv6")]),
            "POST /remux 503 0ms rid=ab12 err=public_media_ipv6"
        );
        assert_eq!(log_line(&Method::GET, "/health", 200, 3, "ab12", &[]), "GET /health 200 3ms rid=ab12");
        assert_eq!(
            log_line(&Method::POST, "/remux", 201, 40, "ab12", &[("scope", "wide:ipv6")]),
            "POST /remux 201 40ms rid=ab12 scope=wide:ipv6"
        );
        assert_eq!(
            log_line(
                &Method::POST,
                "/remux",
                503,
                9,
                "ab12",
                &[("err", "public_listener_unavailable"), ("scope", "wide:cast")]
            ),
            "POST /remux 503 9ms rid=ab12 err=public_listener_unavailable scope=wide:cast"
        );
    }

    /// The TMDB cache's verdict and the kind of web-app file served are what tell a slow page's cost apart on
    /// the box: a cold TMDB miss, or a shell rewritten for a link preview.
    #[tokio::test]
    async fn a_tmdb_answer_and_a_web_file_say_what_they_were() {
        let dir = temp_dir();
        let cache = dir.join("tmdb");
        let web = dir.join("web");
        std::fs::create_dir_all(web.join("assets")).unwrap();
        std::fs::write(
            web.join("index.html"),
            "<head><!--den:meta--><title>Den</title><!--/den:meta--></head>",
        )
        .unwrap();
        std::fs::write(web.join("assets/app-abc.js"), "1").unwrap();
        let h = Harness::in_dir_with(dir, |state| {
            state.tmdb_key = Some("household".into());
            state.tmdb_cache_dir = Some(cache.clone());
            state.web_dir = Some(web.clone());
        });
        let kept = cache.join(format!(
            "{}.json",
            crate::hex(&<sha2::Sha256 as sha2::Digest>::digest(b"/3/genre/movie/list?"))
        ));
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(kept, "{\"genres\":[]}").unwrap();
        let hit = h.send("GET", "/tmdb/3/genre/movie/list", None, &[]).await;
        assert_eq!(hit.headers()["x-den-tmdb"], "hit");

        let served = |resp: &Response| resp.extensions().get::<crate::web::Served>().map(|s| s.0);
        assert_eq!(served(&h.send("GET", "/", None, &[]).await), Some("shell"));
        assert_eq!(served(&h.send("GET", "/movies/603", None, &[]).await), Some("shell"));
        let tab = h.send("GET", "/watchlist", None, &[("host", "den.example")]).await;
        assert_eq!(served(&tab), Some("preview"));
        assert_eq!(served(&h.send("GET", "/assets/app-abc.js", None, &[]).await), Some("asset"));
        assert_eq!(served(&h.send("GET", "/assets/gone.js", None, &[]).await), Some("404"));
        assert_eq!(
            log_line(&Method::GET, "/tmdb", 200, 1, "ab12", &[("tmdb", "hit")]),
            "GET /tmdb 200 1ms rid=ab12 tmdb=hit"
        );
    }

    /// A residential IPv6 customer gets a /64 — 18 quintillion addresses — so a limit keyed on the full
    /// address counts nothing at all: one visitor spends a fresh source address per request and never meets
    /// it. Every per-IP limit here (pair mint, pair open, inbox, relay, TMDB) depends on this bucketing.
    #[test]
    fn an_ipv6_visitor_cannot_walk_out_of_its_own_rate_limit() {
        let key = |s: &str| rate_limit_key(s.parse().unwrap());
        let first = key("2001:db8:1:2:3:4:5:6");
        assert_eq!(first, key("2001:db8:1:2:ffff:ffff:ffff:ffff"), "same /64, same bucket");
        assert_eq!(first, key("2001:db8:1:2::1"));
        assert_ne!(first, key("2001:db8:1:3::1"), "a different /64 is a different customer");
        assert_eq!(first, "2001:db8:1:2::/64");

        // IPv4 stays whole: a /24 there is a genuinely different set of people.
        assert_eq!(key("203.0.113.7"), "203.0.113.7");
        assert_ne!(key("203.0.113.7"), key("203.0.113.8"));
    }

    pub fn temp_dir() -> std::path::PathBuf {
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "den-edge-test-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    pub struct Harness {
        pub state: Arc<AppState>,
        pub clock: Arc<AtomicU64>,
        pub dir: std::path::PathBuf,
    }

    impl Harness {
        pub fn new() -> Self {
            Self::in_dir(temp_dir())
        }

        pub fn in_dir(dir: std::path::PathBuf) -> Self {
            Self::in_dir_with(dir, |_| {})
        }

        /// A harness whose state `configure` sets up first: a setting that comes from the environment.
        pub fn in_dir_with(dir: std::path::PathBuf, configure: impl FnOnce(&mut AppState)) -> Self {
            let clock = Arc::new(AtomicU64::new(1_000_000));
            let store = crate::store::Store::open(&dir, crate::store::DEFAULT_CAP).unwrap();
            let mut state = AppState::new(store, None, false);
            let c = Arc::clone(&clock);
            state.clock = Box::new(move || c.load(Ordering::Relaxed));
            configure(&mut state);
            Harness { state: Arc::new(state), clock, dir }
        }

        pub fn advance(&self, ms: u64) {
            self.clock.fetch_add(ms, Ordering::Relaxed);
        }

        pub async fn call(&self, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
            let resp = self.send(method, uri, body.map(|b| b.to_string()), &[]).await;
            let status = resp.status();
            (status, body_json(resp).await)
        }

        pub async fn send(
            &self,
            method: &str,
            uri: &str,
            body: Option<String>,
            headers: &[(&str, &str)],
        ) -> Response {
            let mut builder = axum::http::Request::builder().method(method).uri(uri);
            for (k, v) in headers {
                builder = builder.header(*k, *v);
            }
            self.send_request(builder.body(body.map_or_else(Body::empty, Body::from)).unwrap()).await
        }

        /// A request built by the test itself: a body that arrives late, say.
        /// Boxed, as axum boxes the handler future in production (`Router::fallback`). Held by value, a debug build
        /// kept a copy of the whole request future in every test future awaiting one, on the test thread's stack.
        pub async fn send_request(&self, mut req: Request) -> Response {
            req.extensions_mut().insert(ConnectInfo(SocketAddr::from(([192, 168, 1, 9], 5000))));
            Box::pin(handle(State(Arc::clone(&self.state)), req)).await
        }
    }

    pub fn sequence(values: &[&str]) -> Box<dyn Fn() -> String + Send + Sync> {
        let values: Vec<String> = values.iter().map(|v| v.to_string()).collect();
        let next = AtomicUsize::new(0);
        Box::new(move || values[next.fetch_add(1, Ordering::Relaxed).min(values.len() - 1)].clone())
    }

    pub async fn body_text(resp: Response) -> String {
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    pub async fn body_json(resp: Response) -> Value {
        serde_json::from_str(&body_text(resp).await).unwrap_or(Value::Null)
    }

    #[tokio::test]
    async fn health_version_config_and_an_unknown_route() {
        let h = Harness::new();
        assert_eq!(h.call("GET", "/health", None).await, (StatusCode::OK, json!({ "status": "ok" })));
        let health = h.send("GET", "/health", None, &[]).await;
        assert_eq!(health.headers()[header::CACHE_CONTROL], "no-store", "only this process may say it is up");
        let (_, version) = h.call("GET", "/version", None).await;
        assert_eq!(version["version"], crate::release_version());
        let (status, config) = h.call("GET", "/config", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(config["minSupportedVersion"], "0.1.0");
        assert_eq!(config["features"]["aiReco"], false);
        assert_eq!(h.call("GET", "/nope", None).await.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn config_profiles_feature_is_tri_state_and_survives_the_prepared_body() {
        let mut h = Harness::new();
        let (_, config) = h.call("GET", "/config", None).await;
        assert!(config["features"].get("profiles").is_none(), "unset omits the key");
        for (setting, expected) in [(Some(true), json!(true)), (Some(false), json!(false))] {
            Arc::get_mut(&mut h.state).unwrap().profiles_tv = setting;
            prepare_public_json(&mut h);
            let (status, config) = h.call("GET", "/config", None).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(config["features"]["profiles"], expected);
            assert_eq!(config["features"]["aiReco"], false);
        }
    }

    /// A harness serving a web app, with `den.example` as its public name and `api.den.example` as the device API's.
    fn split_harness() -> Harness {
        let mut h = Harness::new();
        let web = temp_dir();
        std::fs::create_dir_all(&web).unwrap();
        std::fs::write(web.join("index.html"), "<!doctype html><title>Den</title>").unwrap();
        let s = Arc::get_mut(&mut h.state).unwrap();
        s.web_dir = Some(web);
        s.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        s.api_hosts = crate::parse_hosts("API_HOSTS", " Api.Den.Example ,bad:8443");
        s.routes = crate::routes::parse(
            "scout=http://192.0.2.10:8080 https://box.example:8443/scout access:https://scout.den.example;\
             remux=http://192.0.2.10:8095/remux https://box.example:8443/remux",
        );
        s.media_origins = crate::routes::media_origins(&s.routes);
        h
    }

    fn prepare_public_json(h: &mut Harness) {
        let prepared = PreparedPublicJson::new(&h.state);
        Arc::get_mut(&mut h.state).unwrap().prepared_public_json = Some(prepared);
    }

    #[tokio::test]
    async fn profiles_capability_is_default_off_on_every_face() {
        let h = split_harness();
        for host in ["den.example", "api.den.example", "192.0.2.10:8094", "other.example"] {
            let resp = h.send("GET", "/capabilities/profiles", None, &[("host", host)]).await;
            assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{host}");
            assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-store", "{host}");
            assert_ne!(body_json(resp).await.get("enabled"), Some(&Value::Bool(true)), "{host}");
        }
    }

    #[tokio::test]
    async fn profiles_preview_is_uncached_web_only_and_wins_over_real_mode() {
        let mut h = split_harness();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example,other.den.example");
        state.profiles_hosts = crate::parse_hosts("PROFILES_HOSTS", "den.example,other.den.example");
        state.profiles_preview_hosts =
            crate::parse_hosts("PROFILES_PREVIEW_HOSTS", "DEN.EXAMPLE,not-a-web-host.example");

        for host in ["den.example", "DEN.EXAMPLE.:443"] {
            let resp = h.send("GET", "/capabilities/profiles", None, &[("host", host)]).await;
            assert_eq!(resp.status(), StatusCode::OK, "{host}");
            assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-store", "{host}");
            for header in [header::ETAG.as_str(), "cdn-cache-control", "cache-tag"] {
                assert!(!resp.headers().contains_key(header), "{header} on {host}");
            }
            assert_eq!(body_json(resp).await, json!({ "enabled": true, "preview": true }), "{host}");
        }

        let real = h.send("GET", "/capabilities/profiles", None, &[("host", "other.den.example")]).await;
        assert_eq!(body_json(real).await, json!({ "enabled": true }));
        for host in ["api.den.example", "192.0.2.10:8094", "not-a-web-host.example"] {
            let resp = h.send("GET", "/capabilities/profiles", None, &[("host", host)]).await;
            assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{host}");
        }
    }

    #[tokio::test]
    async fn profiles_capability_is_uncached_and_exactly_limited_to_allowed_web_hosts() {
        let mut h = split_harness();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example,preview.den.example");
        state.profiles_hosts = crate::parse_hosts("PROFILES_HOSTS", "DEN.EXAMPLE,not-a-web-host.example");

        for host in ["den.example", "DEN.EXAMPLE.:443"] {
            let resp = h.send("GET", "/capabilities/profiles", None, &[("host", host)]).await;
            assert_eq!(resp.status(), StatusCode::OK, "{host}");
            assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-store", "{host}");
            for header in [header::ETAG.as_str(), "cdn-cache-control", "cache-tag"] {
                assert!(!resp.headers().contains_key(header), "{header} on {host}");
            }
            assert_eq!(body_json(resp).await, json!({ "enabled": true }), "{host}");
        }

        for host in ["preview.den.example", "api.den.example", "192.0.2.10:8094", "not-a-web-host.example"] {
            let resp = h.send("GET", "/capabilities/profiles", None, &[("host", host)]).await;
            assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{host}");
            assert_ne!(body_json(resp).await.get("enabled"), Some(&Value::Bool(true)), "{host}");
        }

        let post = h.send("POST", "/capabilities/profiles", None, &[("host", "den.example")]).await;
        assert_eq!(post.status(), StatusCode::METHOD_NOT_ALLOWED);
        let head = h.send("HEAD", "/capabilities/profiles", None, &[("host", "den.example")]).await;
        assert_eq!(head.status(), StatusCode::OK);
        assert_eq!(head.headers()[header::CACHE_CONTROL], "no-store");
        assert!(body_text(head).await.is_empty());
    }

    /// Only a host whose strangers' libraries are visitor-tier invites a browser with no TV to start a household.
    #[tokio::test]
    async fn profiles_capability_advertises_born_households_only_for_visitor_libraries() {
        for (mode, advertised) in [
            (crate::library::NewLibraries::Open, false),
            (crate::library::NewLibraries::Members, false),
            (crate::library::NewLibraries::Visitors, true),
        ] {
            let mut h = split_harness();
            let state = Arc::get_mut(&mut h.state).unwrap();
            state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
            state.profiles_hosts = crate::parse_hosts("PROFILES_HOSTS", "den.example");
            state.new_libraries = mode;
            let resp = h.send("GET", "/capabilities/profiles", None, &[("host", "den.example")]).await;
            assert_eq!(resp.headers().contains_key(BORN_HOUSEHOLDS_HEADER), advertised, "{mode:?}");
            assert_eq!(body_json(resp).await, json!({ "enabled": true }), "{mode:?}");
        }
    }

    /// With a public table built for it, the web app's public name serves that and nothing else: the LAN
    /// addresses and the tailnet name are the homelab's shape, and a browser out there couldn't use them anyway.
    #[tokio::test]
    async fn the_public_name_serves_only_the_public_table() {
        let mut h = split_harness();
        Arc::get_mut(&mut h.state).unwrap().routes_public =
            Some(crate::routes::parse("edge=https://api.den.example"));
        // BOTH public names, the browser's and the device API's. The device API was exempt while a TV took its
        // own addressing from this table and would overwrite its stored copy with a public-only answer,
        // discarding the `edge` entry keeping it reachable. It now addresses den-edge by the public name and
        // reads its table from the LAN face at home, so nothing it depends on comes from here.
        for host in ["den.example", "api.den.example"] {
            let public = body_json(h.send("GET", "/routes", None, &[("host", host)]).await).await;
            assert_eq!(public["addons"]["edge"][0]["url"], "https://api.den.example", "{host}");
            assert!(public["addons"]["scout"].is_null(), "the LAN addresses are not published on {host}");
            // The one entry that must survive the gate: it is the only bootstrap a device with no stored table
            // has, and the only fallback when the LAN cannot be reached. Losing it strands a TV.
            let edge = public["addons"]["edge"][0]["url"].as_str().unwrap_or_default();
            assert!(edge.starts_with("https://"), "edge must keep an https entry on {host}: {edge}");
        }
        // The LAN keeps the whole table, which is what a TV at home reads.
        let full = body_json(h.send("GET", "/routes", None, &[("host", "192.0.2.10:8094")]).await).await;
        assert_eq!(full["addons"]["scout"][0]["url"], "http://192.0.2.10:8080");
    }

    #[tokio::test]
    async fn every_name_serves_the_whole_routes_table() {
        let h = split_harness();
        // Away from home, a client still matches its LAN install URLs against the LAN entries.
        for host in ["192.0.2.10:8094", "den.example", "api.den.example"] {
            let routes = body_json(h.send("GET", "/routes", None, &[("host", host)]).await).await;
            assert_eq!(routes["addons"]["scout"][0]["url"], "http://192.0.2.10:8080", "{host}");
        }
        // The player may reach den-remux there, and a trailer plays in YouTube's embed.
        let page = h.send("GET", "/", None, &[("host", "den.example")]).await;
        let csp = page.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap().to_owned();
        // And YouTube's own media hosts, which a trailer resolved through den-reel's /direct streams
        // from — without them the browser refuses the video and the page silently falls back to /play.
        //
        // `data:` is hls.js's, not ours: YouTube's master carries subtitle renditions, so it opens a
        // text track on `data:,WEBVTT` before any cue exists. Refused, that is a console error on
        // every trailer with subtitles — the media itself is a string the page wrote.
        // With no `CSP_MEDIA_ORIGINS`, the table's own entries are all that follows the fixed hosts: a household
        // on its LAN reaches den-remux by the address the table names.
        // `https:` is the home-network trailer listener, allowed without being named.
        assert!(
            csp.contains(
                "media-src 'self' blob: data: https: https://*.googlevideo.com \
                 https://video-ssl.itunes.apple.com https://box.example:8443;"
            ),
            "{csp}"
        );
        // doesthedogdie and OMDb are deliberately NOT here: `/warnings/` and `/ratings/` answer for them on this
        // origin, which `'self'` already covers.
        assert!(
            csp.contains(
                "connect-src 'self' https://api.themoviedb.org https://1.1.1.1 https://api.ipify.org \
                 https://api.simkl.com https://box.example:8443;"
            ),
            "{csp}"
        );
        assert!(csp.contains("frame-src https://www.youtube-nocookie.com;"), "{csp}");
    }

    /// A fake addon on a local port, answering with what it was sent — so a test sees what the relay passed on.
    async fn addon() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = axum::Router::new().fallback(|req: Request| async move {
            let (parts, body) = req.into_parts();
            let body = axum::body::to_bytes(body, 1024).await.unwrap();
            let text =
                |name: header::HeaderName| parts.headers.get(name).map(|v| v.to_str().unwrap().to_owned());
            let seen = json!({
                "method": parts.method.as_str(),
                "uri": parts.uri.to_string(),
                "cookie": parts.headers.contains_key(header::COOKIE),
                "access": parts.headers.contains_key("cf-access-client-id"),
                "if_modified_since": text(header::IF_MODIFIED_SINCE),
                "accept_encoding": text(header::ACCEPT_ENCODING),
                "body": String::from_utf8_lossy(&body),
            });
            let revalidated = text(header::IF_NONE_MATCH).as_deref() == Some("\"v1\"");
            let mut resp =
                Response::new(if revalidated { Body::empty() } else { Body::from(seen.to_string()) });
            if revalidated {
                *resp.status_mut() = StatusCode::NOT_MODIFIED;
            }
            resp.headers_mut().insert(header::ETAG, HeaderValue::from_static("\"v1\""));
            resp.headers_mut()
                .insert(header::LAST_MODIFIED, HeaderValue::from_static("Sat, 12 Sep 2026 12:00:00 GMT"));
            resp.headers_mut().insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
            resp.headers_mut().insert(header::CONTENT_ENCODING, HeaderValue::from_static("identity"));
            resp.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
            resp.headers_mut().insert(header::SET_COOKIE, HeaderValue::from_static("tracking=1"));
            resp.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            resp.headers_mut().insert("server-timing", HeaderValue::from_static("cache;desc=stale"));
            resp.headers_mut().insert("x-den-degraded", HeaderValue::from_static("upstream_unavailable"));
            resp.headers_mut().insert(
                header::ACCESS_CONTROL_ALLOW_ORIGIN,
                HeaderValue::from_static("https://untrusted.example"),
            );
            resp.headers_mut()
                .insert(header::LOCATION, HeaderValue::from_static("https://untrusted.example"));
            resp
        });
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn the_web_app_asks_the_addons_through_its_own_name() {
        let mut h = split_harness();
        let scout = addon().await;
        Arc::get_mut(&mut h.state).unwrap().relays = crate::parse_relays(&format!("/scout={scout}"));
        // Paired, because on the public web name scout answers to nothing else: its `/configure` mints
        // installs, and an install a stranger makes scrapes indexers from this household's address.
        let lib = "0123456789abcdef0123456789abcdef";
        let token = "the-write-token";
        let started = h
            .send(
                "POST",
                &format!("/lib/{lib}/batch"),
                Some(json!({ "writes": [{ "k": "aaaaaaaaaaaaaaaa", "base": 0, "v": "c1" }] }).to_string()),
                &[("x-den-library-token", token)],
            )
            .await;
        assert_eq!(started.status(), StatusCode::OK, "the library this membership is proved against");
        let member = format!("{lib}:{token}");
        let resp = h
            .send(
                "POST",
                "/scout/sealed-cfg/availability?x=1",
                Some(r#"{"ids":["tt1"]}"#.into()),
                &[
                    ("host", "den.example"),
                    ("content-type", "application/json"),
                    ("cookie", "CF_Authorization=session"),
                    ("cf-access-client-id", "token"),
                    ("x-den-library-member", &member),
                ],
            )
            .await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(!resp.headers().contains_key(header::SET_COOKIE), "the addon's cookie stays behind");
        assert_eq!(resp.headers()["server-timing"], "cache;desc=stale");
        assert_eq!(resp.headers()["x-den-degraded"], "upstream_unavailable");
        assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-store");
        assert!(!resp.headers().contains_key(header::LOCATION));
        assert!(!resp.headers().contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
        assert_eq!(resp.headers()[header::ETAG], "\"v1\"");
        assert_eq!(resp.headers()[header::LAST_MODIFIED], "Sat, 12 Sep 2026 12:00:00 GMT");
        assert_eq!(resp.headers()[header::VARY], "Accept-Encoding");
        assert_eq!(resp.headers()[header::CONTENT_ENCODING], "identity");
        assert_eq!(
            body_json(resp).await,
            json!({
                "method": "POST",
                "uri": "/sealed-cfg/availability?x=1",
                "cookie": false,
                "access": false,
                "if_modified_since": null,
                "accept_encoding": null,
                "body": r#"{"ids":["tt1"]}"#,
            }),
            "the path and body go along; the browser's session and Cloudflare's headers don't"
        );
        // The browser's validators go along too, so a revalidation is the addon's 304.
        let since = h
            .send(
                "GET",
                "/scout/cfg/manifest.json",
                None,
                &[
                    ("host", "den.example"),
                    ("if-modified-since", "Sat, 12 Sep 2026 12:00:00 GMT"),
                    ("accept-encoding", "gzip"),
                    ("x-den-library-member", &member),
                ],
            )
            .await;
        let since = body_json(since).await;
        assert_eq!(since["if_modified_since"], "Sat, 12 Sep 2026 12:00:00 GMT");
        assert_eq!(since["accept_encoding"], "gzip");
        let unchanged = h
            .send(
                "GET",
                "/scout/cfg/manifest.json",
                None,
                &[("host", "den.example"), ("if-none-match", "\"v1\""), ("x-den-library-member", &member)],
            )
            .await;
        assert_eq!(unchanged.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(unchanged.headers()[header::ETAG], "\"v1\"");
        assert!(body_text(unchanged).await.is_empty());
        // Never on the device API's name, which serves only the device routes; and only what an addon's JSON takes.
        let on_api = h.send("GET", "/scout/cfg/manifest.json", None, &[("host", "api.den.example")]).await;
        assert_eq!(on_api.status(), StatusCode::NOT_FOUND);
        let put = h.send("PUT", "/scout/cfg/manifest.json", None, &[("host", "den.example")]).await;
        assert_eq!(put.status(), StatusCode::METHOD_NOT_ALLOWED);
        // A prefix must be a whole path segment.
        let beside = h.send("GET", "/scoutx/library", None, &[("host", "den.example")]).await;
        assert!(body_text(beside).await.contains("<title>Den</title>"), "not relayed: the app's shell");
    }

    #[test]
    fn relays_are_a_path_segment_and_a_plain_origin() {
        let relays = crate::parse_relays(
            "/scout=http://192.0.2.10:8080/, /bad path=http://x, /atlas=ftp://x, atlas=http://y",
        );
        assert_eq!(relays, [("/scout".to_owned(), "http://192.0.2.10:8080".to_owned())]);
    }

    #[tokio::test]
    async fn each_public_name_serves_only_its_half() {
        let h = split_harness();
        let status = |host: &'static str, method: &'static str, path: &'static str| {
            let h = &h;
            async move { h.send(method, path, None, &[("host", host)]).await.status() }
        };
        // The web app's name: the app and the routes it calls, and nothing only a TV does.
        assert_eq!(status("den.example", "GET", "/").await, StatusCode::OK);
        assert_eq!(status("den.example", "GET", "/metrics").await, StatusCode::NOT_FOUND, "/metrics on d");
        // A browser hosting a pairing drains that pairing's inbox to learn who joined.
        assert_ne!(status("den.example", "GET", "/inbox/drain").await, StatusCode::NOT_FOUND, "drain on d");
        // The public client configuration, which the web app needs as much as a TV does and which carries no
        // secret: without it here, a browser on this name could not tell what this box lets it offer.
        assert_eq!(status("den.example", "GET", "/config").await, StatusCode::OK);
        assert_eq!(status("den.example", "DELETE", "/link").await, StatusCode::NOT_FOUND);
        assert_ne!(
            status("den.example", "POST", "/pair/open").await,
            StatusCode::NOT_FOUND,
            "pairing a browser"
        );
        // A batch, not changes: an unwritten library's changes are a 404 of their own.
        let batch = status("den.example", "POST", "/lib/0123456789abcdef/batch").await;
        assert_ne!(batch, StatusCode::NOT_FOUND, "the library log");
        assert_ne!(status("den.example", "POST", "/inbox/append").await, StatusCode::NOT_FOUND, "Play on TV");
        // Its toast's "has the TV taken it" peek, every two seconds after the send: a 404 left it guessing.
        assert_ne!(status("den.example", "POST", "/inbox/pending").await, StatusCode::NOT_FOUND, "the peek");
        assert_ne!(
            status("den.example", "POST", "/inbox/listening").await,
            StatusCode::NOT_FOUND,
            "the live receiver check"
        );
        // The device API's name, however it is cased: the device routes, and never the app.
        assert_eq!(status("Api.Den.Example", "GET", "/").await, StatusCode::NOT_FOUND);
        assert_eq!(status("api.den.example", "GET", "/index.html").await, StatusCode::NOT_FOUND);
        let lan_drain = status("192.0.2.10:8094", "GET", "/inbox/drain").await;
        assert_ne!(lan_drain, StatusCode::NOT_FOUND, "the premise: the drain answers on the LAN");
        assert_eq!(status("api.den.example", "GET", "/inbox/drain").await, lan_drain);
        // Both answer /health; any other name serves both halves, as before.
        for host in ["den.example", "api.den.example", "192.0.2.10:8094"] {
            assert_eq!(status(host, "GET", "/health").await, StatusCode::OK, "{host}");
        }
        assert_eq!(status("192.0.2.10:8094", "GET", "/").await, StatusCode::OK);
        // A name with a port was refused when parsed, so it does not name the API half.
        assert_eq!(status("bad:8443", "GET", "/").await, StatusCode::OK);
    }

    /// The browser needs the same public client configuration a TV does. SIMKL's PIN flow runs in the browser
    /// and needs only the app's client id, which is not a secret; unset, it is absent rather than empty, so the
    /// app hides a sign-in it could not complete instead of offering one that fails.
    #[tokio::test]
    async fn config_carries_public_client_configuration() {
        let mut h = split_harness();
        Arc::get_mut(&mut h.state).unwrap().simkl_client_id = Some("simkl-public-id".to_owned());
        Arc::get_mut(&mut h.state).unwrap().cast_origin = Some("https://cast.example".to_owned());
        prepare_public_json(&mut h);
        let answer = h.send("GET", "/config", None, &[("host", "den.example")]).await;
        assert_eq!(answer.status(), StatusCode::OK);
        let config = body_json(answer).await;
        assert_eq!(config["simklClientId"], "simkl-public-id");
        assert_eq!(config["castOrigin"], "https://cast.example");
        assert_eq!(config["minSupportedVersion"], "0.1.0", "the kill-switch is untouched");

        let plain = split_harness();
        let without = body_json(plain.send("GET", "/config", None, &[("host", "den.example")]).await).await;
        assert!(without.get("simklClientId").is_none(), "unset is absent, not empty");
        assert!(without.get("castOrigin").is_none(), "unset is absent, not empty");
    }

    /// All are read on every start. The browser always asks again, Cloudflare answers that for a minute, and
    /// unchanged is a 304 carrying the same policy and tag rather than the whole table again.
    #[tokio::test]
    async fn config_routes_and_version_are_revalidated_every_time() {
        let mut h = split_harness();
        prepare_public_json(&mut h);
        // What only a deploy changes is kept until it purges; what a restart's environment changes, a minute. Either
        // is handed out for a week more while this origin cannot answer, so a client away from home still starts.
        for (path, edge) in [
            ("/config", "max-age=60, stale-while-revalidate=600, stale-if-error=604800"),
            ("/routes", "max-age=60, stale-while-revalidate=600, stale-if-error=604800"),
            ("/version", "max-age=2592000, stale-while-revalidate=86400, stale-if-error=604800"),
        ] {
            let first = h.send("GET", path, None, &[("host", "den.example")]).await;
            assert_eq!(first.status(), StatusCode::OK, "{path}");
            assert_eq!(first.headers()[header::CACHE_CONTROL], "no-cache", "{path}");
            assert_eq!(first.headers()["cdn-cache-control"], edge, "{path}");
            assert_eq!(first.headers()["cache-tag"], "den-edge", "{path}");
            let etag = first.headers()[header::ETAG].to_str().unwrap().to_owned();
            let again = h.send("GET", path, None, &[("host", "den.example"), ("if-none-match", &etag)]).await;
            assert_eq!(again.status(), StatusCode::NOT_MODIFIED, "{path}");
            assert_eq!(again.headers()[header::CACHE_CONTROL], "no-cache");
            assert_eq!(again.headers()["cdn-cache-control"], edge);
            assert_eq!(again.headers()["cache-tag"], "den-edge");
            assert_eq!(again.headers()[header::ETAG], etag.as_str());
            assert!(body_text(again).await.is_empty());
        }
        // A different face is a different table, and its tag says so.
        let mut h = split_harness();
        Arc::get_mut(&mut h.state).unwrap().routes_public =
            Some(crate::routes::parse("edge=https://api.den.example"));
        prepare_public_json(&mut h);
        let public = h.send("GET", "/routes", None, &[("host", "den.example")]).await;
        let lan = h.send("GET", "/routes", None, &[("host", "192.0.2.10:8094")]).await;
        assert_ne!(public.headers()[header::ETAG], lan.headers()[header::ETAG]);
    }

    /// The host's `den-update`, once a new image answers, asks its LAN face `GET /manifest.json` by IP with
    /// `curl -f` and purges Cloudflare by the `Cache-Tag` it reads there. A 404 there was no tag at all.
    #[tokio::test]
    async fn den_update_reads_the_purge_tag_off_manifest_json() {
        let h = split_harness();
        for host in [None, Some("127.0.0.1:8094"), Some("10.0.3.17:8094")] {
            let headers: Vec<(&str, &str)> = host.map(|h| ("host", h)).into_iter().collect();
            let resp = h.send("GET", "/manifest.json", None, &headers).await;
            assert_eq!(resp.status(), StatusCode::OK, "{host:?}");
            assert_eq!(resp.headers()["cache-tag"], "den-edge", "{host:?}");
            assert_eq!(body_json(resp).await["version"], crate::release_version());
        }
    }

    /// Addresses come from `/routes` alone now: `/config` is the kill-switch and the update gate.
    #[tokio::test]
    async fn config_carries_no_addresses() {
        let h = split_harness();
        let config = body_json(h.send("GET", "/config", None, &[("host", "192.0.2.10:8094")]).await).await;
        assert_eq!(config["minSupportedVersion"], "0.1.0");
        assert!(config.get("lan").is_none() && config.get("access").is_none(), "{config}");
    }

    /// `CF-Connecting-IP` is Cloudflare's to set, so it counts only from a proxy listed as `cf:`. `tailscale serve`
    /// passes whatever a tailnet peer wrote in it, and a peer choosing its own address chose its own limit.
    #[test]
    fn cf_connecting_ip_counts_only_from_the_proxy_that_sets_it() {
        let h = Harness::new();
        let mut state = Arc::try_unwrap(h.state).ok().unwrap();
        let (trusted, cloudflare) = crate::parse_proxies("192.168.1.9, cf:192.168.1.8, cf:nope");
        assert_eq!(
            trusted,
            ["192.168.1.9".parse::<std::net::IpAddr>().unwrap(), "192.168.1.8".parse().unwrap()]
        );
        assert_eq!(cloudflare, ["192.168.1.8".parse::<std::net::IpAddr>().unwrap()]);
        (state.trusted_proxies, state.cloudflare_proxies) = (trusted, cloudflare);
        let from = |peer: [u8; 4]| {
            let mut req = axum::http::Request::builder()
                .header("cf-connecting-ip", "203.0.113.1")
                .header("x-forwarded-for", "198.51.100.7, 198.51.100.2")
                .body(Body::empty())
                .unwrap();
            req.extensions_mut().insert(ConnectInfo(SocketAddr::from((peer, 5000))));
            client_ip(&state, &req)
        };
        assert_eq!(from([192, 168, 1, 8]), "203.0.113.1", "cloudflared");
        assert_eq!(from([192, 168, 1, 9]), "198.51.100.2", "tailscale serve: the entry it added");
        assert_eq!(from([192, 168, 1, 7]), "192.168.1.7", "anyone else: the socket");
    }

    #[tokio::test]
    async fn the_web_app_origin_gets_cors_and_no_other_origin_does() {
        let mut h = Harness::new();
        Arc::get_mut(&mut h.state).unwrap().web_origins = vec!["https://box.example".into()];
        let preflight = h
            .send(
                "OPTIONS",
                "/lib/0123456789abcdef/changes",
                None,
                &[("origin", "https://box.example"), ("access-control-request-method", "GET")],
            )
            .await;
        assert_eq!(preflight.status(), StatusCode::NO_CONTENT);
        assert_eq!(preflight.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "https://box.example");
        let allowed = preflight.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS].to_str().unwrap();
        assert!(
            allowed.contains("x-den-library-token")
                && allowed.contains("x-den-library-member")
                && allowed.contains("x-den-link")
                && allowed.contains("x-den-playback-sessions")
                && allowed.contains("x-den-client-version")
                && allowed.contains("x-den-interface-locale"),
            "{allowed}"
        );
        let methods = preflight.headers()[header::ACCESS_CONTROL_ALLOW_METHODS].to_str().unwrap();
        assert!(methods.split(',').any(|method| method.trim() == "OPTIONS"), "{methods}");

        let get = h.send("GET", "/health", None, &[("origin", "https://box.example")]).await;
        assert_eq!(get.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "https://box.example");
        assert_eq!(get.headers()[header::VARY], "origin");
        let other = h.send("GET", "/health", None, &[("origin", "https://elsewhere.example")]).await;
        assert!(!other.headers().contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
        let other_preflight = h
            .send(
                "OPTIONS",
                "/inbox/append",
                None,
                &[("origin", "https://elsewhere.example"), ("access-control-request-method", "POST")],
            )
            .await;
        assert_ne!(
            other_preflight.status(),
            StatusCode::NO_CONTENT,
            "no preflight for an origin not on the list"
        );
    }

    #[test]
    fn a_full_store_answers_507_and_other_failures_500() {
        let full = std::io::Error::new(std::io::ErrorKind::StorageFull, "cap");
        assert_eq!(internal("write", full).status(), StatusCode::INSUFFICIENT_STORAGE);
        let other = std::io::Error::other("disk");
        assert_eq!(internal("write", other).status(), StatusCode::INTERNAL_SERVER_ERROR);
    }

    #[tokio::test]
    async fn every_response_carries_a_request_id() {
        let resp = Harness::new().send("GET", "/health", None, &[]).await;
        assert_eq!(resp.headers()["x-request-id"].len(), 16);
    }

    #[tokio::test]
    async fn every_answer_is_hardened_and_an_api_answer_can_do_nothing_as_a_page() {
        let h = Harness::new();
        let api = h.send("GET", "/health", None, &[]).await;
        for (name, value) in [
            ("x-content-type-options", "nosniff"),
            ("referrer-policy", "no-referrer"),
            ("cross-origin-opener-policy", "same-origin"),
            ("cross-origin-resource-policy", "same-origin"),
        ] {
            assert_eq!(api.headers()[name], value, "{name}");
        }
        assert_eq!(
            api.headers()[header::CONTENT_SECURITY_POLICY],
            "default-src 'none'; frame-ancestors 'none'; sandbox"
        );
    }

    #[tokio::test]
    async fn the_method_allowlist_and_body_caps_answer_before_any_handler() {
        let h = Harness::new();
        assert_eq!(
            h.call("DELETE", "/health", None).await,
            (StatusCode::METHOD_NOT_ALLOWED, error("method_not_allowed"))
        );
        assert_eq!(h.call("GET", "/link", None).await.0, StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(h.call("GET", "/sync/0123456789abcdef", None).await.0, StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(h.call("GET", "/plugins", None).await.0, StatusCode::NOT_FOUND, "a retired route is gone");
        // An unknown route is the router's 404, whatever the method.
        assert_eq!(h.call("DELETE", "/nope", None).await.0, StatusCode::NOT_FOUND);
        // A HEAD probe passes where a GET does, and carries no body; an OPTIONS the preflight did not answer passes
        // nowhere.
        assert_eq!(h.call("OPTIONS", "/health", None).await.0, StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(h.send("HEAD", "/link", None, &[]).await.status(), StatusCode::METHOD_NOT_ALLOWED);
        let head = h.send("HEAD", "/health", None, &[]).await;
        assert_eq!(head.status(), StatusCode::OK);
        assert_eq!(body_text(head).await, "");

        let declared = |n: usize| n.to_string();
        let too_big = declared(crate::library::BATCH_MAX_BODY_BYTES + 1);
        let r = h.send("POST", "/lib/0123456789abcdef/batch", None, &[("content-length", &too_big)]).await;
        assert_eq!(r.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let r = h
            .send(
                "POST",
                "/lib/0123456789abcdef/rewrite/abcdef0123456789/rows",
                None,
                &[("content-length", &too_big)],
            )
            .await;
        assert_eq!(r.status(), StatusCode::PAYLOAD_TOO_LARGE);
        // A batch carries a library's rows while every other route keeps the small cap.
        let over_small = declared(MAX_BODY_BYTES + 1);
        let r = h.send("POST", "/inbox/append", None, &[("content-length", &over_small)]).await;
        assert_eq!(r.status(), StatusCode::PAYLOAD_TOO_LARGE);
        // ...and a body that declares no length is held to the same cap as it is read.
        let big = format!(r#"{{"inboxKey":"abcdef0123456789","sealed":"{}"}}"#, "x".repeat(MAX_BODY_BYTES));
        let r = h.send("POST", "/inbox/append", Some(big), &[]).await;
        assert_eq!(r.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn metrics_are_off_without_a_token_and_count_by_route() {
        let h = Harness::new();
        assert_eq!(h.call("GET", "/metrics", None).await.0, StatusCode::NOT_FOUND);

        let mut h = Harness::new();
        Arc::get_mut(&mut h.state).unwrap().metrics_token = Some("s3cret".into());
        h.call("GET", "/health", None).await;
        h.call("DELETE", "/sync/0123456789abcdef", None).await;
        assert_eq!(
            h.send("GET", "/metrics", None, &[("authorization", "Bearer nope")]).await.status(),
            StatusCode::NOT_FOUND
        );
        let text =
            body_text(h.send("GET", "/metrics", None, &[("authorization", "Bearer s3cret")]).await).await;
        assert!(text.contains(r#"den_edge_requests_total{route="/health",status="200"} 1"#), "{text}");
        // A key in a path never becomes a label.
        assert!(
            text.contains(r#"route="/sync/:id",status="200""#) && !text.contains("0123456789abcdef"),
            "{text}"
        );
        assert!(text.contains(r#"den_edge_request_admission_active{class="control"}"#), "{text}");
        assert!(text.contains(r#"den_edge_request_admission_refused_total{class="bulk"}"#), "{text}");

        let head = h.send("HEAD", "/metrics", None, &[("authorization", "Bearer s3cret")]).await;
        assert_eq!(head.status(), StatusCode::OK);
        assert!(body_text(head).await.is_empty(), "HEAD rendered or sent metrics");

        for method in ["POST", "PUT", "DELETE", "OPTIONS"] {
            assert_eq!(
                h.send(method, "/metrics", None, &[]).await.status(),
                StatusCode::NOT_FOUND,
                "{method}"
            );
            let refused = h.send(method, "/metrics", None, &[("authorization", "Bearer s3cret")]).await;
            assert_eq!(refused.status(), StatusCode::METHOD_NOT_ALLOWED, "{method}");
            assert_eq!(refused.headers()[header::ALLOW], "GET, HEAD", "{method}");
        }
    }

    #[test]
    fn only_known_small_routes_use_the_control_lane() {
        for route in ["/health", "/inbox/append", "/pair/:sid/:slot", "/lib/:id", "/oauth/token"] {
            assert!(is_control(route, &Method::GET), "{route}");
        }
        for route in ["other", "/atlas", "/mcp", "/lib/:id/batch", "/lib/:id/changes", "/tmdb"] {
            assert!(!is_control(route, &Method::GET), "{route}");
        }
        assert!(is_control("/metrics", &Method::GET));
        assert!(is_control("/metrics", &Method::HEAD));
        assert!(!is_control("/metrics", &Method::POST));
        assert!(!is_control("/metrics", &Method::OPTIONS));
    }

    #[tokio::test]
    async fn an_unsupported_metrics_method_releases_its_bulk_permit_with_the_body() {
        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.metrics_token = Some("s3cret".into());
        state.request_slots = Arc::new(tokio::sync::Semaphore::new(2));
        state.bulk_request_slots = Arc::new(tokio::sync::Semaphore::new(1));

        let response = h.send("POST", "/metrics", None, &[("authorization", "Bearer s3cret")]).await;
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(h.state.bulk_request_slots.available_permits(), 0);
        assert_eq!(h.send("GET", "/nope", None, &[]).await.status(), StatusCode::SERVICE_UNAVAILABLE);
        drop(response);
        assert_eq!(h.state.bulk_request_slots.available_permits(), 1);
        assert_eq!(h.send("GET", "/nope", None, &[]).await.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn bulk_cannot_take_the_reserved_control_lane() {
        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.request_slots = Arc::new(tokio::sync::Semaphore::new(2));
        state.bulk_request_slots = Arc::new(tokio::sync::Semaphore::new(1));

        let bulk = admit(&h.state, true).await.unwrap();
        assert_eq!(h.state.request_slots.available_permits(), 1);
        assert_eq!(h.state.bulk_request_slots.available_permits(), 0);
        let control = admit(&h.state, false).await.unwrap();
        assert_eq!(h.state.request_slots.available_permits(), 0);
        assert!(admit(&h.state, true).await.is_err());

        drop(control);
        assert_eq!(h.state.request_slots.available_permits(), 1);
        assert_eq!(h.state.bulk_request_slots.available_permits(), 0);
        drop(bulk);
        assert_eq!(h.state.request_slots.available_permits(), 2);
        assert_eq!(h.state.bulk_request_slots.available_permits(), 1);
    }

    #[tokio::test]
    async fn admission_follows_the_response_body_and_overload_is_stable() {
        let h = Harness::new();
        let admission = admit(&h.state, true).await.unwrap();
        let body = Admitted { body: Body::from("still held"), admission: Some(admission) };
        assert_eq!(h.state.request_slots.available_permits(), REQUESTS - 1);
        assert_eq!(h.state.bulk_request_slots.available_permits(), BULK_REQUESTS - 1);
        drop(body);
        assert_eq!(h.state.request_slots.available_permits(), REQUESTS);
        assert_eq!(h.state.bulk_request_slots.available_permits(), BULK_REQUESTS);

        let held = Arc::clone(&h.state.request_slots).acquire_many_owned(REQUESTS as u32).await.unwrap();
        let resp = h.send("GET", "/health", None, &[]).await;
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(resp.headers()[header::RETRY_AFTER], "1");
        assert_eq!(body_json(resp).await, error("server_busy"));
        drop(held);
    }

    #[tokio::test]
    async fn authority_ports_and_dns_root_dots_do_not_bypass_public_host_boundaries() {
        let h = split_harness();
        for host in ["api.den.example:443", "API.DEN.EXAMPLE.:443", "api.den.example."] {
            for path in ["/", "/index.html", "/scout/cfg/manifest.json"] {
                assert_eq!(
                    h.send("GET", path, None, &[("host", host)]).await.status(),
                    StatusCode::NOT_FOUND,
                    "{host} {path}"
                );
            }
            assert_eq!(h.send("GET", "/health", None, &[("host", host)]).await.status(), StatusCode::OK);
        }
        for host in ["den.example:443", "DEN.EXAMPLE.:443"] {
            assert_eq!(h.send("GET", "/", None, &[("host", host)]).await.status(), StatusCode::OK);
            assert_eq!(
                h.send("GET", "/config", None, &[("host", host)]).await.status(),
                StatusCode::OK,
                "public client configuration answers on the web app's name too"
            );
        }
        for host in ["api.den.example:bad", "api.den.example:999999", "user@api.den.example"] {
            assert_eq!(h.send("GET", "/", None, &[("host", host)]).await.status(), StatusCode::NOT_FOUND);
        }
    }
}
