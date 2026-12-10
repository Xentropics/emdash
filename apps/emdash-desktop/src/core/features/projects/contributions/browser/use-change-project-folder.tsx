import { toast } from '@emdash/ui/react/primitives';
import type { UpdateProjectPathError } from '@core/features/projects/api';
import { getProjectsWireClient } from '@core/features/projects/api/browser/client';
import {
  getProjectManagerStore,
  getProjectStore,
  projectData,
} from '@core/features/projects/api/browser/stores/project-selectors';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { getHostClient } from '@core/primitives/desktop-host/browser/host-client';

/** Plain-language reason a folder could not be used; host error types stay internal. */
export function describeUpdateProjectPathError(error: UpdateProjectPathError): string {
  switch (error.type) {
    case 'path-not-found':
      return 'That folder does not exist.';
    case 'unsuitable-folder':
      return error.kind === 'worktree'
        ? 'That folder is a worktree. Choose the main repository folder.'
        : error.kind === 'directory'
          ? 'That folder is inside a Git repository, or this project has worktrees and needs a Git repository folder.'
          : 'That folder cannot be used for this project.';
    case 'path-conflict':
      return 'Another project or task in Emdash uses that folder.';
    case 'workspace-active':
      return 'Agents or terminals are still running in the current folder. Stop them, then try again.';
    case 'inspect-failed':
      return `Git could not read that folder: ${error.message}`;
    case 'host-unavailable':
    case 'mirror-conflict':
      return error.message;
    case 'not-a-project-root':
      return 'This project’s folder cannot be changed here.';
    case 'workspace-not-found':
    case 'project-not-found':
      return 'Emdash could not find this project’s repository record.';
  }
}

function parentFolder(path: string): string | undefined {
  const trimmed = path.replace(/[\\/]+$/, '');
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return index > 0 ? trimmed.slice(0, index) : undefined;
}

/**
 * Lets the user point a Project at the folder its repository was moved or renamed to.
 * Picks a folder on the Project's own Host, confirms, then relocates. Nothing on disk
 * moves; conversations that ran directly in the old folder may not resume.
 */
export function useChangeProjectFolder() {
  const openDirectorySelector = useOpenModal('directorySelectorModal');
  const openConfirm = useOpenModal('confirmActionModal');

  return async (projectId: string): Promise<boolean> => {
    const project = projectData(getProjectStore(projectId));
    if (!project) return false;

    let chosen: string | undefined;
    if (project.type === 'ssh') {
      const outcome = await openDirectorySelector({
        connectionId: project.connectionId,
        initialPath: parentFolder(project.path),
        getProjectsClient: getProjectsWireClient,
      });
      chosen = outcome.success ? outcome.data.path : undefined;
    } else {
      chosen = await (
        await getHostClient()
      ).openSelectDirectoryDialog({
        title: 'Locate project folder',
        message: `Choose the folder "${project.name}" now lives in.`,
        defaultPath: parentFolder(project.path),
      });
    }
    if (!chosen) return false;

    const confirmed = await openConfirm({
      title: 'Change project folder',
      description: (
        <div className="space-y-3">
          <p>Emdash will use this folder for &quot;{project.name}&quot;. No files are moved.</p>
          <dl className="space-y-1 text-sm">
            <dt className="text-foreground-muted">From</dt>
            <dd className="font-mono break-all">{project.path}</dd>
            <dt className="text-foreground-muted">To</dt>
            <dd className="font-mono break-all">{chosen}</dd>
          </dl>
          <p className="text-foreground-muted">
            Tasks, worktrees and settings stay with the project. Agent conversations that ran
            directly in the old folder may not resume.
          </p>
        </div>
      ),
      confirmLabel: 'Change folder',
    });
    if (!confirmed.success) return false;

    try {
      const result = await getProjectManagerStore().updateProjectPath(projectId, chosen);
      if (!result.success) {
        toast.error('Could not change the project folder', {
          description: describeUpdateProjectPathError(result.error),
        });
        return false;
      }
      toast.success('Project folder changed', { description: result.data.path });
      return true;
    } catch (error) {
      toast.error('Could not change the project folder', {
        description: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };
}
