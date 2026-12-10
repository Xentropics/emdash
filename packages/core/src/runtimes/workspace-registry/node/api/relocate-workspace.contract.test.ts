import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ManualClock } from '@emdash/shared/testing';
import { remote, snapshot } from '@emdash/wire/state';
import { createTestWire, type TestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TempStoreHandle } from '#primitives/sqlite-store/api';
import { workspaceRegistryContract } from '#runtimes/workspace-registry/api';
import {
  workspaceRegistryStore,
  type WorkspaceRegistryDb,
} from '#runtimes/workspace-registry/node/persistence/store';
import { WorkspaceRegistryRuntime } from '#runtimes/workspace-registry/node/runtime';
import { LocalAttachmentStore } from '#services/attachments/node/local-attachment-store';
import { createWorkspaceRegistryController } from './controller';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

async function makeRepo(root: string, name: string): Promise<string> {
  const repoPath = path.join(root, name);
  await fs.mkdir(repoPath, { recursive: true });
  git(repoPath, 'init', '--initial-branch=main');
  await fs.writeFile(path.join(repoPath, 'README.md'), `# ${name}\n`);
  git(repoPath, 'add', '.');
  git(repoPath, 'commit', '-m', 'initial');
  return repoPath;
}

async function makeWorktree(repoPath: string, root: string, name: string): Promise<string> {
  const worktreePath = path.join(root, name);
  git(repoPath, 'worktree', 'add', worktreePath, '-b', `branch-${name}`);
  return await fs.realpath(worktreePath);
}

