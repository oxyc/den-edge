//! Guest grants: a library owner invites a named, revocable, optionally expiring guest who
//! gets the owner's addons without ever holding one of their install links.
//!
//!   POST   /lib/{id}/grants          { name, addons, installs, codeExpiresAt?, accessDays?|accessUntil?, devices? } → { gid, code, grant }
//!   GET    /lib/{id}/grants          → { grants }
//!   PUT    /lib/{id}/grants/{gid}    any of the fields above → { grant }
//!   DELETE /lib/{id}/grants/{gid}    revokes → 204
//!   POST   /lib/{id}/grants/{gid}/code  { codeExpiresAt? } → { code, devicesRaised, grant }: a new invite code for the
//!                                    same guest; the old one stops working, a full finite device list gains one slot
//!                                    (max 5), and an unlimited list remains unlimited
//!   POST   /grant/redeem             { code, secretHash } → { gid, name, addons, expiresAt }
//!   GET    /grant/addons             (x-den-grant) → { gid, name, expiresAt, addons: { <addon>: "/<addon>/~<gid>" } }
//!   POST   /grant/den-configure      (grant or member proof) → a short-lived, HttpOnly setup cookie; native
//!                                    browser forms are redirected to the corresponding setup page
//!   DELETE /grant/{gid}              (x-den-grant) the guest leaves → 204
//!   POST   /grant/library            (x-den-grant) { id, tokenHash } reserves the one library this grant may start → 204
//!   POST   /grant/device-ticket      (x-den-grant) → { ticket, expiresAt }: one more device may join, once, soon
//!   POST   /grant/device             { ticket, secretHash } → as redeem; 409 devices_full when no slot is free
//!
//! A guest's own library (oxyc/den-edge#390). With `NEW_LIBRARIES=members` a library starts only with proof of another
//! one, which a guest has not got. A live grant may reserve ONE library id, bound to the SHA-256 of that library's write
//! token, and the library's first write then starts it (`reserved_for`). From then on it is an ordinary library that
//! only its key holders touch: the reservation is the grant's whole part, and ending the grant (revoke, expiry, leaving)
//! never reaches the library. A device ticket lets a device that already holds the grant admit one more device without
//! the invite code: the ticket is 128 random bits, lives ten minutes in memory, is spent by the first device that
//! presents its own secret hash, and takes a slot only when one is free — the same limit `redeem` keeps.
//!
//! The host proves membership as `is_member` does (`x-den-library-member: <id>:<token>`, `<id>` being the
//! library in the path). A guest is NOT a member: it holds a per-device secret whose SHA-256 is all that is kept,
//! sent as `x-den-grant: <gid>:<secret>` and honoured by the relay (`relay::guest`), which swaps the virtual
//! `~<gid>` install for the host's real one. That real install is the escrow: only its validated single config
//! segment is stored, never a URL, so the relay table alone decides where a request goes.
//!
//! Every secret comes from the OS random source and only its hash is written down; comparisons are constant time.
//! Nothing here is derived from the clock except expiry, which is decided from `state.clock` on every call, so it
//! is exact without a timer. A sweep ends the remux sessions of a grant that stopped being live and reaps the
//! records 30 days after.
//!
//! On disk: `grants/`, one file per grant (`g:<gid>`) and an `index` of `{gid, host}` — the store cannot list a
//! directory, and the per-host live cap and the sweep both need to. The directory is mode 0700 and is left out
//! of backups: escrow is a bearer copy of the host's installs, and a restored store simply reissues.

use crate::handler::{
    constant_time_eq, error, internal, json_reply, method_not_allowed, read_json, retry_after, MAX_BODY_BYTES,
};
use crate::AppState;
use axum::body::{Body, Bytes};
use axum::extract::Request;
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::response::Response;
use http_body_util::Full;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::io;
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

/// The guest's credential, `<gid>:<secret>`. Same origin only, never in a URL.
pub const HEADER: &str = "x-den-grant";

#[cfg(test)]
pub struct AuthorityGate {
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

#[cfg(test)]
impl AuthorityGate {
    fn new() -> Self {
        Self { entered: tokio::sync::Notify::new(), release: tokio::sync::Notify::new() }
    }
}

const CONFIGURE_COOKIE: &str = "den_guest_configure";
const MEMBER_CONFIGURE_COOKIE: &str = "den_member_configure";
const CONFIGURE_COOKIE_MAX_AGE: u64 = 15 * 60;
/// The kinds of addon a grant knows how to lend, each with its own install shape and guest routes, in the order
/// `escrow` hashes them. Which of them a deployment lends is its relay table's call (`lendable`).
pub const ADDONS: [&str; 5] = ["den", "scout", "atlas", "reel", "subtitles"];

/// The kinds this deployment lends: those `ADDON_RELAY` relays a guest's requests for (`/<kind>`). A guest path for any
/// other kind has nowhere to go, so a grant never names one.
fn lendable(relays: &[(String, String)]) -> Vec<&'static str> {
    ADDONS
        .into_iter()
        .filter(|kind| relays.iter().any(|(prefix, _)| prefix.strip_prefix('/') == Some(*kind)))
        .collect()
}

const NS: &str = "grants";
const INDEX: &str = "index";
const VERSION: u32 = 1;
const DAY_MS: u64 = 86_400_000;
const CODE_DEFAULT_MS: u64 = 14 * DAY_MS;
const CODE_MAX_MS: u64 = 90 * DAY_MS;
/// How long an ended grant's record is kept, so the host can still see it and extend it.
const REAP_MS: u64 = 30 * DAY_MS;
/// Grants a host may have running (invited or active).
const MAX_LIVE: usize = 10;
/// Records of one host, ended ones included, so revoking and re-inviting cannot grow the store without bound.
const MAX_RECORDS: usize = 100;
const NAME_MAX: usize = 60;
/// A config segment is a few hundred bytes; this is room, not a target.
const SEGMENT_MAX: usize = 2048;
const SEGMENT_MIN: usize = 16;
/// A combined Den config may decode to 16 KiB in Hearth. Its unpadded base64url path segment is at most this long.
const DEN_SEGMENT_MAX: usize = 21_848;
/// Grant records across every host, ended ones included, so the index and the sweep stay small.
const MAX_TOTAL: usize = 200;
/// Redeem attempts per address per minute. A code is 128 bits, so this is about not doing work for a flood.
const REDEEM_PER_WINDOW: u32 = 10;
/// How long a device ticket can be spent, and how many one grant may have outstanding.
const TICKET_MS: u64 = 10 * 60 * 1000;
const MAX_TICKETS: usize = 3;
const LIBRARY_PER_WINDOW: u32 = 20;
const HOST_PER_WINDOW: u32 = 60;
const ADDONS_PER_WINDOW: u32 = 300;
/// Distinct addresses one grant may open the public media listener for, so rotating addresses cannot open
/// many sources. A source is forgotten after the longest a session lives.
pub const MAX_SOURCES: usize = 4;
const SOURCE_TTL_MS: u64 = 6 * 60 * 60 * 1000;
/// den-remux caps every session at film length plus grace, and at six hours absolutely. A kill is useful only
/// until that deadline: after it, no session that existed when the grant ended can remain.
const REMUX_SESSION_MAX_MS: u64 = 6 * 60 * 60 * 1000;
const SWEEP_EVERY: Duration = Duration::from_secs(30);
const KILL_TIMEOUT: Duration = Duration::from_secs(5);

/// What lives in memory beside the records: nothing here is worth writing to disk.
#[derive(Default)]
pub struct Grants {
    /// Held across every read-modify-write of a record or the index, and so across redeem's check-and-mark.
    lock: tokio::sync::Mutex<()>,
    /// When each grant last made a call. Kept in memory: a write per relayed call would be the hot path's cost.
    last_used: Mutex<HashMap<String, u64>>,
    /// Source addresses a grant's media listener was opened for, and when.
    sources: Mutex<HashMap<String, Vec<(IpAddr, u64)>>>,
    kill_unconfigured: AtomicBool,
    /// Device tickets by the SHA-256 of the ticket: a restart forgets them, and the guest asks for another.
    tickets: Mutex<HashMap<String, Ticket>>,
}

struct Ticket {
    gid: String,
    expires_at: u64,
}

impl Grants {
    /// May `gid` open its media listener for `addr`? A known address always may; a new one only while the
    /// grant holds fewer than `MAX_SOURCES`.
    pub fn allow_source(&self, gid: &str, addr: IpAddr, now: u64) -> bool {
        let mut sources = crate::lock(&self.sources);
        remember_source(sources.entry(gid.to_owned()).or_default(), addr, now, MAX_SOURCES, SOURCE_TTL_MS)
    }

    fn forget(&self, gid: &str) {
        crate::lock(&self.sources).remove(gid);
        crate::lock(&self.last_used).remove(gid);
        crate::lock(&self.tickets).retain(|_, t| t.gid != gid);
    }

    /// Mint a ticket for `gid`, keeping at most `MAX_TICKETS` of its own and dropping every lapsed one.
    fn mint_ticket(&self, gid: &str, now: u64) -> (String, u64) {
        let ticket = format!("{gid}.{}", b64url(&crate::random_bytes::<16>()));
        let expires_at = now + TICKET_MS;
        let mut tickets = crate::lock(&self.tickets);
        tickets.retain(|_, t| t.expires_at > now);
        let mut mine: Vec<(String, u64)> =
            tickets.iter().filter(|(_, t)| t.gid == gid).map(|(k, t)| (k.clone(), t.expires_at)).collect();
        mine.sort_by_key(|(_, at)| *at);
        while mine.len() >= MAX_TICKETS {
            let (oldest, _) = mine.remove(0);
            tickets.remove(&oldest);
        }
        tickets.insert(sha(ticket.as_bytes()), Ticket { gid: gid.to_owned(), expires_at });
        (ticket, expires_at)
    }
}

/// Add `addr` to `list`, the addresses seen within `ttl_ms`: a known one always, a new one only while fewer than
/// `max` are held. What `allow_source` counts per grant, and the relay counts per member for hinted addresses.
pub fn remember_source(
    list: &mut Vec<(IpAddr, u64)>,
    addr: IpAddr,
    now: u64,
    max: usize,
    ttl_ms: u64,
) -> bool {
    list.retain(|(_, at)| now.saturating_sub(*at) < ttl_ms);
    if let Some(known) = list.iter_mut().find(|(a, _)| *a == addr) {
        known.1 = now;
        return true;
    }
    if list.len() >= max {
        return false;
    }
    list.push((addr, now));
    true
}

#[derive(Serialize, Deserialize, Clone)]
struct Record {
    v: u32,
    gid: String,
    name: String,
    /// The library that owns it.
    host: String,
    /// Hex SHA-256 of the invite code.
    code_hash: String,
    /// Hex SHA-256 of each redeemed device's secret.
    devices: Vec<String>,
    /// A finite guest-device limit, or no product limit. Missing values in records written by an
    /// older edge keep the original one-device default; an explicit JSON null means unlimited.
    #[serde(default = "default_device_limit")]
    max_devices: Option<u32>,
    addons: Vec<String>,
    /// The escrow: addon → the host's real config segment.
    installs: BTreeMap<String, String>,
    /// This guest's own sealed combined-Den config. It is never part of the host's shared-install escrow.
    #[serde(default)]
    den_install: Option<String>,
    created_at: u64,
    code_expires_at: u64,
    access_days: Option<u32>,
    access_until: Option<u64>,
    redeemed_at: Option<u64>,
    revoked_at: Option<u64>,
    /// The end event whose den-remux sessions must be killed, and whether den-remux acknowledged it. Kept in the
    /// grant record so an edge restart cannot forget either a pending kill or a completed one.
    #[serde(default)]
    remux_kill_for: Option<u64>,
    #[serde(default)]
    remux_kill_acked: bool,
    /// The one synced library this grant reserved. Kept through revocation: the library is the guest's.
    #[serde(default)]
    library: Option<ReservedLibrary>,
    /// Plays and seconds watched: never a title, a release or an address — only
    /// counts. Kept with the record, so revoking or letting a grant end leaves them in place; they are gone
    /// only once the sweep reaps the whole record.
    #[serde(default)]
    usage: Usage,
}

fn default_device_limit() -> Option<u32> {
    Some(1)
}

fn devices_full(record: &Record) -> bool {
    record.max_devices.is_some_and(|limit| record.devices.len() >= limit as usize)
}

#[derive(Serialize, Deserialize, Clone)]
struct ReservedLibrary {
    id: String,
    /// Hex SHA-256 of the library's `x-den-library-token`: only the holder of that key may start it.
    token_hash: String,
}

/// How many months of a grant's playback a host can see, this one included: "this month" and eleven before it.
const MAX_MONTHS: usize = 12;

#[derive(Serialize, Deserialize, Clone, Default)]
struct Usage {
    starts: u64,
    seconds: u64,
    /// Newest first, at most `MAX_MONTHS` of them.
    months: Vec<MonthBucket>,
}

#[derive(Serialize, Deserialize, Clone)]
struct MonthBucket {
    /// A UTC month as `year * 12 + (month - 1)`, so the next one is always `month + 1`.
    month: i64,
    starts: u64,
    seconds: u64,
}

/// `now`'s UTC month, as `year * 12 + (month - 1)`: Howard Hinnant's `civil_from_days`, so a bucket rolls at UTC
/// midnight on the first wherever a guest or this box happens to be.
fn month_index(now: u64) -> i64 {
    let days = (now / DAY_MS) as i64;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = era * 400 + yoe + i64::from(month <= 2);
    year * 12 + (month - 1)
}

impl Usage {
    /// This month's bucket, inserting one if `now` started a new month. Months past `MAX_MONTHS` are dropped,
    /// oldest first; `now`'s own month is always kept, since it was just inserted or already the newest.
    fn month_mut(&mut self, now: u64) -> &mut MonthBucket {
        let m = month_index(now);
        if let Some(i) = self.months.iter().position(|b| b.month == m) {
            return &mut self.months[i];
        }
        self.months.push(MonthBucket { month: m, starts: 0, seconds: 0 });
        self.months.sort_by_key(|b| std::cmp::Reverse(b.month));
        self.months.truncate(MAX_MONTHS);
        self.months.iter_mut().find(|b| b.month == m).expect("just inserted, and the newest month")
    }

    fn start(&mut self, now: u64) {
        self.starts += 1;
        self.month_mut(now).starts += 1;
    }

    /// At most a day: one grant's single report cannot be the reason a month's hours run away.
    fn seconds(&mut self, now: u64, secs: u64) {
        let secs = secs.min(DAY_MS / 1000);
        if secs == 0 {
            return;
        }
        self.seconds += secs;
        self.month_mut(now).seconds += secs;
    }

    fn this_month(&self, now: u64) -> (u64, u64) {
        let m = month_index(now);
        self.months.iter().find(|b| b.month == m).map_or((0, 0), |b| (b.starts, b.seconds))
    }
}

#[derive(Serialize, Deserialize, Default)]
struct Index {
    v: u32,
    entries: Vec<IndexEntry>,
}

#[derive(Serialize, Deserialize, Clone)]
struct IndexEntry {
    gid: String,
    host: String,
}

/// When access ends, if it is known: an absolute date, or the trial length counted from the first redeem.
fn end(r: &Record) -> Option<u64> {
    r.access_until.or_else(|| Some(r.redeemed_at? + u64::from(r.access_days?) * DAY_MS))
}

/// The instant the grant stops being usable by expiry (possibly still ahead): an invited grant when its code or
/// its absolute end lapses first, a redeemed one at its end.
fn expires_at(r: &Record) -> Option<u64> {
    match r.redeemed_at {
        Some(_) => end(r),
        None => Some(end(r).map_or(r.code_expires_at, |e| e.min(r.code_expires_at))),
    }
}

fn status(r: &Record, now: u64) -> &'static str {
    if r.revoked_at.is_some() {
        "revoked"
    } else if expires_at(r).is_some_and(|t| now >= t) {
        "expired"
    } else if r.redeemed_at.is_some() {
        "active"
    } else {
        "invited"
    }
}

fn is_live(r: &Record, now: u64) -> bool {
    matches!(status(r, now), "invited" | "active")
}

/// When a grant that is no longer live stopped being so.
fn ended_at(r: &Record, now: u64) -> Option<u64> {
    r.revoked_at.or_else(|| expires_at(r).filter(|t| now >= *t))
}

fn grant_json(state: &AppState, r: &Record, now: u64) -> Value {
    let (plays_this_month, seconds_this_month) = r.usage.this_month(now);
    json!({
        "gid": r.gid,
        "name": r.name,
        "status": status(r, now),
        "addons": r.addons,
        "createdAt": r.created_at,
        "codeExpiresAt": r.code_expires_at,
        "accessDays": r.access_days,
        "accessUntil": r.access_until,
        "redeemedAt": r.redeemed_at,
        "expiresAt": end(r),
        "devices": r.max_devices,
        "deviceCount": r.devices.len(),
        "lastUsedAt": crate::lock(&state.grants.last_used).get(&r.gid).copied(),
        "playsTotal": r.usage.starts,
        "hoursTotal": r.usage.seconds / 3600,
        "playsThisMonth": plays_this_month,
        "hoursThisMonth": seconds_this_month / 3600,
        "escrow": escrow(r),
        // The guest's own Hearth settings (their own debrid account, say): revoking the grant deletes them.
        "ownSettings": r.den_install.is_some(),
    })
}

/// What the host's page hashes for a grant (`hashInstalls`): hex SHA-256 of `[[addon, install], …]`, in `ADDONS`
/// order, for the addons it lends. The host compares it with what it would send and rewrites only a grant whose
/// escrow differs. Only the host lists it, and it already holds every install the hash is made from.
fn escrow(r: &Record) -> String {
    let picked: Vec<[&str; 2]> = ADDONS
        .iter()
        .filter(|addon| r.addons.iter().any(|lent| lent == *addon))
        .map(|addon| [*addon, r.installs.get(*addon).map_or("", String::as_str)])
        .collect();
    sha(serde_json::to_string(&picked).expect("strings always serialise").as_bytes())
}

fn key(gid: &str) -> String {
    format!("g:{gid}")
}

async fn load(state: &AppState, gid: &str) -> io::Result<Option<Record>> {
    let Some(bytes) = state.store.get(NS, &key(gid)).await? else { return Ok(None) };
    let record: Record = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
    if record.v > VERSION {
        return Err(io::Error::other("a grant record from a newer den-edge"));
    }
    Ok(Some(record))
}

async fn save(state: &AppState, r: &Record) -> io::Result<()> {
    state.store.put(NS, &key(&r.gid), &serde_json::to_vec(r).expect("a grant always serialises")).await?;
    // Synced so a revocation cannot come back after a power loss.
    state.store.sync_dir(NS).await
}

async fn load_index(state: &AppState) -> io::Result<Index> {
    match state.store.get(NS, INDEX).await? {
        Some(bytes) => serde_json::from_slice(&bytes).map_err(io::Error::other),
        None => Ok(Index { v: VERSION, entries: Vec::new() }),
    }
}

async fn save_index(state: &AppState, index: &Index) -> io::Result<()> {
    state.store.put(NS, INDEX, &serde_json::to_vec(index).expect("the index always serialises")).await?;
    state.store.sync_dir(NS).await
}

fn valid_gid(s: &str) -> bool {
    s.len() == 8 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// One base64url config segment: the only thing escrow keeps. Nothing that could be a URL, a scheme, a path or a
/// virtual `~` install, so a host cannot point the relay anywhere or make a grant hand out a grant. Unpadded, and
/// long enough that replacing it with `~<gid>` in an answer cannot mangle unrelated text.
fn valid_segment(s: &str) -> bool {
    (SEGMENT_MIN..=SEGMENT_MAX).contains(&s.len())
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn valid_den_segment(s: &str) -> bool {
    (SEGMENT_MIN..=DEN_SEGMENT_MAX).contains(&s.len())
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// A name a host can read back without it being disguised: no control, bidi or zero-width format characters.
fn valid_name(s: &str) -> bool {
    (1..=NAME_MAX).contains(&s.chars().count())
        && !s.chars().any(|c| {
            c.is_control()
                || matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}')
        })
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// Unpadded base64url.
fn b64url(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, b)| n | u32::from(*b) << (16 - 8 * i));
        for i in 0..=chunk.len() {
            out.push(B64[(n >> (18 - 6 * i) & 63) as usize] as char);
        }
    }
    out
}

fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    if s.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0);
    for b in s.bytes() {
        acc = acc << 6 | B64.iter().position(|c| *c == b)? as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    // Leftover bits of a canonical encoding are zero.
    (acc == 0).then_some(out)
}

/// `%XX` decoded, or `None` for a `%` that is not followed by two hex digits.
pub fn percent_decode(s: &str) -> Option<Vec<u8>> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    Some(out)
}

fn sha(bytes: &[u8]) -> String {
    crate::hex(&Sha256::digest(bytes))
}

fn not_found() -> Response {
    json_reply(StatusCode::NOT_FOUND, &error("not_found"))
}

fn bad_request() -> Response {
    json_reply(StatusCode::BAD_REQUEST, &error("bad_request"))
}

/// One answer for every reason a code can fail, so it cannot be used to tell them apart.
fn invalid_code() -> Response {
    json_reply(StatusCode::NOT_FOUND, &error("invalid_code"))
}

fn no_content() -> Response {
    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::NO_CONTENT;
    resp.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn gate(state: &AppState, ip: &str, what: &str, limit: u32) -> Option<Response> {
    crate::link::throttled_at(state, &format!("{what}:{ip}"), limit)
        .map(|wait| retry_after(StatusCode::TOO_MANY_REQUESTS, &error("rate_limited"), wait))
}

/// `/lib/{id}/grants`, `/lib/{id}/grants/{gid}` or `/lib/{id}/grants/{gid}/code`: the id, the gid when there is
/// one, and whether it is the `/code` route.
fn host_route(path: &str) -> Option<(&str, Option<&str>, bool)> {
    let mut parts = path.strip_prefix("/lib/")?.split('/');
    let id = parts.next()?;
    if parts.next()? != "grants" {
        return None;
    }
    let gid = parts.next();
    let code = match parts.next() {
        None => false,
        Some("code") if gid.is_some_and(|g| !g.is_empty()) => true,
        Some(_) => return None,
    };
    if parts.next().is_some() {
        return None;
    }
    match gid {
        Some("") => None,
        gid => Some((id, gid, code)),
    }
}

pub fn is_host_path(path: &str) -> bool {
    host_route(path).is_some()
}

pub async fn handle(state: &AppState, req: Request) -> Response {
    let path = req.uri().path().to_owned();
    if let Some((id, gid, code)) = host_route(&path) {
        return host(state, req, id, gid, code).await;
    }
    match (path.as_str(), req.method().clone()) {
        ("/grant/redeem", Method::POST) => redeem(state, req).await,
        ("/grant/addons", Method::GET | Method::HEAD) => addons(state, req).await,
        ("/grant/den-configure", Method::POST) if state.den_playback_enabled => {
            den_configure(state, req).await
        }
        ("/grant/den-install", Method::PUT | Method::DELETE) if state.den_playback_enabled => {
            let claim = header_of(&req);
            den_install(state, req, claim).await
        }
        ("/grant/usage", Method::POST) => usage_report(state, req).await,
        ("/grant/library", Method::POST) => reserve_library(state, req).await,
        ("/grant/device-ticket", Method::POST) => device_ticket(state, req).await,
        ("/grant/device", Method::POST) => redeem_ticket(state, req).await,
        (p, Method::DELETE) if p.strip_prefix("/grant/").is_some_and(valid_gid) => {
            leave(state, req, &p["/grant/".len()..]).await
        }
        (
            "/grant/redeem"
            | "/grant/addons"
            | "/grant/usage"
            | "/grant/library"
            | "/grant/device-ticket"
            | "/grant/device"
            | "/grant/den-configure"
            | "/grant/den-install",
            _,
        ) => method_not_allowed(),
        _ => not_found(),
    }
}

/// One playback start, counted once per session (never per segment) and against the grant alone — nothing of what
/// played or from where. Silently dropped for a grant this box no longer has: usage is best-effort telemetry, never
/// a reason to fail a stream already under way.
pub async fn record_start(state: &AppState, gid: &str) {
    let now = state.now();
    let _lock = state.grants.lock.lock().await;
    let Ok(Some(mut record)) = load(state, gid).await else { return };
    record.usage.start(now);
    let _ = save(state, &record).await;
}

/// den-remux's report that one of a grant's sessions ended: how long it played, and
/// nothing else — den-remux never learns a title either, so there is nothing more it could send. Gated the same way
/// `kill_remux` is trusted the other way: the one shared secret, presented here as den-remux's own call rather than
/// den-edge's.
async fn usage_report(state: &AppState, req: Request) -> Response {
    let Some(secret) = state.remux_edge_secret.as_deref() else { return not_found() };
    let presented = req.headers().get("x-den-edge-secret").and_then(|v| v.to_str().ok());
    if !presented.is_some_and(|p| constant_time_eq(p.as_bytes(), secret.as_bytes())) {
        return not_found();
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 4096).await else { return bad_request() };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else { return bad_request() };
    let (Some(gid), Some(seconds)) = (
        body.get("gid").and_then(Value::as_str).filter(|g| valid_gid(g)),
        body.get("seconds").and_then(Value::as_u64),
    ) else {
        return bad_request();
    };
    let now = state.now();
    let _lock = state.grants.lock.lock().await;
    let Ok(Some(mut record)) = load(state, gid).await else { return no_content() };
    record.usage.seconds(now, seconds);
    let _ = save(state, &record).await;
    no_content()
}

// ---- the host's side

async fn host(state: &AppState, req: Request, id: &str, gid: Option<&str>, code: bool) -> Response {
    let ip = crate::handler::client_ip(state, &req);
    if let Some(limited) = gate(state, &ip, "grants-host", HOST_PER_WINDOW) {
        return limited;
    }
    let claim =
        req.headers().get(crate::library::MEMBER_HEADER).and_then(|v| v.to_str().ok()).map(str::to_owned);
    // The proof must be for the library in the path: a member of some other library here is not this host.
    let names_it = claim.as_deref().and_then(|c| c.split_once(':')).is_some_and(|(claimed, _)| claimed == id);
    if !names_it || !crate::library::is_household_member(state, claim.as_deref()).await {
        return json_reply(StatusCode::FORBIDDEN, &error("forbidden"));
    }
    #[cfg(test)]
    if req.method() == Method::DELETE {
        let gate = { crate::lock(&state.grant_authority_gate).clone() };
        if let Some(gate) = gate {
            gate.entered.notify_one();
            gate.release.notified().await;
        }
    }
    match (req.method().clone(), gid) {
        (Method::POST, Some(gid)) if code => {
            new_code(state, id, gid, claim.expect("a named host has a claim"), req).await
        }
        _ if code => method_not_allowed(),
        (Method::POST, None) => create(state, id, claim.expect("a named host has a claim"), req).await,
        (Method::GET | Method::HEAD, None) => list(state, id).await,
        (Method::PUT, Some(gid)) => {
            update(state, id, gid, claim.expect("a named host has a claim"), req).await
        }
        (Method::DELETE, Some(gid)) => revoke(state, id, gid, claim.expect("a named host has a claim")).await,
        _ => method_not_allowed(),
    }
}

/// Apply a create or update body to `r`. `None` is any invalid field, or a result that is not a whole grant. An addon
/// of a known kind this deployment doesn't lend (`lendable`) is left out, with its install, rather than refusing the
/// rest: the host's page offers what the routes table names, which may be more than the relay table serves.
fn apply(
    r: &mut Record,
    body: &Map<String, Value>,
    now: u64,
    creating: bool,
    lendable: &[&str],
) -> Option<()> {
    if let Some(v) = body.get("name") {
        let name = v.as_str()?.trim();
        if !valid_name(name) {
            return None;
        }
        r.name = name.to_owned();
    }
    if let Some(v) = body.get("addons") {
        let mut list: Vec<String> = Vec::new();
        for addon in v.as_array()? {
            let addon = addon.as_str().filter(|a| ADDONS.contains(a))?;
            if lendable.contains(&addon) && !list.iter().any(|a| a == addon) {
                list.push(addon.to_owned());
            }
        }
        r.addons = list;
    }
    if let Some(v) = body.get("installs") {
        for (addon, segment) in v.as_object()? {
            if !ADDONS.contains(&addon.as_str()) {
                return None;
            }
            let segment = segment.as_str()?;
            if !(if addon == "den" { valid_den_segment(segment) } else { valid_segment(segment) }) {
                return None;
            }
            if lendable.contains(&addon.as_str()) {
                r.installs.insert(addon.clone(), segment.to_owned());
            }
        }
    }
    if let Some(v) = body.get("codeExpiresAt") {
        let at = v.as_u64()?;
        if at <= now || at > now + CODE_MAX_MS {
            return None;
        }
        r.code_expires_at = at;
    }
    let (days, until) = (body.get("accessDays"), body.get("accessUntil"));
    let set = |v: Option<&Value>| v.is_some_and(|v| !v.is_null());
    if set(days) && set(until) {
        return None;
    }
    if let Some(v) = days {
        r.access_days = if v.is_null() {
            None
        } else {
            let n = v.as_u64().filter(|n| (1..=365).contains(n))?;
            r.access_until = None;
            Some(n as u32)
        };
    }
    if let Some(v) = until {
        r.access_until = if v.is_null() {
            None
        } else {
            let at = v.as_u64().filter(|at| !creating || *at > now)?;
            r.access_days = None;
            Some(at)
        };
    }
    if let Some(v) = body.get("devices") {
        r.max_devices =
            if v.is_null() { None } else { Some(v.as_u64().filter(|n| (1..=5).contains(n))? as u32) };
    }
    r.installs.retain(|addon, _| r.addons.contains(addon));
    let whole = !r.name.is_empty()
        && !r.addons.is_empty()
        && r.addons.iter().all(|addon| r.installs.contains_key(addon));
    whole.then_some(())
}

/// Grants are only meaningful when a stranger's library is not a household's: under `NEW_LIBRARIES=open`
/// anyone could create one and mint a guest that reaches the household's remux. Under `visitors` a stranger's library
/// is a visitor's, which `host` refuses (`is_household_member`).
pub fn libraries_are_members_only(state: &AppState) -> bool {
    state.new_libraries.gates_households()
}

async fn create(state: &AppState, host: &str, claim: String, req: Request) -> Response {
    if !libraries_are_members_only(state) {
        return json_reply(StatusCode::FORBIDDEN, &error("new_libraries_closed"));
    }
    let body = match read_json(req, MAX_BODY_BYTES).await {
        Ok(body) => body,
        Err(resp) => return *resp,
    };
    let now = state.now();
    let mut record = Record {
        v: VERSION,
        gid: String::new(),
        name: String::new(),
        host: host.to_owned(),
        code_hash: String::new(),
        devices: Vec::new(),
        max_devices: default_device_limit(),
        addons: Vec::new(),
        installs: BTreeMap::new(),
        den_install: None,
        created_at: now,
        code_expires_at: now + CODE_DEFAULT_MS,
        access_days: None,
        access_until: None,
        redeemed_at: None,
        revoked_at: None,
        remux_kill_for: None,
        remux_kill_acked: false,
        library: None,
        usage: Usage::default(),
    };
    let lend = lendable(&state.relays);
    if body.as_object().and_then(|map| apply(&mut record, map, now, true, &lend)).is_none() {
        return bad_request();
    }
    crate::library::with_current_household_member(state, host, &claim, || async move {
        let _lock = state.grants.lock.lock().await;
        let mut index = match load_index(state).await {
            Ok(index) => index,
            Err(e) => return internal("grants index", e),
        };
        let mine: Vec<&IndexEntry> = index.entries.iter().filter(|e| e.host == host).collect();
        let mut live = 0;
        for entry in &mine {
            match load(state, &entry.gid).await {
                Ok(Some(r)) if is_live(&r, now) => live += 1,
                Ok(_) => {}
                Err(e) => return internal("grant read", e),
            }
        }
        if live >= MAX_LIVE || mine.len() >= MAX_RECORDS || index.entries.len() >= MAX_TOTAL {
            return json_reply(StatusCode::CONFLICT, &error("too_many_grants"));
        }
        record.gid = loop {
            let gid = crate::hex(&crate::random_bytes::<4>());
            if !index.entries.iter().any(|e| e.gid == gid) {
                break gid;
            }
        };
        let code = mint_code(&record.gid);
        record.code_hash = sha(code.as_bytes());
        // The record first: a crash between the two leaves a file nothing lists, never a listed grant with no file.
        if let Err(e) = save(state, &record).await {
            return internal("grant write", e);
        }
        index.v = VERSION;
        index.entries.push(IndexEntry { gid: record.gid.clone(), host: host.to_owned() });
        if let Err(e) = save_index(state, &index).await {
            return internal("grants index write", e);
        }
        json_reply(
            StatusCode::CREATED,
            &json!({ "gid": record.gid, "code": code, "grant": grant_json(state, &record, now) }),
        )
    })
    .await
}

async fn list(state: &AppState, host: &str) -> Response {
    let now = state.now();
    let index = match load_index(state).await {
        Ok(index) => index,
        Err(e) => return internal("grants index", e),
    };
    let mut records = Vec::new();
    for entry in index.entries.iter().filter(|e| e.host == host) {
        match load(state, &entry.gid).await {
            Ok(Some(r)) if r.host == host => records.push(r),
            Ok(_) => {}
            Err(e) => return internal("grant read", e),
        }
    }
    records.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| a.gid.cmp(&b.gid)));
    let grants: Vec<Value> = records.iter().map(|r| grant_json(state, r, now)).collect();
    json_reply(StatusCode::OK, &json!({ "grants": grants }))
}

