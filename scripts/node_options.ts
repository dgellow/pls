/**
 * The options pls runs on Node with, wherever Node runs it: the single
 * executables (scripts/build_npm.ts bakes them in), the darwin-x64 bundle
 * (the npm wrapper passes them), and the source in the tests and the
 * simulator (plsCommand() in tests/e2e/test_helpers.ts).
 *
 * Node's fetch ignores HTTPS_PROXY, HTTP_PROXY and NO_PROXY unless asked;
 * Deno, which the binaries were built with until 0.9, follows them. Node 22
 * warns that the proxy agent is experimental.
 */
export const NODE_OPTIONS = ['--use-env-proxy', '--disable-warning=UNDICI-EHPA'];
