/**
 * The CLI as a process: what it does with arguments it does not know.
 */

import { assertEquals } from '@std/assert';
import { fromFileUrl } from '@std/path';
import { createTestRepo, run } from '../../tests/e2e/test_helpers.ts';

const MAIN = fromFileUrl(new URL('./main.ts', import.meta.url));

async function pls(
  cwd: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ['run', '-A', MAIN, ...args],
    cwd,
    env: { NO_COLOR: '1' },
    stdout: 'piped',
    stderr: 'piped',
  }).output();
  const decoder = new TextDecoder();
  return { code, stdout: decoder.decode(stdout), stderr: decoder.decode(stderr) };
}

/** A repository with pls initialised at 1.2.2 and one feature commit to release. */
async function releasableRepo(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const { dir, cleanup } = await createTestRepo();
  await Deno.writeTextFile(`${dir}/package.json`, '{ "name": "demo", "version": "1.2.2" }\n');
  await run(dir, ['git', 'add', '-A']);
  await run(dir, ['git', 'commit', '-m', 'chore: init']);

  const init = await pls(dir, ['init', '--execute']);
  assertEquals(init.code, 0, init.stderr);
  await run(dir, ['git', 'add', '-A']);
  await run(dir, ['git', 'commit', '-m', 'chore: initialize pls']);

  await Deno.writeTextFile(`${dir}/a.txt`, 'a\n');
  await run(dir, ['git', 'add', '-A']);
  await run(dir, ['git', 'commit', '-m', 'feat: add a']);
  return { dir, cleanup };
}

async function state(dir: string): Promise<{ head: string; tags: string; dirty: string }> {
  return {
    head: await run(dir, ['git', 'rev-parse', 'HEAD']),
    tags: await run(dir, ['git', 'tag']),
    dirty: await run(dir, ['git', 'status', '--porcelain']),
  };
}

Deno.test('cli: arguments it does not know', async (t) => {
  const { dir, cleanup } = await releasableRepo();
  try {
    const before = await state(dir);

    const refused: [string[], string][] = [
      [['relase', '--execute'], 'Unknown command "relase"'],
      [['--execute', 'relase'], 'Unknown command "relase"'],
      [['--exceute'], 'Unknown option "--exceute" for `pls`'],
      [['--execute', '--psuh'], 'Unknown option "--psuh" for `pls`'],
      [['init', '--execute', '--versoin=2.0.0'], 'Unknown option "--versoin=2.0.0" for `pls init`'],
      [['init', '--execute', '--strategy=bogus'], 'Invalid strategy "bogus"'],
      [['prep', '--execute', 'extra'], 'Unexpected argument "extra" for `pls prep`'],
      [['prep', '--execute', '--base='], 'Option "--base" has no value'],
      [['sync', '--pr=12abc'], 'Invalid PR number "12abc"'],
      [['release', '--tokne=x'], 'Unknown option "--tokne=x" for `pls release`'],
      [
        ['transition', 'beta', '--execute', '--mayor'],
        'Unknown option "--mayor" for `pls transition`',
      ],
      [
        ['transition', 'alpha', 'beta', '--execute'],
        'Unexpected argument "beta" for `pls transition`',
      ],
    ];

    for (const [args, message] of refused) {
      await t.step(`refuses \`pls ${args.join(' ')}\` and changes nothing`, async () => {
        const result = await pls(dir, args);
        assertEquals(result.code, 1, result.stdout + result.stderr);
        assertEquals(result.stderr.includes(`❌ ${message}`), true, result.stderr);
        assertEquals(await state(dir), before);
      });
    }

    await t.step('still makes the release when the arguments are right', async () => {
      const result = await pls(dir, ['--execute']);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(result.stdout.includes('Released v1.3.0'), true, result.stdout);
      assertEquals((await state(dir)).tags, 'v1.2.2\nv1.3.0');
    });
  } finally {
    await cleanup();
  }
});