/// A grant that is this host's and has not been revoked. A revoked one is gone for the host's purposes too.
async fn owned(state: &AppState, host: &str, gid: &str) -> Result<Record, Box<Response>> {
    match load(state, gid).await {
        Ok(Some(r)) if r.host == host && r.revoked_at.is_none() => Ok(r),
        Ok(_) => Err(Box::new(not_found())),
        Err(e) => Err(Box::new(internal("grant read", e))),
    }
}

async fn update(state: &AppState, host: &str, gid: &str, claim: String, req: Request) -> Response {
    let body = match read_json(req, MAX_BODY_BYTES).await {
        Ok(body) => body,
        Err(resp) => return *resp,
    };
    let now = state.now();
    crate::library::with_current_household_member(state, host, &claim, || async move {
        let _lock = state.grants.lock.lock().await;
        let mut record = match owned(state, host, gid).await {
            Ok(r) => r,
            Err(resp) => return *resp,
        };
        let lend = lendable(&state.relays);
        if body.as_object().and_then(|map| apply(&mut record, map, now, false, &lend)).is_none() {
            return bad_request();
        }
        // An extension can bring an expired grant back to life. Its next expiry is a different kill obligation.
        if is_live(&record, now) {
            record.remux_kill_for = None;
            record.remux_kill_acked = false;
        }
        if let Err(e) = save(state, &record).await {
            return internal("grant write", e);
        }
        json_reply(StatusCode::OK, &json!({ "grant": grant_json(state, &record, now) }))
    })
    .await
}

fn mint_code(gid: &str) -> String {
    format!("{gid}.{}", b64url(&crate::random_bytes::<16>()))
}

/// A fresh invite code for an existing grant, e.g. for the guest's phone. The old code stops working; everything
/// else stays: name, addons, escrow, access end, usage, and the devices already redeemed (their secrets are not
/// the code). When every device slot is taken the limit goes up by one so the new link can be used, up to the
/// same five `apply` allows; at five full slots there is nothing to give the link to, so it is `409 devices_full`.
/// A grant whose access has ended is `409 access_ended`: no code revives it, and extending it is the host's PUT.
/// A code that merely lapsed is exactly what this is for, so it is renewed.
async fn new_code(state: &AppState, host: &str, gid: &str, claim: String, req: Request) -> Response {
    let bytes = match axum::body::to_bytes(req.into_body(), MAX_BODY_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => return json_reply(StatusCode::PAYLOAD_TOO_LARGE, &error("payload_too_large")),
    };
    let body: Value = if bytes.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice(&bytes) {
            Ok(body) => body,
            Err(_) => return bad_request(),
        }
    };
    let now = state.now();
    let code_expires_at = match body.as_object().map(|m| m.get("codeExpiresAt")) {
        None => return bad_request(),
        Some(None) => now + CODE_DEFAULT_MS,
        Some(Some(v)) => match v.as_u64().filter(|at| *at > now && *at <= now + CODE_MAX_MS) {
            Some(at) => at,
            None => return bad_request(),
        },
    };
    crate::library::with_current_household_member(state, host, &claim, || async move {
        let _lock = state.grants.lock.lock().await;
        let mut record = match owned(state, host, gid).await {
            Ok(r) => r,
            Err(resp) => return *resp,
        };
        if end(&record).is_some_and(|at| now >= at) {
            return json_reply(StatusCode::CONFLICT, &error("access_ended"));
        }
        let raised = devices_full(&record);
        if raised {
            let Some(limit) = record.max_devices else { unreachable!("an unlimited grant is never full") };
            if limit >= 5 {
                return json_reply(StatusCode::CONFLICT, &error("devices_full"));
            }
            record.max_devices = Some(limit + 1);
        }
        let code = mint_code(&record.gid);
        record.code_hash = sha(code.as_bytes());
        record.code_expires_at = code_expires_at;
        if let Err(e) = save(state, &record).await {
            return internal("grant write", e);
        }
        json_reply(
            StatusCode::OK,
            &json!({ "code": code, "devicesRaised": raised, "grant": grant_json(state, &record, now) }),
        )
    })
    .await
}

/// End a grant: it stops answering, its escrow and device secrets are dropped, and its remux sessions are killed.
/// `reason` is what the log line says ended it. The guest's own install goes with it, so the line says whether
/// there was one: a guest who later finds their own settings gone can be traced to this.
async fn end_grant(state: &AppState, record: &mut Record, now: u64, reason: &str) -> io::Result<()> {
    eprintln!(
        "grants: ended {} ({reason}); own install: {}; devices: {}",
        record.gid,
        if record.den_install.is_some() { "yes" } else { "no" },
        record.devices.len()
    );
    let ended = *record.revoked_at.get_or_insert(now);
    if record.remux_kill_for != Some(ended) {
        record.remux_kill_for = Some(ended);
        record.remux_kill_acked = false;
    }
    record.devices.clear();
    record.installs.clear();
    record.den_install = None;
    save(state, record).await
}

async fn revoke(state: &AppState, host: &str, gid: &str, claim: String) -> Response {
    let now = state.now();
    let response = crate::library::with_current_household_member(state, host, &claim, || async move {
        let _lock = state.grants.lock.lock().await;
        let mut record = match load(state, gid).await {
            Ok(Some(r)) if r.host == host => r,
            Ok(_) => return not_found(),
            Err(e) => return internal("grant read", e),
        };
        if let Err(e) = end_grant(state, &mut record, now, "revoked by host").await {
            return internal("grant write", e);
        }
        no_content()
    })
    .await;
    if response.status() != StatusCode::NO_CONTENT {
        return response;
    }
    end_sessions(state, gid).await;
    response
}

// ---- the guest's side

/// Why a guest's credential was refused.
pub enum Denied {
    /// Unknown, revoked, or a secret that does not match: all one answer.
    NotFound,
    /// The secret matched, but access ended at this time.
    Expired(u64),
}

/// A live, authenticated grant, as the relay needs it.
pub struct Live {
    pub gid: String,
    pub name: String,
    /// The library that shares it.
    pub host: String,
    pub addons: Vec<String>,
    pub installs: BTreeMap<String, String>,
    pub den_install: Option<String>,
    pub expires_at: Option<u64>,
}

/// Whether the grant both names and escrows an addon. Keep both halves of that invariant at every capability
/// boundary: a stale or malformed record must not advertise a facade the relay will refuse.
pub(crate) fn shares_install(addons: &[String], installs: &BTreeMap<String, String>, addon: &str) -> bool {
    addons.iter().any(|shared| shared == addon) && installs.contains_key(addon)
}

/// Whether a grant is live now, without its secret: for what a grant's holder was given in its name (an assistant's
/// connection, `oauth.rs`), which must stop the moment the grant is revoked, expires or is shortened. The end of
/// access, if it has one, when it is. A record that cannot be read is an error, not a revocation.
pub async fn standing(state: &AppState, gid: &str) -> io::Result<Option<Option<u64>>> {
    if !valid_gid(gid) {
        return Ok(None);
    }
    let Some(record) = load(state, gid).await? else { return Ok(None) };
    Ok((record.redeemed_at.is_some() && is_live(&record, state.now())).then(|| end(&record)))
}

/// `<gid>:<secret>`.
fn parse_header(value: &str) -> Option<(&str, &str)> {
    let (gid, secret) = value.split_once(':')?;
    let ok = valid_gid(gid)
        && !secret.is_empty()
        && secret.len() <= 128
        && secret.bytes().all(|b| b.is_ascii_graphic());
    ok.then_some((gid, secret))
}

/// The grant a request's `x-den-grant` value names, when its secret is one of its devices' and it is live.
/// `path_gid` is the gid the URL names, which must be the header's own. Expiry is only revealed to a caller that
/// proved the secret: to anyone else an expired grant is as unknown as a wrong one.
pub async fn authenticate(
    state: &AppState,
    header: Option<&str>,
    path_gid: Option<&str>,
) -> Result<Live, Denied> {
    let (gid, secret) = header.and_then(parse_header).ok_or(Denied::NotFound)?;
    if path_gid.is_some_and(|p| p != gid) {
        return Err(Denied::NotFound);
    }
    let record = match load(state, gid).await {
        Ok(Some(r)) => r,
        Ok(None) => return Err(Denied::NotFound),
        Err(e) => {
            eprintln!("grant read: {e}");
            return Err(Denied::NotFound);
        }
    };
    let want = sha(secret.as_bytes());
    // Every device is compared, whichever matches, so the answer takes the same time.
    let matched =
        record.devices.iter().fold(false, |found, d| constant_time_eq(d.as_bytes(), want.as_bytes()) | found);
    if !matched || record.revoked_at.is_some() {
        return Err(Denied::NotFound);
    }
    let now = state.now();
    if let Some(at) = expires_at(&record).filter(|at| now >= *at) {
        return Err(Denied::Expired(at));
    }
    crate::lock(&state.grants.last_used).insert(record.gid.clone(), now);
    Ok(Live {
        expires_at: end(&record),
        gid: record.gid,
        name: record.name,
        host: record.host,
        addons: record.addons,
        installs: record.installs,
        den_install: record.den_install,
    })
}

fn expired_reply(at: u64) -> Response {
    json_reply(StatusCode::GONE, &json!({ "error": "grant_expired", "expiredAt": at }))
}

fn header_of(req: &Request) -> Option<String> {
    req.headers().get(HEADER).and_then(|v| v.to_str().ok()).map(str::to_owned)
}

/// The setup cookie carries the same per-device claim the browser already owns, but keeps it HttpOnly and
/// short-lived while Hearth's real configure document runs. Its path is one stable guest Hearth URL, and it is
/// deliberately honoured only by that URL's setup routes; it never turns ambient cookies into general guest auth.
pub(crate) fn configure_claim(req: &Request) -> Option<String> {
    if let Some(claim) = header_of(req) {
        return Some(claim);
    }
    let cookies = req.headers().get(header::COOKIE)?.to_str().ok()?;
    cookies.split(';').find_map(|cookie| {
        let (name, value) = cookie.trim().split_once('=')?;
        if name != CONFIGURE_COOKIE {
            return None;
        }
        let (gid, secret) = value.split_once('.')?;
        Some(format!("{gid}:{secret}"))
    })
}

/// The member proof established specifically for Hearth's owner setup routes. It is never ambient membership for
/// another addon or for an installed Hearth URL.
pub(crate) fn member_configure_claim(req: &Request) -> Option<String> {
    let cookies = req.headers().get(header::COOKIE)?.to_str().ok()?;
    cookies.split(';').find_map(|cookie| {
        let (name, value) = cookie.trim().split_once('=')?;
        (name == MEMBER_CONFIGURE_COOKIE && !value.is_empty()).then(|| value.to_owned())
    })
}

enum ConfigureProof {
    Guest(String),
    Member(String),
}

async fn configure_form(req: Request) -> Option<ConfigureProof> {
    let content_type = req.headers().get(header::CONTENT_TYPE)?.to_str().ok()?;
    if !content_type.split(';').next()?.trim().eq_ignore_ascii_case("application/x-www-form-urlencoded") {
        return None;
    }
    let bytes = axum::body::to_bytes(req.into_body(), 4096).await.ok()?;
    let fields: Vec<_> = url::form_urlencoded::parse(&bytes).into_owned().collect();
    match fields.as_slice() {
        [(name, claim)] if name == "grant" && !claim.is_empty() => Some(ConfigureProof::Guest(claim.clone())),
        [(name, claim)] if name == "member" && !claim.is_empty() => {
            Some(ConfigureProof::Member(claim.clone()))
        }
        _ => None,
    }
}

/// Establish a narrowly used browser setup session. Header-authenticated fetch remains available to clients that
/// need it. The Web UI uses a native form POST instead: mobile browsers treat it as the user's new-tab navigation,
/// while the credential remains in the HTTPS body and the redirect URL contains no secret.
async fn den_configure(state: &AppState, req: Request) -> Response {
    let ip = crate::handler::client_ip(state, &req);
    if let Some(limited) = gate(state, &ip, "grant-den-configure", ADDONS_PER_WINDOW) {
        return limited;
    }
    let guest_header = header_of(&req);
    let member_header = req
        .headers()
        .get(crate::library::MEMBER_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let form =
        if guest_header.is_none() && member_header.is_none() { configure_form(req).await } else { None };
    let navigation = form.is_some();
    let proof = guest_header
        .map(ConfigureProof::Guest)
        .or_else(|| member_header.map(ConfigureProof::Member))
        .or(form);
    let (cookie, destination) = match proof {
        Some(ConfigureProof::Guest(claim)) => {
            let live = match authenticate(state, Some(&claim), None).await {
                Ok(live) => live,
                Err(Denied::Expired(at)) => return expired_reply(at),
                Err(Denied::NotFound) => return not_found(),
            };
            let Some((_, secret)) = parse_header(&claim) else { return not_found() };
            (
                format!(
                    "{CONFIGURE_COOKIE}={}.{}; Path=/den/~{}; Max-Age={CONFIGURE_COOKIE_MAX_AGE}; HttpOnly; Secure; SameSite=Strict",
                    live.gid, secret, live.gid
                ),
                format!("/den/~{}/configure", live.gid),
            )
        }
        Some(ConfigureProof::Member(claim)) => {
            if !state.new_libraries.gates_households()
                || !crate::library::is_household_member(state, Some(&claim)).await
            {
                return not_found();
            }
            (
                format!(
                    "{MEMBER_CONFIGURE_COOKIE}={claim}; Path=/den; Max-Age={CONFIGURE_COOKIE_MAX_AGE}; HttpOnly; Secure; SameSite=Strict"
                ),
                "/den/configure".to_owned(),
            )
        }
        None => return not_found(),
    };
    let Ok(cookie) = HeaderValue::from_str(&cookie) else { return not_found() };
    let mut response = if navigation {
        Response::builder().status(StatusCode::SEE_OTHER).body(Body::empty()).unwrap()
    } else {
        no_content()
    };
    response.headers_mut().insert(header::SET_COOKIE, cookie);
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if navigation {
        response.headers_mut().insert(header::LOCATION, HeaderValue::from_str(&destination).unwrap());
    }
    response
}

async fn redeem(state: &AppState, req: Request) -> Response {
    // Counted before anything is read: the point is to not do work for a flood, and every attempt counts.
    let ip = crate::handler::client_ip(state, &req);
    if let Some(limited) = gate(state, &ip, "grant-redeem", REDEEM_PER_WINDOW) {
        return limited;
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 4096).await else { return invalid_code() };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else { return invalid_code() };
    let (Some(code), Some(secret_hash)) =
        (body.get("code").and_then(Value::as_str), body.get("secretHash").and_then(Value::as_str))
    else {
        return invalid_code();
    };
    let Some(device) = b64url_decode(secret_hash).filter(|h| h.len() == 32).map(|h| crate::hex(&h)) else {
        return invalid_code();
    };
    let Some(gid) = code.split_once('.').map(|(gid, _)| gid).filter(|gid| valid_gid(gid)) else {
        return invalid_code();
    };
    if code.len() > 64 {
        return invalid_code();
    }
    // The `x-den-grant` credentials of the grants this browser already holds: what proves the new grant goes to the
    // same guest as an older one of the same host.
    let presented: Vec<&str> = body
        .get("held")
        .and_then(Value::as_array)
        .map(|held| held.iter().filter_map(Value::as_str).take(MAX_HELD).collect())
        .unwrap_or_default();
    let now = state.now();
    let _lock = state.grants.lock.lock().await;
    // A store that fails is answered as one, like every other write: a guest told a good code is wrong gives up on
    // it. It says nothing of the code — a read fails before the code is compared, a write only for a good one.
    let mut record = match load(state, gid).await {
        Ok(Some(r)) => r,
        Ok(None) => return invalid_code(),
        Err(e) => return internal("grant read", e),
    };
    if !constant_time_eq(record.code_hash.as_bytes(), sha(code.as_bytes()).as_bytes())
        || !is_live(&record, now)
    {
        return invalid_code();
    }
    // A device that already redeemed is let back in whatever else has changed since, so a lost answer can be retried.
    let known = record
        .devices
        .iter()
        .fold(false, |found, d| constant_time_eq(d.as_bytes(), device.as_bytes()) | found);
    if !known {
        // The redeem-by date binds every new device, not only the first: it is what the host was told the code lasts.
        if now >= record.code_expires_at || devices_full(&record) {
            return invalid_code();
        }
        record.devices.push(device);
        // The access clock starts with the first redeem and never again.
        record.redeemed_at.get_or_insert(now);
        // Marked before it is answered: a guest told "yes" holds a slot that is on disk.
        if let Err(e) = save(state, &record).await {
            return internal("grant write", e);
        }
    }
    let held = match held_from_host(state, &presented, &record, now).await {
        Ok(held) => held,
        Err(e) => return internal("grant read", e),
    };
    // A re-invited guest keeps the settings they made on the grant this one replaces: the browser leaves the old
    // grant next, and ending it drops its install.
    if record.den_install.is_none() {
        if let Some(from) = held.iter().find(|r| r.den_install.is_some()) {
            record.den_install = from.den_install.clone();
            if let Err(e) = save(state, &record).await {
                return internal("grant write", e);
            }
            eprintln!("grants: {} own install carried over from {}", record.gid, from.gid);
        }
    }
    let mut addons = record.addons.clone();
    let inherited_hearth = shares_install(&record.addons, &record.installs, "den")
        || shares_install(&record.addons, &record.installs, "scout");
    if state.den_playback_enabled
        && (inherited_hearth || record.den_install.is_some())
        && !addons.iter().any(|addon| addon == "den")
    {
        addons.push("den".into());
    }
    json_reply(
        StatusCode::OK,
        &json!({
            "gid": record.gid,
            "name": record.name,
            "addons": addons,
            "expiresAt": end(&record),
            "overrides": if record.den_install.is_some() { vec!["den"] } else { vec![] },
            // The held grants this one replaces, for the browser to leave.
            "supersedes": held.iter().map(|r| r.gid.as_str()).collect::<Vec<_>>(),
        }),
    )
}

/// How many held grants a redeem looks at: a browser holds one per host it was invited by.
const MAX_HELD: usize = 16;

/// The live, redeemed grants of `record`'s host, other than `record`, whose `<gid>:<secret>` the redeeming browser
/// presented. A credential that does not prove a device of a live grant counts for nothing, the same as a missing
/// one. Read directly, not through `authenticate`, so the old grant is not marked as just used.
async fn held_from_host(
    state: &AppState,
    presented: &[&str],
    record: &Record,
    now: u64,
) -> io::Result<Vec<Record>> {
    let mut held: Vec<Record> = Vec::new();
    for (gid, secret) in presented.iter().filter_map(|c| parse_header(c)) {
        if gid == record.gid || held.iter().any(|r| r.gid == gid) {
            continue;
        }
        let Some(old) = load(state, gid).await? else { continue };
        let want = sha(secret.as_bytes());
        let matched = old
            .devices
            .iter()
            .fold(false, |found, d| constant_time_eq(d.as_bytes(), want.as_bytes()) | found);
        if matched && old.host == record.host && old.redeemed_at.is_some() && is_live(&old, now) {
            held.push(old);
        }
    }
    Ok(held)
}

async fn addons(state: &AppState, req: Request) -> Response {
    let ip = crate::handler::client_ip(state, &req);
    if let Some(limited) = gate(state, &ip, "grant-addons", ADDONS_PER_WINDOW) {
        return limited;
    }
    match authenticate(state, header_of(&req).as_deref(), None).await {
        Ok(live) => {
            let mut addons: Map<String, Value> =
                live.addons.iter().map(|a| (a.clone(), json!(format!("/{a}/~{}", live.gid)))).collect();
            // A guest's stable Hearth URL is an overlay, not merely the guest's optional personal config. An
            // Existing grants that escrow a host's legacy Scout or combined Hearth install can therefore use Hearth
            // immediately: host playback stays behind Remux, while a personal config may later add direct playback
            // or override subtitles without changing this URL or redeeming another invite.
            let hearth = shares_install(&live.addons, &live.installs, "den")
                || shares_install(&live.addons, &live.installs, "scout");
            if state.den_playback_enabled && (hearth || live.den_install.is_some()) {
                addons.insert("den".into(), json!(format!("/den/~{}", live.gid)));
            }
            json_reply(
                StatusCode::OK,
                &json!({
                    "gid": live.gid,
                    "name": live.name,
                    "expiresAt": live.expires_at,
                    "addons": addons,
                    "overrides": if live.den_install.is_some() { vec!["den"] } else { vec![] },
                }),
            )
        }
        Err(Denied::Expired(at)) => expired_reply(at),
        Err(Denied::NotFound) => not_found(),
    }
}

/// Replace or remove the live guest's own opaque combined-Den config. Edge can validate that it is one safe path
/// segment, but never opens it: Hearth alone holds the sealing key and sees the plaintext credentials.
pub(crate) async fn den_install(state: &AppState, req: Request, claim: Option<String>) -> Response {
    let ip = crate::handler::client_ip(state, &req);
    if let Some(limited) = gate(state, &ip, "grant-den-install", ADDONS_PER_WINDOW) {
        return limited;
    }
    let gid = match authenticate(state, claim.as_deref(), None).await {
        Ok(live) => live.gid,
        Err(Denied::Expired(at)) => return expired_reply(at),
        Err(Denied::NotFound) => return not_found(),
    };
    let replacement = if req.method() == Method::PUT {
        let json = req.headers().get(header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).is_some_and(
            |value| value.split(';').next().is_some_and(|kind| kind.trim() == "application/json"),
        );
        if !json {
            return json_reply(StatusCode::UNSUPPORTED_MEDIA_TYPE, &error("unsupported_media_type"));
        }
        let Ok(bytes) = axum::body::to_bytes(req.into_body(), DEN_SEGMENT_MAX + 1024).await else {
            return json_reply(StatusCode::PAYLOAD_TOO_LARGE, &error("payload_too_large"));
        };
        let Ok(body) = serde_json::from_slice::<Value>(&bytes) else { return bad_request() };
        let Some(map) = body.as_object().filter(|map| map.len() == 1) else { return bad_request() };
        let Some(segment) = map.get("install").and_then(Value::as_str).filter(|s| valid_den_segment(s))
        else {
            return bad_request();
        };
        Some(segment.to_owned())
    } else {
        None
    };
    let now = state.now();
    let _lock = state.grants.lock.lock().await;
    let mut record = match load(state, &gid).await {
        Ok(Some(r)) if r.redeemed_at.is_some() && is_live(&r, now) => r,
        Ok(_) => return not_found(),
        Err(e) => return internal("grant read", e),
    };
    // The segment itself is the guest's sealed credentials and never logged: only what happened to it.
    let had = record.den_install.is_some();
    let action = match (&replacement, had) {
        (Some(_), false) => "set",
        (Some(_), true) => "replaced",
        (None, _) => "cleared",
    };
    eprintln!("grants: {} own install {action}; had one: {}", record.gid, if had { "yes" } else { "no" });
    if record.den_install != replacement {
        record.den_install = replacement;
        if let Err(e) = save(state, &record).await {
            return internal("grant write", e);
        }
    }
    no_content()
}

fn library_key(id: &str) -> String {
    format!("lib:{id}")
}

fn started_library_key(id: &str) -> String {
    format!("started-lib:{id}")
}

/// The grant whose record claims library `id`: the pointer is only a way to find it, the record decides.
async fn claimant(state: &AppState, id: &str) -> io::Result<Option<Record>> {
    let Some(bytes) = state.store.get(NS, &library_key(id)).await? else { return Ok(None) };
    let Ok(gid) = std::str::from_utf8(&bytes) else { return Ok(None) };
    if !valid_gid(gid) {
        return Ok(None);
    }
    Ok(load(state, gid).await?.filter(|r| r.library.as_ref().is_some_and(|l| l.id == id)))
}

/// Whether `id` is a household a guest grant created. The durable marker is written after its authenticated store is
/// created but before its first commit; the still-present reservation recognizes libraries created before it existed.
#[cfg(test)]
pub async fn is_guest_library(state: &AppState, id: &str) -> io::Result<bool> {
    if !crate::library::valid_hex_id(id) {
        return Ok(false);
    }
    if state.store.get(NS, &started_library_key(id)).await?.is_some() {
        return Ok(true);
    }
    Ok(claimant(state, id).await?.is_some())
}

/// Remember guest provenance independently of the expiring invite record. Called only after the authenticated store
/// exists, so an abandoned reservation never turns an unrelated future library with the same id into one.
pub async fn remember_started_library(state: &AppState, id: &str) -> io::Result<()> {
    if claimant(state, id).await?.is_none() {
        return Ok(());
    }
    state.store.put(NS, &started_library_key(id), b"1").await?;
    state.store.sync_dir(NS).await
}

/// May the first write of library `id`, written with a token hashing to `token_hash`, start it? Only when a grant
/// reserved exactly that pair. Asked only while the library does not exist, and without the grants lock: the
/// library's own lock is held by the caller. Whether the grant is still live is not asked — it was when it reserved,
/// and a library, once the guest's, is not the host's to take back.
pub async fn reserved_for(state: &AppState, id: &str, token_hash: &[u8; 32]) -> io::Result<bool> {
    if !crate::library::valid_hex_id(id) {
        return Ok(false);
    }
    let want = crate::hex(token_hash);
    Ok(claimant(state, id)
        .await?
        .and_then(|r| r.library)
        .is_some_and(|l| l.id == id && constant_time_eq(l.token_hash.as_bytes(), want.as_bytes())))
}

/// A live grant reserves the one library it may start. The same pair again is answered the same way, so a lost answer
/// can be retried; any other library is refused as a library closed to strangers is: the grant has had its one.
async fn reserve_library(state: &AppState, req: Request) -> Response {
    let ip = crate::handler::client_ip(state, &req);
    if let Some(limited) = gate(state, &ip, "grant-library", LIBRARY_PER_WINDOW) {
        return limited;
    }
    let gid = match authenticate(state, header_of(&req).as_deref(), None).await {
        Ok(live) => live.gid,
        Err(Denied::Expired(at)) => return expired_reply(at),
        Err(Denied::NotFound) => return not_found(),
    };
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 4096).await else { return bad_request() };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else { return bad_request() };
    let id = body.get("id").and_then(Value::as_str).filter(|id| crate::library::valid_hex_id(id));
    let token_hash = body
        .get("tokenHash")
        .and_then(Value::as_str)
        .and_then(b64url_decode)
        .filter(|h| h.len() == 32)
        .map(|h| crate::hex(&h));
    let (Some(id), Some(token_hash)) = (id, token_hash) else { return bad_request() };
    let now = state.now();
    let _lock = state.grants.lock.lock().await;
    let mut record = match load(state, &gid).await {
        Ok(Some(r)) if is_live(&r, now) && r.redeemed_at.is_some() => r,
        Ok(_) => return not_found(),
        Err(e) => return internal("grant read", e),
    };
    let closed = || json_reply(StatusCode::FORBIDDEN, &error("new_libraries_closed"));
    match &record.library {
        Some(l) if l.id == id && constant_time_eq(l.token_hash.as_bytes(), token_hash.as_bytes()) => {}
        Some(_) => return closed(),
        None => {
            match claimant(state, id).await {
                Ok(Some(other)) if other.gid != gid => return closed(),
                Ok(_) => {}
                Err(e) => return internal("grant library read", e),
            }
            record.library = Some(ReservedLibrary { id: id.to_owned(), token_hash });
            // Synced: a reservation answered "yes" must survive a power loss, as a redeemed slot does.
            if let Err(e) = save(state, &record).await {
                return internal("grant write", e);
            }
        }
    }
    // The pointer after the record, and again on a retry: a crash between the two leaves a claim nothing finds.
    if let Err(e) = state.store.put(NS, &library_key(id), gid.as_bytes()).await {
        return internal("grant library write", e);
    }
    if let Err(e) = state.store.sync_dir(NS).await {
        return internal("grant library write", e);
    }
    no_content()
}

