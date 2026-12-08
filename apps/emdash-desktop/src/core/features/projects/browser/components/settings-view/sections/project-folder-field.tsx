import { Button, Field } from '@emdash/ui/react/primitives';
import { FolderInput } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';
import {
  getProjectStore,
  projectData,
} from '@core/features/projects/api/browser/stores/project-selectors';
import { useChangeProjectFolder } from '@core/features/projects/contributions/browser/use-change-project-folder';

/**
 * The repository folder this Project points at, with a way to follow a move or rename.
 * Deliberately independent of Host settings so it stays usable while the folder is
 * missing — the case it exists for.
 */
export const ProjectFolderField = observer(function ProjectFolderField({
  projectId,
}: {
  projectId: string;
}) {
  const project = projectData(getProjectStore(projectId));
  const changeFolder = useChangeProjectFolder();
  const [isChanging, setIsChanging] = useState(false);
  if (!project?.repositoryWorkspaceId) return null;

  const handleChange = async () => {
    if (isChanging) return;
    setIsChanging(true);
    try {
      await changeFolder(projectId);
    } finally {
      setIsChanging(false);
    }
  };

  return (
    <Field.Root>
      <Field.Label>Folder</Field.Label>
      <Field.Description className="text-foreground-muted">
        Where this project&apos;s repository lives. If you moved or renamed it, point Emdash at the
        new folder.
      </Field.Description>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 font-mono text-sm break-all">{project.path}</code>
        <Button
          type="button"
          variant="secondary"
          disabled={isChanging}
          onClick={() => void handleChange()}
        >
          <FolderInput data-icon="inline-start" className="size-4" />
          {isChanging ? 'Changing…' : 'Change…'}
        </Button>
      </div>
    </Field.Root>
  );
});
