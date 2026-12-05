/**
 * Builds the npm packages of pls, laid out as esbuild does:
 *
 *   @dgellow/pls              the wrapper: runs the package of the platform
 *   @dgellow/pls-linux-x64    single executable
 *   @dgellow/pls-linux-arm64  single executable
 *   @dgellow/pls-darwin-arm64 single executable, unsigned: scripts/sign_macos signs it
 *   @dgellow/pls-win32-x64    single executable
 *   @dgellow/pls-darwin-x64   the JavaScript bundle, run on the Node that runs the wrapper
 *
 * A single executable is a Node.js single executable application: the
 * official Node binary of the target, with pls's bundle added
 * (`node --build-sea`). Node does not support them on Intel Macs ("macOS
 * (arm64 only; x64 is not currently supported", Node's documentation), so
 * darwin-x64 gets the bundle.
 *
 * Usage (Node 22.21 or later, after `npm ci`):
 *   node scripts/build_npm.ts                         # All platforms
 *   node scripts/build_npm.ts --platform linux-x64    # Only linux-x64
 *
 * The Node binaries are downloaded to .cache/node/ and checked against the
 * SHA-256 sums below. Building runs on linux-x64, linux-arm64, darwin-arm64 or
 * win32-x64, with the Node binary of that machine.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { withoutAuthenticode } from './authenticode.ts';
import { NODE_OPTIONS } from './node_options.ts';

/**
 * The Node release the executables are made of. `--build-sea` and
 * `"mainFormat": "module"` need 25.7 or later. To update: change the version,
 * and take the sums from https://nodejs.org/dist/v<version>/SHASUMS256.txt.
 */
const NODE_VERSION = '26.13.1';
const NODE_SHA256: Record<string, string> = {
  [`node-v${NODE_VERSION}-linux-x64.tar.xz`]:
    '5c063e46bab0fbc1c17cc445d7ff129cbdcd0471be6ed83b6ab864f8143bc864',
  [`node-v${NODE_VERSION}-linux-arm64.tar.xz`]:
    '89e1853138db51e8b82d3e98ba9c0d3f2956a28e5e55ea1b7e12d25aae92d5dd',
  [`node-v${NODE_VERSION}-darwin-arm64.tar.xz`]:
    'af6202f5370a3a5209e85dc543758dfd9f44c8726626a236730cd603a67a8559',
  'win-x64/node.exe': 'f5109dc868ec38703ad8f305e0aceece717cb60d4889873f434017af4e96cccb',
};

/**
 * The oldest Node pls supports, where it needs one: the npm wrapper that `npx
 * pls` runs, and pls itself on darwin-x64, which has no single executable.
 * `--use-env-proxy`, with which fetch follows HTTPS_PROXY as Deno does, exists
 * from 22.21.0. CI runs the tests on it (ci.yml, test-binaries); older Node
 * lines are past their end of life.
 */
const MIN_NODE = '22.21.0';

/** How pls runs on Node: see scripts/node_options.ts. */
const NODE_ARGS = NODE_OPTIONS;

interface Platform {
  /** `${process.platform}-${process.arch}` */
  key: string;
  os: string;
  cpu: string;
  /** The file in bin/. */
  binName: string;
  /** The official Node binary the executable is made of; none for the bundle. */
  node: { download: string; binary: string } | null;
}

