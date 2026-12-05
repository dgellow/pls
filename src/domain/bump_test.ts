/**
 * Tests for version bump calculation.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calculateBump, classifyStep, determineBumpType, nextVersions } from './bump.ts';
import type { Commit, CommitType } from './types.ts';

const makeCommit = (
  type: CommitType | null,
  breaking = false,
): Commit => ({
  rev: 'abc123',
  type,
  scope: null,
  description: 'message',
  breaking,
  breakingNotes: [],
  body: null,
  merge: false,
});

test('determineBumpType', async (t) => {
  await t.test('returns major for breaking changes', () => {
    const commits = [makeCommit('feat', true)];
    assert.equal(determineBumpType(commits), 'major');
  });

  await t.test('returns major for any breaking change', () => {
    const commits = [
      makeCommit('feat'),
      makeCommit('fix'),
      makeCommit('chore', true), // breaking
    ];
    assert.equal(determineBumpType(commits), 'major');
  });

  await t.test('returns minor for feat commits', () => {
    const commits = [makeCommit('feat')];
    assert.equal(determineBumpType(commits), 'minor');
  });

  await t.test('returns minor for feat even with fix', () => {
    const commits = [
      makeCommit('fix'),
      makeCommit('feat'),
      makeCommit('fix'),
    ];
    assert.equal(determineBumpType(commits), 'minor');
  });

  await t.test('returns patch for fix commits only', () => {
    const commits = [makeCommit('fix')];
    assert.equal(determineBumpType(commits), 'patch');
  });

  await t.test('returns patch for perf commits', () => {
    const commits = [makeCommit('perf')];
    assert.equal(determineBumpType(commits), 'patch');
  });

  await t.test('returns patch for other commits', () => {
    // Per the implementation, any commits trigger patch
    const commits = [
      makeCommit('chore'),
      makeCommit('docs'),
      makeCommit('style'),
    ];
    assert.equal(determineBumpType(commits), 'patch');
  });

  await t.test('returns patch for commits without a type', () => {
    assert.equal(determineBumpType([makeCommit(null)]), 'patch');
  });

  await t.test('returns null for empty commits', () => {
    assert.equal(determineBumpType([]), null);
  });
});

test('calculateBump', async (t) => {
  await t.test('calculates major bump', () => {
    const commits = [makeCommit('feat', true)];
    const result = calculateBump('1.2.3', commits);

    assert.equal(result?.from, '1.2.3');
    assert.equal(result?.to, '2.0.0');
    assert.equal(result?.type, 'major');
    assert.equal(result?.commits.length, 1);
  });

  await t.test('calculates minor bump', () => {
    const commits = [makeCommit('feat')];
    const result = calculateBump('1.2.3', commits);

    assert.equal(result?.from, '1.2.3');
    assert.equal(result?.to, '1.3.0');
    assert.equal(result?.type, 'minor');
  });

  await t.test('calculates patch bump', () => {
    const commits = [makeCommit('fix')];
    const result = calculateBump('1.2.3', commits);

    assert.equal(result?.from, '1.2.3');
    assert.equal(result?.to, '1.2.4');
    assert.equal(result?.type, 'patch');
  });

  await t.test('returns null for empty commits', () => {
    const result = calculateBump('1.2.3', []);
    assert.equal(result, null);
  });

  await t.test('handles prerelease - increments build', () => {
    const commits = [makeCommit('feat')];
    const result = calculateBump('1.2.3-alpha.0', commits);

    assert.equal(result?.from, '1.2.3-alpha.0');
    assert.equal(result?.to, '1.2.3-alpha.1');
    assert.equal(result?.type, 'minor');
  });
});

test('nextVersions', async (t) => {
  await t.test('from stable: each bump type, stable or as a first prerelease', () => {
    assert.deepEqual(nextVersions('1.2.3'), [
      '1.2.4',
      '1.2.4-alpha.0',
      '1.2.4-beta.0',
      '1.2.4-rc.0',
      '1.3.0',
      '1.3.0-alpha.0',
      '1.3.0-beta.0',
      '1.3.0-rc.0',
      '2.0.0',
      '2.0.0-alpha.0',
      '2.0.0-beta.0',
      '2.0.0-rc.0',
    ]);
  });

  await t.test('from a prerelease: next build, later stages, stable', () => {
    assert.deepEqual(nextVersions('1.3.0-alpha.2'), [
      '1.3.0-alpha.3',
      '1.3.0-beta.0',
      '1.3.0-rc.0',
      '1.3.0',
    ]);
    assert.deepEqual(nextVersions('1.3.0-rc.0'), ['1.3.0-rc.1', '1.3.0']);
  });

  await t.test('does not contain arbitrary versions', () => {
    const allowed = nextVersions('1.0.0');
    for (const version of ['9.9.9-evil.1', '1.0.0', '0.9.0', '3.0.0', '1.1.0-beta.1', '1.1.1']) {
      assert.equal(allowed.includes(version), false, version);
    }
  });
});

test('classifyStep', () => {
  assert.equal(classifyStep('1.2.3', '2.0.0'), 'major');
  assert.equal(classifyStep('1.2.3', '1.3.0'), 'minor');
  assert.equal(classifyStep('1.2.3', '1.2.4'), 'patch');
  assert.equal(classifyStep('1.2.3', '1.3.0-beta.0'), 'transition');
  assert.equal(classifyStep('1.3.0-rc.1', '1.3.0'), 'transition');
});
