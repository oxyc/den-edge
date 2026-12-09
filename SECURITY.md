# Security policy

## Reporting a vulnerability

Report it privately through GitHub's security advisories: on this repository, open **Security › Report a
vulnerability** (<https://github.com/oxyc/den-edge/security/advisories/new>). Please do not open a public issue,
pull request or discussion for it.

Say what an attacker can do, through which route, and how to reproduce it. A proof of concept against a local Edge
(`./scripts/dev.mjs --local-edge`) is ideal; do not test against anyone else's deployment or use real household
data. Den is maintained by one person, so allow a few days for a first reply. Fixes land on `main` and ship in the
next release; only the latest release is supported.

## Threat model

den-edge is a household's relay and the host of Den Web. Its device API and web app are reachable from the public
internet; the household's own devices and members are trusted, and anyone else is not. It is meant to hold nothing
it can read: library rows, the TV's backup, inbox messages, assistant requests and playback receipts are sealed on
the devices before they arrive (see [den-spec](https://github.com/oxyc/den-spec) for each format), and the rest is
small JSON it validates and bounds. Someone who takes over the server should learn a library's size and timing, not
its contents.

## Scope

- **Library access**: reading, writing, deleting or starting a library without its credential, or getting past
  `NEW_LIBRARIES`, the per-library budgets or the visitor caps.
- **Plaintext exposure**: Edge learning, storing or logging anything the devices seal, or a key that opens it.
- **Pairing and recovery**: completing a pairing without its code, or guessing recovery codes faster than the
  documented rate limits allow.
- **Guest grants**: redeeming an expired, revoked or used invite, exceeding a grant's device slots, or reaching
  another library's grants or installs.
- **The MCP authorization server** (`src/oauth.rs`): forging or replaying a token, approving a connection without
  a member's or live guest's consent, widening a token's scopes, or redirecting a code to an unregistered client.
- **Relays** (`ADDON_RELAY`, `/den`, `/remux`): making Edge fetch anything outside the configured origins, or
  forwarding a membership, grant, cookie or authorization header where it should not go.
- **Host separation**: the web app answering on an `API_HOSTS` name, or device-only routes on a `WEB_HOSTS` name.
- **Den Web and the TV apps**: script injection, a Content-Security-Policy bypass, or a Cast page that trusts a
  parent origin outside its allowlist.
- **Signed media**: forging or extending a signed media URL.
- **Release images**: a published image that is not the one its tag's CI built and signed.

## Out of scope

- Attacks that need a household member's unlocked device, library key or owner PIN.
- Metadata Edge necessarily sees to relay: sizes, timing, addresses, library ids.
- Self-hosted deployments run without HTTPS or with `NEW_LIBRARIES=open` on a public name.
- Volumetric denial of service.
