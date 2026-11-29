import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import * as runtime from './runtime.ts';

Deno.test('runtime', async (t) => {
  const dir = await Deno.makeTempDir({ prefix: 'pls-runtime-' });

  await t.step('args, env and cwd match the process', () => {
    assertEquals(runtime.args(), Deno.args);
    assertEquals(runtime.cwd(), Deno.cwd());

    Deno.env.set('PLS_RUNTIME_TEST', 'value');
    try {
      assertEquals(runtime.env('PLS_RUNTIME_TEST'), 'value');
    } finally {
      Deno.env.delete('PLS_RUNTIME_TEST');
    }
    assertEquals(runtime.env('PLS_RUNTIME_TEST'), undefined);
  });

  await t.step('writes and reads text files as UTF-8', async () => {
    const path = join(dir, 'file.txt');
    await runtime.writeTextFile(path, 'héllo → 世界\n');
    assertEquals(await runtime.readTextFile(path), 'héllo → 世界\n');
    assertEquals(await Deno.readTextFile(path), 'héllo → 世界\n');
  });

  await t.step('writeTextFile replaces the content', async () => {
    const path = join(dir, 'replace.txt');
    await runtime.writeTextFile(path, 'a long first version\n');
    await runtime.writeTextFile(path, 'short\n');
    assertEquals(await runtime.readTextFile(path), 'short\n');
  });

  await t.step('readTextFile rejects for a missing file', async () => {
    await assertRejects(() => runtime.readTextFile(join(dir, 'missing.txt')));
  });

  await t.step('ensureDir creates parents and accepts an existing directory', async () => {
    const nested = join(dir, 'a', 'b', 'c');
    await runtime.ensureDir(nested);
    await runtime.ensureDir(nested);
    assertEquals((await Deno.stat(nested)).isDirectory, true);
  });

  await t.step('pathExists', async () => {
    assertEquals(await runtime.pathExists(dir), true);
    assertEquals(await runtime.pathExists(join(dir, 'file.txt')), true);
    assertEquals(await runtime.pathExists(join(dir, 'nope')), false);
  });

  await t.step('listDirectories names the directories only', async () => {
    const packages = join(dir, 'packages');
    await Deno.mkdir(join(packages, 'a'), { recursive: true });
    await Deno.mkdir(join(packages, '.hidden'));
    await Deno.writeTextFile(join(packages, 'README.md'), 'not a directory\n');
    await Deno.symlink(join(packages, 'a'), join(packages, 'link'));

    assertEquals((await runtime.listDirectories(packages)).sort(), ['.hidden', 'a']);
    await assertRejects(() => runtime.listDirectories(join(dir, 'missing')));
  });

  await t.step('runCommand returns the output and the exit code', async () => {
    const ok = await runtime.runCommand('git', ['--version']);
    assertEquals(ok.code, 0);
    assertEquals(ok.stdout.startsWith('git version'), true);
    assertEquals(ok.stderr, '');

    const failed = await runtime.runCommand('git', ['no-such-subcommand']);
    assertEquals(failed.code !== 0, true);
    assertEquals(failed.stderr.includes('no-such-subcommand'), true);
  });

  await t.step('runCommand runs in the given directory', async () => {
    await runtime.runCommand('git', ['init', '--quiet'], { cwd: dir });
    const result = await runtime.runCommand('git', ['rev-parse', '--show-toplevel'], { cwd: dir });
    assertEquals(result.code, 0);
    assertEquals(await Deno.realPath(result.stdout.trim()), await Deno.realPath(dir));
  });

  await t.step('runCommand passes arguments without a shell', async () => {
    const result = await runtime.runCommand('git', ['config', '--file', 'cfg', 'a.b', '$HOME; x'], {
      cwd: dir,
    });
    assertEquals(result.code, 0);
    const read = await runtime.runCommand('git', ['config', '--file', 'cfg', 'a.b'], { cwd: dir });
    assertEquals(read.stdout, '$HOME; x\n');
  });

  await t.step('runCommand collects output larger than a pipe buffer', async () => {
    const big = 'x'.repeat(3 * 1024 * 1024);
    await runtime.writeTextFile(join(dir, 'big.txt'), big);
    const result = await runtime.runCommand(
      'git',
      ['--no-pager', 'grep', '--no-index', '-h', 'x', 'big.txt'],
      { cwd: dir },
    );
    assertEquals(result.code, 0);
    assertEquals(result.stdout.length, big.length + 1);
  });

  await t.step('runCommand rejects when the program does not exist', async () => {
    await assertRejects(() => runtime.runCommand('pls-no-such-program', []));
  });

  await Deno.remove(dir, { recursive: true });
});

