/**
 * #385: the main list query must be servable by an index on Postgres too.
 * With enable_seqscan off, a Seq Scan on events can only mean no index fits,
 * which is exactly the regression to catch. Opt-in like the other Postgres
 * tests: set LENS_TEST_POSTGRES_URL. docs/benchmarks.md has full plans.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { PostgresEventStore } from "../dist/index.js";

const url = process.env.LENS_TEST_POSTGRES_URL;
const fixture = JSON.parse(
  readFileSync(
    new URL("../../../fixtures/testnet-events.json", import.meta.url),
    "utf8"
  )
);
const SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

if (!url) {
  test(
    "Postgres query plans (#385)",
    { skip: "set LENS_TEST_POSTGRES_URL to run it" },
    () => {}
  );
} else {
  test("the main list query and its count never need a Seq Scan on events (#385)", async () => {
    const pg = await import("pg");
    const Pool = pg.Pool ?? pg.default.Pool;
    const schema = `lens_plans_${randomUUID().replaceAll("-", "")}`;
    const store = await PostgresEventStore.connect({
      connectionString: url,
      schema,
      max: 1,
    });
    await store.insertEvents(fixture.events);
    await store.close();
    const pool = new Pool({
      connectionString: url,
      max: 1,
      options: `-c search_path=${schema} -c enable_seqscan=off`,
    });
    try {
      await pool.query("ANALYZE");
      const cursor = fixture.events
        .filter((e) => e.contractId === SAC)
        .map((e) => e.id)
        .sort()[10];
      const queries = [
        [
          "SELECT * FROM events WHERE contract_id = $1 ORDER BY id DESC LIMIT 51",
          [SAC],
        ],
        [
          "SELECT * FROM events WHERE contract_id = $1 AND id < $2 ORDER BY id DESC LIMIT 51",
          [SAC, cursor],
        ],
        [
          "SELECT * FROM events WHERE contract_id = $1 AND id > $2 ORDER BY id ASC LIMIT 51",
          [SAC, cursor],
        ],
        ["SELECT COUNT(*) FROM events WHERE contract_id = $1", [SAC]],
        [
          "SELECT * FROM events WHERE contract_id = $1 AND ledger >= $2 AND ledger <= $3 ORDER BY id DESC LIMIT 51",
          [SAC, 0, 99999999],
        ],
      ];
      for (const [sql, params] of queries) {
        const { rows } = await pool.query(`EXPLAIN ${sql}`, params);
        const plan = rows.map((r) => r["QUERY PLAN"]).join("\n");
        assert.doesNotMatch(plan, /Seq Scan on events/, `${sql}\n${plan}`);
      }
    } finally {
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await pool.end();
    }
  });
}