describe('workspace registry relocateWorkspace', () => {
  let root: string;
  let handle: TempStoreHandle<WorkspaceRegistryDb>;
  let runtime: WorkspaceRegistryRuntime;
  let wire: TestWire<typeof workspaceRegistryContract>;
  let sessions: Map<string, number>;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-relocate-')));
    handle = await workspaceRegistryStore.openTemp();
    sessions = new Map();
    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock: new ManualClock(10_000),
      env: async () => process.env,
      countSessions: async (workspacePath) => sessions.get(workspacePath) ?? 0,
    });
    wire = createTestWire(workspaceRegistryContract, createWorkspaceRegistryController(runtime));
  });

  afterEach(async () => {
    wire.dispose();
    runtime.dispose();
    handle.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function listRecords() {
    const records = remote(workspaceRegistryContract.records, wire.client.records);
    const model = records(undefined);
    try {
      await model.states.list.refresh();
      return snapshot(model.states.list).value ?? {};
    } finally {
      await records.dispose();
    }
  }

  it('points a moved repository at its new folder and keeps its identity', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });

    const movedPath = path.join(root, 'moved', 'repo');
    await fs.mkdir(path.dirname(movedPath));
    await fs.rename(repoPath, movedPath);
    await wire.client.refresh({});
    expect((await listRecords())['ws-repo']).toMatchObject({ observedStatus: 'missing' });

    const relocated = await wire.client.relocateWorkspace({
      workspaceId: 'ws-repo',
      path: movedPath,
    });
    expect(relocated).toMatchObject({
      success: true,
      data: { id: 'ws-repo', path: movedPath, kind: 'repository', observedStatus: 'present' },
    });
    await wire.client.refresh({});
    expect((await listRecords())['ws-repo']).toMatchObject({
      path: movedPath,
      observedStatus: 'present',
    });
    // The old path is free again for a new registration.
    await fs.mkdir(repoPath);
    const reuse = await wire.client.createWorkspace({ workspaceId: 'ws-new', path: repoPath });
    expect(reuse).toMatchObject({ success: true, data: { id: 'ws-new' } });
  });

  it('repairs linked worktrees so they follow the moved repository', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const worktreePath = await makeWorktree(repoPath, root, 'feature');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await wire.client.createWorkspace({ workspaceId: 'ws-wt', path: worktreePath });

    const movedPath = path.join(root, 'renamed');
    await fs.rename(repoPath, movedPath);
    expect(() => git(worktreePath, 'status')).toThrow();

    const relocated = await wire.client.relocateWorkspace({
      workspaceId: 'ws-repo',
      path: movedPath,
    });
    expect(relocated.success).toBe(true);
    expect(git(worktreePath, 'rev-parse', '--git-common-dir')).toBe(path.join(movedPath, '.git'));

    await wire.client.refresh({});
    expect((await listRecords())['ws-wt']).toMatchObject({
      parentId: 'ws-repo',
      path: worktreePath,
      observedStatus: 'present',
    });
  });

  it('moves a plain-folder project, and a git-less project into a new repository', async () => {
    const plain = path.join(root, 'notes');
    await fs.mkdir(plain);
    await wire.client.createWorkspace({ workspaceId: 'ws-dir', path: plain });

    const renamed = path.join(root, 'notes-renamed');
    await fs.rename(plain, renamed);
    expect(
      await wire.client.relocateWorkspace({ workspaceId: 'ws-dir', path: renamed })
    ).toMatchObject({ success: true, data: { kind: 'directory', path: renamed } });

    const repoPath = await makeRepo(root, 'now-a-repo');
    expect(
      await wire.client.relocateWorkspace({ workspaceId: 'ws-dir', path: repoPath })
    ).toMatchObject({ success: true, data: { kind: 'repository', path: repoPath } });
  });

  it('refuses folders that cannot hold the project', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const worktreePath = await makeWorktree(repoPath, root, 'feature');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await wire.client.createWorkspace({ workspaceId: 'ws-wt', path: worktreePath });
    const plain = path.join(root, 'plain');
    await fs.mkdir(plain);
    const otherRepo = await makeRepo(root, 'other');
    const inside = path.join(otherRepo, 'sub');
    await fs.mkdir(inside);

    // A repository with worktrees only moves to another repository top.
    expect(
      await wire.client.relocateWorkspace({ workspaceId: 'ws-repo', path: plain })
    ).toMatchObject({ success: false, error: { type: 'unsuitable-folder', kind: 'directory' } });
    expect(
      await wire.client.relocateWorkspace({ workspaceId: 'ws-repo', path: worktreePath })
    ).toMatchObject({ success: false, error: { type: 'path-conflict' } });
    expect(
      await wire.client.relocateWorkspace({ workspaceId: 'ws-repo', path: inside })
    ).toMatchObject({ success: false, error: { type: 'unsuitable-folder' } });
    expect(
      await wire.client.relocateWorkspace({
        workspaceId: 'ws-repo',
        path: path.join(root, 'nowhere'),
      })
    ).toMatchObject({ success: false, error: { type: 'path-not-found' } });
    expect((await listRecords())['ws-repo']).toMatchObject({ path: repoPath });
  });

  it('refuses a linked worktree folder as the new home', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const worktreePath = await makeWorktree(repoPath, root, 'feature');
    const plain = path.join(root, 'plain');
    await fs.mkdir(plain);
    await wire.client.createWorkspace({ workspaceId: 'ws-dir', path: plain });
    expect(
      await wire.client.relocateWorkspace({ workspaceId: 'ws-dir', path: worktreePath })
    ).toMatchObject({ success: false, error: { type: 'unsuitable-folder', kind: 'worktree' } });
  });

  it('refuses a folder another workspace owns, and non-repository records', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const otherPath = await makeRepo(root, 'other');
    const worktreePath = await makeWorktree(repoPath, root, 'feature');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await wire.client.createWorkspace({ workspaceId: 'ws-other', path: otherPath });
    await wire.client.createWorkspace({ workspaceId: 'ws-wt', path: worktreePath });

    expect(
      await wire.client.relocateWorkspace({ workspaceId: 'ws-repo', path: otherPath })
    ).toMatchObject({
      success: false,
      error: { type: 'path-conflict', workspaceId: 'ws-other' },
    });
    expect(
      await wire.client.relocateWorkspace({ workspaceId: 'ws-wt', path: otherPath })
    ).toMatchObject({ success: false, error: { type: 'not-a-project-root' } });
    expect(
      await wire.client.relocateWorkspace({ workspaceId: 'ws-unknown', path: otherPath })
    ).toMatchObject({ success: false, error: { type: 'workspace-not-found' } });
  });

  it('refuses while sessions run in the current folder', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const nextPath = await makeRepo(root, 'next');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    sessions.set(repoPath, 1);

    expect(
      await wire.client.relocateWorkspace({ workspaceId: 'ws-repo', path: nextPath })
    ).toMatchObject({ success: false, error: { type: 'workspace-active' } });
    expect((await listRecords())['ws-repo']).toMatchObject({ path: repoPath });
  });

  it('is a no-op success for the folder the record already points at', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    expect(
      await wire.client.relocateWorkspace({ workspaceId: 'ws-repo', path: repoPath })
    ).toMatchObject({ success: true, data: { id: 'ws-repo', path: repoPath } });
  });
});
