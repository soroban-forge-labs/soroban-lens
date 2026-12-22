---
"@soroban-lens/ingest": minor
"@soroban-lens/store": minor
"@soroban-lens/api": minor
"@soroban-lens/cli": minor
---

New `LENS_MAX_CONSECUTIVE_FAILURES` (`maxConsecutiveFailures`, off by default): a stream whose polls fail that many times in a row is stopped while the other streams carry on, and `/status` reports it with `status: "failed"`, `failedAt` and `lastError`. The mark clears the next time the stream saves its position.
