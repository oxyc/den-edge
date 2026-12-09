//! The Den web app's built files (`WEB_DIR`; `/web` in the image), served at `/` beside the API — one origin
//! for the app and its sync, so no CORS and one certificate. A path with no file behind it and no extension
//! is one of the app's own routes and gets `index.html`. Vite's hashed files under `/assets/` are cached for
//! a year; the shell and the service worker revalidate, so a release shows up on the next load, and Cloudflare
//! answers that revalidation itself until a deploy purges it (`cache::release_bound`); the rest of what is
//! unhashed (icons, the share image) is kept a day.
//!
//! The app's routes must not reuse an API path (`/settings`, `/plugins`, `/link/…`): the API answers first.

use axum::body::{Body, Bytes};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::Response;
use http_body::{Frame, SizeHint};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::{Mutex, OnceLock};
use std::task::{ready, Context, Poll};
use std::time::SystemTime;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, ReadBuf};

// The only inline script in the app shell: its one retry when the shell's own startup files are missing, and its
// parser-time personalized lead preload and static hero insertion. A hash keeps the shared shell cacheable and
// grants no other inline script permission. The test below binds this value to web/index.html's bytes.
const EARLY_HERO_SCRIPT: &str = "'sha256-8PruvLOn2A1fYttPM2wjM++zWiFzgyDHfRgRktbYsZg='";
#[cfg(test)]
const EARLY_HERO_SHA256: [u8; 32] = [
    240, 250, 238, 188, 179, 167, 216, 13, 95, 98, 219, 79, 51, 108, 35, 51, 239, 179, 90, 33, 115, 131, 32,
    199, 125, 24, 17, 146, 214, 216, 177, 152,
];

/// One source of `CSP_MEDIA_ORIGINS`: `https://`, a host that may start with one `*.` wildcard label, and an
/// optional port. Anything else (a path, another scheme, a bare `*`, a character that could end the directive) is
/// refused, so the variable can widen the policy only to named https hosts.
pub fn csp_source(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("https://") else { return false };
    let (host, port) = match rest.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (rest, None),
    };
    let labels = host.strip_prefix("*.").unwrap_or(host);
    let host_ok = labels.contains('.')
        && labels.split('.').all(|label| {
            !label.is_empty()
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        });
    let port_ok = port.is_none_or(|p| !p.is_empty() && p.len() <= 5 && p.bytes().all(|b| b.is_ascii_digit()));
    host_ok && port_ok
}

/// The sources of `CSP_MEDIA_ORIGINS` (space- or comma-separated), each checked by [`csp_source`]; the rest are
/// reported and dropped.
pub fn parse_csp_media_origins(value: &str) -> Vec<String> {
    let mut sources: Vec<String> = Vec::new();
    for source in value.split(|c: char| c.is_whitespace() || c == ',').filter(|s| !s.is_empty()) {
        if !csp_source(source) {
            eprintln!("CSP_MEDIA_ORIGINS: ignoring {source:?}: not an https host with an optional port");
        } else if !sources.iter().any(|kept| kept == source) {
            sources.push(source.to_owned());
        }
    }
    sources
}

