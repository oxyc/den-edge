//! The addons' JSON routes relayed from the web app's own origin (`ADDON_RELAY`). On its public name
//! the web app asks `/scout/…` and `/atlas/…` here, and den-edge fetches them at the addon's LAN address — as
//! `tailscale serve` does on the tailnet. So the browser needs no Cloudflare Access service token (which stays on
//! the TVs), no CORS preflight past Access, and a library's LAN install URLs work as they are. Mostly JSON
//! goes through; the exception is den-reel's trailer, which is streamed with its ranges intact because on a
//! public name there is no address a browser can fetch it from directly. den-remux's control JSON may take this
//! path for a member; its video never does — the player is given a signed URL on the public IP-literal origin.

use crate::handler::{error, json_reply, ListenerScope, MAX_BODY_BYTES};
use crate::AppState;
use axum::body::{Body, Bytes};
use axum::extract::Request;
use axum::http::{header, Method, StatusCode};
use axum::response::Response;
use http_body_util::{BodyExt, Full};
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::TokioExecutor;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Plain HTTP: every target is a LAN address.
pub type RelayClient = Client<HttpConnector, Full<Bytes>>;

pub fn client() -> RelayClient {
    // Bound both the userspace and kernel queues. The one-frame media pump applies backpressure to Hyper, but an
    // autotuned upstream SO_RCVBUF can still retain megabytes per slow downstream reader inside the cgroup.
    // 128 KiB leaves enough window for a LAN origin without allowing sixteen media sockets to consume the 64 MiB
    // container. Requests are tiny, so their send queue can be smaller.
    let mut connector = HttpConnector::new();
    connector.set_recv_buffer_size(Some(128 * 1024));
    connector.set_send_buffer_size(Some(32 * 1024));
    // Hyper otherwise lets each HTTP/1 connection's adaptive read buffer grow to roughly 400 KiB. Relays move
    // bodies under backpressure, so 64 KiB keeps sixteen media plus sixteen JSON connections inexpensive without
    // making socket reads tiny; the protocol minimum is 8 KiB.
    let mut builder = Client::builder(TokioExecutor::new());
    builder.http1_max_buf_size(64 * 1024);
    builder.build(connector)
}

/// Past scout's scrape timeout on a slow indexer (8 s), with its answer still to come.
const TIMEOUT: Duration = Duration::from_secs(30);
/// Longer than Hearth's bounded direct-then-Remux operation, and shorter than Web's 150-second caller deadline.
const PLAYBACK_TIMEOUT: Duration = Duration::from_secs(130);
/// An addon's JSON answer — a catalog page, an index slice — is far under this. An answer passed on as it arrives
/// (`Passed`) is cut off past it, and one collected to be rewritten is refused.
const MAX_ANSWER_BYTES: usize = 8 * 1024 * 1024;
/// den-remux's session answer is a small JSON object. Reserve enough room before asking it to create a session, so
/// an already-created session is never stranded merely because the collection budget filled while it was starting.
/// The larger charge covers the parsed JSON tree and rewritten answer as well as the input bytes.
const PUBLIC_SESSION_MAX_BYTES: usize = 1024 * 1024;
const PUBLIC_SESSION_CHARGE_BYTES: u32 = 4 * 1024 * 1024;
/// A manifest is configuration, not a catalog. Its recursive privacy rewrite builds a JSON tree, so keep that tree
/// small and charge substantially more than its wire bytes.
const MANIFEST_MAX_BYTES: usize = 256 * 1024;
/// Bytes of addon answers collected whole (`collect_by`) that may be held at once, across every call: past it a call
/// is refused `503 relay_busy` rather than held. Sixteen slots of answers up to `MAX_ANSWER_BYTES` would otherwise be
/// 128 MiB, twice the 64 MiB container the README names. This is as much as the library cache's own cap, which
/// leaves those two under half the container between them; it still holds one maximal answer being rewritten
/// (charged twice) or two passed through whole; the answers actually collected are guest-visible manifests and
/// catalog pages that need credential rewriting, plus small den-remux session records.
pub(crate) const COLLECT_BUDGET_BYTES: usize = 16 * 1024 * 1024;
/// What a call refused by that budget is told to wait: it frees as collected answers are sent, well within a second
/// for the size they usually are.
const COLLECT_BUSY_RETRY_MS: u64 = 1_000;
/// How long an answer passed on as it arrives may wait on the addon for its next bytes. An addon sends its body in
/// one go once it has built it (inferred from how they answer, not measured), so a wait this long is a stall.
const ANSWER_IDLE: Duration = Duration::from_secs(10);
/// Relayed fetches per address per minute.
///
/// Both were first set as though a page were a handful of requests. It is not: one home render is four
/// recommend calls, the rows, reel's meta and direct for each slide it settles on, and an availability sweep —
/// dozens before anyone has touched anything. At thirty a minute a paired household was refused mid-render and
/// the trailers simply stopped, and a guest would have met the same wall.
///
/// What actually protects the addons from a flood is `MAX_IN_FLIGHT` below, which bounds what is happening at
/// once. These two bound the sustained rate, so they can be generous: enough that ordinary browsing never
/// notices them, and low enough that mining every title through this origin does.
const MEMBER_PER_WINDOW: u32 = 600;
pub(crate) const GUEST_PER_WINDOW: u32 = 120;
/// Relayed calls per grant per minute, whoever they come from: guests share NATs, so the per-address budget
/// alone would let one grant spread its browsing over many addresses.
pub(crate) const GRANT_PER_WINDOW: u32 = 300;
/// Relayed fetches in flight at once, across everyone. The addons are one small box: without this a handful of
/// visitors on a public name can hold every upstream socket and starve the TVs that actually live here.
pub(crate) const MAX_IN_FLIGHT: usize = 16;
/// Request bodies accepted at once. Separate from `MAX_IN_FLIGHT`: a slow upload must not hold an upstream slot,
/// but buffering bodies before admission without another global bound can exceed the container's memory limit.
/// Twice the upstream cap leaves room for ordinary bodyless requests while every upstream slot is busy.
pub(crate) const MAX_BODY_IN_FLIGHT: usize = MAX_IN_FLIGHT * 2;
/// atlas's `/recommend` takes the household's library, owned titles and candidates, up to 5,000, 10,000 and 2,000
/// of them (den-atlas `recommend.rs` `MAX_LIBRARY`…), which is ~2 MiB with TMDB hints. The 256 KiB every other
/// relayed body gets refused a library of ~1,300 titles. These bodies get their own cap and their own few slots,
/// so the larger allowance never multiplies across `MAX_BODY_IN_FLIGHT`.
pub(crate) const RECOMMEND_BODY_BYTES: usize = 4 * 1024 * 1024;
pub(crate) const RECOMMEND_BODIES_IN_FLIGHT: usize = 2;
/// A guest overlay may carry the host install and personal sealed configs. Bound the complete envelope.
pub(crate) const GUEST_BODY_BYTES: usize = 32 * 1024;

/// Whether a relayed path is atlas's `/recommend` (an install's config may sit between the prefix and it).
pub(crate) fn is_recommend(path: &str) -> bool {
    path.starts_with("/atlas/") && path.trim_end_matches('/').ends_with("/recommend")
}
/// Media fetches per address per minute, counted apart from the JSON above.
///
/// One playback is many requests, not one: a video element opens a range, seeks, and opens another. Charging
/// those against a page's allowance would spend it on a single trailer and refuse the page around it.
const MEDIA_PER_WINDOW: u32 = 600;
/// Calls per address per minute to atlas's tuning playground (`/atlas/playground…`), counted apart from the
/// relay budget above and in its place, so tuning never spends a visitor's browsing allowance and browsing never
/// spends tuning's.
///
/// A tuned row is computed per request and never cached: ~7 ms and ~14 KB at the defaults, up to ~50 ms and
/// ~0.7 MB at the knobs' limits. At the relay's 120 a minute one address could pull ~84 MB a minute of the
/// household's upload through it; at 30 it is ~21 MB. The page ranks only when a person presses Rank or picks an
/// anchor, so 30 — one every two seconds — is more than a person tuning by hand asks for. Members get no larger
/// one: the page sends no membership header, so there would be nothing to earn it with.
pub(crate) const PLAYGROUND_PER_WINDOW: u32 = 30;
/// Playground calls in flight at once, across everyone, inside `MAX_IN_FLIGHT`. However many addresses call it,
/// the other twelve relay slots stay for the web app. Four covers a person clicking anchors faster than the
/// answers come back, and a second person tuning at the same time.
pub(crate) const PLAYGROUND_IN_FLIGHT: usize = 4;
/// What a caller refused a playground slot is told to wait: an answer takes tens of milliseconds, so a slot is
/// back well within it.
const PLAYGROUND_BUSY_RETRY_MS: u64 = 1_000;
/// How long a request waits for one of those slots before giving up, so a queue can't grow without bound.
const SLOT_WAIT: Duration = Duration::from_secs(5);
const FAILED_SESSION_CLEANUP_TIMEOUT: Duration = Duration::from_secs(3);
/// Distinct `ipv4Hint` addresses one member's rate-limit bucket (an IPv6 /64) may have the media listener opened
/// for within `MEMBER_HINT_TTL_MS`. A household's few devices, and a carrier that moves them now and then, fit well
/// inside it; a page cycling through made-up addresses does not.
pub(crate) const MEMBER_HINTS: usize = 4;
const MEMBER_HINT_TTL_MS: u64 = 60 * 60 * 1000;
const REEL_HINT_BUCKETS: usize = 1024;

/// Edge-owned transport selection for Reel's signed direct-media capabilities. It deliberately lives below
/// the existing Reel mount so the browser needs no new origin or credential for the control call.
pub const REEL_TRANSPORT: &str = "/reel/transport";
/// The old endpoint remains a thin response adapter while already-loaded pages age out.
pub const REEL_ACTIVATE: &str = "/reel/activate";
pub(crate) const REEL_TRANSPORT_BYTES: usize = 4 * 1024;
const REEL_TRANSPORT_PER_WINDOW: u32 = 120;
const REEL_VALIDATE_TIMEOUT: Duration = Duration::from_secs(2);
const REEL_LEASE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReelTransportRequest {
    capability: String,
    ipv4_hint: Option<String>,
    #[serde(default)]
    no_hint: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LegacyReelActivation {
    media: String,
    ipv4_hint: Option<String>,
    #[serde(default)]
    no_hint: bool,
}

/// Where `path_and_query` goes when it is under one of `relays`: that addon's LAN origin with the rest of it.
pub fn target(relays: &[(String, String)], path_and_query: &str) -> Option<String> {
    relays.iter().find_map(|(prefix, origin)| {
        let rest = path_and_query.strip_prefix(prefix.as_str())?;
        // den-remux and the combined Den addon own their mounts in Hearth's HTTP API as well as in the web relay.
        // The older individual addons are mounted only by den-edge and therefore have their relay prefix stripped.
        let keep_prefix = matches!(prefix.as_str(), "/remux" | "/den");
        match rest.chars().next() {
            None if keep_prefix => Some(format!("{origin}{prefix}/")),
            None => Some(format!("{origin}/")),
            Some('/') if keep_prefix => Some(format!("{origin}{prefix}{rest}")),
            Some('/') => Some(format!("{origin}{rest}")),
            Some('?') if keep_prefix => Some(format!("{origin}{prefix}/{rest}")),
            Some('?') => Some(format!("{origin}/{rest}")),
            _ => None,
        }
    })
}

/// The den-remux routes this relay passes: its control JSON, and `/speed` — random bytes a player away from home times
/// its link by before it starts a session, so the first session it asks for already fits. Never its video.
///
/// `/remux/grant` is this server's own: a player whose session is already open asks for the media listener to be
/// opened again for the address it now comes from (`relay_with`).
fn remux_control(path: &str) -> bool {
    matches!(path, "/remux/health" | "/remux/session" | "/remux/releases" | "/remux/speed" | GRANT)
        || subtitle_resync_route(path).is_some()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SubtitleResyncRoute {
    Align,
    Staged,
}

/// Only the alignment control and its bounded text result cross this origin, never session media/playlists.
fn subtitle_resync_route(path: &str) -> Option<SubtitleResyncRoute> {
    let (root, leaf) = path.rsplit_once('/')?;
    signed_session_root(&format!("{root}/master.m3u8"))?;
    if leaf == "subtitle-resync" {
        return Some(SubtitleResyncRoute::Align);
    }
    let rendition = leaf.strip_prefix("sub")?.strip_suffix(".aligned.vtt")?;
    let number = rendition.parse::<u32>().ok()?;
    (number < 8 && number.to_string() == rendition).then_some(SubtitleResyncRoute::Staged)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SubtitleResyncRequest {
    rendition: u32,
    audio_track: u32,
    #[serde(default)]
    check_only: bool,
}

fn subtitle_resync_answer(
    body: &[u8],
    control: &str,
    asked: &SubtitleResyncRequest,
) -> Option<serde_json::Value> {
    let answer: serde_json::Value = serde_json::from_slice(body).ok()?;
    if asked.check_only {
        if answer.get("source")?.as_str()? != "opensubtitles" {
            return None;
        }
        return Some(serde_json::json!({
            "supported": answer.get("supported")?.as_bool()?,
            "hashMatch": answer.get("hashMatch")?.as_bool()?,
            "source": "opensubtitles",
        }));
    }
    let root = control.strip_suffix("/subtitle-resync")?;
    let expected = format!("{root}/sub{}.aligned.vtt", asked.rendition);
    if answer.get("url")?.as_str()? != expected {
        return None;
    }
    Some(serde_json::json!({
        "url": expected,
        "offsetMs": answer.get("offsetMs")?.as_i64()?,
        "viaSparse": answer.get("viaSparse")?.as_bool()?,
    }))
}

/// Where a player asks den-remux to find an episode's intro and credits with its own scout install.
/// A member's or a LAN player's call only: it is not in `remux_control`, so a guest's grant never reaches it.
const SEGMENT_SCAN: &str = "/remux/segments/scan";

/// Where a player re-asserts the public media grant for a session it already has, from whatever address it has now:
/// `{"playlist": "/remux/s/<sid>/<sig>/master.m3u8"}`, plus `ipv4Hint`/`noHint`/`wideListener` as a session start
/// takes them.
///
/// The grant is made for the address a session started from, and kept by the listener while that session is live.
/// A viewer whose address changes mid-film (Wi-Fi to mobile, or a carrier that moves it) arrives from one the listener
/// does not know, and its next segment is dropped as a stranger's. The session's signed playlist is what proves the
/// caller holds it: den-remux is asked for it (`HEAD`) and only a live session's answer (200) opens the listener. The
/// caller passes the same membership or guest gate as a session start, and a guest's addresses are counted the same.
const GRANT: &str = "/remux/grant";

/// Most bytes a relayed `/remux/speed` asks den-remux for: what the web app times a link over. Every byte leaves over
/// the home upload, so nobody gets more through here.
pub(crate) const SPEED_MAX_BYTES: u64 = 2 * 1024 * 1024;

/// A `/remux/speed` target with its `bytes` held to SPEED_MAX_BYTES and nothing else in its query; `None` for a count
/// that isn't one.
fn speed_target(target: &str) -> Option<String> {
    let mut url = url::Url::parse(target).ok()?;
    let named = url.query_pairs().find(|(k, _)| k == "bytes").map(|(_, v)| v.parse::<u64>());
    let bytes = match named {
        None => SPEED_MAX_BYTES,
        Some(Ok(n)) => n.min(SPEED_MAX_BYTES),
        Some(Err(_)) => return None,
    };
    url.set_query(Some(&format!("bytes={bytes}")));
    Some(url.to_string())
}

fn signed_session_root(playlist: &str) -> Option<&str> {
    let root = playlist.strip_suffix("/master.m3u8")?;
    let mut pieces = root.strip_prefix("/remux/s/")?.split('/');
    let safe = |piece: &str| {
        piece.len() == 22 && piece.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    };
    if !pieces.next().is_some_and(safe) || !pieces.next().is_some_and(safe) || pieces.next().is_some() {
        return None;
    }
    Some(root)
}

fn session_end_url(target: &str, body: &[u8]) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    let playlist = value.get("playlist")?.as_str()?;
    let root = signed_session_root(playlist)?;
    let mut url = url::Url::parse(target).ok()?;
    url.set_path(root);
    url.set_query(None);
    Some(url.to_string())
}

fn neutral_remote_session(body: &[u8]) -> Option<()> {
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    let delivery = value.pointer("/delivery/url")?.as_str()?;
    (value.get("availability")?.as_str()? == "ready"
        && value.pointer("/delivery/kind")?.as_str()? == "remote"
        && signed_session_root(delivery).is_some())
    .then_some(())
}

async fn discard_failed_public_session(state: &AppState, target: &str, body: &[u8], rid: &str) {
    let Some(url) = session_end_url(target, body) else { return };
    let Ok(request) = axum::http::Request::builder()
        .method(Method::DELETE)
        .uri(url)
        .header("x-request-id", rid)
        .body(Full::new(Bytes::new()))
    else {
        return;
    };
    let _ = tokio::time::timeout(FAILED_SESSION_CLEANUP_TIMEOUT, state.relay_client.request(request)).await;
}

/// Guest trailer streams that may run at once. Small on purpose: the household's upload is what a
/// stranger's stream spends, and the TVs in the house are on the other side of it.
pub(crate) const GUEST_MEDIA_STREAMS: usize = 3;
/// Upstream media responses and their downstream bodies, across members and guests. Sixteen allows the six-core
/// origin and a high uplink to stay busy without letting credentials create unbounded sockets and Hyper buffers.
pub(crate) const MEDIA_STREAMS: usize = 16;
/// Members may occupy at most this share of `MEDIA_STREAMS`; four total slots remain reachable by guests. Guest
/// viewer admission is separately and more tightly bounded by `GUEST_MEDIA_STREAMS`.
pub(crate) const MEMBER_MEDIA_STREAMS: usize = 12;
/// How long an admitted session stands with no request before its slot comes back. Long enough to
/// cover the gap between segments — a player fetches one every few seconds and pauses between them —
/// and short enough that a closed tab does not hold a slot for long.
const LEASE_IDLE_MS: u64 = 30_000;
/// What a refused guest is told to wait. A slot frees when someone stops watching, not on a timer, so
/// this is a polite interval rather than a promise.
const MEDIA_BUSY_RETRY_MS: u64 = 30_000;
/// A proxied media source or receiver silent this long is abandoned so it cannot pin one of the finite upstream
/// sockets forever. Test values stay short enough to prove permit recovery without slowing the suite.
const MEDIA_IDLE: Duration = if cfg!(test) { Duration::from_millis(100) } else { Duration::from_secs(30) };
const MEDIA_LIFETIME: Duration =
    if cfg!(test) { Duration::from_millis(250) } else { Duration::from_secs(2 * 60 * 60) };

/// One admitted trailer session.
///
/// Admission is decided once — at the master playlist, or at a first `/play` for a video with nothing
/// open — and everything that follows rides on it. A guest's lease shares one of `guest_media_slots`
/// with every body it is streaming; the slot comes back once the lease has idled out and none of those
/// bodies has sent a frame for as long. Held by the lease alone, a trailer streaming past the idle time
/// outlived it; held by the bodies until they ended, a paused progressive trailer, a phone gone off
/// Wi-Fi or a stalled addon kept a slot for as long as its connection stayed open.
pub struct Lease {
    until: u64,
    slot: Option<Arc<Slot>>,
    /// The verified credential that opened a member lease. A digest keeps the proof itself out of process
    /// metadata; guest leases have no identity and continue to be shared by address.
    member: Option<MemberLease>,
}

struct MemberLease {
    library: Box<str>,
    claim: [u8; 32],
}

/// A guest's slot, shared by its lease and every body the lease admitted.
pub(crate) struct Slot {
    /// Taken out when the lease ends. A body still open then streams on, but no longer holds a slot.
    permit: Mutex<Option<tokio::sync::OwnedSemaphorePermit>>,
    /// When a body of this lease last sent a frame.
    sent: std::sync::atomic::AtomicU64,
}

impl Lease {
    /// No request, and no frame from a body of this lease, for the idle time.
    fn over(&self, now: u64) -> bool {
        self.until <= now
            && self.slot.as_ref().is_none_or(|slot| {
                slot.sent.load(std::sync::atomic::Ordering::Relaxed).saturating_add(LEASE_IDLE_MS) <= now
            })
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        if let Some(slot) = &self.slot {
            crate::lock(&slot.permit).take();
        }
    }
}

fn claim_digest(claim: &str) -> [u8; 32] {
    Sha256::digest(claim.as_bytes()).into()
}

/// A changed member proof or a retired library must not leave the credential's fast media path alive. Bodies
/// already in flight keep their bounded response permits, but the next request proves the new authority.
pub(crate) fn invalidate_member_media_leases(state: &AppState, library: &str) {
    let mut leases = crate::lock(&state.media_leases);
    state.media_member_generation.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    leases.retain(|_, lease| lease.member.as_ref().is_none_or(|member| member.library.as_ref() != library));
}

/// What admission decided.
enum Admitted {
    /// Play on. A guest's bytes count against the guest ceiling, and its body keeps `slot` while it sends.
    Yes { slot: Option<Arc<Slot>> },
    /// Every guest slot is taken.
    Busy,
    /// Today's guest allowance is gone.
    Spent,
}

/// The membership this request claims, if any: `<id>:<member-proof>` as the app sends it.
fn member_claim(req: &Request) -> Option<String> {
    req.headers().get(crate::library::MEMBER_HEADER).and_then(|v| v.to_str().ok()).map(str::to_owned).or_else(
        || {
            matches!(
                req.uri().path(),
                "/den/configure" | "/den/configure/" | "/den/config-key" | "/den/validate"
            )
            .then(|| crate::grants::member_configure_claim(req))
            .flatten()
        },
    )
}

fn playback_request_id(body: &[u8]) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    let request = value.get("requestId")?.as_str()?;
    (!request.is_empty()
        && request.len() <= 128
        && request.bytes().all(|byte| byte.is_ascii_graphic() && byte != b','))
    .then(|| request.to_owned())
}

/// The video a request is for, when it names one.
///
/// A master (`/hls/<id>.m3u8`) and a file (`/play/<id>.mp4`) do; a segment does not — its own URL is
/// carried in the query, and the id never appears. Only `native_master` asks any more: a lease is
/// kept by address now, so nothing else needs to know which trailer a request belongs to.
fn media_video(path: &str) -> Option<&str> {
    let rest = path.strip_prefix("/reel/")?;
    let (kind, file) = rest.rsplit_once('/')?;
    if !kind.ends_with("hls") && !kind.ends_with("play") {
        return None;
    }
    file.rsplit_once('.').map(|(id, _)| id).filter(|id| !id.is_empty())
}

/// Let this request in, or say why not.
///
/// A lease belongs to an ADDRESS, not to a video. A household member is admitted free; a guest takes
/// one viewer slot and must be inside the day's allowance, and everything that address asks for afterwards
/// — the next slide's trailer, every segment, every range — takes that lease over rather than opening another
/// viewer. Individual upstream responses still meet the larger total media cap: bounded sockets take precedence
/// over accepting unlimited overlapping ranges from an already admitted viewer.
///
/// Keyed per video, as it first was, one viewer on Home held two slots at once: the slide playing
/// now and the one before it, still idling out with no bytes flowing — Home changes slide every
/// fifteen seconds against a thirty-second idle lease. Three of those refused a third viewer while
/// the box was carrying barely one stream. The cap is meant to bound concurrent viewers, and a
/// billboard is one viewer however many trailers it opens.
///
/// Members and guests are held apart, so a visitor on the household's own network cannot ride the
/// lease a member opened. A member lease remembers a digest of the exact verified claim; only that claim can
/// take its fast path. A changed or forged claim is proved before it can select member admission, and on
/// failure joins the address's guest lease and spends its guest budget.
async fn admit(state: &AppState, claim: Option<&str>, bucket: &str) -> Admitted {
    let now = (state.clock)();
    let side = |member: bool| format!("{bucket}|{}", if member { "member" } else { "guest" });
    let asked = claim.map(claim_digest);
    {
        let mut leases = crate::lock(&state.media_leases);
        leases.retain(|_, lease| !lease.over(now));
        let lease = if claim.is_none() {
            leases.get_mut(&side(false))
        } else {
            leases.get_mut(&side(true)).filter(|lease| {
                lease
                    .member
                    .as_ref()
                    .zip(asked.as_ref())
                    .is_some_and(|(member, asked)| crate::handler::constant_time_eq(&member.claim, asked))
            })
        };
        if let Some(lease) = lease {
            lease.until = now + LEASE_IDLE_MS;
            return Admitted::Yes { slot: lease.slot.clone() };
        }
    }
    #[cfg(test)]
    let gate = { crate::lock(&state.media_admission_gate).clone() };
    #[cfg(test)]
    if let Some(gate) = gate {
        gate.wait().await;
    }
    // Nothing open for this address: this is a session starting, and the only place membership is normally
    // asked. If authority changes while the asynchronous check is running, ask again before publishing a
    // reusable lease. The invalidator and this insertion use the same mutex, so neither can slip past the
    // other.
    loop {
        let generation = state.media_member_generation.load(std::sync::atomic::Ordering::Relaxed);
        let member = crate::library::is_household_member(state, claim).await;
        if !member {
            break;
        }
        let now = (state.clock)();
        let mut leases = crate::lock(&state.media_leases);
        if generation != state.media_member_generation.load(std::sync::atomic::Ordering::Relaxed) {
            drop(leases);
            continue;
        }
        let claim = claim.expect("a proved member has a claim");
        let library = claim.split_once(':').expect("a proved member claim names its library").0.into();
        leases.insert(
            side(true),
            Lease {
                until: now + LEASE_IDLE_MS,
                slot: None,
                member: Some(MemberLease {
                    library,
                    claim: asked.expect("a proved member claim has a digest"),
                }),
            },
        );
        return Admitted::Yes { slot: None };
    }

    // A nonempty claim could not select the guest lease until it had failed authentication. Once it has,
    // preserve the address-sharing behavior of an ordinary guest instead of taking a second slot or refusing
    // its segments.
    let now = (state.clock)();
    {
        let mut leases = crate::lock(&state.media_leases);
        leases.retain(|_, lease| !lease.over(now));
        if let Some(lease) = leases.get_mut(&side(false)) {
            lease.until = now + LEASE_IDLE_MS;
            return Admitted::Yes { slot: lease.slot.clone() };
        }
    }
    if !media_allowance_left(state) {
        return Admitted::Spent;
    }
    let slot = match Arc::clone(&state.guest_media_slots).try_acquire_owned() {
        Ok(permit) => Arc::new(Slot { permit: Mutex::new(Some(permit)), sent: 0.into() }),
        Err(_) => return Admitted::Busy,
    };
    // Authentication and permit acquisition are asynchronous, so another request for this address can publish
    // while they run. Join that winner instead of replacing it: every response must update the slot the live lease
    // owns, and the unused contender permit returns when `slot` is dropped here.
    let now = (state.clock)();
    let mut leases = crate::lock(&state.media_leases);
    leases.retain(|_, lease| !lease.over(now));
    if let Some(lease) = leases.get_mut(&side(false)) {
        lease.until = now + LEASE_IDLE_MS;
        return Admitted::Yes { slot: lease.slot.clone() };
    }
    leases.insert(
        side(false),
        Lease { until: now + LEASE_IDLE_MS, slot: Some(Arc::clone(&slot)), member: None },
    );
    Admitted::Yes { slot: Some(slot) }
}

/// Is there anything left of today's guest allowance (env `MEDIA_DAILY_MAX_BYTES`)?
///
/// Read at admission only. A stream that has started is never cut off part-way: the ceiling decides
/// whether a new trailer may begin, not whether one already playing may finish.
fn media_allowance_left(state: &AppState) -> bool {
    let Some(max) = state.media_daily_max else { return true };
    let day = (state.clock)() / 86_400_000;
    let mut spent = crate::lock(&state.media_spent);
    if spent.0 != day {
        *spent = (day, 0);
    }
    if spent.1 >= max {
        // Once for the day, not once per refusal: a ceiling that announced itself only as a 503 to
        // whoever asked next is a drain nobody sees until someone complains.
        if spent.1 == max {
            spent.1 = max + 1;
            eprintln!(
                "media: guest trailer allowance of {max} bytes spent — guests fall back to YouTube's embed until UTC midnight. Members are unaffected."
            );
        }
        return false;
    }
    true
}

pub async fn relay(
    state: &Arc<AppState>,
    req: Request,
    target: String,
    rid: &str,
    face: crate::handler::Face,
) -> Response {
    relay_with(state, req, target, rid, face, None).await
}

/// A grant guest's call, already authenticated (`guest`).
struct Guest {
    gid: String,
    /// The host's real install segment for the addon this call reaches; `None` for a `/remux` control call.
    segment: Option<String>,
    /// The grant's escrowed installs, which a `/remux/session` body is translated to.
    installs: std::collections::BTreeMap<String, String>,
    /// Whether the answer names the install and so must come back with `~<gid>` in its place.
    scrub: bool,
    /// A manifest, which loses the host's install id and the name of their debrid service.
    manifest: bool,
    /// This route uses the guest's own combined-Den config, never one of the host's escrowed installs.
    personal_den: bool,
    /// This request is the stable guest Hearth overlay. Edge builds its bounded internal envelope exclusively from
    /// this authenticated grant; the browser can neither name nor replace any host install inside it.
    overlay: bool,
    /// This is the authenticated, real Hearth configure document. Its short-lived credential stays HttpOnly.
    configure: bool,
}

impl Guest {
    fn remux(&self) -> bool {
        self.segment.is_none() && !self.personal_den
    }

    /// Whether `answer` rewrites an answer with these headers, which then has to be collected whole: JSON from an
    /// addon whose answers name the install. Everything else a guest is answered goes through as it came.
    fn rewrites(&self, headers: &axum::http::HeaderMap) -> bool {
        let content_type = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok());
        self.configure && content_type.is_some_and(|t| t.starts_with("text/html"))
            || (self.segment.is_some() || self.overlay)
                && (self.scrub || self.manifest)
                && content_type.is_some_and(|t| t.contains("json"))
    }

    fn collected_limit(&self) -> usize {
        if self.configure {
            256 * 1024
        } else if self.manifest {
            MANIFEST_MAX_BYTES
        } else {
            MAX_ANSWER_BYTES
        }
    }

    fn collected_multiplier(&self) -> usize {
        if self.manifest {
            8
        } else {
            2
        }
    }

    /// An answer as the guest may see it, or `None` when it cannot be made so (an encoding this cannot read).
    fn answer(&self, headers: &axum::http::HeaderMap, body: &Bytes) -> Option<Bytes> {
        if self.configure && self.rewrites(headers) {
            return guest_configure_page(body, &format!("/den/~{}", self.gid));
        }
        if !self.rewrites(headers) {
            return Some(body.clone());
        }
        if body.is_empty() {
            return Some(body.clone());
        }
        if headers.get(header::CONTENT_ENCODING).is_some_and(|e| e != "identity") {
            return None;
        }
        let text = std::str::from_utf8(body).ok()?;
        let scrubbed = self.scrub.then(|| {
            let replacement = format!("~{}", self.gid);
            let mut value = text.to_owned();
            if let Some(segment) = &self.segment {
                value = value.replace(segment, &replacement);
            }
            for segment in self.installs.values() {
                value = value.replace(segment, &replacement);
            }
            if self.overlay {
                value = value.replace("/den/_sidecar/", &format!("/den/~{}/_sidecar/", self.gid));
            }
            value
        });
        if !self.manifest {
            return Some(scrubbed.map_or_else(|| body.clone(), Bytes::from));
        }
        let mut value: serde_json::Value = serde_json::from_str(scrubbed.as_deref().unwrap_or(text)).ok()?;
        crate::grants::strip_manifest(&mut value);
        serde_json::to_vec(&value).ok().map(Bytes::from)
    }
}

pub(crate) const DEN_GUEST_CONTEXT_MARKER: &str = "/*__DEN_HEARTH_GUEST_CONTEXT_V1__*/ null";

/// Supply Hearth's explicit guest-configuration bridge. Hearth owns the form, validation, sealing, save flow and
/// displayed URL; Edge contributes only the stable virtual base and an HttpOnly-authenticated save URL. A missing
/// or duplicated versioned marker fails closed instead of falling back to Hearth's credential-bearing install URL.
fn guest_configure_page(body: &Bytes, base: &str) -> Option<Bytes> {
    let page = std::str::from_utf8(body).ok()?;
    if page.matches(DEN_GUEST_CONTEXT_MARKER).count() != 1 {
        return None;
    }
    let context = serde_json::to_string(&serde_json::json!({
        "v": 2,
        "base": base,
        "saveUrl": format!("{base}/config"),
    }))
    .ok()?;
    Some(Bytes::from(page.replacen(DEN_GUEST_CONTEXT_MARKER, &context, 1)))
}

