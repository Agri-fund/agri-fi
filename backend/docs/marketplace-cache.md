# Marketplace response cache

The open-deals response cache is keyed by request URL and authenticated viewer.
Concurrent cache misses for the same key are coalesced within an API replica;
the first request runs the database query and other requests share its result.
This keeps a cold-key burst to one database query per replica (not one query
across the entire deployment).

The cache uses a 30-second TTL with ±20% random jitter to reduce synchronized
expiry. Cache reads or writes that fail are logged and fall back to the
database result; a cache outage does not block a successful marketplace read.
Waiters share a leader request for up to 5 seconds. If it is still running,
one fallback request is started and subsequent waiters join that fallback;
this avoids indefinite waiting while still bounding fan-out.

Prometheus exposes `marketplace_cache_requests_total` with `result` values
`hit`, `miss`, and `coalesced`. The cache is process-local for request
coalescing, while Redis (when configured) shares completed entries across
replicas. Database query timeout and pool limits remain the final upper bound
when a leader or fallback query stalls.
