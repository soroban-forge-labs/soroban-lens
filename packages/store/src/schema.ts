/**
 * Schema migrations.
 *
 * Append-only: never edit a migration that has shipped, add a new one. The
 * runner records each applied version in `schema_migrations` and applies only
 * what is missing, inside a transaction.
 *
 * `down` is optional and, when present, is the exact inverse of `up` for
 * schema structure — it is not a promise to recover data `up` never captured.
 * Migration 1's down drops the tables outright: rolling back the initial
 * schema is irreversible in the data sense no matter what SQL runs, because
 * there is no earlier schema for the data to live in. A migration with no
 * `down` at all cannot be rolled back through `lens migrate --down`; the
 * runner reports exactly that rather than guessing at one.
 */
export interface Migration {
  version: number;
  name: string;
  up: string;
  down?: string;
  /**
   * This migration's `up` needs the FTS5 extension. Not every SQLite build
   * has it compiled in — notably, the exact Node 22.13 floor this project
   * documents does not, while Node 24 does; both ship "node:sqlite", and
   * nothing about the module's own API says which extensions its underlying
   * SQLite was built with. A store on a build without FTS5 skips this
   * migration's `up` (recorded as applied regardless, so it is never retried
   * every time the store opens) rather than failing every single
   * SqliteEventStore construction over one feature.
   */
  requiresFts5?: boolean;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial-events-schema',
    up: `
      CREATE TABLE events (
        -- RPC event id. Fixed 30-char width, and lexicographic order equals
        -- (ledger, txIndex, opIndex) order, which is what makes keyset
        -- pagination on this column alone correct.
        id                   TEXT    PRIMARY KEY,
        contract_id          TEXT    NOT NULL,
        type                 TEXT    NOT NULL CHECK (type IN ('contract', 'system')),
        ledger               INTEGER NOT NULL,
        ledger_closed_at     TEXT    NOT NULL,
        closed_at_unix       INTEGER NOT NULL,
        tx_hash              TEXT    NOT NULL,
        transaction_index    INTEGER NOT NULL,
        operation_index      INTEGER NOT NULL,
        in_successful_call   INTEGER NOT NULL CHECK (in_successful_call IN (0, 1)),

        -- Full decoded topic list as a JSON array of {type, value}. Stored
        -- whole because events may carry more topics than a filter can name.
        topics_json          TEXT    NOT NULL,
        topics_xdr_json      TEXT    NOT NULL,
        topic_count          INTEGER NOT NULL,

        -- Scalar projections of the first four topics, for indexed filtering.
        -- NULL where the topic is a map/vec, or simply absent.
        topic0               TEXT,
        topic1               TEXT,
        topic2               TEXT,
        topic3               TEXT,

        value_type           TEXT    NOT NULL,
        value_json           TEXT    NOT NULL,
        value_xdr            TEXT    NOT NULL,

        decode_error         TEXT,
        indexed_at           TEXT    NOT NULL
      );

      -- The API's main access path: one contract, newest first.
      CREATE INDEX idx_events_contract_id_desc ON events (contract_id, id DESC);
      CREATE INDEX idx_events_ledger           ON events (ledger);
      CREATE INDEX idx_events_topic0           ON events (topic0, id DESC);
      CREATE INDEX idx_events_contract_topic0  ON events (contract_id, topic0, id DESC);
      CREATE INDEX idx_events_tx_hash          ON events (tx_hash);

      -- Ingest progress, mirrored here so the API can report indexer lag
      -- without reading Module 1's cursor files.
      CREATE TABLE stream_state (
        key        TEXT PRIMARY KEY,
        cursor     TEXT NOT NULL,
        ledger     INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
    // Drops everything this migration created. There is no earlier schema to
    // preserve the data in, so this is a full, deliberate data loss — the one
    // genuinely irreversible step, structural SQL notwithstanding.
    down: `
      DROP TABLE IF EXISTS stream_state;
      DROP TABLE IF EXISTS events;
    `,
  },
  {
    version: 2,
    name: 'index-indexed-at',
    up: `
      -- "What did we ingest in the last hour" is the first question anyone asks
      -- of a stalled indexer, and it was a full table scan: indexed_at was
      -- written on every row and indexed by nothing.
      --
      -- DESC because every use of this column is recent-first.
      CREATE INDEX idx_events_indexed_at ON events (indexed_at DESC);
    `,
    down: `DROP INDEX IF EXISTS idx_events_indexed_at;`,
  },
  {
    version: 3,
    name: 'index-closed-at-unix',
    up: `
      -- closed_at_unix was populated on every insert and read by nothing.
      -- Backing fromTime/toTime with it means time bounds are an integer
      -- comparison on an indexed column rather than string maths on
      -- ledger_closed_at.
      CREATE INDEX idx_events_closed_at_unix ON events (closed_at_unix, id DESC);
    `,
    down: `DROP INDEX IF EXISTS idx_events_closed_at_unix;`,
  },
  {
    version: 4,
    name: 'index-decoded-addresses',
    up: `
      -- One row per (address, position) an address appears at inside an
      -- event — a topic segment or anywhere in the decoded value. An event
      -- can mention the same address more than once (sender and recipient
      -- can differ, but a self-transfer mentions one address at two
      -- positions), so this is not a simple many-to-one.
      -- A composite primary key, not a synthetic id: it is what makes
      -- INSERT OR IGNORE here idempotent, matching how the events table
      -- itself absorbs Module 1's at-least-once delivery. The same address
      -- can never legitimately appear twice at the same position for the
      -- same event — extraction already de-duplicates within one position.
      CREATE TABLE event_addresses (
        event_id TEXT    NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        address  TEXT    NOT NULL,
        position TEXT    NOT NULL,  -- 'topic0'..'topic3', 'topicN' (4+), or 'value'
        PRIMARY KEY (event_id, address, position)
      ) WITHOUT ROWID;

