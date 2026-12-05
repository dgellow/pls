import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { makeTempDir, removeDir } from '../../tests/e2e/test_helpers.ts';
import * as runtime from './runtime.ts';

test('runtime', async (t) => {
  const dir = await makeTempDir('pls-runtime-');

  await t.test('args, env and cwd match the process', () => {
    assert.deepEqual(runtime.args(), process.argv.slice(2));
    assert.equal(runtime.cwd(), process.cwd());

    process.env.PLS_RUNTIME_TEST = 'value';
    try {
      assert.equal(runtime.env('PLS_RUNTIME_TEST'), 'value');
    } finally {
      delete process.env.PLS_RUNTIME_TEST;
    }
    assert.equal(runtime.env('PLS_RUNTIME_TEST'), undefined);
  });

  await t.test('writes and reads text files as UTF-8', async () => {
    const path = join(dir, 'file.txt');
    await runtime.writeTextFile(path, 'héllo → 世界\n');
    assert.equal(await runtime.readTextFile(path), 'héllo → 世界\n');
    assert.equal(await readFile(path, 'utf8'), 'héllo → 世界\n');
  });

  await t.test('writeTextFile replaces the content', async () => {
    const path = join(dir, 'replace.txt');
    await runtime.writeTextFile(path, 'a long first version\n');
    await runtime.writeTextFile(path, 'short\n');
    assert.equal(await runtime.readTextFile(path), 'short\n');
  });

  await t.test('readTextFile rejects for a missing file', async () => {
    await assert.rejects(() => runtime.readTextFile(join(dir, 'missing.txt')));
  });

  await t.test('ensureDir creates parents and accepts an existing directory', async () => {
    const nested = join(dir, 'a', 'b', 'c');
    await runtime.ensureDir(nested);
    await runtime.ensureDir(nested);
    assert.equal((await stat(nested)).isDirectory(), true);
  });

  await t.test('pathExists', async () => {
    assert.equal(await runtime.pathExists(dir), true);
    assert.equal(await runtime.pathExists(join(dir, 'file.txt')), true);
    assert.equal(await runtime.pathExists(join(dir, 'nope')), false);
  });

  await t.test('listDirectories names the directories only', async () => {
    const packages = join(dir, 'packages');
    await mkdir(join(packages, 'a'), { recursive: true });
    await mkdir(join(packages, '.hidden'));
    await writeFile(join(packages, 'README.md'), 'not a directory\n');
    await symlink(join(packages, 'a'), join(packages, 'link'));

    assert.deepEqual((await runtime.listDirectories(packages)).sort(), ['.hidden', 'a']);
    await assert.rejects(() => runtime.listDirectories(join(dir, 'missing')));
  });

  await t.test('runCommand returns the output and the exit code', async () => {
    const ok = await runtime.runCommand('git', ['--version']);
    assert.equal(ok.code, 0);
    assert.equal(ok.stdout.startsWith('git version'), true);
    assert.equal(ok.stderr, '');

    const failed = await runtime.runCommand('git', ['no-such-subcommand']);
    assert.equal(failed.code !== 0, true);
    assert.equal(failed.stderr.includes('no-such-subcommand'), true);
  });

  await t.test('runCommand runs in the given directory', async () => {
    await runtime.runCommand('git', ['init', '--quiet'], { cwd: dir });
    const result = await runtime.runCommand('git', ['rev-parse', '--show-toplevel'], { cwd: dir });
    assert.equal(result.code, 0);
    assert.equal(await realpath(result.stdout.trim()), await realpath(dir));
  });

  await t.test('runCommand passes arguments without a shell', async () => {
    const result = await runtime.runCommand('git', ['config', '--file', 'cfg', 'a.b', '$HOME; x'], {
      cwd: dir,
    });
    assert.equal(result.code, 0);
    const read = await runtime.runCommand('git', ['config', '--file', 'cfg', 'a.b'], { cwd: dir });
    assert.equal(read.stdout, '$HOME; x\n');
  });

  await t.test('runCommand collects output larger than a pipe buffer', async () => {
    const big = 'x'.repeat(3 * 1024 * 1024);
    await runtime.writeTextFile(join(dir, 'big.txt'), big);
    const result = await runtime.runCommand(
      'git',
      ['--no-pager', 'grep', '--no-index', '-h', 'x', 'big.txt'],
      { cwd: dir },
    );
    assert.equal(result.code, 0);
    assert.equal(result.stdout.length, big.length + 1);
  });

  await t.test('runCommand rejects when the program does not exist', async () => {
    await assert.rejects(() => runtime.runCommand('pls-no-such-program', []));
  });

  await removeDir(dir);
});

test('runtime: runShell runs a command line with added variables', async (t) => {
  const dir = await makeTempDir('pls-runtime-shell-');
  // In the platform's shell, with double quotes, which cmd.exe reads its own way.
  const windows = process.platform === 'win32';
  const commandLine = windows
    ? 'echo "%PLS_TAG%"> tag.txt && exit /b 3'
    : 'printf \'"%s"\' "$PLS_TAG" > tag.txt && exit 3';

  await t.test('runShell: exit code, variables, working directory', async () => {
    assert.equal(await runtime.runShell(commandLine, { PLS_TAG: 'v1.2.3' }, { cwd: dir }), 3);
    // echo ends the line with CRLF; printf writes none.
    const tag = (await runtime.readTextFile(join(dir, 'tag.txt'))).trimEnd();
    assert.equal(tag, '"v1.2.3"');
  });

  await t.test('keeps the rest of the environment', async () => {
    const pathIsSet = windows ? 'if defined PATH (exit /b 0) else (exit /b 1)' : 'test -n "$PATH"';
    assert.equal(await runtime.runShell(pathIsSet, {}), 0);
  });

  await removeDir(dir);
});