Deno.test('cli: where it is started', async (t) => {
  const { dir, cleanup } = await releasableRepo();
  const outside = await Deno.makeTempDir({ prefix: 'pls-test-outside-' });

  try {
    await t.step('a subdirectory of the repository works like its root', async () => {
      await Deno.mkdir(`${dir}/src/deep`, { recursive: true });
      const result = await pls(`${dir}/src/deep`, []);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(result.stdout.includes('1.2.2 → 1.3.0'), true, result.stdout);
    });

    await t.step('outside a repository, every command says so', async () => {
      for (
        const args of [[], ['init'], ['prep'], ['sync', '--pr=1'], ['release'], [
          'transition',
          'beta',
        ]]
      ) {
        const result = await pls(outside, args);
        assertEquals(result.code, 1, args.join(' '));
        assertEquals(
          result.stderr.includes('❌ Not in a git repository'),
          true,
          `pls ${args.join(' ')}: ${result.stdout}${result.stderr}`,
        );
      }
    });
  } finally {
    await cleanup();
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test('cli: the output names the workspace members that get the version', async (t) => {
  const { dir, cleanup } = await releasableRepo();

  try {
    await t.step('outside a workspace, no line', async () => {
      const result = await pls(dir, []);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(result.stdout.includes('Workspace'), false, result.stdout);
    });

    await t.step('in a workspace, one line with the member manifests', async () => {
      await Deno.writeTextFile(
        `${dir}/package.json`,
        '{ "name": "demo", "version": "1.2.2", "workspaces": ["packages/*"] }\n',
      );
      for (const name of ['api', 'web']) {
        await Deno.mkdir(`${dir}/packages/${name}`, { recursive: true });
        await Deno.writeTextFile(
          `${dir}/packages/${name}/package.json`,
          '{ "version": "1.2.2" }\n',
        );
      }

      const result = await pls(dir, []);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(
        result.stdout.includes(
          'Commits: 2\nWorkspace members: packages/api/package.json, packages/web/package.json\n',
        ),
        true,
        result.stdout,
      );
    });

    await t.step('init names them too', async () => {
      const fresh = await createTestRepo();
      try {
        await Deno.writeTextFile(
          `${fresh.dir}/deno.json`,
          '{\n  // the root\n  "version": "0.4.0",\n  "workspace": ["./core"],\n}\n',
        );
        await Deno.mkdir(`${fresh.dir}/core`);
        await Deno.writeTextFile(`${fresh.dir}/core/deno.json`, '{ "version": "0.1.0" }\n');

        const result = await pls(fresh.dir, ['init']);
        assertEquals(result.code, 0, result.stderr);
        assertEquals(
          result.stdout.includes('Version: 0.4.0\nWorkspace members: core/deno.json\n'),
          true,
          result.stdout,
        );
      } finally {
        await fresh.cleanup();
      }
    });
  } finally {
    await cleanup();
  }
});

Deno.test('cli: an error is printed once', async () => {
  // A release with --push in a repository without a remote: git fails, and
  // its output must appear one time, not again as a dump of the error's fields.
  const { dir, cleanup } = await releasableRepo();

  try {
    const result = await pls(dir, ['--execute', '--push']);
    assertEquals(result.code, 1, result.stdout);
    assertEquals(
      result.stderr.includes('❌ Released v1.3.0 in this repository'),
      true,
      result.stderr,
    );
    assertEquals(result.stderr.split("'origin' does not appear").length - 1, 1, result.stderr);
    assertEquals(result.stderr.includes('Details:'), false, result.stderr);
  } finally {
    await cleanup();
  }
});

Deno.test('cli: --json-output', async (t) => {
  const { dir, cleanup } = await releasableRepo();

  try {
    await t.step('creates the directory of the file', async () => {
      const result = await pls(dir, ['--json-output', 'out/deep/result.json']);
      assertEquals(result.code, 0, result.stderr);
      const written = JSON.parse(await Deno.readTextFile(`${dir}/out/deep/result.json`));
      assertEquals(written.dryRun, true);
      assertEquals(written.version, '1.3.0');
    });

    await t.step('says what happened when the file cannot be written', async () => {
      // package.json is a file, so nothing can be written below it.
      const result = await pls(dir, ['--json-output', 'package.json/result.json']);
      assertEquals(result.code, 1, result.stdout);
      assertEquals(
        result.stderr.includes('❌ Could not write the JSON result to "package.json/result.json"'),
        true,
        result.stderr,
      );
      assertEquals(result.stderr.includes('The command itself has finished'), true, result.stderr);
    });

    await t.step('a failed command writes its error code to the file', async () => {
      await Deno.writeTextFile(`${dir}/package.json`, '{ broken');
      const result = await pls(dir, ['--json-output', 'failed.json']);
      assertEquals(result.code, 1, result.stdout);
      const written = JSON.parse(await Deno.readTextFile(`${dir}/failed.json`));
      assertEquals(written.error.code, 'MANIFEST_INVALID');
      assertEquals(written.error.details.path, 'package.json');
      assertEquals(written.error.message.startsWith('package.json is not valid JSON'), true);
      await run(dir, ['git', 'checkout', '--', 'package.json']);
    });

    await t.step('also when the arguments are refused', async () => {
      const result = await pls(dir, ['prep', '--bogus', '--json-output=refused.json']);
      assertEquals(result.code, 1, result.stdout);
      const written = JSON.parse(await Deno.readTextFile(`${dir}/refused.json`));
      assertEquals(written.error.code, 'UNKNOWN_OPTION');
    });
  } finally {
    await cleanup();
  }
});

Deno.test('cli: --execute on the commands that have no dry run', async (t) => {
  const { dir, cleanup } = await createTestRepo();
  try {
    // Past argument parsing, both stop at the first thing they need and do not have.
    await t.step('sync takes it', async () => {
      const result = await pls(dir, ['sync', '--execute']);
      assertEquals(result.code, 1);
      assertEquals(result.stderr.includes('PR number required'), true, result.stderr);
    });

    await t.step('release takes it', async () => {
      const result = await pls(dir, ['release', '--execute', '--help']);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(result.stdout.includes('pls release'), true, result.stdout);
    });
  } finally {
    await cleanup();
  }
});
