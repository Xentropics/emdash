import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createBoundExec } from '#services/exec/api';
import { computeStatusState } from './status';
import { UntrackedStatsCache } from './untracked-stats';

const execFileAsync = promisify(execFile);
const UNUSUAL_NAMES = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'] as const;

const repos: string[] = [];
afterEach(async () => {
  delete (Object.prototype as Record<string, unknown>).index;
  await Promise.all(repos.splice(0).map((repo) => rm(repo, { recursive: true, force: true })));
});

async function git(repo: string, args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd: repo });
}

async function repoWithUnusualFiles(): Promise<string> {
  const repo = await mkdtemp(path.join(tmpdir(), 'emdash-status-proto-'));
  repos.push(repo);
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.email', 'test@example.com']);
  await git(repo, ['config', 'user.name', 'Test User']);
  for (const name of [...UNUSUAL_NAMES, 'normal.txt']) {
    await writeFile(path.join(repo, name), `${name}\n`);
  }
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', 'init']);
  return repo;
}

describe('computeStatusState untracked stats', () => {
  it('attaches host-computed stats to untracked entries only', async () => {
    const repo = await repoWithUnusualFiles();
    await writeFile(path.join(repo, 'normal.txt'), 'changed\nagain\n');
    await writeFile(path.join(repo, 'new.md'), 'one\ntwo\n');
    const binary = Buffer.alloc(64, 1);
    binary[3] = 0;
    await writeFile(path.join(repo, 'new.bin'), binary);
    const reads: string[] = [];
    const stats = new UntrackedStatsCache({ onRead: (file) => reads.push(file) });
    const exec = createBoundExec({ file: 'git', cwd: repo });

    const state = await computeStatusState(exec, path.join(repo, '.git'), {
      checkoutRoot: repo,
      stats,
    });

    expect(state.kind).toBe('ok');
    if (state.kind !== 'ok') return;
    const entries = state.entries as Record<string, { untrackedStats?: unknown }>;
    expect(entries['new.md']?.untrackedStats).toEqual({ lines: 2, binary: false });
    expect(entries['new.bin']?.untrackedStats).toEqual({ lines: null, binary: true });
    expect(entries['normal.txt']?.untrackedStats).toBeUndefined();
    expect(reads.sort()).toEqual(['new.bin', 'new.md']);

    // Without the cache (the shape an older host sends) entries carry no stats.
    const bare = await computeStatusState(exec, path.join(repo, '.git'));
    if (bare.kind !== 'ok') throw new Error('expected ok');
    expect(Object.values(bare.entries).every((entry) => entry.untrackedStats === undefined)).toBe(
      true
    );
  });
});