/// The device a ticket spends is a new one: this answer carries no secret, only what a redeem would say.
fn redeemed_reply(record: &Record, den_playback_enabled: bool) -> Response {
    let mut addons = record.addons.clone();
    let inherited_hearth = shares_install(&record.addons, &record.installs, "den")
        || shares_install(&record.addons, &record.installs, "scout");
    if den_playback_enabled
        && (inherited_hearth || record.den_install.is_some())
        && !addons.iter().any(|addon| addon == "den")
    {
        addons.push("den".into());
    }
    json_reply(
        StatusCode::OK,
        &json!({
            "gid": record.gid,
            "name": record.name,
            "addons": addons,
            "expiresAt": end(record),
            "overrides": if record.den_install.is_some() { vec!["den"] } else { vec![] },
        }),
    )
}

/// A device holding a live grant asks to admit one more. It takes no slot yet: that is the new device's, when it
/// presents the ticket with a secret of its own.
async fn device_ticket(state: &AppState, req: Request) -> Response {
    let ip = crate::handler::client_ip(state, &req);
    if let Some(limited) = gate(state, &ip, "grant-library", LIBRARY_PER_WINDOW) {
        return limited;
    }
    match authenticate(state, header_of(&req).as_deref(), None).await {
        Ok(live) => {
            let (ticket, expires_at) = state.grants.mint_ticket(&live.gid, state.now());
            json_reply(StatusCode::OK, &json!({ "ticket": ticket, "expiresAt": expires_at }))
        }
        Err(Denied::Expired(at)) => expired_reply(at),
        Err(Denied::NotFound) => not_found(),
    }
}

/// One answer for every reason a ticket fails, so it cannot be used to tell them apart.
fn invalid_ticket() -> Response {
    json_reply(StatusCode::NOT_FOUND, &error("invalid_ticket"))
}

/// A new device presents a ticket and the hash of a secret it made itself. The ticket is spent only once the device
/// is on disk; when no slot is free it is answered `devices_full` and kept, so the guest can try again after the host
/// raises the limit, within its few minutes.
async fn redeem_ticket(state: &AppState, req: Request) -> Response {
    let ip = crate::handler::client_ip(state, &req);
    if let Some(limited) = gate(state, &ip, "grant-device", REDEEM_PER_WINDOW) {
        return limited;
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 4096).await else { return invalid_ticket() };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else { return invalid_ticket() };
    let (Some(ticket), Some(secret_hash)) =
        (body.get("ticket").and_then(Value::as_str), body.get("secretHash").and_then(Value::as_str))
    else {
        return invalid_ticket();
    };
    let Some(device) = b64url_decode(secret_hash).filter(|h| h.len() == 32).map(|h| crate::hex(&h)) else {
        return invalid_ticket();
    };
    if ticket.len() > 64 {
        return invalid_ticket();
    }
    let key = sha(ticket.as_bytes());
    let now = state.now();
    // Held from the lookup to the spend, so two devices cannot both spend one ticket.
    let _lock = state.grants.lock.lock().await;
    let gid = match crate::lock(&state.grants.tickets).get(&key) {
        Some(t) if t.expires_at > now => t.gid.clone(),
        _ => return invalid_ticket(),
    };
    let mut record = match load(state, &gid).await {
        Ok(Some(r)) => r,
        Ok(None) => return invalid_ticket(),
        Err(e) => return internal("grant read", e),
    };
    if !is_live(&record, now) || record.redeemed_at.is_none() {
        return invalid_ticket();
    }
    let known = record
        .devices
        .iter()
        .fold(false, |found, d| constant_time_eq(d.as_bytes(), device.as_bytes()) | found);
    if !known {
        if devices_full(&record) {
            return json_reply(
                StatusCode::CONFLICT,
                &json!({ "error": "devices_full", "name": record.name }),
            );
        }
        record.devices.push(device);
        if let Err(e) = save(state, &record).await {
            return internal("grant write", e);
        }
    }
    crate::lock(&state.grants.tickets).remove(&key);
    redeemed_reply(&record, state.den_playback_enabled)
}

/// The guest leaves. The simplest honest meaning of it: the grant is revoked, which drops the device's secret
/// and the escrow and ends its sessions. The host sees it as revoked and can invite again.
async fn leave(state: &AppState, req: Request, gid: &str) -> Response {
    let ip = crate::handler::client_ip(state, &req);
    if let Some(limited) = gate(state, &ip, "grant-addons", ADDONS_PER_WINDOW) {
        return limited;
    }
    // An expired grant can be left too: the secret is what proves it is theirs.
    match authenticate(state, header_of(&req).as_deref(), Some(gid)).await {
        Ok(_) | Err(Denied::Expired(_)) => {}
        Err(Denied::NotFound) => return not_found(),
    }
    let now = state.now();
    {
        let _lock = state.grants.lock.lock().await;
        let mut record = match load(state, gid).await {
            Ok(Some(r)) => r,
            Ok(None) => return not_found(),
            Err(e) => return internal("grant read", e),
        };
        if let Err(e) = end_grant(state, &mut record, now, "left by guest").await {
            return internal("grant write", e);
        }
    }
    end_sessions(state, gid).await;
    no_content()
}

/// Revoke every grant of a library that is going away, so its guests do not outlive the token that vouched for
/// them. Returns the gids to pass to `end_sessions` once the caller has let go of whatever it holds.
pub async fn revoke_host(state: &AppState, host: &str) -> io::Result<Vec<String>> {
    let now = state.now();
    let index = load_index(state).await?;
    let mut revoked = Vec::new();
    for entry in index.entries.iter().filter(|e| e.host == host) {
        let _lock = state.grants.lock.lock().await;
        let Some(mut record) = load(state, &entry.gid).await? else { continue };
        if record.host != host || record.revoked_at.is_some() {
            continue;
        }
        end_grant(state, &mut record, now, "host library removed").await?;
        revoked.push(entry.gid.clone());
    }
    Ok(revoked)
}

// ---- the relay's side

/// A request path of the form `/<addon>/~<gid>/…`, after decoding.
pub struct GuestPath {
    pub addon: &'static str,
    pub gid: String,
    /// Everything after the `~<gid>` segment as it arrived: empty, or starting with `/`.
    pub rest: String,
}

/// `None` when this path is not one of a guest's. `Some(Err)` when it is shaped like one but cannot be trusted:
/// a `~` that only appears once decoded (`%7E`), an empty or malformed gid, or a `..` or an encoded slash
/// anywhere after it. Those are refused rather than let through to be read differently upstream.
pub fn parse_guest_path(path: &str) -> Option<Result<GuestPath, ()>> {
    let (addon, tail) = path.strip_prefix('/')?.split_once('/')?;
    let addon = if addon == "den" { "den" } else { *ADDONS.iter().find(|a| **a == addon)? };
    let (segment, rest) = tail.find('/').map_or((tail, ""), |i| tail.split_at(i));
    let Some(decoded) = percent_decode(segment) else { return Some(Err(())) };
    if decoded.first() != Some(&b'~') {
        return None;
    }
    let gid = std::str::from_utf8(&decoded[1..]).ok().filter(|g| valid_gid(g));
    let clean = rest.split('/').all(|s| {
        percent_decode(s)
            .is_some_and(|d| d != b".." && d != b"." && !d.iter().any(|b| matches!(b, b'/' | b'\\' | 0)))
    });
    Some(match gid {
        Some(gid) if clean => Ok(GuestPath { addon, gid: gid.to_owned(), rest: rest.to_owned() }),
        _ => Err(()),
    })
}

/// What a guest may ask of an addon, by the path after `~<gid>`: the routes the web app calls. A shared host Scout
/// install never exposes `/stream` (its lists carry play tickets) or `/play`. The combined Den addon is different:
/// its sealed config and debrid account belong to this guest, so its read-only `/stream` route is allowed while
/// `/play` and root media routes remain forbidden. Reel's `/play`, `/hls`, `/m` and the like are served at its root,
/// not under a config, so a guest never names them with `~<gid>` and none is allowed here.
pub fn allowed(addon: &str, method: &Method, rest: &str) -> bool {
    let read = matches!(*method, Method::GET | Method::HEAD);
    let under = |dir: &str| rest.strip_prefix(dir).is_some_and(|r| r.is_empty() || r.starts_with('/'));
    if rest == "/manifest.json" {
        return read;
    }
    match addon {
        "den" => {
            let playback = crate::handler::den_playback_route(&format!("/den/guest{rest}"));
            let read_resource = crate::handler::den_read_route(&format!("/den/guest{rest}"));
            let activity_route = crate::handler::den_activity_route(&format!("/den/guest{rest}"));
            let jobs_route = crate::handler::den_jobs_route(&format!("/den/guest{rest}"));
            (read && matches!(rest, "/configure" | "/configure/" | "/config-key" | "/manifest.json"))
                || matches!(
                    (playback, method),
                    (Some("/den/:config/playback/capabilities"), &Method::GET)
                        | (Some("/den/:config/playback/preparations"), &Method::POST)
                        | (Some("/den/:config/playback/preparations/:id/:action"), &Method::POST)
                        | (Some("/den/:config/playback/sessions"), &Method::POST)
                        | (Some("/den/:config/playback/sessions/:id/:action"), &Method::POST)
                        | (Some("/den/:config/playback/sessions/:id/tracks"), &Method::PUT)
                )
                || (read_resource.is_some() && *method == Method::POST)
                || (matches!(
                    activity_route,
                    Some("/den/:config/activity/settings" | "/den/:config/activity/events")
                ) && *method == Method::POST)
                || matches!(
                    (jobs_route, method),
                    (Some("/den/:config/jobs"), &Method::GET | &Method::HEAD | &Method::POST)
                        | (Some("/den/:config/jobs/targets/resolve"), &Method::POST)
                        | (
                            Some(
                                "/den/:config/jobs/commands/:id"
                                    | "/den/:config/jobs/requests/:id"
                                    | "/den/:config/jobs/jobs/:id",
                            ),
                            &Method::GET | &Method::HEAD,
                        )
                )
                || (*method == Method::POST && matches!(rest, "/availability" | "/validate"))
                || (read
                    && (under("/stream")
                        || under("/subtitle")
                        || under("/subtitles")
                        || under("/_sidecar")
                        || under("/meta")))
        }
        "scout" => *method == Method::POST && rest == "/availability",
        "atlas" => {
            (read
                && (under("/index")
                    || under("/catalog")
                    || under("/airing")
                    || matches!(rest, "/labels.json" | "/vectors.bin" | "/meta.json")))
                || (under("/recommend") && (read || *method == Method::POST))
                || (*method == Method::POST && rest == "/airing")
        }
        "reel" => read && under("/meta"),
        "subtitles" => read && under("/subtitle"),
        _ => false,
    }
}

/// Does this query name one of `keys`? A guest may not ask for scout's `?debug`, nor put an install of its own
/// in a `/remux` query.
pub fn query_names(query: Option<&str>, keys: &[&str]) -> bool {
    url::form_urlencoded::parse(query.unwrap_or("").as_bytes())
        .any(|(k, _)| keys.iter().any(|n| k.eq_ignore_ascii_case(n)))
}

/// What a debrid service is called in a manifest, which tells a guest whose account is being spent. A name in free
/// text has no shape the credential rule below can find, so these stay listed beside it.
const DEBRID: [&str; 12] = [
    "real-debrid",
    "realdebrid",
    "all-debrid",
    "alldebrid",
    "premiumize",
    "debrid-link",
    "debridlink",
    "torbox",
    "offcloud",
    "easydebrid",
    "putio",
    "pikpak",
];

fn scrub_text(text: &str) -> String {
    let mut out = text.to_owned();
    for name in DEBRID {
        let mut from = 0;
        // ASCII lowercasing keeps every byte offset, so a match found in the copy is a match in `out`.
        while let Some(i) = out.to_ascii_lowercase()[from..].find(name) {
            let at = from + i;
            out.replace_range(at..at + name.len(), "debrid");
            from = at + "debrid".len();
        }
    }
    out
}

/// A member that holds a credential in an install config: the install id, a debrid account or its token, a
/// provider key (`osKey`, `apiKey`), a secret or a password. Read from the name alone, in any letter case and with
/// `_` and `-` ignored, so no service has to be named for its credentials to go.
fn credential_key(key: &str) -> bool {
    let name: String =
        key.chars().filter(|c| !matches!(c, '_' | '-')).collect::<String>().to_ascii_lowercase();
    matches!(
        name.as_str(),
        "deninstallid"
            | "iid"
            | "debrid"
            | "account"
            | "accounts"
            | "credentials"
            | "auth"
            | "authorization"
            | "cookie"
    ) || ["token", "tokens", "key", "keys", "secret", "secrets", "password"]
        .iter()
        .any(|end| name.ends_with(end))
}

/// A config segment: base64url of a sealed box (`0x01`, a 32-byte ephemeral key and a 16-byte tag at least) or of
/// a plaintext config object. Either one is an install, whichever service or key it belongs to.
fn config_segment(word: &str) -> bool {
    valid_den_segment(word)
        && b64url_decode(word).is_some_and(|bytes| {
            bytes.first() == Some(&1) && bytes.len() >= 1 + 32 + 16
                || serde_json::from_slice::<serde_json::Map<String, Value>>(&bytes).is_ok()
        })
}

/// Text with each config segment in it (a whole path, query or word piece) replaced by `~`.
fn strip_segments(text: &str) -> String {
    let delimiter = |c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_'));
    text.split_inclusive(delimiter)
        .map(|part| {
            let word = part.trim_end_matches(delimiter);
            if config_segment(word) {
                format!("~{}", &part[word.len()..])
            } else {
                part.to_owned()
            }
        })
        .collect()
}

/// A manifest as a guest may see it: without any credential-bearing part of an install config (`credential_key`
/// members, `config_segment`s), and without naming the host's debrid service.
pub fn strip_manifest(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.retain(|key, _| !credential_key(key));
            map.values_mut().for_each(strip_manifest);
        }
        Value::Array(items) => items.iter_mut().for_each(strip_manifest),
        Value::String(text) => *text = scrub_text(&strip_segments(text)),
        _ => {}
    }
}

// ---- ending a grant's sessions

/// Everything a grant that stopped being live must lose: the source addresses it opened the media listener for,
/// the assistants connected in its name, and its sessions at den-remux. Returns whether remux was told (or had
/// nothing to be told).
pub async fn end_sessions(state: &AppState, gid: &str) -> bool {
    state.grants.forget(gid);
    crate::oauth::end_grant(state, gid).await;
    let event = match load(state, gid).await {
        Ok(Some(record)) if record.remux_kill_acked => return true,
        Ok(Some(record)) => match record.remux_kill_for {
            Some(at) if state.now() < at.saturating_add(REMUX_SESSION_MAX_MS) => Some(at),
            Some(_) => return true,
            None => None,
        },
        Ok(None) => return true,
        Err(e) => {
            eprintln!("grants: reading pending session kill for {gid}: {e}");
            None
        }
    };
    let done = kill_remux(state, gid).await;
    if done && event.is_some() {
        let _lock = state.grants.lock.lock().await;
        match load(state, gid).await {
            Ok(Some(mut record)) if record.remux_kill_for == event => {
                record.remux_kill_acked = true;
                if let Err(e) = save(state, &record).await {
                    eprintln!("grants: keeping session-kill acknowledgement for {gid}: {e}");
                    return false;
                }
            }
            Ok(_) => {}
            Err(e) => {
                eprintln!("grants: reading session-kill acknowledgement for {gid}: {e}");
                return false;
            }
        }
    }
    done
}

async fn kill_remux(state: &AppState, gid: &str) -> bool {
    let target = crate::relay::target(&state.relays, "/remux/admin/kill");
    let (Some(secret), Some(url)) = (state.remux_edge_secret.as_deref(), target) else {
        // Guest sessions are only ever offered with the secret set, so there is nothing to end. Said once.
        if !state.grants.kill_unconfigured.swap(true, Ordering::Relaxed) {
            eprintln!("grants: REMUX_EDGE_SECRET or the /remux relay is unset — no remux sessions to end for a grant");
        }
        return true;
    };
    let body = json!({ "owner": format!("grant:{gid}") }).to_string();
    let Ok(request) = axum::http::Request::builder()
        .method(Method::POST)
        .uri(url)
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-den-edge-secret", secret)
        .body(Full::new(Bytes::from(body)))
    else {
        return false;
    };
    match tokio::time::timeout(KILL_TIMEOUT, state.relay_client.request(request)).await {
        Ok(Ok(answer)) if answer.status().is_success() => true,
        Ok(Ok(answer)) => {
            eprintln!("grants: ending sessions of {gid}: remux said {}", answer.status());
            false
        }
        Ok(Err(e)) => {
            eprintln!("grants: ending sessions of {gid}: {e}");
            false
        }
        Err(_) => {
            eprintln!("grants: ending sessions of {gid}: remux timed out");
            false
        }
    }
}

/// One pass: end the sessions of every grant that is no longer live, once, and reap the records of those that
/// ended 30 days ago. A kill that fails is tried again on the next pass.
pub async fn sweep(state: &AppState) {
    let now = state.now();
    // The ids are read once and each grant is then locked on its own, so a create or a redeem waits for one record
    // and not for the whole scan.
    let entries = match load_index(state).await {
        Ok(index) => index.entries,
        Err(e) => {
            eprintln!("grants sweep: {e}");
            return;
        }
    };
    let mut ended = Vec::new();
    let mut gone = Vec::new();
    for entry in entries {
        let _lock = state.grants.lock.lock().await;
        match load(state, &entry.gid).await {
            Ok(Some(record)) => match ended_at(&record, now) {
                Some(at) if now >= at + REAP_MS => {
                    // An unused reservation goes with its grant; a started library never needed it again.
                    if let Some(l) = &record.library {
                        if let Err(e) = state.store.delete(NS, &library_key(&l.id)).await {
                            eprintln!("grants sweep: {e}");
                        }
                    }
                    if let Err(e) = state.store.delete(NS, &key(&entry.gid)).await {
                        eprintln!("grants sweep: {e}");
                        continue;
                    }
                    state.grants.forget(&entry.gid);
                    gone.push(entry.gid);
                }
                Some(_) => {
                    let at = ended_at(&record, now).expect("the ended arm has an end time");
                    let mut record = record;
                    if record.remux_kill_for != Some(at) {
                        record.remux_kill_for = Some(at);
                        record.remux_kill_acked = false;
                        if let Err(e) = save(state, &record).await {
                            eprintln!("grants sweep: keeping session kill for {}: {e}", entry.gid);
                            continue;
                        }
                    }
                    if !record.remux_kill_acked && now < at.saturating_add(REMUX_SESSION_MAX_MS) {
                        ended.push(entry.gid);
                    }
                }
                None => {
                    if record.remux_kill_for.is_some() || record.remux_kill_acked {
                        let mut record = record;
                        record.remux_kill_for = None;
                        record.remux_kill_acked = false;
                        if let Err(e) = save(state, &record).await {
                            eprintln!("grants sweep: clearing old session kill for {}: {e}", entry.gid);
                        }
                    }
                }
            },
            Ok(None) => gone.push(entry.gid),
            Err(e) => eprintln!("grants sweep: {e}"),
        }
    }
    if !gone.is_empty() {
        let _lock = state.grants.lock.lock().await;
        match load_index(state).await {
            Ok(mut index) => {
                index.entries.retain(|e| !gone.contains(&e.gid));
                if let Err(e) = save_index(state, &index).await {
                    eprintln!("grants sweep: {e}");
                }
            }
            Err(e) => eprintln!("grants sweep: {e}"),
        }
    }
    for gid in ended {
        end_sessions(state, &gid).await;
    }
}

