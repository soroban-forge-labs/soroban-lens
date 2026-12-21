# Contributing to soroban-lens

The repo is deliberately split so that **multiple people can work at once without
tripping over each other**. Most of the rules below exist to protect that.

## Module ownership map

| Module | Directory | Owner | Depends on | Depended on by |
|---|---|---|---|---|
| 1 — Ingestion & RPC | `packages/ingest` | **Person A** | `@stellar/stellar-sdk` | Module 5 |
| 2 — Decoding & Storage | `packages/store` | **Person B** | `@stellar/stellar-sdk` | Modules 3, 5 |
| 3 — Query API | `packages/api` | **Person C** | Module 2 | Module 4 (over HTTP) |
| 4 — Web UI | `apps/web` | **Person D** | *nothing* — HTTP only | — |
| 5 — Deployment, Docs & DX | `packages/cli`, `deploy/`, `docs/`, `.github/` | **Person E** | Modules 1, 2 | — |

Note that `packages/cli` belongs to **Module 5**, not to a sixth module. It is
where `lens doctor` and the indexer runner live — operator-facing tooling, which
is Person E's remit.

Owner means "reviews changes and owns the interface". Anyone can open a PR
against any module.

### Why the graph is this shape

**Module 1 and Module 2 do not depend on each other.** That is the single most
important structural decision in the repo. Module 1 emits `RawEvent`; Module 2
accepts a structurally identical `RawEventInput` that it declares itself. There
is no shared package and no build ordering between them, so Person A and
Person B are never blocked on each other.

The price: **`RawEvent` and `RawEventInput` must stay identical**. Changing
either is a breaking change to the whole pipeline. If you change one:

1. Change both, in the same PR.
2. Update both READMEs.
3. Say so in the PR title: `breaking(contract): …`.

`packages/cli/src/indexer.ts` is where the two meet, and it passes Module 1's
output straight into Module 2's input. If that ever stops type-checking, the
contract has drifted — that compile error is the guard rail, so do not paper
over it with a cast.

**Module 4 depends on nothing in the repo.** The UI talks HTTP and mirrors the
response types by hand in `apps/web/src/types.ts`. Person D can work against
`npm run seed` data while Person C is mid-refactor.

## Architecture decisions

Decisions that shape the module graph or the storage/API contracts are recorded
as short ADRs in [`docs/adr/`](docs/adr/README.md). If a change revisits a settled
decision, add a new ADR that supersedes the old one instead of rewriting history.

## The interfaces

Three contracts hold the system together. Keep them small; changing them costs
everyone.

| Contract | Defined in | Consumed by |
|---|---|---|
| `RawEvent` | `packages/ingest/src/types.ts` | Module 2 (structurally) |
| `EventStore` | `packages/store/src/store.ts` | Module 3, Module 5 |
| `openapi.json` | `packages/api/openapi.json` | Module 4, third parties |

### `EventStore`

The storage trait. The API codes against it and never touches SQLite. Adding
Postgres means a second implementation, not a rewrite. Implementations must
guarantee:

1. `insertEvents` is idempotent on event id — Module 1 is at-least-once and
   *will* replay after a crash.
2. Results are ordered by event id, which for Soroban is ledger order.
3. Pagination is keyset, not offset — pages stay correct while the indexer
   writes behind them.

### `openapi.json`

Committed, and the same file the server serves at `/openapi.json`, so the two
cannot drift. A test asserts every implemented route appears in the spec: add a
route without documenting it and CI fails.

## Getting set up

```bash
npm install          # Node 22.13+
npm run build
npm test
```

No network needed. Every suite runs against `fixtures/testnet-events.json`,
which is real captured testnet data.

### Node version and editor setup

`.nvmrc` pins the Node version CI tests on. Run `nvm use` (or `fnm use`, or
`asdf install`) before `npm install` so you get that version rather than
whatever your shell defaults to.

`.editorconfig` sets 2-space indentation, LF line endings and a final newline,
so editors that honour it need no manual configuration.

## Working on one module

```bash
npm test  -w @soroban-lens/store
npm run build -w @soroban-lens/api
```

Modules 3, 4 and 5 can all be developed with no RPC access at all:

```bash
npm run seed         # loads the fixture into ./data/lens.db
npm run api          # serve it
npm run web          # explore it
```

## Tests

