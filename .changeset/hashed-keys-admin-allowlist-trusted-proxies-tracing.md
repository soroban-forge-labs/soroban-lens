---
'@soroban-lens/api': minor
'@soroban-lens/store': minor
'@soroban-lens/cli': minor
---

API keys can be stored hashed in the database (`api_keys`, schema v14: salt, SHA-256 and a 12-character prefix, never the key), managed with `lens keys create|list|revoke|import`. `import` migrates the plain-text `LENS_API_KEYS`. The API picks up stored keys every 30 s and looks them up through the prefix. Admin routes (`/webhooks`, `/admin/*`) need an admin-scoped key and can be limited to networks with `LENS_ADMIN_ALLOWLIST`. `LENS_TRUSTED_PROXIES` makes `X-Forwarded-For` count only from listed proxies, read right to left. Optional OpenTelemetry tracing (request and store spans over OTLP) turns on with the standard `OTEL_*` variables and costs nothing when off; `docker-compose.tracing.yml` runs it with Jaeger.
