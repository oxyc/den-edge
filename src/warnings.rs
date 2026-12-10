//! doesthedogdie's content warnings through this origin (`GET /warnings/imdb/<tt…>`), kept for everyone.
//!
//! A browser cannot ask doesthedogdie itself: the key travels in an `x-api-key` header, which makes the request
//! preflight, and they answer no preflight and send no `Access-Control-Allow-Origin`. The TV can, because a native
//! request is not CORS-checked.
//!
//! So den-edge asks, and keeps what it learns. A title's warnings are stored once, under its IMDb id, and shown to
//! whoever opens the title in the app, a visitor included. Every answer is `private`, so no shared cache passes it
//! on, and a visitor who is not a member, a live guest or a caller with a key of their own reads at a browsing pace
//! (`ANON_BURST`, `ANON_PER_MINUTE`), so the route is no bulk copy of their data. Who is asking also decides whether a
//! question may leave the box: a caller's own key is spent on its own question, and a member of a library here gets
//! the household's (env `DOESTHEDOGDIE_KEY`). Anyone else is answered from what is kept, or not at all, so a visitor
//! never spends one.
//!
//! Their API terms (doesthedogdie.com/api/terms) set the rest. The key is never handed out, and only the warnings a
//! page shows are (§3). Nothing kept is served or held past the 30 days they allow before cached data must be
//! refreshed (§3): the next caller who may ask looks it up again, and until then nobody is shown it. Every page that
//! shows the warnings says "Powered by DoesTheDogDie.com" (§6). The free tier allows 30 questions a minute and 5,000 a month, so questions
//! leaving here stay under the first, and the household key is rested when their answer says the second is nearly
//! spent.

use crate::handler::{client_ip, error, raw_json, retry_after};
use crate::metrics::{CacheAccess, CacheStore, Provider, ProviderUpstream};
use crate::tmdb::Failed;
use crate::AppState;
use axum::body::{Body, Bytes};
use axum::extract::Request;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::Response;
use http_body_util::Full;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::time::{Duration, SystemTime};

const API: &str = "https://www.doesthedogdie.com/api/v3";
/// The header their API takes a key in, and the only one that travels from the caller.
const KEY_HEADER: &str = "x-api-key";
const TIMEOUT: Duration = Duration::from_secs(15);
/// Their largest answer here is one title's topic votes, or the topic list.
const MAX_ANSWER_BYTES: usize = 2 * 1024 * 1024;
/// A normalized answer can contain material from both bounded upstream answers: the title and the topic table.
const MAX_CACHE_BYTES: usize = 2 * MAX_ANSWER_BYTES;
/// A fresh answer larger than the durable-cache ceiling is still useful to its caller, but constructing or sending
/// one must remain bounded even when many stats repeat one enormous topic name. Past this it is refused.
const MAX_RESPONSE_BYTES: usize = 2 * MAX_CACHE_BYTES;
/// Questions per address per minute, kept or not. A detail page asks one.
const PER_WINDOW: u32 = 60;
/// Questions that may leave the box in a minute on one key. Counted per key, because a caller's key is whatever it
/// sends: counted together, any string in `x-api-key` spent the minute's allowance and a household member's question
/// was refused behind it.
///
/// Half the free tier's 30, in fixed minute windows (`throttled_per_minute`): the end of one window and the start of
/// the next can together send twice this within 60 s, and that stays inside the 30. Counted as a sliding window
/// (`throttled_at`) 25 never passed 30 either, but the count cleared only after a whole minute without a question, so
/// a household asking steadily under the rate — a cold title every ten seconds — was refused within minutes.
const UPSTREAM_PER_MINUTE: u32 = 15;
/// Questions that may leave the box in a minute on callers' own keys, all of them together. A made-up key is a new
/// allowance of `UPSTREAM_PER_MINUTE`, so without this what the box asked doesthedogdie had no ceiling. The
/// household's key is not counted here, so no caller's key can spend it.
const CALLERS_PER_MINUTE: u32 = 30;
/// Titles an anonymous visitor may open at once, then `ANON_PER_MINUTE` a minute after that, per address. A detail
/// page asks one title, so a visitor paging quickly through a row stays well inside it.
pub(crate) const ANON_BURST: u32 = 40;
const ANON_PER_MINUTE: u32 = 30;
const DAY: Duration = Duration::from_secs(86_400);
/// How long anything kept is served: the 30 days their terms allow before cached data must be refreshed.
const FRESH: Duration = Duration::from_secs(30 * 86_400);
/// How long "doesthedogdie has no such title" is believed. A week: titles are added to it all the time.
const ABSENT_TTL: Duration = Duration::from_secs(7 * 86_400);
/// A kept "no such title". No answer of theirs has this shape.
const ABSENT: &[u8] = b"{\"den_absent\":true}";
/// Below this many questions left in their month, the household key is rested for a day, so the last of the
/// month's allowance stays with the callers who bring their own.
const MONTH_RESERVE: u64 = 100;
/// How long a browser keeps a title's warnings that were not kept here.
const UNKEPT_MAX_AGE: Duration = Duration::from_secs(60);
/// The topic names and categories every title's votes are joined with.
const TOPICS_FILE: &str = "topics.json";

/// What a kept answer is worth right now.
#[derive(Debug, PartialEq, Eq)]
enum Kept {
    /// A remembered "no such title", still believed.
    Absent,
    Fresh,
    /// Nothing usable, including a title past its 30 days.
    Cold,
}

fn verdict(absent: bool, age: Duration) -> Kept {
    match (absent, age) {
        (true, age) if age < ABSENT_TTL => Kept::Absent,
        (false, age) if age < FRESH => Kept::Fresh,
        _ => Kept::Cold,
    }
}

/// `tt` and up to ten digits: the one thing a path here may carry, and the name a title is kept under.
pub(crate) fn valid_imdb(id: &str) -> bool {
    id.strip_prefix("tt")
        .is_some_and(|n| (1..=10).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()))
}

