# Payout destination and session safety

Payout destination changes are high-risk account operations. Apply the same
step-up policy used for other sensitive actions when the account role or payout
amount crosses its configured threshold. A destination remains pending during
the cooling-off/callback window and must not receive funds until verification
has completed. Record challenge, approval, rejection, and expiry as separate
audit events without storing the destination secret in logs.

Refresh-token revocation is authoritative for session administration. When a
token or token family is revoked, invalidate the corresponding session cache
entry on every instance and derive the next session list from the blocklist
state. Keep the audit record independent of the cache so logout, password
reset, and MFA-disable history remains available after cache eviction.
