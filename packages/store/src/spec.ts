import { contract, scValToNative, xdr } from '@stellar/stellar-sdk';
import { scValTypeName, toJsonSafe } from './decode.js';
import type { ContractSpecRecord, ContractSpecVersion, LensEvent, TypedEvent, TypedField } from './types.js';

/**
 * Spec-aware decoding (#33).
 *
 * The generic decoder turns an event into ScVal shapes: a `map`, a `vec`, an
 * `i128`. A contract built with soroban-sdk 23+ also publishes SEP-48 event
 * specs in its Wasm — the event's name, which topics carry which named
 * parameter, and the declared type of each. With that, the same bytes read as
 * `transfer { from: Address, to: Address, amount: i128 }`.
 *
 * This is an additional view, never a replacement: `LensEvent.topics` and
 * `.value` are untouched, and an event whose contract has no spec — or whose
 * shape matches none of the spec's events — simply has no typed view.
 *
 * Matching itself is the SDK's (`Spec.parseEvent`); what this adds is the
 * declared type of each field, which parseEvent does not return, and a
 * JSON-safe value for each.
 */

/**
 * Stellar Asset Contracts have no Wasm, so there is no spec to fetch — but
 * their events are fixed by CAP-46-6 and CAP-67, and they are the most common
 * events on the network (the default contract this project ships pointed at
 * is the native XLM SAC). So the spec is written out here.
 *
 * Order matters: parseEvent takes the first spec whose prefix matches and
 * whose values decode. The pre-protocol-23 `mint`/`clawback` carried an extra
 * `admin` topic, and a spec matches on a *minimum* topic count, so the
 * four-topic legacy shapes are declared before the current three-topic ones —
 * otherwise a legacy event would match the new spec and label its admin as the
 * recipient. Likewise `transfer` and `mint` with a muxed recipient carry a map
 * `{ amount, to_muxed_id }` instead of a bare i128; the single-value form is
 * tried first and fails to decode a map, so the map form catches those.
 */
export const STELLAR_ASSET_SPEC_ENTRIES: readonly xdr.ScSpecEntry[] = buildStellarAssetSpec();

