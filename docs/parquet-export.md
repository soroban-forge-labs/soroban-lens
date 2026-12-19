# Parquet export (#391)

Export any filter to Parquet for DuckDB, Polars, Spark or a warehouse:

```sh
lens export transfers.parquet -c CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC \
  --from-ledger 4690000 --to-ledger 4700000
# or: lens export out.data --format parquet ...
```

From code: `exportParquet(store, path, { contractId, fromLedger, toLedger })`.

## Columns

| column | type | notes |
| --- | --- | --- |
| `id` | VARCHAR | event id; sorts chronologically |
| `contract_id`, `type`, `tx_hash` | VARCHAR | |
| `ledger`, `transaction_index`, `operation_index` | BIGINT | |
| `ledger_closed_at` | TIMESTAMP | UTC, millisecond precision |
| `in_successful_contract_call` | BOOLEAN | |
| `topic0` … `topic3` | VARCHAR | the same keys the API filters on |
| `topics_json`, `value_json` | VARCHAR | decoded values as JSON |
| `topics_xdr`, `value_xdr` | VARCHAR | raw XDR (base64; topics as a JSON array) |
| `decode_error` | VARCHAR | null when decoding succeeded |
| `event_name` | VARCHAR | typed event name where a spec is known |
| `f_<field>` | VARCHAR | one column per typed field name seen in the export |

Typed fields are filled in wherever the contract has a spec (`lens spec`), and
are null for events from contracts without one. Values are exact text, so
i128/u128 amounts keep every digit. Cast them in the query.

## Example: DuckDB

```sql
-- Daily transfer volume, exact i128 sums
SELECT date_trunc('day', ledger_closed_at) AS day,
       count(*)                            AS transfers,
       sum(CAST(f_amount AS HUGEINT))      AS volume
FROM 'transfers.parquet'
WHERE event_name = 'transfer'
GROUP BY 1
ORDER BY 1;

-- Top recipients
SELECT f_to, count(*) AS n
FROM 'transfers.parquet'
WHERE event_name = 'transfer'
GROUP BY 1 ORDER BY n DESC LIMIT 10;
```

The file is plain Parquet: uncompressed, PLAIN encoding, row groups of 10,000
rows. It is written by a small built-in writer, so there is no native or WASM
dependency. `packages/store/test/parquet.test.js` loads an export in DuckDB and
checks the row count, ids, an exact HUGEINT sum and the TIMESTAMP type. CI
installs DuckDB on Linux for it; locally it runs whenever `python3 -c "import
duckdb"` works.