pub async fn handle(state: &AppState, req: Request, rid: &str) -> Response {
    if !matches!(*req.method(), Method::GET | Method::HEAD) {
        return json(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed");
    }
    let own = match callers_key(&req) {
        Ok(key) => key,
        Err(refused) => return *refused,
    };
    let member =
        req.headers().get(crate::library::MEMBER_HEADER).and_then(|v| v.to_str().ok()).map(str::to_owned);
    let path = req.uri().path().trim_start_matches("/warnings").to_owned();
    let ip = client_ip(state, &req);
    if let Some(wait) = crate::link::throttled_per_minute(state, &format!("warnings:{ip}"), PER_WINDOW) {
        return retry_after(StatusCode::TOO_MANY_REQUESTS, &error("rate_limited"), wait);
    }
    if path == "/check" {
        return check(state, own, rid).await;
    }
    let Some(imdb) = path.strip_prefix("/imdb/").filter(|id| valid_imdb(id)).map(str::to_owned) else {
        return json(StatusCode::NOT_FOUND, "not_found");
    };
    // Kept warnings are shown to whoever opens a title in the app (§3 allows display to end users). What §3 forbids is
    // handing their data out as data, so a visitor who is not one of the app's known users — a library member, a
    // guest holding a live grant, or a caller with a key of their own — reads at a browsing pace and no faster: a
    // walk over the catalogue is refused long before it is a copy.
    let grant = req.headers().get(crate::grants::HEADER).and_then(|v| v.to_str().ok()).map(str::to_owned);
    if !may_read(state, grant.as_deref(), member.as_deref(), own.is_some()).await {
        if let Some(wait) =
            crate::link::throttled_bucket(state, &format!("warnings-anon:{ip}"), ANON_BURST, ANON_PER_MINUTE)
        {
            return retry_after(StatusCode::TOO_MANY_REQUESTS, &error("rate_limited"), wait);
        }
    }

    let asked = req.headers();
    let file = state.warnings_cache_dir.as_ref().map(|dir| dir.join(format!("{imdb}.json")));
    let kept = match &file {
        Some(file) => crate::cache::open_json(file, MAX_CACHE_BYTES).await,
        None => None,
    };
    if let Some(body) = kept {
        let age = body.age();
        match verdict(body.matches(ABSENT), age) {
            Kept::Absent => {
                state.metrics.provider_cache_access(Provider::Warnings, CacheAccess::Negative);
                return absent_private();
            }
            Kept::Fresh => {
                state.metrics.provider_cache_access(Provider::Warnings, CacheAccess::Fresh);
                return answer_file(state, body, FRESH.saturating_sub(age), "hit", asked);
            }
            Kept::Cold => {}
        }
    }
    // Nothing kept that may be served. Only a caller who may spend a question gets one asked; anyone else is told
    // there is nothing.
    let Some(key) = spendable(state, member.as_deref(), own, state.warnings_key.as_ref()).await else {
        state.metrics.provider_cache_access(Provider::Warnings, CacheAccess::Cold);
        return json(StatusCode::NOT_FOUND, "not_cached");
    };
    let mut asking = match &file {
        Some(file) => {
            let asking = match crate::tmdb::one_asking(file, &key.whose()).await {
                Ok(asking) => asking,
                Err(refusal) => {
                    state.metrics.provider_cache_access(Provider::Warnings, CacheAccess::Cold);
                    return *refusal;
                }
            };
            // A question for this title that got here first has kept its answer by now.
            if let Some(body) = crate::cache::open_json(file, MAX_CACHE_BYTES).await {
                let age = body.age();
                match verdict(body.matches(ABSENT), age) {
                    Kept::Absent => {
                        state.metrics.provider_cache_access(Provider::Warnings, CacheAccess::Negative);
                        return absent_private();
                    }
                    Kept::Fresh => {
                        state.metrics.provider_cache_access(Provider::Warnings, CacheAccess::Fresh);
                        return answer_file(state, body, FRESH.saturating_sub(age), "hit", asked);
                    }
                    Kept::Cold => {}
                }
            }
            Some(asking)
        }
        None => None,
    };
    state.metrics.provider_cache_access(Provider::Warnings, CacheAccess::Cold);
    match lookup(state, &imdb, &key, rid).await {
        Ok(Some((fresh, true))) => keep_counted(state, file.as_deref(), fresh, "miss", asked).await,
        // Named without the topic table: shown now, and asked for again rather than kept for 30 days without it.
        Ok(Some((fresh, false))) => {
            state.metrics.provider_cache_store(Provider::Warnings, CacheStore::Skipped);
            answer(fresh, UNKEPT_MAX_AGE, "miss", SystemTime::now(), asked)
        }
        Ok(None) => forget(state, file.as_deref()).await,
        Err(refused) => match &mut asking {
            Some(asking) => *asking.failed(refused).await,
            None => *refused,
        },
    }
}

/// Whether this caller is one of the app's users: one with a key of their own, a member of a library here, or a
/// guest whose grant is live.
async fn may_read(state: &AppState, grant: Option<&str>, member: Option<&str>, own_key: bool) -> bool {
    if own_key || crate::library::is_household_member(state, member).await {
        return true;
    }
    grant.is_some() && crate::grants::authenticate(state, grant, None).await.is_ok()
}

/// "There is no such title", which is believed here for days, so a browser may believe it for an hour. Shared with
/// `ratings.rs`. Only this 404 is kept: `not_cached` is a visitor's answer and changes the moment a member asks.
pub(crate) fn absent() -> Response {
    let mut resp = raw_json(StatusCode::NOT_FOUND, Body::from(error("not_found").to_string()), false);
    resp.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=3600"));
    resp.extensions_mut().insert(crate::handler::ErrorCode("not_found".to_owned()));
    resp
}

/// The caller's own key (`x-api-key`), when it sent something that could be one.
pub(crate) fn callers_key(req: &Request) -> Result<Option<String>, Box<Response>> {
    match req.headers().get(KEY_HEADER).map(|v| v.to_str().map(str::to_owned)) {
        None => Ok(None),
        Some(Ok(key)) if !key.is_empty() && key.len() <= 256 && key.bytes().all(|b| b.is_ascii_graphic()) => {
            Ok(Some(key))
        }
        Some(_) => Err(refused(StatusCode::BAD_REQUEST, "bad_key")),
    }
}

/// A key this request may spend: the caller's own, or `household` for a member of a library here. Shared with
/// `ratings.rs`, which lends OMDb's the same way.
pub(crate) async fn spendable(
    state: &AppState,
    member: Option<&str>,
    own: Option<String>,
    household: Option<&String>,
) -> Option<Key> {
    if let Some(key) = own {
        return Some(Key { value: key, household: false });
    }
    let household = household?;
    crate::library::is_household_member(state, member)
        .await
        .then(|| Key { value: household.clone(), household: true })
}

pub(crate) struct Key {
    pub(crate) value: String,
    /// The household's, which is rested when the service says so and never blamed on the caller.
    pub(crate) household: bool,
}

impl Key {
    /// Whose key this is, without the key: the household's, or a caller's by a digest of it.
    pub(crate) fn whose(&self) -> String {
        if self.household {
            "household".to_owned()
        } else {
            crate::hex(&Sha256::digest(self.value.as_bytes())[..8])
        }
    }
}

/// Settings' "Save & validate": the caller's key, asked their cheapest question. 204 when it works.
async fn check(state: &AppState, own: Option<String>, rid: &str) -> Response {
    let Some(value) = own else { return json(StatusCode::UNAUTHORIZED, "no_key") };
    match ask(state, "/itemtypes", &Key { value, household: false }, rid).await {
        Ok(_) => raw_json(StatusCode::NO_CONTENT, Body::empty(), true),
        Err(refused) => *refused,
    }
}

/// One title's warnings, joined with the topic names: `Some` body, and whether it may be kept — not when the topic
/// table named nothing, so it lacks every category and spoiler flag — or `None` when doesthedogdie has no title with
/// this IMDb id.
async fn lookup(
    state: &AppState,
    imdb: &str,
    key: &Key,
    rid: &str,
) -> Result<Option<(Bytes, bool)>, Box<Response>> {
    let found = ask(state, &format!("/items?imdb={imdb}"), key, rid).await?;
    let Some(id) = item_id(&found, imdb) else { return Ok(None) };
    let topics = topics(state, key, rid).await?;
    let item = ask(state, &format!("/items/{id}"), key, rid).await?;
    if item.is_null() {
        return Ok(None);
    }
    let Some(body) = normalized_bytes(id, &item, &topics, MAX_RESPONSE_BYTES) else {
        return Err(refused(StatusCode::BAD_GATEWAY, "warnings_answer_too_large"));
    };
    Ok(Some((body, named(&topics))))
}

/// The search answer's item for exactly this IMDb id. Their search is an array; an `items` object is taken too.
fn item_id(found: &Value, imdb: &str) -> Option<u64> {
    let items = found.as_array().or_else(|| found.get("items").and_then(Value::as_array))?;
    items
        .iter()
        .find(|item| item.get("imdbId").and_then(Value::as_str) == Some(imdb))
        .and_then(|item| item.get("id").and_then(Value::as_u64))
        .filter(|id| *id > 0)
}

/// topic id → `{name, category, spoiler}`, kept for 30 days: every title's votes name their topics by id alone.
async fn topics(state: &AppState, key: &Key, rid: &str) -> Result<Value, Box<Response>> {
    let file = state.warnings_cache_dir.as_ref().map(|dir| dir.join(TOPICS_FILE));
    let kept = match &file {
        Some(file) => crate::tmdb::read(file).await,
        None => None,
    };
    if let Some((body, age, _)) = kept {
        if age < FRESH {
            if let Ok(table) = serde_json::from_slice(&body) {
                return Ok(table);
            }
        }
    }
    let mut asking = match &file {
        Some(file) => {
            let asking = crate::tmdb::one_asking(file, &key.whose()).await?;
            // Every cold title needs the table, so a burst of them asked for it at once, two questions apiece.
            if let Some((body, age, _)) = crate::tmdb::read(file).await {
                if age < FRESH {
                    if let Ok(table) = serde_json::from_slice(&body) {
                        return Ok(table);
                    }
                }
            }
            Some(asking)
        }
        None => None,
    };
    let asked = async {
        let topics = ask(state, "/topics", key, rid).await?;
        let categories = ask(state, "/topiccategories", key, rid).await?;
        Ok(topic_table(&topics, &categories))
    };
    let table = match (asked.await, &mut asking) {
        (Ok(table), _) => table,
        (Err(refused), Some(asking)) => return Err(asking.failed(refused).await),
        (Err(refused), None) => return Err(refused),
    };
    // A table naming no topic is not an answer: doesthedogdie names hundreds. Kept, a bad answer (an error in a 200, a
    // changed shape) named every title's warnings by nothing but their own field for 30 days. It is used for the
    // title asking, which is named by its votes' own names (`normalize`) and not kept either (`lookup`).
    if named(&table) {
        if let Some(file) = &file {
            let attempt = state.metrics.provider_store_started(Provider::Warnings);
            let result = if crate::tmdb::write(file, &Bytes::from(table.to_string())).await {
                CacheStore::Stored
            } else {
                CacheStore::Failed
            };
            attempt.finished(result);
        } else {
            state.metrics.provider_cache_store(Provider::Warnings, CacheStore::Skipped);
        }
    }
    Ok(table)
}

fn named(table: &Value) -> bool {
    table.as_object().is_some_and(|table| !table.is_empty())
}

fn topic_table(topics: &Value, categories: &Value) -> Value {
    let names: Map<String, Value> = categories
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| Some((c.get("id")?.as_u64()?.to_string(), c.get("name")?.clone())))
        .collect();
    let table: Map<String, Value> = topics
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| {
            let id = t.get("id")?.as_u64()?;
            let category =
                t.get("topicCategoryId").and_then(Value::as_u64).and_then(|c| names.get(&c.to_string()));
            Some((
                id.to_string(),
                json!({
                    "name": t.get("name")?,
                    "category": category,
                    "spoiler": t.get("isSpoiler").and_then(Value::as_bool).unwrap_or(false),
                }),
            ))
        })
        .collect();
    Value::Object(table)
}

