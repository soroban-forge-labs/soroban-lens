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
    version: 13,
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
];

export const LATEST_SCHEMA_VERSION: number = MIGRATIONS.reduce(
  (max, m) => Math.max(max, m.version),
  0,
);
