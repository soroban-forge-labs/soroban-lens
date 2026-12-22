import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { scValToNative, xdr } from '@stellar/stellar-sdk';
import { isContractId } from './contract-id.js';
import { encodeTopicSegment } from './topics.js';
import type { RawEvent } from './types.js';

/**
 * A factory contract to follow (#355): when it emits `topic`, the contract
 * address in `field` is a newly deployed child, and the poller starts a
 * stream for that child from the ledger the event is in.
 */
export interface FactoryConfig {
  /** The factory's contract id. It must be indexed itself for its events to be seen. */
  contractId: string;
  /**
   * The event's first topic segment, in the same forms `--topic` accepts
   * (`sym:pair_created`, `str:…`, or base64 XDR). Stored encoded.
   */
  topic: string;
  /**
   * Where the child's address is: `value` (the event value is the address),
   * `topic[N]` (topic segment N, counting from 0), or the name of a key in
   * the event value when it is a map.
   */
  field: string;
}

/** A contract a factory deployed, as remembered across restarts. */
export interface FactoryChild {
  contractId: string;
  factoryId: string;
  /** Ledger of the announcing event: the child's stream starts here. */
  ledger: number;
  eventId: string;
}

/** Where discovered children are kept so a restart still follows them. */
export interface FactoryChildStore {
  list(): Promise<FactoryChild[]>;
  add(child: FactoryChild): Promise<void>;
}

export class MemoryFactoryChildStore implements FactoryChildStore {
  readonly #children = new Map<string, FactoryChild>();
  async list(): Promise<FactoryChild[]> {
    return [...this.#children.values()];
  }
  async add(child: FactoryChild): Promise<void> {
    if (!this.#children.has(child.contractId)) this.#children.set(child.contractId, child);
  }
}

/**
 * Children in one JSON file, rewritten atomically (temp file, then rename)
 * so a crash mid-write never leaves a half-written list behind.
 */
export class FileFactoryChildStore implements FactoryChildStore {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  async list(): Promise<FactoryChild[]> {
    let raw: string;
    try {
      raw = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const parsed = JSON.parse(raw) as { children?: FactoryChild[] };
    return Array.isArray(parsed.children) ? parsed.children : [];
  }
  async add(child: FactoryChild): Promise<void> {
    const children = await this.list();
    if (children.some((c) => c.contractId === child.contractId)) return;
    children.push(child);
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ version: 1, children }, null, 2)}\n`, 'utf8');
    await rename(tmp, this.path);
  }
}

export class FactorySpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FactorySpecError';
  }
}

/**
 * Parse `<factory contract id>:<topic>:<field>`, e.g.
 * `CABC…:sym:pair_created:pair`. The topic may itself contain colons
 * (`sym:…`), so the contract id is everything before the first colon and the
 * field everything after the last.
 */
export function parseFactorySpec(spec: string): FactoryConfig {
  const first = spec.indexOf(':');
  const last = spec.lastIndexOf(':');
  if (first < 0 || last <= first) {
    throw new FactorySpecError(
      `factory "${spec}" must be <contract id>:<topic>:<field>, e.g. CABC…:sym:pair_created:pair`,
    );
  }
  const contractId = spec.slice(0, first).trim();
  const topic = spec.slice(first + 1, last).trim();
  const field = spec.slice(last + 1).trim();
  if (!isContractId(contractId)) throw new FactorySpecError(`factory "${spec}": "${contractId}" is not a contract id`);
  if (!topic || topic === '*') throw new FactorySpecError(`factory "${spec}": the topic must name the announcing event`);
  if (!field) throw new FactorySpecError(`factory "${spec}": the field holding the child address is missing`);
  if (/^topic\[/.test(field) && !/^topic\[\d+\]$/.test(field)) {
    throw new FactorySpecError(`factory "${spec}": "${field}" must be topic[N] with N a number`);
  }
  return { contractId, topic: encodeTopicSegment(topic), field };
}

/** Parse a comma-separated list of factory specs (`LENS_FACTORIES`). */
export function parseFactorySpecs(raw: string | undefined): FactoryConfig[] {
  return (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean).map(parseFactorySpec);
}

/**
 * The child contract an event announces, if it is the factory's
 * announcement and the field holds a contract address. Anything else,
 * including an announcement whose field is missing or not a contract,
 * returns undefined: a malformed event must not stop indexing.
 */
export function childFromEvent(event: RawEvent, factory: FactoryConfig): string | undefined {
  if (event.contractId !== factory.contractId || event.topic[0] !== factory.topic) return undefined;
  try {
    // v17 ScVals are concrete arm classes with no `.switch()`; scValToNative
    // turns an address into its strkey and a symbol-keyed map into an object.
    const topicIndex = /^topic\[(\d+)\]$/.exec(factory.field);
    let native: unknown;
    if (topicIndex) {
      const segment = event.topic[Number(topicIndex[1])];
      if (segment === undefined) return undefined;
      native = scValToNative(xdr.ScVal.fromXDR(segment, 'base64'));
    } else {
      const value = scValToNative(xdr.ScVal.fromXDR(event.value, 'base64')) as unknown;
      native = factory.field === 'value'
        ? value
        : value !== null && typeof value === 'object' && !Array.isArray(value)
          ? (value as Record<string, unknown>)[factory.field]
          : undefined;
    }
    return typeof native === 'string' && isContractId(native) ? native : undefined;
  } catch {
    return undefined;
  }
}
