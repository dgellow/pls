/**
 * Tests for release file building.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlsError } from '../lib/error.ts';
import {
  buildReleaseFiles,
  createInitialVersionsManifest,
  parseVersionsManifest,
  prependChangelog,
  requireVersionFile,
  updateVersionFile,
  updateVersionsManifest,
} from './files.ts';

test('updateVersionsManifest', async (t) => {
  await t.test('updates root version', () => {
    const content = JSON.stringify(
      {
        '.': { version: '1.0.0' },
      },
      null,
      2,
    );
    const result = updateVersionsManifest(content, '2.0.0');
    const parsed = JSON.parse(result);

    assert.equal(parsed['.'].version, '2.0.0');
  });

  await t.test('gives the entries of workspace members the release version', () => {
    // As versions.json files written by earlier versions of pls hold them:
    // stuck at an old version, some as a bare string.
    const content = JSON.stringify(
      {
        '.': { version: '1.0.0' },
        'packages/core': { version: '0.1.0' },
        'packages/cli': '0.1.0',
      },
      null,
      2,
    );
    const result = updateVersionsManifest(content, '2.0.0');

    assert.deepEqual(JSON.parse(result), {
      '.': { version: '2.0.0' },
      'packages/core': { version: '2.0.0' },
      'packages/cli': { version: '2.0.0' },
    });
  });

  await t.test('keeps the other fields of member entries', () => {
    const content = JSON.stringify({
      '.': { version: '1.0.0', versionFile: 'src/version.ts' },
      'packages/core': { version: '0.1.0', versionFile: 'packages/core/version.ts' },
    });
    const result = updateVersionsManifest(content, '1.1.0');

    assert.deepEqual(JSON.parse(result), {
      '.': { version: '1.1.0', versionFile: 'src/version.ts' },
      'packages/core': { version: '1.1.0', versionFile: 'packages/core/version.ts' },
    });
  });

  await t.test('adds no entry for workspace members: "." is the version', () => {
    const result = updateVersionsManifest('{ ".": { "version": "1.0.0" } }', '1.1.0');

    assert.deepEqual(Object.keys(JSON.parse(result)), ['.']);
  });

  await t.test('preserves versionFile', () => {
    const content = JSON.stringify(
      {
        '.': { version: '1.0.0', versionFile: 'src/version.ts' },
      },
      null,
      2,
    );
    const result = updateVersionsManifest(content, '2.0.0');
    const parsed = JSON.parse(result);

    assert.equal(parsed['.'].versionFile, 'src/version.ts');
  });

  await t.test('creates manifest from null', () => {
    const result = updateVersionsManifest(null, '1.0.0');
    const parsed = JSON.parse(result);

    assert.equal(parsed['.'].version, '1.0.0');
  });

  await t.test('converts legacy string format', () => {
    const content = JSON.stringify(
      {
        '.': '1.0.0',
      },
      null,
      2,
    );
    const result = updateVersionsManifest(content, '2.0.0');
    const parsed = JSON.parse(result);

    assert.equal(parsed['.'].version, '2.0.0');
  });
});

test('parseVersionsManifest', async (t) => {
  await t.test('reads the object format', () => {
    const manifest = parseVersionsManifest(
      '{ ".": { "version": "1.2.3", "versionFile": "src/version.ts" } }',
    );
    assert.deepEqual(manifest['.'], { version: '1.2.3', versionFile: 'src/version.ts' });
  });

  await t.test('reads an entry written as a bare string', () => {
    assert.deepEqual(parseVersionsManifest('{ ".": "1.2.3-beta.1" }')['.'], {
      version: '1.2.3-beta.1',
    });
  });

  await t.test('leaves a missing root entry to the caller', () => {
    assert.equal(parseVersionsManifest('{}')['.'], undefined);
    assert.equal(parseVersionsManifest('{ ".": {} }')['.']?.version, undefined);
  });

  await t.test('says what is wrong with a file that is not JSON', () => {
    assert.throws(() => parseVersionsManifest('{ not json'), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.equal(error.code, 'INVALID_VERSIONS_MANIFEST');
      assert.equal(error.message.includes('.pls/versions.json is not valid JSON'), true);
      assert.equal(error.message.includes('{ ".": { "version": "1.2.3" } }'), true);
      return true;
    });
  });

  await t.test('refuses JSON that is not an object', () => {
    for (const content of ['[]', '"1.2.3"', 'null', '42']) {
      assert.throws(() => parseVersionsManifest(content), (error: unknown) => {
        assert.ok(error instanceof PlsError);
        assert.equal(error.code, 'INVALID_VERSIONS_MANIFEST', content);
        return true;
      }, content);
    }
  });

  await t.test('refuses a version that is not a string', () => {
    assert.throws(() => parseVersionsManifest('{ ".": { "version": 123 } }'), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.equal(error.code, 'INVALID_VERSIONS_MANIFEST');
      assert.equal(error.message.includes('holds 123 as the version'), true, error.message);
      return true;
    });
  });
});

test('updateVersionFile', async (t) => {
  await t.test('replaces only semver, preserves quotes and syntax', () => {
    // Double quotes preserved
    const double = updateVersionFile(
      `// @pls-version\nexport const VERSION = "1.0.0";\n`,
      '2.0.0',
    );
    assert.equal(double, `// @pls-version\nexport const VERSION = "2.0.0";\n`);

    // Single quotes preserved
    const single = updateVersionFile(
      `// @pls-version\nexport const VERSION = '1.0.0';\n`,
      '2.0.0',
    );
    assert.equal(single, `// @pls-version\nexport const VERSION = '2.0.0';\n`);
  });

  await t.test('works with different comment styles', () => {
    // Python/Shell style
    const python = updateVersionFile(`# @pls-version\n__version__ = "1.0.0"\n`, '2.0.0');
    assert.equal(python, `# @pls-version\n__version__ = "2.0.0"\n`);

    // HTML/XML style
    const html = updateVersionFile(
      `<!-- @pls-version -->\n<meta content="1.0.0">\n`,
      '2.0.0',
    );
    assert.equal(html, `<!-- @pls-version -->\n<meta content="2.0.0">\n`);
  });

  await t.test('handles prerelease versions', () => {
    const result = updateVersionFile(
      `// @pls-version\nexport const VERSION = '1.0.0-beta.1';\n`,
      '1.0.0',
    );
    assert.equal(result, `// @pls-version\nexport const VERSION = '1.0.0';\n`);
  });

  await t.test('returns null when no valid marker found', () => {
    assert.equal(updateVersionFile(`export const VERSION = '1.0.0';`, '2.0.0'), null);
    assert.equal(updateVersionFile(`// @pls-version`, '2.0.0'), null);
    assert.equal(updateVersionFile(`// @pls-version\nno version here`, '2.0.0'), null);
  });

  await t.test('skips @pls-version in prose, finds real marker', () => {
    const content = `/**
 * The @pls-version feature auto-updates.
 * Version: 1.0.0
 */

