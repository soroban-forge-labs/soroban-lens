/**
 * Postgres port of the schema migrations in ./schema.ts (#22).
 *
 * Versions and names are kept identical to the SQLite list on purpose: the API
 * compares `getStats().schemaVersion` with `LATEST_SCHEMA_VERSION`, so both
 * backends must reach the same number. Append-only, like the SQLite list — add
 * a migration to *both* files in the same change.
 *
 * Differences from the SQLite schema, and why:
 *
 * - `topics_json` / `value_json` are `JSONB`, with a GIN index on `topics_json`
 *   so topic containment (`topics_json @> '[{"value":"transfer"}]'`) is
 *   indexable. Note JSONB does not preserve object key order.
 * - `id` is `COLLATE "C"`. Keyset pagination compares ids as strings, and the
 *   fixed-width id only sorts chronologically under a byte-wise collation; a
 *   locale collation such as en_US ignores punctuation and would misorder it.
 * - The raw XDR columns are plain `TEXT`. SQLite gzips them by hand (#35);
 *   Postgres already compresses large values through TOAST.
 * - Full-text search (#32) uses `pg_trgm` instead of FTS5: trigram GIN indexes
 *   over the JSONB text accelerate the `ILIKE` the query uses. The query works
 *   without the extension, only slower, so that migration may be skipped.
 */
import type { Migration } from './schema.js';

export interface PostgresMigration extends Omit<Migration, 'requiresFts5'> {
  /**
   * `up` needs an extension the connecting role may not be allowed to create.
   * Failing to apply it is logged and the migration still recorded, rather than
   * failing every store open over an optimisation.
   */
  optional?: boolean;
}

