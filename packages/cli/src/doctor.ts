import { access, constants, mkdir, rm, writeFile, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { FailoverRpcClient, StellarArchiveSource, isContractId, describeClockSkew, CONTRACT_ID_HINT } from '@soroban-lens/ingest';
import { SqliteEventStore, LATEST_SCHEMA_VERSION } from '@soroban-lens/store';
import type { IngestGapRecord } from '@soroban-lens/store';
import { redactHeaders, type LensConfig } from './config.js';

export type CheckStatus = 'pass' | 'warn' | 'fail';

export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
  /** What to actually do about it. Present whenever status is not "pass". */
  fix?: string;
}

/**
 * Minimum Node version.
 *
 * `node:sqlite` was added in 22.5 behind `--experimental-sqlite`, and the flag
 * was dropped in **22.13**. Anything earlier throws ERR_UNKNOWN_BUILTIN_MODULE
 * on import, so 22.13 is the real floor rather than "22.x".
 */
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 13;

/**
 * Preflight checks, run before anyone waits on a silent failure.
 *
 * Every check answers a question a newcomer would otherwise have to debug from
 * source: is my Node new enough, can I reach the RPC, is my contract id valid,
 * can I actually write to the database file.
 */
export async function runDoctor(config: LensConfig): Promise<CheckResult[]> {
  const checks = await Promise.all([
    checkNodeVersion(),
    checkDataDirWritable(config.dataDir),
    checkDiskSpace(config.dataDir),
    checkDatabase(config.dbPath),
    checkRpc(config),
    checkNetworkPassphrase(config),
    checkClockSkew(config),
    checkArchive(config),
  ]);
  // After the database check rather than beside it: both open the file, and
  // the first open may still be migrating it.
  const gaps = await checkIngestGaps(config.dbPath, config.archiveUrl);
  return [...checks, gaps, checkContractIds(config.contractIds), checkRpcHeaders(config.rpcHeaders)];
}

/** Most gaps listed in one report line; the rest are counted. */
const MAX_GAPS_LISTED = 5;

/**
 * Ledgers a stream skipped because the RPC node had already dropped them
 * (#345). The indexer logs a gap once, when it happens; this is where an
 * operator finds it days later.
 */
async function checkIngestGaps(dbPath: string, archiveUrl: string | undefined): Promise<CheckResult> {
  let gaps: IngestGapRecord[];
  try {
    const store = new SqliteEventStore({ path: dbPath });
    try {
      gaps = await store.listIngestGaps();
    } finally {
      await store.close();
    }
  } catch (error) {
    // The Database check above reports why the file cannot be opened.
    return { name: 'Ingestion gaps', status: 'warn', detail: `could not read gaps: ${message(error)}` };
  }
  if (gaps.length === 0) return { name: 'Ingestion gaps', status: 'pass', detail: 'none recorded' };

  const open = gaps.filter((g) => !g.backfilled);
  const describe = (list: IngestGapRecord[]) => {
    const shown = list.slice(0, MAX_GAPS_LISTED).map((g) =>
      `ledgers ${g.fromLedger}..${g.toLedger} (${g.toLedger - g.fromLedger + 1} ledgers) on ${g.contractId}`,
    );
    const more = list.length - shown.length;
    return shown.join('; ') + (more > 0 ? `; and ${more} more` : '');
  };
  const backfilled = gaps.length - open.length;
  if (open.length === 0) {
    return {
      name: 'Ingestion gaps',
      status: 'pass',
      detail: `${backfilled} backfilled from the archive: ${describe(gaps)}`,
    };
  }
  return {
    name: 'Ingestion gaps',
    status: 'warn',
    detail:
      `${open.length} open: ${describe(open)}` + (backfilled > 0 ? ` (${backfilled} more backfilled)` : ''),
    fix: archiveUrl
      ? 'The archive backfill for these failed; see the indexer log. Events in these ledgers are missing from the database.'
      : 'The RPC node had dropped these ledgers before the indexer read them, so their events are missing. ' +
        'Set LENS_ARCHIVE_URL to backfill future gaps, or run the indexer more often than the node\'s retention window (about 7 days on public nodes).',
  };
}