/// What the app may load and call: itself — its addons too, which it asks through this origin (`relay.rs`, or
/// `tailscale serve` on the tailnet) — TMDB's images and API, OMDb's ratings (both BYOK, straight from the
/// browser), YouTube's embed for trailers, YouTube's own media hosts — den-reel's `/direct` hands the page a
/// googlevideo URL so the trailer streams from there instead of crossing the homelab twice — Apple's preview
/// host, whose trailers are streamed from their CDN rather than kept here, which is what their terms ask —
/// and den-remux's
/// video: `blob:` for hls.js, which hands the video element a MediaSource.
///
/// `media` is den-remux's and den-reel's https origins from the routes table (already checked to be bare
/// origins). Reel's were missing, and a trailer is fetched from reel itself — so on the public and tailnet
/// names the policy refused every one of them, which a page reports only as a media load that failed.
///
/// `CSP_MEDIA_ORIGINS` (see [`parse_csp_media_origins`]) adds the origins the routes table cannot name, to both
/// `media-src` and `connect-src`; it is empty unless the deployment sets it. It holds what belongs to a
/// deployment or a provider, not to the app: a wildcard for a tailnet (`https://*.ts.net:8443`), a media CDN zone
/// the page streams HLS from, a rotating direct-media zone bound to its listener port.
///
/// A tailnet wildcard is the case that needs the variable most. On the public name the table deliberately
/// withholds den-remux — a stranger is told nothing about a household's tailnet — so the page falls back to the
/// tailnet address it stored for itself, and a policy built from the table has no entry for it. A wildcard
/// rather than one host because a tailnet's name belongs to its household, not to this box. Keep each source
/// as narrow as the deployment allows: the scheme is always https, and a port bounds a wildcard.
///
/// OMDb is not here either: the IMDb, Rotten Tomatoes and Metacritic figures come through `/ratings/`
/// (`ratings.rs`), which keeps each title for every device.
///
/// doesthedogdie is NOT here, and naming it was a wasted release: the content warnings are fetched with an
/// `x-api-key` header, which makes the browser preflight, and they answer no preflight and send no
/// `Access-Control-Allow-Origin` at all. A page cannot call them however the policy is written — only the TV
/// can, because a native request is not CORS-checked. So `/warnings/` proxies them here (`warnings.rs`) and
/// the page asks this origin, which `'self'` already covers.
///
/// `1.1.1.1` and `api.ipify.org` answer a page with its own IPv4 address (`web/src/lib/ipv4.ts`), which a page
/// seen over IPv6 reports when it starts a public remux session, so the media listener can open for that one
/// address rather than wide. Both are reachable over IPv4 only, and both send `Access-Control-Allow-Origin: *`.
///
/// `api.simkl.com` is the page's own Simkl connection: signing in (`web/src/settings/simkl.ts`) and delivering
/// watched work (`web/src/lib/simklDelivery.ts`), each with the household's own token. Simkl answers the
/// preflight and sends `Access-Control-Allow-Origin: *`. Without it every Simkl call from the page was refused
/// before it left the browser.
///
/// metahub needs BOTH of its hosts named. A chart's art is asked for at `images.metahub.space`, which answers
/// with a redirect to `live.metahub.space` — and a policy is checked against what a redirect arrives at, not
/// only what was asked for, so naming the first alone blocks the picture and the card draws an empty frame.
///
/// `media-src` also takes any `https:` source. At home a trailer plays from the home-network listener
/// (`lanBase`), whose name is the household's own: naming it would publish it to every visitor, and
/// naming it only to a browser at home would miss one seen over IPv6 and one whose kept shell came from away. A
/// media load cannot run script, so the widening is negligible. `connect-src` stays bounded: the page
/// fetches from the home-network listener (its probe, and a Remux session it plays there) only through
/// a zone and port the deployment names in `CSP_MEDIA_ORIGINS`; a trailer from it goes to a bare `<video>`.
fn csp(media: &[String], cast_origin: Option<&str>) -> String {
    let media: String = media.iter().map(|o| format!(" {o}")).collect();
    let cast = cast_origin.map_or(String::new(), |origin| format!(" {origin}"));
    format!(
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' {EARLY_HERO_SCRIPT}; \
         style-src 'self' 'unsafe-inline'; \
         img-src 'self' data: https://image.tmdb.org https://images.metahub.space \
         https://live.metahub.space; \
         media-src 'self' blob: data: https: https://*.googlevideo.com https://video-ssl.itunes.apple.com{media}; \
         connect-src 'self' https://api.themoviedb.org https://1.1.1.1 https://api.ipify.org \
         https://api.simkl.com{media}; \
         frame-src https://www.youtube-nocookie.com{cast}; \
         object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    )
}

/// Whether an origin names a tailnet host. The exact name is a household's own, and putting it in a policy served
/// on a public name publishes it to anyone who loads the page.
fn tailnet(origin: &str) -> bool {
    let rest = origin.split("://").nth(1).unwrap_or(origin);
    let host = rest.split(['/', ':']).next().unwrap_or("");
    host.trim_end_matches('.').to_ascii_lowercase().ends_with(".ts.net")
}

/// The media origins a browser on the public web name is told about: every one except the tailnet's. Nothing
/// is lost by it — `https://*.ts.net:8443` in the policy already allows the tailnet address a household's own
/// page stored for itself, which is the whole reason the wildcard is there. It was meant to replace the exact
/// host on that name rather than stand beside it.
fn public_media(media: &[String]) -> Vec<String> {
    media.iter().filter(|origin| !tailnet(origin)).cloned().collect()
}

/// Which kind of file an answer was, carried on the response for the request log (`file=`): the app's shell, the
/// shell rewritten for a link preview (`meta.rs`), any other file, or nothing there. An extension, not a header.
#[derive(Clone, Copy)]
pub struct Served(pub &'static str);

pub async fn serve(
    state: &std::sync::Arc<crate::AppState>,
    path: &str,
    query: Option<&str>,
    headers: &HeaderMap,
    face: crate::handler::Face,
) -> Response {
    let (kind, mut resp) = serve_file(state, path, query, headers, face).await;
    resp.extensions_mut().insert(Served(kind));
    resp
}

async fn serve_file(
    state: &std::sync::Arc<crate::AppState>,
    path: &str,
    query: Option<&str>,
    headers: &HeaderMap,
    face: crate::handler::Face,
) -> (&'static str, Response) {
    let (dir, files) = match face {
        crate::handler::Face::Tv => (state.tv_web_dir.as_deref(), &state.tv_web_files),
        _ => (state.web_dir.as_deref(), &state.web_files),
    };
    let Some(dir) = dir else { return ("404", not_found()) };
    // Safari rejects a repeated HEAD of the page itself as an access-control failure in some retained-page
    // states. Give the release watcher an ordinary, tiny same-origin GET instead. It must name the exact shell
    // digest (not the semantic version) so an old tab can tell whether its hashed chunks still belong to the
    // deployed build, and it must never be held by the shared edge cache.
    if path == "/__den/release" {
        let file = dir.join("index.html");
        let Some(mut opened) = open(&file).await else { return ("404", not_found()) };
        let Ok((_, etag)) = files.shell(&file, &mut opened).await else {
            return ("404", not_found());
        };
        let release = release(&etag);
        let mut resp = Response::new(Body::from(release.as_bytes().to_vec()));
        let headers = resp.headers_mut();
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
        headers.insert(RELEASE, release);
        return ("release", resp);
    }
    let mut kept: Vec<String> = match face {
        crate::handler::Face::Web | crate::handler::Face::Tv => {
            let mut kept = public_media(&state.media_origins);
            // The DNS-only direct-media origin is configured separately from ROUTES on purpose: Reel metadata and
            // fallback stay on the public edge while only signed bulk bytes use this origin. It is already validated
            // as one bare HTTPS origin at startup; without it in both CSP directives activation succeeds but every
            // native MP4/HLS request is browser-blocked and silently falls back through the edge relay.
            if let Some(origin) = state.public_media_base.as_ref().filter(|origin| !kept.contains(origin)) {
                kept.push(origin.clone());
            }
            if face == crate::handler::Face::Tv {
                if let Some(origin) = state.tv_api_origin.as_ref().filter(|origin| !kept.contains(origin)) {
                    kept.push(origin.clone());
                }
                if let Some(origin) = state.tv_service_origin.as_ref().filter(|origin| !kept.contains(origin))
                {
                    kept.push(origin.clone());
                }
            }
            kept
        }
        _ => state.media_origins.clone(),
    };
    // `CSP_MEDIA_ORIGINS` is added after the tailnet filter above: a wildcard such as `https://*.ts.net:8443`
    // names no household, so it is safe to tell the public name.
    for origin in &state.csp_media_origins {
        if !kept.contains(origin) {
            kept.push(origin.clone());
        }
    }
    let media: &[String] = &kept;
    let Some(relative) = relative(path) else { return ("404", not_found()) };
    let asked = if relative.as_os_str().is_empty() { dir.join("index.html") } else { dir.join(&relative) };
    let immutable = path.starts_with("/assets/");
    if immutable {
        if let Some(resp) =
            prepared(files, &state.mmaps, &asked, media, state.cast_origin.as_deref(), headers).await
        {
            return ("asset", resp);
        }
    }
    let (mut opened, file, immutable) = match open(&asked).await {
        Some(opened) => (opened, asked, immutable),
        // A route in the app, not a file: the app's shell renders it.
        None if !path.rsplit('/').next().unwrap_or("").contains('.') => {
            let index = dir.join("index.html");
            match open(&index).await {
                Some(opened) => (opened, index, false),
                None => return ("404", not_found()),
            }
        }
        None => return ("404", not_found()),
    };
    let cast_origin = state.cast_origin.as_deref();
    let modified = opened.2;
    let shell = file.file_name().is_some_and(|name| name == "index.html");
    let mut build = None;
    let identity = if shell {
        let Ok((bytes, etag)) = files.shell(&file, &mut opened).await else {
            return ("404", not_found());
        };
        let release = release(&etag);
        // The shell says which page this is before any of it has run, for whatever is about to build a link
        // preview from it (`meta.rs`). Injected bytes are served as they are: the gzip sidecar on disk is of
        // the file, not of this answer, and serving it would hand out the generic block to everything that
        // asks for gzip — which is everything.
        if let Some(html) = crate::meta::rewrite(state, &bytes, path, query, headers).await {
            let (etag, length) = (digest(html.as_bytes()), html.len() as u64);
            let mut resp = crate::cache::revalidate(
                respond(Body::from(html), length, etag, &file, false, media, cast_origin),
                headers,
            );
            stamp_release(resp.headers_mut(), release);
            return ("preview", resp);
        }
        build = Some(release);
        Identity::Shell(bytes, etag)
    } else {
        Identity::Disk(opened)
    };
    let mut resp = encoded(files, identity, modified, &file, immutable, media, cast_origin, headers).await;
    if let Some(release) = build {
        stamp_release(resp.headers_mut(), release);
    }
    (if shell { "shell" } else { "asset" }, resp)
}

/// Serve a startup-indexed immutable asset. Validators are resolved before the chosen file is opened, so a 304
/// performs no filesystem I/O; a 200 opens exactly the bytes it streams and never holds the whole body in memory.
async fn prepared(
    files: &Files,
    mmaps: &crate::mmap::Cache,
    file: &Path,
    media: &[String],
    cast_origin: Option<&str>,
    headers: &HeaderMap,
) -> Option<Response> {
    let (br, gzip, identity) = encodings(headers);
    let selected = {
        let all = files.prepared.get()?;
        let plain = all.get(file)?.clone();
        let mut offered = [("br", ".br", br), ("gzip", ".gz", gzip)];
        offered.sort_by_key(|&(_, _, weight)| std::cmp::Reverse(weight));
        let compressed = offered.into_iter().find_map(|(coding, extension, weight)| {
            if weight == 0 || weight < identity {
                return None;
            }
            let sidecar = sidecar(file, extension);
            let representation = all.get(&sidecar)?;
            let fresh = match (plain.modified, representation.modified) {
                (Some(original), Some(compressed)) => compressed >= original,
                _ => false,
            };
            fresh.then(|| (sidecar, representation.clone(), Some(coding)))
        });
        compressed.or_else(|| (identity != 0).then(|| (file.to_owned(), plain, None)))
    };
    let Some((selected, representation, coding)) = selected else {
        let mut response = Response::new(Body::empty());
        *response.status_mut() = StatusCode::NOT_ACCEPTABLE;
        response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        response.headers_mut().insert(header::VARY, HeaderValue::from_static("accept-encoding"));
        return Some(response);
    };
    let mut response =
        respond(Body::empty(), representation.len, representation.etag, file, true, media, cast_origin);
    if let Some(coding) = coding {
        response.headers_mut().insert(header::CONTENT_ENCODING, HeaderValue::from_static(coding));
    }
    response = crate::cache::revalidate(response, headers);
    if response.status() == StatusCode::NOT_MODIFIED {
        return Some(response);
    }
    files.count_prepared_open();
    let opened = open(&selected).await?;
    // A deploy normally replaces the whole web tree, but a hand-written atomic replacement can race this startup
    // index. Never bind the old validator to a newly opened generation; fall through to the ordinary path, which
    // derives metadata from this handle. The mmap cache itself additionally keys the opened inode generation.
    if opened.1 != representation.len || opened.2 != representation.modified {
        return None;
    }
    let body = Body::new(mmaps.body(opened.0, representation.len));
    *response.body_mut() = body;
    Some(response)
}

fn sidecar(file: &Path, extension: &str) -> PathBuf {
    let mut sidecar = file.as_os_str().to_os_string();
    sidecar.push(extension);
    PathBuf::from(sidecar)
}

/// A regular file, opened, with the length and modification time `fstat` gives for it. Both come from the
/// handle that is then read, so an answer's `Content-Length`, `ETag` and bytes all describe the same file even
/// if a new one is renamed into its place meanwhile.
type Opened = (tokio::fs::File, u64, Option<SystemTime>);

async fn open(path: &Path) -> Option<Opened> {
    let file = tokio::fs::File::open(path).await.ok()?;
    let meta = file.metadata().await.ok()?;
    meta.is_file().then(|| (file, meta.len(), meta.modified().ok()))
}

/// The uncompressed representation: the shell from memory, anything else streamed from disk.
enum Identity {
    Shell(Bytes, HeaderValue),
    Disk(Opened),
}

/// How many ETags are kept before the cache starts again. A build is a few hundred files, so this is reached
/// only by a WEB_DIR that has been updated by hand many times over without a restart.
const ETAGS_MAX: usize = 4096;
/// Read and streamed in pieces of this size, so no request holds a whole file.
const CHUNK: usize = 64 * 1024;

/// A file's length and modification time: when both are unchanged, so is what was worked out from its bytes.
type Stamp = (u64, SystemTime);

fn stamp(len: u64, modified: Option<SystemTime>) -> Option<Stamp> {
    modified.map(|modified| (len, modified))
}

/// What is kept of the web app between requests: each file's ETag, and the shell's bytes, which `meta.rs`
/// rewrites per request and so has to hold. Both are keyed by the file's `Stamp`, so a WEB_DIR updated by hand
/// is read again rather than served from here.
#[derive(Default)]
pub struct Files {
    etags: Mutex<HashMap<PathBuf, (Stamp, HeaderValue)>>,
    shell: Mutex<Option<(PathBuf, Stamp, Bytes, HeaderValue)>>,
    /// Vite's content-named assets, indexed once when the process starts. A request can select and validate one
    /// without touching the filesystem; a 200 opens only the representation it is about to stream.
    prepared: OnceLock<HashMap<PathBuf, Prepared>>,
    /// Whole-file reads: a hash for an ETag, or the shell read into memory.
    #[cfg(test)]
    reads: std::sync::atomic::AtomicUsize,
    /// Body-file opens after startup preparation.
    #[cfg(test)]
    prepared_opens: std::sync::atomic::AtomicUsize,
}

#[derive(Clone)]
struct Prepared {
    len: u64,
    modified: Option<SystemTime>,
    etag: HeaderValue,
}

impl Files {
    #[cfg(test)]
    fn count_read(&self) {
        self.reads.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }

    #[cfg(not(test))]
    fn count_read(&self) {}

    #[cfg(test)]
    fn count_prepared_open(&self) {
        self.prepared_opens.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }

    #[cfg(not(test))]
    fn count_prepared_open(&self) {}

    /// Index the immutable, content-named part of a Vite build. The directory is finite and small; keeping only
    /// paths, lengths, dates and digests costs no body-sized memory and removes open/stat/sidecar probes from the
    /// hot path. Deployments replace the container, so these files cannot change during this process's lifetime.
    pub async fn prepare(&self, web: &Path) -> io::Result<usize> {
        let root = web.join("assets");
        let mut dirs = vec![root];
        let mut prepared = HashMap::new();
        while let Some(dir) = dirs.pop() {
            let mut entries = match tokio::fs::read_dir(&dir).await {
                Ok(entries) => entries,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            };
            while let Some(entry) = entries.next_entry().await? {
                let kind = entry.file_type().await?;
                if kind.is_dir() {
                    dirs.push(entry.path());
                    continue;
                }
                if !kind.is_file() {
                    continue;
                }
                let path = entry.path();
                let Some(mut opened) = open(&path).await else { continue };
                let etag = self.hash(&mut opened).await?;
                prepared.insert(path, Prepared { len: opened.1, modified: opened.2, etag });
            }
        }
        let count = prepared.len();
        let _ = self.prepared.set(prepared);
        Ok(self.prepared.get().map_or(count, HashMap::len))
    }

    async fn hash(&self, (file, _, _): &mut Opened) -> io::Result<HeaderValue> {
        self.count_read();
        let mut hasher = Sha256::new();
        let mut buf = vec![0; CHUNK];
        loop {
            let n = file.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        file.rewind().await?;
        Ok(quoted(&hasher.finalize()))
    }

    /// The file's strong ETag: from the cache while its `Stamp` holds, otherwise hashed from the open handle,
    /// which is then rewound for the body.
    async fn etag(&self, path: &Path, opened: &mut Opened) -> io::Result<HeaderValue> {
        let stamp = stamp(opened.1, opened.2);
        if let Some((kept, etag)) = crate::lock(&self.etags).get(path) {
            if Some(*kept) == stamp {
                return Ok(etag.clone());
            }
        }
        let etag = self.hash(opened).await?;
        if let Some(stamp) = stamp {
            let mut etags = crate::lock(&self.etags);
            if etags.len() >= ETAGS_MAX && !etags.contains_key(path) {
                etags.clear();
            }
            etags.insert(path.to_owned(), (stamp, etag.clone()));
        }
        Ok(etag)
    }

    /// The shell's bytes and ETag: from memory while its `Stamp` holds, otherwise read from the open handle.
    async fn shell(
        &self,
        path: &Path,
        (file, len, modified): &mut Opened,
    ) -> io::Result<(Bytes, HeaderValue)> {
        let stamp = stamp(*len, *modified);
        if let Some((kept_path, kept, bytes, etag)) = crate::lock(&self.shell).as_ref() {
            if kept_path == path && Some(*kept) == stamp {
                return Ok((bytes.clone(), etag.clone()));
            }
        }
        self.count_read();
        let mut bytes = Vec::with_capacity(usize::try_from(*len).unwrap_or(0));
        file.read_to_end(&mut bytes).await?;
        let bytes = Bytes::from(bytes);
        let etag = digest(&bytes);
        if let Some(stamp) = stamp {
            *crate::lock(&self.shell) = Some((path.to_owned(), stamp, bytes.clone(), etag.clone()));
        }
        Ok((bytes, etag))
    }
}

/// An opened file as a response body, read a `CHUNK` at a time as the connection takes it. It ends after the
/// length `fstat` gave, which is what `Content-Length` promised; a file cut short under it fails the body
/// rather than sending fewer bytes than were announced.
pub(crate) struct FileBody {
    file: tokio::fs::File,
    left: u64,
    /// Allocated only on the first body poll. Conditional and HEAD responses construct and then discard this body
    /// without paying for a 64 KiB buffer they will never read.
    buf: Option<Box<[u8]>>,
}

impl FileBody {
    fn new((file, left, _): Opened) -> Self {
        Self::from_file(file, left)
    }

    /// Stream an already-open file from its current position, ending after exactly `left` bytes.
    pub(crate) fn from_file(file: tokio::fs::File, left: u64) -> Self {
        FileBody { file, left, buf: None }
    }
}

impl http_body::Body for FileBody {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<io::Result<Frame<Bytes>>>> {
        let this = &mut *self;
        if this.left == 0 {
            return Poll::Ready(None);
        }
        let buf = this.buf.get_or_insert_with(|| {
            vec![0; usize::try_from(this.left).unwrap_or(CHUNK).min(CHUNK)].into_boxed_slice()
        });
        let want = buf.len().min(usize::try_from(this.left).unwrap_or(usize::MAX));
        let mut read = ReadBuf::new(&mut buf[..want]);
        ready!(Pin::new(&mut this.file).poll_read(cx, &mut read))?;
        let filled = read.filled();
        if filled.is_empty() {
            return Poll::Ready(Some(Err(io::ErrorKind::UnexpectedEof.into())));
        }
        this.left -= filled.len() as u64;
        Poll::Ready(Some(Ok(Frame::data(Bytes::copy_from_slice(filled)))))
    }

    fn is_end_stream(&self) -> bool {
        self.left == 0
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.left)
    }
}

fn quoted(digest: &[u8]) -> HeaderValue {
    HeaderValue::from_str(&format!("\"{}\"", crate::hex(digest))).expect("a quoted SHA-256 digest")
}

fn digest(bytes: &[u8]) -> HeaderValue {
    quoted(&Sha256::digest(bytes))
}

/// The weights, in thousandths, of brotli, gzip and identity in `Accept-Encoding`.
///
/// RFC 9110 §12.5.3: explicit refusals override wildcard acceptance, including across field lines.
/// Missing/empty headers conservatively get identity; malformed weights are never permission to encode.
pub(crate) fn encodings(headers: &HeaderMap) -> (u16, u16, u16) {
    let (mut br, mut gzip, mut identity, mut wildcard): (Option<u16>, Option<u16>, Option<u16>, Option<u16>) =
        (None, None, None, None);
    for value in headers.get_all(header::ACCEPT_ENCODING) {
        let Ok(value) = value.to_str() else { continue };
        for coding in value.split(',') {
            let mut parts = coding.trim().split(';');
            let name = parts.next().unwrap_or("").trim();
            let weight = parts.next().map_or(1000, |p| {
                let Some((key, value)) = p.trim().split_once('=') else { return 0 };
                let value = value.trim();
                if !key.trim().eq_ignore_ascii_case("q") || parts.next().is_some() {
                    return 0;
                }
                let (whole, fraction) = value.split_once('.').unwrap_or((value, ""));
                if !matches!(whole, "0" | "1")
                    || fraction.len() > 3
                    || !fraction.bytes().all(|b| b.is_ascii_digit())
                {
                    return 0;
                }
                if whole == "1" {
                    return if fraction.bytes().all(|b| b == b'0') { 1000 } else { 0 };
                }
                fraction.parse::<u16>().unwrap_or(0) * 10_u16.pow(3 - fraction.len() as u32)
            });
            let slot = if name.eq_ignore_ascii_case("br") {
                &mut br
            } else if name.eq_ignore_ascii_case("gzip") {
                &mut gzip
            } else if name.eq_ignore_ascii_case("identity") {
                &mut identity
            } else if name == "*" {
                &mut wildcard
            } else {
                continue;
            };
            *slot = Some(slot.map_or(weight, |prior| prior.min(weight)));
        }
    }
    (
        br.or(wildcard).unwrap_or(0),
        gzip.or(wildcard).unwrap_or(0),
        identity.unwrap_or(if wildcard == Some(0) { 0 } else { 1000 }),
    )
}

#[allow(clippy::too_many_arguments)]
async fn encoded(
    files: &Files,
    plain: Identity,
    modified: Option<SystemTime>,
    file: &Path,
    immutable: bool,
    media: &[String],
    cast_origin: Option<&str>,
    headers: &HeaderMap,
) -> Response {
    let (br, gzip, identity) = encodings(headers);
    // The browser's preference first; brotli ahead of gzip when it weighs them the same, as it is the smaller of
    // the two for the same file. A missing or stale sidecar falls through to the next.
    let mut offered = [("br", ".br", br), ("gzip", ".gz", gzip)];
    offered.sort_by_key(|&(_, _, weight)| std::cmp::Reverse(weight));
    for (coding, extension, weight) in offered {
        if weight == 0 || weight < identity {
            continue;
        }
        let mut sidecar = file.as_os_str().to_os_string();
        sidecar.push(extension);
        let sidecar = PathBuf::from(sidecar);
        // A hand-updated WEB_DIR must never serve a stale sidecar after its original changed.
        let fresh = |compressed: &Opened| match (modified, compressed.2) {
            (Some(original), Some(compressed)) => compressed >= original,
            _ => false,
        };
        if let Some(mut compressed) = open(&sidecar).await.filter(fresh) {
            if let Ok(etag) = files.etag(&sidecar, &mut compressed).await {
                let length = compressed.1;
                let body = Body::new(FileBody::new(compressed));
                let mut response = respond(body, length, etag, file, immutable, media, cast_origin);
                response.headers_mut().insert(header::CONTENT_ENCODING, HeaderValue::from_static(coding));
                return crate::cache::revalidate(response, headers);
            }
        }
    }
    if identity == 0 {
        let mut response = Response::new(Body::empty());
        *response.status_mut() = StatusCode::NOT_ACCEPTABLE;
        response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        response.headers_mut().insert(header::VARY, HeaderValue::from_static("accept-encoding"));
        return response;
    }
    let (length, body, etag) = match plain {
        Identity::Shell(bytes, etag) => (bytes.len() as u64, Body::from(bytes), etag),
        Identity::Disk(mut opened) => match files.etag(file, &mut opened).await {
            Ok(etag) => (opened.1, Body::new(FileBody::new(opened)), etag),
            Err(_) => return not_found(),
        },
    };
    crate::cache::revalidate(respond(body, length, etag, file, immutable, media, cast_origin), headers)
}

/// The request path as a path under the web directory, or `None` if it would step outside it.
fn relative(path: &str) -> Option<PathBuf> {
    let trimmed = path.trim_start_matches('/');
    let relative = PathBuf::from(trimmed);
    relative.components().all(|c| matches!(c, Component::Normal(_))).then_some(relative)
}

fn respond(
    body: Body,
    length: u64,
    etag: HeaderValue,
    file: &Path,
    immutable: bool,
    media: &[String],
    cast_origin: Option<&str>,
) -> Response {
    let content_type = match file.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "webmanifest" => "application/manifest+json",
        "wasm" => "application/wasm",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    };
    let mut resp = Response::new(body);
    let headers = resp.headers_mut();
    headers.insert(header::ETAG, etag);
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
    headers.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    // The shell and the service worker name every other file of a release, so they are asked again on every load.
    // What else sits unhashed beside them — the icons, the share image, the manifest — changes perhaps once a year,
    // and a day's wait for a new one is no loss.
    if immutable {
        headers
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=31536000, immutable"));
    } else if content_type.starts_with("text/html") || file.file_name().is_some_and(|name| name == "sw.js") {
        // Kept at Cloudflare until a deploy purges it. The shell is also built from what changes with no deploy:
        // its policy names `ROUTES`' media origins, `PUBLIC_MEDIA_BASE`, `CSP_MEDIA_ORIGINS` and `CAST_ORIGIN`,
        // and a title page's preview block names the title as it was when first asked. After changing any of
        // those, or WEB_DIR by hand, run `den-cloudflare-purge den-edge` on the host, or Cloudflare serves the old
        // shell for a month.
        crate::cache::release_bound(headers, crate::cache::RELEASE_EDGE);
    } else {
        headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(
                "public, max-age=86400, stale-while-revalidate=604800, stale-if-error=604800",
            ),
        );
    }
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    if content_type.starts_with("text/html") {
        let policy = HeaderValue::from_str(&csp(media, cast_origin))
            .or_else(|_| HeaderValue::from_str(&csp(&[], None)))
            .expect("the policy is ASCII");
        // The policy is part of the answer, so it is part of its validator. A release that changes only the policy
        // leaves the file's bytes alone; with the file's hash as the ETag, a cache revalidating it (Cloudflare,
        // the browser) got a 304 and went on serving the old policy, which refused every Simkl call from the page.
        let mut validator =
            headers.get(header::ETAG).map(|etag| etag.as_bytes().to_vec()).unwrap_or_default();
        validator.extend_from_slice(policy.as_bytes());
        headers.insert(header::ETAG, digest(&validator));
        headers.insert(header::CONTENT_SECURITY_POLICY, policy);
        // `robots.txt` asks crawlers not to fetch; this tells the ones that fetch anyway not to keep what
        // they got. A household's library is nobody's search result. Link unfurlers are unaffected — they
        // draw a card from the page they fetched and publish no index — so shared links still show a title
        // and a poster.
        headers.insert(ROBOTS, HeaderValue::from_static("noindex, nofollow, noarchive, noimageindex"));
    }
    resp
}

const ROBOTS: HeaderName = HeaderName::from_static("x-robots-tag");

/// The web build a shell belongs to — a diagnostic, readable on any request for `/`. Not the ETag: Cloudflare
/// drops that when it re-encodes the page, and it also moves with the policy. The shell names every other file
/// of its build by hash, so its own hash is the build's.
const RELEASE: HeaderName = HeaderName::from_static("x-den-release");
const RELEASE_TIMING: HeaderName = HeaderName::from_static("server-timing");

/// Name the shell both to a later fetch and to the page that is loading right now. Browsers do not expose a
/// navigation's arbitrary response headers, but they do expose Server-Timing on its navigation entry; that lets
/// the page retain the exact build it loaded without racing a second request across a deployment.
fn stamp_release(headers: &mut HeaderMap, release: HeaderValue) {
    let timing = HeaderValue::from_bytes(
        format!("den-release;desc=\"{}\"", release.to_str().unwrap_or_default()).as_bytes(),
    )
    .expect("a shell digest is a valid Server-Timing description");
    headers.insert(RELEASE, release);
    headers.append(RELEASE_TIMING, timing);
}

/// The shell's digest, unquoted.
fn release(shell: &HeaderValue) -> HeaderValue {
    let bare =
        shell.as_bytes().strip_prefix(b"\"").and_then(|b| b.strip_suffix(b"\"")).unwrap_or(shell.as_bytes());
    HeaderValue::from_bytes(bare).unwrap_or_else(|_| shell.clone())
}

fn not_found() -> Response {
    let mut resp = Response::new(Body::from("not found"));
    *resp.status_mut() = StatusCode::NOT_FOUND;
    resp.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    resp
}

#[cfg(test)]
mod tests {
    use crate::handler::tests::{body_text, Harness};
    use axum::http::{header, StatusCode};
    use sha2::Digest;
    use std::sync::Arc;

    #[test]
    fn policy_allows_local_wasm_without_allowing_javascript_eval() {
        let policy = super::csp(&[], None);
        assert!(policy.contains("script-src 'self' 'wasm-unsafe-eval' 'sha256-"));
        assert!(!policy.contains("'unsafe-eval'"));
    }

    #[test]
    fn policy_allows_exactly_the_parser_time_hero_script() {
        let html = include_str!("../web/index.html");
        let marker = "<script data-den-early-hero>";
        let start = html.find(marker).expect("the early hero script") + marker.len();
        let end = html[start..].find("</script>").expect("the early hero script's end") + start;
        let digest = sha2::Sha256::digest(&html.as_bytes()[start..end]);
        assert_eq!(digest.as_slice(), super::EARLY_HERO_SHA256);
        assert!(super::csp(&[], None).contains(super::EARLY_HERO_SCRIPT));
    }

    #[test]
    fn cast_origin_is_only_allowed_to_frame_the_sender() {
        let origin = "https://cast.example.test";
        let policy = super::csp(&[], Some(origin));
        let directive = |name: &str| {
            policy
                .split(name)
                .nth(1)
                .expect("the directive exists")
                .split(';')
                .next()
                .expect("the directive ends")
        };
        assert!(directive("frame-src").contains(origin), "{policy}");
        assert!(!directive("connect-src").contains(origin), "{policy}");
        assert!(!directive("media-src").contains(origin), "{policy}");
    }