// @pls-version
export const VERSION = '1.0.0';
`;
    const result = updateVersionFile(content, '2.0.0');
    assert.equal(result?.includes("export const VERSION = '2.0.0'"), true);
    assert.equal(result?.includes('Version: 1.0.0'), true); // prose unchanged
  });
});

test('prependChangelog', async (t) => {
  await t.test('prepends new entry to existing changelog', () => {
    const existing = `# Changelog

## [1.0.0] - 2024-01-01
- Initial release
`;
    const newEntry = `## [2.0.0] - 2024-02-01
- New feature`;
    const result = prependChangelog(existing, newEntry);

    assert.equal(result.startsWith('# Changelog\n\n## [2.0.0]'), true);
    assert.equal(result.includes('## [1.0.0]'), true);
  });

  await t.test('keeps an introduction above the new entry', () => {
    const existing = '# Changelog\n\nAll notable changes are documented here.\n\n' +
      'The format follows Keep a Changelog.\n\n## 1.0.0\n\n- Initial release\n';

    assert.equal(
      prependChangelog(existing, '## 1.1.0\n\n- add export command'),
      '# Changelog\n\nAll notable changes are documented here.\n\n' +
        'The format follows Keep a Changelog.\n\n## 1.1.0\n\n- add export command\n\n' +
        '## 1.0.0\n\n- Initial release\n',
    );
  });

  await t.test('keeps a title that is not "# Changelog"', () => {
    assert.equal(
      prependChangelog('# Release notes\n\n## 1.0.0\n\n- First\n', '## 1.1.0\n\n- Second'),
      '# Release notes\n\n## 1.1.0\n\n- Second\n\n## 1.0.0\n\n- First\n',
    );
  });

  await t.test('adds a title to a file that starts with an entry', () => {
    assert.equal(
      prependChangelog('## 1.0.0\n\n- First\n', '## 1.1.0\n\n- Second'),
      '# Changelog\n\n## 1.1.0\n\n- Second\n\n## 1.0.0\n\n- First\n',
    );
  });

  await t.test('finds entries whatever their heading style', () => {
    for (const heading of ['## [1.0.0] - 2024-01-01', '# v1.0.0', '### 1.0.0 (2024-01-01)']) {
      const result = prependChangelog(
        `# Changelog\n\nIntro.\n\n${heading}\n\n- First\n`,
        '## 1.1.0',
      );
      assert.equal(result, `# Changelog\n\nIntro.\n\n## 1.1.0\n\n${heading}\n\n- First\n`, heading);
    }
  });

  await t.test('adds the first entry below a title and introduction', () => {
    assert.equal(
      prependChangelog(
        '# Changelog\n\nAll notable changes are documented here.\n',
        '## 1.0.0\n\n- First',
      ),
      '# Changelog\n\nAll notable changes are documented here.\n\n## 1.0.0\n\n- First\n',
    );
  });

  await t.test('creates new changelog if none exists', () => {
    const result = prependChangelog(null, '## [1.0.0]\n- First');

    assert.equal(result.startsWith('# Changelog'), true);
    assert.equal(result.includes('## [1.0.0]'), true);
  });

  await t.test('handles empty existing changelog', () => {
    const result = prependChangelog('', '## [1.0.0]\n- First');

    assert.equal(result.startsWith('# Changelog'), true);
  });
});

