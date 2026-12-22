---
'@soroban-lens/api': minor
'@soroban-lens/store': minor
---

API keys can expire (`name:key:scope:expiry`): expired keys get a 401 naming the key and the expiry, keys about to expire are logged at startup, and `GET /admin/keys` lists every key's expiry. Admin actions (creating and deleting webhooks) are recorded in a new `admin_audit_log` table (schema v13, SQLite and Postgres) and served at `GET /admin/audit-log`. The POST body limit is configurable with `LENS_MAX_BODY_BYTES` (default 100 KiB) and is enforced from `Content-Length` before reading. `/events` documents its `Accept: text/csv` negotiation.