/// What is kept and served for a title: its doesthedogdie id and each topic's votes, named. Nothing else of theirs.
fn warning(stat: &Value, topics: &Value) -> Option<Value> {
    let topic_id = stat.get("topicId").and_then(Value::as_u64)?;
    let topic = topics.get(topic_id.to_string());
    let name = topic
        .and_then(|t| t.get("name"))
        .or_else(|| stat.get("topicName"))
        .and_then(Value::as_str)
        .filter(|n| !n.trim().is_empty())?;
    Some(json!({
        "id": topic_id,
        "name": name,
        "category": topic.and_then(|t| t.get("category")).cloned().unwrap_or(Value::Null),
        "spoiler": topic.and_then(|t| t.get("spoiler")).and_then(Value::as_bool).unwrap_or(false),
        "yes": stat.get("yesSum").and_then(Value::as_u64).unwrap_or(0),
        "no": stat.get("noSum").and_then(Value::as_u64).unwrap_or(0),
    }))
}

fn warnings<'a>(item: &'a Value, topics: &'a Value) -> impl Iterator<Item = Value> + 'a {
    item.get("topicItemStats")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(move |stat| warning(stat, topics))
}

#[cfg(test)]
fn normalize(id: u64, item: &Value, topics: &Value) -> Value {
    json!({ "id": id, "warnings": warnings(item, topics).collect::<Vec<_>>() })
}

