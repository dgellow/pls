/**
 * Tests of the shell runner that executes workflow steps and the maintainer's
 * commands. The time limit is the part that differs between machines: these
 * run on Linux, macOS and Windows (scripts/test_node).
 *
 * Whether a killed process is gone is told by what it would have done next:
 * it was to write a file after a few seconds.
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { makeTempDir, removeDir } from '../../tests/e2e/test_helpers.ts';
import { runShell } from './shell.ts';

const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
// What a program needs on Windows to start at all.
for (const name of ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP']) {
  const value = process.env[name];
  if (value !== undefined) env[name] = value;
}

/** Wait `ms` milliseconds. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('runShell', async (t) => {
  const cwd = await makeTempDir('pls-sim-shell-');

  try {
    await t.test('returns the exit code and both streams', async () => {
      const r = await runShell('echo out; echo err >&2; exit 3', { cwd, env, timeoutMs: 5000 });
      assert.equal(r.code, 3);
      assert.equal(r.stdout, 'out\n');
      assert.equal(r.stderr, 'err\n');
      assert.equal(r.timedOut, false);
    });

    await t.test('stops at the first failing command, including inside a pipe', async () => {
      const r = await runShell('false | cat; echo unreachable', { cwd, env, timeoutMs: 5000 });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
    });

    await t.test('passes the script through unchanged', async () => {
      const r = await runShell(`printf '%s\\n' "it's \\"quoted\\" $HOME \\$x"`, {
        cwd,
        env: { ...env, HOME: '/h' },
        timeoutMs: 5000,
      });
      assert.equal(r.stdout, `it's "quoted" /h $x\n`);
    });

    await t.test('a quick command does not wait for the time limit', async () => {
      const r = await runShell('echo done', { cwd, env, timeoutMs: 30_000 });
      assert.equal(r.code, 0);
      assert.ok(r.ms < 5000, `took ${r.ms} ms`);
    });

    await t.test('kills a hung child of the script at the limit and returns', async () => {
      // The second line keeps bash from replacing itself with the first command,
      // so the hung process is a grandchild: the case a hung tool is in.
      const r = await runShell('sleep 3 && echo alive > hung\necho unreachable', {
        cwd,
        env,
        timeoutMs: 1000,
      });

      assert.equal(r.timedOut, true);
      assert.equal(r.code, null);
      assert.equal(r.stdout, '');
      assert.ok(r.ms < 10_000, `returned after ${r.ms} ms`);
      await pause(3000);
      assert.equal(existsSync(join(cwd, 'hung')), false, 'the hung process lived on');
    });

    await t.test('kills a background process the script left behind', async () => {
      const r = await runShell('(sleep 3 && echo alive > background) &\nsleep 60', {
        cwd,
        env,
        timeoutMs: 1000,
      });

      assert.equal(r.timedOut, true);
      assert.ok(r.ms < 10_000, `returned after ${r.ms} ms`);
      await pause(3000);
      assert.equal(existsSync(join(cwd, 'background')), false, 'the background process lived on');
    });

    await t.test('a script that exits is not timed out by what it left running', async () => {
      // The background process holds the output open until the limit kills it.
      const r = await runShell('(sleep 60; echo late) &\necho done', { cwd, env, timeoutMs: 1000 });

      assert.equal(r.timedOut, false);
      assert.equal(r.code, 0);
      assert.equal(r.stdout, 'done\n');
    });
  } finally {
    await removeDir(cwd);
  }
});
