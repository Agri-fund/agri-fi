# Issues #1506-1509 implementation guide

This document turns the accepted outcomes from issues #1506, #1507, #1508,
and #1509 into a single implementation plan. It is a design and verification
guide for follow-up code changes; it does not claim that the controls are
already implemented.

## Scope and current state

| Issue | Required outcome | Existing repository state |
|---|---|---|
| #1506 | SSRF-safe provider and webhook URLs | `DOCUMENT_CLASSIFICATION_URL` and several alert webhook variables are read by backend services. Direct `fetch`/Axios calls currently do not apply a shared DNS/IP policy. |
| #1507 | CSP-compatible chart and component rendering | `frontend/next.config.js` and `security-headers.middleware.ts` define separate policies. Both currently allow `unsafe-inline` and `unsafe-eval`; the CSP report endpoint sends reports to Sentry. |
| #1508 | Safe startup secret validation | `injectApplicationSecrets()` loads a JSON secret before Nest starts, and `env.validation.ts` validates required environment keys. There is no central secret contract or stable startup diagnostic code for provider failures. |
| #1509 | Unified escrow/investment incident dashboard | An escrow SLI dashboard exists, and the main Grafana dashboard includes RabbitMQ queues. Investment health and recovery panels are not yet presented as one incident view with explicit status semantics. |

The implementation sequence should be:

