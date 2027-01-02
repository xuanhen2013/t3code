# Product analytics in the no-telemetry build

The server reports both telemetry tiers as `off` with an environment lock named
`no-telemetry`. The wire schemas still accept upstream tiers so clients can connect to servers
with other versions. Neither a saved choice, a managed policy, a shell variable nor a client
request can enable uploads in this build.

## Boundaries

- [AnalyticsService](../../apps/server/src/telemetry/AnalyticsService.ts) returns a fixed status and
  rejects tier changes. Recording events, errors or account and device observations never creates
  an identity, a queue, a background worker or a transport.
- Web, desktop and mobile clients omit analytics dimensions and device identifiers from WebSocket
  handshakes. Authentication, authorization and protocol negotiation still use their own fields.
  Clients do not synchronize telemetry settings across hosts.
- The [Relay tracing layer](../../packages/shared/src/relayTracing.ts) installs no exporter. Neither
  a build-time credential nor a runtime endpoint can turn it on. Mobile crash and startup uploads
  and task-cache telemetry are disabled as well.
- The [provider feedback RPC](../../apps/server/src/ws.ts) rejects Codex `/feedback` before opening
  a provider session or uploading a conversation or logs to OpenAI.
- [Agent feedback](../../apps/server/src/feedback/FeedbackStore.ts) is stored on the host with
  `sent = 0`. A requested report is saved only on approval. Clients offer feedback settings and
  approval only for hosts that advertise local-only behavior. Older records retain their original
  delivery status.

## Diagnostics and checks

An operator can still configure a personal OTLP receiver for diagnostic traces, logs and metrics.
The receiver settings are independent of product telemetry. See
[telemetry and diagnostics](../user/telemetry.md) for configuration and for the separate mobile
notification feature.

When updating from upstream, exercise the forced-on and full-tier tests with the OTel SDK enabled.
Check that no product request or identity file appears and that an explicitly configured OTLP
receiver still works. Keep the settings lock, client handshake filtering and desktop request
blocker covered independently of the server's disabled analytics service.
