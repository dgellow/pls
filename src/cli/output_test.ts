/**
 * Tests for the CLI output: when it is coloured.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import process from 'node:process';
import { applyNoColor, red } from './output.ts';

/** Runs `check` with NO_COLOR set to `value` (unset when undefined), then restores it. */
function withNoColor(value: string | undefined, check: () => void): void {
  const saved = process.env.NO_COLOR;
  if (value === undefined) delete process.env.NO_COLOR;
  else process.env.NO_COLOR = value;
  try {
    applyNoColor();
    check();
  } finally {
    if (saved === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = saved;
    applyNoColor();
  }
}

test('applyNoColor: NO_COLOR set and not empty turns colours off', () => {
  for (const value of ['1', '0', 'true']) {
    withNoColor(value, () => assert.equal(red('x'), 'x', `NO_COLOR=${value}`));
  }
});

test('applyNoColor: NO_COLOR unset or empty leaves colours on', () => {
  for (const value of [undefined, '']) {
    withNoColor(value, () => assert.equal(red('x'), '\x1b[31mx\x1b[39m', `NO_COLOR=${value}`));
  }
});