1. Add the shared backend URL policy (#1506).
2. Define the secret contract and bootstrap diagnostics (#1508).
3. Consolidate the frontend CSP policy and remove unsafe exceptions (#1507).
4. Add the unified Grafana incident dashboard and smoke checks (#1509).

The four changes can be implemented in separate pull requests. This document
is the cross-cutting specification that keeps their acceptance criteria,
tests, and rollout checks consistent.

## Shared design decisions

- Prefer a narrow, reusable primitive over scattered URL checks.
- Fail closed when URL or secret validation is inconclusive.
- Never include a secret value, URL credential, or raw webhook payload in logs,
  metrics, alerts, or diagnostic errors.
- Use stable machine-readable diagnostic codes for startup failures.
- Use aggregate metrics and status enums for dashboards; do not expose raw
  transaction payloads.
- Add tests at the boundary that can regress: URL parsing/resolution,
  request dispatch, CSP headers/rendering, startup injection, and dashboard
  smoke checks.

## #1506 - SSRF protection for provider URLs and webhooks

### Recommended design

Create a single backend primitive, for example
`backend/src/common/http/safe-external-http.ts`, with two responsibilities:

1. `validatePublicUrl(rawUrl)` parses and validates a URL.
2. `requestPublicUrl()` validates the URL, resolves DNS, pins the validated
   address for the connection, and handles redirects manually.

The primitive should be used by every outbound call whose destination can be
configured by a user or administrator. The initial inventory is:

- `DOCUMENT_CLASSIFICATION_URL`
- `ALERT_WEBHOOK_URL`
- `SLACK_WEBHOOK_URL`
- `DISCORD_WEBHOOK_URL`
- `SELF_HEALING_ALERT_WEBHOOK_URL`
- URL fields in the `webhooks` module
- Any provider URL added by future integrations

Do not add a URL check only at configuration load time. The URL must be
validated again immediately before each request because DNS answers and
configuration can change.

### URL parsing rules

`validatePublicUrl()` must:

- Accept only `http:` and `https:`. Reject schemes such as `file:`, `gopher:`,
  `ftp:`, `javascript:`, and protocol-relative URLs.
- Reject usernames, passwords, and fragments. Reject empty hostnames.
- Normalize the URL and require an explicit hostname.
- Reject decimal/octal/hex integer host forms and other alternate IP
  representations. Use the standard URL parser and `net.isIP()` to identify
  literals; do not rely on string prefix checks.
- Apply an optional per-provider hostname allowlist when the provider contract
  requires one. The public-IP rule remains mandatory even for allowlisted
  hosts.

### Address policy

Resolve both IPv4 and IPv6 answers. Validate every returned address and reject
the request if any answer is not globally routable. Use a maintained IP
classification library such as `ipaddr.js` rather than a hand-written range
table.

The policy must block:

- IPv4 private, loopback, link-local, multicast, unspecified, broadcast,
  carrier-grade NAT, and reserved/documentation ranges.
- IPv6 loopback, link-local, unique-local, multicast, unspecified,
  IPv4-mapped, and reserved ranges.
- Cloud metadata addresses, including `169.254.169.254`, and other
  link-local destinations.

The validation result should contain the original hostname and the validated
address list. It should not expose secret values or credentials.

### DNS rebinding protection

A normal HTTP client can resolve the hostname again after validation, allowing
the DNS answer to change between validation and connection. The request
client must therefore pin the validated address.

Recommended implementation:

- Resolve the hostname once with `dns.lookup(..., { all: true })`.
- Validate every resolved address.
- Configure the HTTP client's `lookup` callback to return only the validated
  address selected for the connection.
- Keep the original hostname for TLS SNI and certificate verification.
- For literal IP URLs, validate the literal and connect directly.
- Cache a validated answer only for the shortest TTL required by the provider;
  never reuse it past its DNS TTL.

If the chosen HTTP stack cannot pin DNS safely, do not use it for these URLs.
Use a request library/dispatcher that supports address pinning and TLS hostname
verification.

### Redirect handling

Automatic redirects are not sufficient because the redirect target can point
to an internal address.

- Disable automatic redirects.
- Follow at most five redirects.
- Re-run the full URL parsing, DNS resolution, address validation, and pinned
  connection for every `Location`.
- Rebuild the target with the standard URL parser; reject malformed and
  protocol-relative locations.
- Preserve only the approved HTTP method/body semantics for redirects.
- Stop on a redirect loop or a target outside the provider's optional
  hostname allowlist.

### Error behavior

The caller should receive a safe, typed error such as
`EXTERNAL_URL_BLOCKED`, `EXTERNAL_URL_DNS_FAILED`, or
`EXTERNAL_URL_REDIRECT_LIMIT`. Logs should contain the error code, provider
name, and request ID only. Do not log the raw URL, DNS answer, or response
body.

### Test matrix

Unit tests should cover:

- `http`, `https`, and rejected schemes.
- Credentials, fragments, malformed URLs, and alternate IP spellings.
- IPv4 private, loopback, metadata, link-local, multicast, unspecified,
  carrier-grade NAT, and reserved ranges.
- IPv6 loopback, link-local, unique-local, multicast, unspecified,
  IPv4-mapped, and reserved ranges.
- Hostnames resolving to only public addresses.
- Hostnames resolving to a mix of public and blocked addresses.
- DNS failure and an empty DNS answer.
- DNS rebinding simulation where validation answers public addresses but a
  second lookup returns a private address.
- Redirects to private IPv4 and IPv6 targets.
- Redirect loops and the redirect limit.
- The original hostname remaining intact for TLS certificate verification.

Integration tests should use a local HTTP/HTTPS server for public-address
simulation and mock DNS answers. They should assert that:

- The client connects to the validated address rather than re-resolving.
- A redirect target is validated before connection.
- A blocked target never reaches a socket.
- The provider/webhook caller receives the typed safe error.

### Rollout

1. Introduce the primitive and unit tests.
2. Route provider and webhook callers through it.
3. Add integration tests for the real caller paths.
4. Enable fail-closed behavior in staging.
5. Monitor blocked-request counters and errors for one release cycle.
6. Enable the same behavior in production.

## #1507 - CSP-compatible chart and component rendering

### Recommended policy

Use one CSP source of truth in the frontend middleware. Remove the duplicate
static CSP block from `frontend/next.config.js`; otherwise middleware and
static headers can produce conflicting policies.

The target policy is:

```text
default-src 'self';
script-src 'self' 'nonce-<request-nonce>';
style-src 'self' 'nonce-<request-nonce>';
img-src 'self' data: blob: https://ipfs.io https://*.cloudfront.net;
connect-src 'self' wss://api.agri-fi.com https://horizon.stellar.org https://horizon-testnet.stellar.org;
frame-ancestors 'none';
form-action 'self';
base-uri 'self';
object-src 'none';
upgrade-insecure-requests;
report-uri /api/csp-report;
```

The policy should not contain `unsafe-inline` or `unsafe-eval` in `script-src`.
The nonce must be generated per request and propagated to Next.js internal
scripts. The middleware should set the enforced header in production and
`Content-Security-Policy-Report-Only` only during the explicit staging rollout.

### Chart and dynamic component compatibility

The frontend currently uses Recharts in dashboard, market, referral, and
statistics components. Recharts may create inline SVG/style attributes.

The implementation should:

- Replace inline `style` objects with external CSS classes where practical.
- Use CSS custom properties for theme values, rather than per-render style
  attributes.
- Avoid `dangerouslySetInnerHTML` and runtime `eval` for dynamic components.
- Initialize chart components through normal React component props and
  external CSS; do not inject `<script>` or `<style>` strings.
- Keep dynamic imports and component registries typed and static.
- If Recharts cannot eliminate inline style attributes, add a narrowly
  documented `style-src-attr 'unsafe-inline'` exception. Do not add
  `unsafe-inline` to `script-src`, and do not add `unsafe-eval`.

Any exception must include:

- The component/library that requires it.
- The exact directive and browser support.
- The security risk and why a code change cannot remove it.
- An owner and review date.
- A removal condition and a follow-up issue.

### CSP reporting

Keep the existing `/api/csp-report` route, but make reporting operational:

- Validate the report body and size before processing.
- Redact or omit document URLs containing query strings or sensitive tokens.
- Add environment and release tags.
- Emit a Sentry warning with a stable `csp-violation` tag.
- Add staging and production alerts for sustained violation-rate growth.
- Do not include raw report payloads in application logs.

The report endpoint should have a small body limit and return `400` for malformed
reports. It should not become an unauthenticated data ingestion sink.

### Browser test matrix

Playwright tests should run with `CSP_MODE=enforce` and a restrictive policy.
At minimum:

- Load the home page and verify the CSP header has no `unsafe-inline` or
  `unsafe-eval` in `script-src`.
- Render a representative Recharts dashboard, market chart, and referral
  chart.
- Render a dynamic dashboard widget from the widget registry.
- Assert that no CSP violation is emitted for approved chart/component paths.
- Assert that an injected inline script is blocked.
- Assert that an injected inline event handler is blocked.
- Assert that an unsupported remote script/style is blocked.
- Verify that the CSP report endpoint receives a violation in report-only
  staging mode.

The tests should run in Chromium and, if the browser matrix supports it,
Firefox/WebKit. The test should fail on unexpected CSP violations, not merely
check header text.

### Rollout

1. Add nonce generation and a single policy source.
2. Run report-only mode in staging and collect violations.
3. Convert chart/component inline styles that are under project control.
4. Document any Recharts-only exception and obtain security review.
5. Run the restrictive Playwright suite in staging.
6. Enable enforcement in staging, then production.
7. Monitor Sentry violation alerts and remove exceptions when the library or
   component changes allow it.

## #1508 - startup secret contract and diagnostics

### Recommended design

Create a central secret contract, for example
`backend/src/secrets/secret-contract.ts`, which declares every secret key
required for application startup.

Each entry should define:

- Environment key and optional secret-provider JSON property.
- Required/optional status.
- Environment applicability (`development`, `test`, `production`).
- Format validator and minimum length.
- Whether direct environment fallback is allowed.
- A stable diagnostic code.

The contract should include the current required environment keys and all
production secrets. It must be the only source used for:

- Secret-provider mapping.
- Environment validation.
- Startup preflight checks.
- Deployment validation.
- Documentation generation or a CI check.

### Bootstrap flow

The startup order should remain:

1. Load direct environment fallback where allowed.
2. Load the configured secret provider.
3. Validate the secret payload against the contract.
4. Inject values into `process.env` in memory.
5. Run `ConfigModule` environment validation.
6. Start Nest and telemetry.

The secret provider should:

- Return only a JSON object.
- Reject malformed JSON, arrays, `null`, and non-string values.
- Reject missing mapped keys.
- Validate each key against the central format rule.
- Fail before Nest application creation.

Use a typed error, for example `StartupSecretError`, with:

```text
code=SECRET_PROVIDER_UNAVAILABLE
code=SECRET_PAYLOAD_INVALID
code=SECRET_KEY_MISSING
code=SECRET_KEY_MALFORMED
code=SECRET_CONFIG_INVALID
```

The diagnostic should include the key name and code, but never the value.
Do not emit the provider response, raw secret JSON, stack object, or
configuration object in startup logs.

### Fallback policy

Direct environment fallback is appropriate only in development and test,
unless a deployment explicitly documents a different exception. Production
must require a configured provider or a deployment-native secret injection
mechanism that has the same validation contract.

If the provider is unavailable:

- Development/test may fall back only when the contract allows it.
- Production must fail closed with `SECRET_PROVIDER_UNAVAILABLE`.
- A fallback must not mask malformed or missing values.

### Production deployment gate

Add a deployment preflight that reads the same secret contract and verifies:

- Every required production key is present.
- Every value satisfies the format rule.
- The provider secret ID/reference is configured.
- The deployment's IAM/runtime role can read the provider reference.
- The ECS/Kubernetes task definition has no unsafe fallback.

The deployment should reject unsafe configuration before traffic is switched.
ECS should retain a deployment circuit breaker and rollback behavior so a
failed startup does not keep a broken task revision active.

### Test matrix

Bootstrap unit tests should cover:

- Valid direct environment fallback in development/test.
- Valid provider payload and key mapping.
- Provider unavailable.
- Provider timeout.
- Provider returns malformed JSON.
- Provider returns `null`, array, or non-object JSON.
- Provider returns a missing key.
- Provider returns a non-string or empty value.
- Provider returns a malformed secret format.
- An unknown or duplicate key mapping.
- No secret value appears in the error message or startup log.
- A stable diagnostic code is returned for each failure.

Integration/bootstrap tests should cover:

- Nest startup succeeds with a valid provider payload.
- Nest startup fails before application creation when a required key is missing.
- A production deployment rejects direct fallback.
- A valid environment fallback succeeds only where the contract permits it.
- A provider failure does not expose the provider response.

### Rollout

1. Introduce the central contract and typed startup error.
2. Route bootstrap and `ConfigModule` validation through it.
3. Add unit/integration tests and log redaction checks.
4. Add the deployment preflight and CI check.
5. Run staged production-like bootstrap tests.
6. Require the preflight in production deployment.
7. Document the provider/fallback exception policy in the deployment runbook.

## #1509 - unified escrow and investment incident dashboard

### Dashboard design

Create one Grafana dashboard, for example
`devops/grafana/dashboards/incident-health.json`, with a UID such as
`agri-fi-incident-health`. It should use the existing Prometheus datasource
and contain the following panels.

#### Queue and lag

- Primary escrow queue depth.
- Escrow DLQ depth.
- Consumer count and consumer throughput.
- Queue lag, derived from the oldest ready message timestamp when available.
- Outbox pending count.

The dashboard should show a `no data` state separately from zero. It should
not infer that a missing exporter means a healthy queue.

#### Transaction outcomes

- Escrow attempt success/failure/skipped rates.
- Stellar transaction failure rate.
- Failed payment count.
- Failure reasons grouped by a bounded enum.

#### Recovery

- DLQ replay success/failure rate.
- DLQ head age.
- Failed payment retry outcome.
- Reconciliation mismatch count.
- Time from failure to recovery when the metric is available.

#### Investment health

- Investment status counts by the central `InvestmentStatus` enum:
  `pending`, `confirmed`, `active`, `releasing`, `completed`, `cancelled`,
  `failed`, and `refunded`.
- A clear distinction between operational states (`pending`, `confirmed`,
  `active`, `releasing`) and terminal states (`completed`, `cancelled`,
  `failed`, `refunded`).
- Investment failure/recovery trend, with no customer or transaction payload.

### Status definitions

Define the dashboard semantics in a shared document or JSON metadata:

- **Escrow attempt**: `success`, `failure`, or `skipped`.
- **Investment state**: the `InvestmentStatus` enum.
- **Recovery**: a failed or stranded item that reached a terminal successful
  state or was explicitly reconciled.
- **Failure rate**: failures divided by all completed attempts, excluding
  `skipped` unless a separate skipped panel is required.
- **Queue lag**: time between the oldest ready message timestamp and current
  time, or a documented fallback derived from queue depth and consume rate.

Do not map an investment status to an escrow outcome using a one-off dashboard
expression. Add a central metric label or status mapping service if the
existing enum and escrow outcome labels cannot be compared directly.

### Alert links

Every alert panel or alert rule should include a `runbook_url` that points to
the relevant section of `docs/runbooks/escrow.md`, such as:

- queue backlog / consumer outage;
- DLQ growth / replay;
- Stellar failure rate;
- reconciliation mismatch;
- failed payment retry.

The alert map should be updated with the same URL. Links should open a
specific runbook section, not only the document root.

### Sensitive-data policy

The dashboard may query aggregate Prometheus metrics only. It must not:

- Embed raw logs, webhook payloads, account IDs, transaction hashes, or
  customer identifiers.
- Link to a log query that defaults to raw payloads.
- Add labels containing deal IDs, investment IDs, or user IDs.
- Use dashboard variables that accept arbitrary free-text payload filters.

The dashboard should use bounded labels for status, result, reason, queue,
and environment.

### Smoke tests

Add a smoke test, for example
`scripts/smoke-incident-dashboard.mjs`, that:

- Loads the dashboard JSON and validates the UID, title, datasource, and
  expected panel IDs.
- Verifies every Prometheus expression is syntactically valid.
- Verifies every alert link points to an existing runbook anchor.
- Queries the staging Grafana API and asserts that all expected panels render
  and have a datasource.
- Repeats the same check against production.
- Fails if a panel has a label/value that could expose a raw payload.

The staging and production smoke checks should run after dashboard deployment.
They should use a read-only Grafana service account and never print the token.

### Rollout

1. Add shared status semantics and metric-label documentation.
2. Create the dashboard JSON and alert links.
3. Validate JSON and Prometheus expressions in CI.
4. Deploy to staging and run the smoke test.
5. Review the dashboard with operations for status and recovery semantics.
6. Deploy to production and run the production smoke test.
7. Update the alert map and runbook anchors.

## Acceptance criteria traceability

| Issue | Acceptance criterion | Planned evidence |
|---|---|---|
| #1506 | Hostnames/literals resolve to allowed public destinations only | Unit tests for public/private IPv4/IPv6 and DNS answers; integration test verifies pinned connection. |
| #1506 | Private, loopback, metadata, and link-local addresses are blocked | Address-policy unit tests and socket-level integration tests. |
| #1506 | Redirect targets receive the same validation | Manual redirect tests for private IPv4/IPv6 targets. |
| #1506 | DNS rebinding protections are documented | This document's DNS rebinding section and rebinding integration test. |
| #1506 | Unit/integration tests cover IPv4, IPv6, DNS, redirects | Test matrix above. |
| #1507 | CSP prohibits unsafe-inline where supported | Header assertions and restrictive Playwright test. |
| #1507 | Charts/dynamic components use CSP-compatible initialization | Chart and widget browser tests under enforced CSP. |
| #1507 | Violations monitored in staging and production | Sentry tags/environment alerts and staged rollout checks. |
| #1507 | Browser tests verify restrictive rendering | Playwright tests for charts, widgets, and blocked inline script. |
| #1507 | Exceptions documented and reviewed | Exception template and security review in rollout. |
| #1508 | Required secret keys declared centrally | `secret-contract.ts` and CI contract check. |
| #1508 | Secret values never enter startup logs | Log redaction test and safe typed errors. |
| #1508 | Missing/malformed secrets fail with safe diagnostic code | Typed startup errors and bootstrap test matrix. |
| #1508 | Bootstrap tests cover fallback/provider failures | Unit and integration test matrix. |
| #1508 | Production deployment rejects unsafe startup config | Deployment preflight plus ECS/Kubernetes failure behavior. |
| #1509 | Queue lag, failure rate, recovery metrics | Unified dashboard panel specification. |
| #1509 | Consistent escrow/investment status definitions | Shared status semantics and bounded labels. |
| #1509 | Alert links open relevant runbook sections | Runbook URL/anchor test and alert map update. |
| #1509 | No sensitive payloads exposed | Aggregate-only metrics and dashboard smoke check. |
| #1509 | Smoke tests verify staging and production panels | Read-only Grafana API smoke test in both environments. |

## Follow-up pull request structure

The follow-up implementation should be split to keep review and rollback
manageable:

1. `security(api): add SSRF-safe external HTTP client`
2. `security(infra): validate startup secret contract`
3. `feat(frontend): enforce CSP-compatible chart rendering`
4. `feat(observability): add unified incident health dashboard`

Each pull request should include the relevant test evidence and update the
directly related runbook or environment documentation. The PR closing this
documentation issue should reference #1506-#1509 and keep this document as the
cross-cutting source of truth.
