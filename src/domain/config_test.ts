/**
 * Tests for configuration management.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, generateConfigFile, loadConfig } from './config.ts';
import { PlsError } from '../lib/error.ts';

test('loadConfig', async (t) => {
  await t.test('returns defaults for null content', () => {
    const result = loadConfig(null);
    assert.deepEqual(result, DEFAULT_CONFIG);
  });

  await t.test('returns defaults for empty config', () => {
    const result = loadConfig('{}');
    assert.deepEqual(result, DEFAULT_CONFIG);
  });

  await t.test('parses valid config', () => {
    const content = JSON.stringify({
      baseBranch: 'develop',
      targetBranch: 'main',
      releaseBranch: 'release',
      versionFile: 'src/version.ts',
      strategy: 'next',
    });
    const result = loadConfig(content);

    assert.equal(result.baseBranch, 'develop');
    assert.equal(result.targetBranch, 'main');
    assert.equal(result.releaseBranch, 'release');
    assert.equal(result.versionFile, 'src/version.ts');
    assert.equal(result.strategy, 'next');
  });

  await t.test('merges partial config with defaults', () => {
    const content = JSON.stringify({
      baseBranch: 'develop',
    });
    const result = loadConfig(content);

    assert.equal(result.baseBranch, 'develop');
    assert.equal(result.targetBranch, DEFAULT_CONFIG.targetBranch);
    assert.equal(result.releaseBranch, DEFAULT_CONFIG.releaseBranch);
    assert.equal(result.strategy, DEFAULT_CONFIG.strategy);
  });

  await t.test('sets baseBranch to next for next strategy', () => {
    const content = JSON.stringify({
      strategy: 'next',
    });
    const result = loadConfig(content);

    assert.equal(result.baseBranch, 'next');
    assert.equal(result.targetBranch, 'main');
    assert.equal(result.strategy, 'next');
  });

  await t.test('respects explicit baseBranch for next strategy', () => {
    const content = JSON.stringify({
      strategy: 'next',
      baseBranch: 'develop',
    });
    const result = loadConfig(content);

    assert.equal(result.baseBranch, 'develop');
    assert.equal(result.strategy, 'next');
  });

  await t.test('throws for invalid JSON', () => {
    assert.throws(() => loadConfig('not json'), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.ok(error.message.includes('not valid JSON'), error.message);
      return true;
    });
  });

  await t.test('throws for invalid baseBranch type', () => {
    assert.throws(() => loadConfig(JSON.stringify({ baseBranch: 123 })), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.ok(error.message.includes('baseBranch must be a string'), error.message);
      return true;
    });
  });

  await t.test('throws for invalid strategy', () => {
    assert.throws(() => loadConfig(JSON.stringify({ strategy: 'invalid' })), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.ok(error.message.includes('strategy must be "simple" or "next"'), error.message);
      return true;
    });
  });
});

test('generateConfigFile', async (t) => {
  await t.test('generates empty object for no options', () => {
    const result = generateConfigFile();
    assert.equal(result, '{}\n');
  });

  await t.test('generates empty object for default values', () => {
    const result = generateConfigFile({
      baseBranch: 'main',
      targetBranch: 'main',
      releaseBranch: 'pls-release',
      strategy: 'simple',
    });
    assert.equal(result, '{}\n');
  });

  await t.test('includes only non-default values', () => {
    const result = generateConfigFile({
      baseBranch: 'develop',
      targetBranch: 'main', // default
      strategy: 'next',
    });
    const parsed = JSON.parse(result);

    assert.equal(parsed.baseBranch, 'develop');
    assert.equal(parsed.strategy, 'next');
    assert.equal(parsed.targetBranch, undefined);
  });

  await t.test('includes versionFile when provided', () => {
    const result = generateConfigFile({
      versionFile: 'src/version.ts',
    });
    const parsed = JSON.parse(result);

    assert.equal(parsed.versionFile, 'src/version.ts');
  });
});

test('a config value of the wrong kind is named in the message', () => {
  const cases: [string, string][] = [
    ['{ "baseBranch": 42 }', 'baseBranch must be a string, found 42'],
    ['{ "versionFile": ["a"] }', 'versionFile must be a string, found ["a"]'],
    ['{ "strategy": "nxt" }', 'strategy must be "simple" or "next", found "nxt"'],
  ];
  for (const [content, expected] of cases) {
    assert.throws(() => loadConfig(content), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.equal(error.code, 'CONFIG_VALIDATION_ERROR');
      assert.equal(error.message, `Invalid .pls/config.json: ${expected}`);
      return true;
    });
  }
});