function buildStellarAssetSpec(): xdr.ScSpecEntry[] {
  const T = xdr.ScSpecTypeDef;
  const address = (): xdr.ScSpecTypeDef => T.scSpecTypeAddress();
  const string = (): xdr.ScSpecTypeDef => T.scSpecTypeString();
  const i128 = (): xdr.ScSpecTypeDef => T.scSpecTypeI128();

  type Param = [name: string, type: xdr.ScSpecTypeDef, where: 'topic' | 'data'];
  const event = (
    name: string,
    params: Param[],
    format: 'single' | 'vec' | 'map' = 'single',
  ): xdr.ScSpecEntry =>
    xdr.ScSpecEntry.scSpecEntryEventV0(
      new xdr.ScSpecEventV0({
        doc: '',
        lib: 'stellar-asset',
        name,
        prefixTopics: [name],
        params: params.map(
          ([pname, type, where]) =>
            new xdr.ScSpecEventParamV0({
              doc: '',
              name: pname,
              type,
              location:
                where === 'topic'
                  ? xdr.ScSpecEventParamLocationV0.scSpecEventParamLocationTopicList
                  : xdr.ScSpecEventParamLocationV0.scSpecEventParamLocationData,
            }),
        ),
        dataFormat:
          format === 'single'
            ? xdr.ScSpecEventDataFormat.scSpecEventDataFormatSingleValue
            : format === 'vec'
              ? xdr.ScSpecEventDataFormat.scSpecEventDataFormatVec
              : xdr.ScSpecEventDataFormat.scSpecEventDataFormatMap,
      }),
    );

  const muxedId = (): xdr.ScSpecTypeDef =>
    T.scSpecTypeOption(new xdr.ScSpecTypeOption({ valueType: T.scSpecTypeU64() }));

  return [
    event('transfer', [['from', address(), 'topic'], ['to', address(), 'topic'], ['sep0011_asset', string(), 'topic'], ['amount', i128(), 'data']]),
    event('transfer', [['from', address(), 'topic'], ['to', address(), 'topic'], ['sep0011_asset', string(), 'topic'], ['amount', i128(), 'data'], ['to_muxed_id', muxedId(), 'data']], 'map'),
    event('approve', [['from', address(), 'topic'], ['spender', address(), 'topic'], ['sep0011_asset', string(), 'topic'], ['amount', i128(), 'data'], ['expiration_ledger', T.scSpecTypeU32(), 'data']], 'vec'),
    // Legacy (pre-protocol 23) four-topic shapes first; see the comment above.
    event('mint', [['admin', address(), 'topic'], ['to', address(), 'topic'], ['sep0011_asset', string(), 'topic'], ['amount', i128(), 'data']]),
    event('mint', [['to', address(), 'topic'], ['sep0011_asset', string(), 'topic'], ['amount', i128(), 'data']]),
    event('mint', [['to', address(), 'topic'], ['sep0011_asset', string(), 'topic'], ['amount', i128(), 'data'], ['to_muxed_id', muxedId(), 'data']], 'map'),
    event('clawback', [['admin', address(), 'topic'], ['from', address(), 'topic'], ['sep0011_asset', string(), 'topic'], ['amount', i128(), 'data']]),
    event('clawback', [['from', address(), 'topic'], ['sep0011_asset', string(), 'topic'], ['amount', i128(), 'data']]),
    event('burn', [['from', address(), 'topic'], ['sep0011_asset', string(), 'topic'], ['amount', i128(), 'data']]),
    event('set_admin', [['admin', address(), 'topic'], ['sep0011_asset', string(), 'topic'], ['new_admin', address(), 'data']]),
    event('set_admin', [['sep0011_asset', string(), 'topic'], ['new_admin', address(), 'data']]),
    event('set_authorized', [['admin', address(), 'topic'], ['id', address(), 'topic'], ['sep0011_asset', string(), 'topic'], ['authorize', T.scSpecTypeBool(), 'data']]),
    event('set_authorized', [['id', address(), 'topic'], ['sep0011_asset', string(), 'topic'], ['authorize', T.scSpecTypeBool(), 'data']]),
    // CAP-67's fee event, emitted by the native SAC for every transaction.
    event('fee', [['from', address(), 'topic'], ['amount', i128(), 'data']]),
  ];
}

/**
 * A parsed, ready-to-match spec for one contract. Building a `Spec` parses
 * every entry's XDR, so callers cache these rather than rebuilding per event —
 * see `SpecCache`.
 */
export class ContractTypedDecoder {
  readonly source: TypedEvent['source'];
  /** The Wasm this spec was read from, reported on every typed view it produces (#157). */
  readonly wasmHash: string | undefined;
  readonly #spec: contract.Spec;
  readonly #events: xdr.ScSpecEventV0[];

  constructor(source: TypedEvent['source'], entries: readonly xdr.ScSpecEntry[], wasmHash?: string) {
    this.source = source;
    this.wasmHash = wasmHash;
    this.#spec = new contract.Spec([...entries]);
    this.#events = this.#spec.events();
  }

  /** From a stored record. `null` when the record says the contract has no usable spec. */
  static fromRecord(record: ContractSpecRecord): ContractTypedDecoder | null {
    if (record.source === 'stellar-asset') return new ContractTypedDecoder('stellar-asset', STELLAR_ASSET_SPEC_ENTRIES);
    if (record.source !== 'wasm' || record.entriesXdr.length === 0) return null;
    const entries = record.entriesXdr.map((e) => xdr.ScSpecEntry.fromXDR(e, 'base64'));
    return new ContractTypedDecoder('wasm', entries, record.wasmHash);
  }

  /** From one stored Wasm version (#157). `null` when that Wasm carries no readable spec. */
  static fromVersion(version: ContractSpecVersion): ContractTypedDecoder | null {
    if (version.entriesXdr.length === 0) return null;
    const entries = version.entriesXdr.map((e) => xdr.ScSpecEntry.fromXDR(e, 'base64'));
    return new ContractTypedDecoder('wasm', entries, version.wasmHash);
  }

  /** How many SEP-48 events this spec declares. Zero means nothing can ever match. */
  get eventCount(): number {
    return this.#events.length;
  }

