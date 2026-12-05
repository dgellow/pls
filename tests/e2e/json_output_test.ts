/**
 * E2E test of the files `--json-output` writes: what programs that run pls
 * (CI steps, pls-hosted) read. `pls prep`, `pls sync` and `pls release` run
 * as a CI job runs them, against the simulated GitHub of sim/github.
 */

import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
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

test('e2e: --json-output of prep, sync and release', async (t) => {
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
    // Run in a fresh clone of main, as a CI job does, and return the JSON file.
    const pls = async (args: string[]) => {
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
          // pls reads GITHUB_TOKEN and GITHUB_API_URL only. The rest of the
          // environment stays, as in the CLI tests: Deno needs its cache.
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
      return JSON.parse(await readFile(join(clone, 'out.json'), 'utf8'));
    };

    const remote = sim.gitUrl('acme', 'widget').replace(
      'http://',
      `http://x-access-token:${pat.value}@`,
    );
    const repo = join(work, 'repo');
    await git(work, 'init', '-q', '-b', 'main', 'repo');
    await git(repo, 'remote', 'add', 'origin', remote);
    await mkdir(join(repo, '.pls'));
    await writeFile(join(repo, '.pls', 'versions.json'), '{".":{"version":"1.2.3"}}\n');
    await writeFile(join(repo, 'CHANGELOG.md'), '# Changelog\n\n## 1.2.3\n\n- first release\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'chore: release v1.2.3');
    await git(repo, 'tag', 'v1.2.3');
    await writeFile(join(repo, 'a'), 'a\n');
    await git(repo, 'add', 'a');
    await git(repo, 'commit', '-q', '-m', 'feat: add a');
    await git(repo, 'push', '-q', 'origin', 'main', 'v1.2.3');
    const featRev = await git(repo, 'rev-parse', 'HEAD');

    await t.test('prep: the PR and the bump with its commits', async () => {
      const prep = await pls(['prep', '--execute']);
      const pr = await api('GET', '/pulls/1');
      assert.deepEqual(prep, {
        pr: {
          number: 1,
          title: 'chore: release v1.3.0',
          body: jsonString(pr, 'body'),
          branch: 'pls-release',
          url: jsonString(pr, 'html_url'),
        },
        bump: {
          from: '1.2.3',
          to: '1.3.0',
          type: 'minor',
          commits: [{
            rev: featRev,
            type: 'feat',
            scope: null,
            description: 'add a',
            breaking: false,
            breakingNotes: [],
            body: null,
            merge: false,
          }],
        },
        workspaceManifests: [],
        dryRun: false,
      });
    });

    await t.test('sync: the versions and the bump the release commit records', async () => {
      const pr = await api('GET', '/pulls/1');
      await api('PATCH', '/pulls/1', {
        body: jsonString(pr, 'body').replace('- [ ] 2.0.0 ', '- [x] 2.0.0 '),
      });

      assert.deepEqual(await pls(['sync', '--pr=1']), {
        synced: true,
        oldVersion: '1.3.0',
        newVersion: '2.0.0',
        bump: { from: '1.2.3', to: '2.0.0', type: 'major' },
      });
      const message = jsonString(await api('GET', '/commits/pls-release'), 'commit', 'message');
      assert.equal(
        message.endsWith(
          '---pls-release---\nversion: 2.0.0\nfrom: 1.2.3\ntype: major\n---pls-release---',
        ),
        true,
        message,
      );

      assert.deepEqual(await pls(['sync', '--pr=1']), {
        synced: false,
        oldVersion: '2.0.0',
        newVersion: '2.0.0',
        bump: null,
      });
    });

    await t.test('release: the version, its tag and the GitHub Release', async () => {
      await api('PUT', '/pulls/1/merge', { merge_method: 'rebase' });

      const release = await pls(['release']);
      const published = await api('GET', '/releases/tags/v2.0.0');
      assert.deepEqual(release, {
        released: true,
        published: false,
        version: '2.0.0',
        tag: 'v2.0.0',
        url: jsonString(published, 'html_url'),
        alreadyExists: false,
        recovered: false,
        branchSynced: false,
        branchSyncError: null,
      });
    });
  } finally {
    await sim.close();
    await removeDir(work);
    await removeDir(home);
  }
});