const allPlatforms: Platform[] = [
  {
    key: 'linux-x64',
    os: 'linux',
    cpu: 'x64',
    binName: 'pls',
    node: {
      download: `node-v${NODE_VERSION}-linux-x64.tar.xz`,
      binary: `node-v${NODE_VERSION}-linux-x64/bin/node`,
    },
  },
  {
    key: 'linux-arm64',
    os: 'linux',
    cpu: 'arm64',
    binName: 'pls',
    node: {
      download: `node-v${NODE_VERSION}-linux-arm64.tar.xz`,
      binary: `node-v${NODE_VERSION}-linux-arm64/bin/node`,
    },
  },
  {
    key: 'darwin-x64',
    os: 'darwin',
    cpu: 'x64',
    binName: 'pls.mjs',
    node: null,
  },
  {
    key: 'darwin-arm64',
    os: 'darwin',
    cpu: 'arm64',
    binName: 'pls',
    node: {
      download: `node-v${NODE_VERSION}-darwin-arm64.tar.xz`,
      binary: `node-v${NODE_VERSION}-darwin-arm64/bin/node`,
    },
  },
  {
    key: 'win32-x64',
    os: 'win32',
    cpu: 'x64',
    binName: 'pls.exe',
    node: { download: 'win-x64/node.exe', binary: 'win-x64/node.exe' },
  },
];

const args = parseArgs({ options: { platform: { type: 'string' } }, allowPositionals: true });

const packageJson = JSON.parse(await readFile('./package.json', 'utf8'));
const version: string = args.positionals[0] || packageJson.version;
if (!version) {
  fail('No version. Pass it as an argument, or set "version" in package.json.');
}

const platforms = args.values.platform
  ? allPlatforms.filter((p) => p.key === args.values.platform)
  : allPlatforms;
if (platforms.length === 0) {
  fail(
    `Unknown platform "${args.values.platform}". ` +
      `Valid platforms: ${allPlatforms.map((p) => p.key).join(', ')}`,
  );
}

const hostKey = `${process.platform}-${process.arch}`;
const host = allPlatforms.find((p) => p.key === hostKey && p.node !== null);
if (!host?.node) {
  fail(
    `Building runs on Node ${NODE_VERSION} for this machine (${hostKey}), and there is ` +
      `none: build on ${allPlatforms.filter((p) => p.node).map((p) => p.key).join(', ')}.`,
  );
}

console.log(`Building @dgellow/pls ${version} (Node ${NODE_VERSION})...`);
await rm('./npm', { recursive: true, force: true });
await mkdir('./npm/.build', { recursive: true });

