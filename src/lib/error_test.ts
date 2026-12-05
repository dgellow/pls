/**
 * Tests for PlsError.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlsError } from './error.ts';

test('PlsError', async (t) => {
  await t.test('creates error with message and code', () => {
    const error = new PlsError('Something went wrong', 'TEST_ERROR');

    assert.ok(error instanceof Error);
    assert.ok(error instanceof PlsError);
    assert.equal(error.message, 'Something went wrong');
    assert.equal(error.code, 'TEST_ERROR');
    assert.equal(error.name, 'PlsError');
    assert.equal(error.details, undefined);
  });

  await t.test('creates error with details', () => {
    const error = new PlsError('Invalid version', 'VERSION_ERROR', {
      input: 'abc',
      expected: 'semver',
    });

    assert.equal(error.message, 'Invalid version');
    assert.equal(error.code, 'VERSION_ERROR');
    assert.deepEqual(error.details, { input: 'abc', expected: 'semver' });
  });

  await t.test('has correct stack trace', () => {
    const error = new PlsError('Test', 'TEST');
    assert.equal(typeof error.stack, 'string');
    assert.equal(error.stack?.includes('PlsError'), true);
  });

  await t.test('can be caught as Error', () => {
    try {
      throw new PlsError('Test error', 'TEST');
    } catch (e) {
      assert.ok(e instanceof Error);
      if (e instanceof PlsError) {
        assert.equal(e.code, 'TEST');
      }
    }
  });
});
