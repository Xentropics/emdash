import type { RuntimeBroker } from '@emdash/core/services/runtime-broker/api';
import { err, ok, type Result } from '@emdash/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import type { UpdateProjectPathError } from '@core/features/projects/api/wire-contract';
import { operationHostRef } from '@core/features/workspaces/api/node/operation-host-ref';
import { createWorkspaceRegistry } from '@core/features/workspaces/api/node/registry';
import type { AppDb } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { projects } from '@core/services/app-db/node/schema';

/**
 * Points a Project at the folder its repository now lives in, on the same Host. The
 * Host owns path identity, so it relocates its record first (and repairs linked
 * worktrees); the desktop mirror then claims the returned record. Workspace ids, tasks,
 * conversations, and settings stay attached. Files are never moved.
 */
export async function updateProjectPath(
  db: AppDb,
  runtimes: Pick<RuntimeBroker, 'client'>,
  attachments: Pick<ProjectAttachmentManager, 'invalidate'>,
  projectId: string,
  path: string
): Promise<Result<{ path: string }, UpdateProjectPathError>> {
  const [row] = await db
    .select({ repositoryWorkspaceId: projects.repositoryWorkspaceId })
    .from(projects)
    .where(and(eq(projects.id, projectId), isNull(projects.deletedAt)));
  if (!row?.repositoryWorkspaceId) return err({ type: 'project-not-found', projectId });

  const registry = createWorkspaceRegistry(db);
  const repository = registry.getLive(row.repositoryWorkspaceId);
  if (!repository?.location) return err({ type: 'project-not-found', projectId });

  const host = operationHostRef({ repository });
  const runtime = await runtimes.client(host);
  if (!runtime.success) return err({ type: 'host-unavailable', message: runtime.error.message });

  const relocated = await runtime.data.workspaceRegistry.relocateWorkspace({
    workspaceId: repository.id,
    path,
  });
  if (!relocated.success) return err(relocated.error);

  const hostIdentity = {
    location: repository.location,
    sshConnectionId: repository.sshConnectionId,
  };
  try {
    db.transaction((tx) => {
      const claimed = registry.claim({ host: hostIdentity, record: relocated.data }, tx);
      if (!claimed.success) {
        throw new Error(`Could not update Workspace ${repository.id} (${claimed.error.type})`);
      }
      tx.update(projects)
        .set({ updatedAt: new Date().toISOString() })
        .where(and(eq(projects.id, projectId), isNull(projects.deletedAt)))
        .run();
    });
  } catch (error) {
    // The Host already moved; the next registry snapshot reconciles the mirror.
    return err({
      type: 'mirror-conflict',
      message: error instanceof Error ? error.message : String(error),
    });
  }
  appDbPokes.projects.poke({ projectId });
  appDbPokes.workspaces.poke({ projectId });
  await attachments.invalidate(projectId, 'relink');
  return ok({ path: relocated.data.path });
}