/// Serialize without first building a potentially amplified JSON tree. Each temporary is one warning and the
/// output never grows past `max`, so repeated references to a large topic name cannot turn two bounded upstream
/// bodies into an unbounded allocation.
fn normalized_bytes(id: u64, item: &Value, topics: &Value, max: usize) -> Option<Bytes> {
    let mut out = format!("{{\"id\":{id},\"warnings\":[").into_bytes();
    for (index, warning) in warnings(item, topics).enumerate() {
        let warning = serde_json::to_vec(&warning).ok()?;
        let extra = usize::from(index != 0).checked_add(warning.len())?;
        if out.len().checked_add(extra)?.checked_add(2)? > max {
            return None;
        }
        if index != 0 {
            out.push(b',');
        }
        out.extend_from_slice(&warning);
    }
    out.extend_from_slice(b"]}");
    (out.len() <= max).then(|| Bytes::from(out))
}

/// Ask doesthedogdie. A 404 is `Null` — "no such thing" is an answer — and every other refusal is already the
/// response to give, so a caller holding a kept copy can discard it and serve that instead.
async fn ask(state: &AppState, path: &str, key: &Key, rid: &str) -> Result<Value, Box<Response>> {
    let now = state.now();
    let rest_until = *crate::lock(&state.warnings_rest_until);
    if key.household && now < rest_until {
        return Err(Box::new(retry_after(
            StatusCode::SERVICE_UNAVAILABLE,
            &error("warnings_resting"),
            rest_until - now,
        )));
    }
    // Named by whose key it is, so the map of allowances holds no caller's key.
    let own = format!("warnings:upstream:{}", key.whose());
    let mut busy = crate::link::throttled_per_minute(state, &own, UPSTREAM_PER_MINUTE);
    if busy.is_none() && !key.household {
        busy = crate::link::throttled_per_minute(state, "warnings:upstream:callers", CALLERS_PER_MINUTE);
    }
    if let Some(wait) = busy {
        return Err(Box::new(retry_after(StatusCode::SERVICE_UNAVAILABLE, &error("warnings_busy"), wait)));
    }
    #[cfg(test)]
    if let Some(dtdd) = tests::stand_in(&key.value) {
        return dtdd(path);
    }
    let Some(client) = state.tmdb_client.as_ref() else {
        return Err(refused(StatusCode::NOT_FOUND, "warnings_off"));
    };
    let out = axum::http::Request::builder()
        .method(Method::GET)
        .uri(format!("{API}{path}"))
        .header(header::ACCEPT, "application/json")
        .header(KEY_HEADER, &key.value)
        .header("x-request-id", rid)
        .body(Full::new(Bytes::new()));
    let Ok(out) = out else { return Err(refused(StatusCode::BAD_REQUEST, "bad_request")) };
    let attempt = state.metrics.provider_upstream_started(Provider::Warnings);
    let (status, headers, bytes) =
        match crate::tmdb::exchange(client, out, MAX_ANSWER_BYTES, TIMEOUT, "warnings").await {
            Ok(answer) => answer,
            Err(Failed::Unreachable) => {
                attempt.finished(ProviderUpstream::Failed);
                return Err(refused(StatusCode::BAD_GATEWAY, "warnings_unreachable"));
            }
            Err(Failed::Timeout) => {
                attempt.finished(ProviderUpstream::Failed);
                return Err(refused(StatusCode::GATEWAY_TIMEOUT, "warnings_timeout"));
            }
            Err(Failed::TooLarge | Failed::Unreadable) => {
                attempt.finished(ProviderUpstream::Failed);
                return Err(refused(StatusCode::BAD_GATEWAY, "warnings_answer_unreadable"));
            }
        };
    let number = |name: &str| {
        headers.get(name).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok())
    };
    let month_left = number("x-ratelimit-remaining-month");
    let wait_ms = number("retry-after").map_or(60_000, |secs| secs.saturating_mul(1000));
    if key.household && month_left.is_some_and(|left| left < MONTH_RESERVE) {
        rest(state, now + DAY.as_millis() as u64, "its month is nearly spent");
    }
    match status {
        s if s.is_success() => match serde_json::from_slice(&bytes) {
            Ok(value) => {
                attempt.finished(ProviderUpstream::Updated);
                Ok(value)
            }
            Err(_) => {
                attempt.finished(ProviderUpstream::Failed);
                Err(refused(StatusCode::BAD_GATEWAY, "warnings_answer_unreadable"))
            }
        },
        StatusCode::NOT_FOUND => {
            attempt.finished(ProviderUpstream::Negative);
            Ok(Value::Null)
        }
        // Their body never travels: it may name the key.
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN if !key.household => {
            attempt.finished(ProviderUpstream::Failed);
            Err(refused(StatusCode::UNAUTHORIZED, "key_refused"))
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            attempt.finished(ProviderUpstream::Failed);
            eprintln!(
                "warnings: doesthedogdie refused the household key ({status}) — check DOESTHEDOGDIE_KEY"
            );
            Err(refused(StatusCode::BAD_GATEWAY, "warnings_refused"))
        }
        StatusCode::TOO_MANY_REQUESTS => {
            attempt.finished(ProviderUpstream::Failed);
            if key.household {
                rest(state, now + wait_ms, "it is rate-limited");
            }
            Err(Box::new(retry_after(
                StatusCode::SERVICE_UNAVAILABLE,
                &error("warnings_rate_limited"),
                wait_ms,
            )))
        }
        _ => {
            attempt.finished(ProviderUpstream::Failed);
            Err(refused(StatusCode::BAD_GATEWAY, "warnings_refused"))
        }
    }
}

