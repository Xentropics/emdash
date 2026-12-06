import { ContextMenu, MicroLabel, Tooltip } from '@emdash/ui/react/primitives';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  FolderPlus,
  Folders,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { getSidebarStore } from '@core/features/workbench/contributions/browser/app-stores';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { cn } from '@core/primitives/styling/browser/cn';
import {
  MOVE_MENU_INLINE_GROUPS,
  SidebarItemMiniButton,
  SidebarMenuAction,
  SidebarMenuRow,
} from './sidebar-primitives';

/** Section header for a user-defined project group. Clicking the row toggles collapse. */
export const SidebarProjectGroupItem = observer(function SidebarProjectGroupItem({
  groupId,
}: {
  groupId: string;
}) {
  const openGroupNameModal = useOpenModal('projectGroupNameModal');
  const openAddProjectModal = useOpenModal('addProjectModal');
  const sidebar = getSidebarStore();
  const group = sidebar.projectGroups.find((g) => g.id === groupId);
  if (!group) return null;

  const parentId = sidebar.parentGroupId(groupId);
  const siblings = sidebar.siblingGroupIds(parentId ?? null);
  const index = siblings.indexOf(groupId);
  // A group can become a subgroup only while it has no subgroups of its own.
  const canNest = sidebar.subgroupIds(groupId).length === 0;
  const parentChoices = canNest
    ? sidebar.siblingGroupIds(null).flatMap((id) => {
        const choice = id !== groupId && sidebar.projectGroups.find((g) => g.id === id);
        return choice ? [choice] : [];
      })
    : [];

  const isCollapsed = sidebar.isGroupCollapsed(groupId);
  const projectCount = sidebar.groupProjectCount(groupId);
  // The added project goes last in this group; picking a project that is already
  // in the sidebar moves it here too.
  const addProject = async () => {
    const outcome = await openAddProjectModal({});
    if (outcome.success) sidebar.addProjectToGroup(outcome.data.projectId, groupId);
  };
  // A double click toggles once: its second click is ignored.
  const toggle = (e: React.MouseEvent) => {
    if (e.detail <= 1) sidebar.toggleGroupCollapsed(groupId);
  };

  const moveIntoGroupItems = (
    <>
      {parentChoices.map((choice) => (
        <ContextMenu.Item
          key={choice.id}
          disabled={choice.id === parentId}
          onClick={() =>
            sidebar.placeGroup(groupId, choice.id, sidebar.subgroupIds(choice.id).length)
          }
        >
          {choice.id === parentId ? <Check className="size-4" /> : <span className="size-4" />}
          <span className="truncate">{choice.name}</span>
        </ContextMenu.Item>
      ))}
      {parentId && (
        <ContextMenu.Item
          onClick={() =>
            sidebar.placeGroup(groupId, null, sidebar.siblingGroupIds(null).indexOf(parentId) + 1)
          }
        >
          <span className="size-4" />
          No parent group
        </ContextMenu.Item>
      )}
    </>
  );

  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger>
        <SidebarMenuRow
          className="group/row h-8 gap-1 px-1"
          onMouseDown={(e) => e.preventDefault()}
          onClick={toggle}
        >
          <SidebarItemMiniButton
            type="button"
            aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} group ${group.name}`}
            aria-expanded={!isCollapsed}
            className="relative"
            onClick={(e) => {
              e.stopPropagation();
              toggle(e);
            }}
          >
            {/* Like a project row: the group icon turns into the chevron on hover. */}
            <Folders className="absolute h-4 w-4 opacity-100 transition-opacity duration-150 group-hover/row:opacity-0" />
            <ChevronRight
              className={cn(
                'absolute h-4 w-4 opacity-0 transition-all duration-150 group-hover/row:opacity-100',
                !isCollapsed && 'rotate-90'
              )}
            />
          </SidebarItemMiniButton>
          <SidebarMenuAction aria-label={`Group ${group.name}`} className="gap-2">
            <span className="truncate text-foreground-tertiary">{group.name}</span>
            <MicroLabel className="ml-auto pr-2 text-foreground-tertiary-passive tabular-nums">
              {projectCount}
            </MicroLabel>
          </SidebarMenuAction>
          <Tooltip.Root>
            <Tooltip.Trigger
              className="h-6"
              render={
                <SidebarItemMiniButton
                  type="button"
                  aria-label={`New project in ${group.name}`}
                  className="opacity-0 transition-opacity duration-150 group-hover/row:opacity-100"
                  onClick={(e) => {
                    e.stopPropagation();
                    void addProject();
                  }}
                >
                  <Plus className="h-4 w-4" />
                </SidebarItemMiniButton>
              }
            />
            <Tooltip.Content>New Project</Tooltip.Content>
          </Tooltip.Root>
        </SidebarMenuRow>
      </ContextMenu.Trigger>
      <ContextMenu.Content>
        <ContextMenu.Item onClick={() => void addProject()}>
          <Plus className="size-4" />
          New Project…
        </ContextMenu.Item>
        <ContextMenu.Separator />
        <ContextMenu.Item
          onClick={() =>
            void openGroupNameModal({ mode: 'rename', groupId, currentName: group.name })
          }
        >
          <Pencil className="size-4" />
          Rename Group
        </ContextMenu.Item>
        <ContextMenu.Item disabled={index <= 0} onClick={() => sidebar.moveGroup(groupId, -1)}>
          <ArrowUp className="size-4" />
          Move Up
        </ContextMenu.Item>
        <ContextMenu.Item
          disabled={index === siblings.length - 1}
          onClick={() => sidebar.moveGroup(groupId, 1)}
        >
          <ArrowDown className="size-4" />
          Move Down
        </ContextMenu.Item>
        <ContextMenu.Item
          onClick={() =>
            // Next to this group: in a subgroup's menu, a sibling subgroup.
            void openGroupNameModal({ mode: 'create', parentId, after: groupId })
          }
        >
          <FolderPlus className="size-4" />
          New Group
        </ContextMenu.Item>
        {!parentId && (
          <ContextMenu.Item
            onClick={() =>
              void openGroupNameModal({ mode: 'create', parentId: groupId, after: null })
            }
          >
            <FolderPlus className="size-4" />
            New Subgroup
          </ContextMenu.Item>
        )}
        {(parentChoices.length > 0 || parentId) && <ContextMenu.Separator />}
        {parentChoices.length > MOVE_MENU_INLINE_GROUPS ? (
          <ContextMenu.Sub>
            <ContextMenu.SubTrigger>
              <Folders className="size-4" />
              Move into Group
            </ContextMenu.SubTrigger>
            <ContextMenu.SubContent>{moveIntoGroupItems}</ContextMenu.SubContent>
          </ContextMenu.Sub>
        ) : (
          (parentChoices.length > 0 || parentId) && (
            <ContextMenu.Group>
              <ContextMenu.Label>Move into group</ContextMenu.Label>
              {moveIntoGroupItems}
            </ContextMenu.Group>
          )
        )}
        <ContextMenu.Separator />
        <ContextMenu.Item variant="destructive" onClick={() => sidebar.deleteGroup(groupId)}>
          <Trash2 className="size-4" />
          {parentId ? 'Delete Subgroup (keep projects)' : 'Delete Group (keep projects)'}
        </ContextMenu.Item>
      </ContextMenu.Content>
    </ContextMenu.Root>
  );
});