function checkNodeVersion(): CheckResult {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  const ok = major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
  return {
    name: 'Node.js version',
    status: ok ? 'pass' : 'fail',
    detail: `v${process.versions.node}`,
    ...(ok
      ? {}
      : {
          fix: `soroban-lens needs Node >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} for the built-in node:sqlite module. Upgrade Node, or use the Docker path.`,
        }),
  };
}

async function checkDataDirWritable(dataDir: string): Promise<CheckResult> {
  const probe = join(dataDir, `.lens-write-probe-${process.pid}`);
  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(probe, 'probe');
    await rm(probe, { force: true });
    return { name: 'Data directory', status: 'pass', detail: `${dataDir} is writable` };
  } catch (error) {
    return {
      name: 'Data directory',
      status: 'fail',
      detail: `${dataDir}: ${message(error)}`,
      fix: 'Create the directory and make it writable by this user. In Docker this usually means a volume mounted read-only, or a uid mismatch on a bind mount.',
    };
  }
}

async function checkDiskSpace(dataDir: string): Promise<CheckResult> {
  try {
    await mkdir(dataDir, { recursive: true });
    if (typeof statfs === 'function') {
      const stat = await statfs(dataDir);
      const freeBytes = Number(BigInt(stat.bfree) * BigInt(stat.bsize));
      const freeGb = (freeBytes / (1024 * 1024 * 1024)).toFixed(1);

      if (freeBytes < 100 * 1024 * 1024) {
        return {
          name: 'Disk space',
          status: 'fail',
          detail: `${freeGb} GB available in ${dataDir}`,
          fix: 'Critically low disk space (<100MB). Free up storage before running the indexer to prevent database corruption.',
        };
      }
      if (freeBytes < 1024 * 1024 * 1024) {
        return {
          name: 'Disk space',
          status: 'warn',
          detail: `${freeGb} GB available in ${dataDir}`,
          fix: 'Low disk space (<1GB). Ensure enough capacity for the SQLite ledger database to grow.',
        };
      }
      return {
        name: 'Disk space',
        status: 'pass',
        detail: `${freeGb} GB available in ${dataDir}`,
      };
    }
    return { name: 'Disk space', status: 'pass', detail: 'statfs unavailable' };
  } catch (error) {
    return {
      name: 'Disk space',
      status: 'warn',
      detail: `Unable to inspect disk space: ${message(error)}`,
    };
  }
}


async function checkDatabase(dbPath: string): Promise<CheckResult> {
  try {
    await mkdir(dirname(dbPath), { recursive: true });
    const store = new SqliteEventStore({ path: dbPath });
    // writeProbe, not healthCheck: doctor's whole job is catching a database
    // that reads fine but cannot be written to before the indexer starts.
    const health = await store.writeProbe();
    const stats = await store.getStats();
    await store.close();

    if (!health.ok) {
      return {
        name: 'Database',
        status: 'fail',
        detail: health.detail,
        fix: `Expected schema v${LATEST_SCHEMA_VERSION}. Delete ${dbPath} to rebuild from scratch, or run the migration.`,
      };
    }
    return {
      name: 'Database',
      status: 'pass',
      detail: `${dbPath}: ${health.detail}, ledgers ${stats.minLedger ?? '-'}..${stats.maxLedger ?? '-'}`,
    };
  } catch (error) {
    return {
      name: 'Database',
      status: 'fail',
      detail: `${dbPath}: ${message(error)}`,
      fix: 'Check the path is writable and is not on a filesystem without file locking (some network mounts break SQLite).',
    };
  }
}

