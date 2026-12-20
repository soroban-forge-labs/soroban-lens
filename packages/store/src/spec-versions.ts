import type { ContractSpecRecord, ContractSpecVersion } from './types.js';

/**
 * The storage-independent half of per-Wasm spec versions (#157): deciding
 * where a saved spec starts in a contract's history. Both stores run the same
 * rules, so a contract's history means the same thing on SQLite and Postgres.
 */

/** One row of a contract's history, as the stores read it back. */
export interface StoredSpecVersion {
  fromLedger: number;
  wasmHash: string;
}

/** A record that belongs in the per-Wasm history: one with a Wasm hash. */
export function isVersionedSpec(record: ContractSpecRecord): record is ContractSpecRecord & { wasmHash: string } {
  return typeof record.wasmHash === 'string' && record.wasmHash !== '' && record.source !== 'stellar-asset';
}

/** The version live at `ledger`, or the first one when `ledger` predates them all. */
export function versionLiveAt<V extends StoredSpecVersion>(versions: readonly V[], ledger: number): V | undefined {
  let live = versions[0];
  for (const version of versions) {
    if (version.fromLedger > ledger) break;
    live = version;
  }
  return live;
}

/**
 * Where a saved Wasm starts in the contract's history (`versions`, ascending):
 *
 * - a ledger number — insert a version there;
 * - `'unchanged'` — the Wasm is already the one live there, nothing to add;
 * - `'upgrade'` — the contract moved to new Wasm at an unknown ledger, which
 *   the store resolves with `upgradeStartLedger`.
 */
export function planSpecVersion(
  versions: readonly StoredSpecVersion[],
  wasmHash: string,
  fromLedger: number | undefined,
): number | 'unchanged' | 'upgrade' {
  if (fromLedger !== undefined) {
    if (!Number.isSafeInteger(fromLedger) || fromLedger < 0) {
      throw new Error(`fromLedger must be a non-negative integer, got ${fromLedger}`);
    }
    return versions.length > 0 && versionLiveAt(versions, fromLedger)?.wasmHash === wasmHash ? 'unchanged' : fromLedger;
  }
  const latest = versions.at(-1);
  if (!latest) return 0;
  return latest.wasmHash === wasmHash ? 'unchanged' : 'upgrade';
}

/**
 * The first ledger of an upgrade whose ledger the caller did not give: the
 * stored `executable_update` event's, if there is one, else the ledger after
 * the contract's newest stored event. Never at or before the current version's
 * start, which would rewrite history rather than extend it.
 */
export function upgradeStartLedger(
  versions: readonly StoredSpecVersion[],
  upgradeEventLedger: number | null,
  lastEventLedger: number | null,
): number {
  const floor = (versions.at(-1)?.fromLedger ?? -1) + 1;
  const guess = upgradeEventLedger ?? (lastEventLedger === null ? floor : lastEventLedger + 1);
  return Math.max(floor, guess);
}

/**
 * Versions made redundant by an insert: any that runs the same Wasm as the
 * one before it. Returned as the `fromLedger`s to delete.
 */
export function redundantSpecVersions(versions: readonly StoredSpecVersion[]): number[] {
  const redundant: number[] = [];
  for (let i = 1; i < versions.length; i++) {
    if (versions[i]!.wasmHash === versions[i - 1]!.wasmHash) redundant.push(versions[i]!.fromLedger);
  }
  return redundant;
}

/** Map a stored row to the public shape. */
export function specVersionFromRow(row: {
  contract_id: unknown;
  from_ledger: unknown;
  wasm_hash: unknown;
  entries_xdr: unknown;
  event_count: unknown;
  fetched_at: unknown;
}): ContractSpecVersion {
  return {
    contractId: String(row.contract_id),
    wasmHash: String(row.wasm_hash),
    fromLedger: Number(row.from_ledger),
    entriesXdr: JSON.parse(String(row.entries_xdr)) as string[],
    eventCount: Number(row.event_count),
    fetchedAt: String(row.fetched_at),
  };
}
