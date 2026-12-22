/**
 * #391: Parquet export.
 *
 * A small, dependency-free Parquet writer: flat schema, OPTIONAL columns,
 * PLAIN encoding, uncompressed, one data page (v1) per column chunk, row
 * groups of `rowGroupSize` rows, and the file metadata in Thrift compact
 * protocol. That is the subset every reader (DuckDB, Arrow, Spark) accepts,
 * and it keeps the store free of a native or WASM dependency.
 *
 * `exportParquet` writes the events matching a filter (contract, ledger range,
 * anything `queryEvents` takes) with the fixed event columns, plus one
 * `f_<field>` column per typed field name found where a contract spec is
 * available. Typed values are written as exact text, so i128 amounts keep
 * every digit (`CAST(f_amount AS HUGEINT)` in DuckDB).
 */
import { open, type FileHandle } from 'node:fs/promises';
import { topicKey } from './decode.js';
import type { EventStore } from './store.js';
import { decodeTypedFields, decoderFromRecord } from './typed-fields.js';
import type { EventQuery, LensEvent } from './types.js';

// ---------------------------------------------------------------------------
// Thrift compact protocol (just what Parquet metadata needs)
// ---------------------------------------------------------------------------

const T_I32 = 5;
const T_I64 = 6;
const T_BINARY = 8;
const T_LIST = 9;
const T_STRUCT = 12;

class CompactWriter {
  readonly bytes: number[] = [];
  #lastField: number[] = [0];

  #varint(value: bigint): void {
    let v = value;
    while (v >= 0x80n) {
      this.bytes.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    this.bytes.push(Number(v));
  }

  #zigzag(value: bigint): void {
    this.#varint(value >= 0n ? value << 1n : (-value << 1n) - 1n);
  }

  #fieldHeader(id: number, type: number): void {
    const last = this.#lastField[this.#lastField.length - 1]!;
    const delta = id - last;
    if (delta > 0 && delta <= 15) this.bytes.push((delta << 4) | type);
    else {
      this.bytes.push(type);
      this.#zigzag(BigInt(id));
    }
    this.#lastField[this.#lastField.length - 1] = id;
  }

  i32(id: number, value: number): this {
    this.#fieldHeader(id, T_I32);
    this.#zigzag(BigInt(value));
    return this;
  }

  i64(id: number, value: number | bigint): this {
    this.#fieldHeader(id, T_I64);
    this.#zigzag(BigInt(value));
    return this;
  }

  string(id: number, value: string): this {
    this.#fieldHeader(id, T_BINARY);
    const encoded = Buffer.from(value, 'utf8');
    this.#varint(BigInt(encoded.length));
    for (const b of encoded) this.bytes.push(b);
    return this;
  }

  #listHeader(size: number, elementType: number): void {
    if (size < 15) this.bytes.push((size << 4) | elementType);
    else {
      this.bytes.push(0xf0 | elementType);
      this.#varint(BigInt(size));
    }
  }

  i32List(id: number, values: number[]): this {
    this.#fieldHeader(id, T_LIST);
    this.#listHeader(values.length, T_I32);
    for (const v of values) this.#zigzag(BigInt(v));
    return this;
  }

  stringList(id: number, values: string[]): this {
    this.#fieldHeader(id, T_LIST);
    this.#listHeader(values.length, T_BINARY);
    for (const v of values) {
      const encoded = Buffer.from(v, 'utf8');
      this.#varint(BigInt(encoded.length));
      for (const b of encoded) this.bytes.push(b);
    }
    return this;
  }

  struct(id: number, body: (w: this) => void): this {
    this.#fieldHeader(id, T_STRUCT);
    this.#structBody(body);
    return this;
  }

  structList<T>(id: number, items: T[], body: (w: this, item: T) => void): this {
    this.#fieldHeader(id, T_LIST);
    this.#listHeader(items.length, T_STRUCT);
    for (const item of items) this.#structBody((w) => body(w, item));
    return this;
  }

  /** A struct written at the top level (no field header). */
  root(body: (w: this) => void): this {
    this.#structBody(body);
    return this;
  }

  #structBody(body: (w: this) => void): void {
    this.#lastField.push(0);
    body(this);
    this.bytes.push(0); // STOP
    this.#lastField.pop();
  }

  buffer(): Buffer {
    return Buffer.from(this.bytes);
  }
}

