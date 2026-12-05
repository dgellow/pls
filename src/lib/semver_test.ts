/**
 * Tests for semver utilities.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlsError } from './error.ts';
import {
  bump,
  bumpPrerelease,
  compare,
  format,
  getBase,
  getStage,
  parse,
  toPrerelease,
  transition,
} from './semver.ts';

test('parse', async (t) => {
  await t.test('parses stable version', () => {
    const result = parse('1.2.3');
    assert.deepEqual(result, {
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: null,
    });
  });

  await t.test('parses prerelease version', () => {
    const result = parse('1.2.3-alpha.0');
    assert.deepEqual(result, {
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: 'alpha.0',
    });
  });

  await t.test('parses beta version', () => {
    const result = parse('2.0.0-beta.5');
    assert.deepEqual(result, {
      major: 2,
      minor: 0,
      patch: 0,
      prerelease: 'beta.5',
    });
  });

  await t.test('parses rc version', () => {
    const result = parse('1.0.0-rc.1');
    assert.deepEqual(result, {
      major: 1,
      minor: 0,
      patch: 0,
      prerelease: 'rc.1',
    });
  });

  await t.test('returns null for invalid version', () => {
    assert.equal(parse('invalid'), null);
    assert.equal(parse('1.2'), null);
    assert.equal(parse('1.2.3.4'), null);
    assert.equal(parse('v1.2.3'), null);
    assert.equal(parse(''), null);
  });
});

test('format', async (t) => {
  await t.test('formats stable version', () => {
    assert.equal(format({ major: 1, minor: 2, patch: 3, prerelease: null }), '1.2.3');
  });

  await t.test('formats prerelease version', () => {
    assert.equal(format({ major: 1, minor: 2, patch: 3, prerelease: 'alpha.0' }), '1.2.3-alpha.0');
  });
});

test('getStage', async (t) => {
  await t.test('returns stable for stable versions', () => {
    assert.equal(getStage('1.2.3'), 'stable');
    assert.equal(getStage('0.0.1'), 'stable');
  });

  await t.test('returns alpha for alpha versions', () => {
    assert.equal(getStage('1.0.0-alpha.0'), 'alpha');
    assert.equal(getStage('2.0.0-alpha.5'), 'alpha');
  });

  await t.test('returns beta for beta versions', () => {
    assert.equal(getStage('1.0.0-beta.0'), 'beta');
  });

  await t.test('returns rc for rc versions', () => {
    assert.equal(getStage('1.0.0-rc.0'), 'rc');
    assert.equal(getStage('1.0.0-rc.3'), 'rc');
  });
});

test('getBase', async (t) => {
  await t.test('returns base for stable version', () => {
    assert.equal(getBase('1.2.3'), '1.2.3');
  });

  await t.test('strips prerelease suffix', () => {
    assert.equal(getBase('1.2.3-alpha.0'), '1.2.3');
    assert.equal(getBase('2.0.0-beta.5'), '2.0.0');
    assert.equal(getBase('1.0.0-rc.1'), '1.0.0');
  });
});

test('bump', async (t) => {
  await t.test('bumps major version', () => {
    assert.equal(bump('1.2.3', 'major'), '2.0.0');
    assert.equal(bump('0.5.9', 'major'), '1.0.0');
  });

  await t.test('bumps minor version', () => {
    assert.equal(bump('1.2.3', 'minor'), '1.3.0');
    assert.equal(bump('1.9.5', 'minor'), '1.10.0');
  });

  await t.test('bumps patch version', () => {
    assert.equal(bump('1.2.3', 'patch'), '1.2.4');
    assert.equal(bump('1.2.9', 'patch'), '1.2.10');
  });

  await t.test('strips prerelease when bumping', () => {
    assert.equal(bump('1.2.3-alpha.0', 'major'), '2.0.0');
    assert.equal(bump('1.2.3-beta.5', 'minor'), '1.3.0');
    assert.equal(bump('1.2.3-rc.1', 'patch'), '1.2.4');
  });

  await t.test('throws for invalid version', () => {
    assert.throws(() => bump('invalid', 'major'));
  });
});

test('bumpPrerelease', async (t) => {
  await t.test('increments build number', () => {
    assert.equal(bumpPrerelease('1.0.0-alpha.0'), '1.0.0-alpha.1');
    assert.equal(bumpPrerelease('1.0.0-alpha.5'), '1.0.0-alpha.6');
    assert.equal(bumpPrerelease('1.0.0-beta.9'), '1.0.0-beta.10');
    assert.equal(bumpPrerelease('1.0.0-rc.0'), '1.0.0-rc.1');
  });

  await t.test('throws for stable version', () => {
    assert.throws(() => bumpPrerelease('1.0.0'));
  });

  await t.test('throws for invalid version', () => {
    assert.throws(() => bumpPrerelease('invalid'));
  });
});

test('toPrerelease', async (t) => {
  await t.test('creates alpha from stable with minor bump', () => {
    assert.equal(toPrerelease('1.2.3', 'minor', 'alpha'), '1.3.0-alpha.0');
  });

  await t.test('creates alpha from stable with major bump', () => {
    assert.equal(toPrerelease('1.2.3', 'major', 'alpha'), '2.0.0-alpha.0');
  });

  await t.test('creates alpha from stable with patch bump', () => {
    assert.equal(toPrerelease('1.2.3', 'patch', 'alpha'), '1.2.4-alpha.0');
  });

  await t.test('creates beta from stable', () => {
    assert.equal(toPrerelease('1.2.3', 'minor', 'beta'), '1.3.0-beta.0');
  });

  await t.test('creates rc from stable', () => {
    assert.equal(toPrerelease('1.2.3', 'minor', 'rc'), '1.3.0-rc.0');
  });
});

test('transition', async (t) => {
  await t.test('transitions stable to alpha', () => {
    assert.equal(transition('1.2.3', 'alpha'), '1.2.3-alpha.0');
  });

  await t.test('transitions alpha to beta', () => {
    assert.equal(transition('1.3.0-alpha.5', 'beta'), '1.3.0-beta.0');
  });

  await t.test('transitions beta to rc', () => {
    assert.equal(transition('1.3.0-beta.3', 'rc'), '1.3.0-rc.0');
  });

  await t.test('transitions rc to stable', () => {
    assert.equal(transition('1.3.0-rc.2', 'stable'), '1.3.0');
  });

  await t.test('transitions alpha to stable', () => {
    assert.equal(transition('1.3.0-alpha.5', 'stable'), '1.3.0');
  });

  await t.test('throws for invalid version', () => {
    assert.throws(() => transition('invalid', 'beta'));
  });
});

test('compare', async (t) => {
  await t.test('compares major versions', () => {
    assert.equal(compare('2.0.0', '1.0.0') > 0, true);
    assert.equal(compare('1.0.0', '2.0.0') < 0, true);
    assert.equal(compare('1.0.0', '1.0.0'), 0);
  });

  await t.test('compares minor versions', () => {
    assert.equal(compare('1.2.0', '1.1.0') > 0, true);
    assert.equal(compare('1.1.0', '1.2.0') < 0, true);
  });

  await t.test('compares patch versions', () => {
    assert.equal(compare('1.0.2', '1.0.1') > 0, true);
    assert.equal(compare('1.0.1', '1.0.2') < 0, true);
  });

  await t.test('stable > prerelease for same base', () => {
    assert.equal(compare('1.0.0', '1.0.0-alpha.0') > 0, true);
    assert.equal(compare('1.0.0', '1.0.0-rc.5') > 0, true);
  });

  await t.test('compares prerelease stages', () => {
    assert.equal(compare('1.0.0-beta.0', '1.0.0-alpha.0') > 0, true);
    assert.equal(compare('1.0.0-rc.0', '1.0.0-beta.0') > 0, true);
    assert.equal(compare('1.0.0-alpha.0', '1.0.0-beta.0') < 0, true);
  });

  await t.test('compares prerelease build numbers', () => {
    assert.equal(compare('1.0.0-alpha.5', '1.0.0-alpha.3') > 0, true);
    assert.equal(compare('1.0.0-alpha.3', '1.0.0-alpha.5') < 0, true);
    assert.equal(compare('1.0.0-alpha.5', '1.0.0-alpha.5'), 0);
  });

  await t.test('throws for invalid versions', () => {
    assert.throws(() => compare('invalid', '1.0.0'));
    assert.throws(() => compare('1.0.0', 'invalid'));
  });
});

test('a version pls cannot work with is answered with the form it needs', () => {
  for (
    const call of [
      () => bump('one.two', 'minor'),
      () => toPrerelease('one.two', 'minor', 'alpha'),
      () => transition('one.two', 'beta'),
    ]
  ) {
    assert.throws(call, (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.equal(error.code, 'INVALID_VERSION');
      assert.equal(error.message.includes('"one.two" is not a version pls can work with'), true);
      assert.equal(error.message.includes('.pls/versions.json'), true);
      return true;
    });
  }
});