/// Rest the household key until `until`, saying so once per rest rather than once per refused question.
fn rest(state: &AppState, until: u64, why: &str) {
    let mut rest_until = crate::lock(&state.warnings_rest_until);
    if *rest_until < state.now() {
        eprintln!("warnings: resting the household doesthedogdie key: {why}. Kept titles still serve.");
    }
    *rest_until = (*rest_until).max(until);
}

#[cfg(test)]
async fn keep(file: Option<&Path>, body: Bytes, how: &'static str, asked: &HeaderMap) -> Response {
    let kept = body.len() <= MAX_CACHE_BYTES;
    if let Some(file) = file.filter(|_| kept) {
        crate::cache::write_json(file, &body).await;
    }
    answer(body, if kept { FRESH } else { UNKEPT_MAX_AGE }, how, SystemTime::now(), asked)
}

async fn keep_counted(
    state: &AppState,
    file: Option<&Path>,
    body: Bytes,
    how: &'static str,
    asked: &HeaderMap,
) -> Response {
    let kept = body.len() <= MAX_CACHE_BYTES;
    if kept {
        cache_store(state, file, &body).await;
    } else {
        state.metrics.provider_cache_store(Provider::Warnings, CacheStore::Skipped);
    }
    answer(body, if kept { FRESH } else { UNKEPT_MAX_AGE }, how, SystemTime::now(), asked)
}

async fn cache_store(state: &AppState, file: Option<&Path>, body: &Bytes) {
    let result = match file {
        Some(file) => {
            let attempt = state.metrics.provider_store_started(Provider::Warnings);
            let result = if crate::cache::write_json(file, body).await {
                CacheStore::Stored
            } else {
                CacheStore::Failed
            };
            attempt.finished(result);
            return;
        }
        None => CacheStore::Skipped,
    };
    state.metrics.provider_cache_store(Provider::Warnings, result);
}

async fn forget(state: &AppState, file: Option<&Path>) -> Response {
    cache_store(state, file, &Bytes::from_static(ABSENT)).await;
    absent_private()
}

/// `absent` as this route answers it: private like every other answer here, so no shared cache keeps any of it.
fn absent_private() -> Response {
    let mut resp = absent();
    resp.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
    resp
}

/// `remaining` is what is left of the 30 days. A browser keeps it for a day at most and may show it for up to a day
/// more while it asks again — the two together never past the 30 days.
fn answer(
    body: Bytes,
    remaining: Duration,
    how: &'static str,
    modified: SystemTime,
    asked: &HeaderMap,
) -> Response {
    let mut resp = raw_json(StatusCode::OK, Body::from(body.clone()), false);
    let headers = resp.headers_mut();
    if let Ok(value) = HeaderValue::from_str(&policy(remaining)) {
        headers.insert(header::CACHE_CONTROL, value);
    }
    headers.insert("x-den-warnings", HeaderValue::from_static(how));
    crate::cache::validated(resp, &body, Some(modified), asked)
}

fn answer_file(
    state: &AppState,
    body: crate::cache::JsonFile,
    remaining: Duration,
    how: &'static str,
    asked: &HeaderMap,
) -> Response {
    let mut resp = body.response(&state.mmaps);
    let headers = resp.headers_mut();
    if let Ok(value) = HeaderValue::from_str(&policy(remaining)) {
        headers.insert(header::CACHE_CONTROL, value);
    }
    headers.insert("x-den-warnings", HeaderValue::from_static(how));
    crate::cache::revalidate(resp, asked)
}

fn policy(remaining: Duration) -> String {
    let max_age = remaining.min(DAY);
    let stale = remaining.saturating_sub(max_age).min(DAY);
    // Private: only the app's own users are served, so no shared cache may hand the answer to anyone else.
    if stale.is_zero() {
        format!("private, max-age={}", max_age.as_secs())
    } else {
        format!("private, max-age={}, stale-while-revalidate={}", max_age.as_secs(), stale.as_secs())
    }
}

/// Delete what is past the 30 days: their terms allow keeping cached data no longer than that without a refresh.
pub async fn sweep_forever(state: std::sync::Arc<AppState>) {
    let Some(dir) = state.warnings_cache_dir.clone() else { return };
    loop {
        crate::tmdb::sweep_provider_cache(&dir, FRESH, &state.metrics, Provider::Warnings).await;
        tokio::time::sleep(DAY).await;
    }
}

