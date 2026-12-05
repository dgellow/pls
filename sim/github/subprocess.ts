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
  /** The program was still running at `timeoutMs`, and was killed with what it started. */
  timedOut: boolean;
}

export interface ProcessOptions {
  cwd?: string;
  /** Added to this process's environment, or the whole environment with `clearEnv`. */
  env?: Record<string, string>;
  clearEnv?: boolean;
  /**
   * Written to the program's standard input, which is closed after it. No
   * input when absent or empty: a program that has nothing to read may exit
   * before the pipe is closed, which is not a failure to deliver it.
   */
  stdin?: Uint8Array;
  /**
   * A hard time limit. When it is reached the program is killed, and so is
   * every process it started that is still running: a hung tool is a
   * grandchild, and while it lives it holds the output pipes open, so the
   * caller would wait for it forever. Processes that outlive the program are
   * killed at the limit too.
   */
  timeoutMs?: number;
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
  const input = opts.stdin !== undefined && opts.stdin.length > 0 ? opts.stdin : undefined;
  return new Promise((resolve, reject) => {
    const limited = opts.timeoutMs !== undefined;
    const child = spawn(program, args, {
      cwd: opts.cwd,
      env: opts.clearEnv ? opts.env ?? {} : { ...process.env, ...opts.env },
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      // On POSIX, a process group of its own, which is killed as a whole at the limit.
      detached: limited && process.platform !== 'win32',
    });
    const stdout: Uint8Array[] = [];
    const stderr: Uint8Array[] = [];
    let exited = false;
    let timedOut = false;
    const timer = limited
      ? setTimeout(() => {
        // A program that exited is not timed out, only what it left behind.
        timedOut = !exited;
        killTree(child.pid);
      }, opts.timeoutMs)
      : undefined;
    child.stdout?.on('data', (chunk: Uint8Array) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Uint8Array) => stderr.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', () => {
      exited = true;
    });
    // 'close' comes once nothing holds the output pipes: the program and what it started.
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        code: code ?? 128 + (signal ? constants.signals[signal] : 0),
        stdout: concat(stdout),
        stderr: concat(stderr),
        timedOut,
      });
    });
    if (input !== undefined && child.stdin) {
      child.stdin.on('error', reject);
      child.stdin.end(input);
    }
  });
}

/**
 * Kill a process started with `detached` and every process it started: its
 * process group on POSIX. On Windows, its process tree: taskkill /T walks it
 * from a live process at once; processes whose parent already exited are no
 * longer in that tree, and are found by the parent process id they keep, with
 * a slower PowerShell query.
 */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    const report = (what: string) => (error: Error) =>
      console.error(`sim: ${what} of process ${pid} failed`, error);
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
      .on('error', report('taskkill'))
      .on('close', () => {
        const orphans = `$ids = @(${pid})
$all = Get-CimInstance Win32_Process
do {
  $found = @($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId })
  $ids += $found
} while ($found.Count -gt 0)
Stop-Process -Id $ids -Force -ErrorAction SilentlyContinue`;
        spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', orphans], {
          stdio: 'ignore',
        }).on('error', report('Stop-Process'));
      });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    // The group is gone already: everything in it ended on its own.
    const gone = error instanceof Error && 'code' in error && error.code === 'ESRCH';
    if (!gone) throw error;
  }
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
