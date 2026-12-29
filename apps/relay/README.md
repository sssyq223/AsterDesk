# AsterDesk Relay

Cloudflare Worker and Durable Object deployment for AsterDesk's outbound
remote-control link. The relay owns pairing admission, per-side transport
credentials, connection presence, revocation, and opaque frame forwarding. It
does not store or interpret RACP payloads.

## Pairing lifetime

The invitation is single-use and expires after ten minutes by default. Once
claimed, the phone can reconnect with its existing cookie until the separate
device authorization deadline (thirty days by default, or the explicit
host-provided deadline). Disconnects and stale invitation alarms do not shorten
or renew that deadline. Revocation deletes the pairing and closes its sockets.
Legacy paired records without a device deadline use `pairedAt + 30 days`
(or `createdAt + 30 days` if the pairing timestamp is absent).

The mobile HTML is served with `Cache-Control: no-store` and embeds the root package
version at build time.

## Development

```bash
pnpm install
pnpm --filter @asterdesk/relay test
pnpm --filter @asterdesk/relay typecheck
pnpm --filter @asterdesk/relay dev
```

## Deployment

### Automatic publication

`.github/workflows/relay-deploy.yml` validates changes to Relay, remote-web,
chat-ui, shared, and root build inputs on pull requests. The same paths on
`main` automatically publish the validated Worker artifact. A manual run is
also available on `main`; other branches validate without publishing. Production
runs are serialized and do not interrupt an in-flight deployment.

Create the `relay-production` GitHub Actions environment and configure:

- Secret `CLOUDFLARE_API_TOKEN`: a scoped Cloudflare token authorized to deploy
  Workers (including the existing Durable Object binding) in the target account.
- Secret `CLOUDFLARE_ACCOUNT_ID`: the target account ID.
- Variable `RELAY_PUBLIC_URL`: the HTTPS root URL of this Worker, for example
  `https://asterdesk-relay.asterdesk-relay.workers.dev`.

Repository-level secrets/variables with the same names also work. Restrict the
production environment to `main` and apply any required deployment approvals.
Missing configuration fails the deployment instead of reporting a skipped
publication as success. No production secrets are used by pull-request tests.
The packaged Worker is loaded locally without persisted state to fingerprint its
HTML. After deployment, a bounded public check verifies that exact HTML content,
the expected client version, and `Cache-Control: no-store`. Failed checks fail
the run; they do not revoke
paired devices or reset Durable Object storage. Retry a failed main run after
correcting configuration, or dispatch the workflow on current `main`.

Both LAN and Relay build the same mobile client, including the personal
assistant. Shared-client changes merged into `main` therefore reach the public
page without a separate manual publish. LAN pages update with the installed
desktop build; desktop-host features and protocol changes still require a new
desktop version. Changing only the Worker cannot upgrade an installed host.

### Manual publication

From a validated checkout, use environment credentials in non-interactive
shells (`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`), or authenticate
Wrangler interactively before deploying:

```bash
pnpm --filter '@asterdesk/remote-web...' run build
pnpm --filter @asterdesk/relay exec wrangler login
pnpm --filter @asterdesk/relay run deploy
```

Keep the explicit `run deploy`: `pnpm deploy` is a different built-in command.

The free Workers plan supports the SQLite-backed Durable Object declared in
`wrangler.jsonc`. WebSockets use the Hibernation API so an idle paired device
does not keep the object active.

The current deployment for this branch is
`https://asterdesk-relay.asterdesk-relay.workers.dev`.
