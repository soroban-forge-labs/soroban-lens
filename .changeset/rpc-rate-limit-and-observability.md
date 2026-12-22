---
"@soroban-lens/ingest": minor
"@soroban-lens/cli": minor
---

Cap total RPC requests per second across all streams with `--max-rps` / `LENS_RPC_MAX_RPS`: one shared token bucket per provider, requests over the cap wait instead of failing, and the wait shows on /metrics as `lens_rpc_rate_limit_waits_total` and `lens_rpc_rate_limit_wait_seconds_total` (#348). `--log-level debug` / `LENS_LOG_LEVEL=debug` logs each `getEvents` page's stream, latency, event count and ledger range (#349). `lens_rpc_request_duration_seconds` gains an `endpoint` label (host only) and the Grafana dashboard groups its percentiles by it (#350). New `lens_events_deduplicated_total{contract}` counts events dropped by dedupe (#351).
