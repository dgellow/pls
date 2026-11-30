/**
 * The CLI as a process: what it does with arguments it does not know.
 */

import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createTestRepo,
  makeTempDir,
  plsCommand,
  removeDir,
  run,
  runProgram,
} from '../../tests/e2e/test_helpers.ts';

async function pls(
  cwd: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const [program, ...command] = plsCommand();
  return await runProgram(program, [...command, ...args], { cwd, env: { NO_COLOR: '1' } });
}

/** A repository with pls initialised at 1.2.2 and one feature commit to release. */
async function releasableRepo(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const { dir, cleanup } = await createTestRepo();
  await writeFile(join(dir, 'package.json'), '{ "name": "demo", "version": "1.2.2" }\n');
  await run(dir, ['git', 'add', '-A']);
  await run(dir, ['git', 'commit', '-m', 'chore: init']);

  const init = await pls(dir, ['init', '--execute']);
  assert.equal(init.code, 0, init.stderr);
  await run(dir, ['git', 'add', '-A']);
  await run(dir, ['git', 'commit', '-m', 'chore: initialize pls']);

  await writeFile(join(dir, 'a.txt'), 'a\n');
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

test('cli: arguments it does not know', async (t) => {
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
      await t.test(`refuses \`pls ${args.join(' ')}\` and changes nothing`, async () => {
        const result = await pls(dir, args);
        assert.equal(result.code, 1, result.stdout + result.stderr);
        assert.equal(result.stderr.includes(`❌ ${message}`), true, result.stderr);
        assert.deepEqual(await state(dir), before);
      });
    }

    await t.test('still makes the release when the arguments are right', async () => {
      const result = await pls(dir, ['--execute']);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout.includes('Released v1.3.0'), true, result.stdout);
      assert.equal((await state(dir)).tags, 'v1.2.2\nv1.3.0');
    });
  } finally {
    await cleanup();
  }
});

test('cli: where it is started', async (t) => {
  const { dir, cleanup } = await releasableRepo();
  const outside = await makeTempDir('pls-test-outside-');

  try {
    await t.test('a subdirectory of the repository works like its root', async () => {
      await mkdir(join(dir, 'src', 'deep'), { recursive: true });
      const result = await pls(join(dir, 'src', 'deep'), []);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout.includes('1.2.2 → 1.3.0'), true, result.stdout);
    });

    await t.test('outside a repository, every command says so', async () => {
      for (
        const args of [[], ['init'], ['prep'], ['sync', '--pr=1'], ['release'], [
          'transition',
          'beta',
        ]]
      ) {
        const result = await pls(outside, args);
        assert.equal(result.code, 1, args.join(' '));
        assert.equal(
          result.stderr.includes('❌ Not in a git repository'),
          true,
          `pls ${args.join(' ')}: ${result.stdout}${result.stderr}`,
        );
      }
    });
  } finally {
    await cleanup();
    await removeDir(outside);
  }
});

