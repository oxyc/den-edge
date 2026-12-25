import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { E2E_PORT } from './base-url.mjs';

const web = fileURLToPath(new URL('..', import.meta.url));
const vite = join(web, 'node_modules', 'vite', 'bin', 'vite.js');
const lockDir = join(tmpdir(), `den-cast-build-${E2E_PORT}.lock`);
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

function acquireLock() {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      mkdirSync(lockDir);
      return;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > 60_000)
          rmSync(lockDir, { recursive: true, force: true });
      } catch {
        // Another worker removed the stale lock first.
      }
      sleepMs(50);
    }
  }
  throw new Error(`Timed out waiting for Cast build lock: ${lockDir}`);
}

/**
 * Build `vite.cast.config.ts` once per `(E2E_PORT, parentOrigins)` under a cross-worker lock and
 * copy the output into a caller-owned temporary directory.
 */
export function buildCast(parentOrigins, prefix = 'den-cast-') {
  const key = createHash('sha256').update(parentOrigins).digest('hex').slice(0, 12);
  const cached = join(tmpdir(), `den-cast-cache-${E2E_PORT}-${key}`);
  const outDir = mkdtempSync(join(tmpdir(), prefix));

  acquireLock();
  try {
    if (!existsSync(join(cached, 'index.html'))) {
      const stage = mkdtempSync(join(tmpdir(), 'den-cast-stage-build-'));
      try {
        execFileSync(
          process.execPath,
          [vite, 'build', '--config', 'vite.cast.config.ts', '--outDir', stage],
          {
            cwd: web,
            env: { ...process.env, VITE_DEN_PARENT_ORIGINS: parentOrigins },
            stdio: ['ignore', 'ignore', 'pipe'],
            encoding: 'utf8',
          },
        );
        rmSync(cached, { recursive: true, force: true });
        renameSync(stage, cached);
      } catch (error) {
        rmSync(stage, { recursive: true, force: true });
        if (error?.stderr) throw new Error(`${error.message}\n${error.stderr}`, { cause: error });
        throw error;
      }
    }
    cpSync(cached, outDir, { recursive: true });
    return outDir;
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}
