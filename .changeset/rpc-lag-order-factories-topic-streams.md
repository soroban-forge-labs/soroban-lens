---
"@soroban-lens/ingest": minor
"@soroban-lens/cli": minor
---

With several RPC URLs, the pool compares every provider's latest ledger every 30 seconds; one trailing the best by more than `LENS_RPC_MAX_LAG_LEDGERS` (default 10) is warned about and deprioritised, and `lens_rpc_provider_latest_ledger{index}` / `lens_rpc_provider_lagging{index}` are on /metrics (#353). A `getEvents` page whose ledger sequence or close time goes backwards is logged and counted in `lens_ledger_order_violations_total{kind}` (#354). Factory contracts can be followed with `--factory` / `LENS_FACTORIES`: an announcement starts a stream for the new contract from its creation ledger, and children are persisted across restarts (#355). The standalone ingest CLI accepts a topic filter with no contract, indexing every matching contract (#356).
