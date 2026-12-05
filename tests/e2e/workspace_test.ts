/**
 * E2E test of a workspace released in lockstep through a release PR: `pls
 * prep` and `pls sync` run as a CI job runs them, against the simulated
 * GitHub of sim/github, and give every member manifest the version.
 */

import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { parse as parseJsonc } from '@std/jsonc';
import { ProxyClient } from '../../sim/github/client.ts';
import { GitHubSim } from '../../sim/github/server.ts';
import {
  gitEnvironment,
  jsonString,
  makeTempDir,
  plsCommand,
  removeDir,
  runProgram,
} from './test_helpers.ts';

/** Member manifests of the fixture, in the order pls reads them. */
const MEMBER_MANIFESTS = ['cli/deno.json', 'packages/a/deno.json', 'packages/b/package.json'];

test('e2e: prep and sync give the members of a Deno workspace the version', async (t) => {
  const sim = await GitHubSim.start();
  // The test reads GitHub as pls reaches it: at api.github.com through the
  // proxy. The simulator answers with URLs of the host it was asked for.
  const github = sim.endpoints('github.com');
  const client = new ProxyClient(github.env.HTTPS_PROXY, await readFile(sim.caFile, 'utf8'));
  const work = await makeTempDir('pls-test-');
  const home = await makeTempDir('pls-test-');

  try {
    await sim.model.createRepo('acme', 'widget');
    const pat = sim.model.mintToken('pat', sim.model.user('maintainer'));
    const remote = sim.gitUrl('acme', 'widget').replace(
      'http://',
      `http://x-access-token:${pat.value}@`,
    );

    const env = await gitEnvironment(join(home, 'gitconfig'));
    const git = async (cwd: string, ...args: string[]): Promise<string> => {
      const o = await runProgram('git', args, { cwd, env, clearEnv: true });
      assert.equal(o.code, 0, `git ${args.join(' ')}\n${o.stdout}${o.stderr}`);
      return o.stdout.trim();
    };
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await client.fetch(`${github.api}/repos/acme/widget${path}`, {
        method,
        headers: { Authorization: `Bearer ${pat.value}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      assert.equal(res.ok, true, `${method} ${path}: ${res.status}`);
      return await res.json();
    };
    // Run in a fresh clone of main, as a CI job does: stdout and the JSON file.
    const pls = async (args: string[]): Promise<{ stdout: string; json: unknown }> => {
      const clone = await makeTempDir('clone-', work);
      await git(work, 'clone', '-q', remote, clone);
      const [program, ...command] = plsCommand();
      const o = await runProgram(
        program,
        [
          ...command,
          ...args,
          '--owner=acme',
          '--repo=widget',
          '--json-output=out.json',
        ],
        {
          cwd: clone,
          env: {
            GITHUB_TOKEN: pat.value,
            // At api.github.com through HTTPS_PROXY, as behind a proxy.
            ...github.env,
            NO_PROXY: '127.0.0.1',
            no_proxy: '127.0.0.1',
            NO_COLOR: '1',
          },
        },
      );
      assert.equal(o.code, 0, o.stdout + o.stderr);
      return {
        stdout: o.stdout,
        json: JSON.parse(await readFile(join(clone, 'out.json'), 'utf8')),
      };
    };
    const repo = join(work, 'repo');
    // A file as the release branch holds it, and the files its commit changes.
    const releaseBranch = async (): Promise<{ file: (p: string) => Promise<string> }> => {
      await git(repo, 'fetch', '-q', 'origin', 'pls-release');
      return { file: (path) => git(repo, 'show', `FETCH_HEAD:${path}`) };
    };
    const versionOf = (text: string) => (parseJsonc(text) as { version: string }).version;

    // A Deno workspace: one member named, the others matched by "packages/*".
    // packages/fixtures holds no manifest, so it is no package.
    await git(work, 'init', '-q', '-b', 'main', 'repo');
    await git(repo, 'remote', 'add', 'origin', remote);
    const files: Record<string, string> = {
      'deno.json': '{\n  // one version for the repository\n  "version": "1.2.3",\n' +
        '  "workspace": ["./cli", "./packages/*"],\n}\n',
      'cli/deno.json': '{\n  "name": "@acme/cli",\n  "version": "0.1.0"\n}\n',
      'packages/a/deno.json': '{\n  "name": "@acme/a",\n  "version": "0.1.0"\n}\n',
      'packages/b/package.json': '{\n  "name": "@acme/b",\n  "version": "0.1.0"\n}\n',
      'packages/fixtures/data.json': '{ "version": "9.9.9" }\n',
      '.pls/versions.json': '{".":{"version":"1.2.3"},"packages/a":"0.1.0"}\n',
      'CHANGELOG.md': '# Changelog\n\n## 1.2.3\n\n- first release\n',
    };
    for (const [path, content] of Object.entries(files)) {
      const full = join(repo, ...path.split('/'));
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content);
    }
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'chore: release v1.2.3');
    await git(repo, 'tag', 'v1.2.3');
    await writeFile(join(repo, 'packages', 'a', 'mod.ts'), 'a\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'feat(a): add mod');
    await git(repo, 'push', '-q', 'origin', 'main', 'v1.2.3');

    await t.test('prep: the release commit gives every member manifest the version', async () => {
      const prep = await pls(['prep', '--execute']);

      assert.deepEqual(
        (prep.json as { workspaceManifests: string[] }).workspaceManifests,
        MEMBER_MANIFESTS,
      );
      assert.equal(
        prep.stdout.includes(`Workspace members: ${MEMBER_MANIFESTS.join(', ')}\n`),
        true,
        prep.stdout,
      );

      const branch = await releaseBranch();
      for (const path of ['deno.json', ...MEMBER_MANIFESTS]) {
        assert.equal(versionOf(await branch.file(path)), '1.3.0', path);
      }
      const denoJson = await branch.file('deno.json');
      assert.equal(denoJson.includes('// one version for the repository'), true, denoJson);
      assert.deepEqual(JSON.parse(await branch.file('.pls/versions.json')), {
        '.': { version: '1.3.0' },
        'packages/a': { version: '1.3.0' },
      });
      assert.deepEqual(
        (await git(repo, 'diff', '--name-only', 'main', 'FETCH_HEAD')).split('\n').sort(),
        ['.pls/versions.json', 'CHANGELOG.md', 'deno.json', ...MEMBER_MANIFESTS].sort(),
      );
    });

    await t.test('sync: the version chosen in the PR goes to every member manifest', async () => {
      const pr = await api('GET', '/pulls/1');
      await api('PATCH', '/pulls/1', {
        body: jsonString(pr, 'body').replace('- [ ] 2.0.0 ', '- [x] 2.0.0 '),
      });

      const sync = await pls(['sync', '--pr=1']);
      assert.equal((sync.json as { synced: boolean }).synced, true);

      const branch = await releaseBranch();
      for (const path of ['deno.json', ...MEMBER_MANIFESTS]) {
        assert.equal(versionOf(await branch.file(path)), '2.0.0', path);
      }
      assert.equal(await branch.file('packages/fixtures/data.json'), '{ "version": "9.9.9" }');
    });
  } finally {
    await sim.close();
    await removeDir(work);
    await removeDir(home);
  }
});
