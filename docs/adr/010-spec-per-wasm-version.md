# ADR-010: Keep a contract spec per Wasm version, chosen by ledger

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

Typed decoding (#33) stored one spec per contract, and a refresh after an
upgrade replaced it. Every event emitted before the upgrade was then read with
the new Wasm's spec: renamed fields came out under the new names, retyped ones
failed to match, and an event the new Wasm no longer declares lost its typed
view without a word. The typed-field index (#156) inherited the same mistake,
so a filter on an old field name stopped finding old events.

## Decision

Store specs per Wasm hash (`wasm_specs`), and for each contract the ledger from
which it ran each Wasm (`contract_spec_versions`). Decode every event — the
API's typed view and the typed-field index alike — with the version live at its
ledger, and report the hash used as `typed.wasmHash`.

`contract_specs` keeps its meaning, the contract's current lookup, so the
indexer's fetch logic, `lens spec list` and `/contracts/{id}/spec` are
unchanged. Where a new version starts is decided in one place
(`spec-versions.ts`) for both stores: an explicit `fromLedger`, else a stored
`executable_update` system event naming the new hash, else the ledger after the
contract's newest stored event. A contract's first version also covers anything
older than it.

## Alternatives considered

- **Keep replacing the spec.** Wrong for every event before an upgrade, and the
  failure is silent, which is the issue.
- **Version by time of fetch.** `fetchedAt` says when soroban-lens looked, not
  when the contract changed; events between the upgrade and the refresh would
  still be misread, and time is a worse key than the ledger events carry.
- **Ask the RPC for the upgrade ledger.** The instance entry's
  `lastModifiedLedgerSeq` moves on every instance-storage write, so it is only
  an upper bound; `getEvents` for the system event only reaches back as far as
  the RPC's retention window. Using the system event when the indexer already
  stored it gets the exact ledger without either limit.
- **Decode with every version and keep whichever matches.** Two versions often
  match the same bytes (only the field names differ), so a match proves
  nothing.

## Consequences

- An upgrade whose ledger is not known is placed after the newest stored event.
  Events indexed between the upgrade and the refresh are read with the old spec
  until `lens spec import --from-ledger` corrects it. The indexer stores system
  events unless `--type` excludes them, so this fallback is the exception;
  refreshing promptly keeps its window small.
- Versions are per ledger, not per event: events from the same ledger as the
  upgrade but earlier transactions are read with the new spec.
- Saving a spec re-reads all of the contract's events for the typed-field index,
  as it already did; the history is small, so finding a version is a binary
  search in memory.
- Migration 13 turns each stored spec into its contract's first version from
  ledger 0, with no network access.

## References

- Issue [#157](https://github.com/soroban-forge-labs/soroban-lens/issues/157)
- `packages/store/src/spec-versions.ts`, `src/spec.ts` (`ContractSpecTimeline`)
- `packages/store/test/spec-versions.test.js`, the conformance suite in `src/testing.ts`
- [docs/typed-events.md](../typed-events.md#contract-upgrades)