test('createInitialVersionsManifest', async (t) => {
  await t.test('creates manifest without versionFile', () => {
    const result = createInitialVersionsManifest('1.0.0');
    const parsed = JSON.parse(result);

    assert.equal(parsed['.'].version, '1.0.0');
    assert.equal(parsed['.'].versionFile, undefined);
  });

  await t.test('creates manifest with versionFile', () => {
    const result = createInitialVersionsManifest('1.0.0', 'src/version.ts');
    const parsed = JSON.parse(result);

    assert.equal(parsed['.'].version, '1.0.0');
    assert.equal(parsed['.'].versionFile, 'src/version.ts');
  });
});

test('buildReleaseFiles', async (t) => {
  await t.test('builds minimal release files (no manifests)', () => {
    const { files, commitMessage } = buildReleaseFiles({
      version: '1.1.0',
      from: '1.0.0',
      type: 'minor',
      manifests: [],
      versionsJson: JSON.stringify({ '.': { version: '1.0.0' } }),
      versionFile: null,
      changelog: '- New feature',
      existingChangelog: null,
    });

    assert.equal(files.has('.pls/versions.json'), true);
    const versions = JSON.parse(files.get('.pls/versions.json')!);
    assert.equal(versions['.'].version, '1.1.0');

    assert.equal(commitMessage.includes('v1.1.0'), true);
    assert.equal(commitMessage.includes('---pls-release---'), true);
  });

  await t.test('includes deno.json when present', () => {
    const { files } = buildReleaseFiles({
      version: '1.1.0',
      from: '1.0.0',
      type: 'minor',
      manifests: [{ path: 'deno.json', content: JSON.stringify({ version: '1.0.0' }) }],
      versionsJson: JSON.stringify({ '.': { version: '1.0.0' } }),
      versionFile: null,
      changelog: '- Change',
      existingChangelog: null,
    });

    assert.equal(files.has('deno.json'), true);
    const deno = JSON.parse(files.get('deno.json')!);
    assert.equal(deno.version, '1.1.0');
  });

  await t.test('includes package.json when present', () => {
    const { files } = buildReleaseFiles({
      version: '1.1.0',
      from: '1.0.0',
      type: 'minor',
      manifests: [{ path: 'package.json', content: JSON.stringify({ version: '1.0.0' }) }],
      versionsJson: JSON.stringify({ '.': { version: '1.0.0' } }),
      versionFile: null,
      changelog: '- Change',
      existingChangelog: null,
    });

    assert.equal(files.has('package.json'), true);
    const pkg = JSON.parse(files.get('package.json')!);
    assert.equal(pkg.version, '1.1.0');
  });

  await t.test('includes version file when provided', () => {
    const { files } = buildReleaseFiles({
      version: '1.1.0',
      from: '1.0.0',
      type: 'minor',
      manifests: [],
      versionsJson: JSON.stringify({ '.': { version: '1.0.0' } }),
      versionFile: {
        path: 'src/version.ts',
        content: `// @pls-version\nexport const VERSION = '1.0.0';`,
      },
      changelog: '- Change',
      existingChangelog: null,
    });

    assert.equal(files.has('src/version.ts'), true);
    assert.equal(files.get('src/version.ts')?.includes("'1.1.0'"), true);
  });

  await t.test('includes changelog with existing content', () => {
    const { files } = buildReleaseFiles({
      version: '1.1.0',
      from: '1.0.0',
      type: 'minor',
      manifests: [],
      versionsJson: JSON.stringify({ '.': { version: '1.0.0' } }),
      versionFile: null,
      changelog: '## 1.1.0\n- New feature',
      existingChangelog: '# Changelog\n\n## 1.0.0\n- Old',
    });

    assert.equal(files.has('CHANGELOG.md'), true);
    const changelog = files.get('CHANGELOG.md')!;
    assert.equal(changelog.includes('## 1.1.0'), true);
    assert.equal(changelog.includes('## 1.0.0'), true);
  });

  await t.test('gives workspace member manifests the version, in place', () => {
    const member = '{\n  // the core\n  "name": "@acme/core",\n  "version": "0.1.0",\n}\n';
    const result = buildReleaseFiles({
      version: '1.1.0',
      from: '1.0.0',
      type: 'minor',
      manifests: [
        { path: 'deno.json', content: '{ "version": "1.0.0", "workspace": ["packages/core"] }' },
        { path: 'packages/core/deno.json', content: member, member: 'packages/core' },
        {
          path: 'packages/web/package.json',
          content: '{"version":"0.1.0"}',
          member: 'packages/web',
        },
      ],
      versionsJson: '{ ".": { "version": "1.0.0" }, "packages/core": "0.1.0" }',
      versionFile: null,
      changelog: '## 1.1.0\n\n- feat: a',
      existingChangelog: null,
    });

    assert.equal(result.files.get('packages/core/deno.json'), member.replace('0.1.0', '1.1.0'));
    assert.equal(result.files.get('packages/web/package.json'), '{"version":"1.1.0"}');
    assert.deepEqual(JSON.parse(result.files.get('.pls/versions.json')!), {
      '.': { version: '1.1.0' },
      'packages/core': { version: '1.1.0' },
    });
  });

  await t.test('a workspace member manifest that is not JSON stops the release', () => {
    assert.throws(() =>
      buildReleaseFiles({
        version: '1.1.0',
        from: '1.0.0',
        type: 'minor',
        manifests: [{
          path: 'packages/core/deno.json',
          content: '{ broken',
          member: 'packages/core',
        }],
        versionsJson: null,
        versionFile: null,
        changelog: '## 1.1.0',
        existingChangelog: null,
      }), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.ok(error.message.includes('packages/core/deno.json is not valid JSON'), error.message);
      assert.equal(error.code, 'MANIFEST_INVALID');
      return true;
    });
  });

  await t.test('includes both deno.json and package.json when present', () => {
    const { files } = buildReleaseFiles({
      version: '2.0.0',
      from: '1.0.0',
      type: 'major',
      manifests: [
        { path: 'deno.json', content: JSON.stringify({ name: 'test', version: '1.0.0' }) },
        { path: 'package.json', content: JSON.stringify({ name: 'test', version: '1.0.0' }) },
      ],
      versionsJson: JSON.stringify({ '.': { version: '1.0.0' } }),
      versionFile: null,
      changelog: '- Breaking change',
      existingChangelog: null,
    });

    assert.equal(files.has('deno.json'), true);
    assert.equal(files.has('package.json'), true);
    assert.equal(JSON.parse(files.get('deno.json')!).version, '2.0.0');
    assert.equal(JSON.parse(files.get('package.json')!).version, '2.0.0');
  });
});

