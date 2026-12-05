/**
 * End-to-end release cycle tests per ecosystem.
 *
 * Each test creates a real git repo with realistic project files,
 * runs through init and release, then verifies every output artifact.
 *
 * File contents are compared with the exact text expected, for precise
 * regression detection.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestRepo } from './test_helpers.ts';
import { initWorkflow } from '../../src/workflows/init.ts';
import { localReleaseWorkflow } from '../../src/workflows/local-release.ts';
import { PlsError } from '../../src/lib/error.ts';

// --- Deno ecosystem ---

test('e2e: Deno project — full release cycle', async (t) => {
  const { git, cleanup } = await createTestRepo();

  try {
    // Setup: deno.json with version + version file with @pls-version marker
    await git.writeFile(
      'deno.json',
      JSON.stringify({ name: '@test/app', version: '1.0.0' }, null, 2) + '\n',
    );
    await git.writeFile(
      'src/version.ts',
      '// @pls-version\nexport const VERSION = "1.0.0";\n',
    );
    await git.commitAll('chore: initial project');

    await t.test('init detects version from deno.json', async () => {
      const result = await initWorkflow(git, {
        versionFile: 'src/version.ts',
        dryRun: false,
      });

      assert.equal(result.version, '1.0.0');
      assert.equal(result.tag, 'v1.0.0');
      assert.equal(result.dryRun, false);
      assert.equal(result.filesCreated.includes('.pls/versions.json'), true);
      assert.equal(await git.tagExists('v1.0.0'), true);

      assert.equal(
        await git.readFile('.pls/versions.json'),
        [
          '{',
          '  ".": {',
          '    "version": "1.0.0",',
          '    "versionFile": "src/version.ts"',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
    });

    // Commit init files (initWorkflow writes but doesn't commit)
    await git.commitAll('chore: initialize pls');

    await t.test('release after feat commit bumps minor', async () => {
      // Add a feature
      await git.writeFile('src/greeting.ts', 'export function hello() { return "hi"; }\n');
      await git.commitAll('feat: add greeting');

      const result = await localReleaseWorkflow(git, { dryRun: false, push: false });

      assert.equal(result.released, true);
      assert.equal(result.version, '1.1.0');
      assert.equal(result.tag, 'v1.1.0');
      assert.equal(result.bump?.type, 'minor');
      assert.equal(result.bump?.from, '1.0.0');
      assert.equal(result.bump?.to, '1.1.0');
      assert.equal(await git.tagExists('v1.1.0'), true);

      assert.equal(
        await git.readFile('.pls/versions.json'),
        [
          '{',
          '  ".": {',
          '    "version": "1.1.0",',
          '    "versionFile": "src/version.ts"',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('deno.json'),
        [
          '{',
          '  "name": "@test/app",',
          '  "version": "1.1.0"',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('src/version.ts'),
        '// @pls-version\nexport const VERSION = "1.1.0";\n',
      );
      assert.equal(
        await git.readFile('CHANGELOG.md'),
        [
          '# Changelog',
          '',
          '## 1.1.0',
          '',
          '### Features',
          '',
          '- add greeting',
          '',
          '### Chores',
          '',
          '- initialize pls',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.getCommitMessage('HEAD'),
        [
          'chore: release v1.1.0',
          '',
          '---pls-release---',
          'version: 1.1.0',
          'from: 1.0.0',
          'type: minor',
          '---pls-release---',
        ].join('\n'),
      );
    });

    await t.test('second release after fix commit bumps patch', async () => {
      await git.writeFile('src/greeting.ts', 'export function hello() { return "hello"; }\n');
      await git.commitAll('fix: correct greeting message');

      const result = await localReleaseWorkflow(git, { dryRun: false, push: false });

      assert.equal(result.released, true);
      assert.equal(result.version, '1.1.1');
      assert.equal(result.tag, 'v1.1.1');
      assert.equal(result.bump?.type, 'patch');
      assert.equal(result.bump?.from, '1.1.0');
      assert.equal(result.bump?.to, '1.1.1');
      assert.equal(await git.tagExists('v1.1.1'), true);

      assert.equal(
        await git.readFile('.pls/versions.json'),
        [
          '{',
          '  ".": {',
          '    "version": "1.1.1",',
          '    "versionFile": "src/version.ts"',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('deno.json'),
        [
          '{',
          '  "name": "@test/app",',
          '  "version": "1.1.1"',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('src/version.ts'),
        '// @pls-version\nexport const VERSION = "1.1.1";\n',
      );
      assert.equal(
        await git.readFile('CHANGELOG.md'),
        [
          '# Changelog',
          '',
          '## 1.1.1',
          '',
          '### Bug Fixes',
          '',
          '- correct greeting message',
          '',
          '## 1.1.0',
          '',
          '### Features',
          '',
          '- add greeting',
          '',
          '### Chores',
          '',
          '- initialize pls',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.getCommitMessage('HEAD'),
        [
          'chore: release v1.1.1',
          '',
          '---pls-release---',
          'version: 1.1.1',
          'from: 1.1.0',
          'type: patch',
          '---pls-release---',
        ].join('\n'),
      );
    });
  } finally {
    await cleanup();
  }
});

// --- Node ecosystem ---

test('e2e: Node project — full release cycle', async (t) => {
  const { git, cleanup } = await createTestRepo();

  try {
    await git.writeFile(
      'package.json',
      JSON.stringify({ name: 'test-app', version: '2.0.0' }, null, 2) + '\n',
    );
    await git.writeFile(
      'src/version.ts',
      '// @pls-version\nexport const VERSION = "2.0.0";\n',
    );
    await git.commitAll('chore: initial project');

    await t.test('init detects version from package.json', async () => {
      const result = await initWorkflow(git, {
        versionFile: 'src/version.ts',
        dryRun: false,
      });

      assert.equal(result.version, '2.0.0');
      assert.equal(result.tag, 'v2.0.0');
      assert.equal(await git.tagExists('v2.0.0'), true);

      assert.equal(
        await git.readFile('.pls/versions.json'),
        [
          '{',
          '  ".": {',
          '    "version": "2.0.0",',
          '    "versionFile": "src/version.ts"',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
    });

    await git.commitAll('chore: initialize pls');

    await t.test('release after fix commit bumps patch', async () => {
      await git.writeFile('src/bug.ts', 'export function fixed() {}\n');
      await git.commitAll('fix: resolve crash on startup');

      const result = await localReleaseWorkflow(git, { dryRun: false, push: false });

      assert.equal(result.released, true);
      assert.equal(result.version, '2.0.1');
      assert.equal(result.bump?.type, 'patch');
      assert.equal(await git.tagExists('v2.0.1'), true);

      assert.equal(
        await git.readFile('.pls/versions.json'),
        [
          '{',
          '  ".": {',
          '    "version": "2.0.1",',
          '    "versionFile": "src/version.ts"',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('package.json'),
        [
          '{',
          '  "name": "test-app",',
          '  "version": "2.0.1"',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('src/version.ts'),
        '// @pls-version\nexport const VERSION = "2.0.1";\n',
      );
      assert.equal(
        await git.readFile('CHANGELOG.md'),
        [
          '# Changelog',
          '',
          '## 2.0.1',
          '',
          '### Bug Fixes',
          '',
          '- resolve crash on startup',
          '',
          '### Chores',
          '',
          '- initialize pls',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.getCommitMessage('HEAD'),
        [
          'chore: release v2.0.1',
          '',
          '---pls-release---',
          'version: 2.0.1',
          'from: 2.0.0',
          'type: patch',
          '---pls-release---',
        ].join('\n'),
      );
    });

    await t.test('second release after feat commit bumps minor', async () => {
      await git.writeFile('src/feature.ts', 'export function newFeature() {}\n');
      await git.commitAll('feat: add new feature');

      const result = await localReleaseWorkflow(git, { dryRun: false, push: false });

      assert.equal(result.released, true);
      assert.equal(result.version, '2.1.0');
      assert.equal(result.tag, 'v2.1.0');
      assert.equal(result.bump?.type, 'minor');
      assert.equal(result.bump?.from, '2.0.1');
      assert.equal(result.bump?.to, '2.1.0');
      assert.equal(await git.tagExists('v2.1.0'), true);

      assert.equal(
        await git.readFile('.pls/versions.json'),
        [
          '{',
          '  ".": {',
          '    "version": "2.1.0",',
          '    "versionFile": "src/version.ts"',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('package.json'),
        [
          '{',
          '  "name": "test-app",',
          '  "version": "2.1.0"',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('src/version.ts'),
        '// @pls-version\nexport const VERSION = "2.1.0";\n',
      );
      assert.equal(
        await git.readFile('CHANGELOG.md'),
        [
          '# Changelog',
          '',
          '## 2.1.0',
          '',
          '### Features',
          '',
          '- add new feature',
          '',
          '## 2.0.1',
          '',
          '### Bug Fixes',
          '',
          '- resolve crash on startup',
          '',
          '### Chores',
          '',
          '- initialize pls',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.getCommitMessage('HEAD'),
        [
          'chore: release v2.1.0',
          '',
          '---pls-release---',
          'version: 2.1.0',
          'from: 2.0.1',
          'type: minor',
          '---pls-release---',
        ].join('\n'),
      );
    });
  } finally {
    await cleanup();
  }
});

// --- Go ecosystem (modeled after openai/openai-go) ---

test('e2e: Go project — full release cycle', async (t) => {
  const { git, cleanup } = await createTestRepo();

  try {
    // Realistic Go project layout: go.mod + internal/version.go with PackageVersion constant
    await git.writeFile('go.mod', 'module github.com/example/app\n\ngo 1.22\n');
    await git.writeFile('go.sum', '');
    await git.writeFile(
      'internal/version.go',
      'package internal\n\n// @pls-version\nconst PackageVersion = "1.0.0"\n',
    );
    await git.writeFile(
      'cmd/app/main.go',
      'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("hello")\n}\n',
    );
    await git.commitAll('chore: initial project');

    await t.test('init without --version fails for Go', async () => {
      await assert.rejects(
        () => initWorkflow(git, { versionFile: 'internal/version.go', dryRun: false }),
        (error: unknown) => {
          assert.ok(error instanceof PlsError);
          assert.ok(error.message.includes('Could not detect version'), error.message);
          return true;
        },
      );
    });

    await t.test('init with --version succeeds', async () => {
      const result = await initWorkflow(git, {
        version: '1.0.0',
        versionFile: 'internal/version.go',
        dryRun: false,
      });

      assert.equal(result.version, '1.0.0');
      assert.equal(await git.tagExists('v1.0.0'), true);

      assert.equal(
        await git.readFile('.pls/versions.json'),
        [
          '{',
          '  ".": {',
          '    "version": "1.0.0",',
          '    "versionFile": "internal/version.go"',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
    });

    await git.commitAll('chore: initialize pls');

    await t.test('release updates version file but not go.mod', async () => {
      await git.writeFile('internal/client.go', 'package internal\n\ntype Client struct{}\n');
      await git.commitAll('feat: add HTTP client');

      await git.writeFile('internal/handler.go', 'package internal\n\nfunc Handle() {}\n');
      await git.commitAll('fix: handle edge case');

      const result = await localReleaseWorkflow(git, { dryRun: false, push: false });

      assert.equal(result.released, true);
      assert.equal(result.version, '1.1.0');
      assert.equal(await git.tagExists('v1.1.0'), true);

      assert.equal(
        await git.readFile('.pls/versions.json'),
        [
          '{',
          '  ".": {',
          '    "version": "1.1.0",',
          '    "versionFile": "internal/version.go"',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('internal/version.go'),
        [
          'package internal',
          '',
          '// @pls-version',
          'const PackageVersion = "1.1.0"',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('go.mod'),
        [
          'module github.com/example/app',
          '',
          'go 1.22',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('CHANGELOG.md'),
        [
          '# Changelog',
          '',
          '## 1.1.0',
          '',
          '### Features',
          '',
          '- add HTTP client',
          '',
          '### Bug Fixes',
          '',
          '- handle edge case',
          '',
          '### Chores',
          '',
          '- initialize pls',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.getCommitMessage('HEAD'),
        [
          'chore: release v1.1.0',
          '',
          '---pls-release---',
          'version: 1.1.0',
          'from: 1.0.0',
          'type: minor',
          '---pls-release---',
        ].join('\n'),
      );
    });

    await t.test('second release after fix commit bumps patch', async () => {
      await git.writeFile(
        'internal/handler.go',
        'package internal\n\nfunc Handle() error { return nil }\n',
      );
      await git.commitAll('fix: return error from handler');

      const result = await localReleaseWorkflow(git, { dryRun: false, push: false });

      assert.equal(result.released, true);
      assert.equal(result.version, '1.1.1');
      assert.equal(result.tag, 'v1.1.1');
      assert.equal(result.bump?.type, 'patch');
      assert.equal(result.bump?.from, '1.1.0');
      assert.equal(result.bump?.to, '1.1.1');
      assert.equal(await git.tagExists('v1.1.1'), true);

      assert.equal(
        await git.readFile('.pls/versions.json'),
        [
          '{',
          '  ".": {',
          '    "version": "1.1.1",',
          '    "versionFile": "internal/version.go"',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('internal/version.go'),
        [
          'package internal',
          '',
          '// @pls-version',
          'const PackageVersion = "1.1.1"',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('go.mod'),
        [
          'module github.com/example/app',
          '',
          'go 1.22',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('CHANGELOG.md'),
        [
          '# Changelog',
          '',
          '## 1.1.1',
          '',
          '### Bug Fixes',
          '',
          '- return error from handler',
          '',
          '## 1.1.0',
          '',
          '### Features',
          '',
          '- add HTTP client',
          '',
          '### Bug Fixes',
          '',
          '- handle edge case',
          '',
          '### Chores',
          '',
          '- initialize pls',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.getCommitMessage('HEAD'),
        [
          'chore: release v1.1.1',
          '',
          '---pls-release---',
          'version: 1.1.1',
          'from: 1.1.0',
          'type: patch',
          '---pls-release---',
        ].join('\n'),
      );
    });
  } finally {
    await cleanup();
  }
});

// --- Python/uv ecosystem (modeled after openai/openai-python) ---

test('e2e: Python/uv project — full release cycle', async (t) => {
  const { git, cleanup } = await createTestRepo();

  try {
    // Realistic uv project layout: pyproject.toml + src/pkg/_version.py
    const pyprojectToml = [
      '[project]',
      'name = "mypackage"',
      'version = "0.1.0"',
      'description = "A test package"',
      'requires-python = ">= 3.10"',
      '',
      '[build-system]',
      'requires = ["hatchling"]',
      'build-backend = "hatchling.build"',
      '',
    ].join('\n');
    await git.writeFile('pyproject.toml', pyprojectToml);
    await git.writeFile(
      'src/mypackage/_version.py',
      '# @pls-version\n__version__ = "0.1.0"\n',
    );
    await git.writeFile('src/mypackage/__init__.py', 'from ._version import __version__\n');
    await git.writeFile('src/mypackage/core.py', 'def run() -> None:\n    pass\n');
    await git.commitAll('chore: initial project');

    await t.test('init without --version fails (no recognized manifest)', async () => {
      await assert.rejects(() =>
        initWorkflow(git, {
          versionFile: 'src/mypackage/_version.py',
          dryRun: false,
        }), (error: unknown) => {
        assert.ok(error instanceof PlsError);
        assert.ok(error.message.includes('Could not detect version'), error.message);
        return true;
      });
    });

    await t.test('init with --version succeeds', async () => {
      const result = await initWorkflow(git, {
        version: '0.1.0',
        versionFile: 'src/mypackage/_version.py',
        dryRun: false,
      });

      assert.equal(result.version, '0.1.0');
      assert.equal(await git.tagExists('v0.1.0'), true);

      assert.equal(
        await git.readFile('.pls/versions.json'),
        [
          '{',
          '  ".": {',
          '    "version": "0.1.0",',
          '    "versionFile": "src/mypackage/_version.py"',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
    });

    await git.commitAll('chore: initialize pls');

    await t.test('release updates version file, pyproject.toml unchanged', async () => {
      await git.writeFile('src/mypackage/feature.py', 'def new_feature() -> None:\n    pass\n');
      await git.commitAll('feat: add new feature');

      const result = await localReleaseWorkflow(git, { dryRun: false, push: false });

      assert.equal(result.released, true);
      assert.equal(result.version, '0.2.0');
      assert.equal(await git.tagExists('v0.2.0'), true);

      assert.equal(
        await git.readFile('.pls/versions.json'),
        [
          '{',
          '  ".": {',
          '    "version": "0.2.0",',
          '    "versionFile": "src/mypackage/_version.py"',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('src/mypackage/_version.py'),
        '# @pls-version\n__version__ = "0.2.0"\n',
      );
      assert.equal(
        await git.readFile('pyproject.toml'),
        [
          '[project]',
          'name = "mypackage"',
          'version = "0.1.0"',
          'description = "A test package"',
          'requires-python = ">= 3.10"',
          '',
          '[build-system]',
          'requires = ["hatchling"]',
          'build-backend = "hatchling.build"',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('CHANGELOG.md'),
        [
          '# Changelog',
          '',
          '## 0.2.0',
          '',
          '### Features',
          '',
          '- add new feature',
          '',
          '### Chores',
          '',
          '- initialize pls',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.getCommitMessage('HEAD'),
        [
          'chore: release v0.2.0',
          '',
          '---pls-release---',
          'version: 0.2.0',
          'from: 0.1.0',
          'type: minor',
          '---pls-release---',
        ].join('\n'),
      );
    });

    await t.test('second release after fix commit bumps patch', async () => {
      await git.writeFile(
        'src/mypackage/feature.py',
        'def new_feature() -> str:\n    return "fixed"\n',
      );
      await git.commitAll('fix: correct feature return type');

      const result = await localReleaseWorkflow(git, { dryRun: false, push: false });

      assert.equal(result.released, true);
      assert.equal(result.version, '0.2.1');
      assert.equal(result.tag, 'v0.2.1');
      assert.equal(result.bump?.type, 'patch');
      assert.equal(result.bump?.from, '0.2.0');
      assert.equal(result.bump?.to, '0.2.1');
      assert.equal(await git.tagExists('v0.2.1'), true);

      assert.equal(
        await git.readFile('.pls/versions.json'),
        [
          '{',
          '  ".": {',
          '    "version": "0.2.1",',
          '    "versionFile": "src/mypackage/_version.py"',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('src/mypackage/_version.py'),
        '# @pls-version\n__version__ = "0.2.1"\n',
      );
      assert.equal(
        await git.readFile('pyproject.toml'),
        [
          '[project]',
          'name = "mypackage"',
          'version = "0.1.0"',
          'description = "A test package"',
          'requires-python = ">= 3.10"',
          '',
          '[build-system]',
          'requires = ["hatchling"]',
          'build-backend = "hatchling.build"',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('CHANGELOG.md'),
        [
          '# Changelog',
          '',
          '## 0.2.1',
          '',
          '### Bug Fixes',
          '',
          '- correct feature return type',
          '',
          '## 0.2.0',
          '',
          '### Features',
          '',
          '- add new feature',
          '',
          '### Chores',
          '',
          '- initialize pls',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.getCommitMessage('HEAD'),
        [
          'chore: release v0.2.1',
          '',
          '---pls-release---',
          'version: 0.2.1',
          'from: 0.2.0',
          'type: patch',
          '---pls-release---',
        ].join('\n'),
      );
    });
  } finally {
    await cleanup();
  }
});

// --- Multi-manifest ---

test('e2e: Multi-manifest project — both deno.json and package.json updated', async (t) => {
  const { git, cleanup } = await createTestRepo();

  try {
    await git.writeFile(
      'deno.json',
      JSON.stringify({ name: '@test/multi', version: '3.0.0' }, null, 2) + '\n',
    );
    await git.writeFile(
      'package.json',
      JSON.stringify({ name: 'test-multi', version: '3.0.0' }, null, 2) + '\n',
    );
    await git.writeFile(
      'src/version.ts',
      '// @pls-version\nexport const VERSION = "3.0.0";\n',
    );
    await git.commitAll('chore: initial project');

    await t.test('init detects version from deno.json (priority)', async () => {
      const result = await initWorkflow(git, {
        versionFile: 'src/version.ts',
        dryRun: false,
      });

      assert.equal(result.version, '3.0.0');
    });

    await git.commitAll('chore: initialize pls');

    await t.test('release updates both manifests', async () => {
      await git.writeFile('src/feature.ts', 'export const x = 1;\n');
      await git.commitAll('feat!: breaking redesign');

      const result = await localReleaseWorkflow(git, { dryRun: false, push: false });

      assert.equal(result.released, true);
      assert.equal(result.version, '4.0.0');
      assert.equal(result.bump?.type, 'major');
      assert.equal(await git.tagExists('v4.0.0'), true);

      assert.equal(
        await git.readFile('.pls/versions.json'),
        [
          '{',
          '  ".": {',
          '    "version": "4.0.0",',
          '    "versionFile": "src/version.ts"',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('deno.json'),
        [
          '{',
          '  "name": "@test/multi",',
          '  "version": "4.0.0"',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('package.json'),
        [
          '{',
          '  "name": "test-multi",',
          '  "version": "4.0.0"',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('src/version.ts'),
        '// @pls-version\nexport const VERSION = "4.0.0";\n',
      );
      assert.equal(
        await git.readFile('CHANGELOG.md'),
        [
          '# Changelog',
          '',
          '## 4.0.0',
          '',
          '### ⚠️ Breaking Changes',
          '',
          '- breaking redesign',
          '',
          '### Chores',
          '',
          '- initialize pls',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.getCommitMessage('HEAD'),
        [
          'chore: release v4.0.0',
          '',
          '---pls-release---',
          'version: 4.0.0',
          'from: 3.0.0',
          'type: major',
          '---pls-release---',
        ].join('\n'),
      );
    });

    await t.test('second release after feat commit bumps minor', async () => {
      await git.writeFile('src/utils.ts', 'export function helper() { return true; }\n');
      await git.commitAll('feat: add utility helpers');

      const result = await localReleaseWorkflow(git, { dryRun: false, push: false });

      assert.equal(result.released, true);
      assert.equal(result.version, '4.1.0');
      assert.equal(result.tag, 'v4.1.0');
      assert.equal(result.bump?.type, 'minor');
      assert.equal(result.bump?.from, '4.0.0');
      assert.equal(result.bump?.to, '4.1.0');
      assert.equal(await git.tagExists('v4.1.0'), true);

      assert.equal(
        await git.readFile('.pls/versions.json'),
        [
          '{',
          '  ".": {',
          '    "version": "4.1.0",',
          '    "versionFile": "src/version.ts"',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('deno.json'),
        [
          '{',
          '  "name": "@test/multi",',
          '  "version": "4.1.0"',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('package.json'),
        [
          '{',
          '  "name": "test-multi",',
          '  "version": "4.1.0"',
          '}',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.readFile('src/version.ts'),
        '// @pls-version\nexport const VERSION = "4.1.0";\n',
      );
      assert.equal(
        await git.readFile('CHANGELOG.md'),
        [
          '# Changelog',
          '',
          '## 4.1.0',
          '',
          '### Features',
          '',
          '- add utility helpers',
          '',
          '## 4.0.0',
          '',
          '### ⚠️ Breaking Changes',
          '',
          '- breaking redesign',
          '',
          '### Chores',
          '',
          '- initialize pls',
          '',
        ].join('\n'),
      );
      assert.equal(
        await git.getCommitMessage('HEAD'),
        [
          'chore: release v4.1.0',
          '',
          '---pls-release---',
          'version: 4.1.0',
          'from: 4.0.0',
          'type: minor',
          '---pls-release---',
        ].join('\n'),
      );
    });
  } finally {
    await cleanup();
  }
});
