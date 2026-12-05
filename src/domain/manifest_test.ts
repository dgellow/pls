/**
 * Tests for manifest detection and version management.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlsError } from '../lib/error.ts';
import {
  detectManifest,
  extractVersionFromJson,
  readUpdatableManifests,
  type UpdatableManifest,
  updateJsonVersion,
  updateManifestVersion,
  updateNpmLockfileVersion,
  workspaceManifestPaths,
} from './manifest.ts';

/** Helper: create a readFile stub from a map of path -> content. */
function stubReadFile(
  files: Record<string, string>,
): (path: string) => Promise<string | null> {
  return (path: string) => Promise.resolve(files[path] ?? null);
}

test('detectManifest', async (t) => {
  await t.test('detects deno.json with version', async () => {
    const result = await detectManifest(stubReadFile({
      'deno.json': JSON.stringify({ name: '@test/pkg', version: '1.2.3' }),
    }));

    assert.equal(result?.path, 'deno.json');
    assert.equal(result?.version, '1.2.3');
  });

  await t.test('detects package.json with version', async () => {
    const result = await detectManifest(stubReadFile({
      'package.json': JSON.stringify({ name: 'test', version: '0.5.0' }),
    }));

    assert.equal(result?.path, 'package.json');
    assert.equal(result?.version, '0.5.0');
  });

  await t.test('detects go.mod with no version', async () => {
    const result = await detectManifest(stubReadFile({
      'go.mod': 'module github.com/example/app\n\ngo 1.22\n',
    }));

    assert.equal(result?.path, 'go.mod');
    assert.equal(result?.version, null);
  });

  await t.test('prefers deno.json over package.json', async () => {
    const result = await detectManifest(stubReadFile({
      'deno.json': JSON.stringify({ version: '1.0.0' }),
      'package.json': JSON.stringify({ version: '2.0.0' }),
    }));

    assert.equal(result?.path, 'deno.json');
    assert.equal(result?.version, '1.0.0');
  });

  await t.test('prefers package.json over go.mod', async () => {
    const result = await detectManifest(stubReadFile({
      'package.json': JSON.stringify({ version: '1.0.0' }),
      'go.mod': 'module example.com/app\n\ngo 1.22\n',
    }));

    assert.equal(result?.path, 'package.json');
    assert.equal(result?.version, '1.0.0');
  });

  await t.test('returns null when no manifest found', async () => {
    const result = await detectManifest(stubReadFile({}));
    assert.equal(result, null);
  });

  await t.test('handles deno.json without version field', async () => {
    const result = await detectManifest(stubReadFile({
      'deno.json': JSON.stringify({ name: '@test/pkg' }),
    }));

    assert.equal(result?.path, 'deno.json');
    assert.equal(result?.version, null);
  });
});

/**
 * Helper: readUpdatableManifests on a repository of `files`. `emptyDirs` are
 * directories that hold none of the files. Returns the manifests and the
 * directories that were listed.
 */
async function readManifests(
  files: Record<string, string>,
  emptyDirs: string[] = [],
): Promise<{ manifests: UpdatableManifest[]; listed: string[] }> {
  const listed: string[] = [];
  const listDirectories = (dir: string): Promise<string[]> => {
    listed.push(dir);
    const names = new Set<string>();
    for (const path of [...Object.keys(files), ...emptyDirs.map((d) => `${d}/`)]) {
      if (!path.startsWith(`${dir}/`)) continue;
      const rest = path.slice(dir.length + 1).split('/');
      if (rest.length > 1) names.add(rest[0]);
    }
    return Promise.resolve([...names]);
  };
  const manifests = await readUpdatableManifests(stubReadFile(files), listDirectories);
  return { manifests, listed };
}

/** Helper: the error readUpdatableManifests fails with on `files`. */
async function readManifestsError(files: Record<string, string>): Promise<PlsError> {
  let caught: unknown;
  await assert.rejects(
    () => readManifests(files),
    (error: unknown) => {
      caught = error;
      return true;
    },
  );
  assert.ok(caught instanceof PlsError, String(caught));
  return caught;
}