// ---------------------------------------------------------------------------
// Parquet columns and pages
// ---------------------------------------------------------------------------

const PARQUET_BOOLEAN = 0;
const PARQUET_INT64 = 2;
const PARQUET_BYTE_ARRAY = 6;
const CONVERTED_UTF8 = 0;
const CONVERTED_TIMESTAMP_MILLIS = 9;
const ENCODING_PLAIN = 0;
const ENCODING_RLE = 3;
const OPTIONAL = 1;

export type ParquetColumnKind = 'string' | 'int64' | 'boolean' | 'timestamp_ms';
export type ParquetValue = string | bigint | number | boolean | null;

export interface ParquetColumn {
  name: string;
  kind: ParquetColumnKind;
}

function physicalType(kind: ParquetColumnKind): number {
  if (kind === 'string') return PARQUET_BYTE_ARRAY;
  if (kind === 'boolean') return PARQUET_BOOLEAN;
  return PARQUET_INT64;
}

/** RLE/bit-packed hybrid, bit width 1, as RLE runs only, with the v1 4-byte length prefix. */
function definitionLevels(present: boolean[]): Buffer {
  const runs: number[] = [];
  let i = 0;
  while (i < present.length) {
    const value = present[i]!;
    let j = i;
    while (j < present.length && present[j] === value) j++;
    let header = (j - i) << 1;
    while (header >= 0x80) {
      runs.push((header & 0x7f) | 0x80);
      header >>>= 7;
    }
    runs.push(header);
    runs.push(value ? 1 : 0);
    i = j;
  }
  const body = Buffer.from(runs);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(body.length);
  return Buffer.concat([length, body]);
}

function plainValues(kind: ParquetColumnKind, values: ParquetValue[]): Buffer {
  if (kind === 'string') {
    const parts: Buffer[] = [];
    for (const v of values) {
      const encoded = Buffer.from(String(v), 'utf8');
      const length = Buffer.alloc(4);
      length.writeUInt32LE(encoded.length);
      parts.push(length, encoded);
    }
    return Buffer.concat(parts);
  }
  if (kind === 'boolean') {
    const out = Buffer.alloc(Math.ceil(values.length / 8));
    values.forEach((v, i) => {
      if (v) out[i >> 3]! |= 1 << (i & 7);
    });
    return out;
  }
  const out = Buffer.alloc(values.length * 8);
  values.forEach((v, i) => out.writeBigInt64LE(BigInt(v as bigint | number), i * 8));
  return out;
}

interface ChunkMeta {
  column: ParquetColumn;
  offset: number;
  size: number;
  numValues: number;
}

export class ParquetWriter {
  readonly #columns: ParquetColumn[];
  readonly #handle: FileHandle;
  #offset = 0;
  #rowGroups: { chunks: ChunkMeta[]; numRows: number; bytes: number }[] = [];
  #rows = 0;

  private constructor(handle: FileHandle, columns: ParquetColumn[]) {
    this.#handle = handle;
    this.#columns = columns;
  }

  static async create(path: string, columns: ParquetColumn[]): Promise<ParquetWriter> {
    const handle = await open(path, 'w');
    const writer = new ParquetWriter(handle, columns);
    await writer.#write(Buffer.from('PAR1'));
    return writer;
  }

