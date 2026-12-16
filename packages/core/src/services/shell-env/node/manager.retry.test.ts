import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShellEnvManager } from './manager';

// Runs real shells. A login shell slower than the startup probe (a reboot, a loaded machine) left
// the app without the user's PATH until it was restarted, so agent CLIs stayed "missing".
describe.skipIf(process.platform === 'win32')('shell-env retry after a timeout', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'shell-env-retry-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function shell(body: string): Promise<string> {
    const path = join(dir, 'shell');
    await writeFile(path, `#!/bin/sh\n${body}\n`);
    await chmod(path, 0o755);
    return path;
  }

  function manager(
    shellPath: string,
    options: { timeoutMs?: number; retryTimeoutMs?: number; recoverWaitMs?: number } = {}
  ) {
    const warn = vi.fn();
    const base = { SHELL: shellPath, PATH: '/usr/bin:/bin' };
    const target: NodeJS.ProcessEnv = { ...base };
    const shellEnv = createShellEnvManager({
      target,
      baseEnvForProbe: () => base,
      timeoutMs: 100,
      retryTimeoutMs: 20_000,
      logger: { warn },
      ...options,
    });
    return { shellEnv, target, warn };
  }

  const SLOW = 'sleep 1; PATH="/tools/bin:$PATH" exec /usr/bin/env';

  it('resolves the environment in the background once a slow shell answers', async () => {
    const { shellEnv, target, warn } = manager(await shell(SLOW));

    await shellEnv.refresh();
    expect(warn).toHaveBeenCalledOnce();
    expect(target.PATH).toBe('/usr/bin:/bin');

    // Nothing asks for it: the retry publishes by itself.
    await vi.waitFor(() => expect(target.PATH).toBe('/tools/bin:/usr/bin:/bin'), {
      timeout: 15_000,
    });
    expect((await shellEnv.current()).PATH).toBe('/tools/bin:/usr/bin:/bin');
    await expect(shellEnv.recover()).resolves.toBe(true);
  }, 20_000);

  it('makes recover() wait for the retry', async () => {
    const { shellEnv, target } = manager(await shell(SLOW));
    await shellEnv.refresh();

    await expect(shellEnv.recover()).resolves.toBe(true);
    expect(target.PATH).toBe('/tools/bin:/usr/bin:/bin');
  }, 20_000);

  it('bounds the wait and starts a new retry when a hanging shell used up the last one', async () => {
    const { shellEnv, warn } = manager(await shell('sleep 30'), {
      retryTimeoutMs: 300,
      recoverWaitMs: 50,
    });
    await shellEnv.refresh();

    await expect(shellEnv.recover()).resolves.toBe(false);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
    await expect(shellEnv.recover()).resolves.toBe(false);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(3));
  });

  it('does not retry a shell that fails outright', async () => {
    const { shellEnv, warn } = manager(await shell('exit 3'), { timeoutMs: 10_000 });
    await shellEnv.refresh();

    await expect(shellEnv.recover()).resolves.toBe(false);
    expect(warn).toHaveBeenCalledOnce();
  });
});
