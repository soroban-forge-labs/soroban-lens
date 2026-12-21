#!/usr/bin/env node
/**
 * #385: query plans for the main event queries, on both backends.
 *
 * Loads the synthetic benchmark dataset (skewed: a few hot contracts, many
 * cold ones, TOID-ordered ids), runs ANALYZE, then runs each scenario through
 * the real store and explains every SELECT the store actually issued:
 * EXPLAIN QUERY PLAN on SQLite, EXPLAIN (ANALYZE) on Postgres. Prints
 * Markdown; docs/benchmarks.md has the write-up of a run.
 *
 *   node bench/query-plans.js [--events 100000] [--postgres-url postgres://...]
 *
 * Build the store first (`npm run build -w @soroban-lens/store`).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { createDataset } from "./lib/dataset.js";
import {
  SqliteEventStore,
  PostgresEventStore,
} from "../packages/store/dist/index.js";

const { values } = parseArgs({
  options: {
    events: { type: "string", default: "100000" },
    "postgres-url": { type: "string" },
    seed: { type: "string", default: "385" },
  },
});
const events = Number(values.events);

function scenarios(info) {
  return [
    [
      "Main list: one contract, newest first (first page)",
      (s) => s.queryEvents({ contractId: info.hot, limit: 50 }),
    ],
    [
      "Main list: one contract, next page by cursor",
      (s) =>
        s.queryEvents({
          contractId: info.hot,
          limit: 50,
          cursor: info.midId,
          skipTotal: true,
        }),
    ],
    [
      "Main list: one contract, oldest first by cursor",
      (s) =>
        s.queryEvents({
          contractId: info.hot,
          order: "asc",
          limit: 50,
          cursor: info.midId,
          skipTotal: true,
        }),
    ],
    [
      "Main list: a cold contract",
      (s) => s.queryEvents({ contractId: info.cold, limit: 50 }),
    ],
    [
      "Contract and ledger range",
      (s) =>
        s.queryEvents({
          contractId: info.hot,
          fromLedger: info.midLedger - 50,
          toLedger: info.midLedger,
          limit: 50,
          skipTotal: true,
        }),
    ],
    [
      "Contract and first topic",
      (s) =>
        s.queryEvents({
          contractId: info.hot,
          topics: ["transfer"],
          limit: 50,
          skipTotal: true,
        }),
    ],
    [
      "All contracts, newest first",
      (s) => s.queryEvents({ limit: 50, skipTotal: true }),
    ],
    [
      "Ledger range only",
      (s) =>
        s.queryEvents({
          fromLedger: info.midLedger - 10,
          toLedger: info.midLedger,
          limit: 50,
          skipTotal: true,
        }),
    ],
    [
      "Transaction hash",
      (s) =>
        s.queryEvents({ txHash: info.midTxHash, limit: 50, skipTotal: true }),
    ],
  ];
}

async function load(store, dataset) {
  for (const batch of dataset.batches(5000)) await store.insertEvents(batch);
}

function pickContracts(rows) {
  const sorted = [...rows].sort((a, b) => b.n - a.n);
  return { hot: sorted[0].contract_id, cold: sorted.at(-1).contract_id };
}

function interesting(sql) {
  return (
    /^\s*SELECT\b/i.test(sql) &&
    /\bevents\b/.test(sql) &&
    !/schema_migrations/.test(sql)
  );
}

async function sqlite(dataset) {
  const dir = await mkdtemp(join(tmpdir(), "lens-plans-"));
  const path = join(dir, "lens.db");
  try {
    const store = new SqliteEventStore({ path });
    await load(store, dataset);
    const raw = new DatabaseSync(path);
    raw.exec("ANALYZE");
    const counts = raw
      .prepare(
        "SELECT contract_id, COUNT(*) AS n FROM events GROUP BY contract_id"
      )
      .all();
    raw.close();
    const info = { ...dataset.info, ...pickContracts(counts) };

    const out = [`## SQLite (${events} events, ${counts.length} contracts)\n`];
    const original = StatementSync.prototype.all;
    const originalGet = StatementSync.prototype.get;
    for (const [name, run] of scenarios(info)) {
      const captured = [];
      StatementSync.prototype.all = function (...args) {
        if (interesting(this.sourceSQL))
          captured.push({ sql: this.sourceSQL, args });
        return original.apply(this, args);
      };
      StatementSync.prototype.get = function (...args) {
        if (interesting(this.sourceSQL))
          captured.push({ sql: this.sourceSQL, args });
        return originalGet.apply(this, args);
      };
      try {
        await run(store);
      } finally {
        StatementSync.prototype.all = original;
        StatementSync.prototype.get = originalGet;
      }
      out.push(`### ${name}\n`);
      const reader = new DatabaseSync(path, { readOnly: true });
      for (const { sql, args } of captured) {
        const plan = reader
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...args)
          .map((r) => r.detail);
        out.push(
          "```sql",
          sql.replace(/\s+/g, " ").trim(),
          "```",
          "```text",
          ...plan,
          "```\n"
        );
      }
      reader.close();
    }
    await store.close();
    return out.join("\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function postgres(dataset, url) {
  const pg = await import("pg");
  const Pool = pg.Pool ?? pg.default.Pool;
  const schema = `lens_plans_${Date.now()}`;
  const loader = await PostgresEventStore.connect({
    connectionString: url,
    schema,
    max: 4,
  });
  await load(loader, dataset);
  await loader.close();

  const pool = new Pool({
    connectionString: url,
    max: 1,
    options: `-c search_path=${schema}`,
  });
  try {
    // VACUUM as autovacuum would have: it sets the visibility map, which index-only scans depend on.
    await pool.query("VACUUM ANALYZE");
    const { rows: counts } = await pool.query(
      "SELECT contract_id, COUNT(*)::int AS n FROM events GROUP BY contract_id"
    );
    const info = { ...dataset.info, ...pickContracts(counts) };
    let captured = [];
    const recording = {
      async query(text, params) {
        if (interesting(text)) captured.push({ text, params });
        return pool.query(text, params);
      },
      async connect() {
        return pool.connect();
      },
      async end() {},
    };
    const store = new PostgresEventStore(recording, { countCacheTtlMs: 0 });
    const out = [
      `## Postgres (${events} events, ${counts.length} contracts)\n`,
    ];
    for (const [name, run] of scenarios(info)) {
      captured = [];
      await run(store);
      out.push(`### ${name}\n`);
      for (const { text, params } of captured) {
        const { rows } = await pool.query(
          `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) ${text}`,
          params
        );
        out.push(
          "```sql",
          text.replace(/\s+/g, " ").trim(),
          "```",
          "```text",
          ...rows.map((r) => r["QUERY PLAN"]),
          "```\n"
        );
      }
    }
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    return out.join("\n");
  } finally {
    await pool.end();
  }
}

const dataset = () => createDataset({ events, seed: Number(values.seed) });
process.stdout.write(`${await sqlite(dataset())}\n`);
if (values["postgres-url"])
  process.stdout.write(
    `${await postgres(dataset(), values["postgres-url"])}\n`
  );
