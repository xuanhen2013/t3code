# Telemetry and diagnostics

This build disables product usage uploads, built-in Relay connection trace exports, and mobile
crash and startup reporting. The telemetry level is locked to **Off**. Saved settings, fleet sync,
managed policy and environment variables (including `T3CODE_TELEMETRY_ENABLED=true` and
`T3CODE_TELEMETRY_TIER=full`) cannot enable these uploads. This build does not create a telemetry
install or device ID, send account identifiers for analytics, or sync a telemetry choice to other hosts.

**Agent feedback** and `t3 feedback` save reports on the host running this build. Nothing is sent
to T3. When you ask for a report, you can review it and choose whether to include conversation
text before saving it. Run `t3 feedback list` on the host to inspect saved reports. Clients only
enable feedback settings and saving on hosts that confirm uploads are disabled by this build.

## Agent activity for mobile notifications

When **Publish agent activity** is enabled on a host, it sends project and thread titles, model
names, activity status, and environment and thread identifiers to the T3 Connect relay for
[mobile notifications and live activities](./mobile-notifications.md). Publish agent activity controls these updates.

## Export diagnostics to your own OpenTelemetry receiver

The desktop and web clients send diagnostic spans to their connected T3 server, which records them locally and forwards them when an OTLP trace receiver is configured.

Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf). Saved endpoints are sent without headers (neither `T3CODE_OTLP_HEADERS` nor `OTEL_EXPORTER_OTLP_*HEADERS`). For a collector that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