async function checkRpc(config: LensConfig): Promise<CheckResult> {
  const client = new FailoverRpcClient({
    rpcUrls: config.rpcUrls,
    // Headers are part of what makes the endpoint reachable, so doctor has to
    // use them or it would report a 401 the real indexer would never hit.
    ...(Object.keys(config.rpcHeaders).length > 0 ? { headers: config.rpcHeaders } : {}),
    // One quick attempt: doctor reports a problem, it does not wait one out.
    retry: { attempts: 1 },
    timeoutSeconds: 10,
  });
  try {
    const health = await client.health();
    const windowLedgers = health.latestLedger - health.oldestLedger;
    const approxDays = Math.round((windowLedgers * 5) / 86_400);
    return {
      name: 'Soroban RPC',
      status: 'pass',
      detail:
        `${config.network.name} ${config.network.rpcUrl} — ${health.status}, ` +
        `ledger ${health.latestLedger}, retains ${windowLedgers} ledgers (~${approxDays}d)`,
    };
  } catch (error) {
    return {
      name: 'Soroban RPC',
      status: 'fail',
      detail: `${config.network.rpcUrl}: ${message(error)}`,
      fix:
        config.network.name === 'mainnet'
          ? 'There is no free public mainnet RPC with useful retention. Set LENS_RPC_URL to your own node or a provider.'
          : 'Check network access and that LENS_RPC_URL is correct. The public testnet endpoint is https://soroban-testnet.stellar.org.',
    };
  }
}

/**
 * Confirm the RPC node is on the network `--network` / `LENS_NETWORK` selected (#139).
 *
 * The indexer's own startup check covers this after the fact, but doctor is
 * where an operator finds out *before* they run `lens index`. A testnet node
 * behind `--network mainnet` looks healthy from every other angle; only
 * `getNetwork` reveals the passphrase mismatch, and only this check surfaces
 * it as a first-class diagnostic.
 *
 * A transient `getNetwork` failure is a warning, not a failure: the Soroban
 * RPC check above already reports an unreachable endpoint, and a second red X
 * for the same root cause adds noise without adding information.
 */
async function checkNetworkPassphrase(config: LensConfig): Promise<CheckResult> {
  const expected = config.network.networkPassphrase;
  const client = new FailoverRpcClient({
    rpcUrls: config.rpcUrls,
    ...(Object.keys(config.rpcHeaders).length > 0 ? { headers: config.rpcHeaders } : {}),
    retry: { attempts: 1 },
    timeoutSeconds: 10,
  });
  try {
    const { passphrase } = await client.getNetwork();
    if (passphrase === expected) {
      return {
        name: 'Network passphrase',
        status: 'pass',
        detail: `RPC reports "${expected}" for ${config.network.name}`,
      };
    }
    return {
      name: 'Network passphrase',
      status: 'fail',
      detail:
        `RPC reports "${passphrase}", but network "${config.network.name}" expects "${expected}"`,
      fix:
        `The RPC URL points at a node on a different network than --network / LENS_NETWORK. ` +
        `Either change --network to the network the node is actually on, or change --rpc-url / ` +
        `LENS_RPC_URL to a "${config.network.name}" node.`,
    };
  } catch (error) {
    return {
      name: 'Network passphrase',
      status: 'warn',
      detail: `could not verify passphrase: ${message(error)}`,
      fix:
        'The Soroban RPC check above covers reachability; this check would confirm that the node is on the network you selected. ' +
        'Re-run `lens doctor` once the RPC endpoint is reachable.',
    };
  }
}

/**
 * Local clock versus the network's latest ledger close time (#18).
 *
 * A warning, not a failure: the indexer still runs, but every time-based query
 * is then built on timestamps that do not mean what they appear to — which is
 * exactly the silent wrong answer this check exists to surface.
 */
