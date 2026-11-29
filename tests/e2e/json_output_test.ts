/**
 * E2E test of the files `--json-output` writes: what programs that run pls
 * (CI steps, pls-hosted) read. `pls prep`, `pls sync` and `pls release` run
 * as a CI job runs them, against the simulated GitHub of sim/github.
 */

import { assertEquals } from '@std/assert';
import { GitHubSim } from '../../sim/github/server.ts';
import { plsCommand } from './test_helpers.ts';

Deno.test('e2e: --json-output of prep, sync and release', async (t) => {
  const sim = await GitHubSim.start();
  // The test reads GitHub as pls reaches it: at api.github.com through the
  // proxy. The simulator answers with URLs of the host it was asked for.
  const github = sim.endpoints('github.com');
  const client = Deno.createHttpClient({
    proxy: { url: github.env.HTTPS_PROXY },
    caCerts: [await Deno.readTextFile(sim.caFile)],
  });
  const work = await Deno.makeTempDir();
  const home = await Deno.makeTempDir();

  try {
    await sim.model.createRepo('acme', 'widget');
    const pat = sim.model.mintToken('pat', sim.model.user('maintainer'));
    await Deno.writeTextFile(`${home}/.gitconfig`, '[user]\n\tname = m\n\temail = m@example.com\n');
    const env = {
      PATH: Deno.env.get('PATH') ?? '',
      HOME: home,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      NO_PROXY: '127.0.0.1',
      no_proxy: '127.0.0.1',
    };
    const sh = async (script: string): Promise<string> => {
      const o = await new Deno.Command('bash', {
        args: ['-c', script],
        cwd: work,
        env,
        clearEnv: true,
        stdout: 'piped',
        stderr: 'piped',
      }).output();
      const out = new TextDecoder().decode(o.stdout);
      assertEquals(o.code, 0, `${script}\n${out}${new TextDecoder().decode(o.stderr)}`);
      return out.trim();
    };
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${github.api}/repos/acme/widget${path}`, {
        client,
        method,
        headers: { Authorization: `Bearer ${pat.value}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      assertEquals(res.ok, true, `${method} ${path}: ${res.status}`);
      return await res.json();
    };
    // Run in a fresh clone of main, as a CI job does, and return the JSON file.
    const pls = async (args: string[]) => {
      const clone = await Deno.makeTempDir({ dir: work });
      await sh(`git clone -q '${remote}' '${clone}'`);
      const [program, ...command] = plsCommand();
      const o = await new Deno.Command(program, {
        args: [
          ...command,
          ...args,
          '--owner=acme',
          '--repo=widget',
          '--json-output=out.json',
        ],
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
        stdout: 'piped',
        stderr: 'piped',
      }).output();
      const decode = (b: Uint8Array) => new TextDecoder().decode(b);
      assertEquals(o.code, 0, decode(o.stdout) + decode(o.stderr));
      return JSON.parse(await Deno.readTextFile(`${clone}/out.json`));
    };

    const remote = sim.gitUrl('acme', 'widget').replace(
      'http://',
      `http://x-access-token:${pat.value}@`,
    );
    await sh(`git init -q -b main repo && cd repo && git remote add origin '${remote}'`);
    await sh(
      `cd repo && mkdir .pls && echo '{".":{"version":"1.2.3"}}' > .pls/versions.json && ` +
        `printf '# Changelog\\n\\n## 1.2.3\\n\\n- first release\\n' > CHANGELOG.md && ` +
        `git add . && git commit -q -m 'chore: release v1.2.3' && git tag v1.2.3 && ` +
        `echo a > a && git add a && git commit -q -m 'feat: add a' && ` +
        `git push -q origin main v1.2.3`,
    );
    const featRev = await sh('cd repo && git rev-parse HEAD');

    await t.step('prep: the PR and the bump with its commits', async () => {
      const prep = await pls(['prep', '--execute']);
      const pr = await api('GET', '/pulls/1');
      assertEquals(prep, {
        pr: {
          number: 1,
          title: 'chore: release v1.3.0',
          body: pr.body,
          branch: 'pls-release',
          url: pr.html_url,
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

    await t.step('sync: the versions and the bump the release commit records', async () => {
      const pr = await api('GET', '/pulls/1');
      await api('PATCH', '/pulls/1', { body: pr.body.replace('- [ ] 2.0.0 ', '- [x] 2.0.0 ') });

      assertEquals(await pls(['sync', '--pr=1']), {
        synced: true,
        oldVersion: '1.3.0',
        newVersion: '2.0.0',
        bump: { from: '1.2.3', to: '2.0.0', type: 'major' },
      });
      const head = await api('GET', '/commits/pls-release');
      assertEquals(
        head.commit.message.endsWith(
          '---pls-release---\nversion: 2.0.0\nfrom: 1.2.3\ntype: major\n---pls-release---',
        ),
        true,
        head.commit.message,
      );

      assertEquals(await pls(['sync', '--pr=1']), {
        synced: false,
        oldVersion: '2.0.0',
        newVersion: '2.0.0',
        bump: null,
      });
    });

    await t.step('release: the version, its tag and the GitHub Release', async () => {
      await api('PUT', '/pulls/1/merge', { merge_method: 'rebase' });

      const release = await pls(['release']);
      const published = await api('GET', '/releases/tags/v2.0.0');
      assertEquals(release, {
        released: true,
        published: false,
        version: '2.0.0',
        tag: 'v2.0.0',
        url: published.html_url,
        alreadyExists: false,
        recovered: false,
        branchSynced: false,
        branchSyncError: null,
      });
    });
  } finally {
    client.close();
    await sim.close();
    await Deno.remove(work, { recursive: true });
    await Deno.remove(home, { recursive: true });
  }
});