- **`node:test`**, built in. No test framework dependency.
- Tests are plain JavaScript under `test/`, importing from the built `dist/`.
  `npm test` builds first. This keeps the toolchain at one compiler.
- `apps/web` is the exception: Vite owns its build and its `tsconfig.json` sets
  `noEmit`, so `tsconfig.test.json` emits just the pure modules to
  `.test-build/` for the test run. Component rendering is not covered —
  adding that means picking a DOM harness, which v0.1 deliberately has not.
- **New behaviour needs a test.** Bug fixes need one that fails before the fix.
- **Tests must not need the network.** Use the fixture. If you are testing
  something the fixture cannot express — a node forgetting a ledger, an RPC
  timing out — use a scripted fake, as `packages/ingest/test/poller.test.js`
  does.

- **Opt-in suites stay out of `npm test`.** `npm run test:integration` runs
  `packages/cli/integration/` against a real local node (Docker:
  `docker compose -f docker-compose.integration.yml up -d`) and also runs in a
  nightly CI job. The Postgres half of the store conformance suite runs when
  `LENS_TEST_POSTGRES_URL` is set (`docker-compose.postgres.yml` does it for you).
  The default suite needs neither, so the offline guarantee holds.

If you change `fixtures/testnet-events.json`, re-run everything: several suites
assert on specific event ids, and `fixtures/README.md` documents exactly which
decoding cases the file is there to cover.

### Migrations and cursors

Clients hold page cursors, and an upgrade must not invalidate them. Rule: **a
migration must not change the ordering or the key that a cursor encodes.** Event
cursors are the event id, and the keyset is `ORDER BY id`. Contract-list cursors
are `(snapshot ledger, last_ledger, contract_id)`. If a change really needs a new
cursor format, accept the old one alongside it for at least one release.

`packages/store/test/cursor-migrations.test.js` enforces this for every migration
automatically. It rolls the database back to just before each migration, takes
cursors there, reopens (upgrades) the store, and checks that each cursor
continues without skipping or repeating rows. A new migration is covered as soon
as it is added to `MIGRATIONS`. If that test fails, fix the migration rather than
the test.

## Style

- TypeScript `strict`, plus `noUncheckedIndexedAccess`. No `any`; prefer
  `unknown` and narrow.
- Comments explain **why**, not what. A comment restating the code is noise; a
  comment explaining why the code is surprising is the valuable kind.
- Keep module public surfaces in `src/index.ts`. Anything not exported there is
  internal.
- No new runtime dependencies without discussion. "Dependency light" is a
  stated project goal — `node:sqlite`, `node:http` and `node:test` are all used
  in preference to popular alternatives on purpose.

## Pull requests

1. Branch from `main`.
2. Prefix the title with the module: `ingest:`, `store:`, `api:`, `web:`,
   `deploy:`, `docs:`. Use `breaking(contract):` for the shared types.
3. Keep a PR inside one module wherever you can. A PR touching three modules
   needs three reviewers and blocks three people.
4. `npm test` and `npm run build` must pass. CI also builds the Docker images
   and runs the stack end to end against the fixture.
5. Update the module's README when you change its interface.

### Changesets

Any user-facing PR needs a changeset: run `npx changeset`, pick the affected
packages and the bump type, and commit the generated `.changeset/*.md` file.
The release workflow turns changesets into `CHANGELOG.md` entries and version
bumps. CI warns when a PR touches `packages/` without one.

## Filing issues

[ISSUES.md](./ISSUES.md) has 100 scoped follow-ups, twenty per module, tagged
**trivial** / **medium** / **high**. It opens with a "Where to start" list of
issues that need one file each, and a note on which two are the real ceilings on
what soroban-lens can do.

All 100 are filed as [GitHub issues](https://github.com/soroban-forge-labs/soroban-lens/issues)
too, with matching numbers, so `ISSUES.md #43` and GitHub issue #43 are the same
thing. Filter by module with the `module-*` labels, or by effort with
`effort: trivial` / `medium` / `high`.

Comment on an issue before you start it — a number of them overlap, and the file
says so where they do.

For a new issue, say which module it belongs to and what the user-visible
symptom is. "The UI hangs on a contract with 10 000 events" beats "pagination is
slow".

## Verifying a change end to end

```bash
npm run build
npm test
docker compose up --build            # the whole stack
npm run doctor -- -c <YOUR_CONTRACT>  # preflight against a real network
```

## License

Contributions are accepted under [Apache-2.0](./LICENSE).
