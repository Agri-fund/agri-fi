# Regional failover drill evidence

The disaster-recovery drill must produce a machine-readable record in addition
to the reminder issue. The runner should write one JSON object with these
fields:

```json
{
  "startedAt": "2026-01-01T00:00:00Z",
  "detectedAt": "2026-01-01T00:04:12Z",
  "promotedAt": "2026-01-01T00:05:01Z",
  "restoredAt": "2026-01-01T00:07:44Z",
  "rtoSeconds": 464,
  "rpoSeconds": 12,
  "rollback": "not-required",
  "secretsRedacted": true,
  "customerDataIncluded": false
}
```

Success requires `restoredAt` to be present, the recovered health check to be
green, and `secretsRedacted`/`customerDataIncluded` to have the safe values
shown above. A failed drill must record `rollback: required`, the last
completed phase, and the operator who approved restoration. Store the artifact
with the dated drill issue; never include tokens, connection strings, or
customer payloads in logs.
