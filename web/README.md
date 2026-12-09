# Den web

Svelte 5 and TypeScript, built with Vite and served by den-edge. Use Node 24, as CI does.

```sh
npm ci --ignore-scripts
npm run dev
```

Vite proxies to the public stack named by `DEN_PUBLIC_STACK` (e.g. `https://den.example`). A contributor can redeem a guest invite and exercise the real
guest-authorized Atlas, Hearth, TorBox and Remux paths without LAN access. From the repository root,
`./scripts/dev.mjs` installs dependencies when needed and starts Vite; `./scripts/dev.mjs --local-edge` also starts
the Rust backend with isolated state in `.dev/data`, which persists until explicitly removed. E2E configurations
always replace these defaults with dead loopback
targets and reject real-service overrides. The default uses live guest data and resources, so never use it for
fixtures or automation. Because browser storage is origin-local, paste a fresh invite into localhost Settings →
Sharing, or replace only an existing guest's “Use Den on your phone” link origin with `http://localhost:5173/`
while preserving its fragment.

## Formatting and checks

```sh
npm run format        # Prettier: source, components, styles, tests, scripts, and docs
npm run lint          # Check formatting, ESLint, CSS, Svelte, and TypeScript; does not modify files
npm test              # Unit tests
npm run test:e2e      # Playwright navigation, gestures, layout, and media regression tests
npm run build         # Production bundle and precompressed assets
```

`npm run format:check`, `npm run lint:js`, and `npm run lint:css` can also run independently. CI runs the lint command before tests and the production build. Prettier's Svelte plugin formats component markup, scripts, and styles together. ESLint checks JavaScript, TypeScript, Svelte components, and the tests, using the recommended language and Svelte rules. Formatting rules are left to Prettier so the tools agree. Vendored source, generated WASM bindings, build output, and test artifacts are excluded from formatting.

See [the browser test guide](e2e/README.md) for Playwright setup and [detail parity coverage](test/DETAIL_PARITY.md) for screen behavior.

## Sharing

Settings › Sharing lends a library's addons to a guest. The host names a guest, picks the addons and gets an invite code (or a `/#invite=<code>` link); the guest pastes it under "Shared with you", or opens the link, which fills the code in and opens Sharing for them to redeem. A guest needs no library of their own.

- `src/lib/grants.ts` is the den-edge client for both sides: the host's `/lib/{id}/grants` routes and the guest's `/grant/redeem`, `/grant/addons` and `/grant/{gid}`.
- `src/lib/grants.svelte.ts` holds what a guest was given. It lives in browser storage only (`den.grants`), never in the library log, so it cannot sync to a TV this browser later pairs with. An expired grant is kept and asked again, since its host can extend it; a grant den-edge no longer knows is dropped for good.
- `src/settings/SharingSection.svelte` is the screen.
- A guest's addons are virtual installs, `/<addon>/~<gid>`, on this origin. `relayFetch` sends `x-den-grant: <gid>:<secret>` to those bases (and to a `/remux` session naming one) in place of the library's membership proof. The header is same-origin only and never goes in a URL. A shared scout answers no `/stream` or `/play`, so a guest gets no Sources list or downloads and plays through den-remux.

## CSS conventions

- Keep component styles in the component's `<style>` block. Reserve `src/app.css` for shared tokens, page defaults, and common chrome such as glass surfaces.
- Use the existing color, spacing, and surface custom properties before adding a new shared token. Name classes, custom properties, and animations in kebab-case.
- Put base styles before their states and responsive overrides. Group related selectors and consolidate duplicate rules instead of appending competing overrides. Keep selectors shallow; avoid `!important`.
- Preserve explicit WebKit fallbacks for line clamping, glass, and touch selection. Stylelint's narrow exceptions document the intentional browser compatibility rules; they are not generated prefixes to remove.
- Keep reduced-motion behavior and stable media dimensions. A styling change must preserve retained route layouts, scroll restoration, and snapshot transitions.
- Explain any local Stylelint suppression with a reason. Unused or unexplained suppressions fail lint.

To measure production bundles using the existing secure preview and pairing, run `npm run build`
and visit `/__build/#library` on the Vite preview origin. `/` keeps its normal development/HMR
behavior. The build preview shares the API proxies and browser storage; it never copies credentials.
Rebuild after source changes. This measures the built frontend, not the production Rust server's
HTTP policy: validate CSP, conditional requests, and cache headers against the deployed service.