  async #write(buffer: Buffer): Promise<void> {
    await this.#handle.write(buffer);
    this.#offset += buffer.length;
  }

  /** Write one row group. Each row has one value (or null) per column, in column order. */
  async writeRowGroup(rows: ParquetValue[][]): Promise<void> {
    if (rows.length === 0) return;
    const chunks: ChunkMeta[] = [];
    let bytes = 0;
    for (const [index, column] of this.#columns.entries()) {
      const cells = rows.map((row) => row[index] ?? null);
      const present = cells.map((v) => v !== null && v !== undefined);
      const page = Buffer.concat([
        definitionLevels(present),
        plainValues(column.kind, cells.filter((_, i) => present[i])),
      ]);
      const header = new CompactWriter()
        .root((w) =>
          w
            .i32(1, 0) // DATA_PAGE
            .i32(2, page.length)
            .i32(3, page.length)
            .struct(5, (d) =>
              d.i32(1, cells.length).i32(2, ENCODING_PLAIN).i32(3, ENCODING_RLE).i32(4, ENCODING_RLE),
            ),
        )
        .buffer();
      const offset = this.#offset;
      await this.#write(header);
      await this.#write(page);
      const size = header.length + page.length;
      bytes += size;
      chunks.push({ column, offset, size, numValues: cells.length });
    }
    this.#rowGroups.push({ chunks, numRows: rows.length, bytes });
    this.#rows += rows.length;
  }

  async close(): Promise<void> {
    const meta = new CompactWriter()
      .root((w) =>
        w
          .i32(1, 1)
          .structList(2, [null, ...this.#columns], (s, column) => {
            if (column === null) {
              s.string(4, 'schema').i32(5, this.#columns.length);
              return;
            }
            s.i32(1, physicalType(column.kind)).i32(3, OPTIONAL).string(4, column.name);
            if (column.kind === 'string') s.i32(6, CONVERTED_UTF8);
            if (column.kind === 'timestamp_ms') s.i32(6, CONVERTED_TIMESTAMP_MILLIS);
          })
          .i64(3, this.#rows)
          .structList(4, this.#rowGroups, (g, group) => {
            g.structList(1, group.chunks, (c, chunk) => {
              c.i64(2, chunk.offset).struct(3, (m) =>
                m
                  .i32(1, physicalType(chunk.column.kind))
                  .i32List(2, [ENCODING_PLAIN, ENCODING_RLE])
                  .stringList(3, [chunk.column.name])
                  .i32(4, 0) // UNCOMPRESSED
                  .i64(5, chunk.numValues)
                  .i64(6, chunk.size)
                  .i64(7, chunk.size)
                  .i64(9, chunk.offset),
              );
            })
              .i64(2, group.bytes)
              .i64(3, group.numRows);
          })
          .string(6, 'soroban-lens'),
      )
      .buffer();
    const length = Buffer.alloc(4);
    length.writeUInt32LE(meta.length);
    await this.#write(Buffer.concat([meta, length, Buffer.from('PAR1')]));
    await this.#handle.close();
  }
}

// ---------------------------------------------------------------------------
// Event export
// ---------------------------------------------------------------------------

export const PARQUET_EVENT_COLUMNS: ParquetColumn[] = [
  { name: 'id', kind: 'string' },
  { name: 'contract_id', kind: 'string' },
  { name: 'type', kind: 'string' },
  { name: 'ledger', kind: 'int64' },
  { name: 'ledger_closed_at', kind: 'timestamp_ms' },
  { name: 'tx_hash', kind: 'string' },
  { name: 'transaction_index', kind: 'int64' },
  { name: 'operation_index', kind: 'int64' },
  { name: 'in_successful_contract_call', kind: 'boolean' },
  { name: 'topic0', kind: 'string' },
  { name: 'topic1', kind: 'string' },
  { name: 'topic2', kind: 'string' },
  { name: 'topic3', kind: 'string' },
  { name: 'topics_json', kind: 'string' },
  { name: 'value_json', kind: 'string' },
  { name: 'topics_xdr', kind: 'string' },
  { name: 'value_xdr', kind: 'string' },
  { name: 'decode_error', kind: 'string' },
  { name: 'event_name', kind: 'string' },
];

