/**
 * Run a bash script with a hard time limit, as a workflow step or the
 * maintainer's command. At the limit, everything the script started is
 * killed, not only bash (see runProcess).
 */

import { runProcess } from '../github/subprocess.ts';

const decoder = new TextDecoder();

export interface ShellResult {
  /** Exit code; null when the script was killed at the time limit. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  ms: number;
}

export async function runShell(
  script: string,
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number },
): Promise<ShellResult> {
  const started = performance.now();
  const out = await runProcess('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    cwd: opts.cwd,
    env: opts.env,
    clearEnv: true,
    timeoutMs: opts.timeoutMs,
  });
  return {
    code: out.timedOut ? null : out.code,
    stdout: decoder.decode(out.stdout),
    stderr: decoder.decode(out.stderr),
    timedOut: out.timedOut,
    ms: Math.round(performance.now() - started),
  };
}