  /** Declared event names, in declaration order, without duplicates. */
  eventNames(): string[] {
    return [...new Set(this.#events.map((e) => e.name.toString()))];
  }

  /**
   * The typed view of one stored event, or `null` when no declared event
   * matches it. Never throws: a spec is third-party data and an event is
   * whatever the contract chose to emit, so a mismatch is a normal outcome.
   */
  decode(event: Pick<LensEvent, 'topicsXdr' | 'valueXdr'>): TypedEvent | null {
    if (this.#events.length === 0) return null;
    let parsed: ReturnType<contract.Spec['parseEvent']>;
    try {
      parsed = this.#spec.parseEvent(event.topicsXdr, event.valueXdr);
    } catch {
      return null;
    }
    if (!parsed) return null;

    // parseEvent reports the name and values but not which declaration
    // matched. Same-named declarations (transfer vs. muxed transfer) differ
    // in their params, so the declaration is the first one with that name
    // that declares every key parseEvent returned.
    const keys = Object.keys(parsed.data);
    const declared = this.#events.find(
      (e) =>
        e.name.toString() === parsed.name &&
        keys.every((k) => e.params.some((p) => p.name.toString() === k)),
    );

    const fields: TypedField[] = [];
    for (const param of declared?.params ?? []) {
      const name = param.name.toString();
      if (!(name in parsed.data)) continue;
      fields.push({
        name,
        type: typeName(param.type),
        location:
          param.location.value === xdr.ScSpecEventParamLocationV0.scSpecEventParamLocationTopicList.value
            ? 'topic'
            : 'data',
        value: toJsonSafe(parsed.data[name]),
      });
    }
    return {
      name: parsed.name,
      source: this.source,
      ...(this.wasmHash !== undefined ? { wasmHash: this.wasmHash } : {}),
      fields,
    };
  }
}

/**
 * Every spec a contract has had, resolved by ledger (#157).
 *
 * A contract upgraded to new Wasm can rename an event's fields, retype them,
 * or drop the event altogether, so reading an old event with the new spec
 * gives wrong names or no typed view at all. A timeline holds one decoder per
 * stored Wasm version and picks the one that was live at the event's ledger.
 *
 * With no versions stored — a Stellar Asset Contract, or a record written
 * without a Wasm hash — it falls back to the contract's current record, which
 * is exactly how decoding worked before versions existed.
 */
export class ContractSpecTimeline {
  readonly #current: ContractTypedDecoder | null;
  /** Ascending by `fromLedger`. */
  readonly #versions: { fromLedger: number; decoder: ContractTypedDecoder | null }[];

  private constructor(
    current: ContractTypedDecoder | null,
    versions: { fromLedger: number; decoder: ContractTypedDecoder | null }[],
  ) {
    this.#current = current;
    this.#versions = versions;
  }

  /** A timeline that decodes nothing. */
  static readonly empty: ContractSpecTimeline = new ContractSpecTimeline(null, []);

  /**
   * Build from what the store holds. Never throws: stored entries that no
   * longer parse are reported through `onInvalid` and that version decodes
   * nothing, so one bad spec cannot fail a request or an insert.
   */
  static build(
    current: ContractSpecRecord | null,
    versions: readonly ContractSpecVersion[],
    onInvalid: (error: unknown, wasmHash: string | undefined) => void = () => {},
  ): ContractSpecTimeline {
    const parse = <T>(build: () => T | null, wasmHash: string | undefined): T | null => {
      try {
        return build();
      } catch (error) {
        onInvalid(error, wasmHash);
        return null;
      }
    };
    const sorted = [...versions].sort((a, b) => a.fromLedger - b.fromLedger);
    // A shared Wasm is parsed once, however many versions point at it.
    const byHash = new Map<string, ContractTypedDecoder | null>();
    return new ContractSpecTimeline(
      // The current record only matters when there are no versions to go by.
      sorted.length === 0 && current ? parse(() => ContractTypedDecoder.fromRecord(current), current.wasmHash) : null,
      sorted.map((version) => {
        if (!byHash.has(version.wasmHash)) {
          byHash.set(version.wasmHash, parse(() => ContractTypedDecoder.fromVersion(version), version.wasmHash));
        }
        return { fromLedger: version.fromLedger, decoder: byHash.get(version.wasmHash) ?? null };
      }),
    );
  }

  /**
   * The decoder for an event at `ledger`: the last version that started at or
   * before it. An event older than the first recorded version is read with
   * that first version — the oldest spec known for the contract.
   */
  at(ledger: number): ContractTypedDecoder | null {
    const versions = this.#versions;
    if (versions.length === 0) return this.#current;
    let lo = 0;
    let hi = versions.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (versions[mid]!.fromLedger <= ledger) lo = mid;
      else hi = mid - 1;
    }
    return versions[lo]!.decoder;
  }

  /** Whether any version can decode anything; when not, there is nothing to index. */
  hasDecoder(): boolean {
    return this.#current !== null || this.#versions.some((v) => v.decoder !== null);
  }

  /** The newest decoder: what a contract's events decode with from now on. */
  latest(): ContractTypedDecoder | null {
    return this.#versions.length === 0 ? this.#current : (this.#versions.at(-1)?.decoder ?? null);
  }

  /** The typed view of `event`, read with the spec that was live at its ledger. */
  decode(event: Pick<LensEvent, 'ledger' | 'topicsXdr' | 'valueXdr'>): TypedEvent | null {
    return this.at(event.ledger)?.decode(event) ?? null;
  }
}

/**
 * The Wasm hash an `executable_update` system event switched its contract to,
 * or `null` when the event is anything else (#157).
 *
 * Since protocol 23 the host emits this event on every upgrade, with topics
 * `[executable_update, old executable, new executable]`. The executable is
 * walked rather than matched on one exact shape: the new Wasm's hash is the
 * only 32-byte value it carries, and a switch to a non-Wasm executable carries
 * none.
 */
export function executableUpdateWasmHash(event: Pick<LensEvent, 'type' | 'topicsXdr'>): string | null {
  if (event.type !== 'system' || event.topicsXdr.length < 3) return null;
  try {
    const name = xdr.ScVal.fromXDR(event.topicsXdr[0]!, 'base64');
    if (scValTypeName(name) !== 'symbol' || scValToNative(name) !== 'executable_update') return null;
    return findHash(xdr.ScVal.fromXDR(event.topicsXdr[2]!, 'base64'));
  } catch {
    return null;
  }
}

// stellar-sdk v17 hands back concrete arm classes with no `.switch()`, so the
// walk dispatches on the arm name the same way decode.ts does.
function findHash(value: xdr.ScVal): string | null {
  switch (scValTypeName(value)) {
    case 'bytes': {
      const bytes = scValToNative(value) as Uint8Array;
      return bytes.length === 32 ? Buffer.from(bytes).toString('hex') : null;
    }
    case 'vec':
      for (const item of ((value as xdr.ScValVec).value as xdr.ScVal[] | null | undefined) ?? []) {
        const hash = findHash(item);
        if (hash) return hash;
      }
      return null;
    case 'map':
      for (const entry of ((value as xdr.ScValMap).value as xdr.ScMapEntry[] | null | undefined) ?? []) {
        const hash = findHash(entry.val);
        if (hash) return hash;
      }
      return null;
    default:
      return null;
  }
}

/**
 * Render a spec type the way a Rust contract author wrote it: `i128`,
 * `Address`, `Option<u64>`, `Vec<Address>`, `Map<Symbol, i128>`, `BytesN<32>`,
 * or a user-defined type's own name.
 */
export function typeName(type: xdr.ScSpecTypeDef): string {
  const t = type as unknown as { type: string; value?: unknown };
  const arm = t.type.replace(/^scSpecType/, '');
  const inner = t.value as Record<string, unknown> | undefined;
  switch (arm) {
    case 'Option':
      return `Option<${typeName(inner!['valueType'] as xdr.ScSpecTypeDef)}>`;
    case 'Result':
      return `Result<${typeName(inner!['okType'] as xdr.ScSpecTypeDef)}, ${typeName(inner!['errorType'] as xdr.ScSpecTypeDef)}>`;
    case 'Vec':
      return `Vec<${typeName(inner!['elementType'] as xdr.ScSpecTypeDef)}>`;
    case 'Map':
      return `Map<${typeName(inner!['keyType'] as xdr.ScSpecTypeDef)}, ${typeName(inner!['valueType'] as xdr.ScSpecTypeDef)}>`;
    case 'Tuple':
      return `(${(inner!['valueTypes'] as xdr.ScSpecTypeDef[]).map(typeName).join(', ')})`;
    case 'BytesN':
      return `BytesN<${String(inner!['n'])}>`;
    case 'Udt':
      return String(inner!['name']);
    case 'Address':
    case 'MuxedAddress':
    case 'String':
    case 'Symbol':
    case 'Bytes':
    case 'Timepoint':
    case 'Duration':
    case 'Error':
    case 'Val':
      return arm;
    case 'Void':
      return '()';
    default:
      // Bool, U32, I128, … — Rust spells the primitives lower-case.
      return arm.toLowerCase();
  }
}

/**
 * Read a spec out of contract Wasm: the `contractspecv0` custom section,
 * returned as base64 XDR entries ready to store.
 * @throws when the bytes are not Wasm or carry no spec section.
 */
export function specEntriesFromWasm(wasm: Uint8Array): string[] {
  const spec = contract.Spec.fromWasm(wasm);
  return spec.entries.map((e) => e.toXDR('base64'));
}

/**
 * Per-process cache of parsed specs, keyed by contract id.
 *
 * Entries expire so a spec the indexer fetches after the API started — or a
 * `lens spec` refresh — is picked up without a restart. A miss (no record) is
 * cached too, for the same TTL: most contracts never have a spec, and asking
 * the store again for every row of every page would cost more than the decode.
 *
 * With `loadVersions` (#157), each contract's whole spec history is cached and
 * every event is decoded with the version live at its ledger. Without it, the
 * current record decodes everything, as before versions existed.
 */
export class SpecCache {
  readonly #load: (contractId: string) => Promise<ContractSpecRecord | null>;
  readonly #loadVersions: (contractId: string) => Promise<ContractSpecVersion[]>;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, { at: number; timeline: Promise<ContractSpecTimeline> }>();

