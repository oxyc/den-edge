#!/usr/bin/env node
// Fails CI on any high/critical `npm audit` advisory except an explicit, time-boxed
// allowlist. npm audit has no first-party allowlist, and the `--force` fix available here
// would downgrade stylelint-config-standard to a breaking major just to satisfy the scanner.
import { execFileSync } from 'node:child_process';

// GHSA id -> { reason, expires: "YYYY-MM-DD" }. Every entry needs a reason and an expiry;
// once expired the advisory is treated as un-allowlisted, so it forces a re-review rather
// than staying silenced forever.
const ALLOWLIST = {
  'GHSA-vfj7-8cjw-p6xm': {
    reason:
      'dev-only lint tooling; DoS on attacker-crafted glob patterns, which lint never receives',
    expires: '2026-11-02',
  },
  'GHSA-fc5q-39xc-vjpf': {
    reason:
      'picomatch ReDoS on attacker-crafted extglobs; only dev tooling (vite, vitest, stylelint, svelte-check, typescript-eslint) loads it, with patterns from our own config, and no fixed release exists past 4.0.7 yet',
    expires: '2026-12-17',
  },
  'GHSA-42h4-gpjh-8xhf': {
    reason:
      'dev-only Stylelint dependency (postcss-html@2.0.1 -> htmlparser2@9.1.0 -> domutils@3.2.2); never ships in the app or parses untrusted input, and no 3.x fix exists',
    expires: '2027-02-01',
  },
  'GHSA-67qx-9g9r-35qr': {
    reason:
      'dev-only Stylelint dependency (postcss-html@2.0.1 -> htmlparser2@9.1.0 -> domutils@3.2.2); never ships in the app or parses untrusted input, and no 3.x fix exists',
    expires: '2027-02-01',
  },
};

function runAudit() {
  try {
    const out = execFileSync('npm', ['audit', '--audit-level=high', '--json'], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 32,
    });
    return JSON.parse(out);
  } catch (err) {
    // npm audit exits non-zero once it finds anything at/above --audit-level; stdout still
    // carries the full JSON report.
    if (err.stdout) return JSON.parse(err.stdout);
    throw err;
  }
}

// Collects the distinct advisories (by GHSA id) anywhere in the dependency graph, regardless
// of which package `npm audit` attributes the top-level entry to.
function advisories(report) {
  const found = new Map(); // GHSA id -> { severity, title, packages: Set<string> }
  for (const [pkg, vuln] of Object.entries(report.vulnerabilities ?? {})) {
    for (const via of vuln.via ?? []) {
      if (typeof via !== 'object' || !via.url) continue;
      const match = /GHSA-[a-z0-9]+-[a-z0-9]+-[a-z0-9]+/.exec(via.url);
      const id = match ? match[0] : via.url;
      if (!found.has(id)) {
        found.set(id, { severity: via.severity, title: via.title, packages: new Set() });
      }
      found.get(id).packages.add(pkg);
    }
  }
  return found;
}

const report = runAudit();
const found = advisories(report);
const today = new Date().toISOString().slice(0, 10);
let failed = false;

for (const [id, info] of found) {
  if (info.severity !== 'high' && info.severity !== 'critical') continue;

  const allowed = ALLOWLIST[id];
  if (!allowed) {
    console.error(`audit: ${id} (${info.severity}) is not allowlisted — ${info.title}`);
    console.error(`  affects: ${[...info.packages].join(', ')}`);
    failed = true;
    continue;
  }
  if (allowed.expires < today) {
    console.error(
      `audit: ${id} allowlist entry expired ${allowed.expires} — re-review and renew or fix it`,
    );
    failed = true;
    continue;
  }
  console.log(
    `audit: ${id} (${info.severity}) allowlisted until ${allowed.expires} — ${allowed.reason}`,
  );
}

if (failed) {
  process.exit(1);
}

console.log('audit: no high/critical advisories outside the allowlist');
