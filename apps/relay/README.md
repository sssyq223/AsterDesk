# AsterDesk Relay

Cloudflare Worker and Durable Object deployment for AsterDesk's outbound
remote-control link. The relay owns pairing admission, per-side transport
credentials, connection presence, revocation, and opaque frame forwarding. It
does not store or interpret RACP payloads.

## Development

```bash
pnpm install
pnpm --filter @asterdesk/relay test
pnpm --filter @asterdesk/relay typecheck
pnpm --filter @asterdesk/relay dev
```

## Deployment

Authenticate Wrangler once, then deploy:

```bash
pnpm --filter @asterdesk/relay exec wrangler login
pnpm --filter @asterdesk/relay run deploy
```

The free Workers plan supports the SQLite-backed Durable Object declared in
`wrangler.jsonc`. WebSockets use the Hibernation API so an idle paired device
does not keep the object active.

The current deployment for this branch is
`https://asterdesk-relay.asterdesk-relay.workers.dev`.
