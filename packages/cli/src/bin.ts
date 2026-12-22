#!/usr/bin/env node
/**
 * `lens` — the operator-facing entry point.
 *
 *   lens doctor   check everything before you wait on a silent failure
 *   lens index    run the ingest -> store pipeline
 *   lens seed     load the committed testnet fixture
 *   lens stats    what is in the database
 *   lens tail     follow new events as they are indexed
 */
import { parseArgs } from 'node:util';
import { access, readFile } from 'node:fs/promises';
import {
  SqliteEventStore,
  PostgresEventStore,
  copyStore,
  archiveAndPrune,
  importArchive,
  exportParquet,
} from '@soroban-lens/store';
import type { EventStore, ContractSpecRecord, EventQuery, RawEventInput } from '@soroban-lens/store';
import { resolveConfig, describeConfig } from './config.js';
import { formatReport, runDoctor } from './doctor.js';
import { applyFixes, formatFixes } from './fix.js';
import { buildTailQuery, followEvents, formatEvent, formatEventJson, TailUsageError, wantsColor } from './tail.js';
import { runIndexer } from './indexer.js';
import { restoreBackup } from './backup.js';
import { runKeys } from './keys.js';
import { assertContractIds, isContractId, CONTRACT_ID_HINT, loadContractIdsFromFile, ContractFileParseError } from '@soroban-lens/ingest';
import {
  describeSpecRecord,
  describeSpecVersion,
  lookupContractSpec,
  recordFromWasmFile,
  rpcSpecSource,
} from './specs.js';

const USAGE = `
lens — soroban-lens operator CLI

Usage:
  lens doctor [options]              Preflight: Node, data dir, database, RPC, clock skew, contract ids.
  lens doctor --fix                  Apply the safe remedies first: .env, data dir, pending migrations.
  lens index  [options]              Run the indexer (ingest -> decode -> store).
  lens seed   [--fixture <path>]     Load a captured getEvents response (and, by default, its
                                     contracts' specs) into the database.
  lens stats  [options]              Print database statistics.
  lens tail   [filters] [--json]     Follow events as they are indexed, colourised or as NDJSON.
  lens prune [bounds] [--archive <dir>] [--vacuum]
                                     Delete events by ledger, age or contract. --vacuum rewrites
                                     the file so it shrinks (slow; needs free space up to the db size).
                                     --archive writes them to <dir>/<contract>/<YYYY-MM>.ndjson.gz first.
  lens archive import <path>         Load archived .ndjson.gz files (a file or a directory) back in.
  lens contract hide|unhide <id>     Hide a contract from lists and default queries; rows are kept.
  lens contract hidden               List hidden contracts.
  lens redecode [--all]              Re-run the decoder over previously-failed rows.
  lens verify [--repair]             Check event rows, contract summaries and batch checksums.
  lens rollup rebuild                Recompute the daily (contract, topic, day) rollup table.
  lens store vacuum                  Reclaim disk space after a prune (same caveats as --vacuum).
  lens store copy --from sqlite:<path> --to postgres:<url> [--batch-size <n>] [--skip-verify]
                                     Copy events, specs and cursors between stores, resumably.
  lens migrate --down --to <n>       Roll back migrations above version <n>.
  lens export <path> [filters]       Write events as NDJSON (or Parquet with --format parquet
                                     or a .parquet path), backend-portable. Filters:
                                    -c <id>, --from-ledger/--to-ledger <n>,
                                    --from-time/--to-time <t>.
  lens store export --ndjson [...]   Same as export; writes to stdout when path is '-' or omitted.
  lens backup <path>                 Consistent copy of the whole database, safe while indexing.
  lens restore <path> [--force]      Replace the database with a backup (stop the indexer first).
  lens import <path>                 Load an NDJSON snapshot written by 'lens export'.
  lens store import <path>           Same as import (NDJSON).
  lens spec [list]                   Show which contracts have a spec for typed decoding.
  lens spec fetch -c <id>            Look a contract's spec up on-chain now (refreshes it).
  lens spec refresh [--only-missing] Re-fetch every stored contract's spec (or only the missing ones).
  lens spec import -c <id> <wasm>    Use a local Wasm build's spec for a contract. With
                                    --from-ledger <n>, as the version live from that ledger.
  lens spec versions -c <id>         Show each Wasm version of a contract's spec and its first ledger.
  lens spec import -c <id> <wasm>    Use a local Wasm build's spec for a contract.
  lens keys create <name> [--scope read|admin]
                                     New API key, stored hashed; printed once.
  lens keys list|revoke <name>       Stored keys (never shown again) / stop one working.
  lens keys import                   Store the LENS_API_KEYS entries hashed (migration).
  lens config [options]              Print each resolved setting, its value and where it came from
                                     (flag, env or default).
  lens completion [bash|zsh|fish]    Generate shell auto-completion script.


Options:
  -c, --contract <id>     Contract to watch. Repeatable. (env LENS_CONTRACT_IDS)
      --contracts-file <path>  Load contract ids from a file (one per line, # comments allowed).
                          Merged with any -c flags; duplicates silently dropped.
      --rpc-header <h>    'Name: value' header for the RPC. Repeatable.
                          Values are redacted in all output. (env LENS_RPC_HEADERS)
      --retry-attempts <n>     Total RPC attempts including the first.
      --retry-base-delay <ms>  First retry delay.
      --retry-max-delay <ms>   Ceiling on any one retry delay.
  -n, --network <name>    testnet | mainnet | futurenet  (env LENS_NETWORK)
  -r, --rpc-url <url>     Override the network's RPC URL. (env LENS_RPC_URL)
      --rpc-url-list <url> Repeatable ordered RPC failover list. (env LENS_RPC_URLS)
      --archive-url <url>  Public Stellar history archive root. (env LENS_ARCHIVE_URL)
  -d, --db <path>         SQLite file. (env LENS_DB_PATH, default ./data/lens.db)
      --data-dir <path>   Working directory for state. (env LENS_DATA_DIR)
      --start-ledger <n>  First ledger when no cursor is stored. (env LENS_START_LEDGER)
      --from-now          Start uncursored streams at the node's latest ledger, not the
                          oldest retained one. Ignored, with a log line, for streams that
                          already have a cursor. Mutually exclusive with --start-ledger.
      --end-ledger <n>    Stop after this ledger; index exits once reached. (env LENS_END_LEDGER)
      --topic <t>         Topic filter, positional and repeatable; '*' matches any one
                          position. (env LENS_TOPICS)
      --type <t>          Event type filter: contract | system | diagnostic. (env LENS_EVENT_TYPE)
      --start-date <date> index: begin at the first ledger closed at or after this ISO 8601
                          date (2026-03-01 or 2026-03-01T09:30:00Z), found with getLedgers.
                          Instead of --start-ledger; only for streams with no saved cursor.
                          (env LENS_START_DATE)
      --page-size <n>     Events per RPC page, 1-10000. (env LENS_PAGE_SIZE)
      --page-size-min <n> Let the page size adapt, no lower than this. (env LENS_PAGE_SIZE_MIN)
      --page-size-max <n> Let the page size adapt, no higher than this. (env LENS_PAGE_SIZE_MAX)
      --reorg-depth <n>   Recent ledgers re-read to catch reorgs; 0 is off. (env LENS_REORG_DEPTH, default 3)
      --poll-interval <n> Milliseconds to wait at the tip. (env LENS_POLL_INTERVAL_MS)
      --poll-max-interval <n> Maximum idle wait after repeated empty polls. (env LENS_POLL_MAX_INTERVAL_MS)
      --once              index: stop once caught up to the network tip.
      --max-events <n>    index: stop after this many events.
      --dry-run           index: fetch and decode as normal, print a per-page summary,
                          write nothing and leave cursors as they are.
      --shard <N/M>       index: process only the streams whose stable hash mod M equals N
                          (0 <= N < M). Run M processes with N = 0..M-1 to spread decoding
                          across cores. Requires a shared database (Postgres) for M > 1.
      --fixture <path>    seed: file to load (default fixtures/testnet-events.json).
      --before-ledger <n> prune: delete events with ledger below this.
      --older-than-days <n>
                          prune: delete events whose ledger closed over <n> days ago.
                          Combined with -c and/or --before-ledger they all have to match.
      --all               redecode: re-run over every row, not only failures.
      --repair            verify: recompute derived rows and contract summaries.
      --only-missing      spec refresh: skip contracts that already have a spec.
      --concurrency <n>   spec refresh: how many lookups to run at once (default 4).
      --down              migrate: roll back rather than apply forward.
      --to <n>            migrate --down: target schema version.
      --fix               doctor: create .env and data/, run pending migrations. Never
                          deletes anything, never touches network settings.

tail filters (the API's, by the same rules):
  -c, --contract <id>     Follow one contract. Omit to follow every indexed contract.
      --topic <t>         Topic prefix, positional and repeatable; '*' matches any one position.
      --address <G…|M…|C…> Events mentioning this address anywhere.
      --tx-hash <hex>     Events from one transaction.
      --search <text>     Substring match on decoded topics and value (3+ characters).
      --successful-only   Skip events from failed contract calls.
      --from-ledger <n>   Replay matching history from this ledger, then keep following.
      --from-time <t>     Replay from an ISO-8601 time or epoch seconds, then keep following.
      --json              One full event per line (NDJSON), for piping into jq.
      --max-events <n>    Stop after this many matching events.
  -h, --help              Show this help.

Examples:
  lens doctor -c CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC
  lens index  -c CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC --once
  lens seed
  lens tail   -c CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC --topic transfer
  lens tail   --topic transfer --json | jq .value
`;

