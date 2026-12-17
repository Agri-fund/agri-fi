# Recovery-link device binding

Password-recovery links are bound to the initiating recovery session. Store a
one-way session identifier, creation time, source metadata, and masked device
details with the token. Confirmation must reject a token that is expired,
already consumed, or presented from a different session/device context.

Treat a mismatch as a security event: keep existing sessions revoked, notify
the account owner, and route the attempt for review. Do not log raw recovery
tokens, device fingerprints, or personal data.