      -- The address lookup this table exists for.
      CREATE INDEX idx_event_addresses_address ON event_addresses (address, event_id);
      -- Cleanup and re-extraction (prune, redecode) look up by event_id.
      CREATE INDEX idx_event_addresses_event_id ON event_addresses (event_id);
    `,
    down: `DROP TABLE IF EXISTS event_addresses;`,
  },
  {
    version: 5,
    name: 'full-text-search',
    requiresFts5: true,
    up: `
      -- trigram, not the default unicode61 tokenizer: "searching a substring"
      -- means matching 'ick br' inside 'quick brown', which a token-based
      -- tokenizer cannot do (it only matches whole tokens or a token prefix).
      -- Trigram indexes every 3-character run, so any substring of at least
      -- 3 characters is findable. Shorter search terms simply match nothing,
      -- a limitation of the technique rather than a bug — documented on the
      -- API parameter rather than left for someone to discover.
      --
      -- Standalone rather than an external-content table: events' primary key
      -- is TEXT, and FTS5's content= mapping needs an INTEGER rowid to alias.
      -- Kept in sync by trigger instead, which also means every write path —
      -- insert, redecode's UPDATE, prune's DELETE — updates this table for
      -- free, with no code changes to any of them.
      CREATE VIRTUAL TABLE events_fts USING fts5(
        event_id UNINDEXED,
        topics_text,
        value_text,
        tokenize = 'trigram'
      );

      CREATE TRIGGER trg_events_fts_insert AFTER INSERT ON events BEGIN
        INSERT INTO events_fts (event_id, topics_text, value_text)
        VALUES (new.id, new.topics_json, new.value_json);
      END;

      CREATE TRIGGER trg_events_fts_update AFTER UPDATE ON events BEGIN
        DELETE FROM events_fts WHERE event_id = old.id;
        INSERT INTO events_fts (event_id, topics_text, value_text)
        VALUES (new.id, new.topics_json, new.value_json);
      END;