export const POSTGRES_MIGRATIONS: PostgresMigration[] = [
  {
    version: 1,
    name: 'initial-events-schema',
    up: `
      CREATE TABLE events (
        id                   TEXT COLLATE "C" PRIMARY KEY,
        contract_id          TEXT    NOT NULL,
        type                 TEXT    NOT NULL CHECK (type IN ('contract', 'system')),
        ledger               INTEGER NOT NULL,
        ledger_closed_at     TEXT    NOT NULL,
        closed_at_unix       BIGINT  NOT NULL,
        tx_hash              TEXT    NOT NULL,
        transaction_index    INTEGER NOT NULL,
        operation_index      INTEGER NOT NULL,
        in_successful_call   BOOLEAN NOT NULL,

        topics_json          JSONB   NOT NULL,
        topics_xdr_json      TEXT    NOT NULL,
        topic_count          INTEGER NOT NULL,

        topic0               TEXT,
        topic1               TEXT,
        topic2               TEXT,
        topic3               TEXT,

        value_type           TEXT    NOT NULL,
        value_json           JSONB   NOT NULL,
        value_xdr            TEXT    NOT NULL,

        decode_error         TEXT,
        indexed_at           TEXT    NOT NULL
      );

      CREATE INDEX idx_events_contract_id_desc ON events (contract_id, id DESC);
      CREATE INDEX idx_events_ledger           ON events (ledger);
      CREATE INDEX idx_events_topic0           ON events (topic0, id DESC);
      CREATE INDEX idx_events_contract_topic0  ON events (contract_id, topic0, id DESC);
      CREATE INDEX idx_events_tx_hash          ON events (tx_hash);

      -- Topic containment: topics_json @> '[{"type":"symbol","value":"transfer"}]'
      CREATE INDEX idx_events_topics_gin ON events USING GIN (topics_json jsonb_path_ops);

      CREATE TABLE stream_state (
        key        TEXT PRIMARY KEY,
        cursor     TEXT NOT NULL,
        ledger     INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
    down: `
      DROP TABLE IF EXISTS stream_state;
      DROP TABLE IF EXISTS events;
    `,
  },
  {
    version: 2,
    name: 'index-indexed-at',
    up: `CREATE INDEX idx_events_indexed_at ON events (indexed_at DESC);`,
    down: `DROP INDEX IF EXISTS idx_events_indexed_at;`,
  },
  {
    version: 3,
    name: 'index-closed-at-unix',
    up: `CREATE INDEX idx_events_closed_at_unix ON events (closed_at_unix, id DESC);`,
    down: `DROP INDEX IF EXISTS idx_events_closed_at_unix;`,
  },
  {
    version: 4,
    name: 'index-decoded-addresses',
    up: `
      CREATE TABLE event_addresses (
        event_id TEXT COLLATE "C" NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        address  TEXT NOT NULL,
        position TEXT NOT NULL,  -- 'topic0'..'topic3', 'topicN' (4+), or 'value'
        PRIMARY KEY (event_id, address, position)
      );

      CREATE INDEX idx_event_addresses_address  ON event_addresses (address, event_id);
      CREATE INDEX idx_event_addresses_event_id ON event_addresses (event_id);
    `,
    down: `DROP TABLE IF EXISTS event_addresses;`,
  },
  {
    version: 5,
    name: 'full-text-search',
    optional: true,
    up: `
      CREATE EXTENSION IF NOT EXISTS pg_trgm;

      CREATE INDEX idx_events_topics_trgm ON events USING GIN ((topics_json::text) gin_trgm_ops);
      CREATE INDEX idx_events_value_trgm  ON events USING GIN ((value_json::text) gin_trgm_ops);
    `,
    // The extension is left installed: it may be shared with other schemas.
    down: `
      DROP INDEX IF EXISTS idx_events_value_trgm;
      DROP INDEX IF EXISTS idx_events_topics_trgm;
    `,
  },
  {
    version: 6,
    name: 'contract-specs',
    up: `
      CREATE TABLE contract_specs (
        contract_id  TEXT    PRIMARY KEY,
        source       TEXT    NOT NULL CHECK (source IN ('wasm', 'stellar-asset', 'none')),
        wasm_hash    TEXT,
        entries_xdr  TEXT    NOT NULL DEFAULT '[]',
        event_count  INTEGER NOT NULL DEFAULT 0,
        error        TEXT,
        fetched_at   TEXT    NOT NULL
      );
    `,
    down: `DROP TABLE IF EXISTS contract_specs;`,
  },
  {
    version: 7,
    name: 'stream-state-latest-ledger',
    up: `
      -- The RPC's latestLedger and when the indexer saw it (#181), so the API
      -- can report lag without ever talking to the RPC. Nullable: rows
      -- written before this carry no sample.
      ALTER TABLE stream_state ADD COLUMN latest_ledger INTEGER;
      ALTER TABLE stream_state ADD COLUMN latest_ledger_seen_at TEXT;
    `,
    down: `
      ALTER TABLE stream_state DROP COLUMN latest_ledger_seen_at;
      ALTER TABLE stream_state DROP COLUMN latest_ledger;
    `,
  },
  {
    version: 8,
    name: 'event-deep-topics',
    up: `
      CREATE TABLE event_topics (
        event_id TEXT COLLATE "C" NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        topic    TEXT NOT NULL,
        PRIMARY KEY (event_id, position)
      );
      CREATE INDEX idx_event_topics_lookup ON event_topics (position, topic, event_id);

      INSERT INTO event_topics (event_id, position, topic)
      SELECT e.id, (j.ord - 1)::int,
             CASE WHEN jsonb_typeof(j.val->'value') = 'string' THEN j.val->>'value' ELSE (j.val->'value')::text END
        FROM events e, jsonb_array_elements(e.topics_json) WITH ORDINALITY AS j(val, ord)
       WHERE j.ord > 4 AND jsonb_typeof(j.val->'value') IN ('string', 'number', 'boolean')
      ON CONFLICT DO NOTHING;
    `,
    down: `DROP TABLE IF EXISTS event_topics;`,
  },
  {
    version: 9,
    name: 'typed-topics',
    up: `
      -- The ScVal type of each indexed topic (#146), so a filter can tell the
      -- symbol transfer from the string "transfer". See the SQLite migration.
      ALTER TABLE events ADD COLUMN topic0_type TEXT;
      ALTER TABLE events ADD COLUMN topic1_type TEXT;
      ALTER TABLE events ADD COLUMN topic2_type TEXT;
      ALTER TABLE events ADD COLUMN topic3_type TEXT;
      ALTER TABLE event_topics ADD COLUMN type TEXT;

      UPDATE events SET
        topic0_type = CASE WHEN topic0 IS NULL THEN NULL ELSE topics_json->0->>'type' END,
        topic1_type = CASE WHEN topic1 IS NULL THEN NULL ELSE topics_json->1->>'type' END,
        topic2_type = CASE WHEN topic2 IS NULL THEN NULL ELSE topics_json->2->>'type' END,
        topic3_type = CASE WHEN topic3 IS NULL THEN NULL ELSE topics_json->3->>'type' END;
      UPDATE event_topics t SET type = e.topics_json->t.position->>'type'
        FROM events e WHERE e.id = t.event_id;
    `,
    down: `
      ALTER TABLE event_topics DROP COLUMN type;
      ALTER TABLE events DROP COLUMN topic3_type;
      ALTER TABLE events DROP COLUMN topic2_type;
      ALTER TABLE events DROP COLUMN topic1_type;
      ALTER TABLE events DROP COLUMN topic0_type;
    `,
  },
  {
    version: 10,
    name: 'contract-summaries',
    up: `
      CREATE TABLE contract_summaries (
        contract_id  TEXT    PRIMARY KEY,
        event_count  INTEGER NOT NULL,
        first_ledger INTEGER NOT NULL,
        last_ledger  INTEGER NOT NULL,
        last_seen_at TEXT    NOT NULL
      );

      INSERT INTO contract_summaries (contract_id, event_count, first_ledger, last_ledger, last_seen_at)
      SELECT contract_id, COUNT(*)::int, MIN(ledger), MAX(ledger), MAX(ledger_closed_at)
        FROM events
       GROUP BY contract_id;
    `,
    down: `DROP TABLE IF EXISTS contract_summaries;`,
  },
  {
    version: 11,
    name: 'muxed-account-addresses',
    up: `
      ALTER TABLE event_addresses ADD COLUMN muxed_id TEXT;
      CREATE INDEX idx_event_addresses_address_muxed_id
        ON event_addresses (address, muxed_id, event_id);

      UPDATE event_addresses a
         SET muxed_id = e.value_json #>> '{value,to_muxed_id}'
        FROM events e
       WHERE e.id = a.event_id
         AND a.position = 'topic2'
         AND e.type = 'contract'
         AND e.topics_json->0->>'value' = 'transfer'
         AND e.topics_json->2->>'value' = a.address
         AND e.value_json #>> '{value,to_muxed_id}' ~ '^[0-9]+$';
    `,
    down: `
      DROP INDEX IF EXISTS idx_event_addresses_address_muxed_id;
      ALTER TABLE event_addresses DROP COLUMN muxed_id;
    `,
  },
  {
    version: 12,
    name: 'typed-event-fields',
    up: `
      CREATE TABLE typed_event_fields (
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        field_name TEXT NOT NULL,
        field_type TEXT NOT NULL,
        text_value TEXT NOT NULL,
        numeric_value BIGINT,
        PRIMARY KEY (event_id, field_name)
      );
      CREATE INDEX idx_typed_event_fields_text
        ON typed_event_fields (field_name, text_value, event_id);
      CREATE INDEX idx_typed_event_fields_numeric
        ON typed_event_fields (field_name, numeric_value, event_id)
        WHERE numeric_value IS NOT NULL;
    `,
    down: `
      DROP TABLE IF EXISTS typed_event_fields;
    `,
  },
  {
    // #453: see the SQLite migration of the same version.
    version: 13,
    name: 'hashed-api-keys',
    up: `
      CREATE TABLE api_keys (
        id         BIGSERIAL PRIMARY KEY,
        name       TEXT NOT NULL,
        prefix     TEXT NOT NULL,
        salt       TEXT NOT NULL,
        hash       TEXT NOT NULL,
        scope      TEXT NOT NULL CHECK (scope IN ('read', 'admin')),
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX idx_api_keys_prefix ON api_keys (prefix);
      CREATE UNIQUE INDEX idx_api_keys_active_name ON api_keys (name) WHERE revoked_at IS NULL;
    `,
    down: `
      DROP TABLE IF EXISTS api_keys;
    `,
  },
  {
    // #451: see the SQLite migration of the same version.
    version: 14,
    name: 'admin-audit-log',
    up: `
      CREATE TABLE admin_audit_log (
        id         BIGSERIAL PRIMARY KEY,
        at         TEXT NOT NULL,
        key_name   TEXT NOT NULL,
        action     TEXT NOT NULL,
        target     TEXT NOT NULL,
        request_id TEXT
      );
      CREATE INDEX idx_admin_audit_log_action ON admin_audit_log (action, id);
    `,
    down: `
      DROP TABLE IF EXISTS admin_audit_log;
    `,
  },
  {
    version: 15,
    name: 'partition-events-by-ledger',
    up: `
      -- #401: convert events to a native range-partitioned table, keyed on
      -- ledger, so pruning old ledgers can become DETACH + DROP PARTITION
      -- instead of a row-by-row DELETE, and the planner can prune whole
      -- partitions out of a ledger-range query.
      --
      -- Postgres requires any unique constraint on a partitioned table's
      -- partition key, so the primary key becomes (id, ledger). The three
      -- tables that referenced events(id) each gain a ledger column so their
      -- own FK can become the matching composite (event_id, ledger) and keep
      -- ON DELETE CASCADE working exactly as before.
      --
      -- A single DEFAULT partition is created up front rather than one range
      -- per ledger: it is always correct for any ledger value without this
      -- migration having to guess future ranges. Ranged partitions for real
      -- ledger windows (e.g. one per few million ledgers) can be split out of
      -- the default with CREATE TABLE ... PARTITION OF events FOR VALUES
      -- FROM (...) TO (...) plus a data migration out of the default, at
      -- whatever cadence an operator wants — that's an operational task, not
      -- something this migration can do once for a store it has never seen.

      ALTER TABLE event_addresses ADD COLUMN ledger INTEGER;
      ALTER TABLE event_topics ADD COLUMN ledger INTEGER;
      ALTER TABLE typed_event_fields ADD COLUMN ledger INTEGER;

      UPDATE event_addresses a SET ledger = e.ledger FROM events e WHERE e.id = a.event_id;
      UPDATE event_topics a SET ledger = e.ledger FROM events e WHERE e.id = a.event_id;
      UPDATE typed_event_fields a SET ledger = e.ledger FROM events e WHERE e.id = a.event_id;

      ALTER TABLE event_addresses ALTER COLUMN ledger SET NOT NULL;
      ALTER TABLE event_topics ALTER COLUMN ledger SET NOT NULL;
      ALTER TABLE typed_event_fields ALTER COLUMN ledger SET NOT NULL;

      ALTER TABLE event_addresses DROP CONSTRAINT event_addresses_event_id_fkey;
      ALTER TABLE event_topics DROP CONSTRAINT event_topics_event_id_fkey;
      ALTER TABLE typed_event_fields DROP CONSTRAINT typed_event_fields_event_id_fkey;

      ALTER TABLE events RENAME TO events_unpartitioned;

      CREATE TABLE events (
        id                   TEXT COLLATE "C" NOT NULL,
        contract_id          TEXT    NOT NULL,
        type                 TEXT    NOT NULL CHECK (type IN ('contract', 'system')),
        ledger               INTEGER NOT NULL,
        ledger_closed_at     TEXT    NOT NULL,
        closed_at_unix       BIGINT  NOT NULL,
        tx_hash              TEXT    NOT NULL,
        transaction_index    INTEGER NOT NULL,
        operation_index      INTEGER NOT NULL,
        in_successful_call   BOOLEAN NOT NULL,

        topics_json          JSONB   NOT NULL,
        topics_xdr_json      TEXT    NOT NULL,
        topic_count          INTEGER NOT NULL,

        topic0               TEXT,
        topic1               TEXT,
        topic2               TEXT,
        topic3               TEXT,

        topic0_type          TEXT,
        topic1_type          TEXT,
        topic2_type          TEXT,
        topic3_type          TEXT,

        value_type           TEXT    NOT NULL,
        value_json           JSONB   NOT NULL,
        value_xdr            TEXT    NOT NULL,

        decode_error         TEXT,
        indexed_at           TEXT    NOT NULL,

        PRIMARY KEY (id, ledger)
      ) PARTITION BY RANGE (ledger);

      CREATE TABLE events_default PARTITION OF events DEFAULT;

      CREATE INDEX idx_events_contract_id_desc ON events (contract_id, id DESC);
      CREATE INDEX idx_events_ledger           ON events (ledger);
      CREATE INDEX idx_events_topic0           ON events (topic0, id DESC);
      CREATE INDEX idx_events_contract_topic0  ON events (contract_id, topic0, id DESC);
      CREATE INDEX idx_events_tx_hash          ON events (tx_hash);
      CREATE INDEX idx_events_topics_gin       ON events USING GIN (topics_json jsonb_path_ops);
      CREATE INDEX idx_events_indexed_at       ON events (indexed_at DESC);
      CREATE INDEX idx_events_closed_at_unix   ON events (closed_at_unix, id DESC);

      INSERT INTO events (
        id, contract_id, type, ledger, ledger_closed_at, closed_at_unix,
        tx_hash, transaction_index, operation_index, in_successful_call,
        topics_json, topics_xdr_json, topic_count, topic0, topic1, topic2, topic3,
        topic0_type, topic1_type, topic2_type, topic3_type,
        value_type, value_json, value_xdr, decode_error, indexed_at
      )
      SELECT
        id, contract_id, type, ledger, ledger_closed_at, closed_at_unix,
        tx_hash, transaction_index, operation_index, in_successful_call,
        topics_json, topics_xdr_json, topic_count, topic0, topic1, topic2, topic3,
        topic0_type, topic1_type, topic2_type, topic3_type,
        value_type, value_json, value_xdr, decode_error, indexed_at
      FROM events_unpartitioned;

      DROP TABLE events_unpartitioned;

      ALTER TABLE event_addresses
        ADD CONSTRAINT event_addresses_event_fk
        FOREIGN KEY (event_id, ledger) REFERENCES events (id, ledger) ON DELETE CASCADE;
      ALTER TABLE event_topics
        ADD CONSTRAINT event_topics_event_fk
        FOREIGN KEY (event_id, ledger) REFERENCES events (id, ledger) ON DELETE CASCADE;
      ALTER TABLE typed_event_fields
        ADD CONSTRAINT typed_event_fields_event_fk
        FOREIGN KEY (event_id, ledger) REFERENCES events (id, ledger) ON DELETE CASCADE;
    `,
    // Best-effort reversal: collapses back to one plain table. The trigram
    // indexes from migration 5 are optional and are not recreated here if
    // that migration was skipped on this install — same as the up side,
    // which does not recreate them either (they are independent, unaffected
    // by partitioning and left exactly where the earlier migration put them
    // when it is still applied at this point in the chain).
    down: `
      ALTER TABLE event_addresses DROP CONSTRAINT event_addresses_event_fk;
      ALTER TABLE event_topics DROP CONSTRAINT event_topics_event_fk;
      ALTER TABLE typed_event_fields DROP CONSTRAINT typed_event_fields_event_fk;

      CREATE TABLE events_unpartitioned (LIKE events INCLUDING DEFAULTS);
      INSERT INTO events_unpartitioned SELECT * FROM events;
      DROP TABLE events;
      ALTER TABLE events_unpartitioned RENAME TO events;

      ALTER TABLE events ADD PRIMARY KEY (id);

      CREATE INDEX idx_events_contract_id_desc ON events (contract_id, id DESC);
      CREATE INDEX idx_events_ledger           ON events (ledger);
      CREATE INDEX idx_events_topic0           ON events (topic0, id DESC);
      CREATE INDEX idx_events_contract_topic0  ON events (contract_id, topic0, id DESC);
      CREATE INDEX idx_events_tx_hash          ON events (tx_hash);
      CREATE INDEX idx_events_topics_gin       ON events USING GIN (topics_json jsonb_path_ops);
      CREATE INDEX idx_events_indexed_at       ON events (indexed_at DESC);
      CREATE INDEX idx_events_closed_at_unix   ON events (closed_at_unix, id DESC);

      ALTER TABLE event_addresses ADD CONSTRAINT event_addresses_event_id_fkey
        FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE;
      ALTER TABLE event_topics ADD CONSTRAINT event_topics_event_id_fkey
        FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE;
      ALTER TABLE typed_event_fields ADD CONSTRAINT typed_event_fields_event_id_fkey
        FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE;

      ALTER TABLE event_addresses DROP COLUMN ledger;
      ALTER TABLE event_topics DROP COLUMN ledger;
      ALTER TABLE typed_event_fields DROP COLUMN ledger;
    `,
  },
  {
    version: 16,
    name: 'daily-rollup',
    up: `
      CREATE TABLE event_daily_counts (
        contract_id  TEXT    NOT NULL,
        topic        TEXT    NOT NULL,
        day          BIGINT  NOT NULL,
        event_count  INTEGER NOT NULL,
        first_ledger INTEGER NOT NULL,
        last_ledger  INTEGER NOT NULL,
        PRIMARY KEY (contract_id, topic, day)
      );
      CREATE INDEX idx_event_daily_counts_day ON event_daily_counts (day);
      CREATE INDEX idx_event_daily_counts_topic ON event_daily_counts (topic, day);
      INSERT INTO event_daily_counts (contract_id, topic, day, event_count, first_ledger, last_ledger)
        SELECT contract_id, COALESCE(topic0, ''), closed_at_unix / 86400, COUNT(*), MIN(ledger), MAX(ledger)
          FROM events
         GROUP BY contract_id, COALESCE(topic0, ''), closed_at_unix / 86400;
      CREATE FUNCTION event_daily_counts_add(c TEXT, t TEXT, d BIGINT, l INTEGER) RETURNS void AS $$
        INSERT INTO event_daily_counts (contract_id, topic, day, event_count, first_ledger, last_ledger)
        VALUES (c, t, d, 1, l, l)
        ON CONFLICT (contract_id, topic, day) DO UPDATE SET
          event_count = event_daily_counts.event_count + 1,
          first_ledger = LEAST(event_daily_counts.first_ledger, EXCLUDED.first_ledger),
          last_ledger = GREATEST(event_daily_counts.last_ledger, EXCLUDED.last_ledger);
      $$ LANGUAGE sql;
      CREATE FUNCTION event_daily_counts_remove(c TEXT, t TEXT, d BIGINT, l INTEGER) RETURNS void AS $$
        UPDATE event_daily_counts SET event_count = event_count - 1
         WHERE contract_id = c AND topic = t AND day = d;
        DELETE FROM event_daily_counts
         WHERE contract_id = c AND topic = t AND day = d AND event_count <= 0;
        -- AFTER ROW triggers of a multi-row DELETE fire once the whole statement
        -- is done, so the group can already be empty here while event_count has
        -- not reached 0 yet; keep the old bounds then (the row goes at 0).
        UPDATE event_daily_counts r SET
            first_ledger = COALESCE(s.first_ledger, r.first_ledger),
            last_ledger = COALESCE(s.last_ledger, r.last_ledger)
          FROM (SELECT MIN(ledger) AS first_ledger, MAX(ledger) AS last_ledger FROM events
                 WHERE contract_id = c AND COALESCE(topic0, '') = t AND closed_at_unix / 86400 = d) s
         WHERE r.contract_id = c AND r.topic = t AND r.day = d
           AND (r.first_ledger = l OR r.last_ledger = l);
      $$ LANGUAGE sql;
      CREATE FUNCTION event_daily_counts_trigger() RETURNS trigger AS $$
      BEGIN
        IF TG_OP IN ('DELETE', 'UPDATE') THEN
          PERFORM event_daily_counts_remove(OLD.contract_id, COALESCE(OLD.topic0, ''), OLD.closed_at_unix / 86400, OLD.ledger);
        END IF;
        IF TG_OP IN ('INSERT', 'UPDATE') THEN
          PERFORM event_daily_counts_add(NEW.contract_id, COALESCE(NEW.topic0, ''), NEW.closed_at_unix / 86400, NEW.ledger);
        END IF;
        RETURN NULL;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_event_daily_counts_write AFTER INSERT OR DELETE ON events
        FOR EACH ROW EXECUTE FUNCTION event_daily_counts_trigger();
      CREATE TRIGGER trg_event_daily_counts_update
        AFTER UPDATE OF contract_id, topic0, closed_at_unix, ledger ON events
        FOR EACH ROW EXECUTE FUNCTION event_daily_counts_trigger();
    `,
    down: `
      DROP TRIGGER IF EXISTS trg_event_daily_counts_write ON events;
      DROP TRIGGER IF EXISTS trg_event_daily_counts_update ON events;
      DROP FUNCTION IF EXISTS event_daily_counts_trigger();
      DROP FUNCTION IF EXISTS event_daily_counts_add(TEXT, TEXT, BIGINT, INTEGER);
      DROP FUNCTION IF EXISTS event_daily_counts_remove(TEXT, TEXT, BIGINT, INTEGER);
      DROP TABLE IF EXISTS event_daily_counts;
    `,
  },
  {
    version: 17,
    name: 'batch-checksums',
    up: `
      CREATE TABLE insert_batches (
        id             BIGSERIAL PRIMARY KEY,
        event_ids_json TEXT    NOT NULL,
        event_count    INTEGER NOT NULL,
        checksum       TEXT    NOT NULL,
        created_at     TEXT    NOT NULL
      );
    `,
    down: `
      DROP TABLE IF EXISTS insert_batches;
    `,
  },
  {
    version: 18,
    name: 'typed-decimal-values',
    up: `
      ALTER TABLE typed_event_fields ADD COLUMN decimal_value NUMERIC(39, 0);
      UPDATE typed_event_fields
         SET decimal_value = text_value::NUMERIC
       WHERE lower(field_type) IN ('i8', 'u8', 'i32', 'u32', 'i64', 'u64', 'i128', 'u128', 'i256', 'u256', 'timepoint', 'duration')
         AND text_value ~ '^-?(0|[1-9][0-9]*)$'
         AND length(ltrim(text_value, '-')) <= 39;
      CREATE INDEX idx_typed_event_fields_decimal
        ON typed_event_fields (field_name, decimal_value, event_id)
        WHERE decimal_value IS NOT NULL;
    `,
    down: `
      DROP INDEX IF EXISTS idx_typed_event_fields_decimal;
      ALTER TABLE typed_event_fields DROP COLUMN decimal_value;
    `,
  },
  {
    version: 19,
    name: 'hidden-contracts',
    up: `
      -- #389: contracts hidden from lists and default queries; their rows stay.
      CREATE TABLE hidden_contracts (
        contract_id TEXT PRIMARY KEY,
        hidden_at   TEXT NOT NULL
      );
    `,
    down: `
      DROP TABLE IF EXISTS hidden_contracts;
    `,
  },
  {
    version: 20,
    name: 'short-decode-errors',
    up: `
      UPDATE events
         SET decode_error = left(decode_error, 499) || '…'
       WHERE char_length(decode_error) > 500;
      CREATE INDEX idx_events_decode_error ON events (id) WHERE decode_error IS NOT NULL;
    `,
    down: `
      DROP INDEX IF EXISTS idx_events_decode_error;
    `,
  },
  {
    version: 21,
    name: 'contract-ledger-index',
    up: `
      CREATE INDEX idx_events_contract_ledger ON events (contract_id, ledger, id);
    `,
    down: `
      DROP INDEX IF EXISTS idx_events_contract_ledger;
    `,
  },
  {
    version: 22,
    name: 'contract-metadata',
    up: `
      CREATE TABLE contracts (
        contract_id   TEXT    PRIMARY KEY,
        wasm_hash     TEXT,
        first_ledger  BIGINT  NOT NULL,
        last_ledger   BIGINT  NOT NULL,
        event_count   BIGINT  NOT NULL DEFAULT 0,
        updated_at    TEXT    NOT NULL
      );

      INSERT INTO contracts (contract_id, wasm_hash, first_ledger, last_ledger, event_count, updated_at)
      SELECT e.contract_id,
             (SELECT cs.wasm_hash FROM contract_specs cs WHERE cs.contract_id = e.contract_id),
             MIN(e.ledger), MAX(e.ledger), COUNT(*), MAX(e.ledger_closed_at)
        FROM events e
       GROUP BY e.contract_id
      ON CONFLICT (contract_id) DO NOTHING;
    `,
    down: `
      DROP TABLE IF EXISTS contracts;
    `,
  },
  {
    version: 23,
    name: 'transaction-sources',
    up: `
      CREATE TABLE transaction_sources (
        tx_hash TEXT PRIMARY KEY,
        source_account TEXT NOT NULL,
        ledger BIGINT NOT NULL
      );
      CREATE INDEX idx_transaction_sources_account
        ON transaction_sources (source_account, ledger);
    `,
    down: `
      DROP TABLE IF EXISTS transaction_sources;
    `,
  },
  {
    version: 24,
    name: 'written-by-version',
    up: `
      -- The store package's own version at insert time (#184), mirroring
      -- the SQLite migration of the same number/name. Nullable: every row
      -- written before this migration has no recorded writer.
      ALTER TABLE events ADD COLUMN written_by_version TEXT;
    `,
    down: `ALTER TABLE events DROP COLUMN written_by_version;`,
  },
  {
    version: 25,
    name: 'contract-spec-versions',
    up: `
      -- A spec per Wasm hash, and the ledger from which each contract ran
      -- each Wasm (#157). contract_specs stays as the contract's current
      -- lookup; these two keep its history, so an event from before an
      -- upgrade still decodes with the spec it was emitted under.
      --
      -- Keyed by hash because the hash is the Wasm: two contracts running
      -- the same code share one row of entries.
      CREATE TABLE wasm_specs (
        wasm_hash    TEXT    PRIMARY KEY,
        entries_xdr  TEXT    NOT NULL DEFAULT '[]',
        event_count  INTEGER NOT NULL DEFAULT 0,
        fetched_at   TEXT    NOT NULL
      );

      -- One row per Wasm a contract has run: it covers from_ledger up to
      -- the next row's from_ledger.
      CREATE TABLE contract_spec_versions (
        contract_id  TEXT    NOT NULL,
        from_ledger  INTEGER NOT NULL,
        wasm_hash    TEXT    NOT NULL REFERENCES wasm_specs (wasm_hash),
        PRIMARY KEY (contract_id, from_ledger)
      );

      -- Existing lookups become each contract's first version, from ledger
      -- 0, out of what is already stored: no re-fetch. A record without a
      -- hash (a Stellar Asset Contract) has no Wasm to version and keeps
      -- decoding from contract_specs alone.
      INSERT INTO wasm_specs (wasm_hash, entries_xdr, event_count, fetched_at)
      SELECT DISTINCT ON (wasm_hash) wasm_hash, entries_xdr, event_count, fetched_at
        FROM contract_specs
       WHERE wasm_hash IS NOT NULL AND source <> 'stellar-asset'
       ORDER BY wasm_hash, source = 'wasm' DESC, fetched_at;

      INSERT INTO contract_spec_versions (contract_id, from_ledger, wasm_hash)
      SELECT contract_id, 0, wasm_hash
        FROM contract_specs
       WHERE wasm_hash IS NOT NULL AND source <> 'stellar-asset';
    `,
    down: `
      DROP TABLE IF EXISTS contract_spec_versions;
      DROP TABLE IF EXISTS wasm_specs;
    `,
  },
  {
    version: 26,
    name: 'saved-queries',
    up: `
      CREATE TABLE saved_queries (
        id         TEXT    PRIMARY KEY,
        query_json TEXT    NOT NULL,
        created_at TEXT    NOT NULL
      );
      CREATE INDEX idx_saved_queries_created_at ON saved_queries (created_at DESC);
    `,
    down: `DROP TABLE IF EXISTS saved_queries;`,
  },
  {
    version: 27,
    name: 'index-in-successful-call',
    up: `
      -- #357: the API excludes unsuccessful events by default, so the list
      -- path filters on in_successful_call = TRUE every time. Partial, for the
      -- same reason as the SQLite index: the failed-call minority is only read
      -- when a caller opts in.
      CREATE INDEX idx_events_successful_id
        ON events (id DESC) WHERE in_successful_call;
    `,
    down: `
      DROP INDEX IF EXISTS idx_events_successful_id;
    `,
  },
  {
    version: 28,
    name: 'transactions',
    up: `
      CREATE TABLE transactions (
        tx_hash         TEXT COLLATE "C" PRIMARY KEY,
        ledger          INTEGER NOT NULL,
        fee_charged     TEXT,
        resource_fee    TEXT,
        instructions    BIGINT,
        disk_read_bytes BIGINT,
        write_bytes     BIGINT,
        result_meta_xdr TEXT,
        captured_at     TEXT NOT NULL,
        decode_error    TEXT
      );

      CREATE INDEX idx_transactions_ledger ON transactions (ledger);
    `,
    down: `
      DROP INDEX IF EXISTS idx_transactions_ledger;
      DROP TABLE IF EXISTS transactions;
    `,
  },
  {
    version: 29,
    name: 'stream-failures-and-gaps',
    up: `
      ALTER TABLE stream_state ADD COLUMN failed_at TEXT;
      ALTER TABLE stream_state ADD COLUMN last_error TEXT;

      CREATE TABLE ingest_gaps (
        stream_key  TEXT COLLATE "C" NOT NULL,
        contract_id TEXT    NOT NULL,
        from_ledger BIGINT  NOT NULL,
        to_ledger   BIGINT  NOT NULL,
        detected_at TEXT    NOT NULL,
        backfilled  BOOLEAN NOT NULL DEFAULT FALSE,
        PRIMARY KEY (stream_key, from_ledger)
      );
    `,
    down: `
      DROP TABLE IF EXISTS ingest_gaps;
      ALTER TABLE stream_state DROP COLUMN last_error;
      ALTER TABLE stream_state DROP COLUMN failed_at;
    `,
  },
  {
    version: 30,
    name: 'quarantined-events',
    up: `
      -- Events whose raw XDR could not be parsed at all (#375). They are kept
      -- here with the raw payload and the parse error so one bad event cannot
      -- block the page it arrived on.
      CREATE TABLE quarantine_events (
        id              TEXT COLLATE "C" PRIMARY KEY,
        contract_id     TEXT    NOT NULL,
        ledger          INTEGER NOT NULL,
        ledger_closed_at TEXT   NOT NULL,
        closed_at_unix  BIGINT  NOT NULL,
        tx_hash         TEXT    NOT NULL,
        transaction_index INTEGER NOT NULL,
        operation_index INTEGER NOT NULL,
        raw_xdr         TEXT    NOT NULL,
        error           TEXT    NOT NULL,
        quarantined_at  TEXT    NOT NULL
      );

      CREATE INDEX idx_quarantine_events_contract_id ON quarantine_events (contract_id, id DESC);
      CREATE INDEX idx_quarantine_events_ledger      ON quarantine_events (ledger);
    `,
    down: `
      DROP TABLE IF EXISTS quarantine_events;
    `,
  },
];