// One bundle for every package: ESM, with the node: built-ins left as imports.
// The executables and the darwin-x64 package start it directly, so main.ts's
// hashbang is left out.
const bundle = `${await realpath('./npm/.build')}/pls.mjs`;
const bundled = await build({
  entryPoints: ['./src/cli/main.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: `node${MIN_NODE}`,
  write: false,
  logLevel: 'warning',
});
const code = bundled.outputFiles[0].text;
await writeFile(bundle, code.startsWith('#!') ? code.slice(code.indexOf('\n') + 1) : code);

const hostNode = await nodeBinary(host.node);

for (const platform of platforms) {
  const pkg = `@dgellow/pls-${platform.key}`;
  const pkgDir = `./npm/pls-${platform.key}`;
  const output = `${pkgDir}/bin/${platform.binName}`;
  await mkdir(`${pkgDir}/bin`, { recursive: true });

  if (platform.node === null) {
    console.log(`[build] ${platform.key}: the bundle, for the system's Node`);
    await copyFile(bundle, output);
  } else {
    console.log(`[build] ${platform.key}: single executable`);
    let executable = await nodeBinary(platform.node);
    if (platform.os === 'win32') {
      const unsigned = `./npm/.build/node-${platform.key}.exe`;
      await writeFile(
        unsigned,
        withoutAuthenticode(new Uint8Array(await readFile(executable)), executable),
      );
      executable = unsigned;
    }
    const config = {
      main: bundle,
      mainFormat: 'module',
      executable: await realpath(executable),
      output: `${await realpath(`${pkgDir}/bin`)}/${platform.binName}`,
      disableExperimentalSEAWarning: true,
      // The same executable for every target. A code cache or a snapshot
      // has to be made on the target's platform.
      useCodeCache: false,
      useSnapshot: false,
      execArgv: NODE_ARGS,
      // The user's NODE_OPTIONS must not change how pls runs.
      execArgvExtension: 'none',
    };
    const configPath = `./npm/.build/sea-${platform.key}.json`;
    await writeFile(configPath, JSON.stringify(config, null, 2) + '\n');
    await run(hostNode, ['--build-sea', configPath], { NODE_OPTIONS: '' });
  }

  const pkgJson = {
    name: pkg,
    version,
    description: platform.node === null
      ? `pls for ${platform.key}, run on the system's Node (Node ${MIN_NODE} or later)`
      : `pls for ${platform.key}: a single executable, built with Node ${NODE_VERSION}`,
    license: 'Elastic-2.0',
    repository: {
      type: 'git',
      url: 'git+https://github.com/dgellow/pls.git',
    },
    os: [platform.os],
    cpu: [platform.cpu],
    ...(platform.node === null ? { engines: { node: `>=${MIN_NODE}` } } : {}),
  };
  await writeFile(`${pkgDir}/package.json`, JSON.stringify(pkgJson, null, 2) + '\n');

  const { size } = await stat(output);
  console.log(`  ${pkg}: ${(size / 1e6).toFixed(1)} MB`);
}

await rm('./npm/.build', { recursive: true });

console.log('\n[build] Creating main @dgellow/pls package...');
const mainPkgDir = './npm/pls';
await mkdir(mainPkgDir, { recursive: true });

const executables = Object.fromEntries(
  allPlatforms.filter((p) => p.node !== null).map((p) => [p.key, p.binName]),
);
const scripts = Object.fromEntries(
  allPlatforms.filter((p) => p.node === null).map((p) => [p.key, p.binName]),
);

const wrapperCode = `#!/usr/bin/env node
const { execFileSync } = require("child_process");
const path = require("path");
const fs = require("fs");

// The file in bin/ of @dgellow/pls-<platform>-<arch>.
const EXECUTABLES = ${JSON.stringify(executables)};
// Platforms whose package holds the JavaScript bundle, run on this Node.
const SCRIPTS = ${JSON.stringify(scripts)};
const SCRIPT_NODE = ${JSON.stringify(MIN_NODE)};
const SCRIPT_NODE_ARGS = ${JSON.stringify(NODE_ARGS)};

const key = \`\${process.platform}-\${process.arch}\`;
const file = EXECUTABLES[key] || SCRIPTS[key];

if (!file) {
  console.error(\`pls has no build for \${key}.\`);
  console.error("Run it from source with Deno instead: deno run -A jsr:@dgellow/pls");
  process.exit(1);
}

const pkgName = \`pls-\${key}\`;
let binPath;

const locations = [
  // Next to this package: npm/pls-<key> in a local build, and
  // node_modules/@dgellow/pls-<key> when installed.
  path.join(__dirname, "..", pkgName, "bin", file),
];

for (const loc of locations) {
  if (fs.existsSync(loc)) {
    binPath = loc;
    break;
  }
}

if (!binPath) {
  try {
    const pkgPath = require.resolve(\`@dgellow/\${pkgName}/package.json\`);
    binPath = path.join(path.dirname(pkgPath), "bin", file);
  } catch (e) {
    console.error(\`pls for \${key} is missing: the package @dgellow/\${pkgName} is not installed.\`);
    console.error("Reinstall it: npm install @dgellow/pls");
    process.exit(1);
  }
}

let program = binPath;
let args = process.argv.slice(2);
if (SCRIPTS[key]) {
  // No single executable for this platform: pls runs on this Node.
  const [major, minor] = process.versions.node.split(".").map(Number);
  const [needMajor, needMinor] = SCRIPT_NODE.split(".").map(Number);
  if (major < needMajor || (major === needMajor && minor < needMinor)) {
    console.error(\`pls on \${key} runs on your Node, and needs Node \${SCRIPT_NODE} or later. This is Node \${process.versions.node}.\`);
    console.error("Install a newer Node, then run pls again.");
    process.exit(1);
  }
  program = process.execPath;
  args = [...SCRIPT_NODE_ARGS, binPath, ...args];
}

try {
  execFileSync(program, args, { stdio: "inherit" });
} catch (e) {
  if (e.status === 127 && process.platform === "linux") {
    // The dynamic loader could not start the executable.
    console.error("");
    console.error("pls could not start. If the error above names libatomic.so.1, install it:");
    console.error("  Debian, Ubuntu: apt-get install libatomic1");
    console.error("  Alpine: apk add libatomic");
    console.error("  Fedora, RHEL: dnf install libatomic");
  }
  if (e.status !== undefined && e.status !== null) {
    process.exit(e.status);
  }
  throw e;
}
`;

await writeFile(`${mainPkgDir}/pls.js`, wrapperCode);

const mainPkgJson = {
  name: '@dgellow/pls',
  version,
  description: 'A minimal, fast, and reliable release automation tool',
  license: 'Elastic-2.0',
  repository: {
    type: 'git',
    url: 'git+https://github.com/dgellow/pls.git',
  },
  bugs: {
    url: 'https://github.com/dgellow/pls/issues',
  },
  homepage: 'https://github.com/dgellow/pls#readme',
  keywords: ['release', 'automation', 'semantic-versioning', 'conventional-commits', 'cli'],
  bin: {
    pls: 'pls.js',
  },
  files: ['pls.js'],
  engines: {
    node: `>=${MIN_NODE}`,
  },
  optionalDependencies: Object.fromEntries(
    allPlatforms.map((p) => [`@dgellow/pls-${p.key}`, version]),
  ),
};

await writeFile(`${mainPkgDir}/package.json`, JSON.stringify(mainPkgJson, null, 2) + '\n');
await copyFile('LICENSE', `${mainPkgDir}/LICENSE`);
await copyFile('README.md', `${mainPkgDir}/README.md`);

console.log(`
Build complete! Output in ./npm

Packages created:
${allPlatforms.map((p) => `  npm/pls-${p.key}/`).join('\n')}
  npm/pls/ (the wrapper)

npm/pls-darwin-arm64/bin/pls is unsigned. Sign it on macOS before publishing:
  scripts/sign_macos npm/pls-darwin-arm64/bin/pls
`);

/**
 * The official Node binary in .cache/node/, downloaded and checked against
 * NODE_SHA256 when it is not there yet.
 */
async function nodeBinary(node: { download: string; binary: string }): Promise<string> {
  const dir = `.cache/node/v${NODE_VERSION}`;
  const binary = `${dir}/${node.binary}`;
  if (await exists(binary)) return binary;

  const expected = NODE_SHA256[node.download];
  if (!expected) fail(`No SHA-256 sum for ${node.download} in NODE_SHA256.`);
  const url = `https://nodejs.org/dist/v${NODE_VERSION}/${node.download}`;
  console.log(`[node] Downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok) {
    fail(`Downloading ${url} failed: HTTP ${response.status}. Check the connection and retry.`);
  }
  const data = new Uint8Array(await response.arrayBuffer());
  const actual = createHash('sha256').update(data).digest('hex');
  if (actual !== expected) {
    fail(
      `${url} has SHA-256 ${actual}, expected ${expected} (NODE_SHA256 in scripts/build_npm.ts). ` +
        `Do not use the file.`,
    );
  }

  const download = `${dir}/${node.download}`;
  await mkdir(download.slice(0, download.lastIndexOf('/')), { recursive: true });
  await writeFile(download, data);
  if (node.download.endsWith('.tar.xz')) {
    await run('tar', ['-xJf', download, '-C', dir, node.binary]);
    await rm(download);
  }
  return binary;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

/** Runs a program with its output shown; stops the build when it fails. */
function run(program: string, programArgs: string[], env?: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, programArgs, {
      env: env === undefined ? process.env : { ...process.env, ...env },
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else fail(`${program} ${programArgs.join(' ')} failed (exit code ${code}).`);
    });
  });
}

function fail(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}
