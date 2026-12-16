import { applyShellEnvCapture } from './apply';
import { captureShellEnv, captureShellEnvInBackground } from './capture';
import {
  type ShellEnvCapture,
  type ShellEnvCaptureError,
  type ShellEnvLogger,
  type ShellEnvManager,
  type ShellEnvPolicy,
} from './types';
import { buildUserShellEnvSeed } from './user-env';

/** A busy machine (just after a reboot, say) can need far longer than the startup probe allows. */
const RETRY_TIMEOUT_MS = 60_000;
/** How long one caller waits for the retry; must leave room within a 30 s wire call. */
const RECOVER_WAIT_MS = 15_000;

export type CreateShellEnvManagerOptions = {
  readonly target?: NodeJS.ProcessEnv;
  readonly policy?: Partial<ShellEnvPolicy>;
  readonly baseEnvForProbe?: () => NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly retryTimeoutMs?: number;
  readonly recoverWaitMs?: number;
  readonly logger?: ShellEnvLogger;
};

export function createShellEnvManager(options: CreateShellEnvManagerOptions = {}): ShellEnvManager {
  const target = options.target ?? process.env;
  const userEnv = stringEnv(buildUserShellEnvSeed(options.baseEnvForProbe?.() ?? target));
  let inFlight: Promise<void> | undefined;
  let captureStarted = false;
  let hasGoodSnapshot = false;
  let timedOut = false;
  let retry: Promise<void> | undefined;
  let recovered = false;

  const publish = (baseEnv: NodeJS.ProcessEnv, capture: ShellEnvCapture): void => {
    publishCapture(target, userEnv, baseEnv, capture, options);
    hasGoodSnapshot = true;
    timedOut = false;
  };

  const runCapture = async (): Promise<void> => {
    const baseEnv = buildUserShellEnvSeed(options.baseEnvForProbe?.() ?? target);
    const capture = await captureShellEnv({ baseEnv, timeoutMs: options.timeoutMs });
    if (capture.success) {
      publish(baseEnv, capture.data);
      return;
    }
    logFailure(capture.error, options.logger);
    if (hasGoodSnapshot) return;
    replaceEnv(userEnv, stringEnv(baseEnv));
    timedOut = capture.error.timedOut === true;
    startRetry();
  };

  /** Only for a shell that was too slow: one that fails outright would fail again. */
  const startRetry = (): void => {
    if (!timedOut || retry) return;
    retry = runRetry().finally(() => {
      retry = undefined;
    });
  };

  const runRetry = async (): Promise<void> => {
    const baseEnv = buildUserShellEnvSeed(options.baseEnvForProbe?.() ?? target);
    const capture = await captureShellEnvInBackground({
      baseEnv,
      timeoutMs: options.retryTimeoutMs ?? RETRY_TIMEOUT_MS,
    });
    // A refresh that succeeded meanwhile is newer.
    if (hasGoodSnapshot) return;
    if (capture.success) {
      publish(baseEnv, capture.data);
      recovered = true;
      return;
    }
    logFailure(capture.error, options.logger);
    timedOut = capture.error.timedOut === true;
  };

  const refresh = (): Promise<void> => {
    captureStarted = true;
    inFlight ??= runCapture().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  return {
    env: target,
    async current() {
      if (!captureStarted) await refresh();
      else await inFlight;
      return { ...userEnv };
    },
    getUserShellEnv: () => ({ ...userEnv }),
    refresh,
    async recover() {
      startRetry();
      if (retry) await settledWithin(retry, options.recoverWaitMs ?? RECOVER_WAIT_MS);
      return recovered;
    },
  };
}

function publishCapture(
  target: NodeJS.ProcessEnv,
  userEnv: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv,
  capture: ShellEnvCapture,
  options: CreateShellEnvManagerOptions
): void {
  applyShellEnvCapture(target, capture, options.policy, { mergeBaseEnv: baseEnv });
  const nextUserEnv = stringEnv(baseEnv);
  applyShellEnvCapture(
    nextUserEnv,
    capture,
    { ...options.policy, preserveKeys: new Set() },
    { mergeBaseEnv: baseEnv }
  );
  replaceEnv(userEnv, nextUserEnv);

  options.logger?.info?.('[shell-env] Resolved shell env', {
    source: capture.source,
    pathEntries: target.PATH?.split(process.platform === 'win32' ? ';' : ':').length ?? 0,
  });
}

function logFailure(error: ShellEnvCaptureError, logger: ShellEnvLogger | undefined): void {
  logger?.warn?.('[shell-env] Failed to resolve login-shell env', {
    shell: error.shell,
    error: error.message,
  });
}

async function settledWithin(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function replaceEnv(target: Record<string, string>, source: Record<string, string>): void {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, source);
}
