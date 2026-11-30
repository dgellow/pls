/**
 * Programs the simulator starts (git, git http-backend, bash), on node:child_process,
 * which Node and Deno both provide.
 */

import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import process from 'node:process';

export interface ProcessOutput {
  /** Exit code; 128 + the signal number when a signal ended the program. */
  code: number;
  stdout: Uint8Array<ArrayBuffer>;
  stderr: Uint8Array<ArrayBuffer>;
}

export interface ProcessOptions {
  cwd?: string;
  /** Added to this process's environment, or the whole environment with `clearEnv`. */
  env?: Record<string, string>;
  clearEnv?: boolean;
  /** Written to the program's standard input, which is closed after it. No input when absent. */
  stdin?: Uint8Array;
}

/**
 * Run a program to its end and collect its output. No shell is involved.
 * Rejects when the program cannot be started, or stops reading its input
 * before it has all of it.
 */
export function runProcess(
  program: string,
  args: string[],
  opts: ProcessOptions = {},
): Promise<ProcessOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: opts.cwd,
      env: opts.clearEnv ? opts.env ?? {} : { ...process.env, ...opts.env },
      stdio: [opts.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    const stdout: Uint8Array[] = [];
    const stderr: Uint8Array[] = [];
    child.stdout?.on('data', (chunk: Uint8Array) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Uint8Array) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code, signal) => {
      resolve({
        code: code ?? 128 + (signal ? constants.signals[signal] : 0),
        stdout: concat(stdout),
        stderr: concat(stderr),
      });
    });
    if (opts.stdin !== undefined && child.stdin) {
      child.stdin.on('error', reject);
      child.stdin.end(opts.stdin);
    }
  });
}

function concat(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