pub async fn sweep_forever(state: std::sync::Arc<AppState>) {
    loop {
        tokio::time::sleep(SWEEP_EVERY).await;
        sweep(&state).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handler::tests::{body_json, temp_dir, Harness};
    use axum::http::HeaderMap;
    use std::sync::Arc;

    const LIB: &str = "0123456789abcdef0123456789abcdef";
    const TOKEN: &str = "the-write-token";
    const SCOUT: &str = "c2NvdXQtY29uZmlnLXNlZ21lbnQ";
    const ATLAS: &str = "YXRsYXMtY29uZmln";
    const SUBS: &str = "c3Vicy1jb25maWctc2VnbWVudA";
    const REEL: &str = "cmVlbC1jb25maWctc2VnbWVudA";
    const PERSONAL_HEARTH: &str = "Z3Vlc3QtaGVhcnRoLWNvbmZpZw";
    const SECRET: &str = "the-guests-device-secret-of-43-chars-000000";
    const SECRET2: &str = "a-second-device-secret-of-43-chars-0000000";

    fn member() -> String {
        format!("{LIB}:{TOKEN}")
    }

    async fn start_library(h: &Harness) {
        let body = json!({ "writes": [{ "k": "aaaaaaaaaaaaaaaa", "base": 0, "v": "c1" }] }).to_string();
        let started =
            h.send("POST", &format!("/lib/{LIB}/batch"), Some(body), &[("x-den-library-token", TOKEN)]).await;
        assert_eq!(started.status(), StatusCode::OK);
    }

    /// Starts the host's library while anyone may, then closes the store to strangers as grants require.
    async fn members_only(mut h: Harness) -> Harness {
        start_library(&h).await;
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;
        h
    }

    /// A relay table naming every kind a grant lends, as a full deployment's does. Nothing listens there.
    const EVERY_RELAY: &str = "/scout=http://127.0.0.1:9, /atlas=http://127.0.0.1:9, /reel=http://127.0.0.1:9, \
                               /subtitles=http://127.0.0.1:9, /remux=http://127.0.0.1:9, /den=http://127.0.0.1:9";

    async fn harness() -> Harness {
        members_only(Harness::in_dir_with(temp_dir(), |s| s.relays = crate::parse_relays(EVERY_RELAY))).await
    }

    async fn host_call(h: &Harness, method: &str, suffix: &str, body: Option<Value>) -> (StatusCode, Value) {
        let claim = member();
        let resp = h
            .send(
                method,
                &format!("/lib/{LIB}/grants{suffix}"),
                body.map(|b| b.to_string()),
                &[("x-den-library-member", &claim), ("content-type", "application/json")],
            )
            .await;
        let status = resp.status();
        (status, body_json(resp).await)
    }

    struct DelayedGrantBody {
        started: Option<tokio::sync::oneshot::Sender<()>>,
        release: Option<tokio::sync::oneshot::Receiver<Bytes>>,
    }

    impl http_body::Body for DelayedGrantBody {
        type Data = Bytes;
        type Error = std::convert::Infallible;

        fn poll_frame(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Result<http_body::Frame<Self::Data>, Self::Error>>> {
            if let Some(started) = self.started.take() {
                started.send(()).unwrap();
            }
            let Some(release) = self.release.as_mut() else {
                return std::task::Poll::Ready(None);
            };
            match std::future::Future::poll(std::pin::Pin::new(release), cx) {
                std::task::Poll::Ready(Ok(bytes)) => {
                    self.release = None;
                    std::task::Poll::Ready(Some(Ok(http_body::Frame::data(bytes))))
                }
                std::task::Poll::Ready(Err(_)) => panic!("test dropped the delayed grant body"),
                std::task::Poll::Pending => std::task::Poll::Pending,
            }
        }
    }

    fn delayed_create(
        claim: &str,
    ) -> (Request, tokio::sync::oneshot::Receiver<()>, tokio::sync::oneshot::Sender<Bytes>) {
        delayed_host_mutation("POST", "", claim)
    }

    fn delayed_host_mutation(
        method: &str,
        suffix: &str,
        claim: &str,
    ) -> (Request, tokio::sync::oneshot::Receiver<()>, tokio::sync::oneshot::Sender<Bytes>) {
        let (started, observed) = tokio::sync::oneshot::channel();
        let (release, waiting) = tokio::sync::oneshot::channel();
        let request = Request::builder()
            .method(method)
            .uri(format!("/lib/{LIB}/grants{suffix}"))
            .header(crate::library::MEMBER_HEADER, claim)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::new(DelayedGrantBody { started: Some(started), release: Some(waiting) }))
            .unwrap();
        (request, observed, release)
    }

    async fn replace_member(h: &Harness) -> String {
        let current = format!("{LIB}:the-new-member-proof");
        let registered = h
            .send(
                "PUT",
                &format!("/lib/{LIB}/member"),
                None,
                &[("x-den-library-token", TOKEN), (crate::library::MEMBER_HEADER, &current)],
            )
            .await;
        assert_eq!(registered.status(), StatusCode::OK);
        current
    }

    async fn no_grants_survive(h: &Harness) {
        assert!(load_index(&h.state).await.unwrap().entries.is_empty());
        assert_eq!(std::fs::read_dir(h.dir.join(NS)).unwrap().count(), 0, "no orphan grant record or index");
        let restarted = Harness::in_dir(h.dir.clone());
        assert!(load_index(&restarted.state).await.unwrap().entries.is_empty());
        assert_eq!(std::fs::read_dir(restarted.dir.join(NS)).unwrap().count(), 0);
    }

    fn invite(extra: Value) -> Value {
        let mut body = json!({
            "name": "Sam",
            "addons": ["scout", "atlas"],
            "installs": { "scout": SCOUT, "atlas": ATLAS },
        });
        body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        body
    }

    async fn invited(h: &Harness, extra: Value) -> (String, String) {
        let (status, made) = host_call(h, "POST", "", Some(invite(extra))).await;
        assert_eq!(status, StatusCode::CREATED, "{made}");
        (made["gid"].as_str().unwrap().to_owned(), made["code"].as_str().unwrap().to_owned())
    }

    /// TEST-SHARED11: grant publication and library retirement share the library-slot -> grants-lock order. A
    /// request admitted before its body arrives cannot recreate a grant after the real retirement cascade.
    #[tokio::test]
    async fn delayed_grant_creation_cannot_outlive_host_retirement() {
        let h = Arc::new(harness().await);
        let (request, started, release) = delayed_create(&member());
        let creating = tokio::spawn({
            let h = Arc::clone(&h);
            async move { h.send_request(request).await }
        });
        tokio::time::timeout(Duration::from_secs(2), started).await.unwrap().unwrap();

        let retired = h.send("DELETE", &format!("/lib/{LIB}"), None, &[("x-den-library-token", TOKEN)]).await;
        assert_eq!(retired.status(), StatusCode::OK);
        release.send(invite(json!({})).to_string().into()).unwrap();
        assert_eq!(creating.await.unwrap().status(), StatusCode::FORBIDDEN);
        no_grants_survive(&h).await;
    }

    /// Replacing the member proof while a create waits on its body makes that old proof fail at commit. The new
    /// current host can retry immediately, proving the fence does not strand valid grant creation.
    #[tokio::test]
    async fn delayed_grant_creation_rechecks_member_replacement_and_current_host_can_retry() {
        let h = Arc::new(harness().await);
        let (request, started, release) = delayed_create(&member());
        let creating = tokio::spawn({
            let h = Arc::clone(&h);
            async move { h.send_request(request).await }
        });
        tokio::time::timeout(Duration::from_secs(2), started).await.unwrap().unwrap();

        let current = replace_member(&h).await;
        release.send(invite(json!({})).to_string().into()).unwrap();
        assert_eq!(creating.await.unwrap().status(), StatusCode::FORBIDDEN);
        no_grants_survive(&h).await;

        let retry = h
            .send(
                "POST",
                &format!("/lib/{LIB}/grants"),
                Some(invite(json!({})).to_string()),
                &[(crate::library::MEMBER_HEADER, &current), ("content-type", "application/json")],
            )
            .await;
        assert_eq!(retry.status(), StatusCode::CREATED);
    }

    /// A grant update admitted by the old member proof cannot publish after that authority is replaced. The
    /// unchanged durable record survives restart, while the current host can perform the same update.
    #[tokio::test]
    async fn delayed_grant_update_rechecks_member_replacement_and_preserves_the_record() {
        let h = Arc::new(harness().await);
        let (gid, _) = invited(&h, json!({})).await;
        let record_key = key(&gid);
        let before = h.state.store.get(NS, &record_key).await.unwrap().unwrap();
        let (request, started, release) = delayed_host_mutation("PUT", &format!("/{gid}"), &member());
        let updating = tokio::spawn({
            let h = Arc::clone(&h);
            async move { h.send_request(request).await }
        });
        tokio::time::timeout(Duration::from_secs(2), started).await.unwrap().unwrap();

        let current = replace_member(&h).await;
        release.send(json!({ "name": "Alex" }).to_string().into()).unwrap();
        assert_eq!(updating.await.unwrap().status(), StatusCode::FORBIDDEN);
        assert_eq!(h.state.store.get(NS, &record_key).await.unwrap().unwrap(), before);
        assert_eq!(
            host_call(&h, "PUT", &format!("/{gid}"), Some(json!({ "name": "Alex" }))).await.0,
            StatusCode::FORBIDDEN
        );
        let restarted = Harness::in_dir(h.dir.clone());
        assert_eq!(restarted.state.store.get(NS, &record_key).await.unwrap().unwrap(), before);

        let retry = restarted
            .send(
                "PUT",
                &format!("/lib/{LIB}/grants/{gid}"),
                Some(json!({ "name": "Alex" }).to_string()),
                &[(crate::library::MEMBER_HEADER, &current), ("content-type", "application/json")],
            )
            .await;
        assert_eq!(retry.status(), StatusCode::OK);
        assert_eq!(load(&restarted.state, &gid).await.unwrap().unwrap().name, "Alex");
        let after_retry = restarted.state.store.get(NS, &record_key).await.unwrap().unwrap();
        let restarted_again = Harness::in_dir(h.dir.clone());
        assert_eq!(restarted_again.state.store.get(NS, &record_key).await.unwrap().unwrap(), after_retry);
    }

    /// A delayed new-code request cannot replace the invite after its member proof is superseded. The old code
    /// remains durable, and only the current host can mint and persist its replacement.
    #[tokio::test]
    async fn delayed_new_code_rechecks_member_replacement_and_preserves_the_code() {
        let h = Arc::new(harness().await);
        let (gid, old_code) = invited(&h, json!({})).await;
        let record_key = key(&gid);
        let before = h.state.store.get(NS, &record_key).await.unwrap().unwrap();
        assert_eq!(load(&h.state, &gid).await.unwrap().unwrap().code_hash, sha(old_code.as_bytes()));
        let (request, started, release) = delayed_host_mutation("POST", &format!("/{gid}/code"), &member());
        let replacing = tokio::spawn({
            let h = Arc::clone(&h);
            async move { h.send_request(request).await }
        });
        tokio::time::timeout(Duration::from_secs(2), started).await.unwrap().unwrap();

        let current = replace_member(&h).await;
        release.send(json!({}).to_string().into()).unwrap();
        assert_eq!(replacing.await.unwrap().status(), StatusCode::FORBIDDEN);
        assert_eq!(h.state.store.get(NS, &record_key).await.unwrap().unwrap(), before);
        assert_eq!(
            host_call(&h, "POST", &format!("/{gid}/code"), Some(json!({}))).await.0,
            StatusCode::FORBIDDEN
        );
        let restarted = Harness::in_dir(h.dir.clone());
        assert_eq!(restarted.state.store.get(NS, &record_key).await.unwrap().unwrap(), before);
        assert_eq!(redeem_with(&restarted, &old_code, SECRET).await.0, StatusCode::OK);

        let retry = restarted
            .send(
                "POST",
                &format!("/lib/{LIB}/grants/{gid}/code"),
                Some(json!({}).to_string()),
                &[(crate::library::MEMBER_HEADER, &current), ("content-type", "application/json")],
            )
            .await;
        assert_eq!(retry.status(), StatusCode::OK);
        let retried = body_json(retry).await;
        let new_code = retried["code"].as_str().unwrap();
        assert_ne!(new_code, old_code);
        let after_retry = restarted.state.store.get(NS, &record_key).await.unwrap().unwrap();
        assert_eq!(load(&restarted.state, &gid).await.unwrap().unwrap().code_hash, sha(new_code.as_bytes()));
        let restarted_again = Harness::in_dir(h.dir.clone());
        assert_eq!(restarted_again.state.store.get(NS, &record_key).await.unwrap().unwrap(), after_retry);
    }

    /// Cancelling either delayed management body leaves the existing durable grant byte-for-byte unchanged.
    #[tokio::test]
    async fn cancelled_delayed_grant_mutations_preserve_the_record() {
        let h = Arc::new(harness().await);
        let (gid, _) = invited(&h, json!({})).await;
        let record_key = key(&gid);
        let before = h.state.store.get(NS, &record_key).await.unwrap().unwrap();

        for (method, suffix) in [("PUT", format!("/{gid}")), ("POST", format!("/{gid}/code"))] {
            let (request, started, release) = delayed_host_mutation(method, &suffix, &member());
            let mutating = tokio::spawn({
                let h = Arc::clone(&h);
                async move { h.send_request(request).await }
            });
            tokio::time::timeout(Duration::from_secs(2), started).await.unwrap().unwrap();
            mutating.abort();
            assert!(mutating.await.unwrap_err().is_cancelled());
            drop(release);
            assert_eq!(h.state.store.get(NS, &record_key).await.unwrap().unwrap(), before);
        }

        let restarted = Harness::in_dir(h.dir.clone());
        assert_eq!(restarted.state.store.get(NS, &record_key).await.unwrap().unwrap(), before);
    }

    /// A DELETE that passed the first member check cannot revoke after that exact authority is replaced. The
    /// stale request is refused before the queued grants lock, while the current host can retry durably.
    #[tokio::test]
    async fn queued_grant_revoke_rechecks_member_replacement_before_commit() {
        let (h, seen) = relaying(remux_reply, Some("edge-secret")).await;
        let h = Arc::new(h);
        let (gid, _) = invited(&h, json!({})).await;
        let record_key = key(&gid);
        let before = h.state.store.get(NS, &record_key).await.unwrap().unwrap();
        let grants_lock = h.state.grants.lock.lock().await;
        let gate = Arc::new(AuthorityGate::new());
        *crate::lock(&h.state.grant_authority_gate) = Some(Arc::clone(&gate));
        let deleting = tokio::spawn({
            let h = Arc::clone(&h);
            let gid = gid.clone();
            async move {
                h.send(
                    "DELETE",
                    &format!("/lib/{LIB}/grants/{gid}"),
                    None,
                    &[(crate::library::MEMBER_HEADER, &member())],
                )
                .await
            }
        });
        tokio::time::timeout(Duration::from_secs(2), gate.entered.notified()).await.unwrap();

        let current = replace_member(&h).await;
        crate::lock(&h.state.grant_authority_gate).take();
        gate.release.notify_one();
        let refused = tokio::time::timeout(Duration::from_secs(2), deleting).await.unwrap().unwrap();
        assert_eq!(
            refused.status(),
            StatusCode::FORBIDDEN,
            "stale authority never waits for the grants lock"
        );
        assert_eq!(h.state.store.get(NS, &record_key).await.unwrap().unwrap(), before);
        drop(grants_lock);
        assert_eq!(
            host_call(&h, "DELETE", &format!("/{gid}"), None).await.0,
            StatusCode::FORBIDDEN,
            "the old proof remains refused"
        );
        let restarted = Harness::in_dir(h.dir.clone());
        assert_eq!(restarted.state.store.get(NS, &record_key).await.unwrap().unwrap(), before);
        assert!(seen.lock().unwrap().is_empty(), "the stale revoke did not ask remux to end sessions");

        let retried = h
            .send(
                "DELETE",
                &format!("/lib/{LIB}/grants/{gid}"),
                None,
                &[(crate::library::MEMBER_HEADER, &current)],
            )
            .await;
        assert_eq!(retried.status(), StatusCode::NO_CONTENT);
        assert_eq!(seen.lock().unwrap().as_slice()[0].0, "/remux/admin/kill");
        let revoked = load(&h.state, &gid).await.unwrap().unwrap();
        assert!(revoked.revoked_at.is_some());
        assert!(revoked.remux_kill_for.is_some());
        let after_retry = h.state.store.get(NS, &record_key).await.unwrap().unwrap();
        let restarted_again = Harness::in_dir(h.dir.clone());
        assert_eq!(restarted_again.state.store.get(NS, &record_key).await.unwrap().unwrap(), after_retry);
    }

    /// Cancellation at the post-authentication boundary never reaches the serialized revoke or its session end.
    #[tokio::test]
    async fn cancelled_queued_grant_revoke_preserves_the_record() {
        let h = Arc::new(harness().await);
        let (gid, _) = invited(&h, json!({})).await;
        let record_key = key(&gid);
        let before = h.state.store.get(NS, &record_key).await.unwrap().unwrap();
        let gate = Arc::new(AuthorityGate::new());
        *crate::lock(&h.state.grant_authority_gate) = Some(Arc::clone(&gate));
        let deleting = tokio::spawn({
            let h = Arc::clone(&h);
            async move {
                h.send(
                    "DELETE",
                    &format!("/lib/{LIB}/grants/{gid}"),
                    None,
                    &[(crate::library::MEMBER_HEADER, &member())],
                )
                .await
            }
        });
        tokio::time::timeout(Duration::from_secs(2), gate.entered.notified()).await.unwrap();
        crate::lock(&h.state.grant_authority_gate).take();
        deleting.abort();
        assert!(deleting.await.unwrap_err().is_cancelled());
        gate.release.notify_one();
        assert_eq!(h.state.store.get(NS, &record_key).await.unwrap().unwrap(), before);
        let restarted = Harness::in_dir(h.dir.clone());
        assert_eq!(restarted.state.store.get(NS, &record_key).await.unwrap().unwrap(), before);
    }

    /// Cancellation while the body is pending never reaches the serialized commit or leaves durable fragments.
    #[tokio::test]
    async fn cancelled_delayed_grant_creation_leaves_no_record_or_index() {
        let h = Arc::new(harness().await);
        let (request, started, release) = delayed_create(&member());
        let creating = tokio::spawn({
            let h = Arc::clone(&h);
            async move { h.send_request(request).await }
        });
        tokio::time::timeout(Duration::from_secs(2), started).await.unwrap().unwrap();
        creating.abort();
        assert!(creating.await.unwrap_err().is_cancelled());
        drop(release);
        no_grants_survive(&h).await;
    }

    async fn redeem_with(h: &Harness, code: &str, secret: &str) -> (StatusCode, Value) {
        let hash = b64url(&Sha256::digest(secret.as_bytes()));
        h.call("POST", "/grant/redeem", Some(json!({ "code": code, "secretHash": hash }))).await
    }

    /// A grant that has been redeemed once with `SECRET`, and the header that proves it.
    async fn redeemed(h: &Harness, extra: Value) -> (String, String) {
        let (gid, code) = invited(h, extra).await;
        assert_eq!(redeem_with(h, &code, SECRET).await.0, StatusCode::OK);
        let header = format!("{gid}:{SECRET}");
        (gid, header)
    }

    fn grant_headers(header: &str) -> [(&str, &str); 1] {
        [(HEADER, header)]
    }

    /// Kept content warnings are shown to a stranger at a browsing pace. A member and a guest with a live grant are not
    /// held to it; a forged grant and one that was ended are a stranger's.
    #[tokio::test]
    async fn only_members_and_live_guests_read_kept_warnings_past_a_strangers_pace() {
        let mut h = harness().await;
        let cache = temp_dir();
        Arc::get_mut(&mut h.state).unwrap().warnings_cache_dir = Some(cache.clone());
        let kept = json!({ "id": 10752, "warnings": [] });
        crate::tmdb::write(&cache.join("tt0050798.json"), &axum::body::Bytes::from(kept.to_string())).await;
        let (gid, guest) = redeemed(&h, json!({})).await;
        let read = |headers: Vec<(&'static str, String)>| {
            let h = &h;
            async move {
                let headers: Vec<(&str, &str)> = headers.iter().map(|(k, v)| (*k, v.as_str())).collect();
                h.send("GET", "/warnings/imdb/tt0050798", None, &headers).await.status()
            }
        };
        for _ in 0..crate::warnings::ANON_BURST {
            assert_eq!(read(vec![]).await, StatusCode::OK, "a stranger within a browsing pace");
        }
        assert_eq!(read(vec![]).await, StatusCode::TOO_MANY_REQUESTS, "a stranger past it");
        assert_eq!(read(vec![(crate::library::MEMBER_HEADER, member())]).await, StatusCode::OK, "a member");
        assert_eq!(read(vec![(HEADER, guest.clone())]).await, StatusCode::OK, "a live guest");
        assert_eq!(
            read(vec![(HEADER, format!("{gid}:not-the-secret"))]).await,
            StatusCode::TOO_MANY_REQUESTS,
            "a forged grant"
        );
        assert_eq!(host_call(&h, "DELETE", &format!("/{gid}"), None).await.0, StatusCode::NO_CONTENT);
        assert_eq!(read(vec![(HEADER, guest)]).await, StatusCode::TOO_MANY_REQUESTS, "an ended grant");
    }

    #[tokio::test]
    async fn an_existing_guest_keeps_the_same_hearth_url_while_replacing_or_removing_their_override() {
        let mut h = harness().await;
        Arc::get_mut(&mut h.state).unwrap().den_playback_enabled = true;
        let (gid, code) = invited(&h, json!({})).await;
        let (status, redeemed) = redeem_with(&h, &code, SECRET).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(redeemed["addons"], json!(["scout", "atlas", "den"]));
        assert_eq!(redeemed["overrides"], json!([]));
        let credential = format!("{gid}:{SECRET}");
        let listed = body_json(h.send("GET", "/grant/addons", None, &grant_headers(&credential)).await).await;
        assert_eq!(listed["addons"]["den"], format!("/den/~{gid}"));
        assert_eq!(listed["overrides"], json!([]));
        assert!(load(&h.state, &gid).await.unwrap().unwrap().den_install.is_none());

        assert_eq!(
            h.send(
                "PUT",
                "/grant/den-install",
                Some(json!({ "install": SCOUT }).to_string()),
                &[(HEADER, credential.as_str()), ("content-type", "application/json")],
            )
            .await
            .status(),
            StatusCode::NO_CONTENT
        );
        let listed = body_json(h.send("GET", "/grant/addons", None, &grant_headers(&credential)).await).await;
        assert_eq!(listed["addons"]["den"], format!("/den/~{gid}"));
        assert_eq!(listed["overrides"], json!(["den"]));
        assert_eq!(load(&h.state, &gid).await.unwrap().unwrap().den_install.as_deref(), Some(SCOUT));

        assert_eq!(
            h.send(
                "PUT",
                "/grant/den-install",
                Some(json!({ "install": SUBS }).to_string()),
                &[(HEADER, credential.as_str()), ("content-type", "application/json")],
            )
            .await
            .status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(load(&h.state, &gid).await.unwrap().unwrap().den_install.as_deref(), Some(SUBS));
        assert_eq!(
            h.send("DELETE", "/grant/den-install", None, &grant_headers(&credential)).await.status(),
            StatusCode::NO_CONTENT
        );
        assert!(load(&h.state, &gid).await.unwrap().unwrap().den_install.is_none());
        let listed = body_json(h.send("GET", "/grant/addons", None, &grant_headers(&credential)).await).await;
        assert_eq!(listed["addons"]["den"], format!("/den/~{gid}"));
        assert_eq!(listed["overrides"], json!([]));
    }

    /// A harness with Hearth playback on, and a redeemed grant whose guest set their own install.
    async fn holding_own_install() -> (Harness, String, String) {
        let mut h = harness().await;
        Arc::get_mut(&mut h.state).unwrap().den_playback_enabled = true;
        let (gid, credential) = redeemed(&h, json!({})).await;
        let put = h
            .send(
                "PUT",
                "/grant/den-install",
                Some(json!({ "install": PERSONAL_HEARTH }).to_string()),
                &[(HEADER, credential.as_str()), ("content-type", "application/json")],
            )
            .await;
        assert_eq!(put.status(), StatusCode::NO_CONTENT);
        (h, gid, credential)
    }

    async fn redeem_holding(h: &Harness, code: &str, held: &[&str]) -> Value {
        let hash = b64url(&Sha256::digest(SECRET2.as_bytes()));
        let (status, body) = h
            .call("POST", "/grant/redeem", Some(json!({ "code": code, "secretHash": hash, "held": held })))
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }

    /// The incident this guards: a guest re-invited by the same host set their own settings on the old grant, the
    /// host revoked that one later, and the settings went with it.
    #[tokio::test]
    async fn a_reinvited_guest_keeps_their_own_install_on_the_new_grant() {
        let (h, old, credential) = holding_own_install().await;
        assert_eq!(host_call(&h, "GET", "", None).await.1["grants"][0]["ownSettings"], true);
        let (gid, code) = invited(&h, json!({})).await;
        let redeemed = redeem_holding(&h, &code, &[&credential]).await;
        assert_eq!(redeemed["overrides"], json!(["den"]));
        assert_eq!(redeemed["supersedes"], json!([old]));
        assert_eq!(
            load(&h.state, &gid).await.unwrap().unwrap().den_install.as_deref(),
            Some(PERSONAL_HEARTH)
        );

        // Ending the old grant, however it ends, leaves the new one's copy alone.
        let (status, _) = host_call(&h, "DELETE", &format!("/{old}"), None).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        assert!(load(&h.state, &old).await.unwrap().unwrap().den_install.is_none());
        assert_eq!(
            load(&h.state, &gid).await.unwrap().unwrap().den_install.as_deref(),
            Some(PERSONAL_HEARTH)
        );
    }

    #[tokio::test]
    async fn an_own_install_is_not_carried_over_without_a_live_grant_of_the_same_host() {
        // Another host's grant.
        let (h, old, credential) = holding_own_install().await;
        let mut record = load(&h.state, &old).await.unwrap().unwrap();
        record.host = "fedcba9876543210fedcba9876543210".into();
        save(&h.state, &record).await.unwrap();
        let (gid, code) = invited(&h, json!({})).await;
        let redeemed = redeem_holding(&h, &code, &[&credential]).await;
        assert_eq!((&redeemed["overrides"], &redeemed["supersedes"]), (&json!([]), &json!([])));
        assert!(load(&h.state, &gid).await.unwrap().unwrap().den_install.is_none());

        // A secret that is not the old grant's.
        let (h, old, _) = holding_own_install().await;
        let (gid, code) = invited(&h, json!({})).await;
        let redeemed = redeem_holding(&h, &code, &[&format!("{old}:{SECRET2}")]).await;
        assert_eq!((&redeemed["overrides"], &redeemed["supersedes"]), (&json!([]), &json!([])));
        assert!(load(&h.state, &gid).await.unwrap().unwrap().den_install.is_none());

        // An old grant that has ended proves nothing, even with an install still in its record.
        let (h, old, credential) = holding_own_install().await;
        let mut record = load(&h.state, &old).await.unwrap().unwrap();
        record.revoked_at = Some(h.state.now());
        save(&h.state, &record).await.unwrap();
        let (gid, code) = invited(&h, json!({})).await;
        let redeemed = redeem_holding(&h, &code, &[&credential]).await;
        assert_eq!((&redeemed["overrides"], &redeemed["supersedes"]), (&json!([]), &json!([])));
        assert!(load(&h.state, &gid).await.unwrap().unwrap().den_install.is_none());
    }

    #[tokio::test]
    async fn the_guest_den_install_surface_is_absent_by_default() {
        let h = harness().await;
        let (_, credential) = redeemed(&h, json!({})).await;
        let response = h
            .send(
                "PUT",
                "/grant/den-install",
                Some(json!({ "install": SCOUT }).to_string()),
                &[(HEADER, credential.as_str()), ("content-type", "application/json")],
            )
            .await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            h.send(
                "POST",
                "/den/sealed/playback/sessions",
                Some("{}".into()),
                &[("content-type", "application/json")],
            )
            .await
            .status(),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn base64url_round_trips_and_refuses_the_non_canonical() {
        assert_eq!(b64url(&[0xfb, 0xff]), "-_8");
        assert_eq!(b64url(b"a"), "YQ");
        assert_eq!(b64url_decode("-_8"), Some(vec![0xfb, 0xff]));
        let bytes = crate::random_bytes::<32>();
        assert_eq!(b64url_decode(&b64url(&bytes)), Some(bytes.to_vec()));
        assert_eq!(b64url_decode("YR"), None, "trailing bits must be zero");
        assert_eq!(b64url_decode("Y"), None);
        assert_eq!(b64url_decode("a+b/"), None, "standard base64 is not base64url");
    }

    #[test]
    fn a_config_segment_is_one_bare_token() {
        assert!(valid_segment(SCOUT));
        for bad in [
            "",
            "a",
            &"a".repeat(15),
            "abcdefghijklmnop=",
            "a/b",
            "a:b",
            "~abc",
            "a.b",
            "a b",
            "http://x",
            "a%2Fb",
            "a?b",
            &"a".repeat(2049),
        ] {
            assert!(!valid_segment(bad), "{bad:?}");
        }
        assert!(valid_segment(&"a".repeat(16)) && valid_segment(&"a".repeat(2048)));
        assert!(valid_den_segment(&"a".repeat(3_000)) && valid_den_segment(&"a".repeat(DEN_SEGMENT_MAX)));
        assert!(!valid_den_segment(&"a".repeat(DEN_SEGMENT_MAX + 1)));
    }

    #[tokio::test]
    async fn a_large_combined_hearth_escrow_can_be_created_and_updated_but_legacy_ones_stay_bounded() {
        let h = harness().await;
        let first = "H".repeat(3_000);
        let (status, made) = host_call(
            &h,
            "POST",
            "",
            Some(invite(json!({ "addons": ["den"], "installs": { "den": first } }))),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{made}");
        let gid = made["gid"].as_str().unwrap();

        let next = "N".repeat(4_000);
        let (status, updated) = host_call(
            &h,
            "PUT",
            &format!("/{gid}"),
            Some(json!({ "addons": ["den"], "installs": { "den": next } })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{updated}");
        assert_eq!(load(&h.state, gid).await.unwrap().unwrap().installs["den"], "N".repeat(4_000));

        let (status, _) = host_call(
            &h,
            "POST",
            "",
            Some(invite(json!({
                "addons": ["scout"],
                "installs": { "scout": "S".repeat(3_000) }
            }))),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    #[test]
    fn a_name_cannot_hide_behind_invisible_or_reordering_characters() {
        assert!(valid_name("Sam Ö") && valid_name(&"n".repeat(NAME_MAX)));
        for bad in [
            "",
            &"n".repeat(NAME_MAX + 1),
            "a\nb",
            "a\u{202E}b",
            "a\u{200B}b",
            "a\u{2066}b",
            "\u{FEFF}a",
            "a\u{200F}",
        ] {
            assert!(!valid_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn a_guest_path_is_decoded_before_it_is_believed() {
        let ok = |p: &str| parse_guest_path(p).unwrap().ok().map(|g| (g.addon, g.gid, g.rest));
        assert_eq!(
            ok("/scout/~0a1b2c3d/manifest.json"),
            Some(("scout", "0a1b2c3d".into(), "/manifest.json".into()))
        );
        assert_eq!(
            ok("/atlas/%7E0a1b2c3d/catalog/x.json"),
            Some(("atlas", "0a1b2c3d".into(), "/catalog/x.json".into()))
        );
        assert_eq!(ok("/reel/%7e0a1b2c3d"), Some(("reel", "0a1b2c3d".into(), String::new())));
        for bad in [
            "/scout/~/x",
            "/scout/~0A1B2C3D/x",
            "/scout/~0a1b2c3d/../x",
            "/scout/~0a1b2c3d/%2e%2E/x",
            "/scout/~0a1b2c3d/a%2Fb",
            "/scout/~0a1b2c3d%2Fx/y",
            "/scout/~0a1b2c3d/a%5Cb",
            "/scout/~0a1b2c3d/%zz",
            "/scout/~0a1b2c3d1/x",
        ] {
            assert!(parse_guest_path(bad).unwrap().is_err(), "{bad}");
        }
        for not_guest in
            ["/scout/abc/x", "/scout", "/remux/~0a1b2c3d/x", "/nope/~0a1b2c3d/x", "/lib/x/grants"]
        {
            assert!(parse_guest_path(not_guest).is_none(), "{not_guest}");
        }
    }

    #[test]
    fn a_guest_may_browse_and_never_reach_streams_or_setup() {
        let (get, post, put, options) = (Method::GET, Method::POST, Method::PUT, Method::OPTIONS);
        assert!(allowed("scout", &get, "/manifest.json"));
        assert!(allowed("scout", &post, "/availability"));
        for path in [
            "/stream/movie/tt1.json",
            "/play/x",
            "/p/ticket",
            "/configure",
            "/config-key",
            "/catalog/movie/top.json",
            "/meta/movie/tt1.json",
            "",
        ] {
            assert!(!allowed("scout", &get, path), "{path}");
            assert!(!allowed("scout", &post, path), "{path}");
        }
        assert!(!allowed("scout", &get, "/availability"));
        assert!(allowed("atlas", &post, "/recommend") && allowed("atlas", &get, "/recommend"));
        assert!(allowed("atlas", &get, "/index/row/movie.json"));
        assert!(allowed("atlas", &get, "/catalog/movie/top.json"));
        // A guest's own followed series get the same release dates a member's do; reading them changes nothing.
        assert!(allowed("atlas", &get, "/airing/tv/259909") && !allowed("atlas", &post, "/airing/tv/259909"));
        // They are asked all at once, as Home sweeps them: a POST that only reads, to `/airing` and nothing under it.
        assert!(allowed("atlas", &post, "/airing") && !allowed("atlas", &post, "/airing/x"));
        for path in ["/labels.json", "/vectors.bin", "/meta.json"] {
            assert!(allowed("atlas", &get, path), "{path}");
        }
        assert!(!allowed("atlas", &post, "/index/x") && !allowed("atlas", &get, "/labels"));
        assert!(
            allowed("reel", &get, "/meta/movie/tt1.json") && !allowed("reel", &post, "/meta/movie/tt1.json")
        );
        for path in
            ["/configure", "/play/x.mp4", "/hls/x.m3u8", "/m/n/blob", "/sources/abc.json", "/crop", "/direct"]
        {
            assert!(!allowed("reel", &get, path), "{path}");
        }
        assert!(allowed("subtitles", &get, "/subtitle/42.srt"));
        for path in ["/configure", "/subtitles/movie/tt1.json", "/subtitlex/1.srt"] {
            assert!(!allowed("subtitles", &get, path), "{path}");
        }
        assert!(!allowed("remux", &get, "/subtitle/x"), "only the four addons have a guest allowlist");
        assert!(allowed("den", &get, "/stream/movie/tt1.json"));
        assert!(!allowed("den", &post, "/stream/movie/tt1.json"));
        assert!(!allowed("den", &get, "/play/ticket"));
        assert!(allowed("den", &get, "/playback/capabilities"));
        assert!(allowed("den", &post, "/playback/sessions"));
        assert!(allowed("den", &post, "/playback/sessions/session_opaque/renew"));
        assert!(allowed("den", &put, "/playback/sessions/session_opaque/tracks"));
        assert!(!allowed("den", &post, "/playback/sessions/session_opaque/tracks"));
        for operation in ["addons", "catalog", "metadata", "sources", "subtitles"] {
            assert!(allowed("den", &post, &format!("/read/{operation}")), "{operation}");
            assert!(!allowed("den", &get, &format!("/read/{operation}")), "{operation}");
        }
        for operation in ["settings", "events"] {
            assert!(allowed("den", &post, &format!("/activity/{operation}")), "{operation}");
            assert!(!allowed("den", &get, &format!("/activity/{operation}")), "{operation}");
        }
        assert!(!allowed("den", &get, "/activity/capabilities"));
        assert!(allowed("den", &get, "/jobs"));
        assert!(allowed("den", &post, "/jobs"));
        assert!(allowed("den", &post, "/jobs/targets/resolve"));
        assert!(!allowed("den", &get, "/jobs/targets/resolve"));
        assert!(allowed("den", &get, "/jobs/commands/cmd_1"));
        assert!(!allowed("den", &post, "/jobs/commands/cmd_1"));
        assert!(allowed("den", &get, "/jobs/requests/req_1"));
        assert!(allowed("den", &get, "/jobs/jobs/job_1"));
        assert!(!allowed("den", &get, "/jobs/jobs/.."));
        assert!(!allowed("den", &post, "/activity/capabilities"));
        assert!(!allowed("den", &post, "/activity/unknown"));
        assert!(!allowed("den", &post, "/read/configure"));
        assert!(!allowed("den", &options, "/playback"));
        assert!(!allowed("den", &options, "/validate"));
        assert!(!allowed("den", &post, "/migrate"), "a guest never exchanges the host's configs");
    }

    #[test]
    fn a_manifest_loses_the_install_id_and_the_debrid_name() {
        let mut manifest = json!({
            "id": "com.den.scout",
            "denInstallId": "abc",
            "description": "Streams via TorBox and Real-Debrid",
            "config": [{ "options": ["realdebrid", "keep"], "nested": { "denInstallId": "x" } }],
        });
        strip_manifest(&mut manifest);
        assert_eq!(
            manifest,
            json!({
                "id": "com.den.scout",
                "description": "Streams via debrid and debrid",
                "config": [{ "options": ["debrid", "keep"], "nested": {} }],
            })
        );
    }

    /// The rule `strip_manifest` replaced: the install id, and the listed debrid names.
    fn listed_strip(value: &mut Value) {
        match value {
            Value::Object(map) => {
                map.remove("denInstallId");
                map.values_mut().for_each(listed_strip);
            }
            Value::Array(items) => items.iter_mut().for_each(listed_strip),
            Value::String(text) => *text = scrub_text(text),
            _ => {}
        }
    }

    /// A sealed segment's shape: `0x01`, then an ephemeral key and a box.
    fn sealed_segment() -> String {
        b64url(&[[1u8].as_slice(), &[7u8; 80]].concat())
    }

    /// Manifests as the addons serve them today, and what the relay hands `strip_manifest`.
    fn manifests_today() -> Vec<Value> {
        let hearth = |configured: bool| {
            let mut manifest = json!({
                "id": "com.den.hearth", "version": "1.2.3", "name": "Den Hearth",
                "description": if configured { "Den: streams, subtitles, trailers from your own node." }
                    else { "Den's self-hosted node: streams through your debrid account, subtitles and trailers — configure to choose which." },
                "resources": [{ "name": "stream", "types": ["movie", "series"], "idPrefixes": ["tt"] }],
                "types": ["movie", "series"], "idPrefixes": ["tt", "tmdb:"], "catalogs": [],
                "behaviorHints": { "configurable": true, "configurationRequired": !configured },
                "denAttribution": [{ "text": "Subtitles from OpenSubtitles.com.", "link": "OpenSubtitles.com",
                    "url": "https://www.opensubtitles.com" }],
            });
            if configured {
                manifest["denInstallId"] = json!("s6fLT-p0FJKZgbkp3iEs2w");
            }
            manifest
        };
        vec![
            hearth(true),
            hearth(false),
            json!({ "id": "com.den.reel", "name": "Den Reel", "resources": ["meta"], "catalogs": [],
                "description": "Direct-URL trailers (TMDB/KinoCheck → yt-dlp service) for inline playback.",
                "behaviorHints": { "configurable": true }, "denInstallId": "abc" }),
            json!({ "id": "com.den.subtitles", "name": "Den Subtitles", "resources": ["subtitles"],
                "description": "Self-hosted subtitles for Den — configure with your OpenSubtitles key (AI translation optional).",
                "behaviorHints": { "configurable": true, "configurationRequired": true } }),
            json!({ "id": "com.den.scout", "denInstallId": "abc", "description": "Streams via TorBox and Real-Debrid",
                "config": [{ "options": ["realdebrid", "keep"], "nested": { "denInstallId": "x" } }] }),
            json!({ "id": "x", "description": "via debrid",
                "stremioAddonsConfig": "http://192.0.2.1/~0123abcd/manifest.json" }),
        ]
    }

    /// Today's manifests come out exactly as the listed rule left them, and on anything the credential rule also
    /// strips, it leaves nothing the listed rule would still take.
    #[test]
    fn the_credential_rule_strips_everything_the_list_did_and_changes_nothing_else() {
        for manifest in manifests_today() {
            let (mut listed, mut now) = (manifest.clone(), manifest.clone());
            listed_strip(&mut listed);
            strip_manifest(&mut now);
            assert_eq!(now, listed, "a manifest of today is unchanged: {manifest}");
        }
        let sealed = sealed_segment();
        let plain =
            b64url(br#"{"iid":"s6fLT-p0FJKZgbkp3iEs2w","scout":{"debrid":[{"service":"x","token":"t"}]}}"#);
        let carrying = json!({
            "id": "com.example", "denInstallId": "abc", "iid": "s6fLT-p0FJKZgbkp3iEs2w",
            "description": "Streams via Premiumize",
            "debrid": [{ "service": "somenewdebrid", "token": "t" }],
            "subs": { "osKey": "os", "apiKey": "llm", "provider": "openai" },
            "account": { "email": "a@example.com" }, "client_secret": "s", "Password": "p", "refresh-token": "r",
            "links": [format!("https://node.example/den/{sealed}/manifest.json"), format!("{plain} and more")],
        });
        let (mut listed, mut now) = (carrying.clone(), carrying.clone());
        listed_strip(&mut listed);
        strip_manifest(&mut now);
        assert_eq!(
            now,
            json!({
                "id": "com.example", "description": "Streams via debrid", "subs": { "provider": "openai" },
                "links": ["https://node.example/den/~/manifest.json", "~ and more"],
            })
        );
        let mut again = now.clone();
        listed_strip(&mut again);
        assert_eq!(again, now, "nothing the list strips is left");
        assert_ne!(listed, now, "and it strips more than the list did");
    }

    #[test]
    fn only_a_config_segment_is_taken_from_text() {
        assert!(config_segment(&sealed_segment()));
        assert!(config_segment(&b64url(br#"{"scout":{}}"#)));
        assert!(!config_segment(&b64url(&[1u8; 20])), "too short to be a sealed box");
        assert!(!config_segment("c2NvdXQtY29uZmlnLXNlZ21lbnQ"), "base64url of text that is no config");
        assert!(!config_segment("s6fLT-p0FJKZgbkp3iEs2w"));
        let prose =
            "Den's self-hosted node: streams through your debrid account — configure to choose which.";
        assert_eq!(strip_segments(prose), prose);
        for key in [
            "configurable",
            "configurationRequired",
            "idPrefixes",
            "denAttribution",
            "resources",
            "behaviorHints",
        ] {
            assert!(!credential_key(key), "{key} is a manifest's own");
        }
    }

    #[test]
    fn a_source_address_is_capped_and_forgotten() {
        let grants = Grants::default();
        let addr = |n: u8| IpAddr::from([203, 0, 113, n]);
        for n in 0..MAX_SOURCES as u8 {
            assert!(grants.allow_source("g", addr(n), 0));
        }
        assert!(!grants.allow_source("g", addr(99), 1), "a fifth address is refused");
        assert!(grants.allow_source("g", addr(0), 1), "a known one is not");
        assert!(grants.allow_source("other", addr(99), 1), "another grant has its own");
        assert!(grants.allow_source("g", addr(99), SOURCE_TTL_MS + 10), "old sources lapse");
        grants.forget("g");
        assert!(grants.allow_source("g", addr(50), 2));
    }

    #[tokio::test]
    async fn the_host_api_takes_a_proof_for_the_library_in_the_path() {
        let h = harness().await;
        let path = format!("/lib/{LIB}/grants");
        let anon = h.send("GET", &path, None, &[]).await;
        assert_eq!(anon.status(), StatusCode::FORBIDDEN);
        let wrong = h.send("GET", &path, None, &[("x-den-library-member", &format!("{LIB}:nope"))]).await;
        assert_eq!(wrong.status(), StatusCode::FORBIDDEN);
        // A member of another library here is not this host.
        let other = "fedcba9876543210fedcba9876543210";
        let body = json!({ "writes": [{ "k": "aaaaaaaaaaaaaaaa", "base": 0, "v": "c1" }] }).to_string();
        h.send("POST", &format!("/lib/{other}/batch"), Some(body), &[("x-den-library-token", "other-token")])
            .await;
        let stranger =
            h.send("GET", &path, None, &[("x-den-library-member", &format!("{other}:other-token"))]).await;
        assert_eq!(stranger.status(), StatusCode::FORBIDDEN);
        assert_eq!(host_call(&h, "GET", "", None).await, (StatusCode::OK, json!({ "grants": [] })));
        assert_eq!(h.send("PATCH", &path, None, &[]).await.status(), StatusCode::METHOD_NOT_ALLOWED);
    }

    #[tokio::test]
    async fn a_created_grant_is_listed_without_a_secret_and_stored_only_as_hashes() {
        let h = harness().await;
        let (status, made) =
            host_call(&h, "POST", "", Some(invite(json!({ "accessDays": 7, "devices": 2 })))).await;
        assert_eq!(status, StatusCode::CREATED);
        let (gid, code) = (made["gid"].as_str().unwrap(), made["code"].as_str().unwrap());
        assert_eq!(gid.len(), 8);
        assert!(code.starts_with(&format!("{gid}.")) && code.len() == 8 + 1 + 22, "{code}");
        let grant = &made["grant"];
        assert_eq!(grant["status"], "invited");
        assert_eq!(grant["addons"], json!(["scout", "atlas"]));
        assert_eq!(grant["codeExpiresAt"], 1_000_000 + 14 * DAY_MS);
        assert_eq!((grant["accessDays"].clone(), grant["expiresAt"].clone()), (json!(7), Value::Null));
        assert_eq!((grant["devices"].clone(), grant["deviceCount"].clone()), (json!(2), json!(0)));

        let listed = host_call(&h, "GET", "", None).await.1;
        assert_eq!(listed["grants"][0]["gid"], gid);
        let text = listed.to_string();
        for secret in [SCOUT, ATLAS, code] {
            assert!(!text.contains(secret), "the list leaked {secret}");
        }

        assert_eq!(redeem_with(&h, code, SECRET).await.0, StatusCode::OK);
        let stored = String::from_utf8(h.state.store.get(NS, &key(gid)).await.unwrap().unwrap()).unwrap();
        assert!(!stored.contains(code) && !stored.contains(SECRET), "a secret was written down");
        assert!(stored.contains(&sha(SECRET.as_bytes())) && stored.contains(&sha(code.as_bytes())));
        assert!(stored.contains(SCOUT), "the escrow is the one thing kept in the clear");
    }

    #[tokio::test]
    async fn an_unlimited_grant_admits_more_than_five_devices_and_stays_unlimited() {
        let h = harness().await;
        let (gid, code) = invited(&h, json!({})).await;
        assert_eq!(redeem_with(&h, &code, SECRET).await.0, StatusCode::OK);
        let (status, updated) =
            host_call(&h, "PUT", &format!("/{gid}"), Some(json!({ "devices": null }))).await;
        assert_eq!((status, updated["grant"]["devices"].clone()), (StatusCode::OK, Value::Null));

        for index in 1..6 {
            let secret = format!("unlimited-device-secret-{index}");
            assert_eq!(redeem_with(&h, &code, &secret).await.0, StatusCode::OK, "device {index}");
        }

        let listed = host_call(&h, "GET", "", None).await.1["grants"][0].clone();
        assert_eq!((listed["devices"].clone(), listed["deviceCount"].clone()), (Value::Null, json!(6)));

        let (_, made) = host_call(&h, "POST", &format!("/{gid}/code"), None).await;
        assert_eq!(
            (made["devicesRaised"].clone(), made["grant"]["devices"].clone()),
            (json!(false), Value::Null),
            "a new link does not turn unlimited back into a finite limit"
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_grants_directory_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir();
        crate::store::Store::open(&dir, 1 << 20).unwrap();
        let mode = std::fs::metadata(dir.join("grants")).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
    }

    #[tokio::test]
    async fn an_invite_is_validated() {
        let h = harness().await;
        let base = invite(json!({}));
        let with = |field: &str, value: Value| {
            let mut body = base.clone();
            body[field] = value;
            body
        };
        let too_long = "n".repeat(61);
        let bad = [
            with("name", json!("")),
            with("name", json!(too_long)),
            with("name", json!("a\nb")),
            with("name", json!(5)),
            with("name", json!("Sam\u{202E}")),
            with("name", json!("Sa\u{200B}m")),
            with("addons", json!([])),
            with("addons", json!(["scout", "remux"])),
            with("addons", json!(["scout", "atlas", "reel"])),
            with("installs", json!({ "scout": SCOUT })),
            with("installs", json!({ "scout": "http://192.168.1.2:8080/abc", "atlas": ATLAS })),
            with("installs", json!({ "scout": "a/b", "atlas": ATLAS })),
            with("installs", json!({ "scout": "a:b", "atlas": ATLAS })),
            with("installs", json!({ "scout": "~abc", "atlas": ATLAS })),
            with("installs", json!({ "scout": "a.b", "atlas": ATLAS })),
            with("installs", json!({ "scout": "a b", "atlas": ATLAS })),
            with("installs", json!({ "scout": "a".repeat(2049), "atlas": ATLAS })),
            with("installs", json!({ "scout": "a", "atlas": ATLAS })),
            with("installs", json!({ "scout": format!("{SCOUT}="), "atlas": ATLAS })),
            with("installs", json!({ "scout": SCOUT, "atlas": ATLAS, "remux": SCOUT })),
            with("devices", json!(0)),
            with("devices", json!(6)),
            with("accessDays", json!(0)),
            with("accessDays", json!(366)),
            with("accessUntil", json!(5)),
            with("codeExpiresAt", json!(5)),
            with("codeExpiresAt", json!(1_000_000 + 91 * DAY_MS)),
            {
                let mut both = with("accessDays", json!(3));
                both["accessUntil"] = json!(1_000_000 + 5 * DAY_MS);
                both
            },
            json!([]),
        ];
        for body in bad {
            assert_eq!(
                host_call(&h, "POST", "", Some(body.clone())).await.0,
                StatusCode::BAD_REQUEST,
                "{body}"
            );
        }
        let fine = with("accessUntil", json!(1_000_000 + 5 * DAY_MS));
        assert_eq!(host_call(&h, "POST", "", Some(fine)).await.0, StatusCode::CREATED);
    }

    #[tokio::test]
    async fn only_ten_grants_may_be_live_and_a_revoked_one_makes_room() {
        let h = harness().await;
        let mut first = String::new();
        for i in 0..MAX_LIVE {
            let (gid, _) = invited(&h, json!({ "name": format!("g{i}") })).await;
            if i == 0 {
                first = gid;
            }
        }
        let (status, refused) = host_call(&h, "POST", "", Some(invite(json!({})))).await;
        assert_eq!((status, refused), (StatusCode::CONFLICT, json!({ "error": "too_many_grants" })));
        assert_eq!(host_call(&h, "DELETE", &format!("/{first}"), None).await.0, StatusCode::NO_CONTENT);
        assert_eq!(host_call(&h, "POST", "", Some(invite(json!({})))).await.0, StatusCode::CREATED);
    }

    #[tokio::test]
    async fn a_grant_that_is_not_this_hosts_is_not_found() {
        let h = harness().await;
        assert_eq!(host_call(&h, "PUT", "/deadbeef", Some(json!({}))).await.0, StatusCode::NOT_FOUND);
        assert_eq!(host_call(&h, "DELETE", "/deadbeef", None).await.0, StatusCode::NOT_FOUND);
        // Another host's.
        let (gid, _) = invited(&h, json!({})).await;
        let mut stored: Record = load(&h.state, &gid).await.unwrap().unwrap();
        stored.host = "fedcba9876543210fedcba9876543210".into();
        save(&h.state, &stored).await.unwrap();
        assert_eq!(
            host_call(&h, "PUT", &format!("/{gid}"), Some(json!({ "name": "x" }))).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(host_call(&h, "DELETE", &format!("/{gid}"), None).await.0, StatusCode::NOT_FOUND);
        assert_eq!(host_call(&h, "GET", "", None).await.1["grants"], json!([]));
    }

    #[tokio::test]
    async fn a_code_redeems_for_a_device_and_every_failure_looks_alike() {
        let h = harness().await;
        let (gid, code) = invited(&h, json!({ "accessDays": 7 })).await;
        let invalid = (StatusCode::NOT_FOUND, json!({ "error": "invalid_code" }));
        let hash = b64url(&Sha256::digest(SECRET.as_bytes()));

        for body in [
            json!({ "code": format!("{gid}.{}", "A".repeat(22)), "secretHash": hash }),
            json!({ "code": "deadbeef.AAAAAAAAAAAAAAAAAAAAAA", "secretHash": hash }),
            json!({ "code": code, "secretHash": "short" }),
            json!({ "code": code }),
            json!({ "code": "nonsense", "secretHash": hash }),
            json!({ "code": 5, "secretHash": hash }),
            json!("text"),
        ] {
            assert_eq!(h.call("POST", "/grant/redeem", Some(body.clone())).await, invalid, "{body}");
        }
        assert_eq!(h.call("GET", "/grant/redeem", None).await.0, StatusCode::METHOD_NOT_ALLOWED);

        h.advance(1_000);
        let (status, got) = redeem_with(&h, &code, SECRET).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            got,
            json!({
                "gid": gid,
                "name": "Sam",
                "addons": ["scout", "atlas"],
                "overrides": [],
                "expiresAt": 1_001_000 + 7 * DAY_MS,
                "supersedes": [],
            })
        );

        // A lost answer is retried with the same hash, and nothing moves.
        h.advance(60_000);
        assert_eq!(redeem_with(&h, &code, SECRET).await, (StatusCode::OK, got.clone()));
        let listed = host_call(&h, "GET", "", None).await.1["grants"][0].clone();
        assert_eq!((listed["deviceCount"].clone(), listed["status"].clone()), (json!(1), json!("active")));
        assert_eq!(listed["redeemedAt"], 1_001_000);

        // One device by default: another secret is turned away, indistinguishably.
        assert_eq!(redeem_with(&h, &code, SECRET2).await, invalid);
    }

    /// A redeem that cannot be written is the store's failure, not the code's: it is answered as one (507 for a full
    /// store), so the guest is not told a good code is wrong, and the code still works once the store does.
    #[tokio::test]
    async fn a_redeem_the_store_cannot_keep_is_not_an_invalid_code() {
        let h = harness().await;
        let (_, code) = invited(&h, json!({})).await;
        let full = Harness::in_dir_with(h.dir.clone(), |s| {
            s.store = crate::store::Store::open(&h.dir, 1).unwrap();
            s.new_libraries = crate::library::NewLibraries::Members;
        });
        let (status, body) = redeem_with(&full, &code, SECRET).await;
        assert_eq!((status, body), (StatusCode::INSUFFICIENT_STORAGE, json!({ "error": "storage_full" })));
        assert_eq!(redeem_with(&h, &code, SECRET).await.0, StatusCode::OK);
    }

    #[tokio::test]
    async fn the_access_clock_starts_at_the_first_redeem_only() {
        let h = harness().await;
        let (_, code) = invited(&h, json!({ "accessDays": 2, "devices": 2 })).await;
        let (_, first) = redeem_with(&h, &code, SECRET).await;
        h.advance(DAY_MS);
        let (_, second) = redeem_with(&h, &code, SECRET2).await;
        assert_eq!(first["expiresAt"], second["expiresAt"], "a second device does not restart the trial");
        assert_eq!(first["expiresAt"], 1_000_000 + 2 * DAY_MS);
    }

    #[tokio::test]
    async fn a_lapsed_code_a_lapsed_grant_and_a_revoked_one_all_refuse_a_redeem() {
        let h = harness().await;
        let invalid = (StatusCode::NOT_FOUND, json!({ "error": "invalid_code" }));

        let (_, lapsing) = invited(&h, json!({ "codeExpiresAt": 1_000_000 + DAY_MS })).await;
        h.advance(DAY_MS);
        assert_eq!(redeem_with(&h, &lapsing, SECRET).await, invalid, "redeem by has passed");
        let listed = host_call(&h, "GET", "", None).await.1;
        assert_eq!(listed["grants"][0]["status"], "expired", "an invited grant past its code reads expired");

        let (gid, revoked) = invited(&h, json!({ "name": "Rev" })).await;
        assert_eq!(host_call(&h, "DELETE", &format!("/{gid}"), None).await.0, StatusCode::NO_CONTENT);
        assert_eq!(redeem_with(&h, &revoked, SECRET).await, invalid);

        let (_, trial) = invited(&h, json!({ "name": "Trial", "accessDays": 1 })).await;
        assert_eq!(redeem_with(&h, &trial, SECRET).await.0, StatusCode::OK);
        h.advance(DAY_MS);
        assert_eq!(redeem_with(&h, &trial, SECRET).await, invalid, "even the same device, once access ended");
    }

    #[tokio::test]
    async fn a_redeem_is_throttled_per_address() {
        let h = harness().await;
        let (_, code) = invited(&h, json!({})).await;
        for _ in 0..REDEEM_PER_WINDOW {
            assert_eq!(
                redeem_with(&h, "deadbeef.AAAAAAAAAAAAAAAAAAAAAA", SECRET).await.0,
                StatusCode::NOT_FOUND
            );
        }
        let refused = redeem_with(&h, &code, SECRET).await.0;
        assert_eq!(refused, StatusCode::TOO_MANY_REQUESTS);
        h.advance(61_000);
        assert_eq!(redeem_with(&h, &code, SECRET).await.0, StatusCode::OK);
    }

    #[tokio::test]
    async fn addons_are_offered_to_a_live_guest_and_expiry_is_said_only_to_the_secret_holder() {
        let h = harness().await;
        let (gid, header) = redeemed(&h, json!({ "accessDays": 3 })).await;
        let (status, got) = {
            let resp = h.send("GET", "/grant/addons", None, &grant_headers(&header)).await;
            (resp.status(), body_json(resp).await)
        };
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            got,
            json!({ "gid": gid, "name": "Sam", "expiresAt": 1_000_000 + 3 * DAY_MS,
                    "addons": { "scout": format!("/scout/~{gid}"), "atlas": format!("/atlas/~{gid}") },
                    "overrides": [] })
        );

        let wrong = format!("{gid}:not-the-secret");
        for header in [wrong.as_str(), "garbage", "", "deadbeef:x"] {
            let resp = h.send("GET", "/grant/addons", None, &grant_headers(header)).await;
            assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{header:?}");
        }
        assert_eq!(h.send("GET", "/grant/addons", None, &[]).await.status(), StatusCode::NOT_FOUND);

        h.advance(3 * DAY_MS);
        let expired = h.send("GET", "/grant/addons", None, &grant_headers(&header)).await;
        assert_eq!(expired.status(), StatusCode::GONE);
        assert_eq!(
            body_json(expired).await,
            json!({ "error": "grant_expired", "expiredAt": 1_000_000 + 3 * DAY_MS })
        );
        let stranger = h.send("GET", "/grant/addons", None, &grant_headers(&wrong)).await;
        assert_eq!(stranger.status(), StatusCode::NOT_FOUND, "no expiry for a wrong secret");
    }

    #[tokio::test]
    async fn a_migrated_host_hearth_is_offered_only_as_the_stable_guest_facade() {
        let mut h = harness().await;
        Arc::get_mut(&mut h.state).unwrap().den_playback_enabled = true;
        let host_hearth = "H".repeat(64);
        let (gid, header) =
            redeemed(&h, json!({ "addons": ["den"], "installs": { "den": host_hearth } })).await;
        let listed = body_json(h.send("GET", "/grant/addons", None, &grant_headers(&header)).await).await;
        assert_eq!(listed["addons"], json!({ "den": format!("/den/~{gid}") }));
        assert!(!listed.to_string().contains(&"H".repeat(16)), "the escrowed bearer was exposed");
    }

    #[tokio::test]
    async fn an_unshared_hearth_install_never_advertises_a_dead_guest_facade() {
        let mut h = harness().await;
        Arc::get_mut(&mut h.state).unwrap().den_playback_enabled = true;
        let (gid, header) =
            redeemed(&h, json!({ "addons": ["den"], "installs": { "den": "H".repeat(64) } })).await;
        let mut malformed = load(&h.state, &gid).await.unwrap().unwrap();
        malformed.addons.clear();
        save(&h.state, &malformed).await.unwrap();

        let listed = body_json(h.send("GET", "/grant/addons", None, &grant_headers(&header)).await).await;
        assert_eq!(listed["addons"], json!({}));
        let redeemed = body_json(redeemed_reply(&malformed, true)).await;
        assert_eq!(redeemed["addons"], json!([]));
    }

    #[tokio::test]
    async fn last_use_is_kept_in_memory_and_shown_to_the_host() {
        let h = harness().await;
        let (gid, header) = redeemed(&h, json!({})).await;
        assert_eq!(host_call(&h, "GET", "", None).await.1["grants"][0]["lastUsedAt"], Value::Null);
        h.advance(5_000);
        h.send("GET", "/grant/addons", None, &grant_headers(&header)).await;
        assert_eq!(host_call(&h, "GET", "", None).await.1["grants"][0]["lastUsedAt"], 1_005_000);
        let stored = String::from_utf8(h.state.store.get(NS, &key(&gid)).await.unwrap().unwrap()).unwrap();
        assert!(!stored.contains("1005000"), "a call must not write the record");
    }

    #[tokio::test]
    async fn leaving_revokes_and_the_host_sees_it() {
        let h = harness().await;
        let (gid, header) = redeemed(&h, json!({})).await;
        let other = h.send("DELETE", "/grant/deadbeef", None, &grant_headers(&header)).await;
        assert_eq!(other.status(), StatusCode::NOT_FOUND, "the header must be for this grant");
        assert_eq!(
            h.send("DELETE", &format!("/grant/{gid}"), None, &[]).await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            h.send("DELETE", &format!("/grant/{gid}"), None, &grant_headers(&header)).await.status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            h.send("GET", "/grant/addons", None, &grant_headers(&header)).await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(host_call(&h, "GET", "", None).await.1["grants"][0]["status"], "revoked");
        assert_eq!(
            h.send("POST", &format!("/grant/{gid}"), None, &[]).await.status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
    }

    #[tokio::test]
    async fn extending_a_redeemed_grant_recomputes_its_end() {
        let h = harness().await;
        let (gid, header) = redeemed(&h, json!({ "accessDays": 1 })).await;
        h.advance(DAY_MS);
        assert_eq!(
            h.send("GET", "/grant/addons", None, &grant_headers(&header)).await.status(),
            StatusCode::GONE
        );
        assert_eq!(host_call(&h, "GET", "", None).await.1["grants"][0]["status"], "expired");

        let (status, got) =
            host_call(&h, "PUT", &format!("/{gid}"), Some(json!({ "accessDays": 30, "name": "  Samuel " })))
                .await;
        assert_eq!(status, StatusCode::OK, "{got}");
        assert_eq!(got["grant"]["status"], "active");
        assert_eq!(got["grant"]["name"], "Samuel");
        assert_eq!(got["grant"]["expiresAt"], 1_000_000 + 30 * DAY_MS, "counted from the first redeem");
        assert_eq!(
            h.send("GET", "/grant/addons", None, &grant_headers(&header)).await.status(),
            StatusCode::OK
        );

        let until = 1_000_000 + 40 * DAY_MS;
        let (_, got) = host_call(&h, "PUT", &format!("/{gid}"), Some(json!({ "accessUntil": until }))).await;
        assert_eq!(
            (got["grant"]["expiresAt"].clone(), got["grant"]["accessDays"].clone()),
            (json!(until), Value::Null)
        );
        let (_, got) = host_call(&h, "PUT", &format!("/{gid}"), Some(json!({ "accessUntil": null }))).await;
        assert_eq!(got["grant"]["expiresAt"], Value::Null, "cleared: it never expires");

        let (_, got) = host_call(&h, "PUT", &format!("/{gid}"), Some(json!({ "addons": ["scout"] }))).await;
        assert_eq!(got["grant"]["addons"], json!(["scout"]));
        assert_eq!(
            host_call(&h, "PUT", &format!("/{gid}"), Some(json!({ "addons": ["scout", "reel"] }))).await.0,
            StatusCode::BAD_REQUEST,
            "reel has no install"
        );
        let (status, _) = host_call(
            &h,
            "PUT",
            &format!("/{gid}"),
            Some(json!({ "addons": ["scout", "reel"], "installs": { "reel": REEL } })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn a_grant_lends_the_kinds_the_relay_table_names() {
        const HEARTH: &str = "aGVhcnRoLWNvbmZpZy1zZWdtZW50";
        let every = json!({
            "addons": ["den", "scout", "atlas", "reel", "subtitles"],
            "installs": { "den": HEARTH, "scout": SCOUT, "atlas": ATLAS, "reel": REEL, "subtitles": SUBS },
        });

        // A table naming every kind, as a full deployment's does: all five lent, as before the table decided.
        let h = harness().await;
        let (_, made) = host_call(&h, "POST", "", Some(invite(every.clone()))).await;
        assert_eq!(made["grant"]["addons"], json!(["den", "scout", "atlas", "reel", "subtitles"]));

        // A deployment with no reel: the grant lends the rest, and keeps no reel install for a path with nowhere to go.
        let h = members_only(Harness::in_dir_with(temp_dir(), |s| {
            s.relays = crate::parse_relays(&EVERY_RELAY.replace("/reel=http://127.0.0.1:9,", ""));
        }))
        .await;
        let (status, made) = host_call(&h, "POST", "", Some(invite(every))).await;
        assert_eq!(status, StatusCode::CREATED, "{made}");
        assert_eq!(made["grant"]["addons"], json!(["den", "scout", "atlas", "subtitles"]));
        let gid = made["gid"].as_str().unwrap();
        assert!(!load(&h.state, gid).await.unwrap().unwrap().installs.contains_key("reel"));

        // A kind no grant knows is still refused, relay or not.
        let (status, _) = host_call(&h, "POST", "", Some(invite(json!({ "addons": ["remux"] })))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn the_host_is_told_what_each_grant_escrows_as_its_page_hashes_it() {
        let h = harness().await;
        // In whatever order the page sent them, the hash is over `ADDONS` order: `hashInstalls` in grants.ts gives
        // these values for the same installs (grants.test.ts pins them too).
        const HEARTH: &str = "aGVhcnRoLWNvbmZpZy1zZWdtZW50";
        const BOTH: &str = "860a0214443eac87094d5bdfe9f2450122c20bbe6be87422790a0d5b83ebe083";
        const HEARTH_ONLY: &str = "488e31d1ec1627a26ddef8a143f07455c5a67475efec7117f462ee72c9359a16";
        let lent = json!({ "addons": ["atlas", "den"], "installs": { "atlas": ATLAS, "den": HEARTH } });
        let (gid, _) = invited(&h, lent).await;
        let listed = host_call(&h, "GET", "", None).await.1["grants"][0].clone();
        assert_eq!(listed["escrow"], BOTH);

        // A rewrite moves it with the escrow, and an addon no longer lent drops out of it.
        let (_, got) = host_call(&h, "PUT", &format!("/{gid}"), Some(json!({ "addons": ["den"] }))).await;
        assert_eq!(got["grant"]["escrow"], HEARTH_ONLY);
    }

    #[tokio::test]
    async fn a_new_link_replaces_the_code_and_keeps_the_guest_and_the_devices_they_have() {
        let h = harness().await;
        let invalid = (StatusCode::NOT_FOUND, json!({ "error": "invalid_code" }));
        let (gid, old) = invited(&h, json!({ "devices": 2, "accessDays": 30 })).await;
        assert_eq!(redeem_with(&h, &old, SECRET).await.0, StatusCode::OK);
        record_start(&h.state, &gid).await;
        let before = host_call(&h, "GET", "", None).await.1["grants"][0].clone();

        h.advance(1000);
        let path = format!("/{gid}/code");
        let (status, made) = host_call(&h, "POST", &path, None).await;
        assert_eq!(status, StatusCode::OK, "{made}");
        let code = made["code"].as_str().unwrap().to_owned();
        assert_ne!(code, old);
        assert_eq!(made["devicesRaised"], false, "a slot was free");
        assert_eq!(made["grant"]["codeExpiresAt"], 1_000_000 + 1000 + CODE_DEFAULT_MS);

        assert_eq!(redeem_with(&h, &old, SECRET2).await, invalid, "the old link is dead");
        assert_eq!(redeem_with(&h, &old, SECRET).await, invalid, "even for a device that used it");
        assert_eq!(redeem_with(&h, &code, SECRET2).await.0, StatusCode::OK, "the new one is a new device");
        let first = format!("{gid}:{SECRET}");
        assert_eq!(
            h.send("GET", "/grant/addons", None, &grant_headers(&first)).await.status(),
            StatusCode::OK,
            "the device that was already in keeps working"
        );

        let after = host_call(&h, "GET", "", None).await.1["grants"][0].clone();
        for field in
            ["gid", "name", "addons", "createdAt", "accessDays", "expiresAt", "devices", "playsTotal"]
        {
            assert_eq!(after[field], before[field], "{field}");
        }
        assert_eq!(after["deviceCount"], 2);
    }

    #[tokio::test]
    async fn a_new_link_for_a_full_grant_adds_one_slot_until_the_cap() {
        let h = harness().await;
        let (gid, code) = invited(&h, json!({})).await;
        assert_eq!(redeem_with(&h, &code, SECRET).await.0, StatusCode::OK);
        let path = format!("/{gid}/code");

        let (_, made) = host_call(&h, "POST", &path, Some(json!({}))).await;
        assert_eq!(
            (made["devicesRaised"].clone(), made["grant"]["devices"].clone()),
            (json!(true), json!(2))
        );
        assert_eq!(redeem_with(&h, made["code"].as_str().unwrap(), SECRET2).await.0, StatusCode::OK);

        for expect in 3..=5 {
            let (_, made) = host_call(&h, "POST", &path, None).await;
            assert_eq!(made["grant"]["devices"], expect);
            let secret = format!("a-device-secret-number-{expect}-of-43-chars-00000");
            assert_eq!(redeem_with(&h, made["code"].as_str().unwrap(), &secret).await.0, StatusCode::OK);
        }
        let kept = host_call(&h, "GET", "", None).await.1["grants"][0].clone();
        let (status, refused) = host_call(&h, "POST", &path, None).await;
        assert_eq!((status, refused), (StatusCode::CONFLICT, json!({ "error": "devices_full" })));
        assert_eq!(host_call(&h, "GET", "", None).await.1["grants"][0], kept, "a refusal changes nothing");
    }

    #[tokio::test]
    async fn a_new_link_renews_a_lapsed_code_and_takes_an_expiry_but_not_for_ended_access() {
        let h = harness().await;
        let (gid, lapsing) = invited(&h, json!({ "codeExpiresAt": 1_000_000 + DAY_MS })).await;
        h.advance(DAY_MS);
        assert_eq!(redeem_with(&h, &lapsing, SECRET).await.0, StatusCode::NOT_FOUND);
        let path = format!("/{gid}/code");
        let until = 1_000_000 + DAY_MS + 3 * DAY_MS;
        let (status, made) = host_call(&h, "POST", &path, Some(json!({ "codeExpiresAt": until }))).await;
        assert_eq!(
            (status, made["grant"]["codeExpiresAt"].clone(), made["devicesRaised"].clone()),
            (StatusCode::OK, json!(until), json!(false))
        );
        assert_eq!(made["grant"]["status"], "invited");
        assert_eq!(redeem_with(&h, made["code"].as_str().unwrap(), SECRET).await.0, StatusCode::OK);

        for bad in
            [json!({ "codeExpiresAt": 5 }), json!({ "codeExpiresAt": 1_000_000 + 400 * DAY_MS }), json!([])]
        {
            assert_eq!(host_call(&h, "POST", &path, Some(bad)).await.0, StatusCode::BAD_REQUEST);
        }

        let (trial, _) = redeemed(&h, json!({ "name": "Trial", "accessDays": 1 })).await;
        h.advance(DAY_MS);
        assert_eq!(
            host_call(&h, "POST", &format!("/{trial}/code"), None).await,
            (StatusCode::CONFLICT, json!({ "error": "access_ended" })),
            "extend the access first, as the PUT does"
        );
        assert_eq!(
            host_call(&h, "PUT", &format!("/{trial}"), Some(json!({ "accessDays": 30 }))).await.0,
            StatusCode::OK
        );
        assert_eq!(host_call(&h, "POST", &format!("/{trial}/code"), None).await.0, StatusCode::OK);
    }

    #[tokio::test]
    async fn a_new_link_is_for_the_host_of_a_live_grant_only() {
        let h = harness().await;
        let (gid, _) = redeemed(&h, json!({})).await;
        let path = format!("/lib/{LIB}/grants/{gid}/code");
        let stranger =
            h.send("POST", &path, None, &[("x-den-library-member", &format!("{LIB}:wrong"))]).await;
        assert_eq!(stranger.status(), StatusCode::FORBIDDEN);
        assert_eq!(h.send("POST", &path, None, &[]).await.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            host_call(&h, "POST", "/deadbeef/code", None).await.0,
            StatusCode::NOT_FOUND,
            "not this host's grant"
        );
        assert_eq!(
            host_call(&h, "GET", &format!("/{gid}/code"), None).await.0,
            StatusCode::METHOD_NOT_ALLOWED
        );

        host_call(&h, "DELETE", &format!("/{gid}"), None).await;
        assert_eq!(host_call(&h, "POST", &format!("/{gid}/code"), None).await.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn a_new_link_has_a_label_and_is_throttled_with_the_other_host_calls() {
        assert_eq!(
            crate::handler::route_label(&format!("/lib/{LIB}/grants/deadbeef/code")),
            "/lib/:id/grants/:gid/code"
        );
        let h = harness().await;
        let (gid, _) = invited(&h, json!({ "devices": 5 })).await;
        let path = format!("/{gid}/code");
        let mut last = StatusCode::OK;
        for _ in 0..=HOST_PER_WINDOW {
            last = host_call(&h, "POST", &path, None).await.0;
        }
        assert_eq!(last, StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test]
    async fn a_revoked_grant_has_no_escrow_and_cannot_be_edited() {
        let mut h = harness().await;
        Arc::get_mut(&mut h.state).unwrap().den_playback_enabled = true;
        let (gid, credential) = redeemed(&h, json!({})).await;
        assert_eq!(
            h.send(
                "PUT",
                "/grant/den-install",
                Some(json!({ "install": SCOUT }).to_string()),
                &[(HEADER, credential.as_str()), ("content-type", "application/json")],
            )
            .await
            .status(),
            StatusCode::NO_CONTENT
        );
        host_call(&h, "DELETE", &format!("/{gid}"), None).await;
        let stored: Record = load(&h.state, &gid).await.unwrap().unwrap();
        assert!(stored.installs.is_empty() && stored.devices.is_empty() && stored.den_install.is_none());
        assert_eq!(
            host_call(&h, "PUT", &format!("/{gid}"), Some(json!({ "name": "x" }))).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            host_call(&h, "DELETE", &format!("/{gid}"), None).await.0,
            StatusCode::NO_CONTENT,
            "again is fine"
        );
    }

    /// A stand-in for an addon: answers with what `reply` says, and remembers what it was asked.
    type Seen = Arc<Mutex<Vec<(String, HeaderMap, String)>>>;

    async fn addon(reply: fn(&str) -> (StatusCode, &'static str, String)) -> (String, Seen) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen: Seen = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        let app = axum::Router::new().fallback(move |req: Request| {
            let log = Arc::clone(&log);
            async move {
                let path = req.uri().path_and_query().unwrap().as_str().to_owned();
                let headers = req.headers().clone();
                let body = axum::body::to_bytes(req.into_body(), 1 << 20).await.unwrap();
                log.lock().unwrap().push((
                    path.clone(),
                    headers,
                    String::from_utf8_lossy(&body).into_owned(),
                ));
                let (status, content_type, body) = reply(&path);
                let mut resp = Response::new(Body::from(body));
                *resp.status_mut() = status;
                resp.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
                resp
            }
        });
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (base, seen)
    }

    fn ok_json(_: &str) -> (StatusCode, &'static str, String) {
        (StatusCode::OK, "application/json", json!({ "metas": [] }).to_string())
    }

    fn direct_playback(path: &str) -> (StatusCode, &'static str, String) {
        let body = if path.contains("/subtitles/") {
            json!([{ "url": format!("https://den.example/den/{SCOUT}/subtitle.vtt") }])
        } else {
            json!({ "url": "https://flux.tb-cdn.io/x.m3u8" })
        };
        (StatusCode::OK, "application/json", body.to_string())
    }

    fn den_configure(_: &str) -> (StatusCode, &'static str, String) {
        (
            StatusCode::OK,
            "text/html; charset=utf-8",
            format!(
                "<!doctype html><script>const DEN_GUEST_CONTEXT = {};</script>",
                crate::relay::DEN_GUEST_CONTEXT_MARKER
            ),
        )
    }

    /// A harness relaying every addon, and the remux control plane, to one stand-in.
    async fn relaying(
        reply: fn(&str) -> (StatusCode, &'static str, String),
        secret: Option<&str>,
    ) -> (Harness, Seen) {
        let (base, seen) = addon(reply).await;
        let secret = secret.map(str::to_owned);
        let h = Harness::in_dir_with(temp_dir(), move |s| {
            s.relays = crate::parse_relays(&format!(
                "/scout={base}, /atlas={base}, /reel={base}, /subtitles={base}, /remux={base}, /den={base}"
            ));
            s.remux_edge_secret = secret;
        });
        (members_only(h).await, seen)
    }

    #[tokio::test]
    async fn a_guest_den_path_sends_a_closed_personal_over_host_overlay_to_hearth() {
        let (mut h, seen) = relaying(direct_playback, Some("edge-secret")).await;
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.den_playback_enabled = true;
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        let (gid, credential) = redeemed(
            &h,
            json!({
                "addons": ["scout", "subtitles", "reel"],
                "installs": { "scout": SCOUT, "subtitles": SUBS, "reel": REEL },
            }),
        )
        .await;
        let inherited = h
            .send(
                "GET",
                &format!("/den/~{gid}/stream/movie/tt0.json"),
                None,
                &[(HEADER, credential.as_str()), ("host", "den.example")],
            )
            .await;
        assert_eq!(inherited.status(), StatusCode::OK);
        {
            let seen = seen.lock().unwrap();
            let (path, headers, body) = seen.last().unwrap();
            assert_eq!(path, "/den/_guest");
            assert_eq!(headers["x-den-owner"], format!("grant:{gid}"));
            let envelope: Value = serde_json::from_str(body).unwrap();
            assert!(envelope.get("personal").is_none());
            assert_eq!(envelope["host"]["scout"], SCOUT);
            assert_eq!(envelope["request"]["path"], "/stream/movie/tt0.json");
        }
        assert_eq!(
            h.send(
                "PUT",
                "/grant/den-install",
                Some(json!({ "install": PERSONAL_HEARTH }).to_string()),
                &[(HEADER, credential.as_str()), ("content-type", "application/json")],
            )
            .await
            .status(),
            StatusCode::NO_CONTENT
        );

        let stream = h
            .send(
                "GET",
                &format!("/den/~{gid}/stream/movie/tt1.json"),
                None,
                &[(HEADER, credential.as_str()), ("host", "den.example")],
            )
            .await;
        assert_eq!(stream.status(), StatusCode::OK);
        {
            let seen = seen.lock().unwrap();
            let (path, headers, body) = seen.last().unwrap();
            assert_eq!(path, "/den/_guest");
            assert!(!headers.contains_key(HEADER));
            assert_eq!(headers["x-den-edge-secret"], "edge-secret");
            assert_eq!(headers["x-den-owner"], format!("grant:{gid}"));
            let envelope: Value = serde_json::from_str(body).unwrap();
            assert_eq!(envelope["personal"], PERSONAL_HEARTH);
            assert_eq!(envelope["host"]["scout"], SCOUT);
            assert_eq!(envelope["host"]["subs"], SUBS);
            assert_eq!(envelope["host"]["reel"], REEL);
            assert_eq!(envelope["request"]["method"], "GET");
            assert_eq!(envelope["request"]["path"], "/stream/movie/tt1.json");
        }

        let before = seen.lock().unwrap().len();
        let refused = h
            .send(
                "GET",
                &format!("/den/~{gid}/play/ticket"),
                None,
                &[(HEADER, credential.as_str()), ("host", "den.example")],
            )
            .await;
        assert_eq!(refused.status(), StatusCode::NOT_FOUND);
        assert_eq!(seen.lock().unwrap().len(), before, "a forbidden guest play reached Hearth");

        let answer = h
            .send(
                "PUT",
                &format!("/den/~{gid}/playback/sessions/session_opaque/tracks"),
                Some(
                    json!({"v":1,"requestId":"guest-attempt","audio":"automatic","subtitle":"off"})
                        .to_string(),
                ),
                &[
                    (HEADER, credential.as_str()),
                    ("host", "den.example"),
                    ("content-type", "application/json"),
                    ("x-den-owner", "forged"),
                ],
            )
            .await;
        assert_eq!(answer.status(), StatusCode::OK);
        {
            let seen = seen.lock().unwrap();
            let (path, headers, body) = seen.last().unwrap();
            assert_eq!(path, "/den/_guest");
            assert_eq!(headers["x-den-edge-secret"], "edge-secret");
            assert_eq!(headers["x-den-owner"], format!("grant:{gid}"));
            assert!(headers["x-den-playback-grants"].to_str().unwrap().contains("deliver_remote"));
            let envelope: Value = serde_json::from_str(body).unwrap();
            assert_eq!(envelope["request"]["method"], "PUT");
            assert_eq!(envelope["request"]["path"], "/playback/sessions/session_opaque/tracks");
            assert_eq!(envelope["request"]["body"]["requestId"], "guest-attempt");
        }
    }

    #[tokio::test]
    async fn a_migrated_host_hearth_reaches_only_live_guest_overlays_without_exposing_its_bearer() {
        let (mut h, seen) = relaying(direct_playback, Some("edge-secret")).await;
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.den_playback_enabled = true;
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        let host_hearth = "H".repeat(64);
        let (gid, credential) =
            redeemed(&h, json!({ "addons": ["den"], "installs": { "den": host_hearth }, "accessDays": 1 }))
                .await;
        // Simulate a stale stored install that is not in the grant's authorized addon list. It must not enter the
        // private envelope alongside the valid Hearth capability.
        let mut malformed = load(&h.state, &gid).await.unwrap().unwrap();
        malformed.installs.insert("scout".into(), "S".repeat(64));
        save(&h.state, &malformed).await.unwrap();
        let response = h
            .send(
                "GET",
                &format!("/den/~{gid}/manifest.json"),
                None,
                &[(HEADER, credential.as_str()), ("host", "den.example")],
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        let (path, headers, body) = seen.lock().unwrap().last().unwrap().clone();
        assert_eq!(path, "/den/_guest");
        assert_eq!(headers["x-den-owner"], format!("grant:{gid}"));
        let envelope: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(envelope["host"]["den"], "H".repeat(64));
        assert!(envelope["host"].get("scout").is_none());
        assert!(envelope.get("personal").is_none());
        let answer = crate::handler::tests::body_text(response).await;
        assert!(!answer.contains(&"H".repeat(16)), "the host bearer returned to the guest: {answer}");

        let control = h
            .send(
                "PUT",
                &format!("/den/~{gid}/playback/sessions/session_opaque/tracks"),
                Some(
                    json!({"v":1,"requestId":"guest-track-1","audio":"automatic","subtitle":"off"})
                        .to_string(),
                ),
                &[
                    (HEADER, credential.as_str()),
                    ("host", "den.example"),
                    ("content-type", "application/json"),
                ],
            )
            .await;
        assert_eq!(control.status(), StatusCode::OK);
        let control_answer = crate::handler::tests::body_text(control).await;
        assert!(!control_answer.contains(&"H".repeat(16)));
        let (_, headers, body) = seen.lock().unwrap().last().unwrap().clone();
        assert_eq!(headers["x-den-owner"], format!("grant:{gid}"));
        let envelope: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(envelope["request"]["path"], "/playback/sessions/session_opaque/tracks");
        assert_eq!(envelope["request"]["body"]["requestId"], "guest-track-1");
        assert_eq!(envelope["host"]["den"], "H".repeat(64));

        let before = seen.lock().unwrap().len();
        h.advance(DAY_MS);
        let expired = h
            .send(
                "GET",
                &format!("/den/~{gid}/manifest.json"),
                None,
                &[(HEADER, credential.as_str()), ("host", "den.example")],
            )
            .await;
        assert_eq!(expired.status(), StatusCode::GONE);
        assert_eq!(seen.lock().unwrap().len(), before, "an expired grant reached Hearth");

        let (revoked_gid, revoked_credential) =
            redeemed(&h, json!({ "addons": ["den"], "installs": { "den": "R".repeat(64) } })).await;
        assert_eq!(host_call(&h, "DELETE", &format!("/{revoked_gid}"), None).await.0, StatusCode::NO_CONTENT);
        let after_revoke = seen.lock().unwrap().len();
        let revoked = h
            .send(
                "GET",
                &format!("/den/~{revoked_gid}/manifest.json"),
                None,
                &[(HEADER, revoked_credential.as_str()), ("host", "den.example")],
            )
            .await;
        assert_eq!(revoked.status(), StatusCode::NOT_FOUND);
        assert_eq!(seen.lock().unwrap().len(), after_revoke, "a revoked grant reached Hearth");
    }

    #[tokio::test]
    async fn the_guest_configure_page_saves_the_segment_and_exposes_only_its_stable_url() {
        let (mut h, seen) = relaying(den_configure, Some("edge-secret")).await;
        Arc::get_mut(&mut h.state).unwrap().den_playback_enabled = true;
        let (gid, credential) = redeemed(&h, json!({})).await;
        let bootstrap = h.send("POST", "/grant/den-configure", None, &[(HEADER, credential.as_str())]).await;
        assert_eq!(bootstrap.status(), StatusCode::NO_CONTENT);
        let set_cookie = bootstrap.headers()[header::SET_COOKIE].to_str().unwrap();
        assert!(set_cookie.contains(&format!("Path=/den/~{gid}")), "{set_cookie}");
        for attribute in ["HttpOnly", "Secure", "SameSite=Strict", "Max-Age=900"] {
            assert!(set_cookie.contains(attribute), "{set_cookie}");
        }
        let cookie = set_cookie.split(';').next().unwrap();
        let response = h.send("GET", &format!("/den/~{gid}/configure"), None, &[("cookie", cookie)]).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert!(!response.headers().contains_key(header::ETAG));
        let page = axum::body::to_bytes(response.into_body(), 256 * 1024).await.unwrap();
        let page = std::str::from_utf8(&page).unwrap();
        assert!(page.contains(&format!(r#""base":"/den/~{gid}""#)), "{page}");
        assert!(page.contains(&format!(r#""saveUrl":"/den/~{gid}/config""#)), "{page}");
        assert!(page.contains(r#""v":2"#), "{page}");
        assert!(!page.contains(&credential), "the page exposed its grant claim: {page}");
        assert!(!page.contains(crate::relay::DEN_GUEST_CONTEXT_MARKER), "{page}");
        {
            let seen = seen.lock().unwrap();
            assert_eq!(seen.last().unwrap().0, "/den/configure");
            for private in [HEADER, "cookie"] {
                assert!(!seen.last().unwrap().1.contains_key(private));
            }
        }

        let saved = h
            .send(
                "PUT",
                &format!("/den/~{gid}/config"),
                Some(json!({ "install": PERSONAL_HEARTH }).to_string()),
                &[("cookie", cookie), ("content-type", "application/json")],
            )
            .await;
        assert_eq!(saved.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            h.send("GET", &format!("/den/~{gid}/config"), None, &[("cookie", cookie)]).await.status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
        let listed = body_json(h.send("GET", "/grant/addons", None, &grant_headers(&credential)).await).await;
        assert_eq!(listed["overrides"], json!(["den"]));

        let form =
            url::form_urlencoded::Serializer::new(String::new()).append_pair("grant", &credential).finish();
        let native = h
            .send(
                "POST",
                "/grant/den-configure",
                Some(form),
                &[("content-type", "application/x-www-form-urlencoded")],
            )
            .await;
        assert_eq!(native.status(), StatusCode::SEE_OTHER);
        assert_eq!(native.headers()[header::LOCATION], format!("/den/~{gid}/configure"));
        assert!(native.headers()[header::SET_COOKIE].to_str().unwrap().contains("HttpOnly"));
    }

    #[tokio::test]
    async fn the_owner_configure_page_uses_a_short_lived_member_cookie_only_for_setup() {
        let (mut h, seen) = relaying(den_configure, Some("edge-secret")).await;
        {
            let state = Arc::get_mut(&mut h.state).unwrap();
            state.den_playback_enabled = true;
            state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        }
        start_library(&h).await;
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Members;
        let claim = member();
        let bootstrap = h
            .send(
                "POST",
                "/grant/den-configure",
                None,
                &[(crate::library::MEMBER_HEADER, claim.as_str()), ("host", "den.example")],
            )
            .await;
        assert_eq!(bootstrap.status(), StatusCode::NO_CONTENT);
        let set_cookie = bootstrap.headers()[header::SET_COOKIE].to_str().unwrap();
        assert!(set_cookie.starts_with(&format!("{MEMBER_CONFIGURE_COOKIE}={claim};")), "{set_cookie}");
        for attribute in ["Path=/den", "HttpOnly", "Secure", "SameSite=Strict", "Max-Age=900"] {
            assert!(set_cookie.contains(attribute), "{set_cookie}");
        }
        let cookie = set_cookie.split(';').next().unwrap();
        let response =
            h.send("GET", "/den/configure", None, &[("cookie", cookie), ("host", "den.example")]).await;
        assert_eq!(response.status(), StatusCode::OK);
        {
            let seen = seen.lock().unwrap();
            assert_eq!(seen.last().unwrap().0, "/den/configure");
            assert!(!seen.last().unwrap().1.contains_key("cookie"));
        }
        // What the page itself then asks with the same cookie: its seal key, and "Test token".
        let key =
            h.send("GET", "/den/config-key", None, &[("cookie", cookie), ("host", "den.example")]).await;
        assert_eq!(key.status(), StatusCode::OK);
        assert_eq!(seen.lock().unwrap().last().unwrap().0, "/den/config-key");
        let validate = h
            .send(
                "POST",
                "/den/validate",
                Some(r#"{"service":"torbox","token":"x"}"#.to_owned()),
                &[("cookie", cookie), ("host", "den.example"), ("content-type", "application/json")],
            )
            .await;
        assert_eq!(validate.status(), StatusCode::OK);
        assert_eq!(seen.lock().unwrap().last().unwrap().0, "/den/validate");

        let form =
            url::form_urlencoded::Serializer::new(String::new()).append_pair("member", &claim).finish();
        let native = h
            .send(
                "POST",
                "/grant/den-configure",
                Some(form),
                &[("content-type", "application/x-www-form-urlencoded"), ("host", "den.example")],
            )
            .await;
        assert_eq!(native.status(), StatusCode::SEE_OTHER);
        assert_eq!(native.headers()[header::LOCATION], "/den/configure");

        let before = seen.lock().unwrap().len();
        let installed = h
            .send(
                "GET",
                "/den/not-an-install/stream/movie/tt1.json",
                None,
                &[("cookie", cookie), ("host", "den.example")],
            )
            .await;
        assert_eq!(installed.status(), StatusCode::NOT_FOUND);
        assert_eq!(seen.lock().unwrap().len(), before, "the setup cookie escaped its route allowlist");
    }

    #[tokio::test]
    async fn the_relay_swaps_the_virtual_install_for_the_real_one_and_keeps_the_credential_home() {
        let (h, seen) = relaying(ok_json, None).await;
        let (gid, header) = redeemed(&h, json!({})).await;
        let claim = member();
        let resp = h
            .send(
                "GET",
                &format!("/scout/~{gid}/manifest.json?skip=20"),
                None,
                &[(HEADER, &header), ("x-den-library-member", &claim), ("cookie", "session=1")],
            )
            .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let (path, headers, _) = seen.lock().unwrap().pop().unwrap();
        assert_eq!(path, format!("/{SCOUT}/manifest.json?skip=20"));
        for name in [HEADER, "x-den-library-member", "cookie"] {
            assert!(!headers.contains_key(name), "{name} went upstream");
        }
        // The `~` may arrive encoded.
        let encoded = h
            .send("GET", &format!("/atlas/%7E{gid}/catalog/movie/top.json"), None, &grant_headers(&header))
            .await;
        assert_eq!(encoded.status(), StatusCode::OK);
        assert_eq!(seen.lock().unwrap().pop().unwrap().0, format!("/{ATLAS}/catalog/movie/top.json"));
    }

    #[tokio::test]
    async fn the_relay_refuses_what_a_guest_may_not_reach() {
        let (h, seen) = relaying(ok_json, None).await;
        let (gid, header) = redeemed(&h, json!({})).await;
        let ask = |path: String, headers: Vec<(&'static str, String)>| {
            let h = &h;
            async move {
                let pairs: Vec<(&str, &str)> = headers.iter().map(|(k, v)| (*k, v.as_str())).collect();
                h.send("GET", &path, None, &pairs).await.status()
            }
        };
        let with = || vec![(HEADER, header.clone())];
        for path in [
            format!("/scout/~{gid}/stream/movie/tt1.json"),
            format!("/scout/~{gid}/p/ticket"),
            format!("/scout/~{gid}/configure"),
            format!("/scout/~{gid}/config-key"),
            format!("/scout/~{gid}/manifest.json?debug=1"),
            format!("/scout/~{gid}/catalog/movie/top.json"),
            format!("/atlas/~{gid}/catalog/../stream/x"),
            format!("/atlas/~{gid}/catalog/%2e%2e/stream/x"),
            format!("/atlas/~{gid}/catalog/a%2Fb"),
            format!("/scout/~{gid}"),
            format!("/reel/~{gid}/meta/movie/x.json"),
            "/scout/~/manifest.json".to_owned(),
            format!("/scout/~{}/manifest.json", "f".repeat(8)),
            format!("/scout/~{gid}%2F..%2Fx/manifest.json"),
        ] {
            assert_eq!(ask(path.clone(), with()).await, StatusCode::NOT_FOUND, "{path}");
        }
        // No credential, a wrong one, another grant's.
        let path = format!("/scout/~{gid}/manifest.json");
        assert_eq!(ask(path.clone(), vec![]).await, StatusCode::NOT_FOUND);
        assert_eq!(ask(path.clone(), vec![(HEADER, format!("{gid}:wrong"))]).await, StatusCode::NOT_FOUND);
        assert_eq!(
            ask(path.clone(), vec![(HEADER, format!("deadbeef:{SECRET}"))]).await,
            StatusCode::NOT_FOUND
        );
        // A guest's own member claim does not stand in for a grant.
        assert_eq!(ask(path.clone(), vec![("x-den-library-member", member())]).await, StatusCode::NOT_FOUND);
        assert!(seen.lock().unwrap().is_empty(), "nothing refused may reach an addon");

        assert_eq!(ask(path.clone(), with()).await, StatusCode::OK);
        // Not a POST to a read route.
        let post = h.send("POST", &path, None, &grant_headers(&header)).await;
        assert_eq!(post.status(), StatusCode::NOT_FOUND);
    }

    /// Each refusal names its check in the request log (`why=`), and only there: the caller gets the one `not_found`
    /// whichever check it was, so a prober still cannot tell a missing grant from a wrong secret or an unshared addon.
    #[tokio::test]
    async fn a_refused_guest_call_names_its_check_in_the_log_and_answers_the_same() {
        let (h, seen) = relaying(ok_json, None).await;
        let (gid, header) = redeemed(&h, json!({})).await;
        let wrong = format!("{gid}:wrong");
        for (path, claim, why) in [
            (format!("/atlas/~{gid}/recommend/home.json"), None, "no_claim"),
            (format!("/atlas/~{gid}/recommend/home.json"), Some(wrong.as_str()), "bad_claim"),
            (format!("/atlas/~{}/recommend/home.json", "f".repeat(8)), Some(header.as_str()), "bad_claim"),
            ("/atlas/~zz/recommend/home.json".to_owned(), Some(header.as_str()), "bad_path"),
            (format!("/reel/~{gid}/meta/movie/x.json"), Some(header.as_str()), "not_shared"),
            (format!("/scout/~{gid}/stream/movie/tt1.json"), Some(header.as_str()), "not_allowed"),
        ] {
            let headers: Vec<(&str, &str)> = claim.map(|c| (HEADER, c)).into_iter().collect();
            let resp = h.send("GET", &path, None, &headers).await;
            assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{path}");
            assert_eq!(resp.extensions().get::<crate::handler::Why>().map(|w| w.0), Some(why), "{path}");
            assert_eq!(body_json(resp).await, json!({ "error": "not_found" }), "{path}");
        }
        assert!(seen.lock().unwrap().is_empty(), "nothing refused may reach an addon");
    }

    #[tokio::test]
    async fn an_addon_outside_the_grant_is_not_reachable_and_expiry_is_told_to_the_guest() {
        let (h, _) = relaying(ok_json, None).await;
        let (gid, header) = redeemed(&h, json!({ "accessDays": 1 })).await;
        let reel =
            h.send("GET", &format!("/reel/~{gid}/meta/movie/x.json"), None, &grant_headers(&header)).await;
        assert_eq!(reel.status(), StatusCode::NOT_FOUND, "reel was not shared");
        h.advance(DAY_MS);
        let path = format!("/scout/~{gid}/catalog/movie/top.json");
        let resp = h.send("GET", &path, None, &grant_headers(&header)).await;
        assert_eq!(resp.status(), StatusCode::GONE);
        assert_eq!(body_json(resp).await["error"], "grant_expired");
        let wrong = h.send("GET", &path, None, &grant_headers(&format!("{gid}:nope"))).await;
        assert_eq!(wrong.status(), StatusCode::NOT_FOUND);
    }

    fn manifest(_: &str) -> (StatusCode, &'static str, String) {
        (
            StatusCode::OK,
            "application/json",
            json!({ "id": "x", "denInstallId": "host-install", "description": "via TorBox",
                    "stremioAddonsConfig": format!("http://192.168.1.2/{SCOUT}/manifest.json") })
            .to_string(),
        )
    }

    #[tokio::test]
    async fn a_guests_manifest_is_stripped_and_asked_for_uncompressed() {
        let (h, seen) = relaying(manifest, None).await;
        let (gid, header) = redeemed(&h, json!({})).await;
        let resp = h
            .send(
                "GET",
                &format!("/scout/~{gid}/manifest.json"),
                None,
                &[(HEADER, &header), ("accept-encoding", "gzip")],
            )
            .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let got = body_json(resp).await;
        assert_eq!(got["denInstallId"], Value::Null);
        assert_eq!(got["description"], "via debrid");
        assert_eq!(
            got["stremioAddonsConfig"],
            format!("http://192.168.1.2/~{gid}/manifest.json"),
            "the real segment never comes back"
        );
        let (_, headers, _) = seen.lock().unwrap().pop().unwrap();
        assert_eq!(headers[header::ACCEPT_ENCODING], "identity");
    }

    /// About 1.2 MiB of JSON naming the host's install throughout, which a guest's answer is scrubbed of.
    fn large_catalog(_: &str) -> (StatusCode, &'static str, String) {
        let names = format!("/{SCOUT}/").repeat(40_000);
        (StatusCode::OK, "application/json", json!({ "metas": names }).to_string())
    }

    /// A guest's answer is collected to be rewritten, and so charged to the relay's one budget for collected answers:
    /// past it the guest is told to come back, rather than one more answer held. An answer passed on as it arrives is
    /// never charged.
    #[tokio::test]
    async fn a_rewritten_answer_past_the_collect_budget_is_refused() {
        let (h, _) = relaying(large_catalog, None).await;
        let (gid, header) = redeemed(&h, json!({})).await;
        let budget = &h.state.relay_collect_budget;
        let taken = Arc::clone(budget)
            .try_acquire_many_owned((crate::relay::COLLECT_BUDGET_BYTES - 2 * 1024 * 1024) as u32)
            .unwrap();
        let path = format!("/scout/~{gid}/availability");
        let refused = h.send("POST", &path, Some("{}".into()), &grant_headers(&header)).await;
        assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(refused.headers().contains_key(header::RETRY_AFTER));
        assert_eq!(body_json(refused).await["error"], "relay_busy");
        assert_eq!(budget.available_permits(), 2 * 1024 * 1024, "what it had taken came back");

        let member = h.send("GET", "/scout/catalog/movie/top.json", None, &[]).await;
        assert_eq!(member.status(), StatusCode::OK, "an answer passed on is never charged");
        assert!(axum::body::to_bytes(member.into_body(), usize::MAX).await.unwrap().len() > 1024 * 1024);

        drop(taken);
        let answered = h.send("POST", &path, Some("{}".into()), &grant_headers(&header)).await;
        assert_eq!(answered.status(), StatusCode::OK);
        assert!(budget.available_permits() < crate::relay::COLLECT_BUDGET_BYTES, "held while unsent");
        let got = body_json(answered).await;
        let metas = got["metas"].as_str().unwrap();
        assert!(!metas.contains(SCOUT) && metas.contains(&format!("~{gid}")), "scrubbed as before");
        // Given back by the task that holds it, once that task has run.
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        assert_eq!(budget.available_permits(), crate::relay::COLLECT_BUDGET_BYTES, "and back once sent");
    }

    #[tokio::test]
    async fn a_guest_is_never_a_member_and_has_a_budget_per_grant() {
        let (h, _) = relaying(ok_json, None).await;
        let (gid, header) = redeemed(&h, json!({})).await;
        let claim = member();
        let path = format!("/scout/~{gid}/manifest.json");
        // A guest is not held to the visitor's per-address budget: only its grant's own bucket, below, counts.
        for i in 0..crate::relay::GUEST_PER_WINDOW + 10 {
            let status = h
                .send("GET", &path, None, &[(HEADER, &header), ("x-den-library-member", &claim)])
                .await
                .status();
            assert_eq!(status, StatusCode::OK, "{i}");
        }

        // The grant's own bucket does not depend on who is asking.
        let (h, _) = relaying(ok_json, None).await;
        let (gid, header) = redeemed(&h, json!({})).await;
        for _ in 0..crate::relay::GRANT_PER_WINDOW {
            assert!(crate::link::throttled_at(
                &h.state,
                &format!("relay-grant:{gid}"),
                crate::relay::GRANT_PER_WINDOW
            )
            .is_none());
        }
        let refused =
            h.send("GET", &format!("/scout/~{gid}/manifest.json"), None, &grant_headers(&header)).await;
        assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
    }

    fn remux_reply(path: &str) -> (StatusCode, &'static str, String) {
        if path == "/remux/admin/kill" {
            (StatusCode::OK, "application/json", json!({ "ended": 0 }).to_string())
        } else {
            (StatusCode::OK, "application/json", json!({ "ok": true }).to_string())
        }
    }

    async fn remux_call(
        h: &Harness,
        method: &str,
        path: &str,
        header: &str,
        body: Option<Value>,
    ) -> Response {
        h.send(
            method,
            path,
            body.map(|b| b.to_string()),
            &[
                (HEADER, header),
                ("content-type", "application/json"),
                ("x-den-owner", "install:somebody-else"),
            ],
        )
        .await
    }

    #[tokio::test]
    async fn a_guests_remux_body_names_the_virtual_install_and_leaves_with_the_real_one() {
        let (h, seen) = relaying(remux_reply, Some("edge-secret")).await;
        let (gid, header) = redeemed(
            &h,
            json!({ "addons": ["scout", "subtitles"], "installs": { "scout": SCOUT, "subtitles": SUBS } }),
        )
        .await;
        let base = h.state.relays.iter().find(|(p, _)| p == "/scout").unwrap().1.clone();
        let good = json!({
            "scout": format!("https://d.example/scout/~{gid}"),
            "subtitles": format!("https://d.example/subtitles/~{gid}/"),
            "player": "hls",
        });
        let resp = remux_call(&h, "POST", "/remux/session", &header, Some(good.clone())).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let (path, headers, body) = seen.lock().unwrap().pop().unwrap();
        assert_eq!(path, "/remux/session");
        let sent: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(sent["scout"], format!("{base}/{SCOUT}"));
        assert_eq!(sent["subtitles"], format!("{base}/{SUBS}"));
        assert_eq!(sent["player"], "hls");
        assert_eq!(headers["x-den-edge-secret"], "edge-secret");
        assert_eq!(
            headers["x-den-owner"],
            format!("grant:{gid}"),
            "the guest's own owner claim is not forwarded"
        );
        assert!(!headers.contains_key(HEADER));

        for bad in [
            json!({ "scout": format!("http://192.168.1.2:8080/{SCOUT}") }),
            json!({ "scout": "https://d.example/scout/~deadbeef" }),
            json!({ "scout": format!("https://d.example/atlas/~{gid}") }),
            json!({ "scout": format!("https://d.example/scout/~{gid}/manifest.json") }),
            json!({ "scout": format!("https://d.example/scout/~{gid}?x=1") }),
            json!({ "scout": format!("https://u:p@d.example/scout/~{gid}") }),
            json!({ "subtitles": 5 }),
            json!({ "subtitles": format!("https://d.example/scout/~{gid}") }),
            json!({ "scout": format!("https://d.example/scout/~{gid}"), "subtitles": "http://evil.example/x" }),
        ] {
            let resp = remux_call(&h, "POST", "/remux/session", &header, Some(bad.clone())).await;
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{bad}");
        }
        assert!(seen.lock().unwrap().is_empty(), "a rejected body never reaches remux");

        // Releases take the same rewrite; health and everything else follow the same gate.
        assert_eq!(
            remux_call(&h, "POST", "/remux/releases", &header, Some(good)).await.status(),
            StatusCode::OK
        );
        assert_eq!(seen.lock().unwrap().pop().unwrap().0, "/remux/releases");
        assert_eq!(remux_call(&h, "GET", "/remux/health", &header, None).await.status(), StatusCode::OK);
        for path in ["/remux/video", "/remux/admin/kill", "/remux/s/a/b/master.m3u8"] {
            assert_eq!(
                remux_call(&h, "POST", path, &header, None).await.status(),
                StatusCode::NOT_FOUND,
                "{path}"
            );
        }
        let injected =
            remux_call(&h, "GET", "/remux/releases?scout=http://evil.example", &header, None).await;
        assert_eq!(injected.status(), StatusCode::BAD_REQUEST);
        // An addon that was not shared has no install to name.
        let (gid2, header2) = redeemed_second(&h).await;
        let unshared = json!({ "subtitles": format!("https://d.example/subtitles/~{gid2}") });
        let resp = remux_call(&h, "POST", "/remux/session", &header2, Some(unshared)).await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    /// A host on Den Hearth shares its one combined install, and the guest's page names it the way it names its own
    /// Hearth (`/den/~<gid>`). The release list leaves with the host's real Hearth install, as the host's own does;
    /// before, every guest's release list was a 400.
    #[tokio::test]
    async fn a_guest_of_a_hearth_host_lists_releases_through_the_hosts_hearth() {
        let (h, seen) = relaying(remux_reply, Some("edge-secret")).await;
        let hearth = "H".repeat(64);
        let (gid, header) = redeemed(&h, json!({ "addons": ["den"], "installs": { "den": hearth } })).await;
        let base = h.state.relays.iter().find(|(p, _)| p == "/den").unwrap().1.clone();
        let asked = json!({ "imdb": "tt27369017", "scout": format!("https://d.example/den/~{gid}") });
        let resp = remux_call(&h, "POST", "/remux/releases", &header, Some(asked)).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let (path, _, body) = seen.lock().unwrap().pop().unwrap();
        assert_eq!(path, "/remux/releases");
        let sent: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(sent["scout"], format!("{base}/den/{hearth}"));

        // Only that guest's own name for it, and only when the host shared Hearth.
        let other = json!({ "scout": "https://d.example/den/~deadbeef" });
        let resp = remux_call(&h, "POST", "/remux/releases", &header, Some(other)).await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        // The request log names which check refused it (`why=`).
        assert_eq!(resp.extensions().get::<crate::handler::Why>().map(|w| w.0), Some("guest_install_body"));
        let (gid2, scout_only) = redeemed_second(&h).await;
        let unshared = json!({ "scout": format!("https://d.example/den/~{gid2}") });
        let resp = remux_call(&h, "POST", "/remux/releases", &scout_only, Some(unshared)).await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert!(seen.lock().unwrap().is_empty(), "a rejected body never reaches remux");
    }

    /// A player away from home times its link before it starts a session. Through the relay that is `/remux/speed`,
    /// for a member and a guest alike: never more bytes than the web app's probe, never cached, and nothing for anyone
    /// else.
    #[tokio::test]
    async fn the_relay_passes_a_capped_speed_test_to_members_and_guests() {
        let (mut h, seen) = relaying(remux_reply, Some("edge-secret")).await;
        Arc::get_mut(&mut h.state).unwrap().web_hosts = crate::parse_hosts("WEB_HOSTS", "d.example");
        let (gid, grant) = redeemed(&h, json!({})).await;
        let cap = crate::relay::SPEED_MAX_BYTES;
        for (asked, sent) in [
            ("/remux/speed?bytes=999999999&other=1", format!("/remux/speed?bytes={cap}")),
            ("/remux/speed?bytes=4096", "/remux/speed?bytes=4096".to_owned()),
            ("/remux/speed", format!("/remux/speed?bytes={cap}")),
        ] {
            let resp = h.send("GET", asked, None, &[("host", "d.example"), (HEADER, &grant)]).await;
            assert_eq!(resp.status(), StatusCode::OK, "{asked}");
            assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-store");
            let (path, headers, _) = seen.lock().unwrap().pop().unwrap();
            assert_eq!(path, sent);
            assert_eq!(headers["x-den-owner"], format!("grant:{gid}"), "counted as the guest's");
        }

        let claim = member();
        let member_speed = |path: &'static str| {
            let claim = claim.clone();
            let h = &h;
            async move {
                h.send("GET", path, None, &[("host", "d.example"), ("x-den-library-member", &claim)])
                    .await
                    .status()
            }
        };
        assert_eq!(member_speed("/remux/speed?bytes=999999999").await, StatusCode::OK);
        assert_eq!(seen.lock().unwrap().pop().unwrap().0, format!("/remux/speed?bytes={cap}"));
        assert_eq!(member_speed("/remux/speed?bytes=lots").await, StatusCode::BAD_REQUEST);
        let stranger = h.send("GET", "/remux/speed", None, &[("host", "d.example")]).await;
        assert_eq!(stranger.status(), StatusCode::NOT_FOUND, "neither a member nor a guest");
        assert!(seen.lock().unwrap().is_empty());
    }

    /// Each relayed speed test is a relayed call like any other: it spends the guest's grant budget, and the member's
    /// address budget.
    #[tokio::test]
    async fn a_relayed_speed_test_spends_the_callers_budget() {
        let (mut h, _) = relaying(remux_reply, Some("edge-secret")).await;
        Arc::get_mut(&mut h.state).unwrap().web_hosts = crate::parse_hosts("WEB_HOSTS", "d.example");
        let (gid, grant) = redeemed(&h, json!({})).await;
        for _ in 0..crate::relay::GRANT_PER_WINDOW {
            crate::link::throttled_at(
                &h.state,
                &format!("relay-grant:{gid}"),
                crate::relay::GRANT_PER_WINDOW,
            );
        }
        let guest = h.send("GET", "/remux/speed", None, &[("host", "d.example"), (HEADER, &grant)]).await;
        assert_eq!(guest.status(), StatusCode::TOO_MANY_REQUESTS);

        let claim = member();
        let mut answered = 0;
        loop {
            let status = h
                .send("GET", "/remux/speed", None, &[("host", "d.example"), ("x-den-library-member", &claim)])
                .await
                .status();
            if status != StatusCode::OK {
                assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
                break;
            }
            answered += 1;
            assert!(answered <= 1_000, "a member's speed tests were never counted");
        }
        assert!(answered >= crate::relay::GUEST_PER_WINDOW, "{answered}");
    }

    /// A second grant, sharing scout only, for a second guest.
    async fn redeemed_second(h: &Harness) -> (String, String) {
        let (gid, code) = invited(h, json!({ "name": "Kim", "addons": ["scout"] })).await;
        assert_eq!(redeem_with(h, &code, SECRET2).await.0, StatusCode::OK);
        (gid.clone(), format!("{gid}:{SECRET2}"))
    }

    #[tokio::test]
    async fn guest_remux_is_off_without_the_shared_secret_and_needs_a_live_grant() {
        let (h, seen) = relaying(remux_reply, None).await;
        let (_, header) = redeemed(&h, json!({ "accessDays": 1 })).await;
        assert_eq!(
            remux_call(&h, "GET", "/remux/health", &header, None).await.status(),
            StatusCode::NOT_FOUND
        );
        assert!(seen.lock().unwrap().is_empty());

        let (h, seen) = relaying(remux_reply, Some("s")).await;
        let (gid, header) = redeemed(&h, json!({ "accessDays": 1 })).await;
        assert_eq!(remux_call(&h, "GET", "/remux/health", &header, None).await.status(), StatusCode::OK);
        assert_eq!(
            remux_call(&h, "GET", "/remux/health", &format!("{gid}:no"), None).await.status(),
            StatusCode::NOT_FOUND
        );
        h.advance(DAY_MS);
        assert_eq!(remux_call(&h, "GET", "/remux/health", &header, None).await.status(), StatusCode::GONE);
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn grants_are_refused_while_strangers_may_start_libraries() {
        let h = Harness::new();
        start_library(&h).await;
        let (status, refused) = host_call(&h, "POST", "", Some(invite(json!({})))).await;
        assert_eq!((status, refused), (StatusCode::FORBIDDEN, json!({ "error": "new_libraries_closed" })));
        assert_eq!(host_call(&h, "GET", "", None).await.1["grants"], json!([]));

        // A grant made while it was closed stops reaching remux the moment it opens.
        let (mut h, seen) = relaying(remux_reply, Some("s")).await;
        let (_, header) = redeemed(&h, json!({})).await;
        assert_eq!(remux_call(&h, "GET", "/remux/health", &header, None).await.status(), StatusCode::OK);
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Open;
        seen.lock().unwrap().clear();
        assert_eq!(
            remux_call(&h, "GET", "/remux/health", &header, None).await.status(),
            StatusCode::NOT_FOUND
        );
        assert!(seen.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_second_device_is_turned_away_once_the_code_has_lapsed() {
        let h = harness().await;
        let (gid, code) =
            invited(&h, json!({ "devices": 2, "accessDays": 30, "codeExpiresAt": 1_000_000 + DAY_MS })).await;
        assert_eq!(redeem_with(&h, &code, SECRET).await.0, StatusCode::OK);
        h.advance(DAY_MS);
        let invalid = (StatusCode::NOT_FOUND, json!({ "error": "invalid_code" }));
        assert_eq!(redeem_with(&h, &code, SECRET2).await, invalid, "redeem by has passed for a new device");
        assert_eq!(
            redeem_with(&h, &code, SECRET).await.0,
            StatusCode::OK,
            "a known device is still let back in"
        );
        let listed = host_call(&h, "GET", "", None).await.1["grants"][0].clone();
        assert_eq!((listed["gid"].clone(), listed["deviceCount"].clone()), (json!(gid), json!(1)));
    }

    #[tokio::test]
    async fn deleting_the_library_revokes_its_grants() {
        let h = harness().await;
        let (gid, header) = redeemed(&h, json!({})).await;
        let (other, _) = invited(&h, json!({ "name": "Kim" })).await;
        let gone = h.send("DELETE", &format!("/lib/{LIB}"), None, &[("x-den-library-token", TOKEN)]).await;
        assert_eq!(gone.status(), StatusCode::OK);
        for gid in [&gid, &other] {
            let stored: Record = load(&h.state, gid).await.unwrap().unwrap();
            assert!(stored.revoked_at.is_some() && stored.installs.is_empty() && stored.devices.is_empty());
            assert!(stored.remux_kill_acked, "its sessions were ended");
        }
        let after = h.send("GET", "/grant/addons", None, &grant_headers(&header)).await;
        assert_eq!(after.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn every_host_together_may_hold_only_so_many_grants() {
        let h = harness().await;
        let entries =
            (0..MAX_TOTAL).map(|i| IndexEntry { gid: format!("{i:08x}"), host: "f".repeat(32) }).collect();
        save_index(&h.state, &Index { v: VERSION, entries }).await.unwrap();
        let (status, refused) = host_call(&h, "POST", "", Some(invite(json!({})))).await;
        assert_eq!((status, refused), (StatusCode::CONFLICT, json!({ "error": "too_many_grants" })));
    }

    #[tokio::test]
    async fn a_guest_cannot_reach_reels_streams_through_its_grant() {
        let (h, seen) = relaying(ok_json, None).await;
        let (gid, header) = redeemed(&h, json!({ "addons": ["reel"], "installs": { "reel": REEL } })).await;
        for path in [
            "/play/x.mp4",
            "/hls/x.m3u8",
            "/progressive/x.mp4",
            "/m/n/blob",
            "/meta/play/x.mp4",
            "/meta/x/hls/y.m3u8",
            "/sources/abc.json",
        ] {
            let resp = h.send("GET", &format!("/reel/~{gid}{path}"), None, &grant_headers(&header)).await;
            assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{path}");
        }
        assert!(seen.lock().unwrap().is_empty(), "nothing refused may reach reel");
        let meta =
            h.send("GET", &format!("/reel/~{gid}/meta/movie/x.json"), None, &grant_headers(&header)).await;
        assert_eq!(meta.status(), StatusCode::OK);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_guests_media_listener_opens_for_its_own_address_and_never_wide() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        fn session(_: &str) -> (StatusCode, &'static str, String) {
            (
                StatusCode::CREATED,
                "application/json",
                json!({ "playlist": "/remux/s/id/sig/master.m3u8" }).to_string(),
            )
        }
        let dir = temp_dir();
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
                let _ = sent.send(line);
                stream.into_inner().write_all(b"ok\n").await.unwrap();
            }
        });
        let (base, _) = addon(session).await;
        let h = Harness::in_dir_with(temp_dir(), move |s| {
            s.relays = crate::parse_relays(&format!("/remux={base}, /scout={base}"));
            s.remux_edge_secret = Some("s".into());
            s.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
            s.trusted_proxies = vec![IpAddr::from([192, 168, 1, 9])];
            // The home's address is the last of the guest's four sources, so that one is behind the home's router.
            s.public_media_base = Some("https://203.0.113.4".into());
            s.lan_media_base = Some("https://lan.media.example:8449".into());
            s.public_media_socket = Some(socket);
        });
        let h = members_only(h).await;
        let (gid, header) =
            redeemed(&h, json!({ "addons": ["scout"], "installs": { "scout": SCOUT } })).await;
        let body = json!({ "scout": format!("https://den.example/scout/~{gid}") });
        let start = |source: &'static str, body: Value| {
            let (h, header) = (&h, header.clone());
            async move {
                h.send(
                    "POST",
                    "/remux/session",
                    Some(body.to_string()),
                    &[
                        (HEADER, &header),
                        ("host", "den.example"),
                        ("content-type", "application/json"),
                        ("x-forwarded-for", source),
                    ],
                )
                .await
            }
        };

        let resp = start("203.0.113.1", body.clone()).await;
        assert_eq!(resp.status(), StatusCode::CREATED);
        let scope = resp.extensions().get::<crate::handler::ListenerScope>().map(|s| s.0);
        assert_eq!(scope, Some("browser"), "logged as the guest's own address");
        let answer = body_json(resp).await;
        assert_eq!(answer["publicBase"], "https://203.0.113.4");
        assert!(
            answer.get("lanBase").is_none(),
            "a guest away from home is not handed the LAN address: {answer}"
        );
        let asked: Value = serde_json::from_str(opened.recv().await.unwrap().trim()).unwrap();
        assert_eq!(asked, json!({ "open": true, "source": "203.0.113.1", "scope": "browser" }));
        assert!(answer.get("narrow").is_none(), "a guest is not offered the wide scope: {answer}");
        // A guest that asks for it anyway keeps its own address.
        let mut wide = body.clone();
        wide["wideListener"] = json!(true);
        let resp = start("203.0.113.1", wide).await;
        assert_eq!(resp.status(), StatusCode::CREATED);
        let scope = resp.extensions().get::<crate::handler::ListenerScope>().map(|s| s.0);
        assert_eq!(scope, Some("browser"));
        let asked: Value = serde_json::from_str(opened.recv().await.unwrap().trim()).unwrap();
        assert_eq!(asked["scope"], "browser");

        // IPv6 and Cast would need the wide scope, which a guest never gets. Each is refused under its own code.
        let refused = |resp: Response| async move {
            let status = resp.status();
            let logged = resp.extensions().get::<crate::handler::ErrorCode>().map(|c| c.0.clone());
            (status, body_json(resp).await["error"].clone(), logged)
        };
        // Seen over IPv6, its page is first asked for its IPv4 address; one that has none to give is refused.
        let wanted =
            (StatusCode::PRECONDITION_REQUIRED, json!("ipv4_hint_wanted"), Some("ipv4_hint_wanted".into()));
        assert_eq!(refused(start("2001:db8::7", body.clone()).await).await, wanted);
        let ipv6 =
            (StatusCode::SERVICE_UNAVAILABLE, json!("public_media_ipv6"), Some("public_media_ipv6".into()));
        let mut no_hint = body.clone();
        no_hint["noHint"] = json!(true);
        assert_eq!(refused(start("2001:db8::7", no_hint).await).await, ipv6);
        let mut cast = body.clone();
        cast["player"] = json!("cast");
        let cast_refused =
            (StatusCode::SERVICE_UNAVAILABLE, json!("public_media_cast"), Some("public_media_cast".into()));
        assert_eq!(refused(start("203.0.113.1", cast.clone()).await).await, cast_refused);
        assert_eq!(refused(start("2001:db8::7", cast).await).await, cast_refused, "casting is the reason");

        for source in ["203.0.113.2", "203.0.113.3", "203.0.113.4"] {
            let resp = start(source, body.clone()).await;
            assert_eq!(resp.status(), StatusCode::CREATED, "{source}");
            let answer = body_json(resp).await;
            // Only the source that is the home's own address is behind its router.
            assert_eq!(answer.get("lanBase").is_some(), source == "203.0.113.4", "{source}: {answer}");
        }
        let refused = start("203.0.113.5", body.clone()).await;
        assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS, "a fifth source address");
        assert_eq!(start("203.0.113.1", body).await.status(), StatusCode::CREATED, "a known one still plays");

        let metrics = h.state.metrics.render();
        for counted in [
            r#"den_edge_guest_play_refused_total{code="public_media_ipv6"} 1"#,
            r#"den_edge_guest_play_refused_total{code="public_media_cast"} 2"#,
            r#"den_edge_guest_play_refused_total{code="too_many_sources"} 1"#,
            r#"den_edge_guest_play_refused_total{code="public_media_unavailable"} 0"#,
            r#"den_edge_public_media_hint_wanted_total{who="guest"} 1"#,
            r#"den_edge_public_media_wide_total{reason="cast",who="guest"} 0"#,
            r#"den_edge_public_media_wide_total{reason="ipv6",who="guest"} 0"#,
            r#"den_edge_public_media_wide_total{reason="unreached",who="guest"} 0"#,
        ] {
            assert!(metrics.contains(counted), "{counted} in {metrics}");
        }
    }

    /// A guest seen over IPv6 plays from the IPv4 address its page reports, opened for that one address; without a
    /// usable report it is refused as before. The report never reaches remux, and counts against the grant's sources.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_guest_over_ipv6_plays_from_the_ipv4_address_its_page_reports() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        fn session(_: &str) -> (StatusCode, &'static str, String) {
            (
                StatusCode::CREATED,
                "application/json",
                json!({ "playlist": "/remux/s/id/sig/master.m3u8" }).to_string(),
            )
        }
        let dir = temp_dir();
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
                let _ = sent.send(line);
                stream.into_inner().write_all(b"ok\n").await.unwrap();
            }
        });
        let (base, seen) = addon(session).await;
        let h = Harness::in_dir_with(temp_dir(), move |s| {
            s.relays = crate::parse_relays(&format!("/remux={base}, /scout={base}"));
            s.remux_edge_secret = Some("s".into());
            s.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
            s.trusted_proxies = vec![IpAddr::from([192, 168, 1, 9])];
            s.public_media_base = Some("https://203.0.113.4".into());
            s.public_media_socket = Some(socket);
        });
        let h = members_only(h).await;
        let (gid, header) =
            redeemed(&h, json!({ "addons": ["scout"], "installs": { "scout": SCOUT } })).await;
        let body = |extra: Value| {
            let mut body = json!({ "scout": format!("https://den.example/scout/~{gid}") });
            body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            body
        };
        let start = |source: &'static str, body: Value| {
            let (h, header) = (&h, header.clone());
            async move {
                h.send(
                    "POST",
                    "/remux/session",
                    Some(body.to_string()),
                    &[
                        (HEADER, &header),
                        ("host", "den.example"),
                        ("content-type", "application/json"),
                        ("x-forwarded-for", source),
                    ],
                )
                .await
            }
        };
        let error = |resp: Response| async move { (resp.status(), body_json(resp).await["error"].clone()) };
        let ipv6_refused = (StatusCode::SERVICE_UNAVAILABLE, json!("public_media_ipv6"));

        // Seen over IPv6 with a global IPv4 hint: opened for that address alone, logged as `hint`.
        let resp = start("2001:db8::7", body(json!({ "ipv4Hint": "8.8.8.8" }))).await;
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(resp.extensions().get::<crate::handler::ListenerScope>().map(|s| s.0), Some("hint"));
        let asked: Value = serde_json::from_str(opened.recv().await.unwrap().trim()).unwrap();
        assert_eq!(asked, json!({ "open": true, "source": "8.8.8.8", "scope": "browser" }));
        let relayed: Value = serde_json::from_str(&seen.lock().unwrap().last().unwrap().2).unwrap();
        assert!(relayed.get("ipv4Hint").is_none() && relayed.get("noHint").is_none(), "{relayed}");

        // The page's retry after a hinted session failed to play: today's refusal, and nothing reaches remux.
        let before = seen.lock().unwrap().len();
        let retry = body(json!({ "ipv4Hint": "8.8.8.8", "noHint": true }));
        assert_eq!(error(start("2001:db8::7", retry).await).await, ipv6_refused);
        // A hint that is not one global IPv4 address is not used, and the guest is refused as before.
        for hint in [
            json!("10.0.0.1"),
            json!("100.64.0.1"),
            json!("192.0.2.1"),
            json!("8.8.8.8/32"),
            json!("8.8.8.8:443"),
            json!(134744072),
        ] {
            let resp = start("2001:db8::7", body(json!({ "ipv4Hint": hint }))).await;
            assert_eq!(error(resp).await, ipv6_refused, "{hint}");
        }
        assert_eq!(seen.lock().unwrap().len(), before);

        // Seen over IPv4, the observed address wins whatever the page says.
        let resp = start("203.0.113.1", body(json!({ "ipv4Hint": "9.9.9.9" }))).await;
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(resp.extensions().get::<crate::handler::ListenerScope>().map(|s| s.0), Some("browser"));
        let asked: Value = serde_json::from_str(opened.recv().await.unwrap().trim()).unwrap();
        assert_eq!(asked["source"], "203.0.113.1");

        // Hinted addresses count against the grant's sources with observed ones, under their own code.
        for hint in ["9.9.9.9", "1.1.1.1"] {
            let resp = start("2001:db8::7", body(json!({ "ipv4Hint": hint }))).await;
            assert_eq!(resp.status(), StatusCode::CREATED, "{hint}");
        }
        let resp = start("2001:db8::7", body(json!({ "ipv4Hint": "1.0.0.1" }))).await;
        assert_eq!(error(resp).await, (StatusCode::TOO_MANY_REQUESTS, json!("hint_limit")));
        let known = start("2001:db8::8", body(json!({ "ipv4Hint": "8.8.8.8" }))).await;
        assert_eq!(known.status(), StatusCode::CREATED, "a known address still plays");

        let metrics = h.state.metrics.render();
        for counted in [
            r#"den_edge_public_media_hinted_total{who="guest"} 4"#,
            r#"den_edge_public_media_hinted_total{who="member"} 0"#,
            r#"den_edge_public_media_hint_rejected_total{reason="malformed"} 3"#,
            r#"den_edge_public_media_hint_rejected_total{reason="not_global"} 3"#,
            r#"den_edge_public_media_hint_rejected_total{reason="limit"} 1"#,
            r#"den_edge_guest_play_refused_total{code="hint_limit"} 1"#,
            r#"den_edge_guest_play_refused_total{code="public_media_ipv6"} 7"#,
            r#"den_edge_public_media_wide_total{reason="ipv6",who="guest"} 0"#,
        ] {
            assert!(metrics.contains(counted), "{counted} in {metrics}");
        }
    }

    #[tokio::test]
    async fn a_guests_session_without_a_public_media_listener_is_refused_as_unavailable() {
        let (base, _) = addon(|_| (StatusCode::CREATED, "application/json", "{}".into())).await;
        let h = Harness::in_dir_with(temp_dir(), move |s| {
            s.relays = crate::parse_relays(&format!("/remux={base}, /scout={base}"));
            s.remux_edge_secret = Some("s".into());
            s.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        });
        let h = members_only(h).await;
        let (gid, header) =
            redeemed(&h, json!({ "addons": ["scout"], "installs": { "scout": SCOUT } })).await;
        let body = json!({ "scout": format!("https://den.example/scout/~{gid}") });
        let resp = h
            .send(
                "POST",
                "/remux/session",
                Some(body.to_string()),
                &[(HEADER, &header), ("host", "den.example"), ("content-type", "application/json")],
            )
            .await;
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body_json(resp).await["error"], "public_media_unavailable");
        let metrics = h.state.metrics.render();
        let counted = r#"den_edge_guest_play_refused_total{code="public_media_unavailable"} 1"#;
        assert!(metrics.contains(counted), "{metrics}");
    }

    #[tokio::test]
    async fn revoking_and_expiring_end_the_grants_remux_sessions_once() {
        let (h, seen) = relaying(remux_reply, Some("edge-secret")).await;
        let (gid, _) = redeemed(&h, json!({ "accessDays": 1 })).await;
        let (revoked, _) = redeemed_second(&h).await;

        let kills = |seen: &Seen| -> Vec<(String, String)> {
            seen.lock()
                .unwrap()
                .iter()
                .filter(|(path, _, _)| path == "/remux/admin/kill")
                .map(|(_, headers, body)| {
                    (headers["x-den-edge-secret"].to_str().unwrap().to_owned(), body.clone())
                })
                .collect()
        };
        assert_eq!(host_call(&h, "DELETE", &format!("/{revoked}"), None).await.0, StatusCode::NO_CONTENT);
        assert_eq!(
            kills(&seen),
            vec![("edge-secret".into(), json!({ "owner": format!("grant:{revoked}") }).to_string())]
        );

        sweep(&h.state).await;
        assert_eq!(
            kills(&seen).len(),
            1,
            "the revoked grant is not killed again, and the live one not at all"
        );

        h.advance(DAY_MS);
        sweep(&h.state).await;
        assert_eq!(kills(&seen).len(), 2);
        assert_eq!(kills(&seen)[1].1, json!({ "owner": format!("grant:{gid}") }).to_string());
        sweep(&h.state).await;
        assert_eq!(kills(&seen).len(), 2, "once");

        // Extended and expiring again, it is ended again.
        host_call(&h, "PUT", &format!("/{gid}"), Some(json!({ "accessDays": 2 }))).await;
        sweep(&h.state).await;
        h.advance(DAY_MS);
        sweep(&h.state).await;
        assert_eq!(kills(&seen).len(), 3);
    }

    #[tokio::test]
    async fn a_failed_kill_is_tried_again_and_an_unset_secret_is_quiet() {
        // Nothing listens: the kill fails and stays owed.
        let h = Harness::in_dir_with(temp_dir(), |s| {
            s.relays = crate::parse_relays(EVERY_RELAY);
            s.remux_edge_secret = Some("s".into());
        });
        let h = members_only(h).await;
        let (gid, _) = invited(&h, json!({ "codeExpiresAt": 1_000_000 + DAY_MS })).await;
        h.advance(DAY_MS);
        sweep(&h.state).await;
        assert!(!load(&h.state, &gid).await.unwrap().unwrap().remux_kill_acked);

        let quiet = harness().await;
        let (gid, _) = invited(&quiet, json!({})).await;
        assert_eq!(host_call(&quiet, "DELETE", &format!("/{gid}"), None).await.0, StatusCode::NO_CONTENT);
        assert!(
            load(&quiet.state, &gid).await.unwrap().unwrap().remux_kill_acked,
            "nothing to end counts as ended"
        );
    }

    #[tokio::test]
    async fn a_failed_kill_is_not_retried_past_the_longest_remux_session() {
        fn unavailable(path: &str) -> (StatusCode, &'static str, String) {
            assert_eq!(path, "/remux/admin/kill");
            (StatusCode::SERVICE_UNAVAILABLE, "application/json", json!({ "error": "stopped" }).to_string())
        }
        let (h, seen) = relaying(unavailable, Some("edge-secret")).await;
        let (gid, _) = redeemed(&h, json!({})).await;
        assert_eq!(host_call(&h, "DELETE", &format!("/{gid}"), None).await.0, StatusCode::NO_CONTENT);
        assert_eq!(seen.lock().unwrap().len(), 1);

        h.advance(REMUX_SESSION_MAX_MS);
        sweep(&h.state).await;
        assert_eq!(seen.lock().unwrap().len(), 1, "nothing from the revoked session can still be alive");
    }

    #[tokio::test]
    async fn a_revocation_kill_survives_edge_and_remux_restarts() {
        let dir = temp_dir();
        let probe = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = probe.local_addr().unwrap();
        drop(probe); // den-remux is stopped when the grant is revoked.
        let base = format!("http://{addr}");

        let gid = {
            let relay = base.clone();
            let h = members_only(Harness::in_dir_with(dir.clone(), move |s| {
                s.relays = crate::parse_relays(&format!(
                    "/remux={relay}, /scout=http://127.0.0.1:9, /atlas=http://127.0.0.1:9"
                ));
                s.remux_edge_secret = Some("edge-secret".into());
            }))
            .await;
            let (gid, _) = redeemed(&h, json!({})).await;
            assert_eq!(host_call(&h, "DELETE", &format!("/{gid}"), None).await.0, StatusCode::NO_CONTENT);
            let stored = load(&h.state, &gid).await.unwrap().unwrap();
            assert!(
                stored.remux_kill_for.is_some() && !stored.remux_kill_acked,
                "the failed kill is durable"
            );
            gid
        }; // den-edge restarts too.

        let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = Arc::clone(&calls);
        let app = axum::Router::new().fallback(move |req: Request| {
            let counted = Arc::clone(&counted);
            async move {
                if req.uri().path() == "/remux/admin/kill" {
                    counted.fetch_add(1, Ordering::Relaxed);
                }
                StatusCode::OK
            }
        });
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let restarted = |relay: String| {
            Harness::in_dir_with(dir.clone(), move |s| {
                s.relays = crate::parse_relays(&format!("/remux={relay}"));
                s.remux_edge_secret = Some("edge-secret".into());
            })
        };
        let h = restarted(base.clone());
        sweep(&h.state).await;
        assert_eq!(calls.load(Ordering::Relaxed), 1, "remux receives the kill after both services return");
        assert!(load(&h.state, &gid).await.unwrap().unwrap().remux_kill_acked);
        drop(h);

        let h = restarted(base);
        sweep(&h.state).await;
        assert_eq!(calls.load(Ordering::Relaxed), 1, "the durable acknowledgement prevents another kill");
    }

    #[tokio::test]
    async fn an_ended_grant_is_reaped_thirty_days_later() {
        let h = harness().await;
        let (gid, header) = redeemed(&h, json!({ "accessDays": 1 })).await;
        h.advance(DAY_MS + REAP_MS - 1);
        sweep(&h.state).await;
        assert_eq!(
            host_call(&h, "GET", "", None).await.1["grants"][0]["status"],
            "expired",
            "kept for the host"
        );
        assert_eq!(
            h.send("GET", "/grant/addons", None, &grant_headers(&header)).await.status(),
            StatusCode::GONE
        );
        h.advance(1);
        sweep(&h.state).await;
        assert_eq!(host_call(&h, "GET", "", None).await.1["grants"], json!([]));
        assert!(h.state.store.get(NS, &key(&gid)).await.unwrap().is_none());
        assert_eq!(
            h.send("GET", "/grant/addons", None, &grant_headers(&header)).await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(host_call(&h, "PUT", &format!("/{gid}"), Some(json!({}))).await.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn every_grant_route_has_a_label_a_method_list_and_cors() {
        use crate::handler::route_label;
        assert_eq!(route_label(&format!("/lib/{LIB}/grants")), "/lib/:id/grants");
        assert_eq!(route_label(&format!("/lib/{LIB}/grants/deadbeef")), "/lib/:id/grants/:gid");
        assert_eq!(route_label("/grant/redeem"), "/grant/redeem");
        assert_eq!(route_label("/grant/addons"), "/grant/addons");
        assert_eq!(route_label("/grant/deadbeef"), "/grant/:gid");
        assert_eq!(route_label(&format!("/lib/{LIB}/batch")), "/lib/:id/batch");

        let h = harness().await;
        let claim = member();
        let put =
            h.send("PUT", &format!("/lib/{LIB}/grants"), None, &[("x-den-library-member", &claim)]).await;
        assert_eq!(put.status(), StatusCode::METHOD_NOT_ALLOWED);
        let post = h
            .send("POST", &format!("/lib/{LIB}/grants/deadbeef"), None, &[("x-den-library-member", &claim)])
            .await;
        assert_eq!(post.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(h.send("POST", "/grant/addons", None, &[]).await.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(
            h.send("GET", "/grant/deadbeef", None, &[]).await.status(),
            StatusCode::METHOD_NOT_ALLOWED
        );

        let mut h = Harness::new();
        Arc::get_mut(&mut h.state).unwrap().web_origins = vec!["https://box.example".into()];
        let preflight = h
            .send(
                "OPTIONS",
                "/grant/addons",
                None,
                &[("origin", "https://box.example"), ("access-control-request-method", "GET")],
            )
            .await;
        let allowed = preflight.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS].to_str().unwrap();
        assert!(allowed.contains("x-den-grant"), "{allowed}");
    }

    #[tokio::test]
    async fn the_guest_routes_answer_on_every_name_a_browser_or_a_tv_may_use() {
        let mut h = Harness::new();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        state.api_hosts = crate::parse_hosts("API_HOSTS", "api.den.example");
        for host in ["den.example", "api.den.example", "192.168.1.2:8094"] {
            let resp = h
                .send(
                    "POST",
                    "/grant/redeem",
                    Some("{}".into()),
                    &[("host", host), ("content-type", "application/json")],
                )
                .await;
            assert_eq!(
                body_json(resp).await,
                json!({ "error": "invalid_code" }),
                "{host}: reached the handler"
            );
        }
    }

    // ---- usage counts

    fn edge_secret(h: &mut Harness) {
        Arc::get_mut(&mut h.state).unwrap().remux_edge_secret = Some("remux-shares-this".into());
    }

    #[tokio::test]
    async fn a_start_and_a_usage_report_count_once_each_never_a_title() {
        let mut h = harness().await;
        edge_secret(&mut h);
        let (gid, _) = redeemed(&h, json!({})).await;

        record_start(&h.state, &gid).await;
        record_start(&h.state, &gid).await;
        let reported = h
            .send(
                "POST",
                "/grant/usage",
                Some(json!({ "gid": gid, "seconds": 1800, "title": "Arrival" }).to_string()),
                &[("x-den-edge-secret", "remux-shares-this"), ("content-type", "application/json")],
            )
            .await;
        assert_eq!(reported.status(), StatusCode::NO_CONTENT);

        let (status, listed) = host_call(&h, "GET", "", None).await;
        assert_eq!(status, StatusCode::OK);
        let grant = &listed["grants"][0];
        assert_eq!(grant["playsTotal"], 2, "{grant}");
        assert_eq!(grant["hoursTotal"], 0, "30 minutes rounds down");
        assert_eq!(grant["playsThisMonth"], 2);
        assert_eq!(grant["hoursThisMonth"], 0);
        // A report's extra fields (a title, here) are never read, let alone kept: only `gid` and `seconds` matter.
        assert!(!listed.to_string().contains("Arrival"));
        let raw = h.state.store.get(NS, &key(&gid)).await.unwrap().unwrap();
        assert!(
            !String::from_utf8_lossy(&raw).contains("Arrival"),
            "the record on disk names no title either"
        );
    }

    #[tokio::test]
    async fn a_usage_report_needs_the_one_secret_remux_already_holds() {
        let mut h = harness().await;
        edge_secret(&mut h);
        let (gid, _) = redeemed(&h, json!({})).await;
        let body = json!({ "gid": gid, "seconds": 60 }).to_string();

        // No secret, and the wrong one: both answer as a route that doesn't exist, same as every other guest gate.
        assert_eq!(
            h.send("POST", "/grant/usage", Some(body.clone()), &[("content-type", "application/json")])
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            h.send(
                "POST",
                "/grant/usage",
                Some(body),
                &[("x-den-edge-secret", "nope"), ("content-type", "application/json")]
            )
            .await
            .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(host_call(&h, "GET", "", None).await.1["grants"][0]["playsTotal"], 0);

        // It is never answered to a guest's own credential either: `/grant/usage` takes only the shared secret.
        let header = format!("{gid}:not-a-real-device-secret");
        assert_eq!(
            h.send("GET", "/grant/addons", None, &grant_headers(&header)).await.status(),
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn usage_rolls_into_a_fresh_month_and_keeps_the_running_total() {
        let mut h = harness().await;
        edge_secret(&mut h);
        let (gid, _) = redeemed(&h, json!({})).await;

        record_start(&h.state, &gid).await;
        assert_eq!(host_call(&h, "GET", "", None).await.1["grants"][0]["playsThisMonth"], 1);

        // Past the month this grant started in: the running total holds, "this month" starts over.
        h.advance(32 * DAY_MS);
        record_start(&h.state, &gid).await;
        let grant = host_call(&h, "GET", "", None).await.1["grants"][0].clone();
        assert_eq!(grant["playsTotal"], 2, "{grant}");
        assert_eq!(grant["playsThisMonth"], 1, "the new month's own count, not last month's carried over");
    }

    #[test]
    fn a_months_bucket_rolls_at_a_utc_boundary_and_a_known_date_lands_right() {
        // 2026-01-01T00:00:00Z and the millisecond before it: two different months, exactly at midnight.
        let jan_2026 = 1_767_225_600_000;
        assert_eq!(month_index(jan_2026), 2026 * 12);
        assert_eq!(month_index(jan_2026 - 1), 2026 * 12 - 1);
        // A leap day (2024-02-29), still read as February.
        assert_eq!(month_index(1_709_164_800_000), 2024 * 12 + 1);
    }

    #[test]
    fn at_most_twelve_months_are_kept_the_newest_always_among_them() {
        let mut usage = Usage::default();
        for i in 0..20u64 {
            usage.start(i * 31 * DAY_MS);
        }
        assert_eq!(usage.months.len(), MAX_MONTHS);
        assert_eq!(usage.starts, 20);
        let newest = month_index(19 * 31 * DAY_MS);
        assert!(usage.months.iter().any(|b| b.month == newest));
    }

    #[test]
    fn a_single_report_cannot_run_a_months_hours_away() {
        let mut usage = Usage::default();
        usage.seconds(0, 999_999_999);
        assert!(usage.seconds <= DAY_MS / 1000, "{}", usage.seconds);
        usage.seconds(0, 0);
        assert_eq!(usage.seconds, DAY_MS / 1000, "a zero report adds nothing");
    }

    #[tokio::test]
    async fn revoking_a_grant_keeps_its_counts_until_the_record_itself_is_reaped() {
        let mut h = harness().await;
        edge_secret(&mut h);
        let (gid, _) = redeemed(&h, json!({})).await;
        record_start(&h.state, &gid).await;

        assert_eq!(host_call(&h, "DELETE", &format!("/{gid}"), None).await.0, StatusCode::NO_CONTENT);
        let raw = h.state.store.get(NS, &key(&gid)).await.unwrap().unwrap();
        let record: Record = serde_json::from_slice(&raw).unwrap();
        assert_eq!(record.usage.starts, 1, "revoking clears devices and installs, never usage");

        // Only the sweep's reap, long after, drops the count along with the rest of the record.
        h.advance(REAP_MS + DAY_MS);
        sweep(&h.state).await;
        assert!(h.state.store.get(NS, &key(&gid)).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn usage_survives_a_restart_because_it_lives_in_the_grant_record() {
        let dir = temp_dir();
        let gid = {
            let mut h = members_only(Harness::in_dir_with(dir.clone(), |s| {
                s.relays = crate::parse_relays(EVERY_RELAY)
            }))
            .await;
            edge_secret(&mut h);
            let (gid, _) = redeemed(&h, json!({})).await;
            record_start(&h.state, &gid).await;
            record_start(&h.state, &gid).await;
            gid
        };
        let h = Harness::in_dir(dir);
        let raw = h.state.store.get(NS, &key(&gid)).await.unwrap().unwrap();
        let record: Record = serde_json::from_slice(&raw).unwrap();
        assert_eq!(record.usage.starts, 2);
    }

    // ---- a guest's own library, and a second device (oxyc/den-edge#390)

    const GLIB: &str = "fedcba9876543210fedcba9876543210";
    const GLIB2: &str = "00112233445566778899aabbccddeeff";
    const GTOKEN: &str = "the-guests-write-token";

    fn token_hash(token: &str) -> String {
        b64url(&Sha256::digest(token.as_bytes()))
    }

    async fn reserve(h: &Harness, header: &str, id: &str, token: &str) -> (StatusCode, Value) {
        let body = json!({ "id": id, "tokenHash": token_hash(token) }).to_string();
        let resp = h
            .send(
                "POST",
                "/grant/library",
                Some(body),
                &[(HEADER, header), ("content-type", "application/json")],
            )
            .await;
        let status = resp.status();
        (status, body_json(resp).await)
    }

    /// A first write to library `id` with `token`: what starts it, when it is let.
    async fn first_write(h: &Harness, id: &str, token: &str) -> (StatusCode, Value) {
        first_write_at(h, id, token, 0).await
    }

    async fn first_write_at(h: &Harness, id: &str, token: &str, base: u64) -> (StatusCode, Value) {
        let body = json!({ "writes": [{ "k": "bbbbbbbbbbbbbbbb", "base": base, "v": "c1" }] }).to_string();
        let resp =
            h.send("POST", &format!("/lib/{id}/batch"), Some(body), &[("x-den-library-token", token)]).await;
        let status = resp.status();
        (status, body_json(resp).await)
    }

    async fn read_changes(h: &Harness, id: &str, token: &str) -> StatusCode {
        h.send("GET", &format!("/lib/{id}/changes"), None, &[("x-den-library-token", token)]).await.status()
    }

    #[tokio::test]
    async fn a_live_guest_starts_one_library_and_a_stranger_cannot() {
        let h = harness().await;
        let (_, header) = redeemed(&h, json!({})).await;
        let closed = (StatusCode::FORBIDDEN, json!({ "error": "new_libraries_closed" }));

        assert_eq!(first_write(&h, GLIB, GTOKEN).await, closed, "no reservation, no library");
        assert_eq!(reserve(&h, &header, GLIB, GTOKEN).await.0, StatusCode::NO_CONTENT);
        assert_eq!(
            reserve(&h, &header, GLIB, GTOKEN).await.0,
            StatusCode::NO_CONTENT,
            "the same pair again, so a lost answer can be retried"
        );
        assert_eq!(first_write(&h, GLIB, "someone-elses-token").await, closed, "bound to the reserved key");
        let (status, conflicted) = first_write_at(&h, GLIB, GTOKEN, 1).await;
        assert_eq!(status, StatusCode::OK);
        assert!(conflicted["applied"].as_array().unwrap().is_empty());
        assert!(
            is_guest_library(&h.state, GLIB).await.unwrap(),
            "provenance precedes the first activity commit"
        );
        assert_eq!(first_write(&h, GLIB, GTOKEN).await.0, StatusCode::OK);
        assert!(is_guest_library(&h.state, GLIB).await.unwrap());
        assert_eq!(read_changes(&h, GLIB, GTOKEN).await, StatusCode::OK);
        assert_eq!(reserve(&h, &header, GLIB2, GTOKEN).await, closed, "one library per grant");
        assert_eq!(first_write(&h, GLIB2, GTOKEN).await, closed);
        assert_eq!(
            reserve(&h, &header, GLIB, "another-token").await,
            closed,
            "nor the same library under another key"
        );
    }

    /// Under `visitors` anyone starts a library, but only as a visitor's; the one a live grant reserved is the
    /// guest's own household library, as it is under `members`.
    #[tokio::test]
    async fn under_visitors_a_reserved_library_is_a_households_and_any_other_a_visitors() {
        let mut h = harness().await;
        Arc::get_mut(&mut h.state).unwrap().new_libraries = crate::library::NewLibraries::Visitors;
        let (_, header) = redeemed(&h, json!({})).await;
        assert_eq!(reserve(&h, &header, GLIB, GTOKEN).await.0, StatusCode::NO_CONTENT);
        assert_eq!(first_write(&h, GLIB, GTOKEN).await.0, StatusCode::OK);
        assert_eq!(first_write(&h, GLIB2, GTOKEN).await.0, StatusCode::OK, "anyone else starts a visitor's");

        let reserved = format!("{GLIB}:{GTOKEN}");
        let other = format!("{GLIB2}:{GTOKEN}");
        assert!(crate::library::is_household_member(&h.state, Some(&reserved)).await);
        assert!(crate::library::is_member(&h.state, Some(&other)).await);
        assert!(!crate::library::is_household_member(&h.state, Some(&other)).await);
    }

    #[tokio::test]
    async fn a_second_grant_cannot_claim_a_library_another_grant_reserved() {
        let h = harness().await;
        let (_, first) = redeemed(&h, json!({})).await;
        let (second_gid, second_code) = invited(&h, json!({ "name": "Two" })).await;
        assert_eq!(redeem_with(&h, &second_code, SECRET2).await.0, StatusCode::OK);
        let second = format!("{second_gid}:{SECRET2}");
        assert_eq!(reserve(&h, &first, GLIB, GTOKEN).await.0, StatusCode::NO_CONTENT);
        assert_eq!(reserve(&h, &second, GLIB, "mine").await.0, StatusCode::FORBIDDEN);
        assert_eq!(first_write(&h, GLIB, "mine").await.0, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn an_unknown_expired_or_revoked_grant_cannot_reserve_a_library() {
        let h = harness().await;
        let (gid, header) = redeemed(&h, json!({ "accessDays": 1 })).await;
        assert_eq!(reserve(&h, &format!("{gid}:wrong-secret"), GLIB, GTOKEN).await.0, StatusCode::NOT_FOUND);
        assert_eq!(reserve(&h, "deadbeef:whatever", GLIB, GTOKEN).await.0, StatusCode::NOT_FOUND);
        assert_eq!(
            h.send("POST", "/grant/library", Some("{}".into()), &[]).await.status(),
            StatusCode::NOT_FOUND
        );
        let bad = h
            .send(
                "POST",
                "/grant/library",
                Some(json!({ "id": "nope", "tokenHash": "x" }).to_string()),
                &[(HEADER, &header)],
            )
            .await;
        assert_eq!(bad.status(), StatusCode::BAD_REQUEST);

        h.advance(DAY_MS);
        let (status, said) = reserve(&h, &header, GLIB, GTOKEN).await;
        assert_eq!((status, said["error"].clone()), (StatusCode::GONE, json!("grant_expired")));
        assert_eq!(first_write(&h, GLIB, GTOKEN).await.0, StatusCode::FORBIDDEN, "nothing was reserved");

        let (revoked, header) = redeemed_second(&h).await;
        assert_eq!(host_call(&h, "DELETE", &format!("/{revoked}"), None).await.0, StatusCode::NO_CONTENT);
        assert_eq!(reserve(&h, &header, GLIB, GTOKEN).await.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn revoking_a_grant_leaves_the_guests_library_working() {
        let h = harness().await;
        let (gid, header) = redeemed(&h, json!({})).await;
        assert_eq!(reserve(&h, &header, GLIB, GTOKEN).await.0, StatusCode::NO_CONTENT);
        assert_eq!(first_write(&h, GLIB, GTOKEN).await.0, StatusCode::OK);

        assert_eq!(host_call(&h, "DELETE", &format!("/{gid}"), None).await.0, StatusCode::NO_CONTENT);
        let gone = h.send("GET", "/grant/addons", None, &grant_headers(&header)).await;
        assert_eq!(gone.status(), StatusCode::NOT_FOUND, "the host's addons are gone");
        assert_eq!(read_changes(&h, GLIB, GTOKEN).await, StatusCode::OK, "the library is still readable");
        assert_eq!(first_write(&h, GLIB, GTOKEN).await.0, StatusCode::OK, "and writable");

        // Not even the reaping of the grant record, a month on, touches a library that was started.
        h.advance(REAP_MS + DAY_MS);
        sweep(&h.state).await;
        assert!(h.state.store.get(NS, &key(&gid)).await.unwrap().is_none());
        assert!(
            is_guest_library(&h.state, GLIB).await.unwrap(),
            "guest provenance outlives the invite record"
        );
        assert_eq!(read_changes(&h, GLIB, GTOKEN).await, StatusCode::OK);
    }

    #[tokio::test]
    async fn a_reservation_made_before_a_revoke_still_starts_the_library() {
        let h = harness().await;
        let (gid, header) = redeemed(&h, json!({})).await;
        assert_eq!(reserve(&h, &header, GLIB, GTOKEN).await.0, StatusCode::NO_CONTENT);
        assert_eq!(host_call(&h, "DELETE", &format!("/{gid}"), None).await.0, StatusCode::NO_CONTENT);
        assert_eq!(first_write(&h, GLIB, GTOKEN).await.0, StatusCode::OK);
    }

    #[tokio::test]
    async fn a_reservation_is_dropped_with_an_unstarted_grants_record() {
        let h = harness().await;
        let (gid, header) = redeemed(&h, json!({})).await;
        assert_eq!(reserve(&h, &header, GLIB, GTOKEN).await.0, StatusCode::NO_CONTENT);
        assert_eq!(host_call(&h, "DELETE", &format!("/{gid}"), None).await.0, StatusCode::NO_CONTENT);
        h.advance(REAP_MS + DAY_MS);
        sweep(&h.state).await;
        assert!(h.state.store.get(NS, &library_key(GLIB)).await.unwrap().is_none());
        assert_eq!(first_write(&h, GLIB, GTOKEN).await.0, StatusCode::FORBIDDEN);
    }

    async fn ticket(h: &Harness, header: &str) -> (StatusCode, Value) {
        let resp = h.send("POST", "/grant/device-ticket", None, &grant_headers(header)).await;
        let status = resp.status();
        (status, body_json(resp).await)
    }

    async fn spend(h: &Harness, ticket: &str, secret: &str) -> (StatusCode, Value) {
        let hash = b64url(&Sha256::digest(secret.as_bytes()));
        h.call("POST", "/grant/device", Some(json!({ "ticket": ticket, "secretHash": hash }))).await
    }

    #[tokio::test]
    async fn a_ticket_admits_one_more_device_once() {
        let h = harness().await;
        let (gid, header) = redeemed(&h, json!({ "devices": 2 })).await;
        let (status, made) = ticket(&h, &header).await;
        assert_eq!(status, StatusCode::OK);
        let code = made["ticket"].as_str().unwrap().to_owned();
        assert!(!made.to_string().contains(SECRET), "no secret of the laptop's is in the answer");

        let (status, admitted) = spend(&h, &code, SECRET2).await;
        assert_eq!(status, StatusCode::OK, "{admitted}");
        assert_eq!(admitted["gid"], json!(gid));
        assert_eq!(admitted["addons"], json!(["scout", "atlas"]));
        assert!(!admitted.to_string().contains(SECRET2));
        let second = format!("{gid}:{SECRET2}");
        let addons = h.send("GET", "/grant/addons", None, &grant_headers(&second)).await;
        assert_eq!(addons.status(), StatusCode::OK, "the phone holds the grant on a secret of its own");
        let listed = host_call(&h, "GET", "", None).await.1["grants"][0].clone();
        assert_eq!(listed["deviceCount"], json!(2));

        let invalid = (StatusCode::NOT_FOUND, json!({ "error": "invalid_ticket" }));
        assert_eq!(
            spend(&h, &code, "a-third-device-secret-of-43-chars-0000000").await,
            invalid,
            "single use"
        );
    }

    #[tokio::test]
    async fn a_ticket_needs_a_live_redeemed_grant_and_its_own_secret() {
        let h = harness().await;
        let (gid, header) = redeemed(&h, json!({ "devices": 3, "accessDays": 1 })).await;
        assert_eq!(ticket(&h, &format!("{gid}:not-the-secret")).await.0, StatusCode::NOT_FOUND);
        assert_eq!(h.send("POST", "/grant/device-ticket", None, &[]).await.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            h.send("GET", "/grant/device-ticket", None, &[]).await.status(),
            StatusCode::METHOD_NOT_ALLOWED
        );

        let code = ticket(&h, &header).await.1["ticket"].as_str().unwrap().to_owned();
        let (revoked, rheader) = redeemed_second(&h).await;
        let rcode = ticket(&h, &rheader).await.1["ticket"].as_str().unwrap().to_owned();
        assert_eq!(host_call(&h, "DELETE", &format!("/{revoked}"), None).await.0, StatusCode::NO_CONTENT);
        let invalid = (StatusCode::NOT_FOUND, json!({ "error": "invalid_ticket" }));
        assert_eq!(spend(&h, &rcode, SECRET2).await, invalid, "a revoked grant admits no one");

        // The laptop's own hash presented as a "new" device adds nothing: it is already one.
        assert_eq!(spend(&h, &code, SECRET).await.0, StatusCode::OK);
        let listed = host_call(&h, "GET", "", None).await.1;
        let mine =
            listed["grants"].as_array().unwrap().iter().find(|g| g["gid"] == json!(gid)).unwrap().clone();
        assert_eq!(mine["deviceCount"], json!(1));

        let (_, expiring) = ticket(&h, &header).await;
        let expiring = expiring["ticket"].as_str().unwrap().to_owned();
        h.advance(TICKET_MS);
        assert_eq!(spend(&h, &expiring, SECRET2).await, invalid, "a ticket lapses");
        h.advance(DAY_MS);
        assert_eq!(ticket(&h, &header).await.0, StatusCode::GONE, "and an ended grant mints none");
    }

    #[tokio::test]
    async fn a_full_grant_answers_devices_full_and_keeps_the_ticket_for_a_raised_limit() {
        let h = harness().await;
        let (gid, header) = redeemed(&h, json!({})).await;
        let code = ticket(&h, &header).await.1["ticket"].as_str().unwrap().to_owned();
        let (status, full) = spend(&h, &code, SECRET2).await;
        assert_eq!(
            (status, full["error"].clone(), full["name"].clone()),
            (StatusCode::CONFLICT, json!("devices_full"), json!("Sam"))
        );
        let phone = format!("{gid}:{SECRET2}");
        assert_eq!(
            h.send("GET", "/grant/addons", None, &grant_headers(&phone)).await.status(),
            StatusCode::NOT_FOUND
        );

        assert_eq!(
            host_call(&h, "PUT", &format!("/{gid}"), Some(json!({ "devices": 2 }))).await.0,
            StatusCode::OK
        );
        assert_eq!(
            spend(&h, &code, SECRET2).await.0,
            StatusCode::OK,
            "the host raised it, and the ticket was still good"
        );
    }

    #[tokio::test]
    async fn a_grant_keeps_a_few_tickets_and_the_oldest_makes_way() {
        let h = harness().await;
        let (_, header) = redeemed(&h, json!({ "devices": 5 })).await;
        let mut codes = Vec::new();
        for _ in 0..=MAX_TICKETS {
            codes.push(ticket(&h, &header).await.1["ticket"].as_str().unwrap().to_owned());
            h.advance(1000);
        }
        let invalid = (StatusCode::NOT_FOUND, json!({ "error": "invalid_ticket" }));
        assert_eq!(spend(&h, &codes[0], SECRET2).await, invalid);
        assert_eq!(spend(&h, codes.last().unwrap(), SECRET2).await.0, StatusCode::OK);
    }

    #[tokio::test]
    async fn the_new_guest_routes_have_labels_and_methods() {
        use crate::handler::route_label;
        assert_eq!(route_label("/grant/library"), "/grant/library");
        assert_eq!(route_label("/grant/device-ticket"), "/grant/device-ticket");
        assert_eq!(route_label("/grant/device"), "/grant/device");
        let h = harness().await;
        for path in ["/grant/library", "/grant/device-ticket", "/grant/device"] {
            assert_eq!(
                h.send("GET", path, None, &[]).await.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "{path}"
            );
        }
    }
}
