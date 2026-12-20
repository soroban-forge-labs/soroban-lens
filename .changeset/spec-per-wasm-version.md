---
"@soroban-lens/store": minor
"@soroban-lens/api": minor
"@soroban-lens/cli": minor
---

Keep a contract's spec for each Wasm version (#157). Specs are stored per Wasm hash with the ledger from which each contract ran each Wasm, and every event is decoded with the version live at its ledger; the typed view reports it as `typed.wasmHash`. Adds `EventStore.listContractSpecVersions`, `lens spec versions` and `lens spec import --from-ledger`. Migration 13 turns existing spec rows into first versions without a re-fetch.
