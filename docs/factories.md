# Following contracts deployed by a factory

Factory patterns (AMM pairs, vaults) deploy new contracts at runtime. Lens can
follow them: name the factory, the event that announces a new child, and where
the child's address is in that event. When an announcement is indexed, Lens
starts a stream for the new contract from the ledger the event is in, so the
child's first events are not missed.

```bash
# Standalone ingest
soroban-lens-ingest -c <factory id> --factory '<factory id>:sym:pair_created:pair'

# Full indexer
LENS_FACTORIES='<factory id>:sym:pair_created:pair' lens index -c <factory id>
```

A factory is `<factory contract id>:<topic>:<field>`. Separate several with
commas in `LENS_FACTORIES`, or repeat `--factory`.

| Part | Meaning |
|---|---|
| factory contract id | The factory. It must be one of the indexed contracts, or its announcements are never seen (Lens logs a warning at start). |
| topic | The first topic segment of the announcing event, in the forms `--topic` accepts: `sym:pair_created`, `str:…`, or base64 XDR. |
| field | Where the child's contract address is: `value` (the event's value is the address), `topic[N]` (topic segment N, from 0), or the name of a key in the event's value when it is a map. |

An announcement whose field is missing, or holds an account rather than a
contract, is skipped. It never stops indexing.

## Children survive restarts

Every child is recorded with its factory, the announcing ledger and event id:
in `factory-children.json` next to the database for `lens index`, and in the
cursor directory (`--cursor-dir`, default `./data`) for the standalone ingest
CLI. On restart each child resumes from its own saved cursor. A child recorded
just before a crash, with no cursor yet, starts at its announcing ledger, or at
the node's oldest retained ledger if that is later. The record is written
before the factory's cursor moves past the announcement, so a crash in between
replays the announcement rather than losing the child.

## Limits

- A child's stream uses the same `--topic` and `--type` filters as every other
  contract stream.
- A topic-only stream (no contract ids) follows no factories, because it already
  sees every contract.
- In a bounded run (`--end-ledger`), a child announced in the very last page is
  recorded but not read before the run ends; the next run picks it up.
