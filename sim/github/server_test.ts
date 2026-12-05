/**
 * Tests of the simulator itself: the GitHub behaviours scenarios rely on.
 */

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import {
  gitEnvironment,
  jsonArray,
  jsonAt,
  jsonNumber,
  jsonString,
  makeTempDir,
  removeDir,
  runProgram,
} from '../../tests/e2e/test_helpers.ts';
import { Runner } from '../actions/runner.ts';
import { ProxyClient } from './client.ts';
import type { Repo, Token } from './model.ts';
import { GitHubSim } from './server.ts';

interface Fixture {
  sim: GitHubSim;
  repo: Repo;
  pat: Token;
  work: string;
  home: string;
  /** Run git in `work`: its exit code, and its output (stdout, then stderr). */
  git(args: string[], env?: Record<string, string>): Promise<{ code: number; out: string }>;
  /** Run git commands in `work` one after the other. Each must succeed. */
  gitAll(...commands: string[][]): Promise<void>;
  api(
    method: string,
    path: string,
    body?: unknown,
    token?: string,
  ): Promise<{ status: number; json: unknown }>;
  close(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const sim = await GitHubSim.start();
  const repo = await sim.model.createRepo('acme', 'widget');
  const pat = sim.model.mintToken('pat', sim.model.user('maintainer'));
  const work = await makeTempDir('pls-sim-test-');
  const home = await makeTempDir('pls-sim-test-');
  const gitEnv = await gitEnvironment(join(home, 'gitconfig'));
  const url = sim.gitUrl('acme', 'widget').replace(
    'http://',
    `http://x-access-token:${pat.value}@`,
  );
  const git = async (args: string[], env: Record<string, string> = {}) => {
    const o = await runProgram('git', args, {
      cwd: work,
      env: { ...gitEnv, ...env },
      clearEnv: true,
    });
    return { code: o.code, out: o.stdout + o.stderr };
  };
  const gitAll = async (...commands: string[][]) => {
    for (const args of commands) {
      const o = await git(args);
      assert.equal(o.code, 0, `git ${args.join(' ')}\n${o.out}`);
    }
  };
  const api = async (method: string, path: string, body?: unknown, token = pat.value) => {
    const res = await fetch(sim.url + path, {
      method,
      headers: { authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  await gitAll(['init', '-q', '-b', 'main', '.'], ['remote', 'add', 'origin', url]);
  await writeFile(join(work, 'a.txt'), 'one\n');
  await gitAll(['add', '-A'], ['commit', '-qm', 'feat: one'], ['push', '-q', 'origin', 'main']);
  return {
    sim,
    repo,
    pat,
    work,
    home,
    git,
    gitAll,
    api,
    close: async () => {
      await sim.close();
      await removeDir(work);
      await removeDir(home);
    },
  };
}

/** Push a branch with one commit and open a pull request for it. */
async function openPR(f: Fixture, branch: string, message = 'fix: change'): Promise<number> {
  await f.gitAll(['checkout', '-q', '-b', branch, 'main']);
  await writeFile(join(f.work, `${branch}.txt`), `${branch}\n`);
  await f.gitAll(
    ['add', '-A'],
    ['commit', '-qm', message, '-m', 'body text'],
    ['push', '-q', 'origin', branch],
    ['checkout', '-q', 'main'],
  );
  const pr = await f.api('POST', '/repos/acme/widget/pulls', {
    title: 'A change',
    head: branch,
    base: 'main',
  });
  assert.equal(pr.status, 201);
  return jsonNumber(pr.json, 'number');
}

test('sim: git push and the REST API share one repository', async () => {
  const f = await fixture();
  try {
    const ref = await f.api('GET', '/repos/acme/widget/git/ref/heads/main');
    const local = (await f.git(['rev-parse', 'HEAD'])).out.trim();
    assert.equal(jsonAt(ref.json, 'object', 'sha'), local);
    const file = await f.api('GET', '/repos/acme/widget/contents/a.txt');
    assert.equal(atob(jsonString(file.json, 'content').replace(/\n/g, '')), 'one\n');
  } finally {
    await f.close();
  }
});

test('sim: squash, merge and rebase produce what GitHub produces', async (t) => {
  const f = await fixture();
  try {
    await t.test('squash: one commit, subject with PR number, body from the commit', async () => {
      const n = await openPR(f, 'squash-me', 'fix: squashed');
      const merged = await f.api('PUT', `/repos/acme/widget/pulls/${n}/merge`, {
        merge_method: 'squash',
      });
      const c = await f.repo.git.commit(jsonString(merged.json, 'sha'));
      assert.equal(c?.message, `fix: squashed (#${n})\n\nbody text`);
      assert.equal(c?.parents.length, 1);
      assert.equal(c?.committer.name, 'GitHub');
    });
    await t.test('merge: two parents and the standard subject', async () => {
      const n = await openPR(f, 'merge-me');
      const merged = await f.api('PUT', `/repos/acme/widget/pulls/${n}/merge`, {
        merge_method: 'merge',
      });
      const c = await f.repo.git.commit(jsonString(merged.json, 'sha'));
      assert.equal(c?.parents.length, 2);
      assert.ok(c?.message.startsWith(`Merge pull request #${n} from acme/merge-me`));
    });
    await t.test('rebase: original message, new SHA, merger as committer', async () => {
      const n = await openPR(f, 'rebase-me', 'fix: rebased');
      const head = jsonString(
        (await f.api('GET', `/repos/acme/widget/pulls/${n}`)).json,
        'head',
        'sha',
      );
      const merged = await f.api('PUT', `/repos/acme/widget/pulls/${n}/merge`, {
        merge_method: 'rebase',
      });
      const c = await f.repo.git.commit(jsonString(merged.json, 'sha'));
      assert.ok(jsonAt(merged.json, 'sha') !== head);
      assert.equal(c?.message, 'fix: rebased\n\nbody text');
      assert.equal(c?.committer.name, 'maintainer');
    });
  } finally {
    await f.close();
  }
});

test('sim: pull request and ref validation errors', async () => {
  const f = await fixture();
  try {
    const n = await openPR(f, 'topic');
    const again = await f.api('POST', '/repos/acme/widget/pulls', {
      title: 'x',
      head: 'topic',
      base: 'main',
    });
    assert.equal(again.status, 422);
    assert.ok(
      jsonString(again.json, 'errors', '0', 'message').includes('A pull request already exists'),
    );

    // A description above 65,536 characters is refused on creation and on edit.
    await f.gitAll(['checkout', '-q', '-b', 'long', 'main']);
    await writeFile(join(f.work, 'long.txt'), 'long\n');
    await f.gitAll(
      ['add', '-A'],
      ['commit', '-qm', 'fix: long'],
      ['push', '-q', 'origin', 'long'],
      ['checkout', '-q', 'main'],
    );
    const tooLong = 'x'.repeat(65537);
    const opened = await f.api('POST', '/repos/acme/widget/pulls', {
      title: 'x',
      head: 'long',
      base: 'main',
      body: tooLong,
    });
    assert.equal(opened.status, 422);
    assert.equal(
      jsonAt(opened.json, 'errors', '0', 'message'),
      'body is too long (maximum is 65536 characters)',
    );
    const edited = await f.api('PATCH', `/repos/acme/widget/pulls/${n}`, { body: tooLong });
    assert.equal(edited.status, 422);
    const atLimit = await f.api('PATCH', `/repos/acme/widget/pulls/${n}`, {
      body: tooLong.slice(1),
    });
    assert.equal(atLimit.status, 200);

    const main = jsonString(
      (await f.api('GET', '/repos/acme/widget/git/ref/heads/main')).json,
      'object',
      'sha',
    );
    const dup = await f.api('POST', '/repos/acme/widget/git/refs', {
      ref: 'refs/heads/topic',
      sha: main,
    });
    assert.equal(dup.status, 422);
    assert.equal(jsonAt(dup.json, 'message'), 'Reference already exists');

    // Pointing the head at base leaves no commits to merge: GitHub closes the pull request.
    await f.api('PATCH', '/repos/acme/widget/git/refs/heads/topic', { sha: main, force: true });
    assert.equal(
      jsonAt((await f.api('GET', `/repos/acme/widget/pulls/${n}`)).json, 'state'),
      'closed',
    );
  } finally {
    await f.close();
  }
});

test('sim: releases create tags, reject duplicates, and drafts stay invisible', async () => {
  const f = await fixture();
  try {
    const created = await f.api('POST', '/repos/acme/widget/releases', { tag_name: 'v1.0.0' });
    assert.equal(created.status, 201);
    assert.ok(
      (await f.git(['ls-remote', 'origin', 'refs/tags/v1.0.0'])).out.includes('refs/tags/v1.0.0'),
    );
    const dup = await f.api('POST', '/repos/acme/widget/releases', { tag_name: 'v1.0.0' });
    assert.equal(jsonAt(dup.json, 'errors', '0', 'code'), 'already_exists');
    await f.api('POST', '/repos/acme/widget/releases', { tag_name: 'v2.0.0', draft: true });
    assert.equal((await f.api('GET', '/repos/acme/widget/releases/tags/v2.0.0')).status, 404);
    assert.equal((await f.api('GET', '/repos/acme/widget/git/ref/tags/v2.0.0')).status, 404);
  } finally {
    await f.close();
  }
});

test('sim: rulesets apply to git pushes and API writes alike', async () => {
  const f = await fixture();
  try {
    f.repo.settings.restrict_tag_creation = { pattern: /^v/, bypass: ['app'] };
    f.repo.settings.immutable_releases = true;
    await f.gitAll(['tag', 'v9.9.9']);
    const pushed = await f.git(['push', 'origin', 'v9.9.9']);
    assert.notEqual(pushed.code, 0, pushed.out);
    assert.match(
      pushed.out,
      /remote: error: GH013: Repository rule violations found for refs\/tags\/v9\.9\.9\.\s*\n/,
    );
    assert.match(
      pushed.out,
      /remote: - Cannot create ref due to creations being restricted\.\s*\n/,
    );
    assert.match(
      pushed.out,
      / ! \[remote rejected\] v9\.9\.9 -> v9\.9\.9 \(push declined due to repository rule violations\)/,
    );
    assert.equal((await f.api('GET', '/repos/acme/widget/git/ref/tags/v9.9.9')).status, 404);
    const main = jsonString(
      (await f.api('GET', '/repos/acme/widget/git/ref/heads/main')).json,
      'object',
      'sha',
    );
    const viaApi = await f.api('POST', '/repos/acme/widget/git/refs', {
      ref: 'refs/tags/v9.9.9',
      sha: main,
    });
    assert.equal(viaApi.status, 422);

    // An App may create the tag, by push or through a release; publishing a release then
    // locks it, for pushes as for the API.
    const app = f.sim.model.mintToken('app', f.sim.model.user('release-app[bot]', 'Bot'), {
      contents: 'write',
    });
    const asApp = f.sim.gitUrl('acme', 'widget').replace(
      'http://',
      `http://x-access-token:${app.value}@`,
    );
    await f.gitAll(['push', '-q', asApp, 'v9.9.9']);
    assert.equal(
      (await f.api('POST', '/repos/acme/widget/releases', { tag_name: 'v1.0.0' }, app.value))
        .status,
      201,
    );
    const moved = await f.api(
      'DELETE',
      '/repos/acme/widget/git/refs/tags/v1.0.0',
      undefined,
      app.value,
    );
    assert.equal(moved.status, 422);
    assert.equal(
      jsonAt(moved.json, 'errors', '0', 'message'),
      'tag v1.0.0 is locked by an immutable release',
    );
    await f.gitAll(['fetch', '-q', 'origin', 'tag', 'v1.0.0']);
    const deleted = await f.git(['push', asApp, ':refs/tags/v1.0.0']);
    assert.notEqual(deleted.code, 0, deleted.out);
    assert.match(deleted.out, /remote: - tag v1\.0\.0 is locked by an immutable release\s*\n/);

    // A push is all or nothing: the branch that breaks no rule is rejected with the tag.
    await f.gitAll(['tag', 'v9.9.8']);
    const both = await f.git(['push', 'origin', 'HEAD:refs/heads/feature', 'v9.9.8']);
    assert.notEqual(both.code, 0, both.out);
    assert.match(both.out, /\[remote rejected\] HEAD -> feature \(push declined/);
    assert.match(both.out, /\[remote rejected\] v9\.9\.8 -> v9\.9\.8 \(push declined/);
    assert.equal((await f.api('GET', '/repos/acme/widget/git/ref/heads/feature')).status, 404);

    // A protected branch takes changes through pull requests only.
    f.repo.settings.protected_branches = [{ pattern: /^main$/, bypass: ['merge'] }];
    await writeFile(join(f.work, 'b.txt'), 'two\n');
    await f.gitAll(['add', '-A'], ['commit', '-qm', 'feat: two']);
    const direct = await f.git(['push', 'origin', 'main']);
    assert.notEqual(direct.code, 0, direct.out);
    assert.match(
      direct.out,
      /remote: error: GH013: Repository rule violations found for refs\/heads\/main\.\s*\n/,
    );
    assert.match(direct.out, /remote: - Changes must be made through a pull request\.\s*\n/);
    assert.equal(
      jsonAt((await f.api('GET', '/repos/acme/widget/git/ref/heads/main')).json, 'object', 'sha'),
      main,
    );
  } finally {
    await f.close();
  }
});

// Checked against api.github.com on 2026-11-29 (SAM-77): 1,048,575 bytes come
// with base64 content, 1,048,576 bytes and more with none, for the default and
// the object media type alike.
test('sim: the contents API carries no content from 1 MiB on', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.work, 'below.txt'), 'x'.repeat(1048575));
    await writeFile(join(f.work, 'limit.txt'), 'x'.repeat(1048576));
    await f.gitAll(['add', '-A'], ['commit', '-qm', 'chore: big'], [
      'push',
      '-q',
      'origin',
      'main',
    ]);
    const below = await f.api('GET', '/repos/acme/widget/contents/below.txt');
    assert.equal(jsonAt(below.json, 'encoding'), 'base64');
    assert.equal(jsonAt(below.json, 'size'), 1048575);

    const limit = await f.api('GET', '/repos/acme/widget/contents/limit.txt');
    assert.equal(jsonAt(limit.json, 'encoding'), 'none');
    assert.equal(jsonAt(limit.json, 'content'), '');
    assert.equal(jsonAt(limit.json, 'size'), 1048576);
  } finally {
    await f.close();
  }
});

test('sim: transport faults reach the client as transport errors', async () => {
  const f = await fixture();
  try {
    f.sim.fault({
      name: 'lost',
      method: 'POST',
      path: /\/releases$/,
      action: { type: 'lost-response' },
    });
    await assert.rejects(() =>
      f.api('POST', '/repos/acme/widget/releases', { tag_name: 'v1.0.0' })
    );
    // The write happened although the client saw an error.
    assert.equal(f.repo.releases.length, 1);
    f.sim.net.down = true;
    await assert.rejects(() => fetch(`${f.sim.url}/rate_limit`));
  } finally {
    await f.close();
  }
});

test('sim: Actions trigger rules, shallow checkout and token lifetime', async () => {
  const f = await fixture();
  try {
    const runner = new Runner(f.sim, f.repo);
    runner.secrets.set('PAT', f.pat.value);
    const tokenFile = join(f.home, 'token');
    const release = (tokenEnv: 'GITHUB_TOKEN' | 'PAT') =>
      `curl -fsS -X POST -H "authorization: Bearer $TOKEN" "$GITHUB_API_URL/repos/acme/widget/releases" ` +
      `-d '{"tag_name":"${tokenEnv === 'PAT' ? 'v2.0.0' : 'v1.0.0'}"}' >/dev/null`;
    runner.workflows = [
      {
        name: 'release with GITHUB_TOKEN',
        on: [{ event: 'push', branches: ['main'] }],
        permissions: { contents: 'write' },
        steps: [
          {
            id: 'depth',
            name: 'depth',
            run: 'echo "commits=$(git rev-list --count HEAD)" >> "$GITHUB_OUTPUT"',
          },
          { name: 'release', run: release('GITHUB_TOKEN'), env: { TOKEN: { githubToken: true } } },
          {
            name: 'save token',
            run: 'echo "$TOKEN" > "$TOKEN_FILE"',
            // Forward slashes, which bash on Windows reads as Node writes them.
            env: { TOKEN: { githubToken: true }, TOKEN_FILE: tokenFile.replaceAll('\\', '/') },
          },
        ],
      },
      {
        name: 'release with PAT',
        on: [{ event: 'push', branches: ['main'] }],
        checkout: false,
        steps: [{ name: 'release', run: release('PAT'), env: { TOKEN: { secret: 'PAT' } } }],
      },
      {
        name: 'publish',
        on: [{ event: 'release', types: ['published'] }],
        checkout: false,
        steps: [{ name: 'publish', run: 'true' }],
      },
    ];
    await writeFile(join(f.work, 'a.txt'), 'two\n');
    await f.gitAll(['add', '-A'], ['commit', '-qm', 'fix: two'], ['push', '-q', 'origin', 'main']);
    while (runner.pending.length > 0) await runner.drain();

    const first = runner.runs.find((r) => r.workflow === 'release with GITHUB_TOKEN')!;
    assert.equal(first.conclusion, 'success');
    assert.equal(first.outputs.depth.commits, '1', 'default checkout is one commit deep');
    // Only the release created with the PAT started the publish workflow.
    const publishes = runner.runs.filter((r) => r.workflow === 'publish');
    assert.equal(publishes.length, 1);
    assert.equal(publishes[0].ref, 'refs/tags/v2.0.0');
    assert.ok(
      runner.suppressed.some((s) => s.workflow === 'publish' && s.reason.includes('GITHUB_TOKEN')),
    );
    // A PAT secret reaches the run as a copy bound to it: its calls are counted as the run's.
    const patRun = runner.runs.find((r) => r.workflow === 'release with PAT')!;
    assert.ok(runner.callsOf(patRun).some((c) => c.method === 'POST' && c.tokenKind === 'pat'));
    // The run's token no longer works.
    const stale = (await readFile(tokenFile, 'utf8')).trim();
    assert.equal((await f.api('GET', '/repos/acme/widget', undefined, stale)).status, 401);
  } finally {
    await f.close();
  }
});

test('sim: answers for github.com and api.github.com through its HTTPS proxy', async () => {
  const f = await fixture();
  const github = f.sim.endpoints('github.com');
  const client = new ProxyClient(github.env.HTTPS_PROXY, await readFile(f.sim.caFile, 'utf8'));
  try {
    const header = `AUTHORIZATION: basic ${btoa(`x-access-token:${f.pat.value}`)}`;
    const clone = await f.git(
      [
        // Git for Windows can also use Windows' own TLS, which does not read GIT_SSL_CAINFO.
        ...(process.platform === 'win32' ? ['-c', 'http.sslBackend=openssl'] : []),
        '-c',
        `http.https://github.com/.extraheader=${header}`,
        'clone',
        '-q',
        github.remote('acme', 'widget'),
        'clone',
      ],
      { HTTPS_PROXY: github.env.HTTPS_PROXY, GIT_SSL_CAINFO: github.env.GIT_SSL_CAINFO },
    );
    assert.equal(clone.code, 0, clone.out);
    assert.equal((await readFile(join(f.work, 'clone', 'a.txt'), 'utf8')).trim(), 'one');

    const res = await client.fetch('https://api.github.com/repos/acme/widget', {
      headers: { authorization: `Bearer ${f.pat.value}` },
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(jsonString(body, 'url'), 'https://api.github.com/repos/acme/widget');
    assert.equal(jsonString(body, 'html_url'), 'https://github.com/acme/widget');

    // Any other host is refused, and the attempt is recorded as something not simulated.
    await assert.rejects(() => client.fetch('https://example.com/'));
    assert.ok(
      f.sim.calls.some((c) => c.route.startsWith('CONNECT example.com:443') && c.unimplemented),
    );
  } finally {
    await f.close();
  }
});

test(
  'sim: a run for a merged pull request checks out the merge commit',
  async () => {
    const f = await fixture();
    try {
      const runner = new Runner(f.sim, f.repo);
      runner.workflows = [{
        name: 'on merge',
        on: [{ event: 'pull_request', types: ['closed'], branches: ['main'] }],
        steps: [{
          id: 'head',
          name: 'head',
          run: 'echo "sha=$(git rev-parse HEAD)" >> "$GITHUB_OUTPUT"\n' +
            'echo "env=$GITHUB_SHA" >> "$GITHUB_OUTPUT"',
        }],
      }];
      const number = await openPR(f, 'feature');
      const merged = await f.api('PUT', `/repos/acme/widget/pulls/${number}/merge`, {
        merge_method: 'squash',
      });
      assert.equal(merged.status, 200);
      await runner.drain();
      const run = runner.runs.find((r) => r.workflow === 'on merge')!;
      assert.equal(run.conclusion, 'success');
      assert.equal(run.outputs.head.sha, jsonAt(merged.json, 'sha'));
      assert.equal(run.outputs.head.env, jsonAt(merged.json, 'sha'));
    } finally {
      await f.close();
    }
  },
);

test('sim: the pull request API takes a branch as refs/heads/<name> too', async () => {
  const f = await fixture();
  try {
    await f.gitAll(['checkout', '-q', '-b', 'release']);
    await writeFile(join(f.work, 'r.txt'), 'r\n');
    await f.gitAll(
      ['add', '-A'],
      ['commit', '-qm', 'chore: release'],
      ['push', '-q', 'origin', 'release'],
      ['checkout', '-q', 'main'],
    );
    const created = await f.api('POST', '/repos/acme/widget/pulls', {
      title: 'Release',
      head: 'refs/heads/release',
      base: 'refs/heads/main',
    });
    assert.equal(created.status, 201);
    assert.equal(jsonAt(created.json, 'head', 'ref'), 'release');
    assert.equal(jsonAt(created.json, 'base', 'ref'), 'main');
    const found = await f.api('GET', '/repos/acme/widget/pulls?head=acme:refs/heads/release');
    assert.deepEqual(jsonArray(found.json).map((pr) => jsonNumber(pr, 'number')), [
      jsonAt(created.json, 'number'),
    ]);
  } finally {
    await f.close();
  }
});