const VERSION_1 = '{ "version": "1.0.0" }\n';
const MEMBER = '{ "name": "@acme/member", "version": "0.1.0" }\n';

test('readUpdatableManifests', async (t) => {
  await t.test('returns deno.json when present', async () => {
    const { manifests } = await readManifests({
      'deno.json': JSON.stringify({ version: '1.0.0' }),
    });

    assert.equal(manifests.length, 1);
    assert.equal(manifests[0].path, 'deno.json');
  });

  await t.test('returns both deno.json and package.json when present', async () => {
    const { manifests } = await readManifests({
      'deno.json': JSON.stringify({ version: '1.0.0' }),
      'package.json': JSON.stringify({ version: '1.0.0' }),
    });

    assert.equal(manifests.length, 2);
    assert.equal(manifests[0].path, 'deno.json');
    assert.equal(manifests[1].path, 'package.json');
  });

  await t.test('does not include go.mod', async () => {
    const { manifests } = await readManifests({
      'go.mod': 'module example.com/app\n\ngo 1.22\n',
    });

    assert.equal(manifests.length, 0);
  });

  await t.test('returns empty when no manifests found', async () => {
    const { manifests } = await readManifests({});
    assert.equal(manifests.length, 0);
  });
});

test('readUpdatableManifests: npm lockfiles', async (t) => {
  await t.test('package-lock.json and npm-shrinkwrap.json, after the manifests', async () => {
    const { manifests } = await readManifests({
      'package.json': '{ "name": "app", "version": "1.0.0" }\n',
      'package-lock.json': '{ "lockfileVersion": 3 }\n',
      'npm-shrinkwrap.json': '{ "lockfileVersion": 3 }\n',
    });

    assert.deepEqual(manifests.map((m) => [m.path, m.lockfilePackages]), [
      ['package.json', undefined],
      ['package-lock.json', ['']],
      ['npm-shrinkwrap.json', ['']],
    ]);
    assert.deepEqual(workspaceManifestPaths(manifests), []);
  });

  await t.test('the members with a package.json are entries of the lockfile', async () => {
    const { manifests } = await readManifests({
      'package.json': '{ "name": "root", "version": "1.0.0", "workspaces": ["packages/*"] }\n',
      'package-lock.json': '{ "lockfileVersion": 3 }\n',
      'packages/a/package.json': MEMBER,
      'packages/b/deno.json': MEMBER,
      'packages/c/deno.json': MEMBER,
      'packages/c/package.json': MEMBER,
    });

    assert.deepEqual(manifests.at(-1), {
      path: 'package-lock.json',
      content: '{ "lockfileVersion": 3 }\n',
      lockfilePackages: ['', 'packages/a', 'packages/c'],
    });
  });

  await t.test('none without a package.json at the root', async () => {
    const { manifests } = await readManifests({
      'deno.json': VERSION_1,
      'package-lock.json': '{ "lockfileVersion": 3 }\n',
    });

    assert.deepEqual(manifests.map((m) => m.path), ['deno.json']);
  });
});

