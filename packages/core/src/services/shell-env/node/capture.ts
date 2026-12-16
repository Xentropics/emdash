import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import { err, ok, type Result } from '@emdash/shared';
import { recordSpawn } from '@emdash/shared/perf';
import { SHELL_ENV_CAPTURE_GUARD, type ShellEnvCapture, type ShellEnvCaptureError } from './types';

const MAX_OUTPUT_BYTES = 1024 * 1024;

export type CaptureShellEnvOptions = {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly now?: () => number;
};

export function parseEnvOutput(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1);
    if (key && /^[A-Za-z_]\w*$/.test(key)) {
      result[key] = value;
    }
  }
  return result;
}

export async function captureShellEnv(
  options: CaptureShellEnvOptions = {}
): Promise<Result<ShellEnvCapture, ShellEnvCaptureError>> {
  const baseEnv = options.baseEnv ?? process.env;
  const now = options.now ?? Date.now;

  if (process.platform === 'win32') {
    return ok({
      env: withoutCaptureGuard(stringEnv(baseEnv)),
      source: 'windows',
      capturedAt: now(),
    });
  }

  const shell = resolveLoginShell(baseEnv);
  const shellEnvProbeOptions = {
    encoding: 'utf8' as const,
    timeout: options.timeoutMs ?? 5_000,
    maxBuffer: MAX_OUTPUT_BYTES,
    ...probeSpawnOptions(baseEnv),
  };
  recordSpawn('shell', shell);
  const result = spawnSync(shell, ['-ilc', 'env'], shellEnvProbeOptions);

  if (result.error) {
    return err({
      type: 'capture-failed',
      shell,
      message: result.error.message,
      ...((result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' && { timedOut: true }),
    });
  }

  if (typeof result.status === 'number' && result.status !== 0) {
    return err({
      type: 'capture-failed',
      shell,
      message: result.stderr.trim() || `shell env capture exited with status ${result.status}`,
    });
  }

  return ok({
    env: withoutCaptureGuard(parseEnvOutput(result.stdout)),
    source: 'login-shell',
    capturedAt: now(),
  });
}

/**
 * The same probe without blocking the calling process, so it can wait much longer. Used to retry
 * after {@link captureShellEnv} timed out, for example while the machine is busy after a reboot.
 */
export async function captureShellEnvInBackground(
  options: CaptureShellEnvOptions & { readonly timeoutMs: number }
): Promise<Result<ShellEnvCapture, ShellEnvCaptureError>> {
  const baseEnv = options.baseEnv ?? process.env;
  const now = options.now ?? Date.now;
  const shell = resolveLoginShell(baseEnv);

  return new Promise((resolve) => {
    const fail = (message: string, timedOut = false) =>
      settle(
        err({ type: 'capture-failed', shell, message, ...(timedOut && { timedOut }) } as const)
      );
    const settle = (result: Result<ShellEnvCapture, ShellEnvCaptureError>) => {
      clearTimeout(timer);
      resolve(result);
    };

    recordSpawn('shell', shell);
    const child = spawn(shell, ['-ilc', 'env'], probeSpawnOptions(baseEnv));
    const timer = setTimeout(() => {
      killProbe(child.pid);
      fail(`${shell} did not answer within ${options.timeoutMs} ms`, true);
    }, options.timeoutMs);

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length <= MAX_OUTPUT_BYTES) return;
      killProbe(child.pid);
      fail('shell env capture produced too much output');
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < MAX_OUTPUT_BYTES) stderr += chunk;
    });
    child.on('error', (error) => fail(error.message));
    // 'close', not 'exit': only then has all output been read.
    child.on('close', (status) => {
      if (status !== 0) {
        fail(stderr.trim() || `shell env capture exited with status ${status}`);
        return;
      }
      settle(
        ok({
          env: withoutCaptureGuard(parseEnvOutput(stdout)),
          source: 'login-shell',
          capturedAt: now(),
        })
      );
    });
  });
}

function probeSpawnOptions(baseEnv: NodeJS.ProcessEnv) {
  return {
    env: { ...baseEnv, ...SHELL_ENV_CAPTURE_GUARD },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
  };
}

/** The probe is detached, so it leads its own process group: stop what it started too. */
function killProbe(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

function withoutCaptureGuard(env: Record<string, string>): Record<string, string> {
  for (const key of Object.keys(SHELL_ENV_CAPTURE_GUARD)) {
    delete env[key];
  }
  return env;
}

export function resolveLoginShell(env: NodeJS.ProcessEnv = process.env): string {
  return candidateShells(env).find((candidate) => existsSync(candidate)) ?? '/bin/sh';
}

function candidateShells(env: NodeJS.ProcessEnv): string[] {
  const candidates = [env.SHELL, userShell(), '/bin/bash', '/bin/sh'].filter(
    (candidate): candidate is string => typeof candidate === 'string' && candidate.length > 0
  );
  return [...new Set(candidates)];
}

function userShell(): string | undefined {
  try {
    return os.userInfo().shell ?? undefined;
  } catch {
    return undefined;
  }
}

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') result[key] = value;
  }
  return result;
}
