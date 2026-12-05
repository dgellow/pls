/**
 * Tests for release metadata parsing and generation.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  generateReleaseCommitMessage,
  generateReleaseMetadata,
  generateReleaseTagMessage,
  hasReleaseMetadata,
  parseReleaseMetadata,
} from './release-metadata.ts';

test('hasReleaseMetadata', async (t) => {
  await t.test('returns true for message with metadata', () => {
    const message = `chore: release v1.0.0

---pls-release---
version: 1.0.0
from: 0.9.0
type: minor
---pls-release---`;
    assert.equal(hasReleaseMetadata(message), true);
  });

  await t.test('returns false for message without metadata', () => {
    assert.equal(hasReleaseMetadata('chore: release v1.0.0'), false);
    assert.equal(hasReleaseMetadata('feat: add feature'), false);
    assert.equal(hasReleaseMetadata(''), false);
  });

  await t.test('returns true for partial delimiter', () => {
    // Even one delimiter counts
    assert.equal(hasReleaseMetadata('---pls-release---'), true);
  });
});

test('parseReleaseMetadata', async (t) => {
  await t.test('parses valid metadata', () => {
    const message = `chore: release v1.2.3

---pls-release---
version: 1.2.3
from: 1.2.2
type: patch
---pls-release---`;
    const result = parseReleaseMetadata(message);

    assert.equal(result?.version, '1.2.3');
    assert.equal(result?.from, '1.2.2');
    assert.equal(result?.type, 'patch');
  });

  await t.test('parses all bump types', () => {
    const types = ['major', 'minor', 'patch', 'transition'] as const;

    for (const type of types) {
      const message = `chore: release

---pls-release---
version: 1.0.0
from: 0.9.0
type: ${type}
---pls-release---`;
      const result = parseReleaseMetadata(message);
      assert.equal(result?.type, type);
    }
  });

  await t.test('returns null for missing delimiter', () => {
    assert.equal(parseReleaseMetadata('chore: release v1.0.0'), null);
  });

  await t.test('returns null for missing fields', () => {
    const missingVersion = `---pls-release---
from: 1.0.0
type: patch
---pls-release---`;
    assert.equal(parseReleaseMetadata(missingVersion), null);

    const missingFrom = `---pls-release---
version: 1.0.0
type: patch
---pls-release---`;
    assert.equal(parseReleaseMetadata(missingFrom), null);

    const missingType = `---pls-release---
version: 1.0.0
from: 0.9.0
---pls-release---`;
    assert.equal(parseReleaseMetadata(missingType), null);
  });

  await t.test('returns null for invalid type', () => {
    const message = `---pls-release---
version: 1.0.0
from: 0.9.0
type: invalid
---pls-release---`;
    assert.equal(parseReleaseMetadata(message), null);
  });

  await t.test('returns null for unclosed delimiter', () => {
    const message = `---pls-release---
version: 1.0.0
from: 0.9.0
type: patch`;
    assert.equal(parseReleaseMetadata(message), null);
  });
});

test('generateReleaseMetadata', async (t) => {
  await t.test('generates correct format', () => {
    const result = generateReleaseMetadata({
      version: '1.2.3',
      from: '1.2.2',
      type: 'patch',
    });

    assert.equal(result.includes('---pls-release---'), true);
    assert.equal(result.includes('version: 1.2.3'), true);
    assert.equal(result.includes('from: 1.2.2'), true);
    assert.equal(result.includes('type: patch'), true);
  });

  await t.test('can be parsed back', () => {
    const metadata = {
      version: '2.0.0',
      from: '1.5.0',
      type: 'major' as const,
    };
    const generated = generateReleaseMetadata(metadata);
    const parsed = parseReleaseMetadata(generated);

    assert.equal(parsed?.version, metadata.version);
    assert.equal(parsed?.from, metadata.from);
    assert.equal(parsed?.type, metadata.type);
  });
});

test('generateReleaseCommitMessage', async (t) => {
  await t.test('generates commit message with metadata', () => {
    const result = generateReleaseCommitMessage({
      version: '1.0.0',
      from: '0.9.0',
      type: 'minor',
    });

    assert.equal(result.startsWith('chore: release v1.0.0'), true);
    assert.equal(result.includes('---pls-release---'), true);
    assert.equal(result.includes('version: 1.0.0'), true);
  });

  await t.test('commit message can be parsed', () => {
    const message = generateReleaseCommitMessage({
      version: '1.0.0',
      from: '0.9.0',
      type: 'minor',
    });
    const parsed = parseReleaseMetadata(message);

    assert.equal(parsed?.version, '1.0.0');
    assert.equal(parsed?.from, '0.9.0');
    assert.equal(parsed?.type, 'minor');
  });
});

test('generateReleaseTagMessage', async (t) => {
  await t.test('generates tag message with changelog', () => {
    const result = generateReleaseTagMessage(
      { version: '1.0.0', from: '0.9.0', type: 'minor' },
      '## Changes\n- Added feature X',
    );

    assert.equal(result.startsWith('Release v1.0.0'), true);
    assert.equal(result.includes('## Changes'), true);
    assert.equal(result.includes('Added feature X'), true);
    assert.equal(result.includes('---pls-release---'), true);
  });

  await t.test('tag message can be parsed', () => {
    const message = generateReleaseTagMessage(
      { version: '1.0.0', from: '0.9.0', type: 'minor' },
      'Changelog here',
    );
    const parsed = parseReleaseMetadata(message);

    assert.equal(parsed?.version, '1.0.0');
    assert.equal(parsed?.from, '0.9.0');
    assert.equal(parsed?.type, 'minor');
  });
});