test('readUpdatableManifests: workspace members', async (t) => {
  await t.test('deno.json "workspace": the members after the root, "./" or not', async () => {
    const { manifests, listed } = await readManifests({
      'deno.json': '{ "version": "1.0.0", "workspace": ["./packages/a", "packages/b/"] }\n',
      'packages/a/deno.json': MEMBER,
      'packages/b/deno.json': MEMBER,
    });

    assert.deepEqual(manifests, [
      { path: 'deno.json', content: manifests[0].content },
      { path: 'packages/a/deno.json', content: MEMBER, member: 'packages/a' },
      { path: 'packages/b/deno.json', content: MEMBER, member: 'packages/b' },
    ]);
    assert.deepEqual(workspaceManifestPaths(manifests), [
      'packages/a/deno.json',
      'packages/b/deno.json',
    ]);
    // Members named one by one need no directory listing.
    assert.deepEqual(listed, []);
  });

  await t.test('a deno.json with comments and trailing commas', async () => {
    const { manifests } = await readManifests({
      'deno.json': '{\n  // lockstep\n  "version": "1.0.0",\n' +
        '  "workspace": [\n    "./packages/a", /* the core */\n  ],\n}\n',
      'packages/a/deno.json': MEMBER,
    });

    assert.deepEqual(workspaceManifestPaths(manifests), ['packages/a/deno.json']);
  });

  await t.test('deno.json "workspace": { "members": [...] }', async () => {
    const { manifests } = await readManifests({
      'deno.json': '{ "workspace": { "members": ["./packages/a"] } }\n',
      'packages/a/deno.json': MEMBER,
    });

    assert.deepEqual(workspaceManifestPaths(manifests), ['packages/a/deno.json']);
  });

  await t.test('package.json "workspaces", as a list and as { "packages": [...] }', async () => {
    for (const workspaces of [['packages/a'], { packages: ['packages/a'], nohoist: ['**/x'] }]) {
      const { manifests } = await readManifests({
        'package.json': JSON.stringify({ name: 'root', version: '1.0.0', workspaces }),
        'packages/a/package.json': MEMBER,
      });

      assert.deepEqual(workspaceManifestPaths(manifests), ['packages/a/package.json']);
    }
  });

  await t.test('a member with both manifests gets both', async () => {
    const { manifests } = await readManifests({
      'deno.json': '{ "workspace": ["packages/a"] }\n',
      'packages/a/deno.json': MEMBER,
      'packages/a/package.json': MEMBER,
    });

    assert.deepEqual(workspaceManifestPaths(manifests), [
      'packages/a/deno.json',
      'packages/a/package.json',
    ]);
  });

  await t.test('"<dir>/*": every directory inside, sorted, without manifest skipped', async () => {
    const { manifests, listed } = await readManifests(
      {
        'package.json': '{ "version": "1.0.0", "workspaces": ["./packages/*"] }\n',
        'packages/web/package.json': MEMBER,
        'packages/api/deno.json': MEMBER,
        'packages/fixtures/data.json': '{ "version": "9.9.9" }\n',
        // Not matched by "*": hidden, and installed dependencies.
        'packages/.cache/package.json': MEMBER,
        'packages/node_modules/package.json': MEMBER,
      },
      ['packages/docs'],
    );

    assert.deepEqual(listed, ['packages']);
    assert.deepEqual(workspaceManifestPaths(manifests), [
      'packages/api/deno.json',
      'packages/web/package.json',
    ]);
  });

  await t.test('"<dir>/*" of a directory that does not exist matches nothing', async () => {
    const { manifests } = await readManifests({
      'package.json': '{ "workspaces": ["packages/*"] }\n',
    });

    assert.deepEqual(manifests.map((m) => m.path), ['package.json']);
  });

  await t.test('a member listed twice is read once', async () => {
    const { manifests } = await readManifests({
      'deno.json': '{ "workspace": ["./packages/a", "packages/*"] }\n',
      'package.json': '{ "workspaces": ["packages/a", "packages/b"] }\n',
      'packages/a/package.json': MEMBER,
      'packages/b/package.json': MEMBER,
    });

    assert.deepEqual(workspaceManifestPaths(manifests), [
      'packages/a/package.json',
      'packages/b/package.json',
    ]);
  });

  await t.test('"." is the root, already in the list', async () => {
    const { manifests } = await readManifests({
      'deno.json': '{ "version": "1.0.0", "workspace": [".", "./packages/a"] }\n',
      'packages/a/deno.json': MEMBER,
    });

    assert.deepEqual(manifests.map((m) => m.path), ['deno.json', 'packages/a/deno.json']);
  });

  await t.test('outside a workspace: no member, no listing', async () => {
    const { manifests, listed } = await readManifests({
      'deno.json': VERSION_1,
      'package.json': VERSION_1,
    });

    assert.deepEqual(workspaceManifestPaths(manifests), []);
    assert.deepEqual(listed, []);
  });
});