/** `lens export` filter flags that fail shape checks (#155). */
class ExportUsageError extends Error {
  override readonly name = 'ExportUsageError';
}

import { StartDateError, applyStartDate } from './start-date.js';

async function main(argv: string[]): Promise<number> {
  const command = argv[0];
  const rest = command && !command.startsWith('-') ? argv.slice(1) : argv;

  const { values, positionals } = parseArgs({
    args: rest,
    options: {
      contract: { type: 'string', short: 'c', multiple: true },
      'contracts-file': { type: 'string' },
      network: { type: 'string', short: 'n' },
      'rpc-url': { type: 'string', short: 'r' },
      'rpc-url-list': { type: 'string', multiple: true },
      'archive-url': { type: 'string' },
      db: { type: 'string', short: 'd' },
      'data-dir': { type: 'string' },
      'start-ledger': { type: 'string' },
      'start-date': { type: 'string' },
      'end-ledger': { type: 'string' },
      topic: { type: 'string', multiple: true },
      type: { type: 'string' },
      'page-size': { type: 'string' },
      'page-size-min': { type: 'string' },
      'page-size-max': { type: 'string' },
      'reorg-depth': { type: 'string' },
      'poll-interval': { type: 'string' },
      'poll-max-interval': { type: 'string' },
      'rpc-header': { type: 'string', multiple: true },
      'retry-attempts': { type: 'string' },
      'retry-base-delay': { type: 'string' },
      'retry-max-delay': { type: 'string' },
      once: { type: 'boolean' },
      'from-now': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      shard: { type: 'string' },
      all: { type: 'boolean' },
      repair: { type: 'boolean' },
      force: { type: 'boolean' },
      down: { type: 'boolean' },
      to: { type: 'string' },
      from: { type: 'string' },
      'batch-size': { type: 'string' },
      'skip-verify': { type: 'boolean' },
      vacuum: { type: 'boolean' },
      archive: { type: 'string' },
      format: { type: 'string' },
      'max-events': { type: 'string' },
      fixture: { type: 'string' },
      'before-ledger': { type: 'string' },
      'older-than-days': { type: 'string' },
      fix: { type: 'boolean' },
      'only-missing': { type: 'boolean' },
      ndjson: { type: 'boolean' },
      concurrency: { type: 'string' },
      address: { type: 'string' },
      'tx-hash': { type: 'string' },
      search: { type: 'string' },
      'successful-only': { type: 'boolean' },
      'from-ledger': { type: 'string' },
      'to-ledger': { type: 'string' },
      'from-time': { type: 'string' },
      'to-time': { type: 'string' },
      json: { type: 'boolean' },
      scope: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true, // 'export <path>', 'import <path>', 'completion <shell>'
  });

  if (values.help || !command || command.startsWith('-')) {
    process.stdout.write(`${USAGE}\n`);
    return values.help ? 0 : 2;
  }

  // Load contract ids from --contracts-file (if given) and merge with -c flags.
  // File ids come first; -c ids are appended, then duplicates are dropped.
  let contractIds: string[] | undefined;
  if (values['contracts-file'] !== undefined) {
    let fileIds: string[];
    try {
      fileIds = await loadContractIdsFromFile(values['contracts-file']);
    } catch (error) {
      if (error instanceof ContractFileParseError) {
        process.stderr.write(`error: ${error.message}\n`);
        return 2;
      }
      throw error;
    }
    // Merge: file ids first, then -c flags; duplicates silently dropped.
    const seen = new Set<string>(fileIds);
    const merged = [...fileIds];
    for (const id of values.contract ?? []) {
      if (!seen.has(id)) {
        seen.add(id);
        merged.push(id);
      }
    }
    contractIds = merged;
  } else if (values.contract !== undefined) {
    contractIds = values.contract;
  }

  // --shard N/M: validated here so a typo fails with exit code 2 before any
  // database or network work happens.
  let shard: { index: number; count: number } | undefined;
  if (values.shard !== undefined) {
    const match = /^(\d+)\/(\d+)$/.exec(values.shard.trim());
    if (!match) {
      process.stderr.write(`error: --shard must be N/M (e.g. 0/4), got "${values.shard}"\n`);
      return 2;
    }
    const index = Number(match[1]);
    const count = Number(match[2]);
    if (!Number.isInteger(count) || count < 1) {
      process.stderr.write(`error: --shard M must be a positive integer, got "${values.shard}"\n`);
      return 2;
    }
    if (!Number.isInteger(index) || index < 0 || index >= count) {
      process.stderr.write(`error: --shard N must satisfy 0 <= N < M (M=${count}), got "${values.shard}"\n`);
      return 2;
    }
    shard = { index, count };
  }

  let config: ReturnType<typeof resolveConfig>;
  try {
    config = resolveConfig({
    ...(values['from-now'] ? { fromNow: true } : {}),
    ...(values.network !== undefined ? { network: values.network } : {}),
    ...(values['rpc-url'] !== undefined ? { rpcUrl: values['rpc-url'] } : {}),
    ...(values['rpc-url-list'] !== undefined ? { rpcUrls: values['rpc-url-list'] } : {}),
    ...(values['archive-url'] !== undefined ? { archiveUrl: values['archive-url'] } : {}),
    ...(contractIds !== undefined ? { contracts: contractIds } : {}),
    ...(values.db !== undefined ? { db: values.db } : {}),
    ...(values['data-dir'] !== undefined ? { dataDir: values['data-dir'] } : {}),
    ...(values['start-ledger'] !== undefined ? { startLedger: Number(values['start-ledger']) } : {}),
    ...(values['end-ledger'] !== undefined ? { endLedger: Number(values['end-ledger']) } : {}),
    ...(values.topic !== undefined ? { topics: values.topic } : {}),
    ...(values.type !== undefined ? { eventType: values.type } : {}),
    ...(values['page-size'] !== undefined ? { pageSize: Number(values['page-size']) } : {}),
    ...(values['page-size-min'] !== undefined ? { pageSizeMin: Number(values['page-size-min']) } : {}),
    ...(values['page-size-max'] !== undefined ? { pageSizeMax: Number(values['page-size-max']) } : {}),
    ...(values['reorg-depth'] !== undefined ? { reorgDepth: Number(values['reorg-depth']) } : {}),
    ...(values['poll-interval'] !== undefined ? { pollInterval: Number(values['poll-interval']) } : {}),
    ...(values['poll-max-interval'] !== undefined ? { maxPollInterval: Number(values['poll-max-interval']) } : {}),
    ...(values['rpc-header'] !== undefined ? { rpcHeaders: values['rpc-header'] } : {}),
    ...(values['retry-attempts'] !== undefined ? { retryAttempts: Number(values['retry-attempts']) } : {}),
    ...(values['retry-base-delay'] !== undefined ? { retryBaseDelay: Number(values['retry-base-delay']) } : {}),
    ...(values['retry-max-delay'] !== undefined ? { retryMaxDelay: Number(values['retry-max-delay']) } : {}),
    ...(shard !== undefined ? { shard: `${shard.index}/${shard.count}` } : {}),
    });
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  switch (command) {
    case 'doctor': {
      // Fixes run first, so the report that follows describes the result.
      if (values.fix) process.stdout.write(formatFixes(await applyFixes(config)));
      const { text, exitCode } = formatReport(await runDoctor(config));
      process.stdout.write(text);
      return exitCode;
    }

    case 'tail': {
      let built: ReturnType<typeof buildTailQuery>;
      try {
        // -c straight from the flags, not config.contractIds: LENS_CONTRACT_IDS
        // is what the indexer watches, and may name several contracts, whereas
        // tail follows the one you asked for or, with none, all of them.
        built = buildTailQuery({
          contract: values.contract,
          topic: values.topic,
          address: values.address,
          txHash: values['tx-hash'],
          search: values.search,
          successfulOnly: values['successful-only'],
          fromLedger: values['from-ledger'],
          fromTime: values['from-time'],
        });
      } catch (error) {
        if (error instanceof TailUsageError) {
          process.stderr.write(`error: ${error.message}\n`);
          return 2;
        }
        throw error;
      }
      let maxEvents: number | undefined;
      if (values['max-events'] !== undefined) {
        maxEvents = Number(values['max-events']);
        if (!Number.isInteger(maxEvents) || maxEvents < 1) {
          process.stderr.write(`error: --max-events must be a positive integer, got "${values['max-events']}"\n`);
          return 2;
        }
      }
      try {
        await access(config.dbPath);
      } catch {
        // Opening a missing path would quietly create an empty database and
        // then follow it forever, which looks exactly like a quiet contract.
        process.stderr.write(`error: no database at ${config.dbPath}. Run \`lens index\` (or \`lens seed\`) first, or pass --db.\n`);
        return 1;
      }

      const controller = new AbortController();
      for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => controller.abort());
      // `| head` closing the pipe is a normal way to stop tailing, not a crash.
      process.stdout.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EPIPE') controller.abort();
      });

      const color = !values.json && wantsColor(process.stdout);
      const store = new SqliteEventStore({ path: config.dbPath });
      try {
        if (!values.json) {
          process.stderr.write(
            `[lens] following ${built.query.contractId ?? 'every contract'} in ${config.dbPath}` +
              `${built.fromStart ? ', from history' : ''} (Ctrl-C to stop)\n`,
          );
        }
        await followEvents({
          store,
          query: built.query,
          fromStart: built.fromStart,
          signal: controller.signal,
          maxEvents,
          ...(values['poll-interval'] !== undefined ? { pollIntervalMs: Number(values['poll-interval']) } : {}),
          onEvent: (event) => {
            process.stdout.write(`${values.json ? formatEventJson(event) : formatEvent(event, { color })}\n`);
          },
        });
      } finally {
        await store.close();
      }
      return 0;
    }

    case 'index': {
      try {
        await applyStartDate(config, values['start-date'] ?? process.env.LENS_START_DATE, (m) =>
          process.stderr.write(`[lens] ${m}\n`),
        );
      } catch (error) {
        if (error instanceof StartDateError) {
          process.stderr.write(`error: ${error.message}\n`);
          return 2;
        }
        throw error;
      }
      const controller = new AbortController();
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.on(signal, () => {
          process.stderr.write(`\n[lens] ${signal}, finishing the current batch…\n`);
          controller.abort();
        });
      }
      let result: Awaited<ReturnType<typeof runIndexer>>;
      try {
        result = await runIndexer({
          config,
          signal: controller.signal,
          log: (m) => process.stderr.write(`[lens] ${m}\n`),
          ...(values['max-events'] ? { maxEvents: Number(values['max-events']) } : {}),
          ...(values.once ? { stopWhenCaughtUp: true } : {}),
        ...(values['dry-run'] ? { dryRun: true } : {}),
        });
      } catch (error) {
        // Startup refusals (SQLite lock held by another indexer, Postgres
        // standby waiting for the primary) are operator-facing, not crashes.
        process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
      }
      process.stderr.write(
        `[lens] stopped: ${result.inserted} new event(s) of ${result.seen} seen, through ledger ${result.lastLedger}\n`,
      );
      return 0;
    }

    case 'seed': {
      const path = values.fixture ?? 'fixtures/testnet-events.json';
      const parsed = JSON.parse(await readFile(path, 'utf8')) as { events?: RawEventInput[] };
      const events = parsed.events ?? [];
      const store = new SqliteEventStore({ path: config.dbPath, typedFieldIndex: config.typedFieldIndex });
      try {
        const inserted = await store.insertEvents(events);
        process.stderr.write(
          `[lens] seeded ${config.dbPath} from ${path}: ${inserted} new of ${events.length}\n`,
        );
        // The default fixture comes with the specs of its contracts, captured
        // the same day, so a seeded instance shows typed events (#33) with no
        // network. A custom --fixture has no matching spec file to assume.
        if (values.fixture === undefined) {
          const specsPath = 'fixtures/testnet-specs.json';
          const { specs } = JSON.parse(await readFile(specsPath, 'utf8')) as { specs: ContractSpecRecord[] };
          for (const record of specs) await store.saveContractSpec(record);
          process.stderr.write(`[lens] seeded ${specs.length} contract spec(s) from ${specsPath}\n`);
        }
      } finally {
        await store.close();
      }
      return 0;
    }

    case 'stats': {
      const store = new SqliteEventStore({ path: config.dbPath });
      try {
        const [stats, contracts, topics, streams] = await Promise.all([
          store.getStats({ perContract: true }),
          store.listContracts(10),
          store.countByTopic(10),
          store.listStreamStates(),
        ]);
        process.stdout.write(
          `${JSON.stringify(
            { ...stats, streams, topContracts: contracts, topTopics: topics },
            null,
            2,
          )}\n`,
        );
        if (stats.decodeErrorCount > 0) {
          process.stderr.write(
            `[lens] ${stats.decodeErrorCount} event(s) failed to decode; run \`lens redecode\` to retry them\n`,
          );
        }
      } finally {
        await store.close();
      }
      return 0;
    }

    case 'prune': {
      const rawLedger = values['before-ledger'];
      const rawDays = values['older-than-days'];
      const contracts = values.contract ?? [];
      if (contracts.length > 1) {
        process.stderr.write('error: prune takes at most one --contract\n');
        return 2;
      }
      const contractId = contracts[0];

      // At least one bound, or this would delete the whole database because the
      // operator forgot an argument. The store refuses an empty filter too; this
      // is here so the message names the flags rather than the field names.
      if (rawLedger === undefined && rawDays === undefined && contractId === undefined) {
        process.stderr.write(
          'error: prune requires at least one of --before-ledger <n>, --older-than-days <n> or -c <contract>\n',
        );
        return 2;
      }

      let beforeLedger: number | undefined;
      if (rawLedger !== undefined) {
        beforeLedger = Number(rawLedger);
        if (!Number.isFinite(beforeLedger) || beforeLedger < 0) {
          process.stderr.write(`error: --before-ledger must be a non-negative number, got "${rawLedger}"\n`);
          return 2;
        }
      }

      let olderThanDays: number | undefined;
      if (rawDays !== undefined) {
        olderThanDays = Number(rawDays);
        if (!Number.isFinite(olderThanDays) || olderThanDays <= 0) {
          process.stderr.write(`error: --older-than-days must be a positive number, got "${rawDays}"\n`);
          return 2;
        }
      }

      const describe = [
        contractId === undefined ? undefined : `contract ${contractId}`,
        beforeLedger === undefined ? undefined : `below ledger ${beforeLedger}`,
        olderThanDays === undefined ? undefined : `closed over ${olderThanDays} day(s) ago`,
      ]
        .filter((part) => part !== undefined)
        .join(', ');

      const store = new SqliteEventStore({ path: config.dbPath });
      try {
        if (values.vacuum) process.stderr.write('[lens] vacuum: rewriting the database file to reclaim space. This takes an exclusive lock, can take minutes on a large database, and needs free disk space up to the size of the database while it runs.\n');
        if (values.archive !== undefined) {
          // #390: write the rows to compressed NDJSON, then delete them.
          const result = await archiveAndPrune(store, values.archive, {
            ...(contractId !== undefined ? { contractId } : {}),
            ...(beforeLedger !== undefined ? { beforeLedger } : {}),
            ...(olderThanDays !== undefined ? { olderThanDays } : {}),
          });
          process.stderr.write(
            `[lens] archived ${result.archived} event(s) matching ${describe} into ${result.files.length} file(s) ` +
              `under ${values.archive}, then deleted ${result.deleted}\n`,
          );
          if (values.vacuum) {
            const { beforeBytes, afterBytes } = await store.vacuum();
            process.stderr.write(`[lens] vacuum: ${beforeBytes ?? '?'} -> ${afterBytes ?? '?'} bytes\n`);
          }
          return 0;
        }
        const before = await store.getStats();
        // #386: the file only shrinks with --vacuum, which is slow on big databases.
        const removed = await store.prune(
          {
            ...(contractId !== undefined ? { contractId } : {}),
            ...(beforeLedger !== undefined ? { beforeLedger } : {}),
            ...(olderThanDays !== undefined ? { olderThanDays } : {}),
          },
          { vacuum: values.vacuum === true },
        );
        const after = await store.getStats();
        process.stderr.write(
          `[lens] pruned ${removed} event(s) matching ${describe} ` +
            `(${before.sizeBytes ?? '?'} -> ${after.sizeBytes ?? '?'} bytes)\n`,
        );
        if (!values.vacuum && removed > 0) {
          process.stderr.write(
            '[lens] the file keeps its size until vacuumed: re-run with --vacuum, or run `lens store vacuum` later\n',
          );
        }
      } finally {
        await store.close();
      }
      return 0;
    }

    case 'redecode': {
      const store = new SqliteEventStore({ path: config.dbPath });
      try {
        const rewritten = await store.redecode(values.all ?? false);
        process.stderr.write(
          `[lens] redecoded ${rewritten} row(s)${values.all ? ' (--all)' : ' with a stored decode error'}\n`,
        );
      } finally {
        await store.close();
      }
      return 0;
    }

    case 'verify': {
      const store = new SqliteEventStore({ path: config.dbPath });
      try {
        const problems = await store.checkIntegrity();
        if (problems.length === 0) {
          process.stderr.write('[lens] verify: all rows are internally consistent\n');
          return 0;
        }
        for (const { kind, id, problems: rowProblems } of problems) {
          const label =
            kind === 'contract_summary' ? `contract summary ${id}` : kind === 'batch' ? `insert batch ${id}` : id;
          process.stderr.write(`[lens] ${label}: ${rowProblems.join('; ')}\n`);
        }
        if (values.repair) {
          for (const { kind, id } of problems) {
            // A checksum mismatch means the raw XDR itself changed; there is
            // nothing to recompute it from, so --repair reports it and moves on.
            if (kind === 'batch') continue;
            if (kind === 'contract_summary') await store.repairContractSummary(id);
            else await store.repairRow(id);
          }
          const remaining = await store.checkIntegrity();
          if (remaining.length === 0) {
            process.stderr.write(`[lens] repaired ${problems.length} problem(s); verification passed\n`);
            return 0;
          }
          process.stderr.write(`[lens] repair left ${remaining.length} problem(s)\n`);
          return 1;
        }
        process.stderr.write(`[lens] verify: ${problems.length} problem(s). Re-run with --repair to fix.\n`);
        return 1;
      } finally {
        await store.close();
      }
    }

    case 'rollup': {
      if (positionals[0] !== 'rebuild') {
        process.stderr.write('[lens] usage: lens rollup rebuild\n');
        return 2;
      }
      const store = new SqliteEventStore({ path: config.dbPath });
      try {
        const rows = await store.rebuildDailyRollup();
        process.stderr.write(`[lens] rollup: rebuilt ${rows} (contract, topic, day) row(s)\n`);
        return 0;
      } finally {
        await store.close();
      }
    }

    case 'archive': {
      const path = positionals[1];
      if (positionals[0] !== 'import' || !path) {
        process.stderr.write('[lens] usage: lens archive import <file-or-directory>\n');
        return 2;
      }
      const store = new SqliteEventStore({ path: config.dbPath, typedFieldIndex: config.typedFieldIndex });
      try {
        const result = await importArchive(store, path);
        process.stderr.write(
          `[lens] archive import: ${result.read} event(s) read from ${result.files} file(s), ${result.inserted} new\n`,
        );
        return 0;
      } finally {
        await store.close();
      }
    }

    case 'contract': {
      const sub = positionals[0];
      const id = positionals[1];
      if (sub !== 'hidden' && ((sub !== 'hide' && sub !== 'unhide') || !id)) {
        process.stderr.write('[lens] usage: lens contract hide <id> | lens contract unhide <id> | lens contract hidden\n');
        return 2;
      }
      if (id !== undefined && !isContractId(id)) {
        process.stderr.write(`error: "${id}" is not a contract id. ${CONTRACT_ID_HINT}\n`);
        return 2;
      }
      const store = new SqliteEventStore({ path: config.dbPath });
      try {
        if (sub === 'hidden') {
          const hidden = await store.listHiddenContracts();
          if (hidden.length === 0) process.stdout.write('no hidden contracts\n');
          for (const h of hidden) process.stdout.write(`${h.contractId}  hidden ${h.hiddenAt}\n`);
          return 0;
        }
        const changed = sub === 'hide' ? await store.hideContract(id!) : await store.unhideContract(id!);
        process.stderr.write(
          `[lens] ${id} ${sub === 'hide' ? (changed ? 'hidden' : 'was already hidden') : changed ? 'unhidden' : 'was not hidden'}` +
            (sub === 'hide' ? '; its events are kept (lens contract unhide to undo)\n' : '\n'),
        );
        return 0;
      } finally {
        await store.close();
      }
    }

    case 'store': {
      if (positionals[0] === 'vacuum') {
        // #386: reclaim the space pruned rows left behind.
        process.stderr.write('[lens] vacuum: rewriting the database file to reclaim space. This takes an exclusive lock, can take minutes on a large database, and needs free disk space up to the size of the database while it runs.\n');
        const store = new SqliteEventStore({ path: config.dbPath });
        try {
          const { beforeBytes, afterBytes } = await store.vacuum();
          process.stderr.write(`[lens] vacuum: ${beforeBytes ?? '?'} -> ${afterBytes ?? '?'} bytes\n`);
          return 0;
        } finally {
          await store.close();
        }
      }
      if (positionals[0] !== 'copy' || !values.from || !values.to) {
        process.stderr.write('[lens] usage: lens store copy --from sqlite:<path> --to postgres:<url>\n');
        return 2;
      }
      const batchSize = values['batch-size'] !== undefined ? Number(values['batch-size']) : undefined;
      if (batchSize !== undefined && (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000)) {
        process.stderr.write('[lens] --batch-size must be an integer from 1 to 1000\n');
        return 2;
      }
      let source: EventStore | undefined;
      let target: EventStore | undefined;
      try {
        source = await openStoreUri(values.from, config.typedFieldIndex);
        target = await openStoreUri(values.to, config.typedFieldIndex);
        const result = await copyStore(source, target, {
          ...(batchSize !== undefined ? { batchSize } : {}),
          checkpointName: values.from,
          verify: !values['skip-verify'],
          onBatch: ({ copied, lastId }) => process.stderr.write(`[lens] copied ${copied} event(s), up to ${lastId}\n`),
        });
        process.stderr.write(
          `[lens] store copy: ${result.events} event(s) read, ${result.inserted} new, ` +
            `${result.specs} spec(s), ${result.streams} cursor(s)` +
            (result.resumedAfter ? `, resumed after ${result.resumedAfter}` : '') +
            '\n',
        );
        if (result.verification) {
          const { source: s, target: t, matches } = result.verification;
          process.stderr.write(
            `[lens] verify: source ${s.count} row(s) ${s.checksum.slice(0, 12)}, ` +
              `target ${t.count} row(s) ${t.checksum.slice(0, 12)} — ${matches ? 'match' : 'MISMATCH'}\n`,
          );
          if (!matches) return 1;
        }
        return 0;
      } catch (error) {
        process.stderr.write(`[lens] store copy failed: ${error instanceof Error ? error.message : String(error)}\n`);
        process.stderr.write('[lens] it is safe to re-run the same command; it resumes from the last batch\n');
        return 1;
      } finally {
        await source?.close();
        await target?.close();
      }
    }

    case 'migrate': {
      if (!values.down) {
        process.stderr.write('error: lens migrate currently only supports --down (forward migration runs automatically on open)\n');
        return 2;
      }
      if (values.to === undefined) {
        process.stderr.write('error: --down requires --to <version>\n');
        return 2;
      }
      const toVersion = Number(values.to);
      if (!Number.isFinite(toVersion) || toVersion < 0) {
        process.stderr.write(`error: --to must be a non-negative number, got "${values.to}"\n`);
        return 2;
      }
      const store = new SqliteEventStore({ path: config.dbPath });
      try {
        const rolledBack = await store.migrateDown(toVersion);
        if (rolledBack.length === 0) {
          process.stderr.write(`[lens] already at or below schema v${toVersion}; nothing to roll back\n`);
        } else {
          process.stderr.write(
            `[lens] rolled back migration(s) ${rolledBack.join(', ')}; now at schema v${toVersion}\n`,
          );
        }
      } catch (error) {
        process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
      } finally {
        await store.close();
      }
      return 0;
    }

    case 'backup': {
      const path = positionals[0];
      if (!path) {
        process.stderr.write('error: lens backup requires a destination path\n');
        return 2;
      }
      const store = new SqliteEventStore({ path: config.dbPath });
      try {
        await store.backupTo(path);
        const stats = await store.getStats();
        process.stderr.write(`[lens] backed up ${config.dbPath} to ${path}: ${stats.eventCount} event(s), schema v${stats.schemaVersion}\n`);
      } catch (error) {
        process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
      } finally {
        await store.close();
      }
      return 0;
    }

    case 'restore': {
      const path = positionals[0];
      if (!path) {
        process.stderr.write('error: lens restore requires a backup path\n');
        return 2;
      }
      const result = await restoreBackup(path, config.dbPath, { force: values.force ?? false });
      process.stderr.write(result.ok ? `[lens] ${result.message}\n` : `error: ${result.message}\n`);
      return result.ok ? 0 : 1;
    }

    case 'export': {
      const path = positionals[0];
      if (!path) {
        process.stderr.write('error: lens export requires a destination path\n');
        return 2;
      }
      // #155: an EventQuery-style subset — contract(s), ledger range, time
      // range — the same fields and shape checks the tail filters use.
      const filter: EventQuery = {};
      const contracts = values.contract ?? [];
      for (const c of contracts) {
        if (!isContractId(c)) {
          process.stderr.write(`error: "${c}" is not a contract id. ${CONTRACT_ID_HINT}\n`);
          return 2;
        }
      }
      if (contracts.length === 1) filter.contractId = contracts[0];
      else if (contracts.length > 1) filter.contractIds = contracts;
      const ledgerBound = (key: 'from-ledger' | 'to-ledger'): number | undefined => {
        const raw = values[key];
        if (raw === undefined) return undefined;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0) {
          throw new ExportUsageError(`--${key} must be a non-negative integer, got "${raw}"`);
        }
        return n;
      };
      const timeBound = (key: 'from-time' | 'to-time'): number | undefined => {
        const raw = values[key];
        if (raw === undefined) return undefined;
        const v = raw.trim();
        if (/^-?\d+$/.test(v)) return Number(v);
        const parsed = Date.parse(v);
        if (Number.isNaN(parsed)) {
          throw new ExportUsageError(`--${key} must be an ISO-8601 timestamp or epoch seconds, got "${raw}"`);
        }
        return Math.floor(parsed / 1000);
      };
      try {
        const fromLedger = ledgerBound('from-ledger');
        const toLedger = ledgerBound('to-ledger');
        const fromTime = timeBound('from-time');
        const toTime = timeBound('to-time');
        if (fromLedger !== undefined) filter.fromLedger = fromLedger;
        if (toLedger !== undefined) filter.toLedger = toLedger;
        if (fromTime !== undefined) filter.fromTime = fromTime;
        if (toTime !== undefined) filter.toTime = toTime;
      } catch (error) {
        if (error instanceof ExportUsageError) {
          process.stderr.write(`error: ${error.message}\n`);
          return 2;
        }
        throw error;
      }
      const format = values.format ?? (path.endsWith('.parquet') ? 'parquet' : 'ndjson');
      if (format !== 'parquet' && format !== 'ndjson') {
        process.stderr.write(`error: --format must be ndjson or parquet, got "${format}"\n`);
        return 2;
      }
      const store = new SqliteEventStore({ path: config.dbPath });
      try {
        if (format === 'parquet') {
          // #391: decoded fields become f_<name> columns where a spec exists.
          const result = await exportParquet(store, path, { ...filter, includeHidden: true });
          process.stderr.write(
            `[lens] exported ${result.rows} event(s) to ${path} (Parquet, ${result.columns.length} columns)\n`,
          );
          return 0;
        }
        const count = await store.exportSnapshot(path, Object.keys(filter).length ? filter : undefined);
        process.stderr.write(`[lens] exported ${count} event(s) to ${path}\n`);
      } finally {
        await store.close();
      }
      return 0;
    }

    case 'import': {
      const path = positionals[0];
      if (!path) {
        process.stderr.write('error: lens import requires a source path\n');
        return 2;
      }
      const store = new SqliteEventStore({ path: config.dbPath, typedFieldIndex: config.typedFieldIndex });
      try {
        const count = await store.importSnapshot(path);
        process.stderr.write(`[lens] imported ${count} new event(s) from ${path}\n`);
      } finally {
        await store.close();
      }
      return 0;
    }

    case 'store': {
      const sub = positionals[0];
      if (sub !== 'export' && sub !== 'import') {
        process.stderr.write(`error: unknown store subcommand "${sub ?? ''}" (export | import)\n`);
        return 2;
      }
      if (sub === 'export') {
        // `lens store export --ndjson [path|-]` (path optional; '-' or omitted => stdout)
        const pathArg = positionals[1];
        const toStdout = !pathArg || pathArg === '-';
        const filter: EventQuery = {};
        const contracts = values.contract ?? [];
        for (const c of contracts) {
          if (!isContractId(c)) {
            process.stderr.write(`error: "${c}" is not a contract id. ${CONTRACT_ID_HINT}\n`);
            return 2;
          }
        }
        if (contracts.length === 1) filter.contractId = contracts[0];
        else if (contracts.length > 1) filter.contractIds = contracts;
        const ledgerBound = (key: 'from-ledger' | 'to-ledger'): number | undefined => {
          const raw = values[key];
          if (raw === undefined) return undefined;
          const n = Number(raw);
          if (!Number.isInteger(n) || n < 0) {
            throw new ExportUsageError(`--${key} must be a non-negative integer, got "${raw}"`);
          }
          return n;
        };
        try {
          const fromLedger = ledgerBound('from-ledger');
          const toLedger = ledgerBound('to-ledger');
          if (fromLedger !== undefined) filter.fromLedger = fromLedger;
          if (toLedger !== undefined) filter.toLedger = toLedger;
        } catch (error) {
          if (error instanceof ExportUsageError) {
            process.stderr.write(`error: ${error.message}\n`);
            return 2;
          }
          throw error;
        }
        const store = new SqliteEventStore({ path: config.dbPath });
        try {
          if (toStdout) {
            // Stream to stdout as NDJSON.
            const BATCH = 1000;
            let cursor: string | undefined;
            let count = 0;
            for (;;) {
              const page = await store.queryEvents({
                ...filter,
                order: 'asc',
                limit: BATCH,
                skipTotal: true,
                ...(cursor ? { cursor } : {}),
              });
              for (const event of page.events) {
                process.stdout.write(`${JSON.stringify(event)}\n`);
                count++;
              }
              if (!page.nextCursor) break;
              cursor = page.nextCursor;
            }
            process.stderr.write(`[lens] exported ${count} event(s) to stdout\n`);
          } else {
            const count = await store.exportSnapshot(pathArg, Object.keys(filter).length ? filter : undefined);
            process.stderr.write(`[lens] exported ${count} event(s) to ${pathArg}\n`);
          }
        } finally {
          await store.close();
        }
        return 0;
      }
      // import
      const path = positionals[1];
      if (!path) {
        process.stderr.write('error: lens store import requires a source path\n');
        return 2;
      }
      const store = new SqliteEventStore({ path: config.dbPath, typedFieldIndex: config.typedFieldIndex });
      try {
        const count = await store.importSnapshot(path);
        process.stderr.write(`[lens] imported ${count} new event(s) from ${path}\n`);
      } catch (error) {
        process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
      } finally {
        await store.close();
      }
      return 0;
    }

    case 'spec': {
      const sub = positionals[0] ?? 'list';
      const store = new SqliteEventStore({ path: config.dbPath, typedFieldIndex: config.typedFieldIndex });
      try {
        if (sub === 'list') {
          const records = await store.listContractSpecs();
          if (records.length === 0) {
            process.stdout.write('no specs stored yet — `lens index` fetches them, or run `lens spec fetch -c <id>`\n');
          }
          for (const record of records) process.stdout.write(`${describeSpecRecord(record)}\n`);
          return 0;
        }
        if (sub !== 'fetch' && sub !== 'import' && sub !== 'refresh' && sub !== 'versions') {
          process.stderr.write(`error: unknown spec subcommand "${sub}" (list | fetch | refresh | import | versions)\n`);
          return 2;
        }

        if (sub === 'refresh') {
          const records = await store.listContractSpecs();
          const targets = values['only-missing']
            ? records.filter((r) => r.source === 'none' || r.error !== undefined)
            : records;
          if (targets.length === 0) {
            process.stderr.write(
              records.length === 0
                ? '[lens] no specs stored yet — nothing to refresh\n'
                : `[lens] all ${records.length} stored spec(s) are present; nothing to refresh\n`,
            );
            return 0;
          }
          let concurrency = 4;
          if (values.concurrency !== undefined) {
            concurrency = Number(values.concurrency);
            if (!Number.isInteger(concurrency) || concurrency < 1) {
              process.stderr.write(`error: --concurrency must be a positive integer, got "${values.concurrency}"\n`);
              return 2;
            }
          }
          const source = rpcSpecSource(config.network.rpcUrl, config.rpcHeaders);
          let refreshed = 0;
          let failed = 0;
          let next = 0;
          const worker = async (): Promise<void> => {
            while (next < targets.length) {
              const target = targets[next++]!;
              try {
                const record = await lookupContractSpec(source, target.contractId);
                await store.saveContractSpec(record);
                refreshed++;
                process.stdout.write(`${describeSpecRecord(record)}\n`);
              } catch (error) {
                failed++;
                process.stderr.write(
                  `[lens] ${target.contractId}: lookup failed: ${error instanceof Error ? error.message : String(error)}\n`,
                );
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));
          const skipped = records.length - targets.length;
          process.stderr.write(
            `[lens] spec refresh: ${refreshed} refreshed, ${skipped} skipped, ${failed} failed ` +
              `of ${records.length} stored spec(s)\n`,
          );
          return 0;
        }

        if (config.contractIds.length === 0) {
          process.stderr.write(`error: lens spec ${sub} needs at least one -c <contract id>\n`);
          return 2;
        }
        assertContractIds(config.contractIds);

        if (sub === 'versions') {
          for (const id of config.contractIds) {
            const versions = await store.listContractSpecVersions(id);
            if (versions.length === 0) {
              const record = await store.getContractSpec(id);
              process.stdout.write(
                record ? `${describeSpecRecord(record)} (no Wasm versions)\n` : `${id}: no spec stored\n`,
              );
            }
            for (const version of versions) process.stdout.write(`${describeSpecVersion(version)}\n`);
          }
          return 0;
        }

        if (sub === 'import') {
          const wasmPath = positionals[1];
          if (!wasmPath || config.contractIds.length !== 1) {
            process.stderr.write('error: lens spec import takes exactly one -c <id> and a .wasm path\n');
            return 2;
          }
          let fromLedger: number | undefined;
          if (values['from-ledger'] !== undefined) {
            fromLedger = Number(values['from-ledger']);
            if (!Number.isInteger(fromLedger) || fromLedger < 0) {
              process.stderr.write(`error: --from-ledger must be a non-negative integer, got "${values['from-ledger']}"\n`);
              return 2;
            }
          }
          const record = {
            ...(await recordFromWasmFile(config.contractIds[0]!, wasmPath)),
            ...(fromLedger !== undefined ? { fromLedger } : {}),
          };
          await store.saveContractSpec(record);
          process.stdout.write(`${describeSpecRecord(record)}\n`);
          return record.source === 'none' ? 1 : 0;
        }

        const source = rpcSpecSource(config.network.rpcUrl, config.rpcHeaders);
        let failed = 0;
        for (const id of config.contractIds) {
          try {
            const record = await lookupContractSpec(source, id);
            await store.saveContractSpec(record);
            process.stdout.write(`${describeSpecRecord(record)}\n`);
          } catch (error) {
            failed++;
            process.stderr.write(`[lens] ${id}: lookup failed: ${error instanceof Error ? error.message : String(error)}\n`);
          }
        }
        return failed > 0 ? 1 : 0;
      } finally {
        await store.close();
      }
    }

    case 'keys': {
      return runKeys(
        config.dbPath,
        positionals[0],
        positionals.slice(1),
        { ...(values.scope !== undefined ? { scope: values.scope } : {}), json: values.json === true },
        { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) },
      );
    }

    case 'config': {
      process.stdout.write(`${describeConfig(config).text}\n`);
      return 0;
    }

    case 'completion': {
      const shell = positionals[0] || 'bash';
      process.stdout.write(`${generateCompletion(shell)}\n`);
      return 0;
    }

    default:
      process.stderr.write(`error: unknown command "${command}"\n${USAGE}\n`);
      return 2;
  }
}

