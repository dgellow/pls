/**
 * Tests of the scenario harness: what it must guarantee whatever a tool does.
 *
 * Deno's test runner fails a test that leaves a listener, a connection or a
 * subprocess open, and on Node one left open keeps the test process from
 * ending, which is what the first test relies on besides its own checks.
 */

import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { test } from 'node:test';
import type { Tool } from '../tools/tool.ts';
import { conventional } from '../tools/tool.ts';
import { headingNames } from './steps.ts';
import { World } from './world.ts';

function stubTool(adopt: Tool['adopt']): Tool {
  return {
    name: 'stub',
    capabilities: [],
    version: () => Promise.resolve('0'),
    adopt,
    workflows: () => [],
    change: (_w, change) => conventional(change),
    releasePR: () => undefined,
    tagName: (version) => `v${version}`,
    versionAt: () => Promise.resolve(null),
  };
}

test('world: a tool that cannot be adopted leaves no server behind', async () => {
  let port = 0;
  await assert.rejects(
    () =>
      World.create(stubTool((w) => {
        port = w.sim.port;
        throw new Error('tool binary is missing');
      })),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes('tool binary is missing'), error.message);
      return true;
    },
  );
  assert.ok(port > 0, 'the simulated GitHub was started before adoption');
  await assert.rejects(() => connect(port), { code: 'ECONNREFUSED' });
});

/** Open a TCP connection to 127.0.0.1:`port` and close it again. */
function connect(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve();
    });
    socket.once('error', reject);
  });
}

test('world: a request to the npm registry stays inside the simulator and is a gap', async () => {
  const w = await World.create(stubTool(async (w) => {
    await w.commit('chore: initial commit', { 'README.md': '# widget\n' });
    await w.sh('git push -q origin main');
  }));
  try {
    const registry = (await w.sh('npm config get registry')).trim();
    assert.equal(registry, w.sim.npmRegistryUrl);
    w.runner.workflows = [{
      name: 'publish',
      on: [{ event: 'push', branches: ['main'] }],
      steps: [{ name: 'ask the registry', run: 'npm view widget version' }],
    }];
    await w.land('feat: add export command');
    const calls = w.sim.calls.filter((c) => c.path.startsWith('/npm-registry/'));
    assert.ok(calls.length > 0, 'the registry request did not reach the simulator');
    assert.ok(calls.every((c) => c.unimplemented), 'registry requests must be reported as a gap');
  } finally {
    await w.close();
  }
});

test('steps: a changelog heading names a version only as a whole word', () => {
  assert.ok(headingNames('## 1.1.0', '1.1.0'));
  assert.ok(headingNames('## [1.1.0](http://host/compare/v1.0.0...v1.1.0) (2026-11-13)', '1.1.0'));
  assert.ok(headingNames('# v1.1.0', '1.1.0'), 'a tag names its version');
  assert.ok(
    headingNames('## [v1.1.1](https://host/compare/v1.1.0...v1.1.1) - 2026-11-29', '1.1.1'),
  );
  assert.ok(
    headingNames('## [v1.1.1](https://host/compare/v1.1.0...v1.1.1) - 2026-11-29', '1.1.0') ===
      false,
    'a compare link names the previous version, not the heading',
  );
  assert.ok(
    headingNames('## [1.1.1](http://host/compare/v1.1.0...v1.1.1) (2026-11-13)', '1.1.0') === false,
  );
  assert.ok(headingNames('## xv1.1.0', '1.1.0') === false, 'xv1.1.0 is one word');
  assert.ok(headingNames('## 11.1.0', '1.1.0') === false);
  assert.ok(headingNames('## 1.1.01', '1.1.0') === false);
  assert.ok(headingNames('## 1x1y0', '1.1.0') === false, 'a dot is not a wildcard');
  assert.ok(headingNames('- fixed in 1.1.0', '1.1.0') === false, 'not a heading');
  assert.ok(headingNames('## 1.1.0+build.5', '1.1.0+build.5'));
  assert.ok(headingNames('## 1.1.0\\d', '1.1.0\\d'), 'a backslash is plain text');
});
