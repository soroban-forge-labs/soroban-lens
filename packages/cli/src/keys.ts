import { SqliteApiKeyStore, SqliteEventStore, type StoredApiKey } from '@soroban-lens/store';

/*
 * `lens keys` (#453): API keys kept hashed in the database.
 *
 *   lens keys create <name> [--scope read|admin]   prints the key once
 *   lens keys list [--json]                        names, prefixes, scopes; never keys
 *   lens keys revoke <name|prefix>
 *   lens keys import                               hash every LENS_API_KEYS entry
 */

export interface KeysIo {
  out(text: string): void;
  err(text: string): void;
}

/** Parse `LENS_API_KEYS` the way the API does: `name:key:scope`, or a bare legacy `key` (admin). */
export function parseConfiguredKeys(raw: string): { name: string; key: string; scope: 'read' | 'admin' }[] {
  const used = new Map<string, number>();
  const unique = (name: string): string => {
    const n = (used.get(name) ?? 0) + 1;
    used.set(name, n);
    return n === 1 ? name : `${name}-${n}`;
  };
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map((entry) => {
      const parts = entry.split(':').map((p) => p.trim());
      if (parts.length === 3 && parts[0] && parts[1] && (parts[2] === 'read' || parts[2] === 'admin')) {
        return { name: unique(parts[0]), key: parts[1], scope: parts[2] };
      }
      return { name: unique('legacy'), key: entry, scope: 'admin' as const };
    });
}

const formatRow = (k: StoredApiKey): string =>
  `${k.name.padEnd(20)} ${k.prefix}…  ${k.scope.padEnd(5)}  created ${k.createdAt}${k.revokedAt ? `  revoked ${k.revokedAt}` : ''}`;

export async function runKeys(
  dbPath: string,
  sub: string | undefined,
  args: string[],
  options: { scope?: string; json?: boolean; env?: NodeJS.ProcessEnv },
  io: KeysIo,
): Promise<number> {
  // Opening the event store applies pending migrations, v13 (api_keys) included.
  const events = new SqliteEventStore({ path: dbPath });
  await events.close();
  const keys = new SqliteApiKeyStore(dbPath);
  try {
    switch (sub ?? 'list') {
      case 'create': {
        const name = args[0];
        if (!name) {
          io.err('error: lens keys create <name> [--scope read|admin]\n');
          return 2;
        }
        const { key, record } = keys.create(name, options.scope ?? 'read');
        io.out(`${key}\n`);
        io.err(
          `[lens] created ${record.scope} key "${record.name}" (${record.prefix}…). ` +
            'This is the only time the key is shown: store it now. The database keeps only a salted hash.\n',
        );
        return 0;
      }
      case 'list': {
        const all = keys.list();
        if (options.json) io.out(`${JSON.stringify(all, null, 2)}\n`);
        else if (all.length === 0) io.err('[lens] no stored API keys. Create one with: lens keys create <name>\n');
        else io.out(`${all.map(formatRow).join('\n')}\n`);
        return 0;
      }
      case 'revoke': {
        const target = args[0];
        if (!target) {
          io.err('error: lens keys revoke <name|prefix>\n');
          return 2;
        }
        const n = keys.revoke(target);
        if (n === 0) {
          io.err(`error: no active key named or prefixed "${target}"\n`);
          return 1;
        }
        io.err(`[lens] revoked "${target}"; the API stops accepting it within 30s\n`);
        return 0;
      }
      case 'import': {
        const configured = parseConfiguredKeys((options.env ?? process.env).LENS_API_KEYS ?? '');
        if (configured.length === 0) {
          io.err('[lens] LENS_API_KEYS is empty; nothing to import\n');
          return 0;
        }
        for (const entry of configured) {
          const { record, created } = keys.importPlaintext(entry.name, entry.key, entry.scope);
          io.err(`[lens] ${created ? 'stored' : 'already stored'}: ${record.name} (${record.prefix}…, ${record.scope})\n`);
        }
        io.err(
          '[lens] keys are now stored hashed. Remove LENS_API_KEYS from the API environment and restart it; ' +
            'clients keep using the same keys.\n',
        );
        return 0;
      }
      default:
        io.err(`error: unknown keys command "${sub}". Use create, list, revoke or import.\n`);
        return 2;
    }
  } catch (error) {
    io.err(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    await keys.close();
  }
}