test('readUpdatableManifests: workspaces pls refuses', async (t) => {
  await t.test('a pattern other than "<dir>/*"', async () => {
    const patterns = [
      'packages/**',
      'packages/*/lib',
      'packages/a*',
      'pack?ges/a',
      'packages/[ab]',
      'packages/{a,b}',
      '*/core',
      '*',
      '!packages/internal',
    ];
    for (const pattern of patterns) {
      for (const [path, field] of [['deno.json', 'workspace'], ['package.json', 'workspaces']]) {
        const error = await readManifestsError({
          [path]: JSON.stringify({ [field]: ['packages/a', pattern] }),
          'packages/a/package.json': MEMBER,
        });

        assert.equal(error.code, 'WORKSPACE_PATTERN_UNSUPPORTED', pattern);
        assert.ok(error.message.includes(`Workspace pattern "${pattern}"`), error.message);
        assert.ok(
          error.message.includes(`(in "${field}" of ${path}) is not supported`),
          error.message,
        );
        assert.ok(error.message.includes(`List the members explicitly in ${path}`), error.message);
        assert.ok(error.message.includes('or use "<dir>/*"'), error.message);
        assert.deepEqual(error.details, { pattern, manifest: path });
      }
    }
  });

  await t.test('a member listed by name that has no manifest', async () => {
    const error = await readManifestsError({
      'deno.json': '{ "workspace": ["./packages/a", "./packages/gone"] }\n',
      'packages/a/deno.json': MEMBER,
      'packages/gone/README.md': 'moved\n',
    });

    assert.equal(error.code, 'WORKSPACE_MEMBER_NOT_FOUND');
    assert.ok(
      error.message.includes(
        'Workspace member "./packages/gone" (in "workspace" of deno.json) has neither deno.json ' +
          'nor package.json',
      ),
      error.message,
    );
    assert.ok(error.message.includes('or remove "./packages/gone" from deno.json'), error.message);
    assert.deepEqual(error.details, {
      member: './packages/gone',
      dir: 'packages/gone',
      manifest: 'deno.json',
    });
  });

  await t.test('a member listed by name is checked even when "*" also matches it', async () => {
    const error = await readManifestsError({
      'package.json': '{ "workspaces": ["packages/*", "packages/docs"] }\n',
      'packages/docs/index.md': '# docs\n',
    });

    assert.equal(error.code, 'WORKSPACE_MEMBER_NOT_FOUND');
    assert.ok(
      error.message.includes('"packages/docs" (in "workspaces" of package.json)'),
      error.message,
    );
  });

  await t.test('a member outside the repository', async () => {
    for (const member of ['../shared', '/srv/shared', 'packages/../../shared']) {
      const error = await readManifestsError({
        'deno.json': JSON.stringify({ workspace: [member] }),
      });

      assert.equal(error.code, 'WORKSPACE_MEMBER_OUTSIDE_REPOSITORY', member);
      assert.ok(error.message.includes(`Workspace member "${member}" in deno.json`), error.message);
    }
  });

  await t.test('a workspace field that is not a list of directories', async () => {
    for (const workspace of ['packages/a', [1], { members: 'packages/a' }]) {
      const error = await readManifestsError({
        'deno.json': JSON.stringify({ workspace }),
      });

      assert.equal(error.code, 'MANIFEST_INVALID');
      assert.ok(error.message.includes('"workspace" in deno.json must be a list'), error.message);
    }
  });

  await t.test('a root manifest that is not JSON', async () => {
    const error = await readManifestsError({ 'package.json': '{ broken' });

    assert.equal(error.code, 'MANIFEST_INVALID');
    assert.ok(error.message.includes('package.json is not valid JSON'), error.message);
  });
});

