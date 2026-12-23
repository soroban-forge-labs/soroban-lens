import { execFileSync, spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const dbPath = process.env.LENS_E2E_DB_PATH;
if (!dbPath) throw new Error('LENS_E2E_DB_PATH was not set by the Playwright configuration.');

const cleanDatabase = async () => {
  for (const suffix of ['', '-wal', '-shm']) {
    await rm(`${dbPath}${suffix}`, { force: true });
  }
};

await cleanDatabase();
try {
  execFileSync(
    process.execPath,
    [join(repoRoot, 'packages/cli/dist/bin.js'), 'seed', '--db', dbPath],
    { cwd: repoRoot, stdio: 'inherit' },
  );
} catch (error) {
  await cleanDatabase();
  throw error;
}

const api = spawn(
  process.execPath,
  [join(repoRoot, 'packages/api/dist/bin.js'), '--db', dbPath, '--port', '8080', '--host', '0.0.0.0'],
  { cwd: repoRoot, stdio: 'inherit', env: { ...process.env, LENS_CORS_ORIGIN: '*' } },
);

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopping = true;
    api.kill(signal);
  });
}

api.on('error', (error) => {
  console.error('Could not start the fixture API:', error);
  void cleanDatabase().then(
    () => process.exit(1),
    (cleanupError) => {
      console.error('Could not clean the fixture database:', cleanupError);
      process.exit(1);
    },
  );
});

api.on('exit', async (code, signal) => {
  try {
    await cleanDatabase();
  } catch (error) {
    console.error('Could not clean the fixture database:', error);
    process.exit(1);
  }
  process.exit(code ?? (stopping || !signal ? 0 : 1));
});
