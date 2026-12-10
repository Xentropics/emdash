import type { WorkspaceRecord } from '@emdash/core/runtimes/workspace-registry/api';
import type { RuntimeBroker } from '@emdash/core/services/runtime-broker/api';
import { err, ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceRegistryTable as workspaces } from '@core/features/workspaces/api/node/registry';
import { projects, tasks } from '@core/services/app-db/node/schema';
import { updateProjectPath } from './updateProjectPath';

function hostRecord(id: string, path: string): WorkspaceRecord {
  return {
    id,
    kind: 'repository',
    path,
    parentId: null,
    origin: 'registered',
    gitAdminName: null,
    observedStatus: 'present',
    creation: null,
    lastCreateOutcome: null,
    lifecycle: null,
    lastRemovalAttempt: null,
    git: null,
    lastActivatedAt: null,
    createdAt: 1,
    updatedAt: 2,
    lastObservedAt: 2,
    config: null,
    runtime: null,
  };
}

describe('updateProjectPath', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    await fixture.db.insert(workspaces).values({
      id: 'repository',
      type: 'local',
      kind: 'repository',
      location: 'local',
      path: '/old/repo',
      observedStatus: 'missing',
    });
    await fixture.db
      .insert(projects)
      .values({ id: 'project', name: 'Project', repositoryWorkspaceId: 'repository' });
    await fixture.db.insert(tasks).values({
      id: 'task',
      projectId: 'project',
      name: 'Task',
      status: 'in_progress',
      workspaceId: 'repository',
    });
  });

  afterEach(() => fixture.close());

  function runtimesWith(relocateWorkspace: ReturnType<typeof vi.fn>) {
    return {
      client: vi.fn(async () => ok({ workspaceRegistry: { relocateWorkspace } })),
    } as unknown as Pick<RuntimeBroker, 'client'>;
  }

  it('relocates on the Host, then moves the mirror row and keeps tasks attached', async () => {
    const relocateWorkspace = vi.fn(async (input: { workspaceId: string; path: string }) =>
      ok(hostRecord(input.workspaceId, input.path))
    );
    const invalidate = vi.fn(async () => undefined);

    const result = await updateProjectPath(
      fixture.db,
      runtimesWith(relocateWorkspace),
      { invalidate },
      'project',
      '/new/repo'
    );

    expect(result).toEqual({ success: true, data: { path: '/new/repo' } });
    expect(relocateWorkspace).toHaveBeenCalledWith({
      workspaceId: 'repository',
      path: '/new/repo',
    });
    const row = fixture.db.select().from(workspaces).where(eq(workspaces.id, 'repository')).get();
    expect(row).toMatchObject({ path: '/new/repo', observedStatus: 'present' });
    expect(fixture.db.select().from(tasks).get()?.workspaceId).toBe('repository');
    expect(invalidate).toHaveBeenCalledWith('project', 'relink');
  });

  it('passes a Host refusal through and leaves the desktop unchanged', async () => {
    const relocateWorkspace = vi.fn(async () =>
      err({ type: 'unsuitable-folder', path: '/new', kind: 'worktree' })
    );
    const invalidate = vi.fn(async () => undefined);

    const result = await updateProjectPath(
      fixture.db,
      runtimesWith(relocateWorkspace),
      { invalidate },
      'project',
      '/new'
    );

    expect(result).toMatchObject({ success: false, error: { type: 'unsuitable-folder' } });
    expect(
      fixture.db.select().from(workspaces).where(eq(workspaces.id, 'repository')).get()?.path
    ).toBe('/old/repo');
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('releases a folder a deleted project left registered, then relocates', async () => {
    await fixture.db.insert(workspaces).values({
      id: 'leftover',
      type: 'local',
      kind: 'directory',
      location: 'local',
      path: '/new/repo',
      untrackedAt: '2026-12-10T00:00:00.000Z',
    });
    const relocateWorkspace = vi
      .fn()
      .mockResolvedValueOnce(
        err({ type: 'path-conflict', path: '/new/repo', workspaceId: 'leftover' })
      )
      .mockImplementationOnce(async (input: { workspaceId: string; path: string }) =>
        ok(hostRecord(input.workspaceId, input.path))
      );
    const deleteWorkspace = vi.fn(async () => ok(undefined));
    const runtimes = {
      client: vi.fn(async () => ok({ workspaceRegistry: { relocateWorkspace, deleteWorkspace } })),
    } as unknown as Pick<RuntimeBroker, 'client'>;

    const result = await updateProjectPath(
      fixture.db,
      runtimes,
      { invalidate: vi.fn(async () => undefined) },
      'project',
      '/new/repo'
    );

    expect(result).toEqual({ success: true, data: { path: '/new/repo' } });
    expect(deleteWorkspace).toHaveBeenCalledWith({ workspaceId: 'leftover' });
    expect(relocateWorkspace).toHaveBeenCalledTimes(2);
  });

  it('never releases a folder another live project uses', async () => {
    await fixture.db.insert(workspaces).values({
      id: 'other-repository',
      type: 'local',
      kind: 'repository',
      location: 'local',
      path: '/new/repo',
    });
    await fixture.db
      .insert(projects)
      .values({ id: 'other', name: 'Other', repositoryWorkspaceId: 'other-repository' });
    const relocateWorkspace = vi.fn(async () =>
      err({ type: 'path-conflict', path: '/new/repo', workspaceId: 'other-repository' })
    );
    const deleteWorkspace = vi.fn();
    const runtimes = {
      client: vi.fn(async () => ok({ workspaceRegistry: { relocateWorkspace, deleteWorkspace } })),
    } as unknown as Pick<RuntimeBroker, 'client'>;

    const result = await updateProjectPath(
      fixture.db,
      runtimes,
      { invalidate: vi.fn() },
      'project',
      '/new/repo'
    );

    expect(result).toMatchObject({ success: false, error: { type: 'path-conflict' } });
    expect(deleteWorkspace).not.toHaveBeenCalled();
  });

  it('reports an unknown project without calling the Host', async () => {
    const relocateWorkspace = vi.fn();
    const result = await updateProjectPath(
      fixture.db,
      runtimesWith(relocateWorkspace),
      { invalidate: vi.fn() },
      'missing',
      '/new/repo'
    );
    expect(result).toMatchObject({ success: false, error: { type: 'project-not-found' } });
    expect(relocateWorkspace).not.toHaveBeenCalled();
  });
});
