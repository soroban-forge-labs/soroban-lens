import { DatabaseSync } from 'node:sqlite';

/*
 * The admin audit log (#451): who did what to what, and when.
 *
 * The API opens the event store read-only on purpose. The audit log is the one
 * thing it writes, so it gets its own small connection that can only append to
 * and read `admin_audit_log`. That keeps the read-only guarantee for every
 * event table. The table comes from an ordinary migration (v13), which the
 * indexer or `lens migrate` applies as it does every other migration.
 */

/** One recorded admin action. */
export interface AdminAuditEntry {
  /** Monotonic; newer entries have larger ids. Also the page cursor. */
  id: number;
  /** ISO-8601 time the action was recorded. */
  at: string;
  /** Name of the API key that acted (never the key itself), or a fixed label such as `webhooks-token`. */
  keyName: string;
  /** What was done, e.g. `webhook.create`, `webhook.delete`. */
  action: string;
  /** What it was done to, e.g. a webhook id. */
  target: string;
  /** The request's `X-Request-Id`, to join the entry to the access log. */
  requestId: string | null;
}

export interface AdminAuditInput {
  keyName: string;
  action: string;
  target: string;
  requestId?: string | undefined;
  /** Defaults to now. */
  at?: string | undefined;
}

export interface AdminAuditQuery {
  /** 1..MAX_AUDIT_PAGE, default 50. */
  limit?: number | undefined;
  /** Only entries older than this id: pass the previous page's `nextCursor`. */
  before?: number | undefined;
  /** Only this action. */
  action?: string | undefined;
}

export interface AdminAuditPage {
  /** Newest first. */
  entries: AdminAuditEntry[];
  /** Pass back as `before` for the next (older) page; `null` on the last page. */
  nextCursor: number | null;
}

export interface AdminAuditLog {
  record(entry: AdminAuditInput): Promise<AdminAuditEntry>;
  list(query?: AdminAuditQuery): Promise<AdminAuditPage>;
  close(): Promise<void>;
}

export const MAX_AUDIT_PAGE = 500;
const DEFAULT_AUDIT_PAGE = 50;

function pageSize(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_AUDIT_PAGE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_AUDIT_PAGE) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_AUDIT_PAGE}, got ${limit}`);
  }
  return limit;
}

interface Row {
  id: number | bigint;
  at: string;
  key_name: string;
  action: string;
  target: string;
  request_id: string | null;
}

const toEntry = (r: Row): AdminAuditEntry => ({
  id: Number(r.id),
  at: r.at,
  keyName: r.key_name,
  action: r.action,
  target: r.target,
  requestId: r.request_id,
});

/** The audit log in the SQLite database the indexer writes. */
export class SqliteAdminAuditLog implements AdminAuditLog {
  readonly #db: DatabaseSync;

  /**
   * @param path the same database file the API reads events from. Its schema
   *   must be at v13 or later (run the indexer or `lens migrate` first).
   * @throws when the file has no `admin_audit_log` table.
   */
  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    // The indexer writes to the same file; wait for its lock rather than fail.
    this.#db.exec('PRAGMA busy_timeout = 5000');
    const table = this.#db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'admin_audit_log'")
      .get();
    if (!table) {
      this.#db.close();
      throw new Error(
        `${path} has no admin_audit_log table (schema v13). Run \`lens migrate\` or start the indexer once to apply it.`,
      );
    }
  }

  async record(input: AdminAuditInput): Promise<AdminAuditEntry> {
    const at = input.at ?? new Date().toISOString();
    const row = this.#db
      .prepare(
        `INSERT INTO admin_audit_log (at, key_name, action, target, request_id)
         VALUES (?, ?, ?, ?, ?)
         RETURNING id, at, key_name, action, target, request_id`,
      )
      .get(at, input.keyName, input.action, input.target, input.requestId ?? null) as unknown as Row;
    return toEntry(row);
  }

  async list(query: AdminAuditQuery = {}): Promise<AdminAuditPage> {
    const size = pageSize(query.limit);
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (query.before !== undefined) {
      where.push('id < ?');
      params.push(query.before);
    }
    if (query.action !== undefined) {
      where.push('action = ?');
      params.push(query.action);
    }
    const rows = this.#db
      .prepare(
        `SELECT id, at, key_name, action, target, request_id FROM admin_audit_log
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY id DESC LIMIT ?`,
      )
      .all(...params, size + 1) as unknown as Row[];
    const entries = rows.slice(0, size).map(toEntry);
    return { entries, nextCursor: rows.length > size ? (entries.at(-1)?.id ?? null) : null };
  }

  async close(): Promise<void> {
    if (this.#db.isOpen) this.#db.close();
  }
}

/** In-process audit log: the default when the API is not given a database-backed one (tests, embedding). */
export class MemoryAdminAuditLog implements AdminAuditLog {
  readonly #entries: AdminAuditEntry[] = [];
  #nextId = 1;

  async record(input: AdminAuditInput): Promise<AdminAuditEntry> {
    const entry: AdminAuditEntry = {
      id: this.#nextId++,
      at: input.at ?? new Date().toISOString(),
      keyName: input.keyName,
      action: input.action,
      target: input.target,
      requestId: input.requestId ?? null,
    };
    this.#entries.push(entry);
    return entry;
  }

  async list(query: AdminAuditQuery = {}): Promise<AdminAuditPage> {
    const size = pageSize(query.limit);
    const matching = this.#entries
      .filter((e) => (query.before === undefined || e.id < query.before) && (query.action === undefined || e.action === query.action))
      .reverse();
    const entries = matching.slice(0, size);
    return { entries, nextCursor: matching.length > size ? (entries.at(-1)?.id ?? null) : null };
  }

  async close(): Promise<void> {}
}