async function checkClockSkew(config: LensConfig): Promise<CheckResult> {
  const client = new FailoverRpcClient({
    rpcUrls: config.rpcUrls,
    ...(Object.keys(config.rpcHeaders).length > 0 ? { headers: config.rpcHeaders } : {}),
    timeoutSeconds: 10,
  });
  try {
    const skew = await client.clockSkew({ thresholdSeconds: config.clockSkewThresholdSeconds });
    if (!skew.exceedsThreshold) {
      return {
        name: 'Clock skew',
        status: 'pass',
        detail: `${skew.skewSeconds}s versus ledger ${skew.latestLedger} (threshold ${skew.thresholdSeconds}s)`,
      };
    }
    return {
      name: 'Clock skew',
      status: 'warn',
      detail: describeClockSkew(skew),
      fix:
        `More than ${skew.thresholdSeconds}s of skew. Time-based queries (fromTime/toTime) use the ledger close time, ` +
        'so a wrong local clock makes them misleading. Sync this machine with NTP (chrony, systemd-timesyncd, or the ' +
        'host\'s clock in a container); if the clock is right, the RPC node may be lagging the network. ' +
        'Raise LENS_CLOCK_SKEW_THRESHOLD_SECONDS to silence this.',
    };
  } catch (error) {
    return {
      name: 'Clock skew',
      status: 'warn',
      detail: `could not read the latest ledger's close time: ${message(error)}`,
      fix: 'Skew could not be measured. If the Soroban RPC check above passes, check that the node supports getLatestLedger.',
    };
  }
}

/**
 * Report which RPC headers are configured, by name only.
 *
 * Confirming a header is being sent is the whole debugging value; the value
 * itself is a provider API key, and doctor output is the single most likely
 * thing to end up pasted into an issue.
 */
async function checkArchive(config: LensConfig): Promise<CheckResult> {
  if (!config.archiveUrl) return { name: 'History archive', status: 'warn', detail: 'not configured', fix: 'Set LENS_ARCHIVE_URL to backfill ledgers older than RPC retention.' };
  try {
    const range = await new StellarArchiveSource({ archiveUrl: config.archiveUrl }).range();
    return { name: 'History archive', status: 'pass', detail: `${config.archiveUrl} covers ledgers ${range.fromLedger}..${range.toLedger}` };
  } catch (error) {
    return { name: 'History archive', status: 'fail', detail: `${config.archiveUrl}: ${message(error)}`, fix: 'Check the archive root and that .well-known/stellar-history.json is reachable.' };
  }
}
function checkRpcHeaders(headers: Record<string, string>): CheckResult {
  const names = Object.keys(headers);
  return {
    name: 'RPC headers',
    status: 'pass',
    detail: names.length === 0 ? 'none configured' : redactHeaders(headers),
  };
}

/** Contract ids are StrKeys with the correct prefix, shape and checksum. */

function checkContractIds(contractIds: string[]): CheckResult {
  if (contractIds.length === 0) {
    return {
      name: 'Contract IDs',
      status: 'warn',
      detail: 'none configured — the indexer will watch every contract on the network',
      fix: 'Set LENS_CONTRACT_IDS to narrow it down. On a busy network, watching everything fills the database fast.',
    };
  }

  const invalid = contractIds.filter((id) => !isContractId(id));
  if (invalid.length > 0) {
    return {
      name: 'Contract IDs',
      status: 'fail',
      detail: `not contract StrKeys: ${invalid.join(', ')}`,
      fix: CONTRACT_ID_HINT,
    };
  }

  const tooMany = contractIds.length > 5;
  return {
    name: 'Contract IDs',
    status: 'pass',
    detail:
      `${contractIds.length} configured` +
      (tooMany ? ' (split across multiple RPC filters, 5 per filter)' : ''),
  };
}

/** Render results as a human-readable report. Returns the process exit code. */
export function formatReport(results: CheckResult[]): { text: string; exitCode: number } {
  const icon: Record<CheckStatus, string> = { pass: '✔', warn: '!', fail: '✘' };
  const lines = ['', 'lens doctor', ''];

  for (const r of results) {
    lines.push(`  ${icon[r.status]}  ${r.name.padEnd(20)} ${r.detail}`);
    if (r.fix) lines.push(`     ↳ ${r.fix}`);
  }

  const failed = results.filter((r) => r.status === 'fail').length;
  const warned = results.filter((r) => r.status === 'warn').length;

  lines.push('');
  lines.push(
    failed > 0
      ? `  ${failed} check(s) failed. Fix the above, then run lens doctor again.`
      : warned > 0
        ? `  All checks passed, with ${warned} warning(s).`
        : '  All checks passed. Run `lens index` to start indexing.',
  );
  lines.push('');

  return { text: lines.join('\n'), exitCode: failed > 0 ? 1 : 0 };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}