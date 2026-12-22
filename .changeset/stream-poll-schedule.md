---
"@soroban-lens/ingest": minor
"@soroban-lens/cli": minor
---

Each contract stream is now scheduled on its own. A `contractIds` entry in `lens.config.json` can be `{ "id": "C...", "pollIntervalMs": 60000 }` to give that contract its own idle poll interval, falling back to the global `pollIntervalMs`. Every idle wait carries up to ±10% of random jitter so streams do not reach the RPC node at the same instant; `LENS_POLL_JITTER=false` (or `"pollJitter": false`) turns it off.