test('updateManifestVersion', async (t) => {
  await t.test('updates version in JSON manifest', () => {
    const content = JSON.stringify({ name: 'test', version: '1.0.0' }, null, 2);
    const result = updateManifestVersion({ path: 'deno.json', content }, '2.0.0');
    const parsed = JSON.parse(result);

    assert.equal(parsed.version, '2.0.0');
    assert.equal(parsed.name, 'test');
  });

  await t.test('works for package.json', () => {
    const content = JSON.stringify({ name: 'test', version: '1.0.0' }, null, 2);
    const result = updateManifestVersion({ path: 'package.json', content }, '2.0.0');
    const parsed = JSON.parse(result);

    assert.equal(parsed.version, '2.0.0');
  });

  await t.test('updates the entries of an npm lockfile', () => {
    const content = '{\n  "name": "app",\n  "version": "1.0.0",\n  "lockfileVersion": 3,\n' +
      '  "packages": {\n    "": {\n      "name": "app",\n      "version": "1.0.0"\n    }\n  }\n}\n';
    const result = updateManifestVersion(
      { path: 'package-lock.json', content, lockfilePackages: [''] },
      '2.0.0',
    );

    assert.equal(result, content.replaceAll('1.0.0', '2.0.0'));
  });
});

// The lockfiles below are as npm 10.9.9 writes them (`npm install --package-lock-only`),
// before and after the change to the package.json files, checked on 2026-11-30.
test('updateNpmLockfileVersion', async (t) => {
  await t.test('a workspace: the root, the members, and a member without a version', () => {
    const before = `{
  "name": "root",
  "version": "1.2.2",
  "lockfileVersion": 3,
  "requires": true,
  "packages": {
    "": {
      "name": "root",
      "version": "1.2.2",
      "workspaces": [
        "packages/*"
      ]
    },
    "node_modules/@acme/a": {
      "resolved": "packages/a",
      "link": true
    },
    "node_modules/@acme/b": {
      "resolved": "packages/b",
      "link": true
    },
    "packages/a": {
      "name": "@acme/a",
      "version": "1.2.2"
    },
    "packages/b": {
      "name": "@acme/b"
    }
  }
}
`;
    const after = `{
  "name": "root",
  "version": "1.3.0",
  "lockfileVersion": 3,
  "requires": true,
  "packages": {
    "": {
      "name": "root",
      "version": "1.3.0",
      "workspaces": [
        "packages/*"
      ]
    },
    "node_modules/@acme/a": {
      "resolved": "packages/a",
      "link": true
    },
    "node_modules/@acme/b": {
      "resolved": "packages/b",
      "link": true
    },
    "packages/a": {
      "name": "@acme/a",
      "version": "1.3.0"
    },
    "packages/b": {
      "name": "@acme/b",
      "version": "1.3.0"
    }
  }
}
`;
    const packages = ['', 'packages/a', 'packages/b'];
    assert.equal(
      updateNpmLockfileVersion('package-lock.json', before, '1.3.0', packages),
      after,
    );
  });

  await t.test('a package.json that had no version: it goes after "name"', () => {
    const before = `{
  "name": "nov",
  "lockfileVersion": 3,
  "requires": true,
  "packages": {
    "": {
      "name": "nov"
    }
  }
}
`;
    const after = `{
  "name": "nov",
  "version": "1.0.0",
  "lockfileVersion": 3,
  "requires": true,
  "packages": {
    "": {
      "name": "nov",
      "version": "1.0.0"
    }
  }
}
`;
    assert.deepEqual(updateNpmLockfileVersion('package-lock.json', before, '1.0.0', ['']), after);
  });

  await t.test('dependencies keep their versions, also one equal to the release', () => {
    const before = '{\n  "name": "app",\n  "version": "1.0.0",\n  "lockfileVersion": 3,\n' +
      '  "packages": {\n    "": {\n      "name": "app",\n      "version": "1.0.0",\n' +
      '      "dependencies": {\n        "dep": "^1.0.0"\n      }\n    },\n' +
      '    "node_modules/dep": {\n      "version": "1.0.0"\n    },\n' +
      '    "../shared": {\n      "name": "shared",\n      "version": "1.0.0"\n    }\n  }\n}\n';
    const after = updateNpmLockfileVersion('package-lock.json', before, '2.0.0', ['']);

    const lock = JSON.parse(after);
    assert.equal(lock.version, '2.0.0');
    assert.equal(lock.packages[''].version, '2.0.0');
    assert.deepEqual(lock.packages[''].dependencies, { dep: '^1.0.0' });
    assert.equal(lock.packages['node_modules/dep'].version, '1.0.0');
    assert.equal(lock.packages['../shared'].version, '1.0.0');
  });

  await t.test('lockfileVersion 1: the top-level version only', () => {
    const before = '{\n  "name": "app",\n  "version": "1.0.0",\n  "lockfileVersion": 1,\n' +
      '  "requires": true,\n  "dependencies": {\n    "dep": {\n      "version": "1.0.0"\n' +
      '    }\n  }\n}\n';

    assert.equal(
      updateNpmLockfileVersion('package-lock.json', before, '2.0.0', ['']),
      before.replace(
        '"version": "1.0.0",\n  "lockfileVersion"',
        '"version": "2.0.0",\n  "lockfileVersion"',
      ),
    );
  });

  await t.test('a member the lockfile does not have yet is left to npm', () => {
    const before = '{\n  "name": "root",\n  "version": "1.0.0",\n  "lockfileVersion": 3,\n' +
      '  "packages": {\n    "": {\n      "name": "root",\n      "version": "1.0.0"\n    }\n  }\n}\n';

    assert.equal(
      updateNpmLockfileVersion('package-lock.json', before, '2.0.0', ['', 'packages/new']),
      before.replaceAll('1.0.0', '2.0.0'),
    );
  });

  await t.test('tabs and CRLF line endings stay', () => {
    const before = '{\r\n\t"name": "tab",\r\n\t"lockfileVersion": 3,\r\n\t"packages": {\r\n' +
      '\t\t"": {\r\n\t\t\t"name": "tab"\r\n\t\t}\r\n\t}\r\n}\r\n';
    const after = '{\r\n\t"name": "tab",\r\n\t"version": "1.0.0",\r\n\t"lockfileVersion": 3,\r\n' +
      '\t"packages": {\r\n\t\t"": {\r\n\t\t\t"name": "tab",\r\n\t\t\t"version": "1.0.0"\r\n' +
      '\t\t}\r\n\t}\r\n}\r\n';

    assert.deepEqual(updateNpmLockfileVersion('package-lock.json', before, '1.0.0', ['']), after);
  });

  await t.test('content that is not JSON stops the release', () => {
    assert.throws(
      () => updateNpmLockfileVersion('package-lock.json', '{ "version": ', '2.0.0', ['']),
      (error: unknown) => {
        assert.ok(error instanceof PlsError);
        assert.equal(error.code, 'MANIFEST_INVALID');
        assert.ok(error.message.includes('package-lock.json is not valid JSON'), error.message);
        return true;
      },
    );
  });
});