    /// The wildcard REPLACES the exact tailnet host on the browser's public name rather than joining it:
    /// naming a household's tailnet host in a policy served to anyone who loads the page publishes whose
    /// household it is, and the wildcard already allows the address that page stored for itself. Every other
    /// name — the LAN, the tailnet itself, the device API — is told the whole list, as before.
    #[test]
    fn the_public_name_is_told_every_media_origin_but_the_tailnets() {
        let media = [
            "https://box.tail0000.ts.net:8443".to_owned(),
            "http://192.0.2.10:8095/remux".to_owned(),
            "https://remux.den.example".to_owned(),
        ];
        assert_eq!(
            super::public_media(&media),
            ["http://192.0.2.10:8095/remux", "https://remux.den.example"]
        );
        assert!(super::tailnet("https://box.tail0000.ts.net:8443"));
        assert!(super::tailnet("https://box.tail0000.ts.net:8443/remux"));
        assert!(!super::tailnet("https://remux.den.example"));
        // A suffix, not the host: the name has to END there.
        assert!(!super::tailnet("https://evil.ts.net.attacker.example"));
    }

    /// A household's tailnet address is the one the page falls back to when the routes table withholds
    /// den-remux, which it does on the public name — so the policy has to allow it without being able to
    /// name it. Both directives: the video is a media load, and hls.js fetches its segments with XHR.
    #[test]
    fn policy_names_a_tailnet_only_when_the_deployment_configures_one() {
        let wildcard = ["https://*.ts.net:8443".to_owned()];
        let policy = super::csp(&wildcard, None);
        let media = policy.split("media-src").nth(1).expect("a media-src directive");
        let media = media.split(';').next().expect("the directive ends");
        assert!(media.contains("https://*.ts.net:8443"), "{policy}");
        let connect = policy.split("connect-src").nth(1).expect("a connect-src directive");
        let connect = connect.split(';').next().expect("the directive ends");
        assert!(connect.contains("https://*.ts.net:8443"), "{policy}");
        // Bounded: https, and the one port the deployment gave.
        assert!(!policy.contains("*.ts.net "), "the port is part of it: {policy}");
    }

    /// No provider CDN or deployment host is compiled in: with nothing configured, the policy names only the
    /// hosts the app's own features call (metadata, artwork, embeds, the IPv4 check and the Simkl tracker).
    #[test]
    fn the_default_policy_names_no_media_provider_or_deployment_host() {
        let policy = super::csp(&[], None);
        for host in ["ts.net", "tb-cdn", "481920", "torbox"] {
            assert!(!policy.contains(host), "{host} must come from CSP_MEDIA_ORIGINS: {policy}");
        }
        let connect = policy.split("connect-src").nth(1).unwrap().split(';').next().unwrap().to_owned();
        let media = policy.split("media-src").nth(1).unwrap().split(';').next().unwrap().to_owned();
        for origin in ["https://1.1.1.1", "https://api.ipify.org", "https://api.simkl.com"] {
            assert!(
                connect.split_whitespace().any(|s| s == origin),
                "{origin} is called by the page: {policy}"
            );
            assert!(!media.contains(origin), "{origin} is never loaded as media: {policy}");
        }
        assert!(!policy.contains("  "), "an empty list leaves no stray space: {policy}");
        assert!(!policy.contains(" ;"), "{policy}");
    }

    /// `CSP_MEDIA_ORIGINS` reaches the shell's policy on the public name and on the LAN's, in both
    /// directives, and a tailnet wildcard in it is kept there while a tailnet host from `ROUTES` is not.
    #[tokio::test]
    async fn configured_media_origins_reach_the_policy_on_the_public_and_lan_names() {
        let mut h = with_app();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        state.media_origins = vec!["https://box.tail0000.ts.net:8443".into()];
        state.csp_media_origins = super::parse_csp_media_origins(
            "https://*.ts.net:8443 https://*.cdn.example https://echo.example https://*.media.example:8449",
        );
        for host in ["den.example", "192.0.2.10:8094"] {
            let response = h.send("GET", "/", None, &[("host", host)]).await;
            assert_eq!(response.status(), StatusCode::OK, "{host}");
            let policy = response.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap().to_owned();
            let directive =
                |name: &str| policy.split(name).nth(1).unwrap().split(';').next().unwrap().to_owned();
            for name in ["media-src", "connect-src"] {
                let sources: Vec<_> = directive(name).split_whitespace().map(str::to_owned).collect();
                for expected in [
                    "https://*.ts.net:8443",
                    "https://*.cdn.example",
                    "https://echo.example",
                    "https://*.media.example:8449",
                ] {
                    assert!(sources.iter().any(|s| s == expected), "{host} {name}: {policy}");
                }
            }
            let exact = policy.contains("https://box.tail0000.ts.net:8443");
            assert_eq!(
                exact,
                host == "192.0.2.10:8094",
                "the tailnet host is told only to non-public names: {host}"
            );
        }
    }

    #[test]
    fn csp_media_origins_accept_only_named_https_hosts() {
        let kept = super::parse_csp_media_origins(
            "https://*.ts.net:8443, https://a.example https://a.example https://*.b.example:8449",
        );
        assert_eq!(kept, ["https://*.ts.net:8443", "https://a.example", "https://*.b.example:8449"]);
        for bad in [
            "http://a.example",
            "https://a.example/path",
            "https://*",
            "https://*.com",
            "https://a.*.example",
            "https://a.example:",
            "https://a.example:80a",
            "https://a.example:123456",
            "https://-a.example",
            "https://a..example",
            "https://a.example;",
            "a.example",
            "'self'",
            "https:",
        ] {
            assert!(super::parse_csp_media_origins(bad).is_empty(), "{bad}");
        }
        assert!(super::parse_csp_media_origins("").is_empty());
    }

    /// At home a trailer plays from the home-network listener, whose name is the household's own: `media-src` allows
    /// any https source rather than naming it, and `connect-src` stays exact.
    #[test]
    fn policy_plays_media_from_any_https_origin_and_fetches_from_named_ones() {
        let policy = super::csp(&[], None);
        let directive = |name: &str| policy.split(name).nth(1).unwrap().split(';').next().unwrap().to_owned();
        assert!(directive("media-src").split_whitespace().any(|source| source == "https:"), "{policy}");
        assert!(!directive("connect-src").split_whitespace().any(|source| source == "https:"), "{policy}");
    }

    /// No page names the home-network origin, at home or away: the policy's `https:` covers it without publishing it.
    #[tokio::test]
    async fn no_page_names_the_home_network_origin() {
        let lan = "lan.media.example";
        let mut h = with_app();
        let state = Arc::get_mut(&mut h.state).unwrap();
        // An address literal names the home without a lookup, so a request from it is "at home".
        state.public_media_base = Some("https://8.8.4.4".into());
        state.lan_media_base = Some(format!("https://{lan}:8449"));
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        state.trusted_proxies.push("192.168.1.9".parse().unwrap());
        for client in ["8.8.4.4", "8.8.8.8"] {
            for path in ["/", "/movie/603", "/index.html", "/assets/index-abc123.js"] {
                let response =
                    h.send("GET", path, None, &[("host", "den.example"), ("x-forwarded-for", client)]).await;
                assert_eq!(response.status(), StatusCode::OK, "{client}{path}");
                for (name, value) in response.headers() {
                    assert!(!value.to_str().unwrap_or("").contains(lan), "{client}{path}: {name} names it");
                }
                assert!(!body_text(response).await.contains(lan), "{client}{path}: the body names it");
            }
        }
    }

    /// The same page under a different policy is a different answer: a cache revalidating it must not get a 304
    /// and keep serving the old policy. A file that carries no policy keeps its own hash.
    #[test]
    fn a_page_s_etag_changes_with_its_policy() {
        let etag = |file: &str, media: &[String]| {
            let file = std::path::Path::new(file);
            let etag = axum::http::HeaderValue::from_static("\"same-bytes\"");
            super::respond(axum::body::Body::empty(), 0, etag, file, false, media, None).headers()
                [header::ETAG]
                .clone()
        };
        let other = ["https://media.example.test".to_owned()];
        assert_eq!(etag("index.html", &[]), etag("index.html", &[]));
        assert_ne!(etag("index.html", &[]), etag("index.html", &other));
        assert_eq!(etag("app.js", &[]), "\"same-bytes\"");
        assert_eq!(etag("app.js", &other), "\"same-bytes\"");
    }

    #[test]
    fn encoding_negotiation_respects_weights_refusals_and_multiple_fields() {
        for (value, expected) in [
            ("", (0, 0, 1000)),
            ("gzip, br", (1000, 1000, 1000)),
            ("gzip, deflate, br, zstd", (1000, 1000, 1000)),
            ("GZip; Q=0.8", (0, 800, 1000)),
            ("BR;q=0.5, gzip", (500, 1000, 1000)),
            ("*", (1000, 1000, 1000)),
            ("gzip;q=0, *", (1000, 0, 1000)),
            ("br;q=0, *", (0, 1000, 1000)),
            ("*;q=0", (0, 0, 0)),
            ("gzip, *;q=0", (0, 1000, 0)),
            ("identity;q=0.5, gzip;q=0.9", (0, 900, 500)),
            ("identity, *;q=0", (0, 0, 1000)),
            ("gzip;q=garbage", (0, 0, 1000)),
            ("br;q=garbage", (0, 0, 1000)),
            ("gzip;q=1.001", (0, 0, 1000)),
            ("gzip;q=0.0001", (0, 0, 1000)),
            ("gzip;q=0.001", (0, 1, 1000)),
            ("gzip;q=1.000", (0, 1000, 1000)),
        ] {
            let mut headers = axum::http::HeaderMap::new();
            headers.insert(header::ACCEPT_ENCODING, value.parse().unwrap());
            assert_eq!(super::encodings(&headers), expected, "{value}");
        }
        let mut headers = axum::http::HeaderMap::new();
        headers.append(header::ACCEPT_ENCODING, "*".parse().unwrap());
        headers.append(header::ACCEPT_ENCODING, "gzip;q=0".parse().unwrap());
        headers.append(header::ACCEPT_ENCODING, "br;q=0".parse().unwrap());
        assert_eq!(super::encodings(&headers), (0, 0, 1000));
    }

