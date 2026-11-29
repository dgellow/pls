/**
 * E2E test of a workspace released in lockstep through a release PR: `pls
 * prep` and `pls sync` run as a CI job runs them, against the simulated
 * GitHub of sim/github, and give every member manifest the version.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import { parse as parseJsonc } from '@std/jsonc';
import { GitHubSim } from '../../sim/github/server.ts';
import { plsCommand } from './test_helpers.ts';

/** Member manifests of the fixture, in the order pls reads them. */
const MEMBER_MANIFESTS = ['cli/deno.json', 'packages/a/deno.json', 'packages/b/package.json'];

Deno.test('e2e: prep and sync give the members of a Deno workspace the version', async (t) => {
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
    const remote = sim.gitUrl('acme', 'widget').replace(
      'http://',
      `http://x-access-token:${pat.value}@`,
    );

    const sh = async (script: string): Promise<string> => {
      const o = await new Deno.Command('bash', {
        args: ['-c', script],
        cwd: work,
        env: {
          PATH: Deno.env.get('PATH') ?? '',
          HOME: home,
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_NOSYSTEM: '1',
          NO_PROXY: '127.0.0.1',
          no_proxy: '127.0.0.1',
        },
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
    // Run in a fresh clone of main, as a CI job does: stdout and the JSON file.
    const pls = async (args: string[]): Promise<{ stdout: string; json: unknown }> => {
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
      const stdout = new TextDecoder().decode(o.stdout);
      assertEquals(o.code, 0, stdout + new TextDecoder().decode(o.stderr));
      return { stdout, json: JSON.parse(await Deno.readTextFile(`${clone}/out.json`)) };
    };
    // A file as the release branch holds it, and the files its commit changes.
    const releaseBranch = async (): Promise<{ file: (p: string) => Promise<string> }> => {
      await sh('cd repo && git fetch -q origin pls-release');
      return { file: (path) => sh(`cd repo && git show 'FETCH_HEAD:${path}'`) };
    };
    const versionOf = (text: string) => (parseJsonc(text) as { version: string }).version;

    // A Deno workspace: one member named, the others matched by "packages/*".
    // packages/fixtures holds no manifest, so it is no package.
    await sh(`git init -q -b main repo && cd repo && git remote add origin '${remote}'`);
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
      const full = `${work}/repo/${path}`;
      await Deno.mkdir(full.slice(0, full.lastIndexOf('/')), { recursive: true });
      await Deno.writeTextFile(full, content);
    }
    await sh(
      `cd repo && git add . && git commit -q -m 'chore: release v1.2.3' && git tag v1.2.3 && ` +
        `echo a > packages/a/mod.ts && git add . && git commit -q -m 'feat(a): add mod' && ` +
        `git push -q origin main v1.2.3`,
    );

    await t.step('prep: the release commit gives every member manifest the version', async () => {
      const prep = await pls(['prep', '--execute']);

      assertEquals(
        (prep.json as { workspaceManifests: string[] }).workspaceManifests,
        MEMBER_MANIFESTS,
      );
      assertStringIncludes(prep.stdout, `Workspace members: ${MEMBER_MANIFESTS.join(', ')}\n`);

      const branch = await releaseBranch();
      for (const path of ['deno.json', ...MEMBER_MANIFESTS]) {
        assertEquals(versionOf(await branch.file(path)), '1.3.0', path);
      }
      assertStringIncludes(await branch.file('deno.json'), '// one version for the repository');
      assertEquals(JSON.parse(await branch.file('.pls/versions.json')), {
        '.': { version: '1.3.0' },
        'packages/a': { version: '1.3.0' },
      });
      assertEquals(
        (await sh('cd repo && git diff --name-only main FETCH_HEAD')).split('\n').sort(),
        ['.pls/versions.json', 'CHANGELOG.md', 'deno.json', ...MEMBER_MANIFESTS].sort(),
      );
    });

    await t.step('sync: the version chosen in the PR goes to every member manifest', async () => {
      const pr = await api('GET', '/pulls/1');
      await api('PATCH', '/pulls/1', { body: pr.body.replace('- [ ] 2.0.0 ', '- [x] 2.0.0 ') });

      const sync = await pls(['sync', '--pr=1']);
      assertEquals((sync.json as { synced: boolean }).synced, true);

      const branch = await releaseBranch();
      for (const path of ['deno.json', ...MEMBER_MANIFESTS]) {
        assertEquals(versionOf(await branch.file(path)), '2.0.0', path);
      }
      assertEquals(await branch.file('packages/fixtures/data.json'), '{ "version": "9.9.9" }');
    });
  } finally {
    client.close();
    await sim.close();
    await Deno.remove(work, { recursive: true });
    await Deno.remove(home, { recursive: true });
  }
});