  constructor(
    load: (contractId: string) => Promise<ContractSpecRecord | null>,
    options: {
      ttlMs?: number;
      now?: () => number;
      loadVersions?: (contractId: string) => Promise<ContractSpecVersion[]>;
    } = {},
  ) {
    this.#load = load;
    this.#loadVersions = options.loadVersions ?? (async () => []);
    this.#ttlMs = options.ttlMs ?? 60_000;
    this.#now = options.now ?? Date.now;
  }

  /** Every spec version the contract has had, ready to pick one by ledger. */
  timeline(contractId: string): Promise<ContractSpecTimeline> {
    const hit = this.#entries.get(contractId);
    if (hit && this.#now() - hit.at < this.#ttlMs) return hit.timeline;
    const timeline = Promise.all([
      this.#load(contractId).catch(() => null),
      this.#loadVersions(contractId).catch(() => []),
    ]).then(
      // Stored entries that no longer parse decode nothing (build never
      // throws): show the generic view rather than failing the request.
      ([record, versions]) => ContractSpecTimeline.build(record, versions),
      () => ContractSpecTimeline.empty,
    );
    this.#entries.set(contractId, { at: this.#now(), timeline });
    return timeline;
  }

  /** The decoder for the contract's current spec: its newest version. */
  async get(contractId: string): Promise<ContractTypedDecoder | null> {
    return (await this.timeline(contractId)).latest();
  }

  /**
   * Attach a typed view to every event whose contract has a matching spec,
   * each read with the spec that was live at the event's ledger.
   */
  async annotate<E extends LensEvent>(events: E[]): Promise<(E & { typed?: TypedEvent })[]> {
    const timelines = new Map<string, ContractSpecTimeline>();
    for (const id of new Set(events.map((e) => e.contractId))) timelines.set(id, await this.timeline(id));
    return events.map((event) => {
      const typed = timelines.get(event.contractId)?.decode(event);
      return typed ? { ...event, typed } : event;
    });
  }

  clear(contractId?: string): void {
    if (contractId === undefined) this.#entries.clear();
    else this.#entries.delete(contractId);
  }
}