fn json(status: StatusCode, code: &str) -> Response {
    crate::handler::json_reply(status, &error(code))
}

fn refused(status: StatusCode, code: &str) -> Box<Response> {
    Box::new(json(status, code))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handler::tests::{body_json, temp_dir, Harness};
    use std::time::SystemTime;

    #[test]
    fn only_an_imdb_id_names_a_title() {
        assert!(valid_imdb("tt0050798"));
        assert!(!valid_imdb("tt"));
        assert!(!valid_imdb("nm0000001"));
        assert!(!valid_imdb("tt12345678901"));
        assert!(!valid_imdb("tt1/../topics"));
    }

    #[test]
    fn a_kept_title_is_served_for_30_days_and_no_longer() {
        assert_eq!(verdict(false, DAY), Kept::Fresh);
        assert_eq!(verdict(false, FRESH + DAY), Kept::Cold);
        assert_eq!(verdict(true, DAY), Kept::Absent);
        assert_eq!(verdict(true, ABSENT_TTL + DAY), Kept::Cold, "an old 'no such title' is asked again");
    }

    /// A browser's copy, kept and then shown while it is asked again, never outlives the 30 days since the fetch.
    #[test]
    fn a_browser_keeps_warnings_no_longer_than_the_terms_allow() {
        assert_eq!(policy(FRESH), "private, max-age=86400, stale-while-revalidate=86400");
        assert_eq!(policy(DAY + DAY / 2), "private, max-age=86400, stale-while-revalidate=43200");
        assert_eq!(policy(Duration::from_secs(3600)), "private, max-age=3600");
    }

    #[test]
    fn the_search_answer_is_taken_only_for_the_same_imdb_id() {
        let found = json!([{ "id": 2, "imdbId": "tt2" }, { "id": 10752, "imdbId": "tt0050798" }]);
        assert_eq!(item_id(&found, "tt0050798"), Some(10752));
        assert_eq!(item_id(&found, "tt9"), None, "a similar title is not this one");
        assert_eq!(item_id(&json!({ "items": [{ "id": 5, "imdbId": "tt5" }] }), "tt5"), Some(5));
        assert_eq!(item_id(&Value::Null, "tt5"), None);
    }

    #[test]
    fn votes_are_kept_with_their_topic_named_and_nothing_else() {
        let topics = topic_table(
            &json!([
                { "id": 153, "name": "a dog dies", "topicCategoryId": 56, "keywords": "…" },
                { "id": 9, "name": "a sad ending", "topicCategoryId": 22, "isSpoiler": true },
            ]),
            &json!([{ "id": 56, "name": "Animal Injury or Death" }, { "id": 22, "name": "Sad & Stressful Themes" }]),
        );
        let item = json!({
            "id": 10752,
            "overview": "…",
            "topicItemStats": [
                { "topicId": 153, "topicName": "a dog dies", "yesSum": 57, "noSum": 3, "numComments": 7 },
                { "topicId": 9, "yesSum": 4, "noSum": 0 },
                { "topicId": 777, "topicName": "a topic the table has not heard of", "yesSum": 2, "noSum": 1 },
                { "topicId": 778, "yesSum": 2, "noSum": 1 },
            ],
        });
        let expected = json!({ "id": 10752, "warnings": [
            { "id": 153, "name": "a dog dies", "category": "Animal Injury or Death", "spoiler": false, "yes": 57, "no": 3 },
            { "id": 9, "name": "a sad ending", "category": "Sad & Stressful Themes", "spoiler": true, "yes": 4, "no": 0 },
            { "id": 777, "name": "a topic the table has not heard of", "category": null, "spoiler": false, "yes": 2, "no": 1 },
        ]});
        assert_eq!(normalize(10752, &item, &topics), expected);
        let bytes = normalized_bytes(10752, &item, &topics, MAX_RESPONSE_BYTES).unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), expected);
        assert!(normalized_bytes(10752, &item, &topics, 32).is_none(), "the serializer stops at its cap");
    }

    #[tokio::test]
    async fn an_oversized_normalized_answer_is_served_briefly_but_not_cached() {
        use http_body_util::BodyExt;

        let dir = temp_dir();
        let file = dir.join("tt0050798.json");
        let body = Bytes::from(vec![b' '; MAX_CACHE_BYTES + 1]);
        let response = keep(Some(&file), body.clone(), "miss", &HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "private, max-age=60");
        assert!(!file.exists(), "an answer outside the durable ceiling is never kept");
        assert_eq!(response.into_body().collect().await.unwrap().to_bytes().len(), body.len());
    }

    fn aged(file: &Path, age: Duration) {
        let handle = std::fs::File::options().write(true).open(file).unwrap();
        handle.set_modified(SystemTime::now() - age).unwrap();
    }

    /// What is kept is served, privately and for no longer than 30 days, to a visitor as to a caller with a key of its
    /// own. A visitor spends nothing: what is not kept is simply not there.
    #[tokio::test]
    async fn kept_warnings_are_served_privately_and_a_visitor_never_asks_doesthedogdie() {
        let cache = temp_dir();
        let h = Harness::in_dir_with(temp_dir(), |state| {
            state.warnings_cache_dir = Some(cache.clone());
            state.warnings_key = Some("household".into());
        });
        let visitor = || h.send("GET", "/warnings/imdb/tt0050798", None, &[]);
        let own = ("x-api-key", "own-key");
        let owns = [own];
        let reader = || h.send("GET", "/warnings/imdb/tt0050798", None, &owns);

        let resp = visitor().await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        assert_eq!(body_json(resp).await, json!({ "error": "not_cached" }));

        let file = cache.join("tt0050798.json");
        let kept = json!({ "id": 10752, "warnings": [] });
        crate::tmdb::write(&file, &Bytes::from(kept.to_string())).await;
        let resp = visitor().await;
        assert_eq!(resp.status(), StatusCode::OK, "a visitor is shown what is kept");
        assert_eq!(
            resp.headers()[header::CACHE_CONTROL],
            "private, max-age=86400, stale-while-revalidate=86400"
        );
        assert_eq!(body_json(resp).await, kept);

        let resp = reader().await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()["x-den-warnings"], "hit");
        assert_eq!(
            resp.headers()[header::CACHE_CONTROL],
            "private, max-age=86400, stale-while-revalidate=86400"
        );
        let etag = resp.headers()[header::ETAG].to_str().unwrap().to_owned();
        let modified = resp.headers()[header::LAST_MODIFIED].to_str().unwrap().to_owned();
        assert_eq!(body_json(resp).await, kept);

        // A browser holding it is told it is unchanged, under the same policy.
        for (name, value) in [("if-none-match", &etag), ("if-modified-since", &modified)] {
            let resp = h.send("GET", "/warnings/imdb/tt0050798", None, &[(name, value), own]).await;
            assert_eq!(resp.status(), StatusCode::NOT_MODIFIED, "{name}");
            assert_eq!(
                resp.headers()[header::CACHE_CONTROL],
                "private, max-age=86400, stale-while-revalidate=86400"
            );
            assert_eq!(resp.headers()[header::ETAG], etag.as_str());
        }

        aged(&file, FRESH + DAY);
        let resp = reader().await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND, "nothing is served past 30 days");
        assert_ne!(resp.headers().get("x-den-warnings").map(|v| v.as_bytes()), Some(&b"hit"[..]));

        crate::tmdb::write(&file, &Bytes::from_static(ABSENT)).await;
        for resp in [reader().await, visitor().await] {
            assert_eq!(resp.headers()[header::CACHE_CONTROL], "private, max-age=3600");
            assert_eq!(
                body_json(resp).await,
                json!({ "error": "not_found" }),
                "a kept 'no such title' answers as one"
            );
        }

        let metrics = h.state.metrics.render();
        assert!(
            metrics.contains(r#"den_edge_provider_cache_access_total{provider="warnings",result="fresh"} 4"#)
        );
        assert!(metrics
            .contains(r#"den_edge_provider_cache_access_total{provider="warnings",result="negative"} 2"#));
    }

    /// A visitor reads kept warnings at a browsing pace: a burst of titles, then a few a minute, and past that a 429
    /// that says when to come back. A member at the same address is not held to it.
    #[tokio::test]
    async fn a_visitor_reads_at_a_browsing_pace_and_a_walk_over_the_catalogue_is_refused() {
        let cache = temp_dir();
        crate::tmdb::write(
            &cache.join("tt0050798.json"),
            &Bytes::from(json!({ "id": 1, "warnings": [] }).to_string()),
        )
        .await;
        let h = Harness::in_dir_with(temp_dir(), |state| state.warnings_cache_dir = Some(cache.clone()));
        let get = |headers: Vec<(&'static str, String)>| {
            let h = &h;
            async move {
                let headers: Vec<(&str, &str)> = headers.iter().map(|(k, v)| (*k, v.as_str())).collect();
                h.send("GET", "/warnings/imdb/tt0050798", None, &headers).await
            }
        };
        for i in 0..ANON_BURST {
            assert_eq!(get(vec![]).await.status(), StatusCode::OK, "title {i} of a burst");
        }
        let refused = get(vec![]).await;
        assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
        let wait: u64 = refused.headers()[header::RETRY_AFTER].to_str().unwrap().parse().unwrap();
        assert!((1..=2).contains(&wait), "one more title fits within a couple of seconds, not {wait}");
        assert_eq!(body_json(refused).await, json!({ "error": "rate_limited" }));
        let own = vec![("x-api-key", "own-key".to_owned())];
        assert_eq!(get(own).await.status(), StatusCode::OK, "a caller with its own key is not a visitor");
    }

    /// Anyone could send any string as a key, and every question on one spent the same minute's allowance the
    /// household key asks from, so a household member was refused (`warnings_busy`) behind made-up keys.
    #[tokio::test]
    async fn made_up_keys_spend_only_their_own_allowance() {
        let h = Harness::new();
        for n in 0..UPSTREAM_PER_MINUTE {
            let bogus = Key { value: format!("bogus-{}", n % 2), household: false };
            // No client here, so a question that got past the allowance ends at `warnings_off`.
            let refused = ask(&h.state, "/items?imdb=tt1", &bogus, "t").await.err().unwrap();
            assert_eq!(refused.status(), StatusCode::NOT_FOUND, "{n}");
        }
        let household = Key { value: "household".into(), household: true };
        let asked = ask(&h.state, "/items?imdb=tt1", &household, "t").await.err().unwrap();
        assert_eq!(asked.status(), StatusCode::NOT_FOUND, "the household's question went ahead");
        let mut spent = 0;
        for _ in 0..UPSTREAM_PER_MINUTE {
            let one = Key { value: "bogus-0".into(), household: false };
            if ask(&h.state, "/items?imdb=tt1", &one, "t").await.err().unwrap().status()
                == StatusCode::SERVICE_UNAVAILABLE
            {
                spent += 1;
            }
        }
        assert!(spent > 0, "one key is still held to its own allowance");
    }

    /// Counted per key, made-up keys each had a minute of their own, so what this box asked doesthedogdie had no
    /// ceiling at all. And the household's allowance cleared only after a whole minute without a question, so a
    /// household asking steadily under the free tier's rate was refused.
    #[tokio::test]
    async fn every_key_together_is_bounded_and_the_household_asking_steadily_is_never_refused() {
        let h = Harness::new();
        let mut reached = 0;
        for n in 0..200 {
            let bogus = Key { value: format!("made-up-{n}"), household: false };
            if ask(&h.state, "/items?imdb=tt1", &bogus, "t").await.err().unwrap().status()
                == StatusCode::NOT_FOUND
            {
                reached += 1;
            }
        }
        assert_eq!(reached, CALLERS_PER_MINUTE, "callers' keys together are held to their minute");
        let household = Key { value: "household".into(), household: true };
        for n in 0..10 * UPSTREAM_PER_MINUTE {
            let asked = ask(&h.state, "/items?imdb=tt1", &household, "t").await.err().unwrap();
            assert_eq!(asked.status(), StatusCode::NOT_FOUND, "question {n} went ahead");
            h.advance(60_000 / u64::from(UPSTREAM_PER_MINUTE));
        }
    }

    #[tokio::test]
    async fn only_a_title_or_the_key_check_is_asked_for() {
        let h = Harness::new();
        for path in ["/warnings/search?q=x", "/warnings/media/1", "/warnings/imdb/nm1", "/warnings/topics"] {
            assert_eq!(h.send("GET", path, None, &[]).await.status(), StatusCode::NOT_FOUND, "{path}");
        }
        let resp = h.send("GET", "/warnings/check", None, &[]).await;
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED, "a key check needs a key");
        let resp = h.send("GET", "/warnings/check", None, &[("x-api-key", "has spaces")]).await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    type Dtdd = std::sync::Arc<dyn Fn(&str) -> Result<Value, Box<Response>> + Send + Sync>;
    /// A stand-in doesthedogdie per key, so tests running at once each get their own.
    static DTDDS: std::sync::Mutex<Vec<(String, Dtdd)>> = std::sync::Mutex::new(Vec::new());

    pub(super) fn stand_in(key: &str) -> Option<Dtdd> {
        crate::lock(&DTDDS).iter().find(|(k, _)| k == key).map(|(_, dtdd)| std::sync::Arc::clone(dtdd))
    }

    /// A `/topics` answer that named nothing (an error object in a 200) was kept as the topic table for 30 days; then
    /// it failed every cold title with a 502 for as long as doesthedogdie answered so. The title is named by its votes'
    /// own names, and neither it nor the table is kept.
    #[tokio::test]
    async fn a_topic_list_naming_nothing_names_the_title_by_its_votes_and_keeps_neither() {
        let cache = temp_dir();
        let h = Harness::in_dir_with(temp_dir(), |state| state.warnings_cache_dir = Some(cache.clone()));
        let good = std::sync::Arc::new(std::sync::Mutex::new(false));
        let answers = std::sync::Arc::clone(&good);
        let dtdd: Dtdd = std::sync::Arc::new(move |path: &str| {
            Ok(match (path, *crate::lock(&answers)) {
                ("/topics", false) => json!({ "error": "try again" }),
                ("/topics", true) => json!([{ "id": 153, "name": "a dog dies", "topicCategoryId": 56 }]),
                ("/topiccategories", _) => json!([{ "id": 56, "name": "Animal Injury or Death" }]),
                ("/items?imdb=tt0000601", _) => json!([{ "id": 7, "imdbId": "tt0000601" }]),
                (_, _) => {
                    json!({ "topicItemStats": [{ "topicId": 153, "topicName": "a dog dies", "yesSum": 1 }] })
                }
            })
        });
        crate::lock(&DTDDS).push(("topics-key".to_owned(), dtdd));
        let get = || h.send("GET", "/warnings/imdb/tt0000601", None, &[("x-api-key", "topics-key")]);

        let resp = get().await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()[header::CACHE_CONTROL], "private, max-age=60");
        let named = body_json(resp).await;
        assert_eq!(named["warnings"][0]["name"], "a dog dies", "{named}");
        assert_eq!(named["warnings"][0]["category"], Value::Null);
        assert!(!cache.join(TOPICS_FILE).exists(), "the table was not kept");
        assert!(!cache.join("tt0000601.json").exists(), "nor the title named without it");

        *crate::lock(&good) = true;
        let named = body_json(get().await).await;
        assert_eq!(named["warnings"][0]["category"], "Animal Injury or Death", "{named}");
        assert!(cache.join(TOPICS_FILE).exists() && cache.join("tt0000601.json").exists());
    }

    /// Every cold title needs the topic table, and a burst of them each asked doesthedogdie for it, twice over.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_burst_of_cold_titles_asks_for_the_topic_table_once() {
        let cache = temp_dir();
        let h = std::sync::Arc::new(Harness::in_dir_with(temp_dir(), |state| {
            state.warnings_cache_dir = Some(cache.clone())
        }));
        let asked = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = std::sync::Arc::clone(&asked);
        let dtdd: Dtdd = std::sync::Arc::new(move |path: &str| {
            crate::lock(&seen).push(path.to_owned());
            std::thread::sleep(Duration::from_millis(50));
            Ok(match path {
                "/topics" => json!([{ "id": 153, "name": "a dog dies", "topicCategoryId": 56 }]),
                "/topiccategories" => json!([{ "id": 56, "name": "Animal Injury or Death" }]),
                p if p.starts_with("/items?imdb=") => {
                    json!([{ "id": 7, "imdbId": p.trim_start_matches("/items?imdb=") }])
                }
                _ => json!({ "topicItemStats": [{ "topicId": 153, "yesSum": 1, "noSum": 0 }] }),
            })
        });
        crate::lock(&DTDDS).push(("burst-key".to_owned(), dtdd));
        let callers: Vec<_> = ["tt0000501", "tt0000502", "tt0000503", "tt0000501"]
            .into_iter()
            .map(|imdb| {
                let h = std::sync::Arc::clone(&h);
                tokio::spawn(async move {
                    h.send("GET", &format!("/warnings/imdb/{imdb}"), None, &[("x-api-key", "burst-key")])
                        .await
                        .status()
                })
            })
            .collect();
        for caller in callers {
            assert_eq!(caller.await.unwrap(), StatusCode::OK);
        }
        let asked = crate::lock(&asked).clone();
        assert_eq!(asked.iter().filter(|p| *p == "/topics").count(), 1, "{asked:?}");
        assert_eq!(asked.iter().filter(|p| p.starts_with("/items?imdb=tt0000501")).count(), 1, "{asked:?}");
    }
}