test('updateJsonVersion', async (t) => {
  await t.test('updates version in JSON', () => {
    const content = JSON.stringify({ name: 'test', version: '1.0.0' }, null, 2);
    const result = updateJsonVersion('package.json', content, '2.0.0');
    const parsed = JSON.parse(result);

    assert.equal(parsed.version, '2.0.0');
    assert.equal(parsed.name, 'test');
  });

  await t.test('changes only the version value, byte for byte', () => {
    const cases: Array<[string, string]> = [
      // no trailing newline
      [
        '{\n  "name": "test",\n  "version": "1.0.0"\n}',
        '{\n  "name": "test",\n  "version": "2.0.0"\n}',
      ],
      // four-space indentation, inline array and object, key order
      [
        '{\n    "name": "widget",\n    "version": "1.0.0",\n    "files": ["dist", "src"],\n' +
        '    "scripts": { "test": "node test.js" }\n}\n',
        '{\n    "name": "widget",\n    "version": "2.0.0",\n    "files": ["dist", "src"],\n' +
        '    "scripts": { "test": "node test.js" }\n}\n',
      ],
      // CRLF line endings
      [
        '{\r\n  "version": "1.0.0",\r\n  "name": "w"\r\n}\r\n',
        '{\r\n  "version": "2.0.0",\r\n  "name": "w"\r\n}\r\n',
      ],
      // tabs, no space after the colon
      ['{\n\t"version":"1.0.0"\n}\n', '{\n\t"version":"2.0.0"\n}\n'],
      // one line
      ['{"name":"w","version":"1.0.0"}', '{"name":"w","version":"2.0.0"}'],
      // comments and a trailing comma, as deno.json allows
      [
        '{\n  // the package\n  "name": "w", /* v */ "version": "1.0.0",\n}\n',
        '{\n  // the package\n  "name": "w", /* v */ "version": "2.0.0",\n}\n',
      ],
      // byte order mark
      ['\uFEFF{"version": "1.0.0"}\n', '\uFEFF{"version": "2.0.0"}\n'],
    ];

    for (const [content, expected] of cases) {
      assert.equal(updateJsonVersion('package.json', content, '2.0.0'), expected);
    }
  });

  await t.test('updates the top-level field, not a nested or quoted "version"', () => {
    const content = '{\n  "engines": { "version": "9.9.9" },\n' +
      '  "description": "set \\"version\\": \\"0.0.0\\" here",\n' +
      '  "tools": [{ "version": "8.8.8" }],\n  "version": "1.0.0"\n}\n';

    assert.equal(
      updateJsonVersion('package.json', content, '2.0.0'),
      content.replace('"version": "1.0.0"\n}', '"version": "2.0.0"\n}'),
    );
  });

  await t.test('escapes the new value as JSON', () => {
    assert.equal(
      updateJsonVersion('package.json', '{"version": "1.0.0"}', '2.0.0-"x"'),
      '{"version": "2.0.0-\\"x\\""}',
    );
  });

  await t.test('adds version field when missing', () => {
    const content = JSON.stringify({ name: 'test' }, null, 2);
    const result = updateJsonVersion('package.json', content, '1.0.0');
    const parsed = JSON.parse(result);

    assert.equal(parsed.version, '1.0.0');
  });

  await t.test('leaves a file with comments and no version field as it is', () => {
    const content = '{\n  // tasks only\n  "tasks": { "dev": "deno run main.ts" },\n}\n';
    assert.equal(updateJsonVersion('deno.json', content, '1.0.0'), content);
  });

  await t.test('refuses content that is not JSON, naming the file', () => {
    for (const content of ['{ broken', 'not valid json', '{"version": "1.0.0",, }', '']) {
      assert.throws(() => updateJsonVersion('package.json', content, '1.0.0'), (error: unknown) => {
        assert.ok(error instanceof PlsError);
        assert.ok(error.message.includes('package.json is not valid JSON'), error.message);
        assert.equal(error.code, 'MANIFEST_INVALID', content);
        return true;
      });
    }
  });

  await t.test('refuses JSON that is not an object', () => {
    assert.throws(
      () => updateJsonVersion('package.json', '["1.0.0"]', '2.0.0'),
      (error: unknown) => {
        assert.ok(error instanceof PlsError);
        assert.ok(error.message.includes('package.json must hold a JSON object'), error.message);
        assert.equal(error.code, 'MANIFEST_INVALID');
        return true;
      },
    );
  });
});

test('extractVersionFromJson', async (t) => {
  await t.test('extracts version', () => {
    assert.equal(extractVersionFromJson('package.json', '{"version": "1.2.3"}'), '1.2.3');
  });

  await t.test('extracts the version of a deno.json with comments', () => {
    const content = '{\n  // the package\n  "version": "1.2.3", // released\n}\n';
    assert.equal(extractVersionFromJson('deno.json', content), '1.2.3');
  });

  await t.test('returns null for missing version', () => {
    assert.equal(extractVersionFromJson('package.json', '{"name": "test"}'), null);
  });

  await t.test('refuses content that is not JSON, naming the file', () => {
    assert.throws(() => extractVersionFromJson('deno.json', '{ broken'), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.ok(error.message.includes('deno.json is not valid JSON'), error.message);
      assert.equal(error.code, 'MANIFEST_INVALID');
      return true;
    });
  });
});