test('cli: the output names the workspace members that get the version', async (t) => {
  const { dir, cleanup } = await releasableRepo();

  try {
    await t.test('outside a workspace, no line', async () => {
      const result = await pls(dir, []);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout.includes('Workspace'), false, result.stdout);
    });

    await t.test('in a workspace, one line with the member manifests', async () => {
      await writeFile(
        join(dir, 'package.json'),
        '{ "name": "demo", "version": "1.2.2", "workspaces": ["packages/*"] }\n',
      );
      for (const name of ['api', 'web']) {
        await mkdir(join(dir, 'packages', name), { recursive: true });
        await writeFile(
          join(dir, 'packages', name, 'package.json'),
          '{ "version": "1.2.2" }\n',
        );
      }

      const result = await pls(dir, []);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(
        result.stdout.includes(
          'Commits: 2\nWorkspace members: packages/api/package.json, packages/web/package.json\n',
        ),
        true,
        result.stdout,
      );
    });

    await t.test('init names them too', async () => {
      const fresh = await createTestRepo();
      try {
        await writeFile(
          join(fresh.dir, 'deno.json'),
          '{\n  // the root\n  "version": "0.4.0",\n  "workspace": ["./core"],\n}\n',
        );
        await mkdir(join(fresh.dir, 'core'));
        await writeFile(join(fresh.dir, 'core', 'deno.json'), '{ "version": "0.1.0" }\n');

        const result = await pls(fresh.dir, ['init']);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(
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

test('cli: an error is printed once', async () => {
  // A release with --push in a repository without a remote: git fails, and
  // its output must appear one time, not again as a dump of the error's fields.
  const { dir, cleanup } = await releasableRepo();

  try {
    const result = await pls(dir, ['--execute', '--push']);
    assert.equal(result.code, 1, result.stdout);
    assert.equal(
      result.stderr.includes('❌ Released v1.3.0 in this repository'),
      true,
      result.stderr,
    );
    assert.equal(result.stderr.split("'origin' does not appear").length - 1, 1, result.stderr);
    assert.equal(result.stderr.includes('Details:'), false, result.stderr);
  } finally {
    await cleanup();
  }
});

test('cli: --json-output', async (t) => {
  const { dir, cleanup } = await releasableRepo();

  try {
    await t.test('creates the directory of the file', async () => {
      const result = await pls(dir, ['--json-output', 'out/deep/result.json']);
      assert.equal(result.code, 0, result.stderr);
      const written = JSON.parse(await readFile(join(dir, 'out', 'deep', 'result.json'), 'utf8'));
      assert.equal(written.dryRun, true);
      assert.equal(written.version, '1.3.0');
    });

    await t.test('says what happened when the file cannot be written', async () => {
      // package.json is a file, so nothing can be written below it.
      const result = await pls(dir, ['--json-output', 'package.json/result.json']);
      assert.equal(result.code, 1, result.stdout);
      assert.equal(
        result.stderr.includes('❌ Could not write the JSON result to "package.json/result.json"'),
        true,
        result.stderr,
      );
      assert.equal(result.stderr.includes('The command itself has finished'), true, result.stderr);
    });

    await t.test('a failed command writes its error code to the file', async () => {
      await writeFile(join(dir, 'package.json'), '{ broken');
      const result = await pls(dir, ['--json-output', 'failed.json']);
      assert.equal(result.code, 1, result.stdout);
      const written = JSON.parse(await readFile(join(dir, 'failed.json'), 'utf8'));
      assert.equal(written.error.code, 'MANIFEST_INVALID');
      assert.equal(written.error.details.path, 'package.json');
      assert.equal(written.error.message.startsWith('package.json is not valid JSON'), true);
      await run(dir, ['git', 'checkout', '--', 'package.json']);
    });

    await t.test('also when the arguments are refused', async () => {
      const result = await pls(dir, ['prep', '--bogus', '--json-output=refused.json']);
      assert.equal(result.code, 1, result.stdout);
      const written = JSON.parse(await readFile(join(dir, 'refused.json'), 'utf8'));
      assert.equal(written.error.code, 'UNKNOWN_OPTION');
    });
  } finally {
    await cleanup();
  }
});

test('cli: --execute on the commands that have no dry run', async (t) => {
  const { dir, cleanup } = await createTestRepo();
  try {
    // Past argument parsing, both stop at the first thing they need and do not have.
    await t.test('sync takes it', async () => {
      const result = await pls(dir, ['sync', '--execute']);
      assert.equal(result.code, 1);
      assert.equal(result.stderr.includes('PR number required'), true, result.stderr);
    });

    await t.test('release takes it', async () => {
      const result = await pls(dir, ['release', '--execute', '--help']);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout.includes('pls release'), true, result.stdout);
    });
  } finally {
    await cleanup();
  }
});

test('cli: a release writes the version where it is kept', async (t) => {
  // What scripts/smoke_release checked of each built pls, before these tests ran on
  // every platform: the version file, the manifest and the commit of a local release.
  const { dir, cleanup } = await createTestRepo();
  try {
    await mkdir(join(dir, '.pls'));
    await mkdir(join(dir, 'src'));
    await writeFile(
      join(dir, '.pls', 'versions.json'),
      '{\n  ".": {\n    "version": "1.2.2",\n    "versionFile": "src/version.ts"\n  }\n}\n',
    );
    await writeFile(
      join(dir, 'src', 'version.ts'),
      "// @pls-version\nexport const VERSION = '1.2.2';\n",
    );
    await writeFile(join(dir, 'package.json'), '{\n  "name": "demo",\n  "version": "1.2.2"\n}\n');
    await run(dir, ['git', 'add', '-A']);
    await run(dir, ['git', 'commit', '-m', 'chore: release v1.2.2']);
    await run(dir, ['git', 'tag', '-a', 'v1.2.2', '-m', 'v1.2.2']);
    await writeFile(join(dir, 'feature.txt'), 'x\n');
    await run(dir, ['git', 'add', '-A']);
    await run(dir, ['git', 'commit', '-m', 'feat: add a feature']);

    await t.test('the dry run shows the bump and tags nothing', async () => {
      const result = await pls(dir, []);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout.includes('1.2.2 → 1.3.0 (minor)'), true, result.stdout);
      assert.equal((await state(dir)).tags, 'v1.2.2');
    });

    await t.test('--execute updates the version file and package.json, and commits them', async () => {
      const result = await pls(dir, ['--execute']);
      assert.equal(result.code, 0, result.stderr);
      const after = await state(dir);
      assert.equal(after.tags, 'v1.2.2\nv1.3.0');
      assert.equal(after.dirty, '');
      const versionFile = await readFile(join(dir, 'src', 'version.ts'), 'utf8');
      assert.equal(versionFile, "// @pls-version\nexport const VERSION = '1.3.0';\n");
      const manifest = await readFile(join(dir, 'package.json'), 'utf8');
      assert.equal(manifest, '{\n  "name": "demo",\n  "version": "1.3.0"\n}\n');
    });

    await t.test('--help has no colour codes with NO_COLOR', async () => {
      const result = await pls(dir, ['--help']);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout.includes('\x1b'), false, result.stdout);
    });
  } finally {
    await cleanup();
  }
});
