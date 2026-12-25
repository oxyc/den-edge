#!/usr/bin/env node

// Run independent web lint and type checks concurrently, buffering output so logs stay readable.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const webRoot = resolve(import.meta.dirname, '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const checks = ['check:brand', 'format:check', 'lint:js', 'lint:css', 'check', 'check:cast'];

function runCheck(script) {
  return new Promise((resolveResult) => {
    const child = spawn(npm, ['run', '--silent', script], {
      cwd: webRoot,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push({ stream: 'stdout', chunk }));
    child.stderr.on('data', (chunk) => chunks.push({ stream: 'stderr', chunk }));
    child.on('error', (error) => {
      chunks.push({ stream: 'stderr', chunk: Buffer.from(`${error.message}\n`) });
      resolveResult({ script, code: 1, chunks });
    });
    child.on('close', (code, signal) => {
      if (signal)
        chunks.push({ stream: 'stderr', chunk: Buffer.from(`Terminated by ${signal}\n`) });
      resolveResult({ script, code: code ?? 1, chunks });
    });
  });
}

const results = await Promise.all(checks.map(runCheck));
let exitCode = 0;
for (const { script, code, chunks } of results) {
  const status = code === 0 ? 'ok' : `failed (exit ${code})`;
  process.stdout.write(`==> ${script}: ${status}\n`);
  for (const { stream, chunk } of chunks) process[stream].write(chunk);
  if (code !== 0 && exitCode === 0) exitCode = code;
}
process.exit(exitCode);
