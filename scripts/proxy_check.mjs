#!/usr/bin/env node
// Checks that pls sends its GitHub requests through HTTPS_PROXY, as the Deno
// binaries did: Node's fetch ignores the proxy variables unless told to.
//
// A proxy on 127.0.0.1 records the CONNECT and refuses it, so the check needs
// no network. CI runs it with the npm packages on each platform.
//
//   node scripts/proxy_check.mjs npm/pls-linux-x64/bin/pls
//   node scripts/proxy_check.mjs node npm/pls/pls.js

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import process from 'node:process';

const command = process.argv.slice(2);
if (command.length === 0) {
  console.error('Usage: node scripts/proxy_check.mjs <pls command...>');
  process.exit(2);
}

const requests = [];
const proxy = createServer((socket) => {
  let head = '';
  socket.on('data', (chunk) => {
    head += chunk.toString('latin1');
    if (!head.includes('\r\n\r\n')) return;
    requests.push(head.split('\r\n')[0]);
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
  });
  socket.on('error', () => {});
});
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;

const env = { ...process.env };
for (const name of ['NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY', 'NODE_OPTIONS']) {
  delete env[name];
}
Object.assign(env, {
  HTTPS_PROXY: proxyUrl,
  https_proxy: proxyUrl,
  HTTP_PROXY: proxyUrl,
  http_proxy: proxyUrl,
  GITHUB_TOKEN: 'pls-proxy-check',
  NO_COLOR: '1',
});

const child = spawn(
  command[0],
  [...command.slice(1), 'prep', '--owner', 'acme', '--repo', 'demo'],
  {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
let output = '';
child.stdout.on('data', (chunk) => output += chunk);
child.stderr.on('data', (chunk) => output += chunk);
const timer = setTimeout(() => child.kill(), 60_000);
const code = await new Promise((resolve) => child.on('close', resolve));
clearTimeout(timer);
proxy.close();

console.log(output.trimEnd());
const expected = 'CONNECT api.github.com:443';
if (!requests.some((line) => line.startsWith(expected))) {
  console.error(
    `proxy_check: pls did not use HTTPS_PROXY: the proxy saw ${
      requests.length === 0 ? 'no request' : requests.join(', ')
    }, expected "${expected}".`,
  );
  process.exit(1);
}
if (code === 0) {
  console.error('proxy_check: pls succeeded although the proxy refused the connection.');
  process.exit(1);
}
console.log(`proxy_check: pls sent "${expected}" to HTTPS_PROXY (exit code ${code}).`);