      CREATE TRIGGER trg_events_fts_delete AFTER DELETE ON events BEGIN
        DELETE FROM events_fts WHERE event_id = old.id;
      END;
    `,
    down: `
      DROP TRIGGER IF EXISTS trg_events_fts_delete;
      DROP TRIGGER IF EXISTS trg_events_fts_update;
      DROP TRIGGER IF EXISTS trg_events_fts_insert;
      DROP TABLE IF EXISTS events_fts;
    `,
  },
  {
    version: 6,
    name: 'contract-specs',
    up: `
      -- One row per contract whose spec has been looked up (#33), including
      -- lookups that found nothing: source = 'none' with the reason in error,
      -- so an indexer watching every contract does not re-ask the RPC about
      -- the same spec-less contract on every batch.
      --
      -- entries_xdr is a JSON array of base64 ScSpecEntry values, kept raw
      -- for the same reason the events table keeps raw XDR: the typed view
      -- is computed at read time, so a better decoder applies to old rows
      -- with no migration and no re-fetch.
      CREATE TABLE contract_specs (
        contract_id  TEXT    PRIMARY KEY,
        source       TEXT    NOT NULL CHECK (source IN ('wasm', 'stellar-asset', 'none')),
        wasm_hash    TEXT,
        entries_xdr  TEXT    NOT NULL DEFAULT '[]',
        event_count  INTEGER NOT NULL DEFAULT 0,
        error        TEXT,
        fetched_at   TEXT    NOT NULL
      ) WITHOUT ROWID;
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
      -- Topic positions 4 and up (#164). Positions 0-3 stay in the topic0..3
      -- columns; only the deeper ones live here, same pattern as event_addresses.
      CREATE TABLE event_topics (
        event_id TEXT    NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        topic    TEXT    NOT NULL,
        PRIMARY KEY (event_id, position)
      ) WITHOUT ROWID;
      CREATE INDEX idx_event_topics_lookup ON event_topics (position, topic, event_id);

      -- Backfill from the decoded topics already stored. Scalars only, as topicKey.
      INSERT OR IGNORE INTO event_topics (event_id, position, topic)
      SELECT e.id, CAST(j.key AS INTEGER),
             CASE json_type(j.value, '$.value') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false'
                  ELSE CAST(json_extract(j.value, '$.value') AS TEXT) END
        FROM events e, json_each(e.topics_json) j
       WHERE CAST(j.key AS INTEGER) >= 4
         AND json_type(j.value, '$.value') IN ('text', 'integer', 'real', 'true', 'false');
    `,
    down: `DROP TABLE IF EXISTS event_topics;`,
  },
  {
    version: 9,
    name: 'typed-topics',
    up: `
      -- topic0..3 and event_topics.topic hold only the rendered value, so the
      -- symbol transfer and the string "transfer" were the same key, as were
      -- the u32 5, the i128 5 and the string "5" (#146). The ScVal type goes
      -- in a parallel column so a filter can ask for one; untyped filters
      -- keep comparing the value column alone and see no change.
      ALTER TABLE events ADD COLUMN topic0_type TEXT;
      ALTER TABLE events ADD COLUMN topic1_type TEXT;
      ALTER TABLE events ADD COLUMN topic2_type TEXT;
      ALTER TABLE events ADD COLUMN topic3_type TEXT;
      ALTER TABLE event_topics ADD COLUMN type TEXT;

      -- Backfill from the decoded topics already stored. Set only where the
      -- value column is, matching topicType().
      UPDATE events SET
        topic0_type = CASE WHEN topic0 IS NULL THEN NULL ELSE json_extract(topics_json, '$[0].type') END,
        topic1_type = CASE WHEN topic1 IS NULL THEN NULL ELSE json_extract(topics_json, '$[1].type') END,
        topic2_type = CASE WHEN topic2 IS NULL THEN NULL ELSE json_extract(topics_json, '$[2].type') END,
        topic3_type = CASE WHEN topic3 IS NULL THEN NULL ELSE json_extract(topics_json, '$[3].type') END;
      UPDATE event_topics SET type = (
        SELECT json_extract(e.topics_json, '$[' || event_topics.position || '].type')
          FROM events e WHERE e.id = event_topics.event_id
      );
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
      ) WITHOUT ROWID;

      INSERT INTO contract_summaries (contract_id, event_count, first_ledger, last_ledger, last_seen_at)
      SELECT contract_id, COUNT(*), MIN(ledger), MAX(ledger), MAX(ledger_closed_at)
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

      UPDATE event_addresses
         SET muxed_id = (
           SELECT json_extract(e.value_json, '$.value.to_muxed_id')
             FROM events e
            WHERE e.id = event_addresses.event_id
              AND e.type = 'contract'
              AND json_extract(e.topics_json, '$[0].value') = 'transfer'
              AND json_extract(e.topics_json, '$[2].value') = event_addresses.address
              AND json_type(e.value_json, '$.value.to_muxed_id') = 'text'
              AND json_extract(e.value_json, '$.value.to_muxed_id') <> ''
              AND json_extract(e.value_json, '$.value.to_muxed_id') NOT GLOB '*[^0-9]*'
         )
       WHERE position = 'topic2'
         AND EXISTS (
           SELECT 1 FROM events e
            WHERE e.id = event_addresses.event_id
              AND e.type = 'contract'
              AND json_extract(e.topics_json, '$[0].value') = 'transfer'
              AND json_extract(e.topics_json, '$[2].value') = event_addresses.address
              AND json_type(e.value_json, '$.value.to_muxed_id') = 'text'
              AND json_extract(e.value_json, '$.value.to_muxed_id') <> ''
              AND json_extract(e.value_json, '$.value.to_muxed_id') NOT GLOB '*[^0-9]*'
         );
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
        numeric_value INTEGER,
        PRIMARY KEY (event_id, field_name)
      ) WITHOUT ROWID;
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
    // #453: API keys kept as a salted SHA-256 hash plus a short prefix, never
    // the key. The prefix is what a person sees to tell keys apart, and the
    // index that makes a lookup one probe instead of a scan. (v13 is reserved
    // by the admin audit log, #451; gaps are fine, the runner applies by set.)
    version: 13,
    name: 'hashed-api-keys',
    up: `
      CREATE TABLE api_keys (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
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
    // #451: a record of every admin action (webhook created, deleted, …): who
    // (the API key's name, never the key), what, on what, and when. Written by
    // `SqliteAdminAuditLog`, the API's one narrow writer; read by
    // `GET /admin/audit-log`. `id` orders entries and is the page cursor.
    version: 14,
    name: 'admin-audit-log',
    up: `
      CREATE TABLE admin_audit_log (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        at         TEXT    NOT NULL,
        key_name   TEXT    NOT NULL,
        action     TEXT    NOT NULL,
        target     TEXT    NOT NULL,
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
    // #401 is a Postgres-only change: the matching Postgres migration
    // converts `events` to native range partitioning by `ledger`, which
    // `node:sqlite` has no equivalent for. This is a deliberate no-op kept
    // only so `schema_migrations` stays numbered the same across both
    // backends (see the module comment in postgres-schema.ts) — SQLite's
    // own pruning already deletes by ledger range without partitions.
    // Both directions run a harmless statement so rollback can pass through.
    up: `SELECT 1;`,
    down: `SELECT 1;`,
  },
  {
    version: 16,
    name: 'daily-rollup',
    up: `
      -- #400: (contract, first topic, UTC day) -> count, so activity charts and
      -- topic stats stop recounting raw rows. Kept exact by triggers, so every
      -- write path (insert, prune, delete, repair, import) updates it without
      -- the store having to remember to; \`lens rollup rebuild\` recomputes it.
      CREATE TABLE event_daily_counts (
        contract_id  TEXT    NOT NULL,
        topic        TEXT    NOT NULL,
        day          INTEGER NOT NULL,
        event_count  INTEGER NOT NULL,
        first_ledger INTEGER NOT NULL,
        last_ledger  INTEGER NOT NULL,
        PRIMARY KEY (contract_id, topic, day)
      ) WITHOUT ROWID;
      CREATE INDEX idx_event_daily_counts_day ON event_daily_counts (day);
      CREATE INDEX idx_event_daily_counts_topic ON event_daily_counts (topic, day);
      INSERT INTO event_daily_counts (contract_id, topic, day, event_count, first_ledger, last_ledger)
        SELECT contract_id, COALESCE(topic0, ''), closed_at_unix / 86400, COUNT(*), MIN(ledger), MAX(ledger)
          FROM events
         GROUP BY contract_id, COALESCE(topic0, ''), closed_at_unix / 86400;
      CREATE TRIGGER trg_event_daily_counts_insert AFTER INSERT ON events BEGIN
      INSERT INTO event_daily_counts (contract_id, topic, day, event_count, first_ledger, last_ledger)
        VALUES (NEW.contract_id, COALESCE(NEW.topic0, ''), NEW.closed_at_unix / 86400, 1, NEW.ledger, NEW.ledger)
        ON CONFLICT (contract_id, topic, day) DO UPDATE SET
          event_count = event_count + 1,
          first_ledger = MIN(first_ledger, excluded.first_ledger),
          last_ledger = MAX(last_ledger, excluded.last_ledger);
      END;
      CREATE TRIGGER trg_event_daily_counts_delete AFTER DELETE ON events BEGIN
      UPDATE event_daily_counts SET event_count = event_count - 1 WHERE contract_id = OLD.contract_id AND topic = COALESCE(OLD.topic0, '') AND day = OLD.closed_at_unix / 86400;
      DELETE FROM event_daily_counts WHERE contract_id = OLD.contract_id AND topic = COALESCE(OLD.topic0, '') AND day = OLD.closed_at_unix / 86400 AND event_count <= 0;
      UPDATE event_daily_counts SET
          first_ledger = (SELECT MIN(ledger) FROM events
                           WHERE contract_id = OLD.contract_id AND COALESCE(topic0, '') = COALESCE(OLD.topic0, '')
                             AND closed_at_unix / 86400 = OLD.closed_at_unix / 86400),
          last_ledger = (SELECT MAX(ledger) FROM events
                          WHERE contract_id = OLD.contract_id AND COALESCE(topic0, '') = COALESCE(OLD.topic0, '')
                            AND closed_at_unix / 86400 = OLD.closed_at_unix / 86400)
        WHERE contract_id = OLD.contract_id AND topic = COALESCE(OLD.topic0, '') AND day = OLD.closed_at_unix / 86400 AND (first_ledger = OLD.ledger OR last_ledger = OLD.ledger);
      END;
      CREATE TRIGGER trg_event_daily_counts_update
        AFTER UPDATE OF contract_id, topic0, closed_at_unix, ledger ON events BEGIN
      UPDATE event_daily_counts SET event_count = event_count - 1 WHERE contract_id = OLD.contract_id AND topic = COALESCE(OLD.topic0, '') AND day = OLD.closed_at_unix / 86400;
      DELETE FROM event_daily_counts WHERE contract_id = OLD.contract_id AND topic = COALESCE(OLD.topic0, '') AND day = OLD.closed_at_unix / 86400 AND event_count <= 0;
      UPDATE event_daily_counts SET
          first_ledger = (SELECT MIN(ledger) FROM events
                           WHERE contract_id = OLD.contract_id AND COALESCE(topic0, '') = COALESCE(OLD.topic0, '')
                             AND closed_at_unix / 86400 = OLD.closed_at_unix / 86400),
          last_ledger = (SELECT MAX(ledger) FROM events
                          WHERE contract_id = OLD.contract_id AND COALESCE(topic0, '') = COALESCE(OLD.topic0, '')
                            AND closed_at_unix / 86400 = OLD.closed_at_unix / 86400)
        WHERE contract_id = OLD.contract_id AND topic = COALESCE(OLD.topic0, '') AND day = OLD.closed_at_unix / 86400 AND (first_ledger = OLD.ledger OR last_ledger = OLD.ledger);
      INSERT INTO event_daily_counts (contract_id, topic, day, event_count, first_ledger, last_ledger)
        VALUES (NEW.contract_id, COALESCE(NEW.topic0, ''), NEW.closed_at_unix / 86400, 1, NEW.ledger, NEW.ledger)
        ON CONFLICT (contract_id, topic, day) DO UPDATE SET
          event_count = event_count + 1,
          first_ledger = MIN(first_ledger, excluded.first_ledger),
          last_ledger = MAX(last_ledger, excluded.last_ledger);
      END;
    `,
    down: `
      DROP TRIGGER IF EXISTS trg_event_daily_counts_insert;
      DROP TRIGGER IF EXISTS trg_event_daily_counts_delete;
      DROP TRIGGER IF EXISTS trg_event_daily_counts_update;
      DROP TABLE IF EXISTS event_daily_counts;
    `,
  },
  {
    version: 17,
    name: 'batch-checksums',
    up: `
      -- #395: one row per inserted batch with a SHA-256 over the raw XDR of the
      -- events it actually inserted. \`lens verify\` recomputes and compares.
      CREATE TABLE insert_batches (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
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
      -- #396: exact i128/u128 (any integer up to 39 digits) as zero-padded
      -- sortable text: '1' + 39 digits for v >= 0, '0' + the nine's complement
      -- of |v| for v < 0. String order is numeric order, so one index serves
      -- range filters at full width. Mirrors encodeSortableDecimal().
      ALTER TABLE typed_event_fields ADD COLUMN decimal_value TEXT;
      UPDATE typed_event_fields
         SET decimal_value = CASE
               WHEN substr(text_value, 1, 1) = '-'
                 THEN '0' || replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(substr('000000000000000000000000000000000000000' || substr(text_value, 2), -39, 39), '0', 'a'), '1', 'b'), '2', 'c'), '3', 'd'), '4', 'e'), '5', 'f'), '6', 'g'), '7', 'h'), '8', 'i'), '9', 'j'), 'a', '9'), 'b', '8'), 'c', '7'), 'd', '6'), 'e', '5'), 'f', '4'), 'g', '3'), 'h', '2'), 'i', '1'), 'j', '0')
               ELSE '1' || substr('000000000000000000000000000000000000000' || text_value, -39, 39)
             END
       WHERE lower(field_type) IN ('i8', 'u8', 'i32', 'u32', 'i64', 'u64', 'i128', 'u128', 'i256', 'u256', 'timepoint', 'duration')
         AND text_value <> '' AND text_value <> '-'
         AND (CASE WHEN substr(text_value, 1, 1) = '-' THEN substr(text_value, 2) ELSE text_value END) NOT GLOB '*[^0-9]*'
         AND length(CASE WHEN substr(text_value, 1, 1) = '-' THEN substr(text_value, 2) ELSE text_value END) <= 39;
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
      -- #388: the reason a row failed to decode is kept with it, capped at 500
      -- characters (DECODE_ERROR_MAX_LENGTH). Trim anything stored longer by an
      -- older build, and index the failed rows so redecode and the error count
      -- stop scanning the table.
      UPDATE events
         SET decode_error = substr(decode_error, 1, 499) || '…'
       WHERE length(decode_error) > 500;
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
      -- #385: "one contract, ledger range" used to walk the whole ledger range
      -- through idx_events_ledger and filter by contract; this keeps it inside
      -- the one contract (see docs/benchmarks.md, Query plans).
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
      -- Current Wasm hash, first/last seen ledger and event count per
      -- contract, maintained during ingest (#183) so /contracts can answer
      -- without scanning events. Distinct from contract_summaries (event
      -- counts only, no Wasm hash) and contract_specs (spec entries only).
      CREATE TABLE contracts (
        contract_id   TEXT    PRIMARY KEY,
        wasm_hash     TEXT,
        first_ledger  INTEGER NOT NULL,
        last_ledger   INTEGER NOT NULL,
        event_count   INTEGER NOT NULL DEFAULT 0,
        updated_at    TEXT    NOT NULL
      ) WITHOUT ROWID;

      -- Backfill from existing events plus any already-known Wasm hash.
      INSERT OR IGNORE INTO contracts (contract_id, wasm_hash, first_ledger, last_ledger, event_count, updated_at)
      SELECT e.contract_id,
             (SELECT cs.wasm_hash FROM contract_specs cs WHERE cs.contract_id = e.contract_id),
             MIN(e.ledger), MAX(e.ledger), COUNT(*), MAX(e.ledger_closed_at)
        FROM events e
       GROUP BY e.contract_id;
    `,
    down: `DROP TABLE IF EXISTS contracts;`,
  },
  {
    version: 23,
    name: 'transaction-sources',
    // #358: who sent each transaction, looked up with getTransaction when
    // LENS_TX_SOURCES is on. Keyed by hash rather than added to events, since
    // one transaction emits many events and most deployments leave this off.
    up: `
      CREATE TABLE transaction_sources (
        tx_hash TEXT PRIMARY KEY,
        source_account TEXT NOT NULL,
        ledger INTEGER NOT NULL
      ) WITHOUT ROWID;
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
      -- The store package's own version at insert time (#184), so "which
      -- Lens build wrote this row" survives an upgrade without a side table.
      -- Nullable: every row written before this migration has no recorded
      -- writer and stays that way rather than being backfilled with a guess.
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
      ) WITHOUT ROWID;

      -- One row per Wasm a contract has run: it covers from_ledger up to
      -- the next row's from_ledger.
      CREATE TABLE contract_spec_versions (
        contract_id  TEXT    NOT NULL,
        from_ledger  INTEGER NOT NULL,
        wasm_hash    TEXT    NOT NULL REFERENCES wasm_specs (wasm_hash),
        PRIMARY KEY (contract_id, from_ledger)
      ) WITHOUT ROWID;

      -- Existing lookups become each contract's first version, from ledger
      -- 0, out of what is already stored: no re-fetch. A record without a
      -- hash (a Stellar Asset Contract) has no Wasm to version and keeps
      -- decoding from contract_specs alone.
      INSERT OR IGNORE INTO wasm_specs (wasm_hash, entries_xdr, event_count, fetched_at)
      SELECT wasm_hash, entries_xdr, event_count, fetched_at
        FROM contract_specs
       WHERE wasm_hash IS NOT NULL AND source <> 'stellar-asset'
       ORDER BY source = 'wasm' DESC, fetched_at;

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
      -- A saved, reusable EventQuery filter, referenced by a short id (#433).
      CREATE TABLE saved_queries (
        id          TEXT    PRIMARY KEY,
        query_json  TEXT    NOT NULL,
        created_at  TEXT    NOT NULL
      );
    `,
    down: `DROP TABLE IF EXISTS saved_queries;`,
  },
  {
    version: 27,
    name: 'index-in-successful-call',
    up: `
      -- #357: the API now excludes unsuccessful events by default, so every
      -- list query carries in_successful_call = 1. Without an index that
      -- is a full scan on the table every page reads. Partial, not a plain
      -- index: rows with in_successful_call = 0 are the minority and are only
      -- read when a caller opts in, so indexing them costs space and buys
      -- nothing on the default path.
      CREATE INDEX idx_events_successful_id
        ON events (id DESC) WHERE in_successful_call = 1;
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
        tx_hash         TEXT    PRIMARY KEY,
        ledger          INTEGER NOT NULL,
        fee_charged     TEXT,
        resource_fee    TEXT,
        instructions    INTEGER,
        disk_read_bytes INTEGER,
        write_bytes     INTEGER,
        result_meta_xdr TEXT,
        captured_at     TEXT    NOT NULL,
        decode_error    TEXT
      ) WITHOUT ROWID;

      -- "Transactions for this ledger" is the natural companion query to
      -- events.fromLedger, and a fee spike is easiest to spot per ledger.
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
      -- A stream stopped after repeated failures (#352), so /status can say
      -- so. Cleared by the stream's next successful save.
      ALTER TABLE stream_state ADD COLUMN failed_at TEXT;
      ALTER TABLE stream_state ADD COLUMN last_error TEXT;

      -- Ledgers a stream skipped because the RPC node had already forgotten
      -- them (#345), so lens doctor can report them after the log is gone.
      CREATE TABLE ingest_gaps (
        stream_key  TEXT    NOT NULL,
        contract_id TEXT    NOT NULL,
        from_ledger INTEGER NOT NULL,
        to_ledger   INTEGER NOT NULL,
        detected_at TEXT    NOT NULL,
        backfilled  INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (stream_key, from_ledger)
      ) WITHOUT ROWID;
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
      -- Events whose raw XDR cannot be parsed at all (#375). They are kept
      -- here with the raw payload and the error instead of blocking the page
      -- they arrived on; the rest of the page is stored as usual.
      --
      -- event_id is nullable: an event whose id itself could not be decoded
      -- has nothing to key on, and the same bad payload may be delivered
      -- more than once, so the primary key is a synthetic rowid rather than
      -- the event id.
      CREATE TABLE quarantined_events (
        id                   INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id             TEXT,
        contract_id          TEXT,
        ledger               INTEGER,
        ledger_closed_at     TEXT,
        tx_hash              TEXT,
        transaction_index    INTEGER,
        operation_index      INTEGER,
        raw_payload          TEXT    NOT NULL,
        error                TEXT    NOT NULL,
        quarantined_at       TEXT    NOT NULL
      );

      CREATE INDEX idx_quarantined_events_event_id ON quarantined_events (event_id);
      CREATE INDEX idx_quarantined_events_ledger   ON quarantined_events (ledger);
      CREATE INDEX idx_quarantined_events_at       ON quarantined_events (quarantined_at DESC);
    `,
    down: `DROP TABLE IF EXISTS quarantined_events;`,
  },
];

export const LATEST_SCHEMA_VERSION: number = MIGRATIONS.reduce(
  (max, m) => Math.max(max, m.version),
  0,
);