test('a version file that cannot be updated stops the release', async (t) => {
  const base = {
    version: '1.1.0',
    from: '1.0.0',
    type: 'minor' as const,
    manifests: [],
    versionsJson: '{ ".": { "version": "1.0.0", "versionFile": "src/build-info.txt" } }',
    changelog: '## 1.1.0',
    existingChangelog: null,
  };

  await t.test('no @pls-version marker', () => {
    assert.throws(() =>
      buildReleaseFiles({
        ...base,
        versionFile: { path: 'src/build-info.txt', content: 'VERSION=1.0.0\n' },
      }), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.equal(error.code, 'VERSION_FILE_NO_MARKER');
      assert.equal(error.message.includes('src/build-info.txt'), true);
      assert.equal(error.message.includes('@pls-version'), true);
      return true;
    });
  });

  await t.test('a marker with no version on the next line', () => {
    assert.throws(() =>
      buildReleaseFiles({
        ...base,
        versionFile: { path: 'v.sh', content: '# @pls-version\n\nVERSION="1.0.0"\n' },
      }), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.equal(error.code, 'VERSION_FILE_NO_MARKER');
      return true;
    });
  });

  await t.test('a marked file is updated', () => {
    const { files } = buildReleaseFiles({
      ...base,
      versionFile: { path: 'v.sh', content: '# @pls-version\nVERSION="1.0.0"\n' },
    });

    assert.equal(files.get('v.sh'), '# @pls-version\nVERSION="1.1.0"\n');
  });
});

test('requireVersionFile', async (t) => {
  await t.test('no version file configured', () => {
    assert.equal(requireVersionFile(undefined, null), null);
  });

  await t.test('a configured file with content', () => {
    assert.deepEqual(requireVersionFile('v.ts', 'x'), { path: 'v.ts', content: 'x' });
  });

  await t.test('a configured file that does not exist is an error', () => {
    assert.throws(() => requireVersionFile('src/version.ts', null), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.equal(error.code, 'VERSION_FILE_NOT_FOUND');
      assert.equal(error.message.includes('src/version.ts'), true);
      return true;
    });
  });
});
