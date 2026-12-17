# HTTP Request Body Limits

The backend enforces byte limits before controller, provider, or storage logic
is called. Requests over a configured limit receive HTTP `413` with the
canonical `PAYLOAD_TOO_LARGE` response body.

| Request type | Environment setting | Default | Valid range |
| --- | --- | ---: | ---: |
| JSON and URL-encoded bodies | `HTTP_JSON_BODY_LIMIT_BYTES` | 1 MiB | 1 byte–10 MiB |
| Webhook JSON/URL-encoded bodies | `HTTP_WEBHOOK_BODY_LIMIT_BYTES` | 256 KiB | 1 byte–the JSON limit |
| Multipart file | `HTTP_MULTIPART_FILE_LIMIT_BYTES` | 10 MiB | 1 byte–100 MiB |

Webhook bodies use the lower webhook ceiling while retaining the raw bytes
needed for HMAC verification. Multipart uploads use in-memory Multer storage,
with one file per request, at most 20 fields, 64 KiB per field, and 21 total
parts; no partial file is written to disk, and Multer discards an upload once a
configured limit is hit.
The chunked document endpoint has an additional 5 MiB per-chunk ceiling.

All settings are validated at startup. The webhook setting cannot exceed the
general JSON setting. Increasing a ceiling increases the maximum memory
available to a request and should be reviewed against reverse-proxy and
application capacity.

