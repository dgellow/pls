/**
 * Tests for manifest detection and version management.
 */

import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from '@std/assert';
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

Deno.test('detectManifest', async (t) => {
  await t.step('detects deno.json with version', async () => {
    const result = await detectManifest(stubReadFile({
      'deno.json': JSON.stringify({ name: '@test/pkg', version: '1.2.3' }),
    }));

    assertEquals(result?.path, 'deno.json');
    assertEquals(result?.version, '1.2.3');
  });

  await t.step('detects package.json with version', async () => {
    const result = await detectManifest(stubReadFile({
      'package.json': JSON.stringify({ name: 'test', version: '0.5.0' }),
    }));

    assertEquals(result?.path, 'package.json');
    assertEquals(result?.version, '0.5.0');
  });

  await t.step('detects go.mod with no version', async () => {
    const result = await detectManifest(stubReadFile({
      'go.mod': 'module github.com/example/app\n\ngo 1.22\n',
    }));

    assertEquals(result?.path, 'go.mod');
    assertEquals(result?.version, null);
  });

  await t.step('prefers deno.json over package.json', async () => {
    const result = await detectManifest(stubReadFile({
      'deno.json': JSON.stringify({ version: '1.0.0' }),
      'package.json': JSON.stringify({ version: '2.0.0' }),
    }));

    assertEquals(result?.path, 'deno.json');
    assertEquals(result?.version, '1.0.0');
  });

  await t.step('prefers package.json over go.mod', async () => {
    const result = await detectManifest(stubReadFile({
      'package.json': JSON.stringify({ version: '1.0.0' }),
      'go.mod': 'module example.com/app\n\ngo 1.22\n',
    }));

    assertEquals(result?.path, 'package.json');
    assertEquals(result?.version, '1.0.0');
  });

  await t.step('returns null when no manifest found', async () => {
    const result = await detectManifest(stubReadFile({}));
    assertEquals(result, null);
  });

  await t.step('handles deno.json without version field', async () => {
    const result = await detectManifest(stubReadFile({
      'deno.json': JSON.stringify({ name: '@test/pkg' }),
    }));

    assertEquals(result?.path, 'deno.json');
    assertEquals(result?.version, null);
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
  return await assertRejects(() => readManifests(files), PlsError);
}

const VERSION_1 = '{ "version": "1.0.0" }\n';
const MEMBER = '{ "name": "@acme/member", "version": "0.1.0" }\n';

Deno.test('readUpdatableManifests', async (t) => {
  await t.step('returns deno.json when present', async () => {
    const { manifests } = await readManifests({
      'deno.json': JSON.stringify({ version: '1.0.0' }),
    });

    assertEquals(manifests.length, 1);
    assertEquals(manifests[0].path, 'deno.json');
  });

  await t.step('returns both deno.json and package.json when present', async () => {
    const { manifests } = await readManifests({
      'deno.json': JSON.stringify({ version: '1.0.0' }),
      'package.json': JSON.stringify({ version: '1.0.0' }),
    });

    assertEquals(manifests.length, 2);
    assertEquals(manifests[0].path, 'deno.json');
    assertEquals(manifests[1].path, 'package.json');
  });

  await t.step('does not include go.mod', async () => {
    const { manifests } = await readManifests({
      'go.mod': 'module example.com/app\n\ngo 1.22\n',
    });

    assertEquals(manifests.length, 0);
  });

  await t.step('returns empty when no manifests found', async () => {
    const { manifests } = await readManifests({});
    assertEquals(manifests.length, 0);
  });
});

Deno.test('readUpdatableManifests: npm lockfiles', async (t) => {
  await t.step('package-lock.json and npm-shrinkwrap.json, after the manifests', async () => {
    const { manifests } = await readManifests({
      'package.json': '{ "name": "app", "version": "1.0.0" }\n',
      'package-lock.json': '{ "lockfileVersion": 3 }\n',
      'npm-shrinkwrap.json': '{ "lockfileVersion": 3 }\n',
    });

    assertEquals(manifests.map((m) => [m.path, m.lockfilePackages]), [
      ['package.json', undefined],
      ['package-lock.json', ['']],
      ['npm-shrinkwrap.json', ['']],
    ]);
    assertEquals(workspaceManifestPaths(manifests), []);
  });

  await t.step('the members with a package.json are entries of the lockfile', async () => {
    const { manifests } = await readManifests({
      'package.json': '{ "name": "root", "version": "1.0.0", "workspaces": ["packages/*"] }\n',
      'package-lock.json': '{ "lockfileVersion": 3 }\n',
      'packages/a/package.json': MEMBER,
      'packages/b/deno.json': MEMBER,
      'packages/c/deno.json': MEMBER,
      'packages/c/package.json': MEMBER,
    });

    assertEquals(manifests.at(-1), {
      path: 'package-lock.json',
      content: '{ "lockfileVersion": 3 }\n',
      lockfilePackages: ['', 'packages/a', 'packages/c'],
    });
  });

  await t.step('none without a package.json at the root', async () => {
    const { manifests } = await readManifests({
      'deno.json': VERSION_1,
      'package-lock.json': '{ "lockfileVersion": 3 }\n',
    });

    assertEquals(manifests.map((m) => m.path), ['deno.json']);
  });
});

Deno.test('readUpdatableManifests: workspace members', async (t) => {
  await t.step('deno.json "workspace": the members after the root, "./" or not', async () => {
    const { manifests, listed } = await readManifests({
      'deno.json': '{ "version": "1.0.0", "workspace": ["./packages/a", "packages/b/"] }\n',
      'packages/a/deno.json': MEMBER,
      'packages/b/deno.json': MEMBER,
    });

    assertEquals(manifests, [
      { path: 'deno.json', content: manifests[0].content },
      { path: 'packages/a/deno.json', content: MEMBER, member: 'packages/a' },
      { path: 'packages/b/deno.json', content: MEMBER, member: 'packages/b' },
    ]);
    assertEquals(workspaceManifestPaths(manifests), [
      'packages/a/deno.json',
      'packages/b/deno.json',
    ]);
    // Members named one by one need no directory listing.
    assertEquals(listed, []);
  });

  await t.step('a deno.json with comments and trailing commas', async () => {
    const { manifests } = await readManifests({
      'deno.json': '{\n  // lockstep\n  "version": "1.0.0",\n' +
        '  "workspace": [\n    "./packages/a", /* the core */\n  ],\n}\n',
      'packages/a/deno.json': MEMBER,
    });

    assertEquals(workspaceManifestPaths(manifests), ['packages/a/deno.json']);
  });

  await t.step('deno.json "workspace": { "members": [...] }', async () => {
    const { manifests } = await readManifests({
      'deno.json': '{ "workspace": { "members": ["./packages/a"] } }\n',
      'packages/a/deno.json': MEMBER,
    });

    assertEquals(workspaceManifestPaths(manifests), ['packages/a/deno.json']);
  });

  await t.step('package.json "workspaces", as a list and as { "packages": [...] }', async () => {
    for (const workspaces of [['packages/a'], { packages: ['packages/a'], nohoist: ['**/x'] }]) {
      const { manifests } = await readManifests({
        'package.json': JSON.stringify({ name: 'root', version: '1.0.0', workspaces }),
        'packages/a/package.json': MEMBER,
      });

      assertEquals(workspaceManifestPaths(manifests), ['packages/a/package.json']);
    }
  });

  await t.step('a member with both manifests gets both', async () => {
    const { manifests } = await readManifests({
      'deno.json': '{ "workspace": ["packages/a"] }\n',
      'packages/a/deno.json': MEMBER,
      'packages/a/package.json': MEMBER,
    });

    assertEquals(workspaceManifestPaths(manifests), [
      'packages/a/deno.json',
      'packages/a/package.json',
    ]);
  });

  await t.step('"<dir>/*": every directory inside, sorted, without manifest skipped', async () => {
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

    assertEquals(listed, ['packages']);
    assertEquals(workspaceManifestPaths(manifests), [
      'packages/api/deno.json',
      'packages/web/package.json',
    ]);
  });

  await t.step('"<dir>/*" of a directory that does not exist matches nothing', async () => {
    const { manifests } = await readManifests({
      'package.json': '{ "workspaces": ["packages/*"] }\n',
    });

    assertEquals(manifests.map((m) => m.path), ['package.json']);
  });

  await t.step('a member listed twice is read once', async () => {
    const { manifests } = await readManifests({
      'deno.json': '{ "workspace": ["./packages/a", "packages/*"] }\n',
      'package.json': '{ "workspaces": ["packages/a", "packages/b"] }\n',
      'packages/a/package.json': MEMBER,
      'packages/b/package.json': MEMBER,
    });

    assertEquals(workspaceManifestPaths(manifests), [
      'packages/a/package.json',
      'packages/b/package.json',
    ]);
  });

  await t.step('"." is the root, already in the list', async () => {
    const { manifests } = await readManifests({
      'deno.json': '{ "version": "1.0.0", "workspace": [".", "./packages/a"] }\n',
      'packages/a/deno.json': MEMBER,
    });

    assertEquals(manifests.map((m) => m.path), ['deno.json', 'packages/a/deno.json']);
  });

  await t.step('outside a workspace: no member, no listing', async () => {
    const { manifests, listed } = await readManifests({
      'deno.json': VERSION_1,
      'package.json': VERSION_1,
    });

    assertEquals(workspaceManifestPaths(manifests), []);
    assertEquals(listed, []);
  });
});

Deno.test('readUpdatableManifests: workspaces pls refuses', async (t) => {
  await t.step('a pattern other than "<dir>/*"', async () => {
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

        assertEquals(error.code, 'WORKSPACE_PATTERN_UNSUPPORTED', pattern);
        assertStringIncludes(error.message, `Workspace pattern "${pattern}"`);
        assertStringIncludes(error.message, `(in "${field}" of ${path}) is not supported`);
        assertStringIncludes(error.message, `List the members explicitly in ${path}`);
        assertStringIncludes(error.message, 'or use "<dir>/*"');
        assertEquals(error.details, { pattern, manifest: path });
      }
    }
  });

  await t.step('a member listed by name that has no manifest', async () => {
    const error = await readManifestsError({
      'deno.json': '{ "workspace": ["./packages/a", "./packages/gone"] }\n',
      'packages/a/deno.json': MEMBER,
      'packages/gone/README.md': 'moved\n',
    });

    assertEquals(error.code, 'WORKSPACE_MEMBER_NOT_FOUND');
    assertStringIncludes(
      error.message,
      'Workspace member "./packages/gone" (in "workspace" of deno.json) has neither deno.json ' +
        'nor package.json',
    );
    assertStringIncludes(error.message, 'or remove "./packages/gone" from deno.json');
    assertEquals(error.details, {
      member: './packages/gone',
      dir: 'packages/gone',
      manifest: 'deno.json',
    });
  });

  await t.step('a member listed by name is checked even when "*" also matches it', async () => {
    const error = await readManifestsError({
      'package.json': '{ "workspaces": ["packages/*", "packages/docs"] }\n',
      'packages/docs/index.md': '# docs\n',
    });

    assertEquals(error.code, 'WORKSPACE_MEMBER_NOT_FOUND');
    assertStringIncludes(error.message, '"packages/docs" (in "workspaces" of package.json)');
  });

  await t.step('a member outside the repository', async () => {
    for (const member of ['../shared', '/srv/shared', 'packages/../../shared']) {
      const error = await readManifestsError({
        'deno.json': JSON.stringify({ workspace: [member] }),
      });

      assertEquals(error.code, 'WORKSPACE_MEMBER_OUTSIDE_REPOSITORY', member);
      assertStringIncludes(error.message, `Workspace member "${member}" in deno.json`);
    }
  });

  await t.step('a workspace field that is not a list of directories', async () => {
    for (const workspace of ['packages/a', [1], { members: 'packages/a' }]) {
      const error = await readManifestsError({
        'deno.json': JSON.stringify({ workspace }),
      });

      assertEquals(error.code, 'MANIFEST_INVALID');
      assertStringIncludes(error.message, '"workspace" in deno.json must be a list');
    }
  });

  await t.step('a root manifest that is not JSON', async () => {
    const error = await readManifestsError({ 'package.json': '{ broken' });

    assertEquals(error.code, 'MANIFEST_INVALID');
    assertStringIncludes(error.message, 'package.json is not valid JSON');
  });
});

Deno.test('updateManifestVersion', async (t) => {
  await t.step('updates version in JSON manifest', () => {
    const content = JSON.stringify({ name: 'test', version: '1.0.0' }, null, 2);
    const result = updateManifestVersion({ path: 'deno.json', content }, '2.0.0');
    const parsed = JSON.parse(result);

    assertEquals(parsed.version, '2.0.0');
    assertEquals(parsed.name, 'test');
  });

  await t.step('works for package.json', () => {
    const content = JSON.stringify({ name: 'test', version: '1.0.0' }, null, 2);
    const result = updateManifestVersion({ path: 'package.json', content }, '2.0.0');
    const parsed = JSON.parse(result);

    assertEquals(parsed.version, '2.0.0');
  });

  await t.step('updates the entries of an npm lockfile', () => {
    const content = '{\n  "name": "app",\n  "version": "1.0.0",\n  "lockfileVersion": 3,\n' +
      '  "packages": {\n    "": {\n      "name": "app",\n      "version": "1.0.0"\n    }\n  }\n}\n';
    const result = updateManifestVersion(
      { path: 'package-lock.json', content, lockfilePackages: [''] },
      '2.0.0',
    );

    assertEquals(result, content.replaceAll('1.0.0', '2.0.0'));
  });
});

// The lockfiles below are as npm 10.9.9 writes them (`npm install --package-lock-only`),
// before and after the change to the package.json files, checked on 2026-11-30.
Deno.test('updateNpmLockfileVersion', async (t) => {
  await t.step('a workspace: the root, the members, and a member without a version', () => {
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
    assertEquals(updateNpmLockfileVersion('package-lock.json', before, '1.3.0', packages), after);
  });

  await t.step('a package.json that had no version: it goes after "name"', () => {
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
    assertEquals(updateNpmLockfileVersion('package-lock.json', before, '1.0.0', ['']), after);
  });

  await t.step('dependencies keep their versions, also one equal to the release', () => {
    const before = '{\n  "name": "app",\n  "version": "1.0.0",\n  "lockfileVersion": 3,\n' +
      '  "packages": {\n    "": {\n      "name": "app",\n      "version": "1.0.0",\n' +
      '      "dependencies": {\n        "dep": "^1.0.0"\n      }\n    },\n' +
      '    "node_modules/dep": {\n      "version": "1.0.0"\n    },\n' +
      '    "../shared": {\n      "name": "shared",\n      "version": "1.0.0"\n    }\n  }\n}\n';
    const after = updateNpmLockfileVersion('package-lock.json', before, '2.0.0', ['']);

    const lock = JSON.parse(after);
    assertEquals(lock.version, '2.0.0');
    assertEquals(lock.packages[''].version, '2.0.0');
    assertEquals(lock.packages[''].dependencies, { dep: '^1.0.0' });
    assertEquals(lock.packages['node_modules/dep'].version, '1.0.0');
    assertEquals(lock.packages['../shared'].version, '1.0.0');
  });

  await t.step('lockfileVersion 1: the top-level version only', () => {
    const before = '{\n  "name": "app",\n  "version": "1.0.0",\n  "lockfileVersion": 1,\n' +
      '  "requires": true,\n  "dependencies": {\n    "dep": {\n      "version": "1.0.0"\n' +
      '    }\n  }\n}\n';

    assertEquals(
      updateNpmLockfileVersion('package-lock.json', before, '2.0.0', ['']),
      before.replace(
        '"version": "1.0.0",\n  "lockfileVersion"',
        '"version": "2.0.0",\n  "lockfileVersion"',
      ),
    );
  });

  await t.step('a member the lockfile does not have yet is left to npm', () => {
    const before = '{\n  "name": "root",\n  "version": "1.0.0",\n  "lockfileVersion": 3,\n' +
      '  "packages": {\n    "": {\n      "name": "root",\n      "version": "1.0.0"\n    }\n  }\n}\n';

    assertEquals(
      updateNpmLockfileVersion('package-lock.json', before, '2.0.0', ['', 'packages/new']),
      before.replaceAll('1.0.0', '2.0.0'),
    );
  });

  await t.step('tabs and CRLF line endings stay', () => {
    const before = '{\r\n\t"name": "tab",\r\n\t"lockfileVersion": 3,\r\n\t"packages": {\r\n' +
      '\t\t"": {\r\n\t\t\t"name": "tab"\r\n\t\t}\r\n\t}\r\n}\r\n';
    const after = '{\r\n\t"name": "tab",\r\n\t"version": "1.0.0",\r\n\t"lockfileVersion": 3,\r\n' +
      '\t"packages": {\r\n\t\t"": {\r\n\t\t\t"name": "tab",\r\n\t\t\t"version": "1.0.0"\r\n' +
      '\t\t}\r\n\t}\r\n}\r\n';

    assertEquals(updateNpmLockfileVersion('package-lock.json', before, '1.0.0', ['']), after);
  });

  await t.step('content that is not JSON stops the release', () => {
    const error = assertThrows(
      () => updateNpmLockfileVersion('package-lock.json', '{ "version": ', '2.0.0', ['']),
      PlsError,
    );

    assertEquals(error.code, 'MANIFEST_INVALID');
    assertStringIncludes(error.message, 'package-lock.json is not valid JSON');
  });
});

Deno.test('updateJsonVersion', async (t) => {
  await t.step('updates version in JSON', () => {
    const content = JSON.stringify({ name: 'test', version: '1.0.0' }, null, 2);
    const result = updateJsonVersion('package.json', content, '2.0.0');
    const parsed = JSON.parse(result);

    assertEquals(parsed.version, '2.0.0');
    assertEquals(parsed.name, 'test');
  });

  await t.step('changes only the version value, byte for byte', () => {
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
      assertEquals(updateJsonVersion('package.json', content, '2.0.0'), expected);
    }
  });

  await t.step('updates the top-level field, not a nested or quoted "version"', () => {
    const content = '{\n  "engines": { "version": "9.9.9" },\n' +
      '  "description": "set \\"version\\": \\"0.0.0\\" here",\n' +
      '  "tools": [{ "version": "8.8.8" }],\n  "version": "1.0.0"\n}\n';

    assertEquals(
      updateJsonVersion('package.json', content, '2.0.0'),
      content.replace('"version": "1.0.0"\n}', '"version": "2.0.0"\n}'),
    );
  });

  await t.step('escapes the new value as JSON', () => {
    assertEquals(
      updateJsonVersion('package.json', '{"version": "1.0.0"}', '2.0.0-"x"'),
      '{"version": "2.0.0-\\"x\\""}',
    );
  });

  await t.step('adds version field when missing', () => {
    const content = JSON.stringify({ name: 'test' }, null, 2);
    const result = updateJsonVersion('package.json', content, '1.0.0');
    const parsed = JSON.parse(result);

    assertEquals(parsed.version, '1.0.0');
  });

  await t.step('leaves a file with comments and no version field as it is', () => {
    const content = '{\n  // tasks only\n  "tasks": { "dev": "deno run main.ts" },\n}\n';
    assertEquals(updateJsonVersion('deno.json', content, '1.0.0'), content);
  });

  await t.step('refuses content that is not JSON, naming the file', () => {
    for (const content of ['{ broken', 'not valid json', '{"version": "1.0.0",, }', '']) {
      const error = assertThrows(
        () => updateJsonVersion('package.json', content, '1.0.0'),
        PlsError,
        'package.json is not valid JSON',
      );
      assertEquals(error.code, 'MANIFEST_INVALID', content);
    }
  });

  await t.step('refuses JSON that is not an object', () => {
    const error = assertThrows(
      () => updateJsonVersion('package.json', '["1.0.0"]', '2.0.0'),
      PlsError,
      'package.json must hold a JSON object',
    );
    assertEquals(error.code, 'MANIFEST_INVALID');
  });
});

Deno.test('extractVersionFromJson', async (t) => {
  await t.step('extracts version', () => {
    assertEquals(extractVersionFromJson('package.json', '{"version": "1.2.3"}'), '1.2.3');
  });

  await t.step('extracts the version of a deno.json with comments', () => {
    const content = '{\n  // the package\n  "version": "1.2.3", // released\n}\n';
    assertEquals(extractVersionFromJson('deno.json', content), '1.2.3');
  });

  await t.step('returns null for missing version', () => {
    assertEquals(extractVersionFromJson('package.json', '{"name": "test"}'), null);
  });

  await t.step('refuses content that is not JSON, naming the file', () => {
    const error = assertThrows(
      () => extractVersionFromJson('deno.json', '{ broken'),
      PlsError,
      'deno.json is not valid JSON',
    );
    assertEquals(error.code, 'MANIFEST_INVALID');
  });
});
