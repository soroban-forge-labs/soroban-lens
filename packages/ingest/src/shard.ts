/**
 * Contract sharding across indexer processes (#365).
 *
 * `--shard N/M` keeps only the contracts whose stable hash mod M equals N, so
 * M processes started with 0/M … (M-1)/M cover every contract exactly once.
 * The hash is FNV-1a 32-bit, the same one the CLI indexer uses, so both
 * entry points assign a contract to the same shard.
 */

/** A zero-based shard index and the total number of shards. */
export interface Shard {
  index: number;
  count: number;
}

export class InvalidShardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidShardError';
  }
}

/** FNV-1a 32-bit hash of a contract id: stable across processes and platforms. */
export function streamHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Parse `N/M` into a shard; throws InvalidShardError with a usable message. */
export function parseShard(value: string): Shard {
  const match = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(value);
  if (!match) throw new InvalidShardError(`invalid shard "${value}": expected N/M (e.g. 0/4)`);
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (count < 1) throw new InvalidShardError(`invalid shard "${value}": M must be at least 1`);
  if (index >= count) {
    throw new InvalidShardError(`invalid shard "${value}": N must be between 0 and ${count - 1}`);
  }
  return { index, count };
}

/** The shard index a contract belongs to out of `count` shards. */
export function shardFor(contractId: string, count: number): number {
  return streamHash(contractId) % count;
}

/** Alias kept for the public API. */
export const assignShard = shardFor;

/** Keep only the contracts that belong to `shard`. */
export function filterByShard(contractIds: readonly string[], shard: Shard): string[] {
  return contractIds.filter((id) => shardFor(id, shard.count) === shard.index);
}

/** Keep only the streams (anything with a `contractId`) that belong to `shard`. */
export function filterStreamsForShard<T extends { contractId: string }>(streams: readonly T[], shard: Shard): T[] {
  return streams.filter((s) => shardFor(s.contractId, shard.count) === shard.index);
}