    /// Brotli is chosen over gzip when the browser takes both, and by weight when it says which it prefers. Each
    /// representation carries its own ETag, a 304 only for its own, and a missing or stale `.br` falls back to
    /// the `.gz` beside it and then to the file itself.
    #[tokio::test]
    async fn brotli_is_preferred_negotiated_by_weight_and_validated_on_its_own() {
        let h = with_app();
        let asset = "/assets/index-abc123.js";
        std::fs::write(h.dir.join("web/assets/index-abc123.js.gz"), b"gzip representation").unwrap();
        std::fs::write(h.dir.join("web/assets/index-abc123.js.br"), b"br").unwrap();
        async fn get(h: &Harness, accept: &str) -> axum::response::Response {
            h.send("GET", "/assets/index-abc123.js", None, &[("accept-encoding", accept)]).await
        }
        let coding = |resp: &axum::response::Response| {
            resp.headers().get(header::CONTENT_ENCODING).map(|v| v.to_str().unwrap().to_owned())
        };

        let br = get(&h, "gzip, deflate, br").await;
        assert_eq!(coding(&br).as_deref(), Some("br"));
        assert_eq!(br.headers()[header::VARY], "accept-encoding");
        assert_eq!(br.headers()[header::CONTENT_TYPE], "text/javascript; charset=utf-8");
        assert_eq!(br.headers()[header::CACHE_CONTROL], "public, max-age=31536000, immutable");
        assert_eq!(br.headers()[header::CONTENT_LENGTH], "2");
        let br_etag = br.headers()[header::ETAG].to_str().unwrap().to_owned();
        assert_eq!(body_text(br).await, "br");
        let head = h.send("HEAD", asset, None, &[("accept-encoding", "br")]).await;
        assert_eq!(coding(&head).as_deref(), Some("br"));
        assert_eq!(head.headers()[header::CONTENT_LENGTH], "2");
        assert!(body_text(head).await.is_empty());

        assert_eq!(coding(&get(&h, "br;q=0.5, gzip").await).as_deref(), Some("gzip"));
        assert_eq!(coding(&get(&h, "gzip").await).as_deref(), Some("gzip"));
        assert_eq!(coding(&get(&h, "br;q=0, gzip;q=0").await), None);
        assert_eq!(coding(&get(&h, "br;q=0.4, identity;q=0.5").await), None);

        let gzip_etag = get(&h, "gzip").await.headers()[header::ETAG].to_str().unwrap().to_owned();
        assert_ne!(br_etag, gzip_etag);
        let revalidated =
            h.send("GET", asset, None, &[("accept-encoding", "br"), ("if-none-match", &br_etag)]).await;
        assert_eq!(revalidated.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(revalidated.headers()[header::CONTENT_ENCODING], "br");
        let other =
            h.send("GET", asset, None, &[("accept-encoding", "gzip"), ("if-none-match", &br_etag)]).await;
        assert_eq!(other.status(), StatusCode::OK, "a gzip answer is not the brotli one the tag names");

        // The original changes after its sidecars were written: neither is served.
        let original = std::fs::File::open(h.dir.join("web/assets/index-abc123.js")).unwrap();
        original.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(10)).unwrap();
        assert_eq!(coding(&get(&h, "br, gzip").await), None);
        std::fs::write(h.dir.join("web/assets/index-abc123.js.gz"), b"fresh gzip").unwrap();
        let gz = std::fs::File::open(h.dir.join("web/assets/index-abc123.js.gz")).unwrap();
        gz.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(20)).unwrap();
        assert_eq!(
            coding(&get(&h, "br, gzip").await).as_deref(),
            Some("gzip"),
            "a stale .br falls back to .gz"
        );
        std::fs::remove_file(h.dir.join("web/assets/index-abc123.js.br")).unwrap();
        assert_eq!(coding(&get(&h, "br").await), None, "no .br and no gzip taken: the file itself");
    }

    #[tokio::test]
    async fn conditional_requests_validate_the_selected_representation() {
        let h = with_app();
        let first = h.send("GET", "/", None, &[]).await;
        let etag = first.headers()[header::ETAG].to_str().unwrap().to_owned();
        for method in ["GET", "HEAD"] {
            for condition in [etag.clone(), format!("\"old\", W/{etag}"), "*".into()] {
                let response = h.send(method, "/", None, &[("if-none-match", &condition)]).await;
                assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
                assert_eq!(response.headers()[header::CACHE_CONTROL], "no-cache");
                assert_eq!(response.headers()[header::VARY], "accept-encoding");
                assert_eq!(response.headers()[header::ETAG], etag);
                assert!(response.headers().contains_key(header::CONTENT_SECURITY_POLICY));
                assert!(body_text(response).await.is_empty());
            }
        }
        let mismatch = h.send("GET", "/", None, &[("if-none-match", "invalid")]).await;
        assert_eq!(mismatch.status(), StatusCode::OK);
        std::fs::write(h.dir.join("web/index.html"), "new app").unwrap();
        let changed = h.send("GET", "/", None, &[("if-none-match", &etag)]).await;
        assert_eq!(changed.status(), StatusCode::OK);
        assert_ne!(changed.headers()[header::ETAG], etag);
        std::fs::write(h.dir.join("web/index.html.gz"), b"compressed representation").unwrap();
        let gzip = h.send("GET", "/", None, &[("accept-encoding", "gzip")]).await;
        let gzip_etag = gzip.headers()[header::ETAG].to_str().unwrap().to_owned();
        let response =
            h.send("GET", "/", None, &[("accept-encoding", "gzip"), ("if-none-match", &gzip_etag)]).await;
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(response.headers()[header::CONTENT_ENCODING], "gzip");
        let identity = h.send("GET", "/", None, &[("if-none-match", &gzip_etag)]).await;
        assert_eq!(identity.status(), StatusCode::OK);
        assert_ne!(identity.headers()[header::ETAG], gzip_etag);
    }

    /// The page reads its release back from the shell (`diagnosticsReport.ts`'s `loadRelease`) and names it in
    /// every page-error report, so the report must take the release exactly as the shell gives it.
    #[tokio::test]
    async fn a_page_error_naming_the_shell_s_release_is_taken() {
        let h = with_app();
        let root = h.send("GET", "/", None, &[]).await;
        let release = root.headers()["x-den-release"].to_str().unwrap().to_owned();
        let report =
            serde_json::json!({ "kind": "uncaught", "module": "app", "release": release, "route": "home" });
        let response = h.send("POST", "/playback/page-error", Some(report.to_string()), &[]).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
    }

    /// A diagnostic, readable since Cloudflare strips the ETag from `/`: it names the shell's build the same
    /// way in every encoding, on a 304 and on an app route, and changes only when the shell does.
    #[tokio::test]
    async fn the_shell_names_its_release() {
        let h = with_app();
        let release = |response: &axum::http::Response<axum::body::Body>| {
            response.headers()["x-den-release"].to_str().unwrap().to_owned()
        };
        let root = h.send("GET", "/", None, &[]).await;
        let first = release(&root);
        assert_eq!(first.len(), 64, "the shell's SHA-256, unquoted: {first}");
        assert_eq!(root.headers()["server-timing"], format!("den-release;desc=\"{first}\""));
        let etag = root.headers()[header::ETAG].to_str().unwrap().to_owned();
        let unchanged = h.send("GET", "/", None, &[("if-none-match", &etag)]).await;
        assert_eq!(unchanged.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(release(&unchanged), first);
        assert_eq!(release(&h.send("GET", "/movies", None, &[]).await), first);
        std::fs::write(h.dir.join("web/index.html.gz"), b"compressed representation").unwrap();
        let gzip = h.send("GET", "/", None, &[("accept-encoding", "gzip")]).await;
        assert_eq!(gzip.headers()[header::CONTENT_ENCODING], "gzip");
        assert_eq!(release(&gzip), first);
        // Not on the build's other files: they are named by hash already.
        let asset = h.send("GET", "/assets/index-abc123.js", None, &[]).await;
        assert!(!asset.headers().contains_key("x-den-release"));
        assert!(!asset.headers().contains_key("server-timing"));

        std::fs::remove_file(h.dir.join("web/index.html.gz")).unwrap();
        let next = "<!doctype html><title>Den</title><script src=new>";
        std::fs::write(h.dir.join("web/index.html"), next).unwrap();
        assert_ne!(release(&h.send("GET", "/", None, &[]).await), first);
    }

    #[tokio::test]
    async fn the_release_probe_is_a_tiny_uncached_get_of_the_exact_shell() {
        let h = with_app();
        let root = h.send("GET", "/", None, &[]).await;
        let expected = root.headers()["x-den-release"].to_str().unwrap().to_owned();
        let response = h.send("GET", "/__den/release", None, &[]).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(response.headers()[header::CONTENT_TYPE], "text/plain; charset=utf-8");
        assert_eq!(response.headers()["x-den-release"], expected);
        assert_eq!(body_text(response).await, expected);
    }

    #[tokio::test]
    async fn precompressed_assets_keep_mime_cache_and_head_semantics() {
        let h = with_app();
        // gzip("console.log(1)"); the build also verifies every generated sidecar by decompression.
        let gzip: &[u8] = &[
            31, 139, 8, 0, 0, 0, 0, 0, 0, 19, 75, 206, 207, 43, 206, 207, 73, 213, 203, 201, 79, 215, 48,
            212, 4, 0, 104, 254, 1, 67, 14, 0, 0, 0,
        ];
        std::fs::write(h.dir.join("web/assets/index-abc123.js.gz"), gzip).unwrap();
        let response = h.send("GET", "/assets/index-abc123.js", None, &[("accept-encoding", "gzip")]).await;
        assert_eq!(response.headers()[header::CONTENT_ENCODING], "gzip");
        assert_eq!(response.headers()[header::VARY], "accept-encoding");
        assert_eq!(response.headers()[header::CONTENT_TYPE], "text/javascript; charset=utf-8");
        assert_eq!(response.headers()[header::CONTENT_LENGTH], gzip.len().to_string());
        assert_eq!(axum::body::to_bytes(response.into_body(), 1024).await.unwrap().as_ref(), gzip);
        let head = h.send("HEAD", "/assets/index-abc123.js", None, &[("accept-encoding", "gzip")]).await;
        assert_eq!(head.headers()[header::CONTENT_ENCODING], "gzip");
        assert_eq!(head.headers()[header::CONTENT_LENGTH], gzip.len().to_string());
        assert!(body_text(head).await.is_empty());
        let plain = h.send("GET", "/assets/index-abc123.js", None, &[("accept-encoding", "gzip;q=0")]).await;
        assert!(!plain.headers().contains_key(header::CONTENT_ENCODING));
        assert_eq!(plain.headers()[header::VARY], "accept-encoding");
        assert_eq!(body_text(plain).await, "console.log(1)");
        assert_eq!(
            h.send("GET", "/", None, &[("accept-encoding", "identity;q=0")]).await.status(),
            StatusCode::NOT_ACCEPTABLE
        );
        let api = h.send("GET", "/health", None, &[("accept-encoding", "gzip")]).await;
        assert!(!api.headers().contains_key(header::CONTENT_ENCODING));
        let original = std::fs::File::open(h.dir.join("web/assets/index-abc123.js")).unwrap();
        original.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(10)).unwrap();
        let stale = h.send("GET", "/assets/index-abc123.js", None, &[("accept-encoding", "gzip")]).await;
        assert!(!stale.headers().contains_key(header::CONTENT_ENCODING));
    }

    fn with_app() -> Harness {
        let mut h = Harness::new();
        let web = h.dir.join("web");
        std::fs::create_dir_all(web.join("assets")).unwrap();
        std::fs::write(web.join("index.html"), "<!doctype html><title>Den</title>").unwrap();
        std::fs::write(web.join("assets/index-abc123.js"), "console.log(1)").unwrap();
        std::fs::write(h.dir.join("secret.txt"), "outside").unwrap();
        Arc::get_mut(&mut h.state).unwrap().web_dir = Some(web);
        h
    }

    #[tokio::test]
    async fn the_app_is_served_at_the_root_with_its_routes_falling_back_to_the_shell() {
        let h = with_app();
        let root = h.send("GET", "/", None, &[]).await;
        assert_eq!(root.status(), StatusCode::OK);
        let csp = root.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap().to_owned();
        assert!(csp.contains("image.tmdb.org"));
        // atlas's catalog rows name JustWatch's art by IMDb id, and for a title the dataset does not carry —
        // half the series on a service page — it is the only poster there is.
        assert!(csp.contains("https://images.metahub.space"));
        // And the host that one redirects to. A policy naming only the first blocks what the redirect
        // arrives at, which is a blank card rather than a visible error.
        assert!(csp.contains("https://live.metahub.space"));
        assert_eq!(root.headers()[super::ROBOTS], "noindex, nofollow, noarchive, noimageindex");
        assert_eq!(root.headers()[header::CACHE_CONTROL], "no-cache");
        assert_eq!(root.headers()["cache-tag"], "den-edge");
        // No billboard preload: the billboard is fetched from the library service Worker, which a document's
        // preload cannot answer. Measured on Chrome: the Worker asked again and Chrome warned on every load.
        assert!(!root.headers().contains_key(header::LINK));
        assert!(body_text(root).await.contains("<title>Den</title>"));

        let asset = h.send("GET", "/assets/index-abc123.js", None, &[]).await;
        assert_eq!(asset.headers()[header::CONTENT_TYPE], "text/javascript; charset=utf-8");
        assert_eq!(asset.headers()[header::CACHE_CONTROL], "public, max-age=31536000, immutable");
        assert!(
            !asset.headers().contains_key("cdn-cache-control"),
            "one policy for the browser and the edge"
        );
        assert!(!asset.headers().contains_key("cache-tag"), "a hashed name is never purged");

        // Unhashed files beside the shell are kept a day; the service worker, like the shell, is asked every load.
        std::fs::write(h.dir.join("web/og.png"), "png").unwrap();
        std::fs::write(h.dir.join("web/sw.js"), "self.skipWaiting()").unwrap();
        let og = h.send("GET", "/og.png", None, &[]).await;
        assert_eq!(
            og.headers()[header::CACHE_CONTROL],
            "public, max-age=86400, stale-while-revalidate=604800, stale-if-error=604800"
        );
        assert!(!og.headers().contains_key("cdn-cache-control"));
        // Every shell, and the service worker, are kept as long as atlas's answers, until a deploy purges, and handed
        // out for a week more while this origin is down.
        for path in ["/", "/index.html", "/movies", "/series", "/sw.js", "/movies/603"] {
            let resp = h.send("GET", path, None, &[]).await;
            assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-cache", "{path}");
            assert_eq!(
                resp.headers()["cdn-cache-control"],
                "max-age=2592000, stale-while-revalidate=86400, stale-if-error=604800",
                "{path}"
            );
            assert_eq!(resp.headers()["cache-tag"], "den-edge", "{path}");
        }

        let route = h.send("GET", "/movies/603", None, &[]).await;
        assert!(body_text(route).await.contains("<title>Den</title>"), "an app route gets the shell");
        // index.html's retry past Cloudflare's cache adds `den-retry` to the address: still the shell.
        let retry = h.send("GET", "/movies?den-retry=abc", None, &[]).await;
        assert!(body_text(retry).await.contains("<title>Den</title>"));
        // A chunk a later release may yet carry is never kept missing.
        let missing = h.send("GET", "/assets/missing.js", None, &[]).await;
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
        assert_eq!(missing.headers()[header::CACHE_CONTROL], "no-store");
    }

    #[tokio::test]
    async fn tv_hostname_serves_the_separate_tv_build_and_its_api_on_one_origin() {
        let mut h = with_app();
        let tv = h.dir.join("tv-web");
        std::fs::create_dir_all(tv.join("assets")).unwrap();
        std::fs::write(tv.join("index.html"), "<!doctype html><title>Den TV</title>").unwrap();
        std::fs::write(tv.join("assets/tv-abc123.js"), "console.log('tv')").unwrap();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");
        state.api_hosts = crate::parse_hosts("API_HOSTS", "api.den.example");
        state.tv_web_hosts = crate::parse_hosts("TV_WEB_HOSTS", "tv.den.example");
        state.tv_api_origin = Some("https://api.den.example".into());
        state.tv_service_origin = Some("https://den.example".into());
        state.tv_web_dir = Some(tv.clone());
        state.tv_web_files.prepare(&tv).await.unwrap();

        let browser = h.send("GET", "/movies", None, &[("host", "den.example")]).await;
        assert!(body_text(browser).await.contains("<title>Den</title>"));

        let tv = h.send("GET", "/movies", None, &[("host", "tv.den.example")]).await;
        let policy = tv.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
        let connect = policy.split("connect-src").nth(1).unwrap().split(';').next().unwrap();
        assert!(
            connect.contains("https://api.den.example"),
            "the hosted build may reach the existing device API"
        );
        assert!(
            connect.contains("https://den.example"),
            "the hosted build may reuse existing web/service routes"
        );
        assert!(body_text(tv).await.contains("<title>Den TV</title>"));
        let tv_asset = h.send("GET", "/assets/tv-abc123.js", None, &[("host", "tv.den.example")]).await;
        assert_eq!(body_text(tv_asset).await, "console.log('tv')");

        let api = h.send("GET", "/", None, &[("host", "api.den.example")]).await;
        assert_eq!(api.status(), StatusCode::NOT_FOUND, "the API hostname must not serve either shell");
        // The hosted app calls its own origin: a route answers as a route, never as the TV shell, so no request
        // the app makes is cross-origin.
        let api_path = h.send("GET", "/version", None, &[("host", "tv.den.example")]).await;
        assert!(body_text(api_path).await.contains("\"version\""), "TV host answers API routes");
        let unknown = h.send("POST", "/no-such-route", None, &[("host", "tv.den.example")]).await;
        assert_eq!(
            unknown.status(),
            StatusCode::NOT_FOUND,
            "only a GET of a file or app route gets the shell"
        );
    }

    #[tokio::test]
    async fn tv_hostname_answers_the_profiles_capability_from_the_same_host_list() {
        let mut h = with_app();
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.tv_web_hosts = crate::parse_hosts("TV_WEB_HOSTS", "tv.den.example,other-tv.den.example");
        state.profiles_hosts = crate::parse_hosts("PROFILES_HOSTS", "tv.den.example");
        let listed = h.send("GET", "/capabilities/profiles", None, &[("host", "tv.den.example")]).await;
        assert_eq!(body_text(listed).await, r#"{"enabled":true}"#);
        let unlisted =
            h.send("GET", "/capabilities/profiles", None, &[("host", "other-tv.den.example")]).await;
        assert_eq!(unlisted.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn the_public_shell_allows_the_separately_configured_direct_media_origin() {
        let mut h = with_app();
        let state = Arc::get_mut(&mut h.state).unwrap();
        // Deployment shape: Reel in ROUTES is a same-origin relay without an advertised HTTPS media origin;
        // PUBLIC_MEDIA_BASE separately names the DNS-only Caddy listener.
        state.media_origins.clear();
        state.public_media_base = Some("https://media.example".into());
        state.web_hosts = crate::parse_hosts("WEB_HOSTS", "den.example");

        let response = h.send("GET", "/", None, &[("host", "den.example")]).await;
        let policy = response.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
        for directive in ["media-src", "connect-src"] {
            let values = policy.split(directive).nth(1).unwrap().split(';').next().unwrap();
            assert!(values.contains("https://media.example"), "{directive} omitted direct media: {policy}");
        }
    }

    #[tokio::test]
    async fn the_api_answers_first_and_nothing_outside_the_app_is_served() {
        let h = with_app();
        assert_eq!(h.call("GET", "/health", None).await.1["status"], "ok");
        assert_eq!(h.call("GET", "/metrics", None).await.0, StatusCode::NOT_FOUND, "no token is still a 404");
        assert_eq!(h.call("POST", "/", None).await.0, StatusCode::NOT_FOUND);
        let escape = h.send("GET", "/../secret.txt", None, &[]).await;
        assert_ne!(body_text(escape).await, "outside");
    }

    #[tokio::test]
    async fn without_a_web_dir_the_root_is_the_old_404() {
        assert_eq!(Harness::new().call("GET", "/", None).await.0, StatusCode::NOT_FOUND);
    }

    fn reads(h: &Harness) -> usize {
        h.state.web_files.reads.load(std::sync::atomic::Ordering::Relaxed)
    }

    fn prepared_opens(h: &Harness) -> usize {
        h.state.web_files.prepared_opens.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Immutable assets are completely described at startup. A 200 opens only the selected body; once a caller
    /// presents that representation's tag, the 304 is answered from the small manifest with no file operation.
    #[tokio::test]
    async fn a_prepared_asset_is_validated_before_its_body_is_opened() {
        let h = with_app();
        let web = h.state.web_dir.as_deref().unwrap();
        std::fs::write(web.join("assets/index-abc123.js.gz"), "compressed").unwrap();
        assert_eq!(h.state.web_files.prepare(web).await.unwrap(), 2);
        assert_eq!(reads(&h), 2, "both representations are hashed at preparation");

        let first = h.send("GET", "/assets/index-abc123.js", None, &[("accept-encoding", "gzip")]).await;
        assert_eq!(first.headers()[header::CONTENT_ENCODING], "gzip");
        let etag = first.headers()[header::ETAG].to_str().unwrap().to_owned();
        assert_eq!(body_text(first).await, "compressed");
        assert_eq!(prepared_opens(&h), 1, "the selected 200 body is opened once");

        let held = h
            .send(
                "GET",
                "/assets/index-abc123.js",
                None,
                &[("accept-encoding", "gzip"), ("if-none-match", &etag)],
            )
            .await;
        assert_eq!(held.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(held.headers()[header::CONTENT_ENCODING], "gzip");
        assert_eq!(prepared_opens(&h), 1, "a matching validator performs no body open");
        assert_eq!(reads(&h), 2, "requests never hash a prepared representation again");
    }

    /// An asset larger than one piece arrives as several frames, with the length and type it was announced with.
    #[tokio::test]
    async fn an_asset_is_streamed_in_pieces_with_its_length_and_type() {
        use http_body_util::BodyExt;
        let h = with_app();
        let wasm: Vec<u8> = (0..super::CHUNK * 2 + 123).map(|i| (i % 251) as u8).collect();
        std::fs::write(h.dir.join("web/assets/core-abc123.wasm"), &wasm).unwrap();
        let response = h.send("GET", "/assets/core-abc123.wasm", None, &[]).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/wasm");
        assert_eq!(response.headers()[header::CONTENT_LENGTH], wasm.len().to_string());
        let mut body = response.into_body();
        let (mut frames, mut got) = (0, Vec::new());
        while let Some(frame) = body.frame().await {
            got.extend_from_slice(frame.unwrap().data_ref().unwrap());
            frames += 1;
        }
        assert_eq!(got, wasm);
        assert_eq!(frames, 3, "read a piece at a time, not as one buffer");
    }

    #[tokio::test]
    async fn a_file_body_allocates_its_chunk_only_when_polled() {
        use http_body_util::BodyExt;

        let h = with_app();
        let file = h.dir.join("web/assets/index-abc123.js");
        let mut body = super::FileBody::new(super::open(&file).await.unwrap());
        assert!(body.buf.is_none(), "HEAD and 304 may discard this body without allocating a chunk");
        assert!(body.frame().await.unwrap().is_ok());
        assert!(body.buf.is_some(), "a streaming 200 allocates on its first poll");
    }

    /// A file is hashed once for its ETag; after that, requests for it read none of it until it changes. The
    /// gzip sidecar is a file of its own, with its own tag, hashed once too.
    #[tokio::test]
    async fn an_etag_is_worked_out_once_and_again_only_when_the_file_changes() {
        let h = with_app();
        let asset = "/assets/index-abc123.js";
        let first = h.send("GET", asset, None, &[]).await;
        let etag = first.headers()[header::ETAG].clone();
        assert_eq!(reads(&h), 1);
        for _ in 0..3 {
            let again = h.send("GET", asset, None, &[]).await;
            assert_eq!(again.headers()[header::ETAG], etag);
            assert_eq!(body_text(again).await, "console.log(1)");
        }
        assert_eq!(
            h.send("GET", asset, None, &[("if-none-match", etag.to_str().unwrap())]).await.status(),
            StatusCode::NOT_MODIFIED
        );
        assert_eq!(reads(&h), 1, "neither a repeat nor a revalidation hashes again");

        std::fs::write(h.dir.join("web/assets/index-abc123.js.gz"), b"sidecar").unwrap();
        let gzip = h.send("GET", asset, None, &[("accept-encoding", "gzip")]).await;
        assert_ne!(gzip.headers()[header::ETAG], etag);
        h.send("GET", asset, None, &[("accept-encoding", "gzip")]).await;
        assert_eq!(reads(&h), 2);

        // The same length, so only the time tells it apart.
        let path = h.dir.join("web/assets/index-abc123.js");
        std::fs::write(&path, "console.log(2)").unwrap();
        let file = std::fs::File::options().write(true).open(&path).unwrap();
        file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(10)).unwrap();
        let changed = h.send("GET", asset, None, &[("if-none-match", etag.to_str().unwrap())]).await;
        assert_eq!(changed.status(), StatusCode::OK);
        assert_ne!(changed.headers()[header::ETAG], etag);
        assert_eq!(body_text(changed).await, "console.log(2)");
    }

    /// The shell is held in memory, read once, and read again when it changes on disk.
    #[tokio::test]
    async fn the_shell_is_read_once_and_again_after_it_changes() {
        let h = with_app();
        for path in ["/", "/movies/603", "/index.html"] {
            assert!(body_text(h.send("GET", path, None, &[]).await).await.contains("<title>Den</title>"));
        }
        assert_eq!(reads(&h), 1);
        std::fs::write(h.dir.join("web/index.html"), "<!doctype html><title>Den 2</title>").unwrap();
        let root = h.send("GET", "/", None, &[]).await;
        assert!(body_text(root).await.contains("<title>Den 2</title>"));
        h.send("GET", "/", None, &[]).await;
        assert_eq!(reads(&h), 2);
    }
}