export interface ParquetExportOptions {
  /** Rows per row group. Defaults to 10,000. */
  rowGroupSize?: number;
}

/** Typed field names become `f_<name>`, made safe as a column name. */
export function typedColumnName(field: string): string {
  return `f_${field.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

/**
 * Write every event matching `filter` to a Parquet file. Two passes over the
 * store: one to find the typed field columns, one to write the rows.
 * @returns the number of rows and the column names written.
 */
export async function exportParquet(
  store: EventStore,
  path: string,
  filter: EventQuery = {},
  options: ParquetExportOptions = {},
): Promise<{ rows: number; columns: string[] }> {
  const rowGroupSize = Math.max(1, options.rowGroupSize ?? 10_000);
  const decoders = new Map<string, ReturnType<typeof decoderFromRecord>>();
  const decoderFor = async (contractId: string): Promise<ReturnType<typeof decoderFromRecord>> => {
    if (!decoders.has(contractId)) {
      try {
        decoders.set(contractId, decoderFromRecord(await store.getContractSpec(contractId)));
      } catch {
        decoders.set(contractId, null);
      }
    }
    return decoders.get(contractId) ?? null;
  };
  const typedOf = async (event: LensEvent): Promise<{ name: string | null; fields: Map<string, string> }> => {
    const decoder = await decoderFor(event.contractId);
    const typed = decoder?.decode(event) ?? null;
    const fields = new Map<string, string>();
    for (const row of decodeTypedFields(decoder, event)) fields.set(typedColumnName(row.name), row.textValue);
    return { name: typed?.name ?? null, fields };
  };

  async function* events(): AsyncGenerator<LensEvent> {
    let cursor: string | undefined;
    for (;;) {
      const page = await store.queryEvents({ ...filter, order: 'asc', limit: 1000, cursor, skipTotal: true });
      yield* page.events;
      if (!page.nextCursor || page.events.length === 0) return;
      cursor = page.nextCursor;
    }
  }

  // Pass 1: typed columns.
  const typedNames = new Set<string>();
  for await (const event of events()) for (const name of (await typedOf(event)).fields.keys()) typedNames.add(name);
  const fixedNames = new Set(PARQUET_EVENT_COLUMNS.map((c) => c.name));
  const typedColumns = [...typedNames]
    .filter((name) => !fixedNames.has(name))
    .sort()
    .map((name) => ({ name, kind: 'string' as const }));
  const columns = [...PARQUET_EVENT_COLUMNS, ...typedColumns];

  // Pass 2: rows.
  const writer = await ParquetWriter.create(path, columns);
  let rows = 0;
  let group: ParquetValue[][] = [];
  try {
    for await (const event of events()) {
      const typed = await typedOf(event);
      const closedAt = Date.parse(event.ledgerClosedAt);
      group.push([
        event.id,
        event.contractId,
        event.type,
        BigInt(event.ledger),
        Number.isFinite(closedAt) ? BigInt(closedAt) : null,
        event.txHash,
        BigInt(event.transactionIndex),
        BigInt(event.operationIndex),
        event.inSuccessfulContractCall,
        topicKey(event.topics[0]),
        topicKey(event.topics[1]),
        topicKey(event.topics[2]),
        topicKey(event.topics[3]),
        JSON.stringify(event.topics),
        JSON.stringify(event.value),
        JSON.stringify(event.topicsXdr),
        event.valueXdr,
        event.decodeError ?? null,
        typed.name,
        ...typedColumns.map((c) => typed.fields.get(c.name) ?? null),
      ]);
      if (group.length >= rowGroupSize) {
        await writer.writeRowGroup(group);
        rows += group.length;
        group = [];
      }
    }
    await writer.writeRowGroup(group);
    rows += group.length;
  } finally {
    await writer.close();
  }
  return { rows, columns: columns.map((c) => c.name) };
}
