//! `docs/routes.md` is checked against the router: every route label `handler.rs` can return must be covered by a
//! route the page lists, so a route added in `src/` without a line in the reference fails here.
//!
//! The router has no table to read, so the labels are taken from the source of its labelling functions (the string
//! literals in return position, from `reel_route` to `allowed_methods`). A label such as `/lib/:id/batch` is covered
//! by a documented `/lib/{id}/batch`, or by a documented family prefix written with a trailing `…`
//! (`/atlas/…` covers `/atlas`).

use std::fs;
use std::path::Path;

fn read(relative: &str) -> String {
    fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join(relative)).expect(relative)
}

/// The string literals starting with `/` that a labelling function returns: after `=>`, in `Some(…)` or `return`,
/// or alone on a line (a wrapped match arm).
fn labels(source: &str) -> Vec<String> {
    let start = source.find("fn reel_route").expect("reel_route");
    let end = source.find("fn allowed_methods").expect("allowed_methods");
    let mut found = Vec::new();
    for line in source[start..end].lines() {
        let trimmed = line.trim();
        let tails: Vec<&str> = if trimmed.starts_with("//") {
            Vec::new()
        } else if trimmed.starts_with("\"/") {
            vec![trimmed]
        } else {
            ["=> ", "Some(", "return "]
                .iter()
                .filter_map(|m| line.split_once(m).map(|(_, tail)| tail))
                .collect()
        };
        for tail in tails {
            let tail = tail.trim_start();
            if let Some(rest) = tail.strip_prefix('"') {
                if let Some((label, _)) = rest.split_once('"') {
                    if label.starts_with('/') && !found.iter().any(|f| f == label) {
                        found.push(label.to_owned());
                    }
                }
            }
        }
    }
    found
}

/// Segments of a route with every parameter (`:id`, `{id}`, `{a|b}`) reduced to `*`; a trailing `…` is dropped and
/// reported.
fn segments(route: &str) -> (Vec<String>, bool) {
    let family = route.ends_with('…');
    let route = route.trim_end_matches('…').trim_end_matches('/');
    let parts = route
        .split('/')
        .skip(1)
        .map(|s| if s.starts_with(':') || s.starts_with('{') { "*".to_owned() } else { s.to_owned() })
        .collect();
    (parts, family)
}

fn documented(page: &str) -> Vec<(Vec<String>, bool)> {
    let mut routes = Vec::new();
    for (index, piece) in page.split('`').enumerate() {
        // Odd pieces are inside backticks.
        if index % 2 == 1 && piece.starts_with('/') && !piece.contains(' ') {
            routes.push(segments(piece));
        }
    }
    routes
}

#[test]
fn every_routed_label_is_in_the_route_reference() {
    let labels = labels(&read("src/handler.rs"));
    assert!(labels.len() > 80, "the label scan found only {}: the source layout changed", labels.len());
    let routes = documented(&read("docs/routes.md"));
    // Labels that name a family, covered by the members the page lists (`/assistant/request/{seq}`,
    // `/.well-known/oauth-authorization-server` and `-protected-resource`).
    const FAMILIES: [&str; 2] = ["/assistant/request", "/.well-known/oauth"];
    let missing: Vec<&String> = labels
        .iter()
        .filter(|label| !FAMILIES.contains(&label.as_str()))
        .filter(|label| {
            let (want, _) = segments(label);
            !routes.iter().any(|(have, family)| {
                if *family {
                    want.len() >= have.len() && want[..have.len()] == have[..]
                } else {
                    want == *have
                }
            })
        })
        .collect();
    assert!(missing.is_empty(), "routes missing from docs/routes.md: {missing:#?}");
}