/// A guest's call to a grant's addon (`/<addon>/~<gid>/…`) or to the `/remux` control plane with `x-den-grant`,
/// or the request handed back when it is neither.
///
/// The grant is the whole gate: it is looked up after the address budget (a forged header must meet a budget
/// before it can make anything read a file) and before anything a member would pass, and a guest is never
/// treated as a member — whatever `x-den-library-member` it sends is not read.
pub async fn guest(
    state: &Arc<AppState>,
    req: Request,
    rid: &str,
    face: crate::handler::Face,
) -> Result<Response, Box<Request>> {
    let path = req.uri().path().to_owned();
    let parsed = crate::grants::parse_guest_path(&path);
    let remux = path.starts_with("/remux/") && req.headers().contains_key(crate::grants::HEADER);
    if parsed.is_none() && !remux {
        return Err(Box::new(req));
    }
    // Every refusal is the same 404 to the caller, so a prober learns nothing; the request log alone names the
    // check (`why=`).
    let not_found = |why| with_why(json(StatusCode::NOT_FOUND, "not_found"), why);
    let ip = crate::handler::client_ip(state, &req);
    if let Some(wait) =
        crate::link::throttled_per_minute(state, &format!("relay-guest-gate:{ip}"), MEMBER_PER_WINDOW)
    {
        return Ok(limited(wait));
    }
    let path_gid = match &parsed {
        Some(Ok(p)) => Some(p.gid.as_str()),
        Some(Err(())) => return Ok(not_found("bad_path")),
        None => None,
    };
    let configure_route = parsed.as_ref().is_some_and(|parsed| {
        parsed.as_ref().is_ok_and(|p| {
            p.addon == "den"
                && matches!(
                    p.rest.as_str(),
                    "/configure" | "/configure/" | "/config-key" | "/validate" | "/config"
                )
        })
    });
    let claim = if configure_route {
        crate::grants::configure_claim(&req)
    } else {
        req.headers().get(crate::grants::HEADER).and_then(|v| v.to_str().ok()).map(str::to_owned)
    };
    let mut live = match crate::grants::authenticate(state, claim.as_deref(), path_gid).await {
        Ok(live) => live,
        Err(crate::grants::Denied::NotFound) => {
            return Ok(not_found(if claim.is_none() { "no_claim" } else { "bad_claim" }))
        }
        Err(crate::grants::Denied::Expired(at)) => {
            return Ok(crate::handler::json_reply(
                StatusCode::GONE,
                &serde_json::json!({ "error": "grant_expired", "expiredAt": at }),
            ))
        }
    };
    // `validate` maintains this invariant on every normal write. Enforce it again at the capability boundary so a
    // stale or malformed stored key can enter neither a Remux rewrite nor the private Edge -> Hearth envelope.
    live.installs.retain(|addon, _| live.addons.iter().any(|shared| shared == addon));
    if let Some(wait) =
        crate::link::throttled_per_minute(state, &format!("relay-grant:{}", live.gid), GRANT_PER_WINDOW)
    {
        return Ok(limited(wait));
    }
    if parsed
        .as_ref()
        .is_some_and(|parsed| parsed.as_ref().is_ok_and(|p| p.addon == "den" && p.rest == "/config"))
    {
        if req.method() != Method::PUT {
            return Ok(json(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed"));
        }
        return Ok(crate::grants::den_install(state, req, claim).await);
    }
    let query = req.uri().query().map(str::to_owned);
    let (target, guest) = match parsed {
        Some(Ok(p)) => {
            let personal_den = p.addon == "den";
            // The retired exchange is unavailable through grant paths as well as the direct relay.
            if personal_den && p.rest == "/migrate" {
                return Ok(not_found("not_allowed"));
            }
            if personal_den && !state.den_playback_enabled {
                return Ok(not_found("den_off"));
            }
            let bare_den = personal_den
                && matches!(p.rest.as_str(), "/configure" | "/configure/" | "/config-key" | "/validate");
            let segment = if personal_den {
                if bare_den {
                    None
                } else {
                    live.den_install.clone()
                }
            } else {
                let shared = live.addons.iter().any(|a| a == p.addon);
                live.installs.get(p.addon).filter(|_| shared).cloned()
            };
            let overlay = personal_den && !bare_den;
            let host_scout = crate::grants::shares_install(&live.addons, &live.installs, "scout");
            let host_hearth = crate::grants::shares_install(&live.addons, &live.installs, "den");
            if segment.is_none() && !bare_den && !(overlay && (host_scout || host_hearth)) {
                return Ok(not_found("not_shared"));
            }
            // A path the streaming branch would take is refused whatever the allowlist says: a guest's bytes never
            // leave through `stream`, only through the session remux opens for it.
            if !crate::grants::allowed(p.addon, req.method(), &p.rest)
                || media(&path)
                || crate::grants::query_names(query.as_deref(), &["debug"])
            {
                return Ok(not_found("not_allowed"));
            }
            let real = if overlay {
                "/den/_guest".to_owned()
            } else {
                segment.as_ref().map_or_else(
                    || format!("/{}{}", p.addon, p.rest),
                    |segment| format!("/{}/{segment}{}", p.addon, p.rest),
                )
            };
            let real =
                if overlay { real } else { query.as_ref().map_or(real.clone(), |q| format!("{real}?{q}")) };
            let Some(target) = target(&state.relays, &real) else { return Ok(not_found("no_relay")) };
            let configure = personal_den && matches!(p.rest.as_str(), "/configure" | "/configure/");
            let guest = Guest {
                gid: live.gid,
                scrub: personal_den || p.addon != "atlas",
                manifest: p.rest == "/manifest.json",
                segment,
                personal_den,
                overlay,
                configure,
                installs: live.installs,
            };
            (target, guest)
        }
        _ => {
            // Without the shared secret remux would count a guest's sessions as the host's own, and unless
            // strangers cannot start libraries a grant is not a gate at all (`relay_with` asks the same of members).
            let control = remux_control(&path);
            if state.remux_edge_secret.is_none()
                || !control
                || !crate::grants::libraries_are_members_only(state)
            {
                return Ok(not_found("remux_closed"));
            }
            // An install of the guest's own in the query would bypass the body rewrite below.
            if crate::grants::query_names(query.as_deref(), &["scout", "subtitles"]) {
                return Ok(bad_request("guest_install_in_query"));
            }
            let pq = req.uri().path_and_query().map_or(path.clone(), |pq| pq.as_str().to_owned());
            let Some(target) = target(&state.relays, &pq) else { return Ok(not_found("no_relay")) };
            let guest = Guest {
                gid: live.gid,
                segment: None,
                installs: live.installs,
                scrub: false,
                manifest: false,
                personal_den: false,
                overlay: false,
                configure: false,
            };
            (target, guest)
        }
    };
    Ok(relay_with(state, req, target, rid, face, Some(guest)).await)
}

/// `/remux/session` and `/remux/releases` name the guest's installs as `<origin>/<addon>/~<gid>` — the same shape
/// the web app sends for a real one, with the grant in the segment's place. Each is translated to the host's real
/// install at the relay table's own origin, so the guest never sees it and never chooses where remux fetches from.
/// A host on Den Hearth shares one combined install, which the web app names in either field as `<origin>/den/~<gid>`
/// (its own Hearth install's shape), and which leaves as the host's real `den` install. Anything else in either field
/// is refused.
fn remux_body(relays: &[(String, String)], guest: &Guest, body: &[u8]) -> Option<Bytes> {
    let mut value: serde_json::Value = serde_json::from_slice(body).ok()?;
    let fields = value.as_object_mut()?;
    for addon in ["scout", "subtitles"] {
        let Some(field) = fields.get_mut(addon).filter(|f| !f.is_null()) else { continue };
        let given = field.as_str()?;
        let real = real_install(relays, guest, addon, given)
            .or_else(|| real_install(relays, guest, "den", given))?;
        *field = serde_json::Value::String(real);
    }
    serde_json::to_vec(&value).ok().map(Bytes::from)
}

/// The closed Edge -> Hearth guest-overlay envelope. Every credential comes from the authenticated grant record;
/// the public request contributes only its method, route, query and bounded operation body. Keeping credentials out
/// of the target URL also keeps them out of ordinary proxy/request logs.
fn guest_overlay_body(
    guest: &Guest,
    method: &Method,
    path: &str,
    query: Option<&str>,
    body: &[u8],
) -> Option<Bytes> {
    if !guest.overlay {
        return None;
    }
    let prefix = format!("/den/~{}", guest.gid);
    let rest = path.strip_prefix(&prefix)?;
    if rest.is_empty() || !rest.starts_with('/') {
        return None;
    }

    let mut host = serde_json::Map::new();
    for (stored, wire) in [("den", "den"), ("scout", "scout"), ("subtitles", "subs"), ("reel", "reel")] {
        if let Some(segment) = guest.installs.get(stored) {
            host.insert(wire.into(), serde_json::Value::String(segment.clone()));
        }
    }
    let mut request = serde_json::Map::from_iter([
        ("method".into(), serde_json::Value::String(method.as_str().to_owned())),
        ("path".into(), serde_json::Value::String(rest.to_owned())),
    ]);
    if let Some(query) = query.filter(|query| !query.is_empty()) {
        request.insert("query".into(), serde_json::Value::String(query.to_owned()));
    }
    let activity_overlay_route = matches!(
        crate::handler::den_activity_route(path),
        Some("/den/:config/activity/settings" | "/den/:config/activity/events")
    );
    let jobs_resolve_route =
        crate::handler::den_jobs_route(path) == Some("/den/:config/jobs/targets/resolve");
    let projection =
        if crate::handler::den_read_route(path).is_some() || activity_overlay_route || jobs_resolve_route {
            let (projection, operation) = read_projection_body(body)?;
            request.insert("body".into(), operation);
            Some(projection)
        } else {
            if !body.is_empty() {
                let original: serde_json::Value = serde_json::from_slice(body).ok()?;
                request.insert("body".into(), original);
            }
            None
        };
    let mut envelope = serde_json::Map::from_iter([
        ("host".into(), serde_json::Value::Object(host)),
        ("request".into(), serde_json::Value::Object(request)),
    ]);
    if let Some(personal) = &guest.segment {
        envelope.insert("personal".into(), serde_json::Value::String(personal.clone()));
    }
    if let Some(projection) = projection {
        envelope.insert("projectionContext".into(), projection);
    }
    let encoded = serde_json::to_vec(&serde_json::Value::Object(envelope)).ok()?;
    (encoded.len() <= GUEST_BODY_BYTES).then(|| Bytes::from(encoded))
}

/// The public operation carries profile facts beside, never inside, the addon request. Edge has already admitted
/// the household member or grant before this is called; Hearth performs the closed field and value validation when
/// it promotes this object to its private projection extension.
fn read_projection_body(body: &[u8]) -> Option<(serde_json::Value, serde_json::Value)> {
    let mut outer = serde_json::from_slice::<serde_json::Value>(body).ok()?.as_object()?.clone();
    if outer.len() != 2 {
        return None;
    }
    let projection = outer.remove("projectionContext")?;
    let request = outer.remove("request")?;
    (projection.is_object() && request.is_object()).then_some((projection, request))
}

/// A member uses the same Edge-authenticated Hearth overlay as a grant, but names only the combined-Den config
/// already present in this relayed route. No addon install, host credential, or target origin comes from the body.
fn member_read_overlay_body(method: &Method, path: &str, body: &[u8]) -> Option<Bytes> {
    let rest = path.strip_prefix("/den/")?;
    let (personal, operation) = rest.split_once('/')?;
    if personal.is_empty()
        || personal.contains('/')
        || !(operation.starts_with("read/") || operation == "jobs/targets/resolve")
    {
        return None;
    }
    let (projection, operation_body) = read_projection_body(body)?;
    let envelope = serde_json::json!({
        "personal": personal,
        "projectionContext": projection,
        "request": {
            "method": method.as_str(),
            "path": format!("/{operation}"),
            "body": operation_body
        }
    });
    let encoded = serde_json::to_vec(&envelope).ok()?;
    (encoded.len() <= GUEST_BODY_BYTES).then(|| Bytes::from(encoded))
}

fn is_visitor_profile_id(profile_id: &str) -> bool {
    profile_id.eq_ignore_ascii_case("visitor") || profile_id.starts_with("visitor:")
}

/// A household member's `/den/<config>/activity/{settings,events}` carries `{ projectionContext, request }`.
/// Validate the role and profile boundaries here, then forward the inner `request` directly to Hearth's
/// `/den/<config>/activity/{settings,events}` route (Hearth's `/den/_guest` overlay accepts `grant:` owners only).
fn unwrap_member_activity_body(path: &str, body: &[u8]) -> Result<Bytes, (StatusCode, &'static str)> {
    let rest = path.strip_prefix("/den/").ok_or((StatusCode::BAD_REQUEST, "activity_route"))?;
    let (config, operation) = rest.split_once('/').ok_or((StatusCode::BAD_REQUEST, "activity_route"))?;
    if config.is_empty() || config.contains('/') {
        return Err((StatusCode::BAD_REQUEST, "activity_route"));
    }
    let op = match operation {
        "activity/settings" => "settings",
        "activity/events" => "events",
        _ => return Err((StatusCode::BAD_REQUEST, "activity_route")),
    };
    let (projection, request) =
        read_projection_body(body).ok_or((StatusCode::BAD_REQUEST, "activity_envelope"))?;
    let ctx_profile = projection
        .get("profileId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or((StatusCode::BAD_REQUEST, "activity_profile"))?;
    let role = projection.get("role").and_then(|v| v.as_str());
    if role == Some("visitor") || is_visitor_profile_id(ctx_profile) {
        return Err((StatusCode::FORBIDDEN, "visitor_disallowed"));
    }
    let req_profile = request
        .get("profileId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or((StatusCode::BAD_REQUEST, "bad_profile_id"))?;
    if is_visitor_profile_id(req_profile) {
        return Err((StatusCode::FORBIDDEN, "visitor_disallowed"));
    }
    let cross_profile = req_profile != ctx_profile;
    match op {
        "settings" => {
            let is_mutation = request.get("addon").is_some()
                || request.get("scope").is_some()
                || request.get("enabled").is_some();
            let allowed = match role {
                Some("owner") => true,
                Some("adult") => !cross_profile,
                Some("kid") => !is_mutation && !cross_profile,
                Some(_) => false,
                None => !is_mutation && !cross_profile,
            };
            if !allowed {
                return Err((StatusCode::FORBIDDEN, "profile_forbidden"));
            }
        }
        "events" => {
            if cross_profile {
                return Err((StatusCode::FORBIDDEN, "profile_mismatch"));
            }
        }
        _ => return Err((StatusCode::BAD_REQUEST, "activity_route")),
    }
    let encoded = serde_json::to_vec(&request).map_err(|_| (StatusCode::BAD_REQUEST, "activity_envelope"))?;
    if encoded.len() > GUEST_BODY_BYTES {
        return Err((StatusCode::BAD_REQUEST, "activity_envelope"));
    }
    Ok(Bytes::from(encoded))
}

fn overlay_target(target: &str) -> Option<String> {
    let mut url = url::Url::parse(target).ok()?;
    url.set_path("/den/_guest");
    url.set_query(None);
    url.set_fragment(None);
    Some(url.to_string())
}

fn real_install(relays: &[(String, String)], guest: &Guest, addon: &str, given: &str) -> Option<String> {
    let url = url::Url::parse(given).ok()?;
    let plain = url.host_str().is_some()
        && matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none();
    let segments: Vec<&str> = url.path_segments()?.collect();
    let virtual_install = [addon.as_bytes().to_vec(), format!("~{}", guest.gid).into_bytes()];
    let named = matches!(segments.len(), 2 | 3)
        && segments.get(2).is_none_or(|last| last.is_empty())
        && segments
            .iter()
            .zip(&virtual_install)
            .all(|(s, want)| crate::grants::percent_decode(s).is_some_and(|got| got == *want));
    if !plain || !named {
        return None;
    }
    target(relays, &format!("/{addon}/{}", guest.installs.get(addon)?))
}

/// A download's cancel or reannounce (den-scout's `DELETE /p/<ticket>`): the one `DELETE` relayed, on a
/// play ticket and nothing else, with no query but `op=reannounce`. It reaches no route a `GET` could not, and scout
/// acts only on a torrent it added itself. The combined Den addon's tickets are `/den/p/<ticket>`, which Hearth hands
/// to the same Scout handler.
fn scout_cancel(path: &str, query: Option<&str>) -> bool {
    let ticket = path.strip_prefix("/scout/p/").or_else(|| path.strip_prefix("/den/p/")).unwrap_or_default();
    !ticket.is_empty()
        && ticket.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        && matches!(query, None | Some("op=reannounce"))
}

/// A configured Hearth manifest is inert: it describes capabilities but cannot mint an install, query an
/// indexer, or start playback. Let a TV validate the install URL before route discovery has found the LAN
/// listener. Hearth still validates the sealed config itself. Everything else under `/den` keeps the household
/// membership gate below.
fn den_install_manifest(method: &Method, path: &str) -> bool {
    matches!(*method, Method::GET | Method::HEAD)
        && path
            .strip_prefix("/den/")
            .and_then(|rest| rest.strip_suffix("/manifest.json"))
            .is_some_and(|config| !config.is_empty() && !config.contains('/'))
}

async fn relay_with(
    state: &Arc<AppState>,
    req: Request,
    target: String,
    rid: &str,
    face: crate::handler::Face,
    grant: Option<Guest>,
) -> Response {
    let started = tokio::time::Instant::now();
    let method = req.method().clone();
    let original_query = req.uri().query().map(str::to_owned);
    let playback_route = crate::handler::den_playback_route(req.uri().path());
    let playback = playback_route.is_some();
    let read_resource = crate::handler::den_read_route(req.uri().path()).is_some();
    let activity_route = crate::handler::den_activity_route(req.uri().path());
    let activity_probe = activity_route == Some("/den/:config/activity/capabilities");
    let activity_overlay =
        matches!(activity_route, Some("/den/:config/activity/settings" | "/den/:config/activity/events"));
    let activity = activity_probe || activity_overlay;
    let jobs_route = crate::handler::den_jobs_route(req.uri().path());
    let jobs = jobs_route.is_some();
    let jobs_resolve = jobs_route == Some("/den/:config/jobs/targets/resolve");
    let legacy_wanted = req
        .uri()
        .path()
        .strip_prefix("/den/")
        .and_then(|rest| rest.strip_suffix("/wanted"))
        .is_some_and(|cfg| !cfg.is_empty() && !cfg.contains('/'));
    let playback_probe = playback_route == Some("/den/:config/playback/capabilities");
    let playback_start = playback_route == Some("/den/:config/playback/sessions") && method == Method::POST;
    let playback_replace = playback_route == Some("/den/:config/playback/sessions/:id/:action")
        && req.uri().path().ends_with("/replace")
        && method == Method::POST;
    let playback_headers: Vec<_> = [
        "x-den-playback-sessions",
        "x-den-read-resources",
        "x-den-addon-activity",
        "x-den-library-wire",
        "x-den-client",
        "x-den-client-version",
        "x-den-client-generation",
        "x-den-interface-locale",
    ]
    .into_iter()
    .filter_map(|name| req.headers().get(name).cloned().map(|value| (name, value)))
    .collect();
    let receipt_end =
        playback_receipt_path(req.uri().path()) && matches!(method, Method::POST | Method::DELETE);
    let play_ticket = play_ticket_path(req.uri().path()) && matches!(method, Method::GET | Method::HEAD);
    let receipt_library = if playback_start && grant.is_none() {
        let claim = member_claim(&req);
        if crate::library::is_household_member(state, claim.as_deref()).await {
            claim.and_then(|claim| claim.split_once(':').map(|(library, _)| library.to_owned()))
        } else {
            None
        }
    } else {
        None
    };
    if (playback || playback_probe) && !state.den_playback_enabled {
        return json(StatusCode::NOT_FOUND, "not_found");
    }
    let cancel = method == Method::DELETE && scout_cancel(req.uri().path(), req.uri().query());
    let allowed_method = matches!(method, Method::GET | Method::HEAD | Method::POST)
        || (playback && method == Method::PUT)
        || cancel
        || receipt_end;
    if !allowed_method {
        return json(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed");
    }
    if (read_resource || activity_overlay) && method != Method::POST {
        return json(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed");
    }
    if activity_probe && !matches!(method, Method::GET | Method::HEAD) {
        return json(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed");
    }
    // On the public web name, Scout and the combined Den addon answer only to a device that holds a household
    // library here. A grant guest has already passed its separate authentication above and skips this gate.
    //
    // Not about bandwidth: the addons' `/configure` and `/config-key` are reachable through this relay, and
    // Scout still takes an unsealed config — so a stranger could mint an install carrying their own
    // debrid key, and the indexer scraping that install causes would leave from this house's address.
    // What that costs is the address itself: indexers rate-limit and blocklist by IP, and the household
    // is what gets blocked. It is also the reason the public `d-scout` name sits behind Access.
    //
    // A refusal is the 404 an unknown route gets, so the gate never advertises what it is hiding. The
    // LAN and tailnet faces are untouched. The hosted TV face is public like Web: its app reaches these routes
    // through den-edge and must prove the same household membership before it can spend the home's address.
    let remux = req.uri().path().starts_with("/remux/");
    let subtitle_resync = subtitle_resync_route(req.uri().path());
    if subtitle_resync.is_some_and(|route| {
        req.uri().query().is_some()
            || match route {
                SubtitleResyncRoute::Align => method != Method::POST,
                SubtitleResyncRoute::Staged => method != Method::GET,
            }
    }) {
        return json(StatusCode::NOT_FOUND, "not_found");
    }
    let scan = grant.is_none() && method == Method::POST && req.uri().path() == SEGMENT_SCAN;
    if remux && !remux_control(req.uri().path()) && !scan {
        return json(StatusCode::NOT_FOUND, "not_found");
    }
    let speed = req.uri().path() == "/remux/speed";
    let target = if speed { speed_target(&target) } else { Some(target) };
    let Some(target) = target else { return bad_request("speed_target") };
    // A guest has been through its grant already (`guest`) and is never a member, so none of this is asked of it.
    // `/scout` and `/den` themselves (including a query) belong to those addons too.
    let scout = req.uri().path() == "/scout" || req.uri().path().starts_with("/scout/");
    let den = req.uri().path() == "/den" || req.uri().path().starts_with("/den/");
    let member_only = grant.is_none()
        && matches!(face, crate::handler::Face::Web | crate::handler::Face::Tv)
        && (scout || den || remux)
        && !den_install_manifest(&method, req.uri().path())
        && !receipt_end
        && !play_ticket;
    if member_only {
        let ip = crate::handler::client_ip(state, &req);
        // A forged member header must meet an address budget before it can make the library store load anything.
        if let Some(wait) =
            crate::link::throttled_per_minute(state, &format!("relay-member-gate:{ip}"), MEMBER_PER_WINDOW)
        {
            return limited(wait);
        }
        // Membership is only a meaningful public gate when strangers cannot create a library for themselves.
        if (remux || den) && !state.new_libraries.gates_households() {
            return json(StatusCode::NOT_FOUND, "not_found");
        }
        let claim = member_claim(&req);
        if !crate::library::is_household_member(state, claim.as_deref()).await {
            return json(StatusCode::NOT_FOUND, "not_found");
        }
    }
    if let Some(route) = jobs_route {
        let valid_method = match route {
            "/den/:config/jobs" => matches!(method, Method::GET | Method::HEAD | Method::POST),
            "/den/:config/jobs/targets/resolve" => method == Method::POST,
            _ => matches!(method, Method::GET | Method::HEAD),
        };
        if !valid_method {
            return json(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed");
        }
        // A guest without their own personal Den install may not read or mutate the host's download jobs.
        if grant.as_ref().is_some_and(|guest| guest.segment.is_none()) {
            return json(StatusCode::FORBIDDEN, "jobs_personal_install_required");
        }
        let gate_route =
            if jobs_resolve { crate::JobsGateRoute::TargetResolve } else { crate::JobsGateRoute::Jobs };
        if let Some(gated) =
            crate::jobs_gate_response(state, req.headers(), gate_route, method == Method::POST)
        {
            return gated;
        }
    }
    if (legacy_wanted && method == Method::POST) || cancel {
        if let Some(gated) =
            crate::jobs_gate_response(state, req.headers(), crate::JobsGateRoute::LegacyQueue, true)
        {
            return gated;
        }
    }
    let playback_owner = (playback || read_resource || activity || jobs).then(|| {
        grant.as_ref().map_or_else(
            || {
                member_claim(&req)
                    .and_then(|claim| {
                        claim.split_once(':').map(|(library, _)| format!("household:{library}"))
                    })
                    .unwrap_or_else(|| "edge:lan".to_owned())
            },
            |guest| format!("grant:{}", guest.gid),
        )
    });
    let playback_grants = playback.then(|| {
        let delivery =
            if matches!(face, crate::handler::Face::Web | crate::handler::Face::Tv) || grant.is_some() {
                "deliver_remote"
            } else {
                "deliver_lan"
            };
        format!("close,{delivery},prepare,renew,replace,retry,select_tracks,start")
    });
    // The visitor's budget is spent first, and only an address past it is asked whether it is a member and has
    // the larger one. That order is deliberate: checking membership first would let a forged member header make
    // every relayed request do a library lookup, which is the work this limit exists to protect.
    let address = crate::handler::client_addr(state, &req);
    let ip = crate::handler::client_ip(state, &req);
    if !may_relay_reel_media(face, req.uri().path(), req.uri().query()) {
        return json(StatusCode::NOT_FOUND, "not_found");
    }
    // A trailer's bytes come through here or not at all. On the public name a browser cannot reach reel
    // directly — its only https address there is the tailnet's, which does not resolve for anyone off it — so
    // the video has to be served from this origin. Streamed rather than collected, and on its own budget.
    if media(req.uri().path()) && !native_master(req.uri().path(), req.uri().query()) {
        if let Some(wait) =
            crate::link::throttled_per_minute(state, &format!("relay-media:{ip}"), MEDIA_PER_WINDOW)
        {
            return limited(wait);
        }
        // Read here rather than inside `admit`: an async fn holding a `&Request` is not `Send`, and
        // this one is awaited inside the handler.
        let claim = if grant.is_some() { None } else { member_claim(&req) };
        let total = match Arc::clone(&state.media_slots).try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => {
                state.metrics.media_refused("total");
                return crate::handler::retry_after(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &error("media_busy"),
                    MEDIA_BUSY_RETRY_MS,
                );
            }
        };
        return match admit(state, claim.as_deref(), &ip).await {
            Admitted::Yes { slot } => {
                let member = if slot.is_none() {
                    match Arc::clone(&state.member_media_slots).try_acquire_owned() {
                        Ok(permit) => Some(permit),
                        Err(_) => {
                            state.metrics.media_refused("member");
                            return crate::handler::retry_after(
                                StatusCode::SERVICE_UNAVAILABLE,
                                &error("media_busy"),
                                MEDIA_BUSY_RETRY_MS,
                            );
                        }
                    }
                } else {
                    None
                };
                let permits = MediaPermits {
                    _admission: state.metrics.media_admitted(member.is_some()),
                    _total: total,
                    _member: member,
                };
                stream(state, req, target, rid, slot, permits).await
            }
            // Said at the start of a trailer, where the page can turn it into YouTube's embed. Never
            // part-way through one: that would be a stall, and a player would simply keep asking.
            Admitted::Busy => {
                state.metrics.media_refused("guest");
                crate::handler::retry_after(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &error("media_busy"),
                    MEDIA_BUSY_RETRY_MS,
                )
            }
            Admitted::Spent => {
                state.metrics.media_refused("daily");
                crate::handler::retry_after(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &error("media_daily_spent"),
                    MEDIA_BUSY_RETRY_MS,
                )
            }
        };
    }
    // A grant's calls are counted against the grant (`guest`), not against the address they come from, so a
    // household's guests do not share one budget.
    let playground = playground(req.uri().path());
    let visitor_wait = if grant.is_some() {
        None
    } else if playground {
        if let Some(wait) =
            crate::link::throttled_per_minute(state, &format!("relay-playground:{ip}"), PLAYGROUND_PER_WINDOW)
        {
            return limited(wait);
        }
        None
    } else {
        crate::link::throttled_per_minute(state, &format!("relay:{ip}"), GUEST_PER_WINDOW)
    };
    if let Some(visitor_wait) = visitor_wait {
        let member = member_claim(&req);
        if !crate::library::is_household_member(state, member.as_deref()).await {
            return limited(visitor_wait);
        }
        if let Some(wait) =
            crate::link::throttled_per_minute(state, &format!("relay-member:{ip}"), MEMBER_PER_WINDOW)
        {
            return limited(wait);
        }
    }
    // Taken before a relay slot and without waiting, so playground calls never queue for more than their share.
    let _playground_slot = if playground {
        match Arc::clone(&state.playground_slots).try_acquire_owned() {
            Ok(permit) => Some(permit),
            Err(_) => {
                return crate::handler::retry_after(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &error("playground_busy"),
                    PLAYGROUND_BUSY_RETRY_MS,
                )
            }
        }
    } else {
        None
    };
    // A guest's session gets the public listener as a member's does, but only on the public name, where a member's
    // does too.
    let guest_remux = face == crate::handler::Face::Web && grant.as_ref().is_some_and(Guest::remux);
    let guest_playback = face == crate::handler::Face::Web
        && playback
        && grant.as_ref().is_some_and(|guest| guest.personal_den);
    let guest_configure = grant.as_ref().is_some_and(|guest| guest.configure);
    // A grant asked again for an open session opens the listener as a start does, and goes through the same checks.
    let regrant = req.uri().path() == GRANT;
    let public_session = (member_only || guest_remux)
        && (req.uri().path() == "/remux/session" || regrant)
        && method == Method::POST;
    let public_playback = playback && (member_only || guest_playback);
    let public_playback_listener = public_playback && (playback_start || playback_replace);
    if regrant && !public_session {
        return json(StatusCode::NOT_FOUND, "not_found");
    }
    if (playback || playback_probe || read_resource || activity || jobs || subtitle_resync.is_some())
        && state.remux_edge_secret.is_none()
    {
        return json(StatusCode::NOT_FOUND, "not_found");
    }
    // A guest's play refused at its start, counted by code on `/metrics`.
    let guest_refused = |code: &'static str| {
        if guest_remux && public_session {
            state.metrics.record_guest_play_refused(code);
        }
    };
    let content_type = req.headers().get(header::CONTENT_TYPE).cloned();
    if (public_session || public_playback_listener)
        && (state.public_media_base.is_none() || state.public_media_socket.is_none() || address.is_none())
    {
        guest_refused("public_media_unavailable");
        return json(StatusCode::SERVICE_UNAVAILABLE, "public_media_unavailable");
    }
    // An answer that has to be rewritten cannot be read compressed, so a guest's is asked for as it is.
    let identity = playback
        || playback_probe
        || read_resource
        || activity
        || jobs
        || subtitle_resync.is_some()
        || guest_configure
        || grant.as_ref().is_some_and(|g| g.scrub || g.manifest);
    let conditions: Vec<_> = [header::IF_NONE_MATCH, header::IF_MODIFIED_SINCE, header::ACCEPT_ENCODING]
        .into_iter()
        .filter(|name| {
            !(playback || playback_probe || read_resource || activity || jobs || subtitle_resync.is_some())
                || *name == header::ACCEPT_ENCODING
        })
        .filter(|name| !(identity && *name == header::ACCEPT_ENCODING))
        .filter_map(|name| req.headers().get(&name).cloned().map(|value| (name, value)))
        .collect();
    let control = req.uri().path().to_owned();
    // The addon's bare name, for this relay's own error log (`log_relay_error`) — never the install segment
    // `control` itself may carry.
    let upstream = service_name(&control).to_owned();
    // A viewer's stream list may be answered early (scout's `X-Den-Early-Answer`). Forwarded to scout only (its own
    // install, or Hearth's combined one), and only as the one value it understands; scout sends such a list
    // `no-store`, which the relay passes through.
    let early_answer = matches!(upstream.as_str(), "scout" | "den")
        && req.headers().get(EARLY_ANSWER).is_some_and(|v| v == "1");
    // Read before an upstream slot is taken, and within `TIMEOUT`: a slow upload must not hold the addons' slots.
    // It takes its own admission slot first, so arbitrarily many callers cannot each buffer 256 KiB outside every
    // global cap and exceed this container's memory limit.
    let body_slot = Arc::clone(&state.relay_body_slots).try_acquire_owned();
    let body_slot = match body_slot {
        Ok(permit) => permit,
        Err(_) => {
            guest_refused("relay_busy");
            return crate::handler::retry_after(
                StatusCode::SERVICE_UNAVAILABLE,
                &error("relay_busy"),
                SLOT_WAIT.as_millis() as u64,
            );
        }
    };
    let recommend = is_recommend(&control);
    let recommend_slot = if recommend {
        match Arc::clone(&state.recommend_body_slots).try_acquire_owned() {
            Ok(permit) => Some(permit),
            Err(_) => {
                guest_refused("relay_busy");
                return crate::handler::retry_after(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &error("relay_busy"),
                    SLOT_WAIT.as_millis() as u64,
                );
            }
        }
    } else {
        None
    };
    let limit = if receipt_end || subtitle_resync == Some(SubtitleResyncRoute::Align) {
        1024
    } else if subtitle_resync == Some(SubtitleResyncRoute::Staged) {
        0
    } else if playback {
        16 * 1024
    } else if recommend {
        RECOMMEND_BODY_BYTES
    } else {
        MAX_BODY_BYTES
    };
    let body = match tokio::time::timeout(TIMEOUT, axum::body::to_bytes(req.into_body(), limit)).await {
        Ok(Ok(body)) => body,
        Ok(Err(_)) => return json(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large"),
        Err(_) => return json(StatusCode::REQUEST_TIMEOUT, "request_timeout"),
    };
    drop(body_slot);
    drop(recommend_slot);
    let resync_request = if subtitle_resync == Some(SubtitleResyncRoute::Align) {
        match serde_json::from_slice::<SubtitleResyncRequest>(&body) {
            Ok(asked) if asked.rendition < 8 && asked.audio_track <= 4095 => Some(asked),
            _ => return json(StatusCode::BAD_REQUEST, "invalid_selection"),
        }
    } else {
        None
    };
    // Asked before an upstream slot is taken: on the day's first ranking this waits on TMDB.
    let body = if recommend && method == Method::POST {
        crate::billboard::with_tmdb_lists(state, body).await
    } else {
        body
    };
    // Held until this answer is done with, so the cap counts what is actually in flight upstream.
    let slot = tokio::time::timeout(SLOT_WAIT, Arc::clone(&state.relay_slots).acquire_owned()).await;
    let slot = match slot {
        Ok(Ok(permit)) => permit,
        // Every slot is taken: the wait it just spent is also how long the next caller should give it.
        _ => {
            guest_refused("relay_busy");
            return crate::handler::retry_after(
                StatusCode::SERVICE_UNAVAILABLE,
                &error("relay_busy"),
                SLOT_WAIT.as_millis() as u64,
            );
        }
    };
    let body = match &grant {
        Some(g)
            if g.remux()
                && method == Method::POST
                && control != "/remux/health"
                && subtitle_resync.is_none() =>
        {
            match remux_body(&state.relays, g, &body) {
                Some(rewritten) => rewritten,
                None => return bad_request("guest_install_body"),
            }
        }
        _ => body,
    };
    // The page's report of its own IPv4 address is for this server alone: remux never sees it.
    let (body, hint, no_hint) = if public_session || public_playback_listener {
        match take_hint(body) {
            Some(taken) => taken,
            None => return bad_request("ipv4_hint_body"),
        }
    } else {
        (body, None, false)
    };
    // A member whose page got nothing from a listener opened for its observed address asks again with `wideListener`:
    // the address Cloudflare reports is not always the one its media fetch comes from (iCloud Private Relay, a carrier
    // NAT with an address per destination), and the exact-address grant then drops every packet of that fetch. It is
    // taken out of the body here, so neither remux nor Hearth sees a field it would refuse. A guest is never given the
    // wide scope, so a guest's ask is taken out and ignored.
    let (body, wide_asked) = if public_session || public_playback {
        match take_wide_listener(body) {
            Some(taken) => taken,
            None => return bad_request("wide_listener_body"),
        }
    } else {
        (body, false)
    };
    let unreached = wide_asked && grant.is_none();
    // Preserve the caller's receiver intent at this outer boundary: a remote receiver needs a wide listener, while
    // an in-page player starts with the observed browser address. Hearth still receives no authority from this field.
    let cast = (public_session || public_playback)
        && serde_json::from_slice::<serde_json::Value>(&body)
            .ok()
            .and_then(|value| value.get("player").and_then(serde_json::Value::as_str).map(str::to_owned))
            .is_some_and(|player| player == "cast");
    // The media base is IPv4 only, so a visitor seen over IPv6 plays from an IPv4 address this server never sees.
    // Its page may say which (`ipv4Hint`), and then the listener opens for that one address rather than wide. The
    // observed address always wins: a visitor seen over IPv4 is opened for that, whatever its page says. A Cast
    // receiver fetches from its own address, which the page cannot know.
    //
    // The page looks its address up only when asked to, so a visitor seen over IPv4 — most of them — never makes
    // that third-party request: an IPv6 visitor that said neither `ipv4Hint` nor `noHint` is sent back for one
    // before anything reaches remux or the listener.
    if (public_session || public_playback_listener)
        && !cast
        && hint.is_none()
        && !no_hint
        && address.is_some_and(|a| a.is_ipv6())
    {
        state.metrics.record_public_media_hint_wanted(if guest_remux { "guest" } else { "member" });
        return json(StatusCode::PRECONDITION_REQUIRED, "ipv4_hint_wanted");
    }
    let hinted = match ((public_session || public_playback_listener) && !cast && !unreached, address, hint) {
        (true, Some(source), Some(hint)) if source.is_ipv6() => match hint_address(&hint) {
            Ok(v4) => Some(std::net::IpAddr::V4(v4)),
            Err(reason) => {
                state.metrics.record_public_media_hint_rejected(reason);
                None
            }
        },
        _ => None,
    };
    if let (true, Some(g), Some(source)) = (public_session || public_playback_listener, &grant, address) {
        // The wide scope opens the listener to more than the guest's own address, and a guest is never given it:
        // an IPv6 guest without a usable hint, or a Cast guest, is turned away rather than let in to everyone. Nor
        // may one grant open sources without end by changing address, observed or hinted. The media base is an IPv4
        // literal, so the exact-address grant can only name an IPv4 address; a Cast receiver fetches from its own
        // address, which only the wide scope admits. Each gets its own code, so the page can say which limit it
        // met and the log line shows it.
        if cast {
            guest_refused("public_media_cast");
            return json(StatusCode::SERVICE_UNAVAILABLE, "public_media_cast");
        }
        if let Some(hinted) = hinted {
            if !state.grants.allow_source(&g.gid, hinted, state.now()) {
                state.metrics.record_public_media_hint_rejected("limit");
                guest_refused("hint_limit");
                return json(StatusCode::TOO_MANY_REQUESTS, "hint_limit");
            }
        } else if source.is_ipv6() {
            guest_refused("public_media_ipv6");
            return json(StatusCode::SERVICE_UNAVAILABLE, "public_media_ipv6");
        } else if !state.grants.allow_source(&g.gid, source, state.now()) {
            guest_refused("too_many_sources");
            return json(StatusCode::TOO_MANY_REQUESTS, "too_many_sources");
        }
    }
    if let (true, None, Some(hinted)) = (public_session || public_playback_listener, &grant, hinted) {
        // A member is never refused the wide scope, so a hint only narrows its grant; but a hint is whatever the page
        // says, so one member's addresses are still counted, as a guest's are.
        if !allow_member_hint(state, &ip, hinted) {
            state.metrics.record_public_media_hint_rejected("limit");
            return json(StatusCode::TOO_MANY_REQUESTS, "hint_limit");
        }
    }
    // Neutral creation/replacement has no legacy two-phase finalizer. Prove the remote listener before asking
    // Hearth to mutate the session, so a listener refusal cannot strand an opaque outcome the client never received.
    let preopened_listener = if public_playback_listener {
        let (Some(socket), Some(address)) = (&state.public_media_socket, address) else {
            return json(StatusCode::SERVICE_UNAVAILABLE, "public_media_unavailable");
        };
        let asked = if hinted.is_some() { "hint" } else { listener_scope(cast, unreached, address) };
        if !heard(
            state,
            open_public_listener(socket, hinted.unwrap_or(address), asked.starts_with("wide:")).await,
        ) {
            guest_refused("public_listener_unavailable");
            return crate::handler::retry_after(
                StatusCode::SERVICE_UNAVAILABLE,
                &error("public_listener_unavailable"),
                1_000,
            );
        }
        Some(asked)
    } else {
        None
    };
    // Nothing of the browser's goes along but what the addon reads: not its cookies, which carry its Access
    // session, nor anything Cloudflare added. Its validators do, so a revalidation is the addon's 304 rather
    // than the whole answer again, and the encodings it takes, so a large file (atlas's labels) arrives gzipped
    // and within `MAX_ANSWER_BYTES`.
    // This request's id goes with it. The addon logs one line per request and so does this server; without a
    // shared id the two are impossible to put side by side afterwards, which is exactly when you want to.
    // What den-remux is asked: for a grant, whether the named session is live — its signed playlist, which only the
    // session's holder can name, and which counts as the session being used.
    let overlay = grant.as_ref().is_some_and(|guest| guest.overlay);
    let member_read_overlay = (read_resource || jobs_resolve) && grant.is_none();
    let member_activity = activity_overlay && grant.is_none();
    let (method, target, body) = if overlay {
        let Some(body) = grant
            .as_ref()
            .and_then(|guest| guest_overlay_body(guest, &method, &control, original_query.as_deref(), &body))
        else {
            return bad_request("guest_overlay_envelope");
        };
        (Method::POST, target, body)
    } else if member_read_overlay {
        let Some(body) = member_read_overlay_body(&method, &control, &body) else {
            return bad_request("read_overlay_envelope");
        };
        let Some(target) = overlay_target(&target) else {
            return bad_request("read_overlay_target");
        };
        (Method::POST, target, body)
    } else if member_activity {
        match unwrap_member_activity_body(&control, &body) {
            Ok(unwrapped) => (Method::POST, target, unwrapped),
            Err((status, error)) => return json(status, error),
        }
    } else if regrant {
        match session_end_url(&target, &body) {
            Some(root) => (Method::HEAD, format!("{root}/master.m3u8"), Bytes::new()),
            None => return bad_request("regrant_session"),
        }
    } else {
        (method, target, body)
    };
    let receipt_request_id = playback_request_id(&body);
    let receipt = if let Some(library) = receipt_library.as_deref() {
        match crate::playback_receipts::authorize(
            state,
            library,
            receipt_request_id.as_deref().unwrap_or(rid),
        )
        .await
        {
            Ok(receipt) => receipt,
            Err(error) => {
                eprintln!("playback receipt authorization: {error}");
                None
            }
        }
    } else {
        None
    };
    let opened = if regrant { StatusCode::OK } else { StatusCode::CREATED };
    // A public session's successful answer must be collected so the listener can be opened and the JSON amended.
    // Reserve that bounded work before den-remux is asked to create anything; refusing afterwards could strand a
    // live session whose signed playlist we never retained well enough to end.
    let session_operation = public_session || public_playback;
    let mut session_charge = if session_operation {
        match Arc::clone(&state.relay_collect_budget).try_acquire_many_owned(PUBLIC_SESSION_CHARGE_BYTES) {
            Ok(permit) => Some(CollectedCharge {
                _accounting: vec![state.metrics.byte_admitted(
                    crate::metrics::BytePool::RelayCollect,
                    permit.num_permits(),
                    false,
                )],
                permit,
            }),
            Err(_) => {
                state.metrics.byte_refused(crate::metrics::BytePool::RelayCollect);
                guest_refused("relay_busy");
                return crate::handler::retry_after(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &error("relay_busy"),
                    COLLECT_BUSY_RETRY_MS,
                );
            }
        }
    } else {
        None
    };
    let mut out = axum::http::Request::builder()
        .method(method)
        .uri(&target)
        .header(
            header::ACCEPT,
            if subtitle_resync == Some(SubtitleResyncRoute::Staged) {
                "text/vtt"
            } else if guest_configure {
                "text/html"
            } else {
                "application/json"
            },
        )
        .header("x-request-id", rid);
    if overlay || member_read_overlay || resync_request.is_some() {
        out = out.header(header::CONTENT_TYPE, "application/json");
    } else if let Some(content_type) = content_type.filter(|_| !playback_probe && !activity_probe) {
        out = out.header(header::CONTENT_TYPE, content_type);
    }
    if identity {
        out = out.header(header::ACCEPT_ENCODING, "identity");
    }
    if let Some(secret) = state.remux_edge_secret.as_deref().filter(|_| {
        playback
            || playback_probe
            || read_resource
            || activity
            || jobs
            || subtitle_resync.is_some()
            || grant.as_ref().is_some_and(|guest| guest.remux() || guest.overlay)
    }) {
        out = out.header("x-den-edge-secret", secret);
        if let Some(owner) = playback_owner.as_deref() {
            out = out.header("x-den-owner", owner);
        } else if let Some(g) = grant.as_ref() {
            out = out.header("x-den-owner", format!("grant:{}", g.gid));
        }
    }
    if let Some(grants) = playback_grants.as_deref() {
        out = out.header("x-den-playback-grants", grants);
    }
    // Hearth's neutral facade still uses this trusted Edge marker to admit the direct delivery path. It is
    // server-issued only for an authenticated public playback principal; LAN keeps its existing Remux-only route.
    if public_playback {
        out = out.header("x-den-managed-playback", "1");
    }
    for (name, value) in playback_headers {
        out = out.header(name, value);
    }
    if let Some(receipt) = receipt {
        out = out
            .header("x-den-receipt-library", receipt.library)
            .header("x-den-receipt-kid", receipt.kid)
            .header("x-den-receipt-public", receipt.public)
            .header("x-den-receipt-id", receipt.id)
            .header("x-den-receipt-token", receipt.token);
    }
    // Only den-remux consumes this for its per-viewer start budget. Do not broaden the visitor-address data
    // handed to unrelated addons merely because they share the relay implementation.
    if remux || public_playback {
        if let Some(address) = address {
            out = out.header("x-forwarded-for", address.to_string());
        }
        if public_session
            || public_playback
                && state.public_media_base.is_some()
                && state.public_media_socket.is_some()
                && address.is_some()
        {
            // Internal signal for remux's public-session gauge. It lets the root gate close while unrelated LAN
            // playback continues; the public listener still trusts only den-edge's root-owned Unix-socket call.
            out = out.header("x-den-public-session", "1");
        }
    }
    for (name, value) in conditions {
        out = out.header(name, value);
    }
    if early_answer {
        out = out.header(EARLY_ANSWER, "1");
    }
    let Ok(out) = out.body(Full::new(body)) else { return bad_request("upstream_request") };
    // One deadline for the head and the body: an addon that answered its head and then stalled held a relay slot
    // for as long as it stayed silent.
    // Hearth bounds alignment (including its queue) to 120 seconds; leave its answer time to reach Web.
    let deadline = tokio::time::Instant::now()
        + if playback || resync_request.is_some() { PLAYBACK_TIMEOUT } else { TIMEOUT };
    let answer = match tokio::time::timeout_at(deadline, state.relay_client.request(out)).await {
        Ok(Ok(answer)) => answer,
        Ok(Err(_)) => {
            log_relay_error("error", "addon_unreachable", &upstream, StatusCode::BAD_GATEWAY, started, rid);
            return json(StatusCode::BAD_GATEWAY, "addon_unreachable");
        }
        Err(_) => {
            log_relay_error("error", "addon_timeout", &upstream, StatusCode::GATEWAY_TIMEOUT, started, rid);
            return json(StatusCode::GATEWAY_TIMEOUT, "addon_timeout");
        }
    };
    let (parts, body) = answer.into_parts();
    if let Some(route) = subtitle_resync {
        // Never expose provider errors, redirects or upstream headers through this capability-bearing route.
        if parts.status != StatusCode::OK {
            let (status, code) = match parts.status {
                StatusCode::BAD_REQUEST => (StatusCode::BAD_REQUEST, "invalid_selection"),
                StatusCode::CONFLICT => (StatusCode::CONFLICT, "unsupported"),
                StatusCode::GONE => (StatusCode::GONE, "session_ended"),
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => {
                    (StatusCode::NOT_FOUND, "not_found")
                }
                _ => (StatusCode::BAD_GATEWAY, "alignment_failed"),
            };
            return json(status, code);
        }
        let limit = if route == SubtitleResyncRoute::Staged { 4 * 1024 * 1024 } else { 4096 };
        let (bytes, charge) = match collect_by(
            body,
            deadline,
            Some(&state.relay_collect_budget),
            1,
            limit,
            Some(&state.metrics),
        )
        .await
        {
            Ok(collected) => collected,
            Err((status, code)) => return json(status, code),
        };
        if let Some(asked) = resync_request {
            let Some(answer) = subtitle_resync_answer(&bytes, &control, &asked) else {
                return json(StatusCode::BAD_GATEWAY, "alignment_failed");
            };
            return json_reply(StatusCode::OK, &answer);
        }
        if !std::str::from_utf8(&bytes)
            .is_ok_and(|text| text.starts_with("WEBVTT\n") || text.starts_with("WEBVTT\r\n"))
        {
            return json(StatusCode::BAD_GATEWAY, "alignment_failed");
        }
        let mut response = Response::new(collected_body(bytes, charge));
        response
            .headers_mut()
            .insert(header::CONTENT_TYPE, axum::http::HeaderValue::from_static("text/vtt; charset=utf-8"));
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, axum::http::HeaderValue::from_static("no-store"));
        return response;
    }
    // An answer that says it is too large is refused whole, before any of it is passed on.
    if http_body::Body::size_hint(&body).lower() > MAX_ANSWER_BYTES as u64 {
        state.metrics.stream_terminated(
            crate::metrics::StreamClass::Addon,
            crate::metrics::StreamTermination::RouteLimit,
        );
        return json(StatusCode::BAD_GATEWAY, "addon_answer_unreadable");
    }
    // Only an answer something here reads or rewrites is collected whole. Every other one — most of them — is passed
    // on as it arrives: collected, sixteen slots' answers of up to eight megabytes each could be in memory at once.
    let rewrites = grant.as_ref().is_some_and(|g| g.rewrites(&parts.headers));
    let collect = (public_session && parts.status == opened)
        || (public_playback && parts.status.is_success())
        || rewrites;
    if !collect {
        let mut resp = answer_response(
            &parts,
            passed_body(
                body,
                deadline,
                ANSWER_IDLE,
                slot,
                Arc::clone(&state.metrics),
                parts.status,
                rid.to_owned(),
                upstream,
            ),
            public_session || playback || jobs || guest_configure || playground || speed,
            member_only || grant.is_some(),
            playback || guest_configure,
            None,
        );
        if play_ticket {
            forward_ticket_redirect(&parts, &mut resp);
        }
        return resp;
    }
    let (budget, multiplier, limit) = if session_operation {
        (None, 1, PUBLIC_SESSION_MAX_BYTES)
    } else if let Some(g) = grant.as_ref().filter(|_| rewrites) {
        (Some(&state.relay_collect_budget), g.collected_multiplier(), g.collected_limit())
    } else {
        (Some(&state.relay_collect_budget), 1, MAX_ANSWER_BYTES)
    };
    let (mut bytes, collected_charge) =
        match collect_by(body, deadline, budget, multiplier, limit, Some(&state.metrics)).await {
            Ok(collected) => collected,
            Err((StatusCode::SERVICE_UNAVAILABLE, code)) => {
                log_relay_error("refused", code, &upstream, StatusCode::SERVICE_UNAVAILABLE, started, rid);
                return crate::handler::retry_after(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &error(code),
                    COLLECT_BUSY_RETRY_MS,
                );
            }
            Err((status, code)) => return json(status, code),
        };
    let charge = if session_operation { session_charge.take() } else { collected_charge };
    if let Some(g) = &grant {
        // Whatever the addon says about the host's install goes back as the guest's own `~<gid>`.
        match g.answer(&parts.headers, &bytes) {
            Some(scrubbed) => bytes = scrubbed,
            None => return json(StatusCode::BAD_GATEWAY, "addon_answer_unreadable"),
        }
    }
    let mut scope = None;
    let playback_session =
        public_playback && parts.status.is_success() && neutral_remote_session(&bytes).is_some();
    if playback_session
        && (state.public_media_base.is_none() || state.public_media_socket.is_none() || address.is_none())
    {
        return json(StatusCode::BAD_GATEWAY, "source_unavailable");
    }
    if (public_session && parts.status == opened) || playback_session {
        if let (Some(base), Some(socket), Some(address)) =
            (&state.public_media_base, &state.public_media_socket, address)
        {
            let asked = if hinted.is_some() { "hint" } else { listener_scope(cast, unreached, address) };
            scope = Some(ListenerScope(asked));
            let wide = asked.starts_with("wide:");
            if preopened_listener == Some(asked)
                || heard(state, open_public_listener(socket, hinted.unwrap_or(address), wide).await)
            {
                let who = if guest_remux || guest_playback { "guest" } else { "member" };
                if hinted.is_some() {
                    state.metrics.record_public_media_hinted(who);
                } else if let Some(reason) = asked.strip_prefix("wide:") {
                    state.metrics.record_public_media_wide(reason, who);
                }
                if regrant {
                    let mut resp = Response::new(Body::empty());
                    *resp.status_mut() = StatusCode::NO_CONTENT;
                    resp.headers_mut()
                        .insert(header::CACHE_CONTROL, axum::http::HeaderValue::from_static("no-store"));
                    resp.extensions_mut().insert(ListenerScope(asked));
                    return resp;
                }
                // A fresh session, not a regrant of one already open: once per play, never per segment, and only
                // a guest's own, counted against their grant (`grants::record_start`).
                if guest_remux || guest_playback && playback_session {
                    if let Some(g) = &grant {
                        crate::grants::record_start(state, &g.gid).await;
                    }
                }
                if let Ok(mut value) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                    value["publicBase"] = serde_json::Value::String(base.clone());
                    if playback_session {
                        if let Some(relative) = value
                            .pointer("/delivery/url")
                            .and_then(serde_json::Value::as_str)
                            .map(str::to_owned)
                        {
                            value["delivery"]["url"] = serde_json::Value::String(format!("{base}{relative}"));
                        }
                    }
                    // Opened for the page's reported address: if it was wrong, the page asks again without it.
                    if hinted.is_some() {
                        value["hinted"] = serde_json::Value::Bool(true);
                    }
                    // Opened for the observed address alone: if nothing arrives, a member's page may ask once for
                    // the wide scope (`wideListener`). A guest is not told, as it would be refused it anyway.
                    if asked == "browser" && grant.is_none() {
                        value["narrow"] = serde_json::Value::Bool(true);
                    }
                    // Only to a client behind the home's own router. Anyone else — a remote member, an invited
                    // guest — cannot reach a private address, and would try it first on every play regardless.
                    if let Some(lan) = &state.lan_media_base {
                        if state.home_address.is_behind_home_router(base, address).await {
                            value["lanBase"] = serde_json::Value::String(lan.clone());
                        }
                    }
                    if let Some(cast_origin) = &state.cast_origin {
                        value["castOrigin"] = serde_json::Value::String(cast_origin.clone());
                    }
                    if let Ok(encoded) = serde_json::to_vec(&value) {
                        bytes = Bytes::from(encoded);
                    }
                }
            } else {
                // A session that plays on is never ended for this: only one this call just made.
                if !playback_session && !regrant {
                    discard_failed_public_session(state, &target, &bytes, rid).await;
                }
                guest_refused("public_listener_unavailable");
                let mut refused = crate::handler::retry_after(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &error("public_listener_unavailable"),
                    1_000,
                );
                refused.extensions_mut().insert(ListenerScope(asked));
                return refused;
            }
        }
    }
    drop(slot);
    let mut resp = answer_response(
        &parts,
        collected_body(bytes, charge),
        public_session || playback || jobs || guest_configure || playground || speed,
        member_only || grant.is_some(),
        playback || guest_configure,
        scope,
    );
    if play_ticket {
        forward_ticket_redirect(&parts, &mut resp);
    }
    resp
}

/// Hearth's play ticket, `/den/p/<ticket>`: the signed, short-lived URL a native player is handed for one release,
/// which Hearth answers with a redirect to the media. It mints no install and scrapes nothing — the release was
/// resolved when the ticket was issued — so it needs no household membership, and a player must not have to send
/// one: the redirect's target is the debrid's CDN, and a player replays non-credential headers to it.
fn play_ticket_path(path: &str) -> bool {
    path.strip_prefix("/den/p/").is_some_and(|ticket| {
        !ticket.is_empty()
            && ticket.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    })
}

/// A play ticket's redirect is its whole answer, so its `Location` crosses where no other upstream redirect may
/// (`answer_response`) — and only to an https target, never a plain address on this side of the relay.
fn forward_ticket_redirect(parts: &axum::http::response::Parts, resp: &mut Response) {
    if !parts.status.is_redirection() {
        return;
    }
    let Some(location) = parts.headers.get(header::LOCATION) else { return };
    let https = location
        .to_str()
        .ok()
        .and_then(|value| url::Url::parse(value).ok())
        .is_some_and(|url| url.scheme() == "https" && url.host_str().is_some());
    if https {
        resp.headers_mut().insert(header::LOCATION, location.clone());
    }
}

fn playback_receipt_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/den/_receipt/") else { return false };
    let token = rest.strip_suffix("/end").unwrap_or(rest);
    token.len() == 43
        && !token.contains('/')
        && token.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// The browser's answer: `body` with the addon's status and only those of its headers that may cross.
fn answer_response(
    parts: &axum::http::response::Parts,
    body: Body,
    no_store: bool,
    private_only: bool,
    playback: bool,
    scope: Option<ListenerScope>,
) -> Response {
    // Only the answer's cache policy, its validators and diagnostic fields cross this boundary. In particular
    // an upstream cannot set a cookie, redirect the browser, or grant another origin access.
    let mut resp = Response::new(body);
    *resp.status_mut() = parts.status;
    for name in [
        header::CONTENT_TYPE,
        header::CONTENT_ENCODING,
        header::CACHE_CONTROL,
        header::ETAG,
        header::LAST_MODIFIED,
        header::VARY,
        // An addon's own rate limit, which the browser can only honour if it is allowed to hear it. Without
        // this the page met a bare 429 and did what every client here does with one: came straight back.
        header::RETRY_AFTER,
        header::HeaderName::from_static("server-timing"),
        header::HeaderName::from_static("x-den-degraded"),
        // Atlas binds restricted discovery JSON to the exact policy that shaped it. Forward the proof so the web
        // client can reject an unrestricted or wrong-policy representation from any intervening cache.
        header::HeaderName::from_static("x-den-policy"),
        // What the answer is built from, so the deploy that changes it can purge Cloudflare's copy by name
        // (atlas's `atlas`). Cloudflare strips it before a browser sees the answer.
        header::HeaderName::from_static("cache-tag"),
        // How long Cloudflare alone may keep it, and hand it out while the addon cannot answer (atlas's dataset
        // answers). Dropped below wherever the answer may not be kept by a shared cache at all.
        crate::cache::CDN_CACHE_CONTROL,
    ] {
        if playback && matches!(name, header::ETAG | header::LAST_MODIFIED | header::VARY) {
            continue;
        }
        if let Some(value) = parts.headers.get(&name) {
            resp.headers_mut().insert(name, value.clone());
        }
    }
    // A tuned row answers one caller's knobs; atlas says `no-store`, and this holds to it whatever atlas says, so
    // no cache in front of this origin keeps one.
    if no_store {
        resp.headers_mut().insert(header::CACHE_CONTROL, axum::http::HeaderValue::from_static("no-store"));
    }
    // Cloudflare reads this header in place of `Cache-Control`, so an answer made private or `no-store` here must not
    // keep the addon's.
    if no_store || private_only {
        resp.headers_mut().remove(crate::cache::CDN_CACHE_CONTROL);
    }
    // Scout's answers are shared caching material on the LAN, where anyone may ask. On the web name only a member
    // is answered at all, so a shared cache in front of it — Cloudflare's — must not keep one to hand a stranger.
    // The browser keeps its own copy for as long as scout said.
    if private_only {
        if let Some(policy) = resp.headers().get(header::CACHE_CONTROL).map(private) {
            resp.headers_mut().insert(header::CACHE_CONTROL, policy);
        }
    }
    if let Some(scope) = scope {
        resp.extensions_mut().insert(scope);
    }
    resp
}

/// An addon's answer body, whole and within `MAX_ANSWER_BYTES`, by `deadline`; else the status and error to answer.
///
/// With a `budget`, every byte collected is charged to it `per_byte` times as it arrives, and the charge comes back
/// with the answer: once it has been sent, or dropped unsent. An answer the budget cannot take is a `503 relay_busy`.
async fn collect_by<B>(
    body: B,
    deadline: tokio::time::Instant,
    budget: Option<&Arc<tokio::sync::Semaphore>>,
    per_byte: usize,
    limit: usize,
    metrics: Option<&Arc<crate::metrics::Metrics>>,
) -> Result<(Bytes, Option<CollectedCharge>), (StatusCode, &'static str)>
where
    B: http_body::Body<Data = Bytes>,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>> + Send,
{
    let unreadable = || (StatusCode::BAD_GATEWAY, "addon_answer_unreadable");
    let collect = async {
        let mut body = std::pin::pin!(body);
        let declared = body.size_hint().exact().and_then(|n| usize::try_from(n).ok());
        if declared.is_some_and(|n| n > limit) {
            if let Some(metrics) = metrics {
                metrics.stream_terminated(
                    crate::metrics::StreamClass::Addon,
                    crate::metrics::StreamTermination::RouteLimit,
                );
            }
            return Err(unreadable());
        }
        let mut charge: Option<CollectedCharge> = None;
        let mut charged = 0;
        // Charge a declared answer before allocating it. An answer without an exact length reserves its full route
        // limit: incremental reservations let several chunked answers each occupy part of the budget and leave none
        // enough room to finish, after all of them have already consumed memory and upstream work.
        let mut charge_to = |len: usize| {
            let Some(budget) = budget.filter(|_| len > charged) else { return true };
            let Some(delta) = (len - charged).checked_mul(per_byte) else { return false };
            let taken =
                u32::try_from(delta).ok().and_then(|n| Arc::clone(budget).try_acquire_many_owned(n).ok());
            let Some(taken) = taken else {
                if let Some(metrics) = metrics {
                    metrics.byte_refused(crate::metrics::BytePool::RelayCollect);
                }
                return false;
            };
            let accounting = metrics
                .map(|metrics| metrics.byte_admitted(crate::metrics::BytePool::RelayCollect, delta, false));
            charged = len;
            match &mut charge {
                Some(charge) => {
                    charge.permit.merge(taken);
                    charge._accounting.extend(accounting);
                }
                None => {
                    charge =
                        Some(CollectedCharge { permit: taken, _accounting: accounting.into_iter().collect() })
                }
            }
            true
        };
        if !charge_to(declared.unwrap_or(limit)) {
            return Err((StatusCode::SERVICE_UNAVAILABLE, "relay_busy"));
        }
        let mut whole = Vec::with_capacity(declared.unwrap_or(0));
        while let Some(frame) = body.frame().await {
            let Ok(data) = frame.map_err(|_| unreadable())?.into_data() else { continue };
            let Some(next) = whole.len().checked_add(data.len()) else { return Err(unreadable()) };
            if next > limit {
                if let Some(metrics) = metrics {
                    metrics.stream_terminated(
                        crate::metrics::StreamClass::Addon,
                        crate::metrics::StreamTermination::RouteLimit,
                    );
                }
                return Err(unreadable());
            }
            if !charge_to(next) {
                return Err((StatusCode::SERVICE_UNAVAILABLE, "relay_busy"));
            }
            whole.extend_from_slice(&data);
        }
        Ok((Bytes::from(whole), charge))
    };
    match tokio::time::timeout_at(deadline, collect).await {
        Ok(collected) => collected,
        Err(_) => Err((StatusCode::GATEWAY_TIMEOUT, "addon_timeout")),
    }
}

struct ChargedBytes {
    bytes: Bytes,
    _charge: CollectedCharge,
}

struct CollectedCharge {
    permit: tokio::sync::OwnedSemaphorePermit,
    _accounting: Vec<crate::metrics::ByteAdmission>,
}

impl std::fmt::Debug for CollectedCharge {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("CollectedCharge").field("permits", &self.permit.num_permits()).finish()
    }
}

#[cfg(test)]
impl CollectedCharge {
    fn untracked(permit: tokio::sync::OwnedSemaphorePermit) -> Self {
        Self { permit, _accounting: Vec::new() }
    }
}

impl AsRef<[u8]> for ChargedBytes {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}

/// Keep the accounting permit inside the `Bytes` owner itself. The charge therefore follows every clone/slice into
/// Hyper's write buffers and cannot be released by a timer while the allocation is still resident.
fn collected_body(bytes: Bytes, charge: Option<CollectedCharge>) -> Body {
    match charge {
        Some(charge) => Body::from(Bytes::from_owner(ChargedBytes { bytes, _charge: charge })),
        None => Body::from(bytes),
    }
}

/// An addon's answer passed on to the browser through a one-frame channel, never whole in memory.
///
/// The pump owns the upstream body and relay permit. It drops both at the total deadline even when the downstream
/// has stopped polling, which a timer that only released the permit could not do. It reserves capacity before
/// reading upstream, so the channel holds at most one frame and the task never waits while retaining a second.
struct Passed {
    frames: tokio::sync::mpsc::Receiver<http_body::Frame<Bytes>>,
    terminal: Arc<Mutex<Option<&'static str>>>,
}

#[allow(clippy::too_many_arguments)]
fn passed_body<B>(
    mut body: B,
    deadline: tokio::time::Instant,
    idle: Duration,
    slot: tokio::sync::OwnedSemaphorePermit,
    metrics: Arc<crate::metrics::Metrics>,
    status: StatusCode,
    rid: String,
    upstream: String,
) -> Body
where
    B: http_body::Body<Data = Bytes> + Unpin + Send + 'static,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>> + Send,
{
    let (send, frames) = tokio::sync::mpsc::channel(1);
    let terminal = Arc::new(Mutex::new(None));
    let failed = Arc::clone(&terminal);
    tokio::spawn(async move {
        let _slot = slot;
        let _stream = metrics.stream_started(crate::metrics::StreamClass::Addon);
        let started = tokio::time::Instant::now();
        let mut sent = 0usize;
        loop {
            // Reserve downstream room before reading upstream. Thus a stopped browser leaves at most the one frame
            // already queued, rather than that frame plus another one waiting to be sent.
            let ready = tokio::select! {
                biased;
                _ = tokio::time::sleep_until(deadline) => {
                    let why = "past the deadline";
                    metrics.stream_terminated(
                        crate::metrics::StreamClass::Addon,
                        crate::metrics::StreamTermination::Lifetime,
                    );
                    log_relay_error("cutoff", "lifetime", &upstream, status, started, &rid);
                    *crate::lock(&failed) = Some(why);
                    break;
                }
                permit = send.reserve() => match permit {
                    Ok(permit) => permit,
                    Err(_) => {
                        metrics.stream_terminated(
                            crate::metrics::StreamClass::Addon,
                            crate::metrics::StreamTermination::ReceiverClosed,
                        );
                        break;
                    }
                },
            };
            let next = tokio::select! {
                biased;
                _ = tokio::time::sleep_until(deadline) => {
                    let why = "past the deadline";
                    metrics.stream_terminated(
                        crate::metrics::StreamClass::Addon,
                        crate::metrics::StreamTermination::Lifetime,
                    );
                    log_relay_error("cutoff", "lifetime", &upstream, status, started, &rid);
                    *crate::lock(&failed) = Some(why);
                    break;
                }
                _ = send.closed() => {
                    metrics.stream_terminated(
                        crate::metrics::StreamClass::Addon,
                        crate::metrics::StreamTermination::ReceiverClosed,
                    );
                    break;
                }
                next = tokio::time::timeout(idle, body.frame()) => next,
            };
            let frame = match next {
                Err(_) => {
                    let why = "the addon went silent";
                    metrics.stream_terminated(
                        crate::metrics::StreamClass::Addon,
                        crate::metrics::StreamTermination::SourceIdle,
                    );
                    log_relay_error("cutoff", "source_idle", &upstream, status, started, &rid);
                    *crate::lock(&failed) = Some(why);
                    break;
                }
                Ok(Some(Ok(frame))) => frame,
                Ok(Some(Err(_))) => {
                    metrics.stream_terminated(
                        crate::metrics::StreamClass::Addon,
                        crate::metrics::StreamTermination::UpstreamError,
                    );
                    log_relay_error("cutoff", "upstream_error", &upstream, status, started, &rid);
                    *crate::lock(&failed) = Some("the addon answer failed");
                    break;
                }
                Ok(None) => break,
            };
            sent = sent.saturating_add(frame.data_ref().map_or(0, Bytes::len));
            if sent > MAX_ANSWER_BYTES {
                metrics.stream_terminated(
                    crate::metrics::StreamClass::Addon,
                    crate::metrics::StreamTermination::RouteLimit,
                );
                let why = "larger than MAX_ANSWER_BYTES";
                log_relay_error("cutoff", "route_limit", &upstream, status, started, &rid);
                *crate::lock(&failed) = Some(why);
                break;
            }
            ready.send(
                frame.map_data(|bytes| metrics.stream_bytes(crate::metrics::StreamClass::Addon, bytes)),
            );
        }
    });
    Body::new(Passed { frames, terminal })
}

impl http_body::Body for Passed {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Result<http_body::Frame<Bytes>, axum::Error>>> {
        match self.frames.poll_recv(cx) {
            std::task::Poll::Ready(Some(frame)) => std::task::Poll::Ready(Some(Ok(frame))),
            std::task::Poll::Ready(None) => {
                let terminal = crate::lock(&self.terminal).take().map(axum::Error::new);
                std::task::Poll::Ready(terminal.map(Err))
            }
            std::task::Poll::Pending => std::task::Poll::Pending,
        }
    }

    fn is_end_stream(&self) -> bool {
        self.frames.is_closed() && self.frames.is_empty() && crate::lock(&self.terminal).is_none()
    }
}

struct MediaPassed {
    passed: Passed,
    state: Arc<AppState>,
    slot: Option<Arc<Slot>>,
}

impl http_body::Body for MediaPassed {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Result<http_body::Frame<Bytes>, axum::Error>>> {
        let polled = std::pin::Pin::new(&mut self.passed).poll_frame(cx);
        if let std::task::Poll::Ready(Some(Ok(frame))) = &polled {
            if let (Some(slot), Some(data)) = (&self.slot, frame.data_ref()) {
                let now = (self.state.clock)();
                slot.sent.store(now, std::sync::atomic::Ordering::Relaxed);
                let day = now / 86_400_000;
                let mut spent = crate::lock(&self.state.media_spent);
                if spent.0 != day {
                    *spent = (day, 0);
                }
                spent.1 = spent.1.saturating_add(data.len() as u64);
            }
        }
        polled
    }

    fn is_end_stream(&self) -> bool {
        self.passed.is_end_stream()
    }
}

/// Which listener grant a public session needs, as the request log names it: `browser` for the visitor's own
/// address, else the wide scope and why. The media base is an IPv4 literal. A visitor Cloudflare saw over IPv6
/// fetches it from an address this process never sees (dual-stack, NAT64, carrier NAT), so an exact-address grant
/// would drop its own session; a Cast receiver fetches from its own address. `unreached` is a member's page saying
/// a grant for its observed IPv4 address delivered nothing (`wideListener`): its media fetch comes from elsewhere.
fn listener_scope(cast: bool, unreached: bool, source: std::net::IpAddr) -> &'static str {
    if cast {
        "wide:cast"
    } else if source.is_ipv6() {
        "wide:ipv6"
    } else if unreached {
        "wide:unreached"
    } else {
        "browser"
    }
}

/// A public session or playback body without its `wideListener`, and whether it asked for the wide scope. A body that
/// is not a JSON object, or does not name it, is left as it is. `None` only if the body cannot be written back.
fn take_wide_listener(body: Bytes) -> Option<(Bytes, bool)> {
    let Ok(serde_json::Value::Object(mut fields)) = serde_json::from_slice(&body) else {
        return Some((body, false));
    };
    let Some(asked) = fields.remove("wideListener") else {
        return Some((body, false));
    };
    serde_json::to_vec(&fields).ok().map(|written| (Bytes::from(written), asked.as_bool() == Some(true)))
}

/// A session start's body without its `ipv4Hint` and `noHint`, the hint unless the page said `noHint`, and whether
/// it said `noHint` — which it does when a hinted session already failed to play, or its own lookup found nothing.
/// A body that is not a JSON object is left as it is, for remux to refuse. `None` only if the body cannot be
/// written back.
fn take_hint(body: Bytes) -> Option<(Bytes, Option<serde_json::Value>, bool)> {
    let Ok(serde_json::Value::Object(mut fields)) = serde_json::from_slice(&body) else {
        return Some((body, None, false));
    };
    let hint = fields.remove("ipv4Hint");
    let no_hint = fields.remove("noHint");
    if hint.is_none() && no_hint.is_none() {
        return Some((body, None, false));
    }
    let no_hint = no_hint.as_ref().and_then(serde_json::Value::as_bool) == Some(true);
    let hint = hint.filter(|_| !no_hint);
    serde_json::to_vec(&fields).ok().map(|body| (Bytes::from(body), hint, no_hint))
}

/// The address an `ipv4Hint` names: one bare IPv4 address (no prefix, no port) that someone on the internet could
/// hold. Anything else is refused by reason, as `den_edge_public_media_hint_rejected_total` counts it.
fn hint_address(hint: &serde_json::Value) -> Result<std::net::Ipv4Addr, &'static str> {
    let addr: std::net::Ipv4Addr = hint.as_str().and_then(|s| s.parse().ok()).ok_or("malformed")?;
    let [a, b, c, _] = addr.octets();
    let special = a == 0 // "this network", the unspecified address among it
        || addr.is_private()
        || addr.is_loopback()
        || addr.is_link_local()
        || addr.is_multicast()
        || addr.is_broadcast()
        || addr.is_documentation()
        || (a == 100 && (64..128).contains(&b)) // shared address space: carrier-grade NAT
        || (a == 192 && b == 0 && c == 0) // IETF protocol assignments
        || (a == 198 && (b == 18 || b == 19)) // benchmarking
        || a >= 240; // reserved
    if special {
        Err("not_global")
    } else {
        Ok(addr)
    }
}

/// May the member bucket `bucket` have the listener opened for `addr`, a hinted address? A known one always may, a
/// new one while the bucket holds fewer than `MEMBER_HINTS` in the last hour.
fn allow_member_hint(state: &AppState, bucket: &str, addr: std::net::IpAddr) -> bool {
    let now = state.now();
    let mut hints = crate::lock(&state.member_hints);
    hints.retain(|_, list| list.iter().any(|(_, at)| now.saturating_sub(*at) < MEMBER_HINT_TTL_MS));
    let list = hints.entry(bucket.to_owned()).or_default();
    crate::grants::remember_source(list, addr, now, MEMBER_HINTS, MEMBER_HINT_TTL_MS)
}

fn allow_reel_hint(state: &AppState, bucket: &str, addr: std::net::IpAddr) -> bool {
    let now = state.now();
    let mut hints = crate::lock(&state.reel_hints);
    hints.retain(|_, list| list.iter().any(|(_, at)| now.saturating_sub(*at) < MEMBER_HINT_TTL_MS));
    if !hints.contains_key(bucket) && hints.len() >= REEL_HINT_BUCKETS {
        return false;
    }
    let list = hints.entry(bucket.to_owned()).or_default();
    crate::grants::remember_source(list, addr, now, MEMBER_HINTS, MEMBER_HINT_TTL_MS)
}

struct ReelTransport {
    capability: String,
    form: Option<String>,
    expires: Option<u64>,
    attempts: Vec<(&'static str, String)>,
    hinted: bool,
    ipv4_hint_wanted: bool,
}

enum ReelValidation {
    Valid { form: String, expires: u64 },
    Rejected(StatusCode),
    Unavailable,
}

enum ReelTransportError {
    Capability(StatusCode),
    InvalidIpv4Hint,
}

/// Choose transports for one signed capability. Reel remains the authority for signature and expiry, but an
/// unavailable validator, listener or direct quota can only remove the direct optimization: the same-origin relay
/// remains a complete playback path and is always the final attempt — except on a face where
/// `may_relay_reel_media` refuses its bytes, where offering it would only cost the browser a 404.
pub async fn transport_reel(
    state: &Arc<AppState>,
    req: Request,
    rid: &str,
    face: crate::handler::Face,
) -> Response {
    let observed = crate::handler::client_addr(state, &req);
    let request = match read_reel_json::<ReelTransportRequest>(req).await {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let Some((blob, query)) = reel_capability(&request.capability) else {
        return with_why(direct_json(StatusCode::BAD_REQUEST, &error("bad_request")), "reel_capability");
    };
    let (blob, query) = (blob.to_owned(), query.to_owned());
    match build_reel_transport(state, request, observed, &blob, &query, rid).await {
        Ok(mut transport) => {
            transport.attempts.retain(|(kind, url)| {
                let (path, query) = url.split_once('?').map_or((url.as_str(), None), |(p, q)| (p, Some(q)));
                *kind != "relay" || may_relay_reel_media(face, path, query)
            });
            transport_json(&transport)
        }
        Err(ReelTransportError::Capability(status)) => capability_rejected(status),
        Err(ReelTransportError::InvalidIpv4Hint) => {
            direct_json(StatusCode::BAD_REQUEST, &error("invalid_ipv4_hint"))
        }
    }
}

/// Compatibility for pages loaded before the v2 cutover. Parsing and transport selection are shared with v2;
/// only the request and response envelopes retain the old names.
pub async fn activate_reel(state: &Arc<AppState>, req: Request, rid: &str) -> Response {
    let observed = crate::handler::client_addr(state, &req);
    let legacy = match read_reel_json::<LegacyReelActivation>(req).await {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let Some(capability) = legacy.media.strip_prefix("/reel/").map(str::to_owned) else {
        return with_why(direct_json(StatusCode::BAD_REQUEST, &error("bad_request")), "reel_media_path");
    };
    let request = ReelTransportRequest { capability, ipv4_hint: legacy.ipv4_hint, no_hint: legacy.no_hint };
    let Some((blob, query)) = reel_capability(&request.capability) else {
        return with_why(direct_json(StatusCode::BAD_REQUEST, &error("bad_request")), "reel_capability");
    };
    let (blob, query) = (blob.to_owned(), query.to_owned());
    let transport = match build_reel_transport(state, request, observed, &blob, &query, rid).await {
        Ok(transport) => transport,
        Err(ReelTransportError::Capability(status)) => return capability_rejected(status),
        Err(ReelTransportError::InvalidIpv4Hint) => {
            return direct_json(StatusCode::BAD_REQUEST, &error("invalid_ipv4_hint"))
        }
    };
    if transport.ipv4_hint_wanted {
        return direct_json(StatusCode::PRECONDITION_REQUIRED, &error("ipv4_hint_wanted"));
    }
    let Some((_, public)) = transport.attempts.iter().find(|(kind, _)| *kind == "public") else {
        return direct_json(StatusCode::SERVICE_UNAVAILABLE, &error("public_media_unavailable"));
    };
    let Some(public_base) = state.public_media_base.as_deref() else {
        return direct_json(StatusCode::SERVICE_UNAVAILABLE, &error("public_media_unavailable"));
    };
    let mut answer = serde_json::json!({
        "publicBase": public_base,
        "media": public,
        "hinted": transport.hinted,
        "form": transport.form,
        "expires": transport.expires,
    });
    if transport.attempts.iter().any(|(kind, _)| *kind == "lan") {
        if let Some(lan_base) = &state.lan_media_base {
            answer["lanBase"] = serde_json::Value::String(lan_base.clone());
        }
    }
    direct_json(StatusCode::OK, &answer)
}

async fn read_reel_json<T: for<'de> Deserialize<'de>>(req: Request) -> Result<T, Box<Response>> {
    if req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_none_or(|value| value.split(';').next().map(str::trim) != Some("application/json"))
    {
        return Err(Box::new(direct_json(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            &error("content_type_required"),
        )));
    }
    let body = match tokio::time::timeout(
        TIMEOUT,
        axum::body::to_bytes(req.into_body(), REEL_TRANSPORT_BYTES),
    )
    .await
    {
        Ok(Ok(body)) => body,
        Ok(Err(_)) => {
            return Err(Box::new(direct_json(StatusCode::PAYLOAD_TOO_LARGE, &error("payload_too_large"))))
        }
        Err(_) => return Err(Box::new(direct_json(StatusCode::REQUEST_TIMEOUT, &error("request_timeout")))),
    };
    serde_json::from_slice(&body).map_err(|_| {
        Box::new(with_why(direct_json(StatusCode::BAD_REQUEST, &error("bad_request")), "reel_body"))
    })
}

async fn build_reel_transport(
    state: &Arc<AppState>,
    request: ReelTransportRequest,
    observed: Option<std::net::IpAddr>,
    blob: &str,
    query: &str,
    rid: &str,
) -> Result<ReelTransport, ReelTransportError> {
    let ipv4_hint = match request.ipv4_hint.as_deref() {
        Some(raw) => match hint_address(&serde_json::Value::String(raw.to_owned())) {
            Ok(address) => Some(address),
            Err(reason) => {
                state.metrics.record_public_media_hint_rejected(reason);
                return Err(ReelTransportError::InvalidIpv4Hint);
            }
        },
        None => None,
    };
    let relay = format!("/reel/{}", request.capability);
    let mut transport = ReelTransport {
        capability: request.capability,
        form: None,
        expires: None,
        attempts: vec![("relay", relay)],
        hinted: false,
        ipv4_hint_wanted: false,
    };
    let (form, expires) = match validate_reel(state, blob, query, rid).await {
        ReelValidation::Valid { form, expires } => (form, expires),
        ReelValidation::Rejected(status) => return Err(ReelTransportError::Capability(status)),
        ReelValidation::Unavailable => return Ok(transport),
    };
    transport.form = Some(form);
    transport.expires = Some(expires);

    let (Some(base), Some(socket), Some(observed)) =
        (state.public_media_base.as_deref(), state.public_media_socket.as_deref(), observed)
    else {
        return Ok(transport);
    };
    let bucket = crate::handler::rate_limit_key(observed);
    let (source, hinted) = match observed {
        std::net::IpAddr::V4(v4) => match hint_address(&serde_json::Value::String(v4.to_string())) {
            Ok(v4) => (std::net::IpAddr::V4(v4), false),
            Err(_) => return Ok(transport),
        },
        std::net::IpAddr::V6(_) => match ipv4_hint {
            None if !request.no_hint => {
                state.metrics.record_public_media_hint_wanted("reel");
                transport.ipv4_hint_wanted = true;
                return Ok(transport);
            }
            None => return Ok(transport),
            Some(v4) => (std::net::IpAddr::V4(v4), true),
        },
    };
    if crate::link::throttled_per_minute(
        state,
        &format!("reel-transport:{bucket}"),
        REEL_TRANSPORT_PER_WINDOW,
    )
    .is_some()
    {
        return Ok(transport);
    }
    if hinted && !allow_reel_hint(state, &bucket, source) {
        state.metrics.record_public_media_hint_rejected("limit");
        return Ok(transport);
    }
    if !heard(state, lease_reel_listener(socket, source).await) {
        return Ok(transport);
    }
    if hinted {
        state.metrics.record_public_media_hinted("reel");
    }
    transport.hinted = hinted;
    let media_path = format!("/reel/{}", transport.capability);
    let public = format!("{base}{media_path}");
    let mut direct = Vec::with_capacity(2);
    if let Some(lan) = &state.lan_media_base {
        if state.home_address.is_behind_home_router(base, source).await {
            push_reel_attempt(&mut direct, ("lan", format!("{lan}{media_path}")));
        }
    }
    push_reel_attempt(&mut direct, ("public", public));
    for attempt in transport.attempts.drain(..) {
        push_reel_attempt(&mut direct, attempt);
    }
    transport.attempts = direct;
    Ok(transport)
}

async fn validate_reel(state: &Arc<AppState>, blob: &str, query: &str, rid: &str) -> ReelValidation {
    let Ok(_slot) = Arc::clone(&state.relay_slots).try_acquire_owned() else {
        return ReelValidation::Unavailable;
    };
    let validate_path = format!("/reel/_internal/validate/m/s/{blob}?{query}");
    let Some(validate_target) = target(&state.relays, &validate_path) else {
        return ReelValidation::Unavailable;
    };
    let Ok(validate) = axum::http::Request::builder()
        .method(Method::GET)
        .uri(validate_target)
        .header("x-request-id", rid)
        .body(Full::new(Bytes::new()))
    else {
        return ReelValidation::Unavailable;
    };
    let answer = match tokio::time::timeout(REEL_VALIDATE_TIMEOUT, state.relay_client.request(validate)).await
    {
        Ok(Ok(answer)) if answer.status() == StatusCode::NO_CONTENT => answer,
        Ok(Ok(answer)) if matches!(answer.status(), StatusCode::FORBIDDEN | StatusCode::GONE) => {
            return ReelValidation::Rejected(answer.status())
        }
        _ => return ReelValidation::Unavailable,
    };
    let form = answer
        .headers()
        .get("x-den-media-form")
        .and_then(|v| v.to_str().ok())
        .filter(|v| matches!(*v, "progressive" | "hls-proxy" | "download"))
        .map(str::to_owned);
    let expires = answer
        .headers()
        .get("x-den-media-expires")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    match (form, expires) {
        (Some(form), Some(expires)) => ReelValidation::Valid { form, expires },
        _ => ReelValidation::Unavailable,
    }
}

fn push_reel_attempt(attempts: &mut Vec<(&'static str, String)>, attempt: (&'static str, String)) {
    if !attempts.iter().any(|(_, url)| url == &attempt.1) {
        attempts.push(attempt);
    }
}

fn transport_json(transport: &ReelTransport) -> Response {
    let attempts: Vec<_> = transport
        .attempts
        .iter()
        .map(|(kind, url)| serde_json::json!({ "type": kind, "url": url }))
        .collect();
    let mut answer = serde_json::json!({
        "v": 2,
        "capability": transport.capability,
        "attempts": attempts,
    });
    if let Some(form) = &transport.form {
        answer["form"] = serde_json::Value::String(form.clone());
    }
    if let Some(expires) = transport.expires {
        answer["expires"] = serde_json::Value::from(expires);
    }
    if transport.ipv4_hint_wanted {
        answer["ipv4HintWanted"] = serde_json::Value::Bool(true);
    }
    direct_json(StatusCode::OK, &answer)
}

fn capability_rejected(status: StatusCode) -> Response {
    let message =
        if status == StatusCode::GONE { "expired_media_capability" } else { "invalid_media_capability" };
    direct_json(status, &error(message))
}

/// Keep the exact original query for Reel's validator and every eventual media URL, but accept no parameter besides
/// its fixed 24-hex MAC. Capabilities are relative to the Reel mount so neither side has to infer or rewrite an
/// origin.
fn reel_capability(capability: &str) -> Option<(&str, &str)> {
    let (path, query) = capability.split_once('?')?;
    if query.contains('?') || query.contains('#') || path.contains('#') {
        return None;
    }
    let blob = path.strip_prefix("m/s/")?;
    if !(40..=2048).contains(&blob.len())
        || !blob.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return None;
    }
    let tag = query.strip_prefix("s=")?;
    if tag.len() != 24 || !tag.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some((blob, query))
}

fn direct_json(status: StatusCode, value: &serde_json::Value) -> Response {
    let mut response = json_reply(status, value);
    response.headers_mut().insert(header::CACHE_CONTROL, axum::http::HeaderValue::from_static("no-store"));
    response
}

/// Ask the root-owned helper for its one operation. It validates the address again and owns every nftables
/// argument; this process never runs a privileged command or supplies a table, chain, port, or timeout.
/// `Some(granted)` when the helper answered, `None` when it could not be reached or did not answer in time.
async fn open_public_listener(
    socket: &std::path::Path,
    source: std::net::IpAddr,
    wide: bool,
) -> Option<bool> {
    let operation = async {
        let mut stream = tokio::net::UnixStream::connect(socket).await.ok()?;
        let request = serde_json::json!({
            "open": true,
            "source": source.to_string(),
            "scope": if wide { "cast" } else { "browser" },
        });
        stream.write_all(request.to_string().as_bytes()).await.ok()?;
        stream.write_all(b"\n").await.ok()?;
        stream.shutdown().await.ok()?;
        let mut answer = [0u8; 3];
        stream.read_exact(&mut answer).await.ok()?;
        Some(answer == *b"ok\n")
    };
    // The helper may have to start the TLS proxy container before it answers, and a timeout here makes it tear
    // that proxy down again, so every retry would start cold.
    tokio::time::timeout(Duration::from_secs(10), operation).await.ok().flatten()
}

/// Ask the root-owned helper for the one fixed Reel lease. There is intentionally no caller-chosen
/// scope, port, or TTL in this protocol. Answers as `open_public_listener` does.
async fn lease_reel_listener(socket: &std::path::Path, source: std::net::IpAddr) -> Option<bool> {
    let operation = async {
        let mut stream = tokio::net::UnixStream::connect(socket).await.ok()?;
        let request = serde_json::json!({ "lease": "reel", "source": source.to_string() });
        stream.write_all(request.to_string().as_bytes()).await.ok()?;
        stream.write_all(b"\n").await.ok()?;
        stream.shutdown().await.ok()?;
        let mut answer = [0u8; 3];
        stream.read_exact(&mut answer).await.ok()?;
        Some(answer == *b"ok\n")
    };
    tokio::time::timeout(REEL_LEASE_TIMEOUT, operation).await.ok().flatten()
}

/// Whether the helper granted the request, noting for `/health` whether it answered at all. A refusal is an
/// answer: the helper is up, and a caller's bad address must not mark it down.
fn heard(state: &AppState, answer: Option<bool>) -> bool {
    state.public_listener_unanswered.store(answer.is_none(), std::sync::atomic::Ordering::Relaxed);
    answer == Some(true)
}

/// A `Cache-Control` with `public` turned into `private`, everything else as it was. One that cannot be read is
/// not kept anywhere.
fn private(policy: &axum::http::HeaderValue) -> axum::http::HeaderValue {
    let Ok(policy) = policy.to_str() else { return axum::http::HeaderValue::from_static("no-store") };
    let directives: Vec<&str> = policy
        .split(',')
        .map(str::trim)
        .map(|directive| if directive.eq_ignore_ascii_case("public") { "private" } else { directive })
        .collect();
    axum::http::HeaderValue::from_str(&directives.join(", "))
        .unwrap_or_else(|_| axum::http::HeaderValue::from_static("no-store"))
}

/// Is this relayed path a trailer's bytes rather than JSON? Reel's `/play/<id>.mp4`, and the playlist and
/// segments that will join it. An install's config sits between the prefix and these, so the segment is looked
/// for rather than positioned — but only under reel, so no other addon can be streamed through by naming a
/// path after one of these.
fn media(path: &str) -> bool {
    path.strip_prefix("/reel/").is_some_and(|rest| {
        let mut segments = rest.split('/').peekable();
        while let Some(segment) = segments.next() {
            if matches!(segment, "play" | "hls" | "seg" | "progressive") {
                return true;
            }
            // reel's minted URLs, which name no route and no video: `/m/<kind>/<blob>`. ANY kind counts,
            // not just the two that exist — a kind added later and not listed here would go down the JSON
            // path, be collected whole, refused past eight megabytes and forwarded no `Range`, which is
            // exactly how `/progressive` broke. Being wrongly called media is the safe direction.
            if segment == "m" && segments.peek().is_some() {
                return true;
            }
        }
        false
    })
}

/// Is this relayed path atlas's tuning playground? Atlas serves it at `/playground` and under an install's config
/// (`/<config>/playground…`), so the segment is looked for anywhere under atlas rather than positioned: a path
/// wrongly counted here only meets the smaller budget, and one wrongly missed would be computed on the general one.
fn playground(path: &str) -> bool {
    path.strip_prefix("/atlas/").is_some_and(|rest| rest.split('/').any(|segment| segment == "playground"))
}

/// May `face` carry the relayed reel path `path`? The one answer for both the byte gate in `relay_with` and the
/// relay attempt `transport_reel` offers, so transport never advertises a copy the relay then refuses.
///
/// Never a trailer's bytes on a public name: those names are served through Cloudflare, whose terms do not allow
/// serving video. That is the web app's name, the device API's, and the hosted TV app's (its deployment keeps it
/// public behind the same tunnel, and its build sends its API calls to the device API name in any case). There the
/// page plays from the direct listeners, and with neither in reach it shows no trailer, as remux shows no playback.
/// A native master is a playlist whose segments come from Google, so it passes everywhere. Only a name in no list —
/// the LAN address, the tailnet's — relays trailers; an invalid face relays none.
fn may_relay_reel_media(face: crate::handler::Face, path: &str, query: Option<&str>) -> bool {
    face == crate::handler::Face::Both || !media(path) || native_master(path, query)
}

/// A master a bare `<video>` plays by itself (`?native=1`), which is not a stream through here.
///
/// reel answers it with YouTube's own segment URLs left in place, so the element fetches every byte
/// from Google and this box carries the playlist alone: four kilobytes, once per trailer.
///
/// Gating it as media was wrong in exactly the place it mattered. A media element cannot send the
/// membership header the way hls.js does through `xhrSetup`, so every phone in the household arrived
/// here as a guest, three trailers filled the cap, and the next one was refused — on the household's
/// own box. The ceiling still binds what is actually carried: `/hls/seg` finds no lease open and
/// takes a slot of its own, so asking for a native master buys nothing but the playlist.
fn native_master(path: &str, query: Option<&str>) -> bool {
    minted_native(path)
        || (media_video(path).is_some()
            && path.ends_with(".m3u8")
            && query.is_some_and(|q| q.split('&').any(|p| p == "native=1")))
}

/// `/m/n/<blob>`: a minted native master, told apart from `/m/s/<blob>` by the path alone.
///
/// A minted URL carries its video, form and flags inside a signed blob only reel can read, so the fact this
/// exemption turns on had nowhere to be seen from here. Asking reel to name the kind in the path is what
/// keeps the accounting possible — and reel refuses a blob filed under the wrong segment, so the path can be
/// trusted rather than merely believed. A query flag would have been forgeable; this is not.
fn minted_native(path: &str) -> bool {
    path.strip_prefix("/reel/").is_some_and(|rest| {
        let mut segments = rest.split('/');
        while let Some(segment) = segments.next() {
            if segment == "m" {
                return segments.next() == Some("n");
            }
        }
        false
    })
}

/// Pump one media response through a one-frame window. The task owns both admission permits and the upstream body,
/// so downstream cancellation, either side stalling, or the hard lifetime drops every scarce resource together.
struct MediaPermits {
    _admission: crate::metrics::MediaAdmission,
    _total: tokio::sync::OwnedSemaphorePermit,
    _member: Option<tokio::sync::OwnedSemaphorePermit>,
}

fn media_body<B>(
    mut body: B,
    state: Arc<AppState>,
    slot: Option<Arc<Slot>>,
    permits: MediaPermits,
    status: StatusCode,
    rid: String,
    upstream: String,
) -> Body
where
    B: http_body::Body<Data = Bytes> + Unpin + Send + 'static,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>> + Send,
{
    let (send, frames) = tokio::sync::mpsc::channel(1);
    let terminal = Arc::new(Mutex::new(None));
    let failed = Arc::clone(&terminal);
    let metrics = Arc::clone(&state.metrics);
    tokio::spawn(async move {
        let _admission = permits;
        let _stream = metrics.stream_started(crate::metrics::StreamClass::Media);
        let started = tokio::time::Instant::now();
        let deadline = tokio::time::Instant::now() + MEDIA_LIFETIME;
        loop {
            // Reserve the sole downstream frame before reading another upstream frame. A non-reading client can
            // therefore retain one frame only, and loses the stream after the same bounded idle interval.
            let ready = tokio::select! {
                biased;
                _ = tokio::time::sleep_until(deadline) => {
                    metrics.stream_terminated(
                        crate::metrics::StreamClass::Media,
                        crate::metrics::StreamTermination::Lifetime,
                    );
                    *crate::lock(&failed) = Some("the media lifetime ended");
                    break;
                }
                permit = tokio::time::timeout(MEDIA_IDLE, send.reserve()) => match permit {
                    Ok(Ok(permit)) => permit,
                    Ok(Err(_)) => {
                        metrics.stream_terminated(
                            crate::metrics::StreamClass::Media,
                            crate::metrics::StreamTermination::ReceiverClosed,
                        );
                        break;
                    }
                    Err(_) => {
                        metrics.stream_terminated(
                            crate::metrics::StreamClass::Media,
                            crate::metrics::StreamTermination::ReceiverIdle,
                        );
                        *crate::lock(&failed) = Some("the media receiver went silent");
                        break;
                    }
                },
            };
            let next = tokio::select! {
                biased;
                _ = tokio::time::sleep_until(deadline) => {
                    metrics.stream_terminated(
                        crate::metrics::StreamClass::Media,
                        crate::metrics::StreamTermination::Lifetime,
                    );
                    *crate::lock(&failed) = Some("the media lifetime ended");
                    break;
                }
                _ = send.closed() => {
                    metrics.stream_terminated(
                        crate::metrics::StreamClass::Media,
                        crate::metrics::StreamTermination::ReceiverClosed,
                    );
                    break;
                }
                next = tokio::time::timeout(MEDIA_IDLE, body.frame()) => next,
            };
            let frame = match next {
                Err(_) => {
                    metrics.stream_terminated(
                        crate::metrics::StreamClass::Media,
                        crate::metrics::StreamTermination::SourceIdle,
                    );
                    *crate::lock(&failed) = Some("the media source went silent");
                    break;
                }
                Ok(Some(Ok(frame))) => frame,
                Ok(Some(Err(_))) => {
                    metrics.stream_terminated(
                        crate::metrics::StreamClass::Media,
                        crate::metrics::StreamTermination::UpstreamError,
                    );
                    log_relay_error("cutoff", "upstream_error", &upstream, status, started, &rid);
                    *crate::lock(&failed) = Some("the media source failed");
                    break;
                }
                Ok(None) => break,
            };
            ready.send(
                frame.map_data(|bytes| metrics.stream_bytes(crate::metrics::StreamClass::Media, bytes)),
            );
        }
    });
    Body::new(MediaPassed { passed: Passed { frames, terminal }, state, slot })
}

/// Media, passed through as it arrives.
///
/// Nothing here collects the body: a trailer is tens of megabytes and the JSON path's ceiling is eight, so
/// collecting would refuse it — and holding it in memory to hand on would be the wrong shape anyway. The
/// range headers travel in both directions, because a video element opens a range, seeks, and opens another,
/// and a player denied `Accept-Ranges` cannot seek at all.
///
/// It takes no JSON relay slot: a trailer playing for two minutes must not consume the pool used by small addon
/// calls. It instead carries total and, for a member, member-media permits in its response body until completion.
async fn stream(
    state: &Arc<AppState>,
    req: Request,
    target: String,
    rid: &str,
    slot: Option<Arc<Slot>>,
    permits: MediaPermits,
) -> Response {
    let started = tokio::time::Instant::now();
    // reel is the only media relay (`media`'s own path check): named from the path anyway, rather than a bare
    // literal, so a second one added later is not silently mislabelled.
    let upstream = service_name(req.uri().path()).to_owned();
    let method = req.method().clone();
    let asked: Vec<_> = [
        header::RANGE,
        header::IF_RANGE,
        header::IF_NONE_MATCH,
        header::IF_MODIFIED_SINCE,
        header::ACCEPT_ENCODING,
    ]
    .into_iter()
    .filter_map(|name| req.headers().get(&name).cloned().map(|value| (name, value)))
    .collect();
    let mut out = axum::http::Request::builder().method(method).uri(&target).header("x-request-id", rid);
    for (name, value) in asked {
        out = out.header(name, value);
    }
    let Ok(out) = out.body(Full::new(Bytes::new())) else {
        return bad_request("upstream_request");
    };
    // The timeout covers reaching the addon and its answer's head, not the body: a trailer takes as long as
    // it takes to send, and cutting it off mid-stream would be a truncated file rather than an error.
    let answer = match tokio::time::timeout(TIMEOUT, state.relay_client.request(out)).await {
        Ok(Ok(answer)) => answer,
        Ok(Err(_)) => {
            log_relay_error("error", "addon_unreachable", &upstream, StatusCode::BAD_GATEWAY, started, rid);
            return json(StatusCode::BAD_GATEWAY, "addon_unreachable");
        }
        Err(_) => {
            log_relay_error("error", "addon_timeout", &upstream, StatusCode::GATEWAY_TIMEOUT, started, rid);
            return json(StatusCode::GATEWAY_TIMEOUT, "addon_timeout");
        }
    };
    let (parts, body) = answer.into_parts();
    // A guest's bytes are counted as they leave, not estimated from a header: a range request, a
    // player that seeks, a tab closed mid-segment all send a different number than `Content-Length`
    // claims. A member's bytes are not counted at all — the ceiling is a guest ceiling. Each is counted on the
    // day it leaves: a stream begun before UTC midnight that kept its first day reset the new day's count.
    let body = media_body(body, Arc::clone(state), slot, permits, parts.status, rid.to_owned(), upstream);
    let mut resp = Response::new(body);
    *resp.status_mut() = parts.status;
    for name in [
        header::CONTENT_TYPE,
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
        header::CONTENT_ENCODING,
        header::CACHE_CONTROL,
        header::ETAG,
        header::LAST_MODIFIED,
        header::VARY,
        header::RETRY_AFTER,
        header::HeaderName::from_static("server-timing"),
    ] {
        if let Some(value) = parts.headers.get(&name) {
            resp.headers_mut().insert(name, value.clone());
        }
    }
    resp
}

fn json(status: StatusCode, code: &str) -> Response {
    json_reply(status, &error(code))
}

/// A `bad_request` that names, in the request log only, which check refused it.
fn bad_request(why: &'static str) -> Response {
    with_why(json(StatusCode::BAD_REQUEST, "bad_request"), why)
}

fn with_why(mut resp: Response, why: &'static str) -> Response {
    resp.extensions_mut().insert(crate::handler::Why(why));
    resp
}

/// The relayed service a path names, from its leading segment (`/scout/…` → `scout`): never the install segment
/// or anything after it, which `log_relay_error`'s own `upstream` must not carry. `relay` for a path naming none,
/// which should not happen but must not panic the line that reports it either.
/// The request header asking scout for an early stream list, forwarded by the relay to scout alone (`/scout`, or
/// Hearth's combined `/den` install).
const EARLY_ANSWER: &str = "x-den-early-answer";

fn service_name(path: &str) -> &str {
    path.trim_start_matches('/').split('/').next().filter(|s| !s.is_empty()).unwrap_or("relay")
}

/// The line `log_relay_error` writes, factored out so a test can check its shape without capturing stderr.
fn relay_error_line(
    outcome: &str,
    reason: &str,
    upstream: &str,
    status: StatusCode,
    dur_ms: u128,
    rid: &str,
) -> String {
    format!("event=relay outcome={outcome} reason={reason} upstream={upstream} status={} dur_ms={dur_ms} rid={rid}", status.as_u16())
}

/// One line for a relay/proxy failure the browser's own answer doesn't fully explain — which upstream, what this
/// call answered with, and how long it had been running — joinable to the browser's own request line and the
/// addon's own log by `rid` alone. `upstream` is only the addon's bare name (`service_name`): never the relay
/// target, which may carry a config segment or a token baked into its path or query.
fn log_relay_error(
    outcome: &str,
    reason: &str,
    upstream: &str,
    status: StatusCode,
    started: tokio::time::Instant,
    rid: &str,
) {
    eprintln!("{}", relay_error_line(outcome, reason, upstream, status, started.elapsed().as_millis(), rid));
}

/// A refusal that says when the window clears, rather than leaving the caller to guess and come straight back.
fn limited(after_ms: u64) -> Response {
    crate::handler::retry_after(StatusCode::TOO_MANY_REQUESTS, &error("rate_limited"), after_ms)
}

#[cfg(test)]
mod tests {
    use crate::handler::tests::Harness;
    use crate::handler::ListenerScope;
    use axum::body::Body;
    use axum::extract::Request;
    use axum::http::{Method, StatusCode};
    use axum::response::Response;
    use serde_json::json;
    use std::sync::Arc;

    const LIB: &str = "0123456789abcdef0123456789abcdef";
    const TOKEN: &str = "the-write-token";
    const MEMBER: &str = "the-separate-member-proof";

    #[test]
    fn service_name_is_only_the_leading_path_segment() {
        assert_eq!(super::service_name("/scout/configure/eyJhbGc.secret-token/manifest.json"), "scout");
        assert_eq!(super::service_name("/remux/session"), "remux");
        assert_eq!(super::service_name("/atlas/~guest123/recommend"), "atlas");
        assert_eq!(super::service_name("/"), "relay");
        assert_eq!(super::service_name(""), "relay");
    }

    #[test]
    fn only_exact_playback_receipt_capabilities_cross_the_relay() {
        let token = "A".repeat(43);
        assert!(super::playback_receipt_path(&format!("/den/_receipt/{token}")));
        assert!(super::playback_receipt_path(&format!("/den/_receipt/{token}/end")));
        assert!(!super::playback_receipt_path(&format!("/den/_receipt/{token}/other")));
        assert!(!super::playback_receipt_path(&format!("/den/_receipt/{}", "A".repeat(42))));
    }

    #[test]
    fn read_projection_is_promoted_beside_the_closed_operation_body() {
        let body = json!({
            "projectionContext": {
                "interfaceLocale": "es-UY",
                "profileId": "profile-1",
                "contentPolicy": { "maximumAge": 13, "unknownRatings": "block", "revision": "p1" },
                "kidApprovals": []
            },
            "request": { "authority": "addon:0123456789abcdef0123456789abcdef" }
        });
        let (projection, operation) =
            super::read_projection_body(&serde_json::to_vec(&body).unwrap()).unwrap();
        assert_eq!(projection["interfaceLocale"], "es-UY");
        assert_eq!(operation["authority"], "addon:0123456789abcdef0123456789abcdef");

        let member = super::member_read_overlay_body(
            &Method::POST,
            "/den/sealed-config/read/metadata",
            &serde_json::to_vec(&body).unwrap(),
        )
        .unwrap();
        let member: serde_json::Value = serde_json::from_slice(&member).unwrap();
        assert_eq!(member["personal"], "sealed-config");
        assert_eq!(member.pointer("/request/path").and_then(|v| v.as_str()), Some("/read/metadata"));
        assert_eq!(member.pointer("/request/body/authority"), operation.get("authority"));

        let extra = json!({ "projectionContext": {}, "request": {}, "credentials": "never" });
        assert!(super::read_projection_body(&serde_json::to_vec(&extra).unwrap()).is_none());

        let owner_kid_settings = json!({
            "projectionContext": { "profileId": "owner", "role": "owner" },
            "request": {
                "profileId": "kid-1",
                "addon": "addon:0123456789abcdef0123456789abcdef",
                "scope": "player",
                "enabled": true
            }
        });
        let unwrapped = super::unwrap_member_activity_body(
            "/den/sealed-config/activity/settings",
            &serde_json::to_vec(&owner_kid_settings).unwrap(),
        )
        .unwrap();
        let unwrapped: serde_json::Value = serde_json::from_slice(&unwrapped).unwrap();
        assert_eq!(unwrapped["profileId"], "kid-1");
        assert_eq!(unwrapped["enabled"], true);

        let kid_read = json!({
            "projectionContext": { "profileId": "kid-1", "role": "kid" },
            "request": { "profileId": "kid-1" }
        });
        assert!(super::unwrap_member_activity_body(
            "/den/sealed-config/activity/settings",
            &serde_json::to_vec(&kid_read).unwrap(),
        )
        .is_ok());

        let kid_mutate = json!({
            "projectionContext": { "profileId": "kid-1", "role": "kid" },
            "request": {
                "profileId": "kid-1",
                "addon": "addon:0123456789abcdef0123456789abcdef",
                "scope": "player",
                "enabled": true
            }
        });
        assert_eq!(
            super::unwrap_member_activity_body(
                "/den/sealed-config/activity/settings",
                &serde_json::to_vec(&kid_mutate).unwrap(),
            ),
            Err((StatusCode::FORBIDDEN, "profile_forbidden"))
        );

        let visitor_req = json!({
            "projectionContext": { "profileId": "visitor", "role": "visitor" },
            "request": { "profileId": "owner" }
        });
        assert_eq!(
            super::unwrap_member_activity_body(
                "/den/sealed-config/activity/settings",
                &serde_json::to_vec(&visitor_req).unwrap(),
            ),
            Err((StatusCode::FORBIDDEN, "visitor_disallowed"))
        );

        let mismatched_event = json!({
            "projectionContext": { "profileId": "owner", "role": "owner" },
            "request": { "profileId": "kid-1", "eventId": "ev-1" }
        });
        assert_eq!(
            super::unwrap_member_activity_body(
                "/den/sealed-config/activity/events",
                &serde_json::to_vec(&mismatched_event).unwrap(),
            ),
            Err((StatusCode::FORBIDDEN, "profile_mismatch"))
        );

        let matching_event = json!({
            "projectionContext": { "profileId": "owner", "role": "owner" },
            "request": { "profileId": "owner", "eventId": "ev-1" }
        });
        let ev = super::unwrap_member_activity_body(
            "/den/sealed-config/activity/events",
            &serde_json::to_vec(&matching_event).unwrap(),
        )
        .unwrap();
        assert_eq!(serde_json::from_slice::<serde_json::Value>(&ev).unwrap()["eventId"], "ev-1");
        assert!(super::unwrap_member_activity_body(
            "/den/sealed-config/activity/capabilities",
            &serde_json::to_vec(&matching_event).unwrap(),
        )
        .is_err());

        // Hearth jobs target resolution promotes projectionContext for both member and guest overlays.
        let resolve = json!({
            "projectionContext": projection,
            "request": {
                "kind": "film",
                "content": { "namespace": "tmdb", "type": "movie", "id": "42" },
                "video": { "content": { "namespace": "tmdb", "type": "movie", "id": "42" }, "id": "movie" }
            }
        });
        let member_jobs = super::member_read_overlay_body(
            &Method::POST,
            "/den/sealed-config/jobs/targets/resolve",
            &serde_json::to_vec(&resolve).unwrap(),
        )
        .unwrap();
        let member_jobs: serde_json::Value = serde_json::from_slice(&member_jobs).unwrap();
        assert_eq!(member_jobs["personal"], "sealed-config");
        assert_eq!(
            member_jobs.pointer("/request/path").and_then(|v| v.as_str()),
            Some("/jobs/targets/resolve"),
        );
        assert_eq!(member_jobs.pointer("/request/body/kind"), Some(&json!("film")));

        let guest = super::Guest {
            gid: "0123abcd".into(),
            segment: Some("guest-cfg".into()),
            installs: std::collections::BTreeMap::new(),
            scrub: true,
            manifest: false,
            personal_den: true,
            overlay: true,
            configure: false,
        };
        let guest_jobs = super::guest_overlay_body(
            &guest,
            &Method::POST,
            "/den/~0123abcd/jobs/targets/resolve",
            None,
            &serde_json::to_vec(&resolve).unwrap(),
        )
        .unwrap();
        let guest_jobs: serde_json::Value = serde_json::from_slice(&guest_jobs).unwrap();
        assert_eq!(
            guest_jobs.pointer("/request/path").and_then(|v| v.as_str()),
            Some("/jobs/targets/resolve"),
        );
        assert_eq!(guest_jobs.pointer("/projectionContext/interfaceLocale"), Some(&json!("es-UY")));
    }

    #[tokio::test]
    async fn jobs_cutover_gate_enforces_stale_reload_freezing_and_retired_legacy_queue() {
        let dir = std::env::temp_dir().join(format!("den-edge-jobs-gate-{}", std::process::id()));
        let mut state = crate::AppState::new(crate::store::Store::open(&dir, 1 << 20).unwrap(), None, false);
        state.jobs_phase = crate::JobsPhase::Active;
        state.jobs_min_client_generation = 1;

        let empty = axum::http::HeaderMap::new();
        let stale_web =
            crate::jobs_gate_response(&state, &empty, crate::JobsGateRoute::LibraryBatch, true).unwrap();
        assert_eq!(stale_web.status(), StatusCode::UPGRADE_REQUIRED);
        let bytes = axum::body::to_bytes(stale_web.into_body(), 4096).await.unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"], "client_reload_required");
        assert_eq!(body["reload"], true);
        assert_eq!(body["minimumClientGeneration"], 1);

        let mut native_old = axum::http::HeaderMap::new();
        native_old.insert("x-den-client", "native".parse().unwrap());
        let stale_native =
            crate::jobs_gate_response(&state, &native_old, crate::JobsGateRoute::Jobs, true).unwrap();
        assert_eq!(stale_native.status(), StatusCode::UPGRADE_REQUIRED);
        let bytes = axum::body::to_bytes(stale_native.into_body(), 4096).await.unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"], "client_update_required");
        assert!(body.get("reload").is_none());

        let mut fresh_web = axum::http::HeaderMap::new();
        fresh_web.insert("x-den-client", "web".parse().unwrap());
        fresh_web.insert("x-den-client-generation", "1".parse().unwrap());
        assert!(crate::jobs_gate_response(&state, &fresh_web, crate::JobsGateRoute::Jobs, true).is_none());
        assert!(
            crate::jobs_gate_response(&state, &fresh_web, crate::JobsGateRoute::LibraryBatch, true).is_none()
        );
        let retired =
            crate::jobs_gate_response(&state, &fresh_web, crate::JobsGateRoute::LegacyQueue, true).unwrap();
        assert_eq!(retired.status(), StatusCode::GONE);

        state.jobs_phase = crate::JobsPhase::Freezing;
        let freezing =
            crate::jobs_gate_response(&state, &fresh_web, crate::JobsGateRoute::Jobs, true).unwrap();
        assert_eq!(freezing.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(crate::jobs_gate_response(&state, &fresh_web, crate::JobsGateRoute::Jobs, false).is_none());
    }

    #[tokio::test]
    async fn host_only_guest_and_unauthenticated_web_cannot_reach_jobs() {
        use crate::handler::tests::body_json;
        use sha2::{Digest, Sha256};

        let (tx, mut received) = tokio::sync::mpsc::unbounded_channel();
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = upstream.local_addr().unwrap();
        let app = axum::Router::new().fallback(move |req: axum::extract::Request| {
            let tx = tx.clone();
            async move {
                let method = req.method().clone();
                let path = req.uri().path().to_owned();
                let headers = req.headers().clone();
                let body = axum::body::to_bytes(req.into_body(), 16 * 1024).await.unwrap();
                let _ = tx.send((method, path, headers, body));
                let mut response = Response::new(Body::from(
                    json!({
                        "denJobs": { "version": 1, "phase": "active", "cutoverId": "cut_1", "minimumClientGeneration": 1 },
                        "records": { "requests": [], "references": [], "jobs": [] },
                        "targets": []
                    })
                    .to_string(),
                ));
                response
                    .headers_mut()
                    .insert(axum::http::header::CONTENT_TYPE, "application/json".parse().unwrap());
                response
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/den=http://{addr}"));
        state.remux_edge_secret = Some("edge-secret".into());
        state.den_playback_enabled = true;
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "d.example");
        let claim = registered_library(&h).await;
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.new_libraries = crate::library::NewLibraries::Members;
        state.jobs_phase = crate::JobsPhase::Active;
        state.jobs_min_client_generation = 1;

        // Public unauthenticated callers must get 404 (not 426 cutover disclosure).
        let unauth_post =
            h.send("POST", "/den/sealed-config/jobs", Some("{}".into()), &[("host", "d.example")]).await;
        assert_eq!(unauth_post.status(), StatusCode::NOT_FOUND);
        let unauth_get = h.send("GET", "/den/sealed-config/jobs", None, &[("host", "d.example")]).await;
        assert_eq!(unauth_get.status(), StatusCode::NOT_FOUND);
        assert!(received.try_recv().is_err());

        // Host-only guest (shares host den install, has no personal den_install) gets 403 on GET & POST.
        let made = h
            .send(
                "POST",
                &format!("/lib/{LIB}/grants"),
                Some(
                    json!({"name":"HostOnly", "addons":["den"], "installs":{"den":"D".repeat(64)}})
                        .to_string(),
                ),
                &[("x-den-library-member", &claim)],
            )
            .await;
        assert_eq!(made.status(), StatusCode::CREATED);
        let made = body_json(made).await;
        let gid = made["gid"].as_str().unwrap();
        let secret = "b".repeat(43);
        let hash = crate::oauth::b64url(&Sha256::digest(secret.as_bytes()));
        let redeemed = h
            .send(
                "POST",
                "/grant/redeem",
                Some(json!({"code":made["code"],"secretHash":hash}).to_string()),
                &[],
            )
            .await;
        assert_eq!(redeemed.status(), StatusCode::OK);
        let guest_claim = format!("{gid}:{secret}");
        let guest_headers =
            [("host", "d.example"), ("x-den-grant", guest_claim.as_str()), ("x-den-client-generation", "1")];
        for (method, path, body) in [
            ("GET", format!("/den/~{gid}/jobs"), None),
            ("POST", format!("/den/~{gid}/jobs"), Some("{}".into())),
            ("POST", format!("/den/~{gid}/jobs/targets/resolve"), Some("{}".into())),
        ] {
            let res = h.send(method, &path, body, &guest_headers).await;
            assert_eq!(res.status(), StatusCode::FORBIDDEN, "{method} {path}");
            assert_eq!(body_json(res).await["error"], "jobs_personal_install_required");
        }
        assert!(received.try_recv().is_err());

        // Attach a personal Den install to the guest -> GET & POST /den/~<gid>/jobs succeed.
        let install_headers = [
            ("host", "d.example"),
            ("x-den-grant", guest_claim.as_str()),
            ("content-type", "application/json"),
        ];
        let installed = h
            .send(
                "PUT",
                &format!("/den/~{gid}/config"),
                Some(json!({"install": "P".repeat(64)}).to_string()),
                &install_headers,
            )
            .await;
        assert_eq!(installed.status(), StatusCode::NO_CONTENT);
        let ok_get = h.send("GET", &format!("/den/~{gid}/jobs"), None, &guest_headers).await;
        assert_eq!(ok_get.status(), StatusCode::OK);
        let (_, path, headers, _) = received.recv().await.unwrap();
        assert_eq!(path, "/den/_guest");
        assert_eq!(headers["x-den-owner"], format!("grant:{gid}"));
    }

    #[test]
    fn guest_playback_rewrites_sidecar_capabilities_under_the_grant() {
        let guest = super::Guest {
            gid: "0123abcd".into(),
            segment: None,
            installs: std::collections::BTreeMap::new(),
            scrub: true,
            manifest: false,
            personal_den: true,
            overlay: true,
            configure: false,
        };
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(axum::http::header::CONTENT_TYPE, "application/json".parse().unwrap());
        let body = axum::body::Bytes::from_static(
            br#"{"url":"/den/_sidecar/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/1.vtt"}"#,
        );
        let answer = guest.answer(&headers, &body).unwrap();
        assert_eq!(
            answer,
            axum::body::Bytes::from_static(
                br#"{"url":"/den/~0123abcd/_sidecar/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/1.vtt"}"#,
            )
        );
    }

    /// `log_relay_error`'s own line, by construction, can only ever carry the service's bare name — never the
    /// install segment, token or guest id that sat after it on the real path.
    #[test]
    fn a_relay_error_line_never_carries_more_than_the_services_bare_name() {
        let path = "/scout/eyJhbGciOiJIUzI1NiJ9.secret-install-token/stream/movie/tt0111161.json";
        let line = super::relay_error_line(
            "error",
            "addon_unreachable",
            super::service_name(path),
            StatusCode::BAD_GATEWAY,
            42,
            "ab12",
        );
        assert_eq!(
            line,
            "event=relay outcome=error reason=addon_unreachable upstream=scout status=502 dur_ms=42 rid=ab12"
        );
        assert!(!line.contains("secret-install-token"));
        assert!(!line.contains("eyJhbGciOiJIUzI1NiJ9"));
    }

    /// Relaying `/scout` at a port nothing listens on: whatever gets past the limit fails at the fetch, which is
    /// all these need to tell an allowed request from a refused one.
    fn harness() -> Harness {
        let mut h = Harness::new();
        Arc::get_mut(&mut h.state).unwrap().relays = crate::parse_relays("/scout=http://127.0.0.1:9");
        h
    }

    async fn ask(h: &Harness, headers: &[(&str, &str)]) -> StatusCode {
        h.send("GET", "/scout/manifest.json", None, headers).await.status()
    }

    async fn registered_library(h: &Harness) -> String {
        let body = json!({ "writes": [{ "k": "aaaaaaaaaaaaaaaa", "base": 0, "v": "c1" }] }).to_string();
        let started =
            h.send("POST", &format!("/lib/{LIB}/batch"), Some(body), &[("x-den-library-token", TOKEN)]).await;
        assert_eq!(started.status(), StatusCode::OK);
        let claim = format!("{LIB}:{MEMBER}");
        let registered = h
            .send(
                "PUT",
                &format!("/lib/{LIB}/member"),
                None,
                &[("x-den-library-token", TOKEN), ("x-den-library-member", &claim)],
            )
            .await;
        assert_eq!(registered.status(), StatusCode::OK);
        claim
    }

    #[test]
    fn failed_public_session_cleanup_uses_only_a_strict_signed_playlist() {
        let sid = "A".repeat(22);
        let sig = "b".repeat(22);
        let body = json!({ "playlist": format!("/remux/s/{sid}/{sig}/master.m3u8") }).to_string();
        assert_eq!(
            super::session_end_url("http://den-remux:8095/remux/session?x=1", body.as_bytes()).as_deref(),
            Some(format!("http://den-remux:8095/remux/s/{sid}/{sig}").as_str())
        );
        assert!(super::session_end_url(
            "http://den-remux:8095/remux/session",
            br#"{"playlist":"http://evil/remux/s/a/b/master.m3u8"}"#,
        )
        .is_none());
    }

    #[test]
    fn only_a_single_configured_hearth_manifest_bypasses_the_member_gate() {
        assert!(super::den_install_manifest(&Method::GET, "/den/sealed/manifest.json"));
        assert!(super::den_install_manifest(&Method::HEAD, "/den/sealed/manifest.json"));
        for (method, path) in [
            (Method::POST, "/den/sealed/manifest.json"),
            (Method::GET, "/den/manifest.json"),
            (Method::GET, "/den/a/b/manifest.json"),
            (Method::GET, "/den/sealed/stream/movie/tt1.json"),
        ] {
            assert!(!super::den_install_manifest(&method, path), "{method} {path}");
        }
    }

    #[tokio::test]
    async fn neutral_playback_capability_is_authenticated_and_versioned() {
        use axum::http::{header, HeaderValue};

        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let app = axum::Router::new().fallback(move |req: Request| {
            let sent = sent.clone();
            async move {
                sent.send((req.method().clone(), req.uri().path().to_owned(), req.headers().clone()))
                    .unwrap();
                let status = if req.uri().path() == "/den/compatible/playback/capabilities" {
                    StatusCode::OK
                } else if req.uri().path().contains("/compatible/") {
                    StatusCode::NO_CONTENT
                } else if req.uri().path().contains("/missing/") {
                    StatusCode::NOT_FOUND
                } else {
                    StatusCode::SERVICE_UNAVAILABLE
                };
                let mut response = Response::new(Body::from(
                    serde_json::json!({"v":1,"playbackSessions":1,"minimumClientVersion":411}).to_string(),
                ));
                *response.status_mut() = status;
                response.headers_mut().insert(header::SET_COOKIE, HeaderValue::from_static("secret=value"));
                response.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from_static("99"));
                response
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/den=http://{upstream_addr}"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        state.den_playback_enabled = true;
        state.remux_edge_secret = Some("edge-secret".into());

        let visitor =
            h.send("GET", "/den/compatible/playback/capabilities", None, &[("host", "den.example")]).await;
        assert_eq!(visitor.status(), StatusCode::NOT_FOUND);
        assert!(received.try_recv().is_err(), "an untrusted probe reached Hearth");

        // A newly installed TV may validate its manifest before route discovery has selected Hearth's LAN
        // listener. The configured manifest is safe to relay without membership; it cannot mint an install or
        // exercise an indexer, and Hearth still authenticates the sealed config.
        let manifest = h.send("GET", "/den/compatible/manifest.json", None, &[("host", "den.example")]).await;
        assert_eq!(manifest.status(), StatusCode::NO_CONTENT);
        let (method, path, headers) = received.recv().await.unwrap();
        assert_eq!((method, path.as_str()), (Method::GET, "/den/compatible/manifest.json"));
        assert!(!headers.contains_key("x-den-library-member"));

        // The gate covers the whole combined addon, not only playback. Otherwise a stranger could fetch the
        // public config key, seal their own debrid account, and exercise Scout through this household's address.
        for path in ["/den/configure", "/den/compatible/stream/movie/tt1.json"] {
            let visitor = h.send("GET", path, None, &[("host", "den.example")]).await;
            assert_eq!(visitor.status(), StatusCode::NOT_FOUND, "{path}");
            assert!(received.try_recv().is_err(), "an untrusted {path} reached Hearth");
        }

        // LAN/tailnet requests retain the direct-addon behavior; only the public Web face needs the member proof.
        let local = h.send("GET", "/den/compatible/stream/movie/tt1.json", None, &[]).await;
        assert_eq!(local.status(), StatusCode::NO_CONTENT);
        let (method, path, _) = received.recv().await.unwrap();
        assert_eq!((method, path.as_str()), (Method::GET, "/den/compatible/stream/movie/tt1.json"));

        let claim = registered_library(&h).await;
        let open = h
            .send(
                "GET",
                "/den/compatible/stream/movie/tt1.json",
                None,
                &[("host", "den.example"), ("x-den-library-member", &claim)],
            )
            .await;
        assert_eq!(open.status(), StatusCode::NOT_FOUND);
        assert!(received.try_recv().is_err(), "an open-created library reached Hearth");

        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;
        let member = h
            .send(
                "GET",
                "/den/compatible/stream/movie/tt1.json",
                None,
                &[("host", "den.example"), ("x-den-library-member", &claim)],
            )
            .await;
        assert_eq!(member.status(), StatusCode::NO_CONTENT);
        let (method, path, _) = received.recv().await.unwrap();
        assert_eq!((method, path.as_str()), (Method::GET, "/den/compatible/stream/movie/tt1.json"));

        for (config, expected) in [
            ("compatible", StatusCode::OK),
            ("missing", StatusCode::NOT_FOUND),
            ("failing", StatusCode::SERVICE_UNAVAILABLE),
        ] {
            let response = h
                .send(
                    "GET",
                    &format!("/den/{config}/playback/capabilities"),
                    None,
                    &[
                        ("host", "den.example"),
                        ("x-den-library-member", &claim),
                        ("x-den-playback-sessions", "1"),
                        ("x-den-client", "web"),
                        ("x-den-client-version", "411"),
                        ("x-den-interface-locale", "sv-SE"),
                    ],
                )
                .await;
            assert_eq!(response.status(), expected);
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            assert!(!response.headers().contains_key(header::SET_COOKIE));
            let _ = crate::handler::tests::body_text(response).await;

            let (method, path, headers) = received.recv().await.unwrap();
            assert_eq!(method, Method::GET);
            assert_eq!(path, format!("/den/{config}/playback/capabilities"));
            assert_eq!(headers["x-den-edge-secret"], "edge-secret");
            assert_eq!(headers["x-den-playback-sessions"], "1");
            assert_eq!(headers["x-den-client"], "web");
            assert_eq!(headers["x-den-client-version"], "411");
            assert_eq!(headers["x-den-interface-locale"], "sv-SE");
            assert!(headers["x-den-owner"].to_str().unwrap().starts_with("household:"));
            assert!(headers["x-den-playback-grants"].to_str().unwrap().contains("deliver_remote"));
        }
    }

    #[test]
    fn remux_keeps_the_prefix_its_upstream_api_owns() {
        let relays = crate::parse_relays(
            "/scout=http://scout:8080, /remux=http://remux:8095, /den=http://hearth:8090",
        );
        assert_eq!(
            super::target(&relays, "/remux/session?x=1").as_deref(),
            Some("http://remux:8095/remux/session?x=1")
        );
        assert_eq!(
            super::target(&relays, "/scout/cfg/manifest.json").as_deref(),
            Some("http://scout:8080/cfg/manifest.json")
        );
        assert_eq!(
            super::target(&relays, "/den/cfg/playback").as_deref(),
            Some("http://hearth:8090/den/cfg/playback")
        );
    }

    #[test]
    fn only_one_strict_mount_relative_reel_capability_shape_can_select_transport() {
        let blob = "A".repeat(40);
        let tag = "b".repeat(24);
        let query = format!("s={tag}");
        let good = format!("m/s/{blob}?s={tag}");
        assert_eq!(super::reel_capability(&good), Some((blob.as_str(), query.as_str())));
        for bad in [
            format!("https://media.example/reel/m/s/{blob}?s={tag}"),
            format!("/reel/m/s/{blob}?s={tag}"),
            format!("/reel/m/n/{blob}?s={tag}"),
            format!("m/s/{blob}?s={tag}&x=1"),
            format!("m/s/{blob}?s=short"),
            format!("m/s/has%2Fslash?s={tag}"),
        ] {
            assert!(super::reel_capability(&bad).is_none(), "accepted {bad}");
        }
    }

    #[test]
    fn transport_attempts_keep_first_order_and_deduplicate_urls() {
        let mut attempts = Vec::new();
        super::push_reel_attempt(&mut attempts, ("lan", "https://media.example/reel/x".into()));
        super::push_reel_attempt(&mut attempts, ("public", "https://media.example/reel/x".into()));
        super::push_reel_attempt(&mut attempts, ("relay", "/reel/x".into()));
        assert_eq!(
            attempts,
            vec![("lan", "https://media.example/reel/x".into()), ("relay", "/reel/x".into())]
        );
    }

    #[tokio::test]
    async fn transport_request_is_strict_and_a_missing_validator_degrades_to_the_exact_relay() {
        let h = Harness::new();
        let capability = format!("m/s/{}?s={}", "A".repeat(40), "b".repeat(24));
        let answer = h
            .send(
                "POST",
                super::REEL_TRANSPORT,
                Some(json!({ "capability": capability }).to_string()),
                &[("content-type", "application/json")],
            )
            .await;
        assert_eq!(answer.status(), StatusCode::OK);
        let body = crate::handler::tests::body_json(answer).await;
        assert_eq!(body["capability"], capability);
        assert_eq!(body["attempts"], json!([{ "type": "relay", "url": format!("/reel/{capability}") }]));
        assert!(body.get("form").is_none());
        assert!(body.get("expires").is_none());

        let extra = h
            .send(
                "POST",
                super::REEL_TRANSPORT,
                Some(json!({ "capability": capability, "media": "not-allowed" }).to_string()),
                &[("content-type", "application/json")],
            )
            .await;
        assert_eq!(extra.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            h.send("GET", super::REEL_TRANSPORT, None, &[]).await.status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
    }

    /// On every public name `relay_with` refuses a trailer's bytes, so transport never offers the relay there: the
    /// web app's and the hosted TV app's answer with no relay, and the device API's serves no reel route at all.
    #[tokio::test]
    async fn no_public_name_is_offered_the_relay_it_refuses() {
        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "d.example");
        state.api_hosts = crate::parse_hosts("API_HOSTS", "d-api.example");
        state.tv_web_hosts = crate::parse_hosts("TV_WEB_HOSTS", "den-tv.example");
        let capability = format!("m/s/{}?s={}", "A".repeat(40), "b".repeat(24));
        for (host, want) in [
            ("d.example", Some(json!([]))),
            ("den-tv.example", Some(json!([]))),
            ("d-api.example", None),
            ("edge.lan.test:8094", Some(json!([{ "type": "relay", "url": format!("/reel/{capability}") }]))),
        ] {
            let answer = h
                .send(
                    "POST",
                    super::REEL_TRANSPORT,
                    Some(json!({ "capability": capability }).to_string()),
                    &[("content-type", "application/json"), ("host", host)],
                )
                .await;
            let Some(want) = want else {
                assert_eq!(answer.status(), StatusCode::NOT_FOUND, "{host}");
                continue;
            };
            let body = crate::handler::tests::body_json(answer).await;
            assert_eq!(body["attempts"], want, "{host}");
        }
    }

    #[tokio::test]
    async fn reels_explicit_signature_and_expiry_rejections_return_no_attempts() {
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let app = axum::Router::new().fallback(|req: axum::extract::Request| async move {
            if req.uri().path().contains(&"B".repeat(40)) {
                StatusCode::GONE
            } else {
                StatusCode::FORBIDDEN
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let mut h = Harness::new();
        Arc::get_mut(&mut h.state).unwrap().relays =
            crate::parse_relays(&format!("/reel=http://{upstream_addr}"));
        for (blob, status, message) in [
            ("A".repeat(40), StatusCode::FORBIDDEN, "invalid_media_capability"),
            ("B".repeat(40), StatusCode::GONE, "expired_media_capability"),
        ] {
            let answer = h
                .send(
                    "POST",
                    super::REEL_TRANSPORT,
                    Some(json!({ "capability": format!("m/s/{blob}?s={}", "b".repeat(24)) }).to_string()),
                    &[("content-type", "application/json")],
                )
                .await;
            assert_eq!(answer.status(), status);
            let body = crate::handler::tests::body_json(answer).await;
            assert_eq!(body["error"], message);
            assert!(body.get("attempts").is_none());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_valid_reel_capability_returns_public_then_relay_and_leases_only_the_observed_address() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let blob = "A".repeat(40);
        let tag = "b".repeat(24);
        let capability = format!("m/s/{blob}?s={tag}");
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let expected = format!("/_internal/validate/m/s/{blob}?s={tag}");
        let app = axum::Router::new().fallback(move |req: axum::extract::Request| {
            let expected = expected.clone();
            async move {
                assert_eq!(req.method(), axum::http::Method::GET);
                assert_eq!(req.uri().path_and_query().unwrap().as_str(), expected);
                axum::http::Response::builder()
                    .status(StatusCode::NO_CONTENT)
                    .header("x-den-media-form", "progressive")
                    .header("x-den-media-expires", "4000000000")
                    .body(axum::body::Body::empty())
                    .unwrap()
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let dir = crate::handler::tests::temp_dir();
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("listener.sock");
        let unix = tokio::net::UnixListener::bind(&socket).unwrap();
        let (sent, received) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (stream, _) = unix.accept().await.unwrap();
            let mut stream = BufReader::new(stream);
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            let _ = sent.send(line);
            stream.into_inner().write_all(b"ok\n").await.unwrap();
        });

        let mut h = Harness::in_dir(dir);
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/reel=http://{upstream_addr}"));
        state.public_media_base = Some("https://media.example".into());
        state.public_media_socket = Some(socket);
        state.trusted_proxies.push("192.168.1.9".parse().unwrap());
        let answer = h
            .send(
                "POST",
                super::REEL_TRANSPORT,
                Some(json!({ "capability": capability }).to_string()),
                &[("x-forwarded-for", "8.8.8.8"), ("content-type", "application/json")],
            )
            .await;
        assert_eq!(answer.status(), StatusCode::OK);
        assert_eq!(answer.headers()["cache-control"], "no-store");
        let body = crate::handler::tests::body_json(answer).await;
        assert_eq!(body["v"], 2);
        assert_eq!(body["capability"], capability);
        assert_eq!(body["form"], "progressive");
        assert_eq!(body["expires"], 4_000_000_000u64);
        assert_eq!(
            body["attempts"],
            json!([
                { "type": "public", "url": format!("https://media.example/reel/{capability}") },
                { "type": "relay", "url": format!("/reel/{capability}") },
            ])
        );
        let lease: serde_json::Value = serde_json::from_str(received.await.unwrap().trim()).unwrap();
        assert_eq!(lease, json!({ "lease": "reel", "source": "8.8.8.8" }));
    }

    /// A trailer quietly falls back to the relay when the listener helper does not answer, so `/health` is the only
    /// place that says so; it recovers once the helper answers again, and a refusal is an answer.
    #[cfg(unix)]
    #[tokio::test]
    async fn health_is_degraded_while_the_public_listener_helper_does_not_answer() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let app = axum::Router::new().fallback(|| async {
            axum::http::Response::builder()
                .status(StatusCode::NO_CONTENT)
                .header("x-den-media-form", "progressive")
                .header("x-den-media-expires", "4000000000")
                .body(axum::body::Body::empty())
                .unwrap()
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let dir = crate::handler::tests::temp_dir();
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("listener.sock");
        let mut h = Harness::in_dir(dir);
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/reel=http://{upstream_addr}"));
        state.public_media_base = Some("https://media.example".into());
        state.public_media_socket = Some(socket.clone());
        state.trusted_proxies.push("192.168.1.9".parse().unwrap());
        let capability = format!("m/s/{}?s={}", "A".repeat(40), "b".repeat(24));
        let transport = || {
            h.send(
                "POST",
                super::REEL_TRANSPORT,
                Some(json!({ "capability": capability }).to_string()),
                &[("x-forwarded-for", "8.8.8.8"), ("content-type", "application/json")],
            )
        };

        // Configured, and nothing asked yet: there is nothing to report.
        assert_eq!(h.call("GET", "/health", None).await, (StatusCode::OK, json!({ "status": "ok" })));

        // The socket is configured but nothing listens on it, as when its systemd unit has failed.
        let body = crate::handler::tests::body_json(transport().await).await;
        assert_eq!(body["attempts"], json!([{ "type": "relay", "url": format!("/reel/{capability}") }]));
        let health = h.send("GET", "/health", None, &[]).await;
        assert_eq!(health.status(), StatusCode::OK);
        assert_eq!(health.headers()["x-den-degraded"], "public_listener_unavailable");
        assert_eq!(
            crate::handler::tests::body_json(health).await,
            json!({ "status": "degraded", "reason": "public_listener_unavailable" })
        );

        let unix = tokio::net::UnixListener::bind(&socket).unwrap();
        tokio::spawn(async move {
            for answer in [b"no\n", b"ok\n"] {
                let (stream, _) = unix.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                stream.read_line(&mut String::new()).await.unwrap();
                stream.into_inner().write_all(answer).await.unwrap();
            }
        });
        for attempts in [1, 2] {
            let body = crate::handler::tests::body_json(transport().await).await;
            assert_eq!(body["attempts"].as_array().unwrap().len(), attempts);
            let health = h.send("GET", "/health", None, &[]).await;
            assert!(health.headers().get("x-den-degraded").is_none());
            assert_eq!(crate::handler::tests::body_json(health).await, json!({ "status": "ok" }));
        }
    }

    #[tokio::test]
    async fn a_valid_ipv6_transport_keeps_relay_while_asking_for_a_hint() {
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let app = axum::Router::new().fallback(|| async {
            axum::http::Response::builder()
                .status(StatusCode::NO_CONTENT)
                .header("x-den-media-form", "hls-proxy")
                .header("x-den-media-expires", "4000000000")
                .body(axum::body::Body::empty())
                .unwrap()
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });
        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/reel=http://{upstream_addr}"));
        state.public_media_base = Some("https://media.example".into());
        state.public_media_socket = Some(h.dir.join("unused.sock"));
        state.trusted_proxies.push("192.168.1.9".parse().unwrap());
        let capability = format!("m/s/{}?s={}", "A".repeat(40), "b".repeat(24));
        let body = json!({
            "capability": capability
        });
        let answer = h
            .send(
                "POST",
                super::REEL_TRANSPORT,
                Some(body.to_string()),
                &[("x-forwarded-for", "2001:4860:4860::8888"), ("content-type", "application/json")],
            )
            .await;
        assert_eq!(answer.status(), StatusCode::OK);
        let body = crate::handler::tests::body_json(answer).await;
        assert_eq!(body["ipv4HintWanted"], true);
        assert_eq!(body["attempts"], json!([{ "type": "relay", "url": format!("/reel/{capability}") }]));

        let answer = h
            .send(
                "POST",
                super::REEL_TRANSPORT,
                Some(json!({ "capability": capability }).to_string()),
                &[("x-forwarded-for", "8.8.8.8"), ("content-type", "application/json")],
            )
            .await;
        assert_eq!(answer.status(), StatusCode::OK);
        let body = crate::handler::tests::body_json(answer).await;
        assert_eq!(body["form"], "hls-proxy");
        assert_eq!(body["expires"], 4_000_000_000u64);
        assert_eq!(body["attempts"], json!([{ "type": "relay", "url": format!("/reel/{capability}") }]));
    }

    /// As a remux session does: the home-network origin goes only to a browser behind the home's router — seen as the
    /// home address, or IPv6 with the home address as its hint — and never to anyone else.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_reel_activation_names_the_lan_base_only_behind_the_home_router() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let app = axum::Router::new().fallback(|| async {
            axum::http::Response::builder()
                .status(StatusCode::NO_CONTENT)
                .header("x-den-media-form", "progressive")
                .header("x-den-media-expires", "4000000000")
                .body(axum::body::Body::empty())
                .unwrap()
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });
        let dir = crate::handler::tests::temp_dir();
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("listener.sock");
        let unix = tokio::net::UnixListener::bind(&socket).unwrap();
        tokio::spawn(async move {
            loop {
                let (stream, _) = unix.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                stream.into_inner().write_all(b"ok\n").await.unwrap();
            }
        });

        let mut h = Harness::in_dir(dir);
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/reel=http://{upstream_addr}"));
        // An address literal names the home without a lookup; routable, since activation refuses private ranges.
        state.public_media_base = Some("https://8.8.4.4".into());
        state.lan_media_base = Some("https://lan.media.example:8449".into());
        state.public_media_socket = Some(socket);
        state.trusted_proxies.push("192.168.1.9".parse().unwrap());
        let media = format!("/reel/m/s/{}?s={}", "A".repeat(40), "b".repeat(24));
        for (visitor, body, home) in [
            ("8.8.4.4", json!({ "media": media }), true),
            ("2001:4860:4860::8888", json!({ "media": media, "ipv4Hint": "8.8.4.4" }), true),
            ("8.8.8.8", json!({ "media": media }), false),
        ] {
            let answer = h
                .send(
                    "POST",
                    super::REEL_ACTIVATE,
                    Some(body.to_string()),
                    &[("x-forwarded-for", visitor), ("content-type", "application/json")],
                )
                .await;
            assert_eq!(answer.status(), StatusCode::OK, "{visitor}");
            let body = crate::handler::tests::body_json(answer).await;
            assert_eq!(body["publicBase"], "https://8.8.4.4", "{visitor}");
            if home {
                assert_eq!(body["lanBase"], "https://lan.media.example:8449", "{visitor}");
            } else {
                assert!(body.get("lanBase").is_none(), "{visitor}: {body}");
            }
        }
        let capability = media.strip_prefix("/reel/").unwrap();
        let answer = h
            .send(
                "POST",
                super::REEL_TRANSPORT,
                Some(json!({ "capability": capability }).to_string()),
                &[("x-forwarded-for", "8.8.4.4"), ("content-type", "application/json")],
            )
            .await;
        assert_eq!(answer.status(), StatusCode::OK);
        let body = crate::handler::tests::body_json(answer).await;
        assert_eq!(
            body["attempts"],
            json!([
                { "type": "lan", "url": format!("https://lan.media.example:8449/reel/{capability}") },
                { "type": "public", "url": format!("https://8.8.4.4/reel/{capability}") },
                { "type": "relay", "url": format!("/reel/{capability}") },
            ])
        );
    }

    #[tokio::test]
    async fn invalid_reel_capabilities_consume_no_ipv6_hint_state() {
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let app = axum::Router::new().fallback(|| async {
            crate::handler::json_reply(StatusCode::FORBIDDEN, &json!({ "error": "invalid_media_capability" }))
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/reel=http://{upstream_addr}"));
        state.public_media_base = Some("https://media.example".into());
        state.public_media_socket = Some(h.dir.join("unused.sock"));
        state.trusted_proxies.push("192.168.1.9".parse().unwrap());
        let media = format!("/reel/m/s/{}?s={}", "A".repeat(40), "b".repeat(24));

        // Model expired/revoked/forged capabilities from different /64s and with different otherwise-valid hints.
        // Reel is the authority for all three; none may consume either the per-bucket or global hint bound.
        for (visitor, hint) in
            [("2001:4860:1::1", "8.8.8.8"), ("2001:4860:2::1", "8.8.4.4"), ("2001:4860:3::1", "9.9.9.9")]
        {
            let answer = h
                .send(
                    "POST",
                    super::REEL_ACTIVATE,
                    Some(json!({ "media": media, "ipv4Hint": hint }).to_string()),
                    &[("x-forwarded-for", visitor), ("content-type", "application/json")],
                )
                .await;
            assert_eq!(answer.status(), StatusCode::FORBIDDEN);
        }
        assert!(crate::lock(&h.state.reel_hints).is_empty());
    }

    #[test]
    fn public_reel_hint_buckets_are_globally_bounded_and_expire() {
        let h = Harness::new();
        let address = "8.8.8.8".parse().unwrap();
        for n in 0..super::REEL_HINT_BUCKETS {
            assert!(super::allow_reel_hint(&h.state, &format!("2001:4860:{n:x}::/64"), address));
        }
        assert!(
            super::allow_reel_hint(&h.state, "2001:4860:0::/64", address),
            "a known bucket still refreshes at the cap"
        );
        assert!(!super::allow_reel_hint(&h.state, "2001:4860:ffff::/64", address));
        h.advance(super::MEMBER_HINT_TTL_MS);
        assert!(super::allow_reel_hint(&h.state, "2001:4860:ffff::/64", address));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_ipv6_visitor_gets_the_wide_scope_and_an_ipv4_visitor_its_own_address() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let dir = crate::handler::tests::temp_dir();
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("listener.sock");
        let unix = tokio::net::UnixListener::bind(&socket).unwrap();
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            loop {
                let (stream, _) = unix.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                let _ = sent.send(line);
                stream.into_inner().write_all(b"ok\n").await.unwrap();
            }
        });

        for source in ["2001:db8::7", "203.0.113.7"] {
            let source: std::net::IpAddr = source.parse().unwrap();
            let wide = super::listener_scope(false, false, source).starts_with("wide:");
            assert_eq!(super::open_public_listener(&socket, source, wide).await, Some(true));
        }
        let scope =
            |line: String| serde_json::from_str::<serde_json::Value>(line.trim()).unwrap()["scope"].clone();
        assert_eq!(scope(received.recv().await.unwrap()), "cast");
        assert_eq!(scope(received.recv().await.unwrap()), "browser");
    }

    #[tokio::test]
    async fn subtitle_resync_is_authenticated_bounded_and_does_not_open_media_relay() {
        use crate::handler::tests::body_json;
        use sha2::{Digest, Sha256};
        let sid = "a".repeat(22);
        let sig = "b".repeat(22);
        let root = format!("/remux/s/{sid}/{sig}");
        let align = format!("{root}/subtitle-resync");
        let staged = format!("{root}/sub0.aligned.vtt");
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = upstream.local_addr().unwrap();
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let expected_root = root.clone();
        let app = axum::Router::new().fallback(move |req: Request| {
            let sent = sent.clone();
            let root = expected_root.clone();
            async move {
                let (parts, body) = req.into_parts();
                let body = axum::body::to_bytes(body, 1024).await.unwrap();
                let input: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
                let path = parts.uri.path().to_owned();
                sent.send((parts.method, path.clone(), parts.headers, body)).unwrap();
                let (status, body) = if !path.starts_with(&root) {
                    (StatusCode::FORBIDDEN, "bad signature upstream-secret".to_owned())
                } else if path.ends_with("sub0.aligned.vtt") {
                    (StatusCode::OK, "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nAligned\n".to_owned())
                } else if path.ends_with("sub1.aligned.vtt") {
                    (StatusCode::OK, "V".repeat(4 * 1024 * 1024 + 1))
                } else if path.ends_with("sub2.aligned.vtt") {
                    (StatusCode::OK, "media bytes are not VTT".to_owned())
                } else if input["checkOnly"] == true {
                    (StatusCode::OK, json!({"supported":true,"hashMatch":false,"source":"opensubtitles","secret":"upstream-secret"}).to_string())
                } else if input["rendition"] == 1 {
                    (StatusCode::CONFLICT, "provider error upstream-secret".to_owned())
                } else if input["rendition"] == 2 {
                    (StatusCode::OK, "J".repeat(4097))
                } else if input["rendition"] == 3 {
                    (StatusCode::OK, json!({"url":"https://provider.invalid/secret", "offsetMs":0,"viaSparse":false}).to_string())
                } else {
                    (StatusCode::OK, json!({"url":format!("{root}/sub0.aligned.vtt"),"offsetMs":-1250,"viaSparse":true,"secret":"upstream-secret"}).to_string())
                };
                let mut response = Response::new(Body::from(body));
                *response.status_mut() = status;
                response.headers_mut().insert("cache-control", "public,max-age=600".parse().unwrap());
                response.headers_mut().insert("set-cookie", "upstream-secret".parse().unwrap());
                response
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });
        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        // The grant below lends Scout, which a deployment lends only where it relays it.
        state.relays = crate::parse_relays(&format!("/remux=http://{addr}, /scout=http://127.0.0.1:9"));
        state.remux_edge_secret = Some("edge-secret".into());
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "d.example");
        state.tv_web_hosts = crate::parse_hosts("TV_WEB_HOSTS", "den-tv.example");
        let claim = registered_library(&h).await;
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;
        let selection = json!({"rendition":0,"audioTrack":0}).to_string();
        for host in ["d.example", "den-tv.example"] {
            assert_eq!(
                h.send("POST", &align, Some(selection.clone()), &[("host", host)]).await.status(),
                StatusCode::NOT_FOUND
            );
            assert_eq!(h.send("GET", &staged, None, &[("host", host)]).await.status(), StatusCode::NOT_FOUND);
        }
        assert!(received.try_recv().is_err());
        let member = [("host", "d.example"), ("x-den-library-member", claim.as_str())];
        let aligned = h.send("POST", &align, Some(selection.clone()), &member).await;
        assert_eq!(aligned.status(), StatusCode::OK);
        assert_eq!(aligned.headers()["cache-control"], "no-store");
        assert!(!aligned.headers().contains_key("set-cookie"));
        assert_eq!(body_json(aligned).await, json!({"url":staged,"offsetMs":-1250,"viaSparse":true}));
        let (_, path, headers, body) = received.recv().await.unwrap();
        assert_eq!(path, align);
        assert_eq!(headers["x-den-edge-secret"], "edge-secret");
        assert!(!headers.contains_key("x-den-library-member"));
        assert_eq!(body, selection);

        let made = h
            .send(
                "POST",
                &format!("/lib/{LIB}/grants"),
                Some(
                    json!({"name":"Guest", "addons":["scout"],"installs":{"scout":"S".repeat(64)}})
                        .to_string(),
                ),
                &[("x-den-library-member", &claim)],
            )
            .await;
        assert_eq!(made.status(), StatusCode::CREATED);
        let made = body_json(made).await;
        let secret = "a".repeat(43);
        let hash = crate::oauth::b64url(&Sha256::digest(secret.as_bytes()));
        let redeemed = h
            .send(
                "POST",
                "/grant/redeem",
                Some(json!({"code":made["code"],"secretHash":hash}).to_string()),
                &[],
            )
            .await;
        assert_eq!(redeemed.status(), StatusCode::OK);
        let guest_claim = format!("{}:{secret}", made["gid"].as_str().unwrap());
        let guest = [("host", "d.example"), ("x-den-grant", guest_claim.as_str())];
        let checked = h
            .send(
                "POST",
                &align,
                Some(json!({"rendition":0,"audioTrack":0,"checkOnly":true}).to_string()),
                &guest,
            )
            .await;
        assert_eq!(checked.status(), StatusCode::OK);
        assert_eq!(
            body_json(checked).await,
            json!({"supported":true,"hashMatch":false,"source":"opensubtitles"})
        );
        let (_, _, headers, body) = received.recv().await.unwrap();
        assert_eq!(headers["x-den-owner"], format!("grant:{}", made["gid"].as_str().unwrap()));
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            json!({"rendition":0,"audioTrack":0,"checkOnly":true}),
            "guest install/owner fields must not enter the strict body"
        );
        assert!(!headers.contains_key("x-den-grant"));
        for auth in [&member, &guest] {
            let subtitle = h.send("GET", &staged, None, auth).await;
            assert_eq!(subtitle.status(), StatusCode::OK);
            assert_eq!(subtitle.headers()["cache-control"], "no-store");
            assert_eq!(subtitle.headers()["content-type"], "text/vtt; charset=utf-8");
            let text = axum::body::to_bytes(subtitle.into_body(), 4096).await.unwrap();
            assert!(text.starts_with(b"WEBVTT\n"));
            received.recv().await.unwrap();
            for path in [
                format!("{root}/master.m3u8"),
                format!("{root}/v/0.ts"),
                format!("{root}/sub0.vtt"),
                format!("{root}/sub00.aligned.vtt"),
                format!("{align}?url=http://provider.invalid"),
            ] {
                assert_eq!(h.send("GET", &path, None, auth).await.status(), StatusCode::NOT_FOUND);
            }
            assert_eq!(h.send("GET", &align, None, auth).await.status(), StatusCode::NOT_FOUND);
            assert_eq!(
                h.send("POST", &staged, Some(selection.clone()), auth).await.status(),
                StatusCode::NOT_FOUND
            );
            for bad in [
                json!({"rendition":-1,"audioTrack":0}),
                json!({"rendition":0.5,"audioTrack":0}),
                json!({"rendition":8,"audioTrack":0}),
                json!({"rendition":0,"audioTrack":4096}),
                json!({"rendition":0,"audioTrack":0,"checkOnly":"true"}),
                json!({"rendition":0,"audioTrack":0,"scout":"secret"}),
            ] {
                assert_eq!(
                    h.send("POST", &align, Some(bad.to_string()), auth).await.status(),
                    StatusCode::BAD_REQUEST
                );
            }
            assert_eq!(
                h.send("POST", &align, Some(" ".repeat(1025)), auth).await.status(),
                StatusCode::PAYLOAD_TOO_LARGE
            );
        }
        assert!(received.try_recv().is_err(), "refused requests must not reach Hearth");
        for (rendition, status, error) in [
            (1, StatusCode::CONFLICT, "unsupported"),
            (2, StatusCode::BAD_GATEWAY, "addon_answer_unreadable"),
            (3, StatusCode::BAD_GATEWAY, "alignment_failed"),
        ] {
            let failed = h
                .send(
                    "POST",
                    &align,
                    Some(json!({"rendition":rendition,"audioTrack":0}).to_string()),
                    &member,
                )
                .await;
            assert_eq!(failed.status(), status);
            assert_eq!(failed.headers()["cache-control"], "no-store");
            assert_eq!(body_json(failed).await, json!({"error":error}));
            received.recv().await.unwrap();
        }
        for rendition in [1, 2] {
            let failed = h.send("GET", &format!("{root}/sub{rendition}.aligned.vtt"), None, &member).await;
            assert_eq!(failed.status(), StatusCode::BAD_GATEWAY);
            received.recv().await.unwrap();
        }
        let wrong_signature = format!("/remux/s/{sid}/{}/sub0.aligned.vtt", "c".repeat(22));
        let rejected = h.send("GET", &wrong_signature, None, &member).await;
        assert_eq!(rejected.status(), StatusCode::NOT_FOUND);
        assert_eq!(body_json(rejected).await, json!({"error":"not_found"}));
        assert_eq!(received.recv().await.unwrap().1, wrong_signature, "Hearth validates the signature");
    }

    #[tokio::test]
    async fn public_remux_is_members_only_and_control_only() {
        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays("/remux=http://127.0.0.1:9");
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");

        assert_eq!(
            h.send("GET", "/remux/health", None, &[("host", "den.example")]).await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            h.send("GET", "/remux/video", None, &[("host", "den.example")]).await.status(),
            StatusCode::NOT_FOUND
        );

        let claim = registered_library(&h).await;
        let open_mode = h
            .send("GET", "/remux/health", None, &[("host", "den.example"), ("x-den-library-member", &claim)])
            .await;
        assert_eq!(open_mode.status(), StatusCode::NOT_FOUND, "public remux requires members mode");

        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;
        let relayed = h
            .send("GET", "/remux/health", None, &[("host", "den.example"), ("x-den-library-member", &claim)])
            .await;
        assert_eq!(relayed.status(), StatusCode::BAD_GATEWAY, "member reached the absent upstream");
    }

    #[tokio::test]
    async fn retired_config_exchange_never_reaches_hearth_on_any_face() {
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let app = axum::Router::new().fallback(move || {
            let sent = sent.clone();
            async move {
                sent.send(()).unwrap();
                StatusCode::OK
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });
        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/den=http://{upstream_addr}"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "d.example");
        state.api_hosts = crate::parse_hosts("API_HOSTS", "d-api.example");
        state.tv_web_hosts = crate::parse_hosts("TV_WEB_HOSTS", "d-tv.example");
        state.web_origins = vec!["https://d.example".into()];
        state.den_playback_enabled = true;
        let claim = registered_library(&h).await;
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;
        for host in ["den.lan", "d.example", "d-api.example", "d-tv.example"] {
            for method in ["GET", "POST", "OPTIONS"] {
                let response = h
                    .send(
                        method,
                        "/den/migrate",
                        Some("{}".into()),
                        &[
                            ("host", host),
                            ("origin", "https://d.example"),
                            ("access-control-request-method", "POST"),
                            ("content-type", "application/json"),
                            ("x-den-library-member", &claim),
                            ("x-den-migration-owner", "1"),
                        ],
                    )
                    .await;
                assert_eq!(response.status(), StatusCode::NOT_FOUND, "{host} {method}");
                assert!(!response.headers().contains_key("access-control-allow-methods"));
                assert!(received.try_recv().is_err(), "retired exchange reached upstream");
            }
        }
    }

    #[tokio::test]
    async fn public_den_playback_is_household_only_and_forwards_only_its_trusted_headers() {
        use axum::http::{header, HeaderValue};
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let app = axum::Router::new().fallback(move |req: Request| {
            let sent = sent.clone();
            async move {
                let (parts, body) = req.into_parts();
                let body = axum::body::to_bytes(body, super::GUEST_BODY_BYTES).await.unwrap();
                sent.send((parts.headers, body)).unwrap();
                let mut response = Response::new(Body::from(
                    json!({
                        "v": 1,
                        "availability": "unavailable",
                        "allowedActions": ["close", "retry"],
                        "failure": {"code":"temporarily_unavailable","scope":"source","displayText":"Try again."}
                    })
                    .to_string(),
                ));
                response
                    .headers_mut()
                    .insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
                response
                    .headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=300"));
                response.headers_mut().insert(header::ETAG, HeaderValue::from_static("\"provider\""));
                response.headers_mut().insert(header::VARY, HeaderValue::from_static("authorization"));
                response
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/den=http://{upstream_addr}"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        state.den_playback_enabled = true;
        state.remux_edge_secret = Some("real-edge-secret".into());

        let body = json!({
            "v": 1,
            "requestId": "attempt-1",
            "audio": "automatic",
            "subtitle": "off"
        })
        .to_string();
        let visitor = h
            .send(
                "PUT",
                "/den/config/playback/sessions/session_opaque/tracks",
                Some(body.clone()),
                &[("host", "den.example"), ("content-type", "application/json")],
            )
            .await;
        assert_eq!(visitor.status(), StatusCode::NOT_FOUND);
        assert!(received.try_recv().is_err(), "a visitor reached Hearth");
        let claim = registered_library(&h).await;
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;
        let answer = h
            .send(
                "PUT",
                "/den/config/playback/sessions/session_opaque/tracks",
                Some(body),
                &[
                    ("host", "den.example"),
                    ("content-type", "application/json"),
                    ("x-den-library-member", &claim),
                    ("if-none-match", "\"cached\""),
                    ("accept-encoding", "gzip"),
                    ("x-den-edge-secret", "forged"),
                    ("x-den-owner", "forged"),
                    ("x-den-playback-grants", "forged"),
                    ("x-den-playback-sessions", "1"),
                    ("x-den-client", "web"),
                    ("x-den-client-version", "411"),
                    ("x-den-interface-locale", "en-US"),
                ],
            )
            .await;
        assert_eq!(answer.status(), StatusCode::OK);
        assert_eq!(answer.headers()[header::CACHE_CONTROL], "no-store");
        assert!(!answer.headers().contains_key(header::ETAG));
        assert!(!answer.headers().contains_key(header::VARY));
        let (headers, _) = received.recv().await.unwrap();
        assert_eq!(headers["x-den-edge-secret"], "real-edge-secret");
        assert!(headers["x-den-owner"].to_str().unwrap().starts_with("household:"));
        assert!(headers["x-den-playback-grants"].to_str().unwrap().contains("deliver_remote"));
        assert_eq!(headers["x-den-playback-sessions"], "1");
        assert_eq!(headers["x-den-client-version"], "411");
        assert_eq!(headers[header::ACCEPT_ENCODING], "identity");
        assert!(!headers.contains_key(header::IF_NONE_MATCH));
        assert!(!headers.contains_key("x-den-public-session"));
    }

    #[tokio::test]
    async fn a_public_play_ticket_needs_no_membership_and_hands_its_https_redirect_to_the_player() {
        use axum::http::{header, HeaderValue};
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let app = axum::Router::new().fallback(move |req: Request| async move {
            let target = match req.uri().path() {
                "/den/p/plain-target" => "http://192.168.1.2/media",
                _ => "https://cdn.example/dld/1?token=t",
            };
            let mut response = Response::new(Body::empty());
            *response.status_mut() = StatusCode::FOUND;
            response.headers_mut().insert(header::LOCATION, HeaderValue::from_static(target));
            response
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/den=http://{upstream_addr}"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        registered_library(&h).await;
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;
        let public = [("host", "den.example")];

        let ticket = h.send("GET", "/den/p/NPIXq-J_0", None, &public).await;
        assert_eq!(ticket.status(), StatusCode::FOUND);
        assert_eq!(ticket.headers()[header::LOCATION], "https://cdn.example/dld/1?token=t");
        // Never a plain address, which would point a player outside at this side of the relay.
        let plain = h.send("GET", "/den/p/plain-target", None, &public).await;
        assert_eq!(plain.status(), StatusCode::FOUND);
        assert!(!plain.headers().contains_key(header::LOCATION));
        // Everything else under `/den` keeps the household gate, and no other route's redirect crosses.
        let stream = h.send("GET", "/den/cfg/stream/movie/tt1.json", None, &public).await;
        assert_eq!(stream.status(), StatusCode::NOT_FOUND);
        let nested = h.send("GET", "/den/p/a/b", None, &public).await;
        assert_eq!(nested.status(), StatusCode::NOT_FOUND);
        assert!(super::play_ticket_path("/den/p/abc_-1"));
        assert!(!super::play_ticket_path("/den/p/"));
        assert!(!super::play_ticket_path("/den/cfg/p/abc"));
    }

    #[tokio::test]
    async fn an_early_stream_list_is_asked_of_scout_alone_and_stays_unstored() {
        use axum::http::{header, HeaderValue};
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = upstream.local_addr().unwrap();
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let app = axum::Router::new().fallback(move |req: Request| {
            let sent = sent.clone();
            async move {
                sent.send((req.uri().path().to_owned(), req.headers().clone())).unwrap();
                let mut reply = crate::handler::json_reply(StatusCode::OK, &json!({ "streams": [] }));
                reply.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                reply
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let mut h = Harness::new();
        Arc::get_mut(&mut h.state).unwrap().relays =
            crate::parse_relays(&format!("/scout=http://{addr},/den=http://{addr},/atlas=http://{addr}"));
        let lan = ("host", "192.0.2.10:8094");
        for (path, forwarded) in [
            ("/scout/cfg/stream/movie/tt1.json", true),
            ("/den/cfg/stream/movie/tt1.json", true),
            ("/atlas/cfg/stream/movie/tt1.json", false),
        ] {
            let early = h.send("GET", path, None, &[lan, ("x-den-early-answer", "1")]).await;
            assert_eq!(early.status(), StatusCode::OK, "{path}");
            assert_eq!(early.headers()[header::CACHE_CONTROL], "no-store", "{path}");
            let (asked, headers) = received.recv().await.unwrap();
            assert!(asked.ends_with("/stream/movie/tt1.json"), "{asked}");
            assert_eq!(headers.contains_key("x-den-early-answer"), forwarded, "{path}");
        }
        // Only the one value scout reads, and nothing on a request that did not ask.
        h.send("GET", "/scout/cfg/stream/movie/tt1.json", None, &[lan, ("x-den-early-answer", "yes")]).await;
        assert!(!received.recv().await.unwrap().1.contains_key("x-den-early-answer"));
        h.send("GET", "/scout/cfg/stream/movie/tt1.json", None, &[lan]).await;
        assert!(!received.recv().await.unwrap().1.contains_key("x-den-early-answer"));
    }

    #[tokio::test]
    async fn lan_den_playback_is_trusted_but_not_marked_as_managed_public_playback() {
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let app = axum::Router::new().fallback(move |req: Request| {
            let sent = sent.clone();
            async move {
                sent.send(req.headers().clone()).unwrap();
                crate::handler::json_reply(StatusCode::OK, &json!({ "url": "https://flux.tb-cdn.io/x.m3u8" }))
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/den=http://{upstream_addr}"));
        state.den_playback_enabled = true;
        state.remux_edge_secret = Some("real-edge-secret".into());
        let answer = h
            .send(
                "POST",
                "/den/config/playback/sessions",
                Some("{}".into()),
                &[("host", "192.0.2.10:8094"), ("content-type", "application/json")],
            )
            .await;
        assert_eq!(answer.status(), StatusCode::OK);
        let headers = received.recv().await.unwrap();
        assert_eq!(headers["x-den-edge-secret"], "real-edge-secret");
        assert_eq!(headers["x-den-owner"], "edge:lan");
        assert!(headers["x-den-playback-grants"].to_str().unwrap().contains("deliver_lan"));
        assert!(!headers.contains_key("x-den-managed-playback"));
        assert!(!headers.contains_key("x-den-public-session"));
    }

    #[tokio::test]
    async fn neutral_playback_bounds_both_the_request_and_collected_answer() {
        use axum::http::{header, HeaderValue};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let requests = Arc::new(AtomicUsize::new(0));
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let app = axum::Router::new().fallback({
            let requests = Arc::clone(&requests);
            move || {
                let requests = Arc::clone(&requests);
                async move {
                    requests.fetch_add(1, Ordering::Relaxed);
                    let mut response =
                        Response::new(Body::from(vec![b'x'; super::PUBLIC_SESSION_MAX_BYTES + 1]));
                    response
                        .headers_mut()
                        .insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
                    response
                }
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/den=http://{upstream_addr}"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        state.den_playback_enabled = true;
        state.remux_edge_secret = Some("edge-secret".into());
        let claim = registered_library(&h).await;
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;
        let headers = [
            ("host", "den.example"),
            ("content-type", "application/json"),
            ("x-den-library-member", claim.as_str()),
        ];

        let too_large = h
            .send(
                "PUT",
                "/den/config/playback/sessions/session_opaque/tracks",
                Some("x".repeat(16 * 1024 + 1)),
                &headers,
            )
            .await;
        assert_eq!(too_large.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(requests.load(Ordering::Relaxed), 0, "an oversized request reached Hearth");

        let answer = h
            .send("PUT", "/den/config/playback/sessions/session_opaque/tracks", Some("{}".into()), &headers)
            .await;
        assert_eq!(answer.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(requests.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn a_segment_scan_is_relayed_and_nothing_else_under_segments() {
        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays("/remux=http://127.0.0.1:9");
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        let lan = [("host", "192.0.2.10:8094"), ("content-type", "application/json")];
        let body =
            || Some(json!({ "imdb": "tt1", "season": 1, "episode": 2, "scout": "http://x/c" }).to_string());

        let scan = h.send("POST", "/remux/segments/scan", body(), &lan).await;
        assert_eq!(scan.status(), StatusCode::BAD_GATEWAY, "the scan reached the absent upstream");
        let read = h.send("GET", "/remux/segments/scan", None, &lan).await;
        assert_eq!(read.status(), StatusCode::NOT_FOUND);
        let other = h.send("POST", "/remux/segments/tt1/1/2", body(), &lan).await;
        assert_eq!(other.status(), StatusCode::NOT_FOUND);
    }

    /// A public session is never created unless its small answer already has space in the process-wide collection
    /// budget. Refusing before the upstream request avoids leaving a live remux session whose playlist was discarded.
    #[tokio::test]
    async fn a_public_session_reserves_its_answer_before_it_is_created() {
        let requests = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = axum::Router::new().fallback({
            let requests = Arc::clone(&requests);
            move || {
                let requests = Arc::clone(&requests);
                async move {
                    requests.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    (StatusCode::CREATED, r#"{"playlist":"should-not-exist"}"#)
                }
            }
        });
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/remux=http://{addr}"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        state.public_media_base = Some("https://203.0.113.10".into());
        state.public_media_socket = Some(h.dir.join("unused-listener.sock"));
        state.relay_collect_budget = Arc::new(tokio::sync::Semaphore::new(0));
        let claim = registered_library(&h).await;
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;

        let answer = h
            .send(
                "POST",
                "/remux/session",
                Some(json!({ "player": "cast" }).to_string()),
                &[
                    ("host", "den.example"),
                    ("content-type", "application/json"),
                    ("x-den-library-member", &claim),
                ],
            )
            .await;
        assert_eq!(answer.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            requests.load(std::sync::atomic::Ordering::Relaxed),
            0,
            "den-remux was not asked to create a session"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn neutral_remote_native_and_receiver_sessions_preopen_and_rewrite_only_signed_delivery() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let sid = "A".repeat(22);
        let sig = "b".repeat(22);
        let playlist = format!("/remux/s/{sid}/{sig}/master.m3u8");
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let answer = playlist.clone();
        let app = axum::Router::new().fallback(move |req: axum::extract::Request| {
            let answer = answer.clone();
            async move {
                assert_eq!(req.method(), Method::POST);
                assert_eq!(req.uri().path(), "/den/config/playback/sessions");
                assert_eq!(req.headers()["x-den-edge-secret"], "edge-secret");
                assert_eq!(req.headers()["x-den-playback-sessions"], "1");
                assert_eq!(req.headers()["x-den-managed-playback"], "1");
                assert!(req.headers()["x-den-owner"].to_str().unwrap().starts_with("household:"));
                assert!(req.headers()["x-den-playback-grants"].to_str().unwrap().contains("deliver_remote"));
                crate::handler::json_reply(
                    StatusCode::OK,
                    &json!({
                        "v":1,
                        "availability":"ready",
                        "allowedActions":["close","renew","replace","select_tracks"],
                        "sessionId":"session_opaque",
                        "continuityId":"continuity_opaque",
                        "receiptId":"receipt_opaque",
                        "delivery":{"kind":"remote","url":answer},
                        "tracks":{"audio":[],"subtitles":[],"selection":{
                            "audio":{"active":null,"requested":"automatic","fallback":false},
                            "subtitle":{"active":null,"requested":"off","fallback":false}
                        }}
                    }),
                )
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let mut h = Harness::new();
        let socket = h.dir.join("neutral-listener.sock");
        let unix = tokio::net::UnixListener::bind(&socket).unwrap();
        let (sent, received) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let mut lines = Vec::new();
            for _ in 0..2 {
                let (stream, _) = unix.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                lines.push(line);
                stream.into_inner().write_all(b"ok\n").await.unwrap();
            }
            let _ = sent.send(lines);
        });

        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/den=http://{upstream_addr}"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        state.den_playback_enabled = true;
        state.remux_edge_secret = Some("edge-secret".into());
        state.public_media_base = Some("https://203.0.113.10".into());
        state.public_media_socket = Some(socket);
        state.cast_origin = Some("https://cast.den.example".into());
        let claim = registered_library(&h).await;
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;

        for (player, request_id) in [("native", "attempt-native"), ("cast", "attempt-cast")] {
            let response = h
                .send(
                    "POST",
                    "/den/config/playback/sessions",
                    Some(
                        json!({
                            "v":1,
                            "requestId":request_id,
                            "contentRef":"content_opaque",
                            "selection":{"mode":"automatic"},
                            "delivery":"remote",
                            "player":player
                        })
                        .to_string(),
                    ),
                    &[
                        ("host", "den.example"),
                        ("content-type", "application/json"),
                        ("x-den-library-member", &claim),
                        ("x-den-playback-sessions", "1"),
                        ("x-den-client", "web"),
                        ("x-den-client-version", "411"),
                        ("x-den-interface-locale", "en-US"),
                    ],
                )
                .await;
            assert_eq!(response.status(), StatusCode::OK);
            let body = crate::handler::tests::body_json(response).await;
            assert_eq!(body["delivery"]["url"], format!("https://203.0.113.10{playlist}"));
            assert_eq!(body["castOrigin"], "https://cast.den.example");
        }
        let asks = received.await.unwrap();
        for (line, scope) in asks.iter().zip(["browser", "cast"]) {
            let ask: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(ask, json!({"open":true,"source":"192.168.1.9","scope":scope}));
        }
    }

    /// A member on the public name (source `192.168.1.9`, the harness's peer) starts a Cast session against a
    /// listener that acknowledges, with `public_base` as the public media base. Returns the answer and what the
    /// listener was asked.
    #[cfg(unix)]
    async fn members_cast_session(public_base: &str) -> (serde_json::Value, serde_json::Value) {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let app = axum::Router::new().fallback(|req: axum::extract::Request| async move {
            assert_eq!(req.uri().path(), "/remux/session");
            assert_eq!(req.headers()["x-forwarded-for"], "192.168.1.9");
            assert_eq!(req.headers()["x-den-public-session"], "1");
            (StatusCode::CREATED, json!({ "playlist": "/remux/s/id/sig/master.m3u8" }).to_string())
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let dir = crate::handler::tests::temp_dir();
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("listener.sock");
        let unix = tokio::net::UnixListener::bind(&socket).unwrap();
        let (sent, received) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (stream, _) = unix.accept().await.unwrap();
            let mut stream = BufReader::new(stream);
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            let _ = sent.send(line);
            let mut stream = stream.into_inner();
            stream.write_all(b"ok\n").await.unwrap();
        });

        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/remux=http://{upstream_addr}"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        state.public_media_base = Some(public_base.into());
        state.lan_media_base = Some("https://lan.media.example:8449".into());
        state.public_media_socket = Some(socket);
        state.cast_origin = Some("https://cast.den.example".into());
        let claim = registered_library(&h).await;
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;
        let answer = h
            .send(
                "POST",
                "/remux/session",
                Some(json!({ "player": "cast" }).to_string()),
                &[
                    ("host", "den.example"),
                    ("content-type", "application/json"),
                    ("x-den-library-member", &claim),
                ],
            )
            .await;
        assert_eq!(answer.status(), StatusCode::CREATED);
        // A member's Cast session is the wide scope: named on its log line, and counted once it is open.
        assert_eq!(answer.extensions().get::<ListenerScope>().map(|s| s.0), Some("wide:cast"));
        let metrics = h.state.metrics.render();
        assert!(
            metrics.contains(r#"den_edge_public_media_wide_total{reason="cast",who="member"} 1"#),
            "{metrics}"
        );
        assert!(
            metrics.contains(r#"den_edge_public_media_wide_total{reason="cast",who="guest"} 0"#),
            "{metrics}"
        );
        let body = crate::handler::tests::body_json(answer).await;
        let ask: serde_json::Value = serde_json::from_str(received.await.unwrap().trim()).unwrap();
        (body, ask)
    }

    /// A member seen over IPv6 whose page reports a global IPv4 address gets the listener for that address, not the
    /// wide scope; without a usable report it gets the wide scope as before. A member seen over IPv4 is opened for
    /// its observed address whatever the page says, and remux never sees the report.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_members_ipv4_hint_narrows_its_ipv6_grant_to_one_address() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let relayed = Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let app = axum::Router::new().fallback({
            let relayed = Arc::clone(&relayed);
            move |req: axum::extract::Request| {
                let relayed = Arc::clone(&relayed);
                async move {
                    let body = axum::body::to_bytes(req.into_body(), 1 << 20).await.unwrap();
                    relayed.lock().unwrap().push(serde_json::from_slice(&body).unwrap());
                    (StatusCode::CREATED, json!({ "playlist": "/remux/s/id/sig/master.m3u8" }).to_string())
                }
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let dir = crate::handler::tests::temp_dir();
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("listener.sock");
        let unix = tokio::net::UnixListener::bind(&socket).unwrap();
        let (sent, mut opened) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            loop {
                let (stream, _) = unix.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                let _ = sent.send(serde_json::from_str::<serde_json::Value>(line.trim()).unwrap());
                stream.into_inner().write_all(b"ok\n").await.unwrap();
            }
        });

        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/remux=http://{upstream_addr}"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        state.trusted_proxies = vec!["192.168.1.9".parse().unwrap()];
        state.public_media_base = Some("https://203.0.113.10".into());
        state.public_media_socket = Some(socket);
        let claim = registered_library(&h).await;
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;
        let start = |source: &'static str, body: serde_json::Value| {
            let (h, claim) = (&h, claim.clone());
            async move {
                h.send(
                    "POST",
                    "/remux/session",
                    Some(body.to_string()),
                    &[
                        ("host", "den.example"),
                        ("content-type", "application/json"),
                        ("x-den-library-member", &claim),
                        ("x-forwarded-for", source),
                    ],
                )
                .await
            }
        };
        let scope = |resp: &axum::response::Response| resp.extensions().get::<ListenerScope>().map(|s| s.0);

        let resp = start("2001:db8::7", json!({ "ipv4Hint": "8.8.8.8" })).await;
        assert_eq!((resp.status(), scope(&resp)), (StatusCode::CREATED, Some("hint")));
        assert_eq!(crate::handler::tests::body_json(resp).await["hinted"], true);
        assert_eq!(
            opened.recv().await.unwrap(),
            json!({ "open": true, "source": "8.8.8.8", "scope": "browser" })
        );
        assert_eq!(relayed.lock().unwrap().last().unwrap(), &json!({}), "remux never sees the hint");

        // Seen over IPv6 and saying nothing either way: sent back for a hint, with nothing relayed or opened.
        let before = relayed.lock().unwrap().len();
        for body in [json!({}), json!({ "noHint": false })] {
            let resp = start("2001:db8::7", body.clone()).await;
            assert_eq!(resp.status(), StatusCode::PRECONDITION_REQUIRED, "{body}");
            let logged = resp.extensions().get::<crate::handler::ErrorCode>().map(|c| c.0.clone());
            assert_eq!(logged.as_deref(), Some("ipv4_hint_wanted"), "{body}");
            assert_eq!(scope(&resp), None, "{body}");
            assert_eq!(crate::handler::tests::body_json(resp).await["error"], "ipv4_hint_wanted", "{body}");
        }
        assert_eq!(relayed.lock().unwrap().len(), before, "nothing reaches remux");
        assert!(opened.try_recv().is_err(), "no listener is opened");
        // Seen over IPv4 it is never asked for one.
        let resp = start("203.0.113.8", json!({})).await;
        assert_eq!((resp.status(), scope(&resp)), (StatusCode::CREATED, Some("browser")));
        assert_eq!(opened.recv().await.unwrap()["source"], "203.0.113.8");

        for body in [
            json!({ "noHint": true }),
            json!({ "ipv4Hint": "100.64.1.1" }),
            json!({ "ipv4Hint": "127.0.0.1" }),
            json!({ "ipv4Hint": "8.8.8.8", "noHint": true }),
        ] {
            let resp = start("2001:db8::7", body.clone()).await;
            assert_eq!((resp.status(), scope(&resp)), (StatusCode::CREATED, Some("wide:ipv6")), "{body}");
            assert!(crate::handler::tests::body_json(resp).await.get("hinted").is_none(), "{body}");
            assert_eq!(opened.recv().await.unwrap()["scope"], "cast", "{body}");
            assert_eq!(relayed.lock().unwrap().last().unwrap(), &json!({}), "{body}");
        }

        let resp = start("203.0.113.7", json!({ "ipv4Hint": "9.9.9.9" })).await;
        assert_eq!((resp.status(), scope(&resp)), (StatusCode::CREATED, Some("browser")));
        assert_eq!(opened.recv().await.unwrap()["source"], "203.0.113.7", "the observed address wins");

        // One /64 may name `MEMBER_HINTS` distinct addresses an hour; a known one, or another /64, still plays.
        for hint in ["9.9.9.9", "1.1.1.1", "1.0.0.1"] {
            let resp = start("2001:db8::8", json!({ "ipv4Hint": hint })).await;
            assert_eq!(resp.status(), StatusCode::CREATED, "{hint}");
        }
        let refused = start("2001:db8::9", json!({ "ipv4Hint": "8.8.4.4" })).await;
        assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(crate::handler::tests::body_json(refused).await["error"], "hint_limit");
        assert_eq!(
            start("2001:db8::9", json!({ "ipv4Hint": "8.8.8.8" })).await.status(),
            StatusCode::CREATED
        );
        let other = start("2001:db8:1::9", json!({ "ipv4Hint": "8.8.4.4" })).await;
        assert_eq!(other.status(), StatusCode::CREATED);
        h.advance(super::MEMBER_HINT_TTL_MS);
        assert_eq!(
            start("2001:db8::9", json!({ "ipv4Hint": "8.8.4.4" })).await.status(),
            StatusCode::CREATED
        );

        let metrics = h.state.metrics.render();
        for counted in [
            r#"den_edge_public_media_hinted_total{who="member"} 7"#,
            r#"den_edge_public_media_wide_total{reason="ipv6",who="member"} 4"#,
            r#"den_edge_public_media_hint_rejected_total{reason="not_global"} 2"#,
            r#"den_edge_public_media_hint_rejected_total{reason="limit"} 1"#,
            r#"den_edge_public_media_hint_wanted_total{who="member"} 2"#,
            r#"den_edge_public_media_hint_wanted_total{who="guest"} 0"#,
        ] {
            assert!(metrics.contains(counted), "{counted} in {metrics}");
        }
    }

    /// A member seen over IPv4 gets a listener for that address and is told it is narrow. When nothing of it arrived
    /// (the media fetch came from another address), the page asks again with `wideListener`, for a new session or
    /// for the one it holds, and gets the wide scope; neither remux nor the log of what it was asked sees the field.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_members_unreached_narrow_grant_is_asked_again_wide() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let playlist = format!("/remux/s/{}/{}/master.m3u8", "A".repeat(22), "b".repeat(22));
        let relayed = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let app = axum::Router::new().fallback({
            let relayed = Arc::clone(&relayed);
            let playlist = playlist.clone();
            move |req: axum::extract::Request| {
                let relayed = Arc::clone(&relayed);
                let playlist = playlist.clone();
                async move {
                    let head = req.method() == axum::http::Method::HEAD;
                    let body = axum::body::to_bytes(req.into_body(), 1 << 20).await.unwrap();
                    relayed.lock().unwrap().push(String::from_utf8(body.to_vec()).unwrap());
                    if head {
                        (StatusCode::OK, String::new())
                    } else {
                        (StatusCode::CREATED, json!({ "playlist": playlist }).to_string())
                    }
                }
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let dir = crate::handler::tests::temp_dir();
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("listener.sock");
        let unix = tokio::net::UnixListener::bind(&socket).unwrap();
        let (sent, mut opened) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            loop {
                let (stream, _) = unix.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                let _ = sent.send(serde_json::from_str::<serde_json::Value>(line.trim()).unwrap());
                stream.into_inner().write_all(b"ok\n").await.unwrap();
            }
        });

        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/remux=http://{upstream_addr}"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        state.trusted_proxies = vec!["192.168.1.9".parse().unwrap()];
        state.public_media_base = Some("https://203.0.113.10".into());
        state.public_media_socket = Some(socket);
        let claim = registered_library(&h).await;
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;
        let send = |path: &'static str, body: serde_json::Value| {
            let (h, claim) = (&h, claim.clone());
            async move {
                h.send(
                    "POST",
                    path,
                    Some(body.to_string()),
                    &[
                        ("host", "den.example"),
                        ("content-type", "application/json"),
                        ("x-den-library-member", &claim),
                        ("x-forwarded-for", "203.0.113.8"),
                    ],
                )
                .await
            }
        };
        let scope = |resp: &axum::response::Response| resp.extensions().get::<ListenerScope>().map(|s| s.0);

        let resp = send("/remux/session", json!({ "a": 1 })).await;
        assert_eq!((resp.status(), scope(&resp)), (StatusCode::CREATED, Some("browser")));
        assert_eq!(crate::handler::tests::body_json(resp).await["narrow"], true);
        assert_eq!(
            opened.recv().await.unwrap(),
            json!({ "open": true, "source": "203.0.113.8", "scope": "browser" })
        );

        let resp = send("/remux/session", json!({ "a": 1, "wideListener": true })).await;
        assert_eq!((resp.status(), scope(&resp)), (StatusCode::CREATED, Some("wide:unreached")));
        assert!(crate::handler::tests::body_json(resp).await.get("narrow").is_none());
        assert_eq!(opened.recv().await.unwrap()["scope"], "cast");
        assert_eq!(relayed.lock().unwrap().last().unwrap(), r#"{"a":1}"#, "remux never sees the field");

        // The session it already holds, opened wide in place.
        let resp = send("/remux/grant", json!({ "playlist": playlist, "wideListener": true })).await;
        assert_eq!((resp.status(), scope(&resp)), (StatusCode::NO_CONTENT, Some("wide:unreached")));
        assert_eq!(opened.recv().await.unwrap()["scope"], "cast");

        let metrics = h.state.metrics.render();
        let counted = r#"den_edge_public_media_wide_total{reason="unreached",who="member"} 2"#;
        assert!(metrics.contains(counted), "{counted} in {metrics}");
    }

    #[test]
    fn an_ipv4_hint_is_one_global_ipv4_address() {
        let hint = |value: serde_json::Value| super::hint_address(&value).map(|a| a.to_string());
        for global in ["8.8.8.8", "1.1.1.1", "100.63.255.255", "100.128.0.1", "172.32.0.1", "198.20.0.1"] {
            assert_eq!(hint(json!(global)), Ok(global.to_owned()));
        }
        for special in [
            "0.0.0.0",
            "0.1.2.3",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "127.0.0.1",
            "169.254.1.1",
            "224.0.0.1",
            "255.255.255.255",
            "240.0.0.1",
            "192.0.2.1",
            "198.51.100.1",
            "203.0.113.1",
            "100.64.0.1",
            "100.127.255.255",
            "192.0.0.8",
            "198.18.0.1",
            "198.19.255.255",
        ] {
            assert_eq!(hint(json!(special)), Err("not_global"), "{special}");
        }
        for malformed in [
            json!("8.8.8.8/32"),
            json!("8.8.8.8:443"),
            json!(" 8.8.8.8"),
            json!("08.8.8.8"),
            json!("8.8.8"),
            json!("::ffff:8.8.8.8"),
            json!("2001:4860::8888"),
            json!(["8.8.8.8"]),
            json!(null),
        ] {
            assert_eq!(hint(malformed.clone()), Err("malformed"), "{malformed}");
        }
    }

    #[test]
    fn a_hint_is_taken_out_of_the_session_body() {
        let take = |body: &str| {
            let (body, hint, no_hint) = super::take_hint(axum::body::Bytes::from(body.to_owned())).unwrap();
            (String::from_utf8(body.to_vec()).unwrap(), hint, no_hint)
        };
        assert_eq!(
            take(r#"{"a":1,"ipv4Hint":"8.8.8.8"}"#),
            (r#"{"a":1}"#.into(), Some(json!("8.8.8.8")), false)
        );
        assert_eq!(take(r#"{"a":1,"ipv4Hint":"8.8.8.8","noHint":true}"#), (r#"{"a":1}"#.into(), None, true));
        assert_eq!(take(r#"{"a":1,"noHint":true}"#), (r#"{"a":1}"#.into(), None, true));
        assert_eq!(take(r#"{"a":1,"noHint":false}"#), (r#"{"a":1}"#.into(), None, false));
        // Untouched when there is nothing to take, byte for byte, and when it is not an object.
        assert_eq!(take(r#"{ "a": 1 }"#), (r#"{ "a": 1 }"#.into(), None, false));
        assert_eq!(take("not json"), ("not json".into(), None, false));
    }

    #[test]
    fn a_public_session_names_the_listener_scope_it_needs() {
        let v4: std::net::IpAddr = "203.0.113.7".parse().unwrap();
        let v6: std::net::IpAddr = "2001:db8::7".parse().unwrap();
        assert_eq!(super::listener_scope(false, false, v4), "browser");
        assert_eq!(super::listener_scope(false, false, v6), "wide:ipv6");
        assert_eq!(super::listener_scope(true, false, v4), "wide:cast");
        assert_eq!(super::listener_scope(true, false, v6), "wide:cast");
        assert_eq!(super::listener_scope(false, true, v4), "wide:unreached");
        assert_eq!(super::listener_scope(false, true, v6), "wide:ipv6");
        assert_eq!(super::listener_scope(true, true, v4), "wide:cast");
    }

    #[test]
    fn wide_listener_is_taken_out_of_the_body() {
        let take = |body: &str| {
            let (body, wide) = super::take_wide_listener(axum::body::Bytes::from(body.to_owned())).unwrap();
            (String::from_utf8(body.to_vec()).unwrap(), wide)
        };
        assert_eq!(take(r#"{"a":1,"wideListener":true}"#), (r#"{"a":1}"#.into(), true));
        assert_eq!(take(r#"{"a":1,"wideListener":false}"#), (r#"{"a":1}"#.into(), false));
        assert_eq!(take(r#"{"a":1,"wideListener":"yes"}"#), (r#"{"a":1}"#.into(), false));
        assert_eq!(take(r#"{ "a": 1 }"#), (r#"{ "a": 1 }"#.into(), false));
        assert_eq!(take("not json"), ("not json".into(), false));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn public_base_is_revealed_only_after_the_listener_acknowledges() {
        let (body, ask) = members_cast_session("https://203.0.113.10").await;
        assert_eq!(body["publicBase"], "https://203.0.113.10");
        assert_eq!(body["castOrigin"], "https://cast.den.example");
        assert_eq!(ask, json!({ "open": true, "source": "192.168.1.9", "scope": "cast" }));
    }

    /// The LAN name resolves to a private address, so it means something only to a client behind the home's router,
    /// whose public address is the home's. A member playing from anywhere else would try it first on every play.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_lan_base_is_not_handed_to_a_client_away_from_home() {
        let (body, _) = members_cast_session("https://203.0.113.10").await;
        assert!(body.get("lanBase").is_none(), "the client is not at the home address: {body}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_lan_base_is_handed_to_a_client_behind_the_homes_router() {
        // The public base is at the client's own address: the same router, so the home address is the client's.
        let (body, _) = members_cast_session("https://192.168.1.9").await;
        assert_eq!(body["lanBase"], "https://lan.media.example:8449");
        assert_eq!(body["publicBase"], "https://192.168.1.9");
    }

    /// With the home's address unknown, nobody is handed the LAN base: a wrong guess costs every visitor a failed
    /// connection, and a missing one only the home's own phone.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_lan_base_is_withheld_when_the_home_address_is_unknown() {
        let (body, _) = members_cast_session("https://home.invalid").await;
        assert!(body.get("lanBase").is_none(), "{body}");
        assert_eq!(body["publicBase"], "https://home.invalid");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_refused_listener_ends_the_public_session_and_returns_a_retry() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let sid = "A".repeat(22);
        let sig = "b".repeat(22);
        let session_path = format!("/remux/s/{sid}/{sig}");
        let playlist = format!("{session_path}/master.m3u8");
        let (deleted_tx, deleted_rx) = tokio::sync::oneshot::channel();
        let deleted_tx = Arc::new(std::sync::Mutex::new(Some(deleted_tx)));
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let app = axum::Router::new().fallback({
            let deleted_tx = Arc::clone(&deleted_tx);
            move |req: axum::extract::Request| {
                let deleted_tx = Arc::clone(&deleted_tx);
                let playlist = playlist.clone();
                let session_path = session_path.clone();
                async move {
                    if req.method() == axum::http::Method::DELETE {
                        assert_eq!(req.uri().path(), session_path);
                        if let Some(sent) = deleted_tx.lock().unwrap().take() {
                            let _ = sent.send(());
                        }
                        (StatusCode::NO_CONTENT, String::new())
                    } else {
                        (StatusCode::CREATED, json!({ "playlist": playlist }).to_string())
                    }
                }
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let dir = crate::handler::tests::temp_dir();
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("listener.sock");
        let unix = tokio::net::UnixListener::bind(&socket).unwrap();
        tokio::spawn(async move {
            let (stream, _) = unix.accept().await.unwrap();
            let mut stream = BufReader::new(stream);
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            stream.into_inner().write_all(b"no\n").await.unwrap();
        });

        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/remux=http://{upstream_addr}"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        state.public_media_base = Some("https://203.0.113.10".into());
        state.public_media_socket = Some(socket);
        let claim = registered_library(&h).await;
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;
        let answer = h
            .send(
                "POST",
                "/remux/session",
                Some(json!({ "player": "cast" }).to_string()),
                &[
                    ("host", "den.example"),
                    ("content-type", "application/json"),
                    ("x-den-library-member", &claim),
                ],
            )
            .await;
        assert_eq!(answer.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(answer.headers().contains_key("retry-after"));
        // The log line says which scope was refused, and nothing opened is counted.
        assert_eq!(answer.extensions().get::<ListenerScope>().map(|s| s.0), Some("wide:cast"));
        let code = answer.extensions().get::<crate::handler::ErrorCode>().map(|c| c.0.clone());
        assert_eq!(code.as_deref(), Some("public_listener_unavailable"));
        let metrics = h.state.metrics.render();
        assert!(
            metrics.contains(r#"den_edge_public_media_wide_total{reason="cast",who="member"} 0"#),
            "{metrics}"
        );
        deleted_rx.await.unwrap();
    }

    /// A member whose address changed mid-film asks for the listener again for the session it holds: den-remux is asked
    /// only whether that signed session is live (`HEAD` of its playlist), and only a live one opens the listener, for
    /// the address the call comes from. A dead one is answered as den-remux answered it, and a refused listener never
    /// ends the session that plays on.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_grant_is_asked_again_for_a_live_session_from_the_address_it_comes_from() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let sid = "A".repeat(22);
        let sig = "b".repeat(22);
        let playlist = format!("/remux/s/{sid}/{sig}/master.m3u8");
        let asked = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let app = axum::Router::new().fallback({
            let asked = Arc::clone(&asked);
            let live = playlist.clone();
            move |req: axum::extract::Request| {
                let asked = Arc::clone(&asked);
                let live = live.clone();
                async move {
                    asked.lock().unwrap().push(format!("{} {}", req.method(), req.uri().path()));
                    if req.uri().path() == live {
                        StatusCode::OK
                    } else {
                        StatusCode::GONE
                    }
                }
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });

        let dir = crate::handler::tests::temp_dir();
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("listener.sock");
        let unix = tokio::net::UnixListener::bind(&socket).unwrap();
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            // Acknowledged once, then refused.
            for answer in [&b"ok\n"[..], &b"no\n"[..]] {
                let (stream, _) = unix.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                let _ = sent.send(line);
                stream.into_inner().write_all(answer).await.unwrap();
            }
        });

        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/remux=http://{upstream_addr}"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        state.public_media_base = Some("https://203.0.113.10".into());
        state.public_media_socket = Some(socket);
        let claim = registered_library(&h).await;
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;
        let grant = |body: serde_json::Value, member: bool| {
            let h = &h;
            let claim = claim.clone();
            async move {
                let headers: Vec<(&str, &str)> =
                    [("host", "den.example"), ("content-type", "application/json")]
                        .into_iter()
                        .chain(member.then_some(("x-den-library-member", claim.as_str())))
                        .collect();
                h.send("POST", "/remux/grant", Some(body.to_string()), &headers).await
            }
        };

        assert_eq!(
            grant(json!({ "playlist": playlist }), false).await.status(),
            StatusCode::NOT_FOUND,
            "only a member (or a guest's grant) may ask"
        );
        assert!(asked.lock().unwrap().is_empty());

        let answer = grant(json!({ "playlist": playlist }), true).await;
        assert_eq!(answer.status(), StatusCode::NO_CONTENT);
        assert_eq!(answer.headers()["cache-control"], "no-store");
        assert_eq!(answer.extensions().get::<ListenerScope>().map(|s| s.0), Some("browser"));
        let ask: serde_json::Value = serde_json::from_str(received.recv().await.unwrap().trim()).unwrap();
        assert_eq!(ask, json!({ "open": true, "source": "192.168.1.9", "scope": "browser" }));
        assert_eq!(asked.lock().unwrap().as_slice(), [format!("HEAD {playlist}")]);

        let other = format!("/remux/s/{}/{sig}/master.m3u8", "C".repeat(22));
        let gone = grant(json!({ "playlist": other }), true).await;
        assert_eq!(gone.status(), StatusCode::GONE, "a session den-remux no longer has opens nothing");
        for not_a_session in [json!({ "playlist": "/remux/session" }), json!({}), json!({ "playlist": 1 })] {
            assert_eq!(grant(not_a_session, true).await.status(), StatusCode::BAD_REQUEST);
        }

        let refused = grant(json!({ "playlist": playlist }), true).await;
        assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(refused.headers().contains_key("retry-after"));
        received.recv().await.unwrap();
        assert!(
            asked.lock().unwrap().iter().all(|a| a.starts_with("HEAD ")),
            "the playing session is never ended: {:?}",
            asked.lock().unwrap()
        );
    }

    /// A public name is an unmetered proxy to the addons without this — including atlas's half-megabyte labels.
    #[tokio::test]
    async fn a_visitor_gets_a_visitors_allowance() {
        let h = harness();
        for i in 0..super::GUEST_PER_WINDOW {
            assert_eq!(ask(&h, &[]).await, StatusCode::BAD_GATEWAY, "{i}");
        }
        let refused = h.send("GET", "/scout/manifest.json", None, &[]).await;
        assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
        // A refusal that does not say when the window clears is one the caller simply repeats — which is
        // what every client here did with a bare 429, on a fixed few seconds, indefinitely.
        assert!(refused.headers().contains_key("retry-after"), "the refusal never said when to return");
    }

    /// One page of the billboard fans out into many addon calls, so a household that has paired a TV must not be
    /// held to a stranger's budget.
    #[tokio::test]
    async fn a_member_browses_past_the_visitors_allowance() {
        let h = harness();
        let body = json!({ "writes": [{ "k": "aaaaaaaaaaaaaaaa", "base": 0, "v": "c1" }] }).to_string();
        let started =
            h.send("POST", &format!("/lib/{LIB}/batch"), Some(body), &[("x-den-library-token", TOKEN)]).await;
        assert_eq!(started.status(), StatusCode::OK, "the library this membership is proved against");

        let member = format!("{LIB}:{TOKEN}");
        for i in 0..super::GUEST_PER_WINDOW + 10 {
            let status = ask(&h, &[("x-den-library-member", &member)]).await;
            assert_eq!(status, StatusCode::BAD_GATEWAY, "{i}");
        }
        // The token is what earns it: a guessed id with the wrong token is a visitor, whose budget is now spent.
        let forged = format!("{LIB}:not-the-token");
        assert_eq!(ask(&h, &[("x-den-library-member", &forged)]).await, StatusCode::TOO_MANY_REQUESTS);
    }

    /// Relaying `/atlas` at a port nothing listens on, as `harness` does `/scout`.
    fn atlas() -> Harness {
        let mut h = Harness::new();
        Arc::get_mut(&mut h.state).unwrap().relays = crate::parse_relays("/atlas=http://127.0.0.1:9");
        h
    }

    const TUNED: &str = "/atlas/playground/similar/movie/1.json?pool_k=1000&limit=200";

    /// A tuned row is computed per call and can be ~0.7 MB, so the playground is held to far fewer calls than
    /// browsing — and spending them leaves the visitor's browsing allowance whole.
    #[tokio::test]
    async fn the_playground_has_its_own_smaller_allowance() {
        let h = atlas();
        for i in 0..super::PLAYGROUND_PER_WINDOW {
            assert_eq!(h.send("GET", TUNED, None, &[]).await.status(), StatusCode::BAD_GATEWAY, "{i}");
        }
        let refused = h.send("GET", TUNED, None, &[]).await;
        assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(refused.headers().contains_key("retry-after"), "the refusal never said when to return");
        // The page, its knobs and a path under an install's config are the same playground, on the same budget.
        for path in [
            "/atlas/playground",
            "/atlas/playground/params.json",
            "/atlas/us_8/playground/similar/movie/1.json",
        ] {
            assert_eq!(
                h.send("GET", path, None, &[]).await.status(),
                StatusCode::TOO_MANY_REQUESTS,
                "{path}"
            );
        }

        for i in 0..super::GUEST_PER_WINDOW {
            let browsing = h.send("GET", "/atlas/recommend", None, &[]).await;
            assert_eq!(browsing.status(), StatusCode::BAD_GATEWAY, "browsing refused at {i}");
        }
        assert_eq!(
            h.send("GET", "/atlas/recommend", None, &[]).await.status(),
            StatusCode::TOO_MANY_REQUESTS
        );
    }

    /// And the other way round: a visitor who has browsed their allowance away has not spent the playground's.
    #[tokio::test]
    async fn browsing_does_not_spend_the_playgrounds_allowance() {
        let h = atlas();
        for _ in 0..super::GUEST_PER_WINDOW {
            h.send("GET", "/atlas/recommend", None, &[]).await;
        }
        assert_eq!(
            h.send("GET", "/atlas/recommend", None, &[]).await.status(),
            StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(h.send("GET", TUNED, None, &[]).await.status(), StatusCode::BAD_GATEWAY);
    }

    /// However many addresses call the playground, it holds at most its share of the relay's slots, and the web
    /// app still gets through beside it.
    #[tokio::test]
    async fn the_playground_holds_only_its_share_of_the_relay() {
        // An atlas whose tuned rows never finish, so every playground call that reaches it stays in flight.
        let (arrived_tx, mut arrived) = tokio::sync::mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = axum::Router::new().fallback(move |req: axum::extract::Request| {
            let arrived_tx = arrived_tx.clone();
            async move {
                if req.uri().path().starts_with("/playground/") {
                    let _ = arrived_tx.send(());
                    std::future::pending::<()>().await;
                }
                StatusCode::OK
            }
        });
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut h = Harness::new();
        Arc::get_mut(&mut h.state).unwrap().relays = crate::parse_relays(&format!("/atlas=http://{addr}"));
        let h = Arc::new(h);

        let held: Vec<_> = (0..super::PLAYGROUND_IN_FLIGHT)
            .map(|_| {
                let h = Arc::clone(&h);
                tokio::spawn(async move { h.send("GET", TUNED, None, &[]).await.status() })
            })
            .collect();
        for _ in 0..super::PLAYGROUND_IN_FLIGHT {
            arrived.recv().await.unwrap();
        }

        let wait = std::time::Duration::from_secs(2);
        let refused = tokio::time::timeout(wait, h.send("GET", TUNED, None, &[]))
            .await
            .expect("a playground call past its share was sent on to atlas");
        assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(refused.headers().contains_key("retry-after"), "the refusal never said when to return");
        assert_eq!(crate::handler::tests::body_json(refused).await, json!({ "error": "playground_busy" }));

        let browsing =
            tokio::time::timeout(wait, h.send("GET", "/atlas/recommend", None, &[])).await.unwrap();
        assert_eq!(browsing.status(), StatusCode::OK, "the web app waited on the playground");
        for task in held {
            task.abort();
        }
    }

    /// A tuned row answers one caller's knobs, so nothing in front of this origin may keep it, even if atlas
    /// ever forgot to say so.
    #[tokio::test]
    async fn a_tuned_row_is_never_caching_material() {
        let addon = public_addon().await;
        let mut h = Harness::new();
        Arc::get_mut(&mut h.state).unwrap().relays = crate::parse_relays(&format!("/atlas={addon}"));
        let tuned = h.send("GET", TUNED, None, &[]).await;
        assert_eq!(tuned.headers()["cache-control"], "no-store");
        assert!(!tuned.headers().contains_key("cdn-cache-control"), "nor Cloudflare, which reads this first");
        let browsing = h.send("GET", "/atlas/recommend", None, &[]).await;
        assert_eq!(browsing.headers()["cache-control"], "public, max-age=300, stale-while-revalidate=60");
    }

    #[tokio::test]
    async fn request_bodies_past_the_ingress_cap_are_refused_before_they_are_read() {
        let h = harness();
        let held = h.state.relay_body_slots.try_acquire_many(super::MAX_BODY_IN_FLIGHT as u32).unwrap();
        let busy = h.send("GET", "/scout/manifest.json", None, &[]).await;
        assert_eq!(busy.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(busy.headers().contains_key("retry-after"));
        drop(held);
    }

    #[test]
    fn only_atlas_playground_paths_are_the_playground() {
        for path in [
            "/atlas/playground",
            "/atlas/playground/",
            "/atlas/playground/params.json",
            "/atlas/playground/similar/series/1438.json",
            "/atlas/us_8/playground/similar/movie/1.json",
            "/atlas//playground/similar/movie/1.json",
        ] {
            assert!(super::playground(path), "{path}");
        }
        for path in
            ["/atlas/recommend", "/atlas/index/similar/movie/1.json", "/scout/playground", "/playground"]
        {
            assert!(!super::playground(path), "{path}");
        }
    }

    /// A household of ~1,300 titles sends atlas's `/recommend` ~325 KiB with its TMDB hints, which the 256 KiB every
    /// other relayed body gets refused with a 413 (seen live after a Netflix import).
    #[tokio::test]
    async fn atlas_recommend_takes_a_large_library_and_nothing_else_does() {
        let addon = public_addon().await;
        let mut h = Harness::new();
        Arc::get_mut(&mut h.state).unwrap().relays = crate::parse_relays(&format!("/atlas={addon}"));
        let library = "x".repeat(1024 * 1024);
        for path in ["/atlas/recommend", "/atlas/nfx-amp/recommend"] {
            let answer = h.send("POST", path, Some(library.clone()), &[]).await;
            assert_eq!(answer.status(), StatusCode::OK, "{path}");
        }
        let other = h.send("POST", "/atlas/index/similar/movie/1.json", Some(library), &[]).await;
        assert_eq!(other.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let too_big = "x".repeat(super::RECOMMEND_BODY_BYTES + 1);
        let refused = h.send("POST", "/atlas/recommend", Some(too_big), &[]).await;
        assert_eq!(refused.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    /// Scout's `/configure` mints installs, and an install a stranger makes scrapes indexers from this
    /// household's address — which is what indexers blocklist. So on the public web name it answers only
    /// to a device that holds a library here, and to anyone else it is not there at all.
    #[tokio::test]
    async fn on_the_web_name_scout_answers_only_to_a_member() {
        let mut h = harness();
        Arc::get_mut(&mut h.state).unwrap().web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");

        let guest = h.send("GET", "/scout/manifest.json", None, &[("host", "den.example")]).await;
        assert_eq!(guest.status(), StatusCode::NOT_FOUND, "and nothing says what is being hidden");
        // `/scout` and `/scout?…` are relayed to scout's own `/`, and are scout's as much as the rest.
        for bare in ["/scout", "/scout?x=1"] {
            let guest = h.send("GET", bare, None, &[("host", "den.example")]).await;
            assert_eq!(guest.status(), StatusCode::NOT_FOUND, "{bare}");
        }

        // The LAN and tailnet names are untouched: a TV reaches scout directly, never through here.
        let lan = h.send("GET", "/scout/manifest.json", None, &[]).await;
        assert_eq!(lan.status(), StatusCode::BAD_GATEWAY, "relayed as it always was");

        let body = json!({ "writes": [{ "k": "aaaaaaaaaaaaaaaa", "base": 0, "v": "c1" }] }).to_string();
        let started =
            h.send("POST", &format!("/lib/{LIB}/batch"), Some(body), &[("x-den-library-token", TOKEN)]).await;
        assert_eq!(started.status(), StatusCode::OK, "the library this membership is proved against");

        let member = format!("{LIB}:{TOKEN}");
        let paired = h
            .send(
                "GET",
                "/scout/manifest.json",
                None,
                &[("host", "den.example"), ("x-den-library-member", &member)],
            )
            .await;
        assert_eq!(paired.status(), StatusCode::BAD_GATEWAY, "relayed, and the addon is not there");
    }

    /// Relaying `/reel` at a port nothing listens on: an admitted request reaches the fetch and fails
    /// there (502), a refused one never gets that far (503). That is the whole distinction these need.
    fn reel() -> Harness {
        let mut h = Harness::new();
        Arc::get_mut(&mut h.state).unwrap().relays = crate::parse_relays("/reel=http://127.0.0.1:9");
        h
    }

    /// A real local Reel endpoint. Every admitted request is reported before its response; a path containing
    /// `hold` never answers, so a caller can cancel after admission without an `admit`-only test.
    async fn local_reel() -> (String, tokio::sync::mpsc::UnboundedReceiver<String>) {
        let (asked, requests) = tokio::sync::mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = axum::Router::new().fallback(move |req: axum::extract::Request| {
            let asked = asked.clone();
            async move {
                let path = req.uri().path().to_owned();
                let hold = path.contains("hold");
                let _ = asked.send(path);
                if hold {
                    return std::future::pending::<StatusCode>().await;
                }
                StatusCode::NO_CONTENT
            }
        });
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (format!("http://{addr}"), requests)
    }

    fn reel_at(origin: &str, dir: Option<std::path::PathBuf>) -> Harness {
        let mut h = dir.map_or_else(Harness::new, Harness::in_dir);
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/reel={origin}"));
        state.trusted_proxies = vec!["192.168.1.9".parse().unwrap()];
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        state.guest_media_slots = Arc::new(tokio::sync::Semaphore::new(0));
        h
    }

    async fn saw_upstream(requests: &mut tokio::sync::mpsc::UnboundedReceiver<String>) -> String {
        tokio::time::timeout(std::time::Duration::from_secs(2), requests.recv())
            .await
            .expect("the admitted request never reached Reel")
            .expect("the Reel request recorder closed")
    }

    fn saw_no_upstream(requests: &mut tokio::sync::mpsc::UnboundedReceiver<String>) {
        assert!(
            matches!(requests.try_recv(), Err(tokio::sync::mpsc::error::TryRecvError::Empty)),
            "a refused request reached Reel"
        );
    }

    /// TEST-SHARED06: the real media handler, proof store, admission cache and upstream fetch must agree on
    /// the identity that owns a warm member lease. A nonempty header is not itself member authority.
    #[tokio::test]
    async fn a_warm_member_media_lease_is_bound_to_its_verified_claim() {
        let (origin, mut requests) = local_reel().await;
        let h = reel_at(&origin, None);
        let member = registered_library(&h).await;

        for path in ["/reel/hls/aaaaaaaaaaa.m3u8", "/reel/hls/bbbbbbbbbbb.m3u8"] {
            let admitted = h.send("GET", path, None, &[("x-den-library-member", &member)]).await;
            assert_eq!(admitted.status(), StatusCode::NO_CONTENT, "the verified claim keeps its lease");
            drop(admitted);
            saw_upstream(&mut requests).await;
        }

        for claim in [Some(format!("{LIB}:wrong-proof")), Some("arbitrary-nonempty-claim".into()), None] {
            let headers =
                claim.as_deref().map_or_else(Vec::new, |claim| vec![("x-den-library-member", claim)]);
            let refused = h.send("GET", "/reel/hls/ccccccccccc.m3u8", None, &headers).await;
            assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
            assert!(refused.headers().contains_key("retry-after"));
            saw_no_upstream(&mut requests);
        }

        let public = h
            .send(
                "GET",
                "/reel/hls/ddddddddddd.m3u8",
                None,
                &[("host", "den.example"), ("x-den-library-member", &member)],
            )
            .await;
        assert_eq!(public.status(), StatusCode::NOT_FOUND, "the public face still refuses relayed media");
        saw_no_upstream(&mut requests);

        let other_address = h
            .send(
                "GET",
                "/reel/hls/eeeeeeeeeee.m3u8",
                None,
                &[("x-forwarded-for", "203.0.113.8"), ("x-den-library-member", &member)],
            )
            .await;
        assert_eq!(other_address.status(), StatusCode::NO_CONTENT);
        drop(other_address);
        saw_upstream(&mut requests).await;

        h.advance(super::LEASE_IDLE_MS + 1);
        let after_expiry =
            h.send("GET", "/reel/hls/fffffffffff.m3u8", None, &[("x-den-library-member", &member)]).await;
        assert_eq!(
            after_expiry.status(),
            StatusCode::NO_CONTENT,
            "the valid proof starts again after expiry"
        );
        drop(after_expiry);
        saw_upstream(&mut requests).await;
    }

    /// The legacy proof is authority until registration replaces it, and retirement revokes the registered
    /// proof. Neither transition may leave its old warm member classification behind.
    #[tokio::test]
    async fn member_media_leases_follow_proof_rotation_and_retirement() {
        let (origin, mut requests) = local_reel().await;
        let h = reel_at(&origin, None);
        let body = json!({ "writes": [{ "k": "aaaaaaaaaaaaaaaa", "base": 0, "v": "c1" }] }).to_string();
        let started =
            h.send("POST", &format!("/lib/{LIB}/batch"), Some(body), &[("x-den-library-token", TOKEN)]).await;
        assert_eq!(started.status(), StatusCode::OK);
        let legacy = format!("{LIB}:{TOKEN}");
        let warmed =
            h.send("GET", "/reel/hls/aaaaaaaaaaa.m3u8", None, &[("x-den-library-member", &legacy)]).await;
        assert_eq!(warmed.status(), StatusCode::NO_CONTENT);
        drop(warmed);
        saw_upstream(&mut requests).await;

        let member = format!("{LIB}:{MEMBER}");
        let registered = h
            .send(
                "PUT",
                &format!("/lib/{LIB}/member"),
                None,
                &[("x-den-library-token", TOKEN), ("x-den-library-member", &member)],
            )
            .await;
        assert_eq!(registered.status(), StatusCode::OK);

        let old =
            h.send("GET", "/reel/hls/bbbbbbbbbbb.m3u8", None, &[("x-den-library-member", &legacy)]).await;
        assert_eq!(old.status(), StatusCode::SERVICE_UNAVAILABLE, "registration revokes the legacy lease");
        assert!(old.headers().contains_key("retry-after"));
        saw_no_upstream(&mut requests);

        let rotated =
            h.send("GET", "/reel/hls/ccccccccccc.m3u8", None, &[("x-den-library-member", &member)]).await;
        assert_eq!(rotated.status(), StatusCode::NO_CONTENT, "the registered proof can retry immediately");
        drop(rotated);
        saw_upstream(&mut requests).await;

        let retired = h.send("DELETE", &format!("/lib/{LIB}"), None, &[("x-den-library-token", TOKEN)]).await;
        assert_eq!(retired.status(), StatusCode::OK);
        let revoked =
            h.send("GET", "/reel/hls/ddddddddddd.m3u8", None, &[("x-den-library-member", &member)]).await;
        assert_eq!(revoked.status(), StatusCode::SERVICE_UNAVAILABLE, "retirement revokes the warm lease");
        assert!(revoked.headers().contains_key("retry-after"));
        saw_no_upstream(&mut requests);
    }

    /// Cancelling after real upstream admission leaves the lease bound to the same proof. A restart keeps the
    /// durable proof but no in-memory classification, so both paths still refuse a forged claim before Reel.
    #[tokio::test]
    async fn cancelled_and_restarted_member_media_requests_keep_the_claim_boundary() {
        let (origin, mut requests) = local_reel().await;
        let h = Arc::new(reel_at(&origin, None));
        let member = registered_library(&h).await;
        let held = tokio::spawn({
            let h = Arc::clone(&h);
            let member = member.clone();
            async move {
                h.send("GET", "/reel/hls/hold0000000.m3u8", None, &[("x-den-library-member", &member)])
                    .await
                    .status()
            }
        });
        saw_upstream(&mut requests).await;
        held.abort();
        let _ = held.await;

        let forged = format!("{LIB}:not-the-member-proof");
        let refused =
            h.send("GET", "/reel/hls/aaaaaaaaaaa.m3u8", None, &[("x-den-library-member", &forged)]).await;
        assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
        saw_no_upstream(&mut requests);
        let retried =
            h.send("GET", "/reel/hls/bbbbbbbbbbb.m3u8", None, &[("x-den-library-member", &member)]).await;
        assert_eq!(retried.status(), StatusCode::NO_CONTENT);
        drop(retried);
        saw_upstream(&mut requests).await;

        let restarted = reel_at(&origin, Some(h.dir.clone()));
        let refused = restarted
            .send("GET", "/reel/hls/ccccccccccc.m3u8", None, &[("x-den-library-member", &forged)])
            .await;
        assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
        saw_no_upstream(&mut requests);
        let admitted = restarted
            .send("GET", "/reel/hls/ddddddddddd.m3u8", None, &[("x-den-library-member", &member)])
            .await;
        assert_eq!(
            admitted.status(),
            StatusCode::NO_CONTENT,
            "the durable registered proof survives restart"
        );
        drop(admitted);
        saw_upstream(&mut requests).await;
    }

    /// The cap is on viewers at once, because that is what spends the household's upload — not on
    /// trailers, and not on requests, which a rate limit already bounds.
    #[tokio::test]
    async fn a_guest_holds_one_slot_however_many_trailers_it_opens() {
        let mut h = reel();
        Arc::get_mut(&mut h.state).unwrap().guest_media_slots = Arc::new(tokio::sync::Semaphore::new(1));

        let first = h.send("GET", "/reel/hls/aaaaaaaaaaa.m3u8", None, &[]).await;
        assert_eq!(first.status(), StatusCode::BAD_GATEWAY, "admitted, and the addon is not there");

        // The next slide takes that lease over instead of opening a second. Keyed per video this was
        // a 503: Home changes slide every fifteen seconds against a thirty-second idle lease, so one
        // viewer held the trailer playing now and the one before it, idling out with nothing flowing.
        let second = h.send("GET", "/reel/hls/bbbbbbbbbbb.m3u8", None, &[]).await;
        assert_eq!(second.status(), StatusCode::BAD_GATEWAY, "the same viewer, not a second one");

        // A segment rides it too. Refusing one would stall a trailer that is already playing instead
        // of falling back cleanly.
        let segment = h.send("GET", "/reel/hls/seg?u=https%3A%2F%2Fr1.googlevideo.com%2Fx", None, &[]).await;
        assert_eq!(segment.status(), StatusCode::BAD_GATEWAY, "belongs to the admitted session");
    }

    /// The household is not a guest on its own box: every browser in it goes through this relay, so a
    /// cap that counted them would cap the people who own the thing.
    #[tokio::test]
    async fn a_member_takes_no_guest_slot() {
        let mut h = reel();
        Arc::get_mut(&mut h.state).unwrap().guest_media_slots = Arc::new(tokio::sync::Semaphore::new(0));
        let body = json!({ "writes": [{ "k": "aaaaaaaaaaaaaaaa", "base": 0, "v": "c1" }] }).to_string();
        let started =
            h.send("POST", &format!("/lib/{LIB}/batch"), Some(body), &[("x-den-library-token", TOKEN)]).await;
        assert_eq!(started.status(), StatusCode::OK, "the library this membership is proved against");

        let member = format!("{LIB}:{TOKEN}");
        let mine =
            h.send("GET", "/reel/hls/aaaaaaaaaaa.m3u8", None, &[("x-den-library-member", &member)]).await;
        assert_eq!(mine.status(), StatusCode::BAD_GATEWAY, "admitted with no slot to take");

        let guest = h.send("GET", "/reel/hls/bbbbbbbbbbb.m3u8", None, &[]).await;
        assert_eq!(guest.status(), StatusCode::SERVICE_UNAVAILABLE, "a guest still needs one");
        assert!(h
            .state
            .metrics
            .render()
            .contains("den_edge_media_admission_refused_total{reason=\"guest\"} 1\n"));
    }

    #[tokio::test]
    async fn the_member_ceiling_leaves_total_media_capacity_for_a_guest() {
        let mut h = reel();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.media_slots = Arc::new(tokio::sync::Semaphore::new(1));
        state.member_media_slots = Arc::new(tokio::sync::Semaphore::new(0));
        let body = json!({ "writes": [{ "k": "aaaaaaaaaaaaaaaa", "base": 0, "v": "c1" }] }).to_string();
        h.send("POST", &format!("/lib/{LIB}/batch"), Some(body), &[("x-den-library-token", TOKEN)]).await;

        let member = format!("{LIB}:{TOKEN}");
        let refused = h.send("GET", SEGMENT, None, &[("x-den-library-member", &member)]).await;
        assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(crate::handler::tests::body_json(refused).await, json!({ "error": "media_busy" }));

        let guest = h.send("GET", SEGMENT, None, &[]).await;
        assert_eq!(guest.status(), StatusCode::BAD_GATEWAY, "the member refusal consumed no total slot");
    }

    /// The ceiling the concurrency cap cannot be: three streams running all day is still three streams.
    #[tokio::test]
    async fn a_spent_daily_allowance_turns_a_guest_away_but_not_a_member() {
        let mut h = reel();
        Arc::get_mut(&mut h.state).unwrap().media_daily_max = Some(0);
        let body = json!({ "writes": [{ "k": "aaaaaaaaaaaaaaaa", "base": 0, "v": "c1" }] }).to_string();
        h.send("POST", &format!("/lib/{LIB}/batch"), Some(body), &[("x-den-library-token", TOKEN)]).await;

        let guest = h.send("GET", "/reel/hls/aaaaaaaaaaa.m3u8", None, &[]).await;
        assert_eq!(guest.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(h
            .state
            .metrics
            .render()
            .contains("den_edge_media_admission_refused_total{reason=\"daily\"} 1\n"));

        let member = format!("{LIB}:{TOKEN}");
        let mine =
            h.send("GET", "/reel/hls/bbbbbbbbbbb.m3u8", None, &[("x-den-library-member", &member)]).await;
        assert_eq!(mine.status(), StatusCode::BAD_GATEWAY, "a guest ceiling is not the household's");
    }

    /// The playlist a bare element plays by itself carries no stream through here: the segments in it
    /// are Google's own URLs, and the element fetches them direct. Gating it capped the household's
    /// own phones, because a media element cannot send the membership header that hls.js sends.
    #[tokio::test]
    async fn a_native_master_takes_no_guest_slot() {
        let mut h = reel();
        Arc::get_mut(&mut h.state).unwrap().guest_media_slots = Arc::new(tokio::sync::Semaphore::new(0));

        let native = h.send("GET", "/reel/hls/aaaaaaaaaaa.m3u8?native=1", None, &[]).await;
        assert_eq!(native.status(), StatusCode::BAD_GATEWAY, "relayed with no slot to take");

        // The proxied master still opens a session, because its segments do come through here.
        let proxied = h.send("GET", "/reel/hls/aaaaaaaaaaa.m3u8", None, &[]).await;
        assert_eq!(proxied.status(), StatusCode::SERVICE_UNAVAILABLE, "that one is a stream");
        // Refused at the start, where the page turns it into YouTube's embed, and told when to come
        // back rather than left to guess.
        assert!(proxied.headers().contains_key("retry-after"));

        // And the flag buys nothing on the bytes: a segment with no lease open takes a slot itself.
        let segment =
            h.send("GET", "/reel/hls/seg?u=https%3A%2F%2Fr1.googlevideo.com%2Fx&native=1", None, &[]).await;
        assert_eq!(segment.status(), StatusCode::SERVICE_UNAVAILABLE, "a segment is still carried");
    }

    /// A reel that answers every request with `sent` bytes of a 1 MiB body and then holds the connection open, so the
    /// stream is still running when a test looks.
    async fn reel_mid_stream(sent: usize) -> Harness {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let (mut conn, _) = listener.accept().await.unwrap();
                tokio::spawn(async move {
                    let _ = conn.read(&mut [0; 4096]).await;
                    let head =
                        "HTTP/1.1 200 OK\r\ncontent-type: video/mp2t\r\ncontent-length: 1048576\r\n\r\n";
                    conn.write_all(head.as_bytes()).await.unwrap();
                    conn.write_all(&vec![0; sent]).await.unwrap();
                    tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                });
            }
        });
        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/reel=http://{addr}"));
        state.trusted_proxies = vec!["192.168.1.9".parse().unwrap()];
        h
    }

    /// Two first requests from one address can both miss the lease while membership is checked. They must converge
    /// on the one published viewer slot: otherwise one body updates a detached slot and can keep streaming after the
    /// live lease's unrelated activity expires.
    #[tokio::test]
    async fn concurrent_first_guest_media_requests_share_the_published_viewer_slot() {
        use http_body_util::BodyExt;

        let mut h = reel_mid_stream(10).await;
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.media_slots = Arc::new(tokio::sync::Semaphore::new(8));
        state.guest_media_slots = Arc::new(tokio::sync::Semaphore::new(3));
        let gate = Arc::new(tokio::sync::Barrier::new(3));
        *crate::lock(&state.media_admission_gate) = Some(Arc::clone(&gate));
        let h = Arc::new(h);
        let ask = |path: &'static str| {
            let h = Arc::clone(&h);
            tokio::spawn(
                async move { h.send("GET", path, None, &[("x-forwarded-for", "203.0.113.1")]).await },
            )
        };
        let first = ask("/reel/hls/aaaaaaaaaaa.m3u8");
        let second = ask("/reel/hls/bbbbbbbbbbb.m3u8");
        tokio::time::timeout(std::time::Duration::from_secs(2), gate.wait()).await.unwrap();
        crate::lock(&h.state.media_admission_gate).take();
        let first = first.await.unwrap();
        let second = second.await.unwrap();
        assert_eq!((first.status(), second.status()), (StatusCode::OK, StatusCode::OK));
        assert_eq!(h.state.guest_media_slots.available_permits(), 2, "one address is one viewer");

        let published = crate::lock(&h.state.media_leases)
            .values()
            .find_map(|lease| lease.slot.clone())
            .expect("published guest lease");
        let mut first = first.into_body();
        let mut second = second.into_body();
        h.advance(1);
        assert!(first.frame().await.unwrap().unwrap().is_data());
        assert_eq!(published.sent.load(std::sync::atomic::Ordering::Relaxed), h.state.now());
        h.advance(1);
        assert!(second.frame().await.unwrap().unwrap().is_data());
        assert_eq!(
            published.sent.load(std::sync::atomic::Ordering::Relaxed),
            h.state.now(),
            "both racing bodies update the slot retained by the winning lease"
        );

        let third = h.send("GET", SEGMENT, None, &[("x-forwarded-for", "203.0.113.2")]).await;
        let fourth = h.send("GET", SEGMENT, None, &[("x-forwarded-for", "203.0.113.3")]).await;
        assert_eq!((third.status(), fourth.status()), (StatusCode::OK, StatusCode::OK));
        assert_eq!(h.state.guest_media_slots.available_permits(), 0);
        let refused = h.send("GET", SEGMENT, None, &[("x-forwarded-for", "203.0.113.4")]).await;
        assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE, "a fourth viewer cannot enter");

        drop(first);
        assert_eq!(
            h.state.guest_media_slots.available_permits(),
            0,
            "cancelling either racing response cannot release their published viewer slot"
        );
        drop(second);
        assert_eq!(
            h.state.guest_media_slots.available_permits(),
            0,
            "the shared lease remains charged until its documented idle expiry"
        );
        drop((third, fourth));
        h.advance(super::LEASE_IDLE_MS + 1);
        let retried = h.send("GET", SEGMENT, None, &[("x-forwarded-for", "203.0.113.4")]).await;
        assert_eq!(retried.status(), StatusCode::OK, "idle completed bodies return viewer capacity");
    }

    /// An addon that sends its head and part of its body, then goes silent, is given up on at the deadline rather than
    /// holding the relay slot for as long as it stays silent.
    #[tokio::test]
    async fn an_answer_that_stalls_mid_body_is_given_up_on() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut conn, _) = listener.accept().await.unwrap();
            let _ = conn.read(&mut [0; 4096]).await;
            conn.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n{").await.unwrap();
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        });
        let ask = axum::http::Request::get(format!("http://{addr}/x"))
            .body(http_body_util::Full::new(axum::body::Bytes::new()))
            .unwrap();
        let answer = super::client().request(ask).await.unwrap();
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(200);
        let given_up = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            super::collect_by(answer.into_body(), deadline, None, 1, super::MAX_ANSWER_BYTES, None),
        )
        .await
        .expect("still waiting on the body");
        assert_eq!(given_up.unwrap_err().0, StatusCode::GATEWAY_TIMEOUT);
    }

    /// An addon that answers every connection with `head` and then `body` in 64 KiB chunked frames — or, with
    /// `hold`, stops after the first frame and holds the connection open.
    async fn chunked_addon(head: &'static str, body: Vec<u8>, hold: bool) -> Harness {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let body = Arc::new(body);
        tokio::spawn(async move {
            loop {
                let (mut conn, _) = listener.accept().await.unwrap();
                let body = Arc::clone(&body);
                tokio::spawn(async move {
                    let _ = conn.read(&mut [0; 4096]).await;
                    conn.write_all(head.as_bytes()).await.unwrap();
                    for chunk in body.chunks(64 * 1024) {
                        let frame = [format!("{:x}\r\n", chunk.len()).as_bytes(), chunk, b"\r\n"].concat();
                        if conn.write_all(&frame).await.is_err() {
                            return;
                        }
                        if hold {
                            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                        }
                    }
                    let _ = conn.write_all(b"0\r\n\r\n").await;
                });
            }
        });
        let mut h = Harness::new();
        Arc::get_mut(&mut h.state).unwrap().relays = crate::parse_relays(&format!("/scout=http://{addr}"));
        h
    }

    /// The slots free once the task holding a finished answer's slot has run.
    async fn slots_back(slots: &tokio::sync::Semaphore) -> usize {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        slots.available_permits()
    }

    const CHUNKED_JSON: &str = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nset-cookie: a=b\r\n\
                                etag: \"e\"\r\nx-den-policy: maturity:v2\r\ntransfer-encoding: chunked\r\n\r\n";

    /// An answer nothing here rewrites is passed on as it arrives — the whole of it, with only the allowed headers.
    #[tokio::test]
    async fn an_answer_passed_on_as_it_arrives_arrives_whole() {
        let body: Vec<u8> = (0..3 * 1024 * 1024).map(|i| (i % 251) as u8).collect();
        let h = chunked_addon(CHUNKED_JSON, body.clone(), false).await;
        let answer = h.send("GET", "/scout/catalog.json", None, &[]).await;
        assert_eq!(answer.status(), StatusCode::OK);
        assert_eq!(answer.headers()["etag"], "\"e\"");
        assert_eq!(answer.headers()["x-den-policy"], "maturity:v2");
        assert!(!answer.headers().contains_key("set-cookie"), "headers are allowlisted as before");
        let got = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
        assert!(got == body, "{} bytes of {}", got.len(), body.len());
        assert_eq!(slots_back(&h.state.relay_slots).await, super::MAX_IN_FLIGHT, "its slot came back");
        let metrics = h.state.metrics.render();
        assert!(metrics.contains(r#"den_edge_stream_active{class="addon"} 0"#), "{metrics}");
        assert!(metrics.contains(r#"den_edge_stream_retained_bytes{class="addon"} 0"#), "{metrics}");
        assert!(!metrics.contains(r#"den_edge_stream_retained_high_water_bytes{class="addon"} 0"#));
    }

    /// Past `MAX_ANSWER_BYTES`: an answer that says so is a 502 before anything is passed on, and one that does not
    /// is cut off where it passes the cap.
    #[tokio::test]
    async fn an_answer_over_the_cap_is_refused_or_cut_off() {
        let declared = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 8388609\r\n\r\n";
        let h = chunked_addon(declared, Vec::new(), false).await;
        let answer = h.send("GET", "/scout/catalog.json", None, &[]).await;
        assert_eq!(answer.status(), StatusCode::BAD_GATEWAY);
        // A HEAD's length is the resource's, not a body's: nothing is refused for it.
        let head = h.send("HEAD", "/scout/catalog.json", None, &[]).await;
        assert_eq!(head.status(), StatusCode::OK);

        let h = chunked_addon(CHUNKED_JSON, vec![b' '; super::MAX_ANSWER_BYTES + 1], false).await;
        let answer = h.send("GET", "/scout/catalog.json", None, &[]).await;
        assert_eq!(answer.status(), StatusCode::OK, "said before the size was known");
        let cut = axum::body::to_bytes(answer.into_body(), usize::MAX).await;
        assert!(cut.is_err(), "the body ends in an error rather than whole");
        assert_eq!(slots_back(&h.state.relay_slots).await, super::MAX_IN_FLIGHT);
        assert!(h
            .state
            .metrics
            .render()
            .contains(r#"den_edge_stream_terminated_total{class="addon",reason="route_limit"} 1"#));
    }

    /// An answer passed on that goes silent part-way is ended at the idle deadline, and gives its slot back.
    #[tokio::test]
    async fn a_passed_answer_that_stalls_mid_body_is_ended() {
        let h = chunked_addon(CHUNKED_JSON, vec![b' '; 1024 * 1024], true).await;
        let target = &h.state.relays[0].1;
        let ask = axum::http::Request::get(format!("{target}/x"))
            .body(http_body_util::Full::new(axum::body::Bytes::new()))
            .unwrap();
        let answer = super::client().request(ask).await.unwrap();
        let slots = Arc::new(tokio::sync::Semaphore::new(1));
        let slot = Arc::clone(&slots).try_acquire_owned().unwrap();
        let far = tokio::time::Instant::now() + std::time::Duration::from_secs(60);
        let idle = std::time::Duration::from_millis(200);
        let passed = super::passed_body(
            answer.into_body(),
            far,
            idle,
            slot,
            std::sync::Arc::new(crate::metrics::Metrics::default()),
            StatusCode::OK,
            "test-rid".to_owned(),
            "test".to_owned(),
        );
        let ended =
            tokio::time::timeout(std::time::Duration::from_secs(3), axum::body::to_bytes(passed, usize::MAX))
                .await
                .expect("still waiting on the body");
        assert!(ended.is_err());
        assert_eq!(slots_back(&slots).await, 1, "the slot came back");
    }

    /// A browser that stops reading holds the slot no longer than the call's deadline, as a collected answer did.
    #[tokio::test]
    async fn an_unread_passed_answer_gives_its_slot_back_at_the_deadline() {
        let h = chunked_addon(CHUNKED_JSON, vec![b' '; 1024 * 1024], true).await;
        let target = &h.state.relays[0].1;
        let ask = axum::http::Request::get(format!("{target}/x"))
            .body(http_body_util::Full::new(axum::body::Bytes::new()))
            .unwrap();
        let answer = super::client().request(ask).await.unwrap();
        let slots = Arc::new(tokio::sync::Semaphore::new(1));
        let slot = Arc::clone(&slots).try_acquire_owned().unwrap();
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(200);
        let unread = super::passed_body(
            answer.into_body(),
            deadline,
            std::time::Duration::from_secs(60),
            slot,
            std::sync::Arc::new(crate::metrics::Metrics::default()),
            StatusCode::OK,
            "test-rid".to_owned(),
            "test".to_owned(),
        );
        assert_eq!(slots.available_permits(), 0);
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        assert_eq!(slots.available_permits(), 1, "given back without a read");
        assert!(
            axum::body::to_bytes(unread, usize::MAX).await.is_err(),
            "the queued frame is followed by the deadline error"
        );
    }

    /// Once the browser has taken one frame, dropping it wakes a pump that is blocked on a silent upstream.
    #[tokio::test]
    async fn a_closed_passed_answer_promptly_releases_its_slot() {
        use http_body_util::BodyExt;

        let h = chunked_addon(CHUNKED_JSON, vec![b' '; 64 * 1024], true).await;
        let target = &h.state.relays[0].1;
        let ask = axum::http::Request::get(format!("{target}/x"))
            .body(http_body_util::Full::new(axum::body::Bytes::new()))
            .unwrap();
        let answer = super::client().request(ask).await.unwrap();
        let slots = Arc::new(tokio::sync::Semaphore::new(1));
        let slot = Arc::clone(&slots).try_acquire_owned().unwrap();
        let metrics = std::sync::Arc::new(crate::metrics::Metrics::default());
        let mut passed = super::passed_body(
            answer.into_body(),
            tokio::time::Instant::now() + std::time::Duration::from_secs(60),
            std::time::Duration::from_secs(60),
            slot,
            Arc::clone(&metrics),
            StatusCode::OK,
            "test-rid".to_owned(),
            "test".to_owned(),
        );
        assert!(passed.frame().await.unwrap().unwrap().is_data());
        drop(passed);
        tokio::time::timeout(std::time::Duration::from_millis(500), slots.acquire())
            .await
            .expect("the relay slot remained held after its receiver closed")
            .unwrap()
            .forget();
        let rendered = metrics.render();
        assert!(rendered
            .contains(r#"den_edge_stream_terminated_total{class="addon",reason="receiver_closed"} 1"#));
        assert!(rendered.contains(r#"den_edge_stream_active{class="addon"} 0"#));
        assert!(rendered.contains(r#"den_edge_stream_retained_bytes{class="addon"} 0"#));
    }

    /// An answer with no declared length reserves its full route limit before it is read, so concurrent chunked
    /// answers cannot each consume part of the budget and leave none of them enough room to finish.
    #[tokio::test]
    async fn a_collected_answer_of_unknown_length_reserves_its_route_limit_before_it_arrives() {
        let h = chunked_addon(CHUNKED_JSON, vec![b' '; 2 * 1024 * 1024], false).await;
        let target = &h.state.relays[0].1;
        let ask = |_| {
            let ask = axum::http::Request::get(format!("{target}/x"))
                .body(http_body_util::Full::new(axum::body::Bytes::new()))
                .unwrap();
            super::client().request(ask)
        };
        let budget = Arc::new(tokio::sync::Semaphore::new(3 * 1024 * 1024));
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        let limit = 2 * 1024 * 1024;
        let once = super::collect_by(
            ask(()).await.unwrap().into_body(),
            deadline,
            Some(&budget),
            1,
            limit,
            Some(&h.state.metrics),
        )
        .await;
        let (bytes, charge) = once.unwrap();
        assert_eq!(bytes.len(), 2 * 1024 * 1024);
        assert_eq!(budget.available_permits(), 1024 * 1024, "held with the answer");
        let twice = super::collect_by(
            ask(()).await.unwrap().into_body(),
            deadline,
            Some(&budget),
            1,
            limit,
            Some(&h.state.metrics),
        )
        .await;
        assert_eq!(twice.unwrap_err(), (StatusCode::SERVICE_UNAVAILABLE, "relay_busy"));
        assert_eq!(budget.available_permits(), 1024 * 1024, "the refused one's part came back");
        let metrics = h.state.metrics.render();
        assert!(metrics.contains(r#"den_edge_byte_admission_used_bytes{pool="relay_collect"} 2097152"#));
        assert!(metrics.contains(r#"den_edge_byte_admission_refused_total{pool="relay_collect"} 1"#));
        drop(charge);
        assert_eq!(budget.available_permits(), 3 * 1024 * 1024);
        assert!(h
            .state
            .metrics
            .render()
            .contains(r#"den_edge_byte_admission_used_bytes{pool="relay_collect"} 0"#));
    }

    /// A collected answer's charge follows its bytes: a deadline cannot make still-resident memory disappear from
    /// accounting. A slow reader may hold the bounded budget, but cannot make the process admit more such memory.
    #[tokio::test]
    async fn an_unread_collected_answer_stays_charged_until_its_bytes_are_dropped() {
        let budget = Arc::new(tokio::sync::Semaphore::new(1024));
        let charge = Arc::clone(&budget).try_acquire_many_owned(1024).unwrap();
        let unread = super::collected_body(
            axum::body::Bytes::from_static(b"{}"),
            Some(super::CollectedCharge::untracked(charge)),
        );
        assert_eq!(budget.available_permits(), 0, "held while the answer may still be sent");
        tokio::time::sleep(std::time::Duration::from_millis(350)).await;
        assert_eq!(budget.available_permits(), 0, "time alone cannot uncharge resident bytes");
        drop(unread);
        assert_eq!(budget.available_permits(), 1024, "given back when the bytes are dropped");

        // Sent, it comes back as soon as Hyper is done with the owned bytes.
        let charge = Arc::clone(&budget).try_acquire_many_owned(1024).unwrap();
        let read = super::collected_body(
            axum::body::Bytes::from_static(b"{}"),
            Some(super::CollectedCharge::untracked(charge)),
        );
        assert_eq!(axum::body::to_bytes(read, usize::MAX).await.unwrap(), "{}");
        assert_eq!(slots_back(&budget).await, 1024);
    }

    /// A player keeps asking for segments for as long as it plays, and the budget is per minute. Counted in a window
    /// that moved on with every request allowed, a steady viewer's window never closed: at one segment a second the
    /// 601st, ten minutes in, was refused mid-trailer. Browsing the JSON relay met the same wall at its 121st call.
    #[tokio::test]
    async fn a_steady_viewer_or_browser_is_never_refused() {
        let h = reel();
        for i in 0..700 {
            let status = h.send("GET", SEGMENT, None, &[]).await.status();
            assert_ne!(status, StatusCode::TOO_MANY_REQUESTS, "segment {i}");
            h.advance(1_000);
        }
        let h = harness();
        for i in 0..150 {
            assert_ne!(ask(&h, &[]).await, StatusCode::TOO_MANY_REQUESTS, "call {i}");
            h.advance(10_000);
        }
    }

    const SEGMENT: &str = "/reel/hls/seg?u=https%3A%2F%2Fr1.googlevideo.com%2Fx";

    /// A guest's bytes are counted on the day they leave. A stream begun before UTC midnight used to put its later
    /// bytes on the day it began, and in doing so wiped the new day's count back to zero.
    #[tokio::test]
    async fn a_guests_bytes_after_midnight_count_toward_the_new_day() {
        use http_body_util::BodyExt;
        let h = reel_mid_stream(1000).await;
        let resp = h.send("GET", SEGMENT, None, &[("x-forwarded-for", "203.0.113.1")]).await;
        assert_eq!(resp.status(), StatusCode::OK);
        h.advance(86_400_000);
        *crate::lock(&h.state.media_spent) = (1, 500);
        let mut body = resp.into_body();
        let mut got = 0;
        while got < 1000 {
            got += body.frame().await.unwrap().unwrap().into_data().unwrap().len();
        }
        assert_eq!(*crate::lock(&h.state.media_spent), (1, 1500));
        let metrics = h.state.metrics.render();
        assert!(!metrics.contains(r#"den_edge_stream_retained_high_water_bytes{class="media"} 0"#));
    }

    /// The guest cap bounds viewers at once, so a slot is held for as long as a guest's trailer is still streaming,
    /// not only for the thirty seconds after its last request: a long stream used to outlive it and let another
    /// guest in past the cap.
    #[tokio::test]
    async fn a_guest_slot_is_held_while_its_trailer_streams() {
        use http_body_util::BodyExt;
        let mut h = reel_mid_stream(10).await;
        Arc::get_mut(&mut h.state).unwrap().guest_media_slots = Arc::new(tokio::sync::Semaphore::new(1));
        let first = h.send("GET", SEGMENT, None, &[("x-forwarded-for", "203.0.113.1")]).await;
        assert_eq!(first.status(), StatusCode::OK);
        let mut body = first.into_body();
        h.advance(super::LEASE_IDLE_MS - 1);
        assert_eq!(body.frame().await.unwrap().unwrap().into_data().unwrap().len(), 10);
        h.advance(2);

        let other = h.send("GET", SEGMENT, None, &[("x-forwarded-for", "203.0.113.2")]).await;
        assert_eq!(other.status(), StatusCode::SERVICE_UNAVAILABLE, "the first guest is still watching");
        let same = h.send("GET", SEGMENT, None, &[("x-forwarded-for", "203.0.113.1")]).await;
        assert_eq!(same.status(), StatusCode::OK, "and still holds its own slot");

        drop((body, same));
        h.advance(super::LEASE_IDLE_MS + 1);
        let other = h.send("GET", SEGMENT, None, &[("x-forwarded-for", "203.0.113.2")]).await;
        assert_eq!(other.status(), StatusCode::OK, "the slot came back once it stopped");
    }

    #[tokio::test]
    async fn a_total_media_slot_follows_the_response_body() {
        let mut h = reel_mid_stream(10).await;
        Arc::get_mut(&mut h.state).unwrap().media_slots = Arc::new(tokio::sync::Semaphore::new(1));
        let first = h.send("GET", SEGMENT, None, &[("x-forwarded-for", "203.0.113.1")]).await;
        assert_eq!(first.status(), StatusCode::OK);
        assert_eq!(h.state.media_slots.available_permits(), 0, "the unread body owns the slot");
        assert!(h.state.metrics.render().contains("den_edge_media_admission_active{audience=\"guest\"} 1\n"));

        let refused = h.send("GET", SEGMENT, None, &[("x-forwarded-for", "203.0.113.2")]).await;
        assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(refused.headers().contains_key("retry-after"));
        assert!(h
            .state
            .metrics
            .render()
            .contains("den_edge_media_admission_refused_total{reason=\"total\"} 1\n"));
        drop(first);
        assert_eq!(slots_back(&h.state.media_slots).await, 1);
        let metrics = h.state.metrics.render();
        assert!(metrics.contains("den_edge_media_admission_active{audience=\"guest\"} 0\n"));
        assert!(metrics.contains("den_edge_media_admission_high_water{audience=\"guest\"} 1\n"));
        assert!(metrics.contains(r#"den_edge_stream_active{class="media"} 0"#));
        assert!(metrics.contains(r#"den_edge_stream_high_water{class="media"} 1"#));
        assert!(metrics.contains(r#"den_edge_stream_retained_bytes{class="media"} 0"#));

        let admitted = h.send("GET", SEGMENT, None, &[("x-forwarded-for", "203.0.113.2")]).await;
        assert_eq!(admitted.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn a_silent_media_source_returns_every_admission_slot() {
        let mut h = reel_mid_stream(0).await;
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.media_slots = Arc::new(tokio::sync::Semaphore::new(1));
        state.member_media_slots = Arc::new(tokio::sync::Semaphore::new(1));
        let body = json!({ "writes": [{ "k": "aaaaaaaaaaaaaaaa", "base": 0, "v": "c1" }] }).to_string();
        h.send("POST", &format!("/lib/{LIB}/batch"), Some(body), &[("x-den-library-token", TOKEN)]).await;
        let member = format!("{LIB}:{TOKEN}");

        let response = h.send("GET", SEGMENT, None, &[("x-den-library-member", &member)]).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(h.state.media_slots.available_permits(), 0);
        assert_eq!(h.state.member_media_slots.available_permits(), 0);
        tokio::time::sleep(super::MEDIA_IDLE + std::time::Duration::from_millis(20)).await;
        assert_eq!(slots_back(&h.state.media_slots).await, 1);
        assert_eq!(slots_back(&h.state.member_media_slots).await, 1);
        assert!(h
            .state
            .metrics
            .render()
            .contains("den_edge_media_admission_active{audience=\"member\"} 0\n"));
        assert!(axum::body::to_bytes(response.into_body(), usize::MAX).await.is_err());
    }

    #[tokio::test]
    async fn a_member_media_slot_follows_the_response_body() {
        let mut h = reel_mid_stream(10).await;
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.media_slots = Arc::new(tokio::sync::Semaphore::new(2));
        state.member_media_slots = Arc::new(tokio::sync::Semaphore::new(1));
        let body = json!({ "writes": [{ "k": "aaaaaaaaaaaaaaaa", "base": 0, "v": "c1" }] }).to_string();
        h.send("POST", &format!("/lib/{LIB}/batch"), Some(body), &[("x-den-library-token", TOKEN)]).await;
        let member = format!("{LIB}:{TOKEN}");

        let first = h.send("GET", SEGMENT, None, &[("x-den-library-member", &member)]).await;
        assert_eq!(first.status(), StatusCode::OK);
        assert_eq!(h.state.member_media_slots.available_permits(), 0);
        assert_eq!(h.state.media_slots.available_permits(), 1);
        assert!(h
            .state
            .metrics
            .render()
            .contains("den_edge_media_admission_active{audience=\"member\"} 1\n"));

        let refused = h.send("GET", SEGMENT, None, &[("x-den-library-member", &member)]).await;
        assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(h.state.media_slots.available_permits(), 1, "the refused member returned its total slot");
        assert!(h
            .state
            .metrics
            .render()
            .contains("den_edge_media_admission_refused_total{reason=\"member\"} 1\n"));
        drop(first);
        assert_eq!(slots_back(&h.state.member_media_slots).await, 1);
        assert_eq!(slots_back(&h.state.media_slots).await, 2);
        assert!(h
            .state
            .metrics
            .render()
            .contains("den_edge_media_admission_active{audience=\"member\"} 0\n"));

        let admitted = h.send("GET", SEGMENT, None, &[("x-den-library-member", &member)]).await;
        assert_eq!(admitted.status(), StatusCode::OK);
    }

    /// A body that stops sending — a paused trailer, a phone gone off Wi-Fi, a stalled addon — gives its slot back
    /// once it has been silent for the idle time, though its connection is still open; it used to hold the slot for
    /// as long as it stayed open. The stream itself is not cut.
    #[tokio::test]
    async fn a_guest_slot_comes_back_from_a_stream_that_went_silent() {
        use http_body_util::BodyExt;
        let mut h = reel_mid_stream(10).await;
        Arc::get_mut(&mut h.state).unwrap().guest_media_slots = Arc::new(tokio::sync::Semaphore::new(1));
        let first = h.send("GET", SEGMENT, None, &[("x-forwarded-for", "203.0.113.1")]).await;
        assert_eq!(first.status(), StatusCode::OK);
        let mut body = first.into_body();
        assert_eq!(body.frame().await.unwrap().unwrap().into_data().unwrap().len(), 10);
        h.advance(super::LEASE_IDLE_MS + 1);

        let other = h.send("GET", SEGMENT, None, &[("x-forwarded-for", "203.0.113.2")]).await;
        assert_eq!(other.status(), StatusCode::OK, "the silent stream gave its slot back");
        let again = h.send("GET", SEGMENT, None, &[("x-forwarded-for", "203.0.113.1")]).await;
        assert_eq!(again.status(), StatusCode::SERVICE_UNAVAILABLE, "and its address starts over for one");
        drop(body);
    }

    /// The `CDN-Cache-Control` `public_addon` sends: atlas's for a dataset answer.
    const EDGE_POLICY: &str = "max-age=2592000, stale-while-revalidate=86400, stale-if-error=604800";

    /// An addon that says its answer may be kept by anyone, and echoes the validator it was sent.
    async fn public_addon() -> String {
        use axum::http::{header, HeaderValue};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = axum::Router::new().fallback(|req: axum::extract::Request| async move {
            let since = req.headers().get(header::IF_MODIFIED_SINCE).map(|v| v.to_str().unwrap().to_owned());
            // Read the whole request, as atlas does. Answering a large POST with its body unread makes hyper close the
            // connection with bytes still unread, which resets it under the relay's write: a 502 that depends only
            // on scheduling.
            axum::body::to_bytes(req.into_body(), usize::MAX).await.unwrap();
            let mut resp =
                axum::response::Response::new(axum::body::Body::from(json!({ "since": since }).to_string()));
            resp.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=300, stale-while-revalidate=60"),
            );
            resp.headers_mut().insert("cdn-cache-control", HeaderValue::from_static(EDGE_POLICY));
            resp.headers_mut().insert("cache-tag", HeaderValue::from_static("atlas"));
            resp
        });
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{addr}")
    }

    /// A browser cancels or reannounces a download it queued with `DELETE` on the play ticket. That one
    /// `DELETE` is relayed, as it was asked; every other is refused before scout is asked anything.
    #[tokio::test]
    async fn a_download_cancel_is_the_one_delete_relayed() {
        let asked = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = upstream.local_addr().unwrap();
        let app = axum::Router::new().fallback({
            let asked = Arc::clone(&asked);
            move |req: axum::extract::Request| {
                let asked = Arc::clone(&asked);
                async move {
                    asked.lock().unwrap().push(format!("{} {}", req.method(), req.uri()));
                    StatusCode::NO_CONTENT
                }
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });
        let mut h = Harness::new();
        Arc::get_mut(&mut h.state).unwrap().relays =
            crate::parse_relays(&format!("/scout=http://{addr},/den=http://{addr}"));
        for allowed in ["/scout/p/AbC_-9", "/scout/p/AbC_-9?op=reannounce", "/den/p/AbC_-9?op=reannounce"] {
            assert_eq!(
                h.send("DELETE", allowed, None, &[]).await.status(),
                StatusCode::NO_CONTENT,
                "{allowed}"
            );
        }
        for refused in [
            "/scout/configure",
            "/scout/p/AbC_-9?op=purge",
            "/scout/p/a/b",
            "/scout/p/..%2Fconfigure",
            "/scout/cfg/play/token",
            "/den/cfg/wanted",
            "/den/p/AbC_-9?op=purge",
            "/den/play/token",
        ] {
            let answer = h.send("DELETE", refused, None, &[]).await;
            assert_eq!(answer.status(), StatusCode::METHOD_NOT_ALLOWED, "{refused}");
        }
        // Hearth owns its `/den` mount, so the relay keeps the prefix there.
        assert_eq!(
            *asked.lock().unwrap(),
            ["DELETE /p/AbC_-9", "DELETE /p/AbC_-9?op=reannounce", "DELETE /den/p/AbC_-9?op=reannounce"]
        );
    }

    /// A profile's content policy rides on atlas' query (`maximumAge`, `unknownRatings`, `region`, `kidAudience`) or, for
    /// the personalised `POST /recommend`, in its body. Atlas filters before ranking and paging, and the browser, this
    /// relay and Cloudflare all key a GET by its URL, so the relay must hand atlas exactly what was asked — never strip,
    /// reorder or default a policy parameter, or one profile's page would answer another's.
    #[tokio::test]
    async fn atlas_gets_the_profile_policy_exactly_as_asked() {
        let asked = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = upstream.local_addr().unwrap();
        let app = axum::Router::new().fallback({
            let asked = Arc::clone(&asked);
            move |req: axum::extract::Request| {
                let asked = Arc::clone(&asked);
                async move {
                    let (parts, body) = req.into_parts();
                    let body = axum::body::to_bytes(body, usize::MAX).await.unwrap();
                    asked.lock().unwrap().push(format!(
                        "{} {} {}",
                        parts.method,
                        parts.uri,
                        String::from_utf8_lossy(&body)
                    ));
                    StatusCode::NO_CONTENT
                }
            }
        });
        tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });
        let mut h = Harness::new();
        Arc::get_mut(&mut h.state).unwrap().relays = crate::parse_relays(&format!("/atlas=http://{addr}"));
        let policy = "maximumAge=12&unknownRatings=block&kidAudience=child-or-teen";
        let rows = format!("/atlas/index/rows/movie/subgenre/Heist.json?skip=24&limit=24&{policy}");
        let recommend =
            json!({ "surface": "home", "maximumAge": 12, "unknownRatings": "block", "kidAudience": "child" })
                .to_string();
        for path in [rows.as_str(), "/atlas/index/title/movie/603.json?maximumAge=12&unknownRatings=block"] {
            assert_eq!(h.send("GET", path, None, &[]).await.status(), StatusCode::NO_CONTENT, "{path}");
        }
        h.send("POST", "/atlas/recommend", Some(recommend), &[]).await;
        let shared = format!("/atlas/recommend/home.json?day=2026-10-13&{policy}");
        h.send("GET", &shared, None, &[]).await;
        let asked = asked.lock().unwrap();
        assert_eq!(
            [&asked[0], &asked[1], &asked[3]],
            [
                &format!("GET /index/rows/movie/subgenre/Heist.json?skip=24&limit=24&{policy} "),
                "GET /index/title/movie/603.json?maximumAge=12&unknownRatings=block ",
                &format!("GET /recommend/home.json?day=2026-10-13&{policy} "),
            ]
        );
        // The relay adds today's TMDB lists to a ranking request as candidates (`billboard.rs`); atlas applies the
        // policy to that whole pool, so every field of it must reach atlas as the browser wrote it.
        let sent: serde_json::Value =
            serde_json::from_str(asked[2].strip_prefix("POST /recommend ").unwrap()).unwrap();
        assert_eq!(sent["surface"], "home");
        assert_eq!(sent["maximumAge"], 12);
        assert_eq!(sent["unknownRatings"], "block");
        assert_eq!(sent["kidAudience"], "child");
    }

    /// Only a member is answered on the web name, so what scout says anyone may keep must not be kept by a shared
    /// cache in front of it, to be handed to whoever asks next.
    #[tokio::test]
    async fn scout_on_the_web_name_is_never_shared_caching_material() {
        let addon = public_addon().await;
        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/scout={addon}, /atlas={addon}"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        let body = json!({ "writes": [{ "k": "aaaaaaaaaaaaaaaa", "base": 0, "v": "c1" }] }).to_string();
        h.send("POST", &format!("/lib/{LIB}/batch"), Some(body), &[("x-den-library-token", TOKEN)]).await;
        let member = format!("{LIB}:{TOKEN}");

        let policy =
            |resp: axum::response::Response| resp.headers()["cache-control"].to_str().unwrap().to_owned();
        let web = h
            .send(
                "GET",
                "/scout/cfg/manifest.json",
                None,
                &[("host", "den.example"), ("x-den-library-member", &member)],
            )
            .await;
        // Cloudflare reads `CDN-Cache-Control` in place of `Cache-Control`: a private answer keeps neither.
        assert!(!web.headers().contains_key("cdn-cache-control"), "a member's answer has no shared lifetime");
        assert_eq!(policy(web), "private, max-age=300, stale-while-revalidate=60");
        let lan = h.send("GET", "/scout/cfg/manifest.json", None, &[]).await;
        assert_eq!(
            policy(lan),
            "public, max-age=300, stale-while-revalidate=60",
            "anyone may ask on the LAN"
        );
        let atlas = h.send("GET", "/atlas/recommend", None, &[("host", "den.example")]).await;
        // Its tag too, which is what purges Cloudflare's copy when atlas or its dataset changes, and how long
        // Cloudflare keeps it and hands it out while atlas cannot answer.
        assert_eq!(atlas.headers()["cache-tag"], "atlas");
        assert_eq!(atlas.headers()["cdn-cache-control"], EDGE_POLICY);
        assert_eq!(policy(atlas), "public, max-age=300, stale-while-revalidate=60", "atlas answers everyone");

        assert_eq!(super::private(&"no-store".parse().unwrap()), "no-store");
        assert_eq!(super::private(&"PUBLIC,max-age=5".parse().unwrap()), "private, max-age=5");
    }

    /// An addon answer that names no policy has nothing for `private` to turn private. Cloudflare's rule would keep
    /// it for its default TTL and hand a member's answer on, so it leaves here as `no-store`.
    #[tokio::test]
    async fn an_answer_naming_no_policy_is_never_kept() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = axum::Router::new().fallback(|| async { "{}" });
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/scout=http://{addr}"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        let body = json!({ "writes": [{ "k": "aaaaaaaaaaaaaaaa", "base": 0, "v": "c1" }] }).to_string();
        h.send("POST", &format!("/lib/{LIB}/batch"), Some(body), &[("x-den-library-token", TOKEN)]).await;
        let member = format!("{LIB}:{TOKEN}");

        let web = h
            .send(
                "GET",
                "/scout/cfg/manifest.json",
                None,
                &[("host", "den.example"), ("x-den-library-member", &member)],
            )
            .await;
        assert_eq!(web.status(), StatusCode::OK);
        assert_eq!(web.headers()["cache-control"], "no-store");
    }

    /// A trailer's revalidation is the addon's 304 too, whichever validator the player holds.
    #[tokio::test]
    async fn the_media_relay_passes_on_if_modified_since() {
        let addon = public_addon().await;
        let mut h = Harness::new();
        Arc::get_mut(&mut h.state).unwrap().relays = crate::parse_relays(&format!("/reel={addon}"));
        let since = "Sat, 12 Sep 2026 12:00:00 GMT";
        let resp = h.send("GET", "/reel/play/abc.mp4", None, &[("if-modified-since", since)]).await;
        assert_eq!(crate::handler::tests::body_json(resp).await, json!({ "since": since }));
    }

    /// The public names are served through Cloudflare, which does not allow serving video: no trailer bytes there,
    /// in any of reel's shapes. A native master (a playlist; Google serves the segments) and the LAN face still pass.
    #[tokio::test]
    async fn the_public_names_relay_no_trailer_bytes() {
        let addon = public_addon().await;
        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.relays = crate::parse_relays(&format!("/reel={addon}"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "d.example");
        state.api_hosts = crate::parse_hosts("API_HOSTS", "d-api.example");
        state.tv_web_hosts = crate::parse_hosts("TV_WEB_HOSTS", "den-tv.example");
        let carried = [
            "/reel/m/s/AbC123?s=tag",
            "/reel/cfg/m/s/AbC123?s=tag",
            "/reel/m/s/seg?u=x",
            "/reel/play/dQw4w9WgXcQ.mp4",
            "/reel/progressive/dQw4w9WgXcQ.mp4",
            "/reel/hls/dQw4w9WgXcQ.m3u8?s=tag",
            "/reel/hls/seg?u=x",
        ];
        for host in ["d.example", "d-api.example", "den-tv.example"] {
            for path in carried {
                let refused = h.send("GET", path, None, &[("host", host)]).await;
                assert_eq!(refused.status(), StatusCode::NOT_FOUND, "{host}{path}");
            }
            // The device API's name serves no reel route at all, native master or not.
            let native = if host == "d-api.example" { StatusCode::NOT_FOUND } else { StatusCode::OK };
            for path in ["/reel/m/n/AbC123?s=tag", "/reel/hls/dQw4w9WgXcQ.m3u8?s=tag&native=1"] {
                let passed = h.send("GET", path, None, &[("host", host)]).await;
                assert_eq!(passed.status(), native, "{host}{path}");
            }
        }
        // Any other name (the LAN address, the tailnet's) carries them as before.
        assert_eq!(h.send("GET", "/reel/play/dQw4w9WgXcQ.mp4", None, &[]).await.status(), StatusCode::OK);
    }

    #[test]
    fn only_the_unnamed_face_relays_a_carried_trailer() {
        use crate::handler::Face;
        let carried = ("/reel/m/s/AbC123", Some("s=tag"));
        let native = ("/reel/m/n/AbC123", Some("s=tag"));
        let plan = ("/reel/sources/trailer.json", Some("v=2"));
        for face in [Face::Web, Face::Api, Face::Tv, Face::Both, Face::Invalid] {
            let may = |(path, query): (&str, Option<&str>)| super::may_relay_reel_media(face, path, query);
            assert_eq!(may(carried), face == Face::Both, "{face:?} carried");
            assert!(may(native), "{face:?} native master");
            assert!(may(plan), "{face:?} json");
        }
    }

    #[test]
    fn only_a_playlist_asked_for_natively_is_exempt() {
        assert!(super::native_master("/reel/hls/dQw4w9WgXcQ.m3u8", Some("s=tag&native=1")));
        assert!(!super::native_master("/reel/hls/dQw4w9WgXcQ.m3u8", Some("s=tag")));
        assert!(!super::native_master("/reel/hls/dQw4w9WgXcQ.m3u8", None));
        // The file and the segments are what this box carries, whatever they ask for.
        assert!(!super::native_master("/reel/play/dQw4w9WgXcQ.mp4", Some("native=1")));
        assert!(!super::native_master("/reel/hls/seg", Some("u=x&native=1")));
        // Minted URLs say which they are in the path, because the blob that decides it is reel's to read.
        // No `native=1` needed, and none believed: the segment is the whole of it.
        assert!(super::native_master("/reel/m/n/AbC123", Some("s=tag")));
        assert!(super::native_master("/reel/cfg/m/n/AbC123", Some("s=tag")));
        assert!(!super::native_master("/reel/m/s/AbC123", Some("s=tag")));
        // A proxied master's segments are carried by this box, one slot each.
        assert!(!super::native_master("/reel/m/s/seg", Some("u=x")));
        // Claiming it in the query buys nothing now the path is what is read.
        assert!(!super::native_master("/reel/m/s/AbC123", Some("s=tag&native=1")));
    }

    /// A master and a file name their video; a segment carries its own URL in the query and names none.
    #[test]
    fn a_media_path_names_its_video_where_it_has_one() {
        assert_eq!(super::media_video("/reel/hls/dQw4w9WgXcQ.m3u8"), Some("dQw4w9WgXcQ"));
        assert_eq!(super::media_video("/reel/cfg/play/dQw4w9WgXcQ.mp4"), Some("dQw4w9WgXcQ"));
        assert_eq!(super::media_video("/reel/hls/seg"), None);
        assert_eq!(super::media_video("/reel/cfg/meta/movie/tmdb:550.json"), None);
    }

    /// A trailer's bytes are streamed and a lookup is not, and nothing outside reel is streamed at all —
    /// otherwise any addon could be proxied without a ceiling by naming a path `/play/`.
    #[test]
    fn only_reels_own_media_paths_stream() {
        // `/progressive` belongs here for the reason the others do, and it was left out when den-edge
        // started asking for it: the JSON path collects a whole body and refuses anything past eight
        // megabytes, so a trailer served that way came back 502 — measured, on a 7 MB slide that only
        // squeaked under it and a larger one that did not. It forwards no `Range` either, so nothing
        // relayed that way could seek.
        for path in [
            "/reel/play/abc.mp4",
            "/reel/cfg/play/abc.mp4",
            "/reel/hls/abc.m3u8",
            "/reel/seg/1.ts",
            "/reel/progressive/abc.mp4",
            "/reel/cfg/progressive/abc.mp4",
            // Minted URLs: both kinds, the proxied master's segments, and one behind an install's config.
            "/reel/m/n/AbC123",
            "/reel/m/s/AbC123",
            "/reel/m/s/seg",
            "/reel/cfg/m/s/AbC123",
            // A kind reel has not invented yet. Listing only the known ones is how `/progressive` came to
            // be relayed as JSON, collected whole and refused past eight megabytes, so anything minted
            // streams — being wrongly called media costs nothing, and being wrongly called JSON breaks it.
            "/reel/m/x/AbC123",
        ] {
            assert!(super::media(path), "{path}");
        }
        for path in [
            "/reel/cfg/meta/movie/tmdb:550.json",
            "/reel/direct/abc.json",
            "/scout/cfg/play/ticket",
            "/atlas/recommend",
            "/playlist",
            // `m` naming nothing is not a minted URL; reel dropped the bare `/m/<blob>` form.
            "/reel/m",
        ] {
            assert!(!super::media(path), "{path}");
        }
    }
}
