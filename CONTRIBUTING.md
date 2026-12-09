# Contributing to den-edge

den-edge is two things in one repository: the Rust relay a household's devices sync through (`src/`), and Den
Web, the Svelte app for browsers and smart TVs (`web/`), with the Android TV shell in `android-tv/`. The
[README](README.md) documents every route and setting; [ARCHITECTURE.md](ARCHITECTURE.md) the request and storage
flows.

## Run it locally

The README's [Contributor quickstart](README.md#contributor-quickstart) is the starting point. In short, on macOS
or Linux with Node 24 and Git:

```sh
git clone --recurse-submodules https://github.com/oxyc/den-edge
./scripts/dev.mjs --local-edge     # the web app against your own local Edge (needs Rust)
./scripts/dev.mjs --hearth         # ... plus a local den-hearth for streams and playback (needs Docker)
```

`AGENTS.md` ("Contributor development") lists the rules the launcher and the test servers keep: test servers run
with `DEN_E2E=1`, provider keys live only in the gitignored `.dev/env`, and the Cast sender trusts only the exact
origin `http://localhost:5173`.

## Build and test

CI (`.github/workflows/ci.yml`) runs these. The `spec/` submodule (den-spec) must be checked out.

Rust, from the repository root:

```sh
scripts/check-env-examples.sh
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
cargo fmt --all --check
(cd spec/tools && python3 -m unittest discover -p 'test_*.py')
```

Den Web, from `web/`:

```sh
npm ci --ignore-scripts
npm run audit
npm run lint          # Prettier, ESLint, Stylelint, svelte-check
npm test              # Vitest
npm run build
npx playwright test --grep-invert @soak     # browser behavior
npm run test:e2e:production
npm run test:e2e:tv                          # LG/webOS TV journeys
```

Playwright needs its browsers; CI runs it in the `mcr.microsoft.com/playwright` image pinned in the workflow. The
TV, Cast and packaging checks CI also runs (`npm run check:tv-isolation`, `npm run test:e2e:tv-package`,
`npm run build:cast`, …) are listed in the `web-checks` job.

Android TV shell, from `android-tv/` (JDK 17):

```sh
./gradlew :app:lintDebug :app:testDebugUnitTest :app:assembleDebug --no-daemon
```

A pull request that touches playback (the relay, the player, the Cast page) also runs a cross-repository suite
against [den-hearth](https://github.com/oxyc/den-hearth): `web/e2e-stack/ci.sh`.

## Conventions

- **Edge stores what it cannot read.** Library rows, backups, inbox messages and receipts are sealed on the devices.
  Do not add a route that needs their plaintext.
- **Formats come from [den-spec](https://github.com/oxyc/den-spec)**, checked out at `spec/`. A change to a wire
  format starts there, as a new version file, never an edit to a released one.
- **Shared library rules come from [den-core](https://github.com/oxyc/den-core).** `web/src/vendor/den-core*` is
  its generated build output; regenerate it there rather than editing it here.
- **Tests in proportion.** Prefer an end-to-end test of what a person sees for a behavior change; use unit tests for
  isolated logic. A copy edit or style change needs the static checks, not a new test.
- **Find the cause before writing the fix.** Say in the pull request what was measured and on what.
- **Do not change `VERSION` or the version in `Cargo.toml`.** Releases set `VERSION`.

## Pull requests

- One change per pull request. For anything large, or a change that touches more than one client, open an issue
  first.
- Comments say what the code does and why, not the history of the change.
- Do not commit secrets, real hosts or addresses; examples use `den.example` and documentation address ranges.
- Security problems go through [SECURITY.md](SECURITY.md), not an issue.