function generateCompletion(shell: string): string {
  switch (shell.toLowerCase()) {
    case 'bash':
      return `_lens_completions() {
  local cur prev commands options
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  commands="doctor index seed stats tail prune redecode verify migrate export import backup restore spec keys completion config"
  commands="doctor index seed stats tail prune redecode verify migrate export import backup restore spec completion config store"
  commands="doctor index seed stats tail prune redecode verify rollup store archive contract migrate export import backup restore spec completion config"
  options="-c --contract -n --network -r --rpc-url -d --db --data-dir --start-ledger --page-size --page-size-min --page-size-max --reorg-depth --poll-interval --once --dry-run --max-events --fixture --before-ledger --force --fix --topic --address --tx-hash --search --successful-only --from-ledger --to-ledger --from-time --to-time --json --only-missing --concurrency --end-ledger --type -h --help"
  commands="doctor index seed stats tail prune redecode verify migrate export import backup restore spec completion config"
  options="-c --contract -n --network -r --rpc-url -d --db --data-dir --start-ledger --page-size --page-size-min --page-size-max --reorg-depth --poll-interval --once --max-events --shard --fixture --before-ledger --force --fix --topic --address --tx-hash --search --successful-only --from-ledger --to-ledger --from-time --to-time --json --only-missing --concurrency --end-ledger --type -h --help"

  if [ $COMP_CWORD -eq 1 ]; then
    COMPREPLY=( $(compgen -W "$commands" -- "$cur") )
    return 0
  fi

  case "$prev" in
    -n|--network)
      COMPREPLY=( $(compgen -W "testnet mainnet futurenet" -- "$cur") )
      return 0
      ;;
    completion)
      COMPREPLY=( $(compgen -W "bash zsh fish" -- "$cur") )
      return 0
      ;;
    *)
      COMPREPLY=( $(compgen -W "$options" -- "$cur") )
      return 0
      ;;
  esac
}
complete -F _lens_completions lens`;

    case 'zsh':
      return `#compdef lens
_lens() {
  local -a commands
  commands=(
    'doctor:Preflight checks'
    'index:Run the indexer pipeline'
    'seed:Load testnet events fixture'
    'stats:Print database statistics'
    'tail:Follow events as they are indexed'
    'prune:Delete events by ledger, age or contract'
    'redecode:Re-run the decoder over failed rows'
    'verify:Check event rows and contract summaries'
    'migrate:Roll migrations forward or back'
    'export:Write an NDJSON snapshot'
    'import:Load an NDJSON snapshot'
    'spec:Contract specs for typed decoding (list|fetch|refresh|import|versions)'
    'spec:Contract specs for typed decoding (list|fetch|refresh|import)'
    'keys:API keys stored hashed (create|list|revoke|import)'
    'config:Print the resolved configuration'
    'completion:Generate shell autocompletions'
  )
  _arguments '1: :->command' '*: :->args'
  case $state in
    command) _describe 'command' commands ;;
  esac
}
compdef _lens lens`;

    case 'fish':
      return `complete -c lens -f
complete -c lens -n "__fish_use_subcommand" -a doctor -d "Preflight checks"
complete -c lens -n "__fish_use_subcommand" -a keys -d "API keys stored hashed"
complete -c lens -n "__fish_use_subcommand" -a index -d "Run the indexer pipeline"
complete -c lens -n "__fish_use_subcommand" -a seed -d "Load testnet events fixture"
complete -c lens -n "__fish_use_subcommand" -a stats -d "Print database statistics"
complete -c lens -n "__fish_use_subcommand" -a tail -d "Follow events as they are indexed"
complete -c lens -n "__fish_use_subcommand" -a prune -d "Delete events by ledger, age or contract"
complete -c lens -n "__fish_use_subcommand" -a redecode -d "Re-run the decoder over failed rows"
complete -c lens -n "__fish_use_subcommand" -a verify -d "Check event rows and contract summaries"
complete -c lens -n "__fish_use_subcommand" -a migrate -d "Roll migrations forward or back"
complete -c lens -n "__fish_use_subcommand" -a export -d "Write an NDJSON snapshot"
complete -c lens -n "__fish_use_subcommand" -a import -d "Load an NDJSON snapshot"
complete -c lens -n "__fish_use_subcommand" -a spec -d "Contract specs for typed decoding"
complete -c lens -n "__fish_use_subcommand" -a config -d "Print the resolved configuration"
complete -c lens -n "__fish_use_subcommand" -a completion -d "Generate shell completions"
complete -c lens -l only-missing -d "spec refresh: skip contracts that already have a spec"
complete -c lens -l concurrency -x -d "spec refresh: concurrent lookups"
complete -c lens -l shard -x -d "index: process only shard N of M (N/M)"
complete -c lens -l network -s n -x -a "testnet mainnet futurenet"
complete -c lens -l help -s h -d "Show help"`;

    default:
      return 'Supported shells: bash, zsh, fish';
  }
}


main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    process.stderr.write(`[lens] fatal: ${error instanceof Error ? error.stack : String(error)}\n`);
    process.exit(1);
  });

/**
 * `sqlite:<path>` or `postgres:<url>` (#394). A bare `postgres://` or
 * `postgresql://` URL is accepted too, so `postgres:postgres://...` and
 * `postgres://...` mean the same thing.
 */
async function openStoreUri(uri: string, typedFieldIndex: boolean | undefined): Promise<EventStore> {
  if (uri.startsWith('sqlite:')) {
    return new SqliteEventStore({ path: uri.slice('sqlite:'.length), typedFieldIndex: typedFieldIndex ?? false });
  }
  if (/^postgres(?:ql)?:\/\//.test(uri) || uri.startsWith('postgres:')) {
    const connectionString = /^postgres(?:ql)?:\/\//.test(uri) ? uri : uri.slice('postgres:'.length);
    return PostgresEventStore.connect({ connectionString, typedFieldIndex: typedFieldIndex ?? false });
  }
  throw new Error(`"${uri}" is not a store: use sqlite:<path> or postgres:<url>`);
}