Deno.test('runtime: runCommandWithNode behaves like runCommand', async (t) => {
  const dir = await Deno.makeTempDir({ prefix: 'pls-runtime-node-' });

  await t.step('output, exit code and working directory', async () => {
    const ok = await runtime.runCommandWithNode('git', ['--version']);
    assertEquals(ok.code, 0);
    assertEquals(ok.stdout.startsWith('git version'), true);

    const failed = await runtime.runCommandWithNode('git', ['no-such-subcommand']);
    assertEquals(failed.code !== 0, true);
    assertEquals(failed.stderr.includes('no-such-subcommand'), true);

    await runtime.runCommandWithNode('git', ['init', '--quiet'], { cwd: dir });
    const top = await runtime.runCommandWithNode('git', ['rev-parse', '--show-toplevel'], {
      cwd: dir,
    });
    assertEquals(await Deno.realPath(top.stdout.trim()), await Deno.realPath(dir));
  });

  await t.step('output larger than a pipe buffer', async () => {
    const big = 'x'.repeat(3 * 1024 * 1024);
    await runtime.writeTextFile(join(dir, 'big.txt'), big);
    const result = await runtime.runCommandWithNode(
      'git',
      ['--no-pager', 'grep', '--no-index', '-h', 'x', 'big.txt'],
      { cwd: dir },
    );
    assertEquals(result.stdout.length, big.length + 1);
  });

  await t.step('rejects when the program does not exist', async () => {
    await assertRejects(() => runtime.runCommandWithNode('pls-no-such-program', []));
  });

  await Deno.remove(dir, { recursive: true });
});

Deno.test('runtime: runShell runs a command line with added variables', async (t) => {
  const dir = await Deno.makeTempDir({ prefix: 'pls-runtime-shell-' });
  const commandLine = 'printf %s "$PLS_TAG" > tag.txt && exit 3';

  for (
    const [name, run] of [
      ['runShell', () => runtime.runShell(commandLine, { PLS_TAG: 'v1.2.3' }, { cwd: dir })],
      [
        'runShellWithNode',
        () =>
          runtime.runShellWithNode('sh', ['-c', commandLine], { PLS_TAG: 'v1.2.4' }, { cwd: dir }),
      ],
    ] as const
  ) {
    await t.step(`${name}: exit code, variables, working directory`, async () => {
      assertEquals(await run(), 3);
      const tag = await runtime.readTextFile(join(dir, 'tag.txt'));
      assertEquals(tag, name === 'runShell' ? 'v1.2.3' : 'v1.2.4');
    });
  }

  await t.step('keeps the rest of the environment', async () => {
    assertEquals(await runtime.runShell('test -n "$PATH"', {}), 0);
  });

  await Deno.remove(dir, { recursive: true });
});

// A user who grants pls only what it needs (git, and the variables it reads)
// must still get git started. Deno's node:child_process cannot do that.
Deno.test({
  name: 'runtime: runCommand starts git without unrestricted env permission',
  permissions: { run: ['git'], env: ['GITHUB_TOKEN'] },
  async fn() {
    const result = await runtime.runCommand('git', ['--version']);
    assertEquals(result.code, 0);
    assertEquals(result.stdout.startsWith('git version'), true);
  },
});

Deno.test({
  name: 'runtime: a program pls may not run is an error, not an empty answer',
  permissions: { run: false },
  async fn() {
    await assertRejects(() => runtime.runCommand('git', ['--version']));
  },
});
