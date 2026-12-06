import { computed, makeAutoObservable, observable } from 'mobx';
import { type ProjectStore } from '@core/features/projects/api/browser/stores/project';
import type { ProjectManagerStore } from '@core/features/projects/api/browser/stores/project-manager';
import { asAvailableProject } from '@core/features/projects/api/browser/stores/project-selectors';
import type { TaskStore } from '@core/features/tasks/api/browser/stores/task-store';
import { taskManagerStoreToken } from '@core/features/tasks/contributions/browser/project-store-tokens';
import {
  workbenchSidebarGroupsMemento,
  workbenchSidebarMemento,
  type SidebarProjectGroup,
  type WorkbenchSidebarGroupsState,
  type WorkbenchSidebarState,
} from '@core/features/workbench/contributions/mementos';
import type { MementoHandle } from '@core/primitives/mementos/browser';
import {
  registeredTaskData,
  unregisteredTaskData,
} from '@core/primitives/task-state/browser/task-state';
export type SidebarTaskSortBy = WorkbenchSidebarState['taskSortBy'];

export type TaskSortKind = 'created' | 'updated';

export function sortKindFor(sortBy: SidebarTaskSortBy): TaskSortKind {
  return sortBy === 'created-at' ? 'created' : 'updated';
}

export function getSortInstant(task: TaskStore, kind: TaskSortKind): string | undefined {
  const reg = registeredTaskData(task);
  if (reg) {
    if (kind === 'created') return reg.createdAt;
    return reg.lastInteractedAt ?? reg.updatedAt;
  }
  const u = unregisteredTaskData(task);
  if (u) {
    if (kind === 'created') return u.createdAt;
    return u.lastInteractedAt;
  }
  return undefined;
}

function isVisibleRegularTask(task: TaskStore): boolean {
  return (
    task.data.type !== 'automation-run' &&
    (task.state === 'unregistered' || !('archivedAt' in task.data && task.data.archivedAt))
  );
}

export type SidebarRow =
  | { kind: 'group'; groupId: string }
  | { kind: 'project'; projectId: string }
  | { kind: 'task'; projectId: string; taskId: string };

/** A contiguous run of projects in the sidebar: the ungrouped section (`group: null`) or one group. */
export type SidebarProjectSection = {
  group: SidebarProjectGroup | null;
  projectIds: string[];
};

/** A project or a subgroup in a group, or a project or group at the top level. */
export type SidebarChild =
  | { kind: 'project'; projectId: string }
  | { kind: 'group'; groupId: string };

const projectChild = (projectId: string): SidebarChild => ({ kind: 'project', projectId });
const groupChild = (groupId: string): SidebarChild => ({ kind: 'group', groupId });

/** The key a child has in a group's saved `order`. */
export function childKey(child: SidebarChild): string {
  return child.kind === 'project' ? `project:${child.projectId}` : `group:${child.groupId}`;
}

/** `children` in the saved `order`, followed by those not in it, in their own order. */
export function orderChildren(
  children: readonly SidebarChild[],
  order: readonly string[] | undefined
): SidebarChild[] {
  if (!order?.length) return [...children];
  const byKey = new Map(children.map((child) => [childKey(child), child]));
  const ordered: SidebarChild[] = [];
  for (const key of order) {
    const child = byKey.get(key);
    if (!child) continue;
    ordered.push(child);
    byKey.delete(key);
  }
  return [...ordered, ...byKey.values()];
}

/**
 * Rewrite a parent's saved `order` for a new sibling order of its subgroups
 * (Move Up/Down): the subgroups swap places, its projects stay where they are.
 */
function reorderSubgroupKeys(order: readonly string[], siblings: readonly string[]): string[] {
  const siblingKeys = siblings.map((id) => childKey(groupChild(id)));
  const keys = new Set(siblingKeys);
  const placed = siblingKeys.filter((key) => order.includes(key));
  let next = 0;
  return order.map((key) => (keys.has(key) ? (placed[next++] ?? key) : key));
}

function newGroupId(): string {
  return `group-${crypto.randomUUID()}`;
}

/**
 * Subgroup id -> parent id, for groups whose parent exists and is itself a
 * top-level group. A group with any other `parentId` (missing, itself, a
 * subgroup, a cycle) counts as top-level.
 */
export function resolveGroupParents(groups: readonly SidebarProjectGroup[]): Map<string, string> {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const isTopLevel = (g: SidebarProjectGroup) =>
    !g.parentId || g.parentId === g.id || !byId.has(g.parentId);
  const parents = new Map<string, string>();
  for (const group of groups) {
    const parent = group.parentId ? byId.get(group.parentId) : undefined;
    if (parent && parent.id !== group.id && isTopLevel(parent)) parents.set(group.id, parent.id);
  }
  return parents;
}

/** Top-level group ids and each group's subgroup ids, both in stored order. */
function groupLists(groups: readonly SidebarProjectGroup[]) {
  const parents = resolveGroupParents(groups);
  const tops: string[] = [];
  const children = new Map<string, string[]>();
  for (const group of groups) {
    const parentId = parents.get(group.id);
    if (!parentId) {
      tops.push(group.id);
      continue;
    }
    children.set(parentId, [...(children.get(parentId) ?? []), group.id]);
  }
  return { parents, tops, children };
}

/**
 * Write groups back in tree order: each top-level group followed by its
 * subgroups. `parentOf` gives every subgroup's parent; the rest are top-level.
 */
function buildGroupTree(
  groups: readonly SidebarProjectGroup[],
  tops: readonly string[],
  children: ReadonlyMap<string, readonly string[]>
): SidebarProjectGroup[] {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const result: SidebarProjectGroup[] = [];
  for (const topId of tops) {
    const top = byId.get(topId);
    if (!top) continue;
    const { parentId: _, ...topLevel } = top;
    result.push(topLevel);
    for (const childId of children.get(topId) ?? []) {
      const child = byId.get(childId);
      if (child) result.push({ ...child, parentId: topId });
    }
  }
  return result;
}

export class SidebarStore {
  private _handle: MementoHandle<WorkbenchSidebarState> | undefined;
  private _fallbackState: WorkbenchSidebarState = workbenchSidebarMemento.default;
  private readonly _revealedProjectIds = observable.set<string>();
  private _groupsHandle: MementoHandle<WorkbenchSidebarGroupsState> | undefined;
  private _fallbackGroupsState: WorkbenchSidebarGroupsState = workbenchSidebarGroupsMemento.default;
  /** Group edits made before the memento is attached, replayed onto the stored state on attach. */
  private _pendingGroupUpdates: Array<
    (current: WorkbenchSidebarGroupsState) => WorkbenchSidebarGroupsState
  > = [];
  /** Collapsed groups temporarily opened to show a navigation target; never persisted. */
  private readonly _revealedGroupIds = observable.set<string>();
  /**
   * What is folded while a drag is in progress, never persisted: every
   * project's tasks, and the dragged group's projects (`groupId`).
   */
  private _dragFold: { groupId: string | null } | null = null;
  /** Collapsed groups opened by hovering them while dragging a project or group. */
  private readonly _dragOpenedGroupIds = observable.set<string>();

  constructor(private readonly projectManager: ProjectManagerStore) {
    // `_handle` must stay observable: computeds reading `state` before the
    // memento handle is attached would otherwise capture zero dependencies
    // and freeze at the fallback value forever.
    makeAutoObservable<
      SidebarStore,
      | '_fallbackState'
      | '_handle'
      | '_revealedProjectIds'
      | '_fallbackGroupsState'
      | '_pendingGroupUpdates'
      | '_groupsHandle'
      | '_revealedGroupIds'
      | '_dragFold'
      | '_dragOpenedGroupIds'
      | 'projectManager'
    >(this, {
      _fallbackState: false,
      _handle: observable.ref,
      _revealedProjectIds: false,
      _fallbackGroupsState: false,
      _pendingGroupUpdates: false,
      _groupsHandle: observable.ref,
      _revealedGroupIds: false,
      _dragFold: observable.ref,
      _dragOpenedGroupIds: false,
      projectManager: false,
      expandedProjectIds: computed.struct,
      sidebarRows: computed,
      projectSections: computed,
      groupParents: computed,
      pinnedSidebarEntries: computed,
    });
  }

  get projectOrder(): string[] {
    return this.state.projectOrder;
  }

  get taskOrderByProject(): Record<string, string[]> {
    return this.state.taskOrderByProject;
  }

  get expandedProjectIds(): ReadonlySet<string> {
    if (this._dragFold) return new Set();
    return new Set([...this.state.expandedProjectIds, ...this._revealedProjectIds]);
  }

  get taskSortBy(): SidebarTaskSortBy {
    return this.state.taskSortBy;
  }

  attachMemento(handle: MementoHandle<WorkbenchSidebarState>): void {
    if (this._handle) throw new Error('Sidebar memento is already attached');
    this._handle = handle;
  }

  attachGroupsMemento(handle: MementoHandle<WorkbenchSidebarGroupsState>): void {
    if (this._groupsHandle) throw new Error('Sidebar groups memento is already attached');
    this._groupsHandle = handle;
    const pending = this._pendingGroupUpdates;
    this._pendingGroupUpdates = [];
    for (const update of pending) handle.update(update);
  }

  get orderedProjects(): ProjectStore[] {
    const all = Array.from(this.projectManager.projects.values());

    return [...all].sort((a, b) => {
      const ai = this.projectOrder.indexOf(a.id);
      const bi = this.projectOrder.indexOf(b.id);
      if (ai === -1 && bi === -1) return this.compareSidebarProjects(a, b);
      if (ai === -1) return -1;
      if (bi === -1) return 1;
      return ai - bi;
    });
  }

  get projectGroups(): SidebarProjectGroup[] {
    return this.groupsState.groups;
  }

  /** Subgroup id -> parent group id (see `resolveGroupParents`). */
  get groupParents(): ReadonlyMap<string, string> {
    return resolveGroupParents(this.projectGroups);
  }

  /** The top-level group a subgroup belongs to; `undefined` for a top-level group. */
  parentGroupId(groupId: string): string | undefined {
    return this.groupParents.get(groupId);
  }

  /** Nesting level of a group: 0 for a top-level group, 1 for a subgroup. */
  groupDepth(groupId: string): 0 | 1 {
    return this.groupParents.has(groupId) ? 1 : 0;
  }

  /** Subgroups of a top-level group, in display order. */
  subgroupIds(groupId: string): string[] {
    return this.projectGroups
      .filter((g) => this.groupParents.get(g.id) === groupId)
      .map((g) => g.id);
  }

  /** Groups in display order: each top-level group followed by its subgroups. */
  get groupTree(): SidebarProjectGroup[] {
    const { tops, children } = groupLists(this.projectGroups);
    return buildGroupTree(this.projectGroups, tops, children).map(
      (g) => this.projectGroups.find((group) => group.id === g.id) ?? g
    );
  }

  /** Projects in a group, counting those in its subgroups. */
  groupProjectCount(groupId: string): number {
    const ids = new Set([groupId, ...this.subgroupIds(groupId)]);
    return this.projectSections
      .filter((section) => section.group && ids.has(section.group.id))
      .reduce((sum, section) => sum + section.projectIds.length, 0);
  }

  /** Whether a project is hidden because its group, or that group's parent, is collapsed. */
  isProjectInCollapsedGroup(projectId: string): boolean {
    const groupId = this.groupIdForProject(projectId);
    if (!groupId) return false;
    const parentId = this.parentGroupId(groupId);
    return this.isGroupCollapsed(groupId) || (!!parentId && this.isGroupCollapsed(parentId));
  }

  /** Whether a group's projects are hidden: collapsed by the user and not revealed for navigation. */
  isGroupCollapsed(groupId: string): boolean {
    if (this._dragFold?.groupId === groupId) return true;
    const group = this.projectGroups.find((g) => g.id === groupId);
    return (
      !!group?.collapsed &&
      !this._revealedGroupIds.has(groupId) &&
      !this._dragOpenedGroupIds.has(groupId)
    );
  }

  /** Whether a drag has folded the sidebar; the folded state is temporary. */
  get isDragFolded(): boolean {
    return this._dragFold !== null;
  }

  /**
   * Fold the sidebar for dragging a project or a group, until `endDragFold`:
   * every project folds to one row, and a dragged group to its header, so the
   * dragged row moves among rows of one height like any other.
   */
  beginDragFold(dragged: { groupId: string } | 'project'): void {
    this._dragFold = { groupId: dragged === 'project' ? null : dragged.groupId };
    this._dragOpenedGroupIds.clear();
  }

  /** Open a collapsed group while a project or another group is dragged over it. */
  openGroupWhileDragging(groupId: string): void {
    if (this._dragFold && this._dragFold.groupId !== groupId) this._dragOpenedGroupIds.add(groupId);
  }

  /**
   * Restore the sidebar after a drag. A group opened by hovering stays open
   * when the dragged row was dropped into it (`keepOpenGroupId`).
   */
  endDragFold(keepOpenGroupId?: string | null): void {
    if (keepOpenGroupId && this._dragOpenedGroupIds.has(keepOpenGroupId)) {
      this.setGroupCollapsed(keepOpenGroupId, false);
    }
    this._dragFold = null;
    this._dragOpenedGroupIds.clear();
  }

  /** The group a project belongs to, or `undefined` when it is ungrouped (or its group is gone). */
  groupIdForProject(projectId: string): string | undefined {
    const groupId = this.groupsState.groupByProjectId[projectId];
    if (!groupId) return undefined;
    return this.projectGroups.some((g) => g.id === groupId) ? groupId : undefined;
  }

  /**
   * Projects split into display sections: ungrouped projects first, then each
   * group in tree order (a group's own projects, then each of its subgroups).
   * Every section lists projects in `orderedProjects` order and includes
   * projects hidden by a collapsed group.
   */
  get projectSections(): SidebarProjectSection[] {
    const ungrouped: string[] = [];
    const byGroup = new Map<string, string[]>(this.projectGroups.map((g) => [g.id, []]));
    for (const project of this.orderedProjects) {
      const groupId = this.groupIdForProject(project.id);
      const section = (groupId && byGroup.get(groupId)) || ungrouped;
      section.push(project.id);
    }
    return [
      { group: null, projectIds: ungrouped },
      ...this.groupTree.map((group) => ({ group, projectIds: byGroup.get(group.id) ?? [] })),
    ];
  }

  /**
   * A top-level group's projects and subgroups in display order: as saved in
   * the group's `order`, then any not in it (its projects, then its subgroups).
   */
  groupChildren(groupId: string): SidebarChild[] {
    const own = this.projectSections.find((s) => s.group?.id === groupId)?.projectIds ?? [];
    return orderChildren(
      [...own.map(projectChild), ...this.subgroupIds(groupId).map(groupChild)],
      this.projectGroups.find((g) => g.id === groupId)?.order
    );
  }

  get sidebarRows(): SidebarRow[] {
    const rows: SidebarRow[] = [];
    const projectsOf = new Map(
      this.projectSections.map((section) => [section.group?.id ?? null, section.projectIds])
    );
    for (const projectId of projectsOf.get(null) ?? []) this.pushProjectRows(rows, projectId);
    for (const topId of this.siblingGroupIds(null)) {
      rows.push({ kind: 'group', groupId: topId });
      if (this.isGroupCollapsed(topId)) continue;
      for (const child of this.groupChildren(topId)) {
        if (child.kind === 'project') {
          this.pushProjectRows(rows, child.projectId);
          continue;
        }
        rows.push({ kind: 'group', groupId: child.groupId });
        if (this.isGroupCollapsed(child.groupId)) continue;
        for (const projectId of projectsOf.get(child.groupId) ?? []) {
          this.pushProjectRows(rows, projectId);
        }
      }
    }
    return rows;
  }

  private pushProjectRows(rows: SidebarRow[], projectId: string): void {
    const project = this.projectManager.projects.get(projectId);
    if (!project) return;
    rows.push({ kind: 'project', projectId });
    const context = asAvailableProject(project);
    if (this.expandedProjectIds.has(projectId) && context) {
      const tasks = Array.from(context.get(taskManagerStoreToken).tasks.values()).filter(
        isVisibleRegularTask
      );
      const manualOrder = this.taskOrderByProject[projectId];
      const ordered = manualOrder?.length
        ? this.mergeTaskOrder(projectId, tasks)
        : this.sortTasksForSidebar(tasks);
      for (const task of ordered) {
        if (task.data.isPinned) continue;
        rows.push({ kind: 'task', projectId, taskId: task.data.id });
      }
    }
  }

  /** Visible unpinned tasks in the same order they are rendered in the project tree. */
  get visibleTaskEntries(): { projectId: string; taskId: string }[] {
    return this.sidebarRows
      .filter((row): row is Extract<SidebarRow, { kind: 'task' }> => row.kind === 'task')
      .map(({ projectId, taskId }) => ({ projectId, taskId }));
  }

  /** Flat list of pinned tasks from available Project contexts, in project-tree sort order. */
  get pinnedSidebarEntries(): { projectId: string; taskId: string }[] {
    const pairs: { projectId: string; task: TaskStore }[] = [];
    for (const project of this.projectManager.projects.values()) {
      const context = asAvailableProject(project);
      if (!context) continue;
      const projectId = project.id;
      for (const task of context.get(taskManagerStoreToken).tasks.values()) {
        if (!isVisibleRegularTask(task) || !task.data.isPinned) continue;
        pairs.push({ projectId, task });
      }
    }
    pairs.sort((a, b) => this.compareSidebarTasks(a.task, b.task));
    return pairs.map(({ projectId, task }) => ({ projectId, taskId: task.data.id }));
  }

  /**
   * Visible unpinned task IDs for a project in sidebar order. Archived tasks are
   * and automation tasks are excluded. Independent of expand state so Next/Previous
   * Task navigation works even when the project is collapsed.
   */
  visibleTaskIdsForProject(projectId: string): string[] {
    const project = this.projectManager.projects.get(projectId);
    if (!project) return [];
    const context = asAvailableProject(project);
    if (!context) return [];
    const tasks = Array.from(context.get(taskManagerStoreToken).tasks.values()).filter(
      (task) => isVisibleRegularTask(task) && !task.data.isPinned
    );
    const manualOrder = this.taskOrderByProject[projectId];
    const ordered = manualOrder?.length
      ? this.mergeTaskOrder(projectId, tasks)
      : this.sortTasksForSidebar(tasks);
    return ordered.map((t) => t.data.id);
  }

  get isEmpty(): boolean {
    return this.projectManager.projects.size === 0;
  }

  /** Called on first load when no snapshot exists — expand all known projects. */
  expandAllProjects(): void {
    this.updateState((current) => ({
      ...current,
      expandedProjectIds: this.orderedProjects.map((project) => project.id),
    }));
  }

  /** Whether any group or project in the sidebar is open. */
  get hasOpenItems(): boolean {
    // Only what is on screen counts: expanded projects inside a collapsed group
    // and stale ids of removed projects are not open to the user.
    return (
      this.projectGroups.some((group) => !this.isGroupCollapsed(group.id)) ||
      this.sidebarRows.some(
        (row) => row.kind === 'project' && this.expandedProjectIds.has(row.projectId)
      )
    );
  }

  /** Close every group and every project's task list. */
  collapseAll(): void {
    this._revealedProjectIds.clear();
    this._revealedGroupIds.clear();
    this.updateExpandedProjects(() => []);
    this.updateGroups((groups) => groups.map((g) => ({ ...g, collapsed: true })));
  }

  /** Open every group and every project's task list. */
  expandAll(): void {
    this.expandAllProjects();
    this.updateGroups((groups) => groups.map((g) => ({ ...g, collapsed: false })));
  }

  toggleProjectExpanded(projectId: string): void {
    const isPersisted = this.state.expandedProjectIds.includes(projectId);
    const isRevealed = this._revealedProjectIds.has(projectId);
    if (isPersisted || isRevealed) {
      this._revealedProjectIds.delete(projectId);
      if (isPersisted) {
        this.updateExpandedProjects((ids) => ids.filter((id) => id !== projectId));
      }
      return;
    }
    this.updateExpandedProjects((ids) => [...ids, projectId]);
  }

  revealProject(projectId: string): void {
    if (!this.expandedProjectIds.has(projectId)) {
      this._revealedProjectIds.add(projectId);
    }
    const groupId = this.groupIdForProject(projectId);
    for (const id of [groupId, groupId && this.parentGroupId(groupId)]) {
      if (id && this.isGroupCollapsed(id)) this._revealedGroupIds.add(id);
    }
  }

  setTaskSortBy(sortBy: SidebarTaskSortBy): void {
    this.updateState((current) => ({ ...current, taskSortBy: sortBy }));
  }

  /** Set the sort key and clear all manual task orders so the list fully re-sorts. */
  applySort(sortBy: SidebarTaskSortBy): void {
    this.updateState((current) => ({
      ...current,
      taskSortBy: sortBy,
      taskOrderByProject: {},
    }));
  }

  setProjectOrder(ids: string[]): void {
    this.updateState((current) => ({ ...current, projectOrder: ids }));
  }

  /**
   * Create a group, optionally moving `projectId` into it. With `parentId` (a
   * top-level group) it becomes that group's subgroup. It goes right after
   * group `after`, first (among its siblings) with `after: null`, and last when
   * `after` is omitted or gone. Returns the new group's id.
   */
  createGroup(
    name: string,
    options: { projectId?: string; parentId?: string; after?: string | null } = {}
  ): string {
    const { projectId, parentId, after } = options;
    const id = newGroupId();
    const parent = parentId && !this.groupParents.has(parentId) ? parentId : undefined;
    this.updateGroupsState((current) => ({
      ...current,
      groups: insertGroupAfter(
        current.groups.map((g) => (g.id === parent ? { ...g, collapsed: false } : g)),
        parent ? { id, name, collapsed: false, parentId: parent } : { id, name, collapsed: false },
        // Groups are stored in tree order, so a first subgroup follows its parent.
        parent && after === null ? parent : after
      ),
      groupByProjectId: projectId
        ? this.withProjectGroup(current.groupByProjectId, projectId, id)
        : current.groupByProjectId,
    }));
    return id;
  }

  renameGroup(groupId: string, name: string): void {
    this.updateGroups((groups) => groups.map((g) => (g.id === groupId ? { ...g, name } : g)));
  }

  toggleGroupCollapsed(groupId: string): void {
    if (this._revealedGroupIds.has(groupId)) {
      // Shown only for navigation; the persisted state is already collapsed.
      this._revealedGroupIds.delete(groupId);
      return;
    }
    this.setGroupCollapsed(groupId, !this.isGroupCollapsed(groupId));
  }

  /**
   * Delete a group. Its projects stay in the sidebar: a subgroup's go to its
   * parent group, a top-level group's become ungrouped. Its subgroups become
   * top-level groups in its place.
   */
  deleteGroup(groupId: string): void {
    this._revealedGroupIds.delete(groupId);
    this.updateGroupsState((current) => {
      const { parents, tops, children } = groupLists(current.groups);
      const parentId = parents.get(groupId);
      const orphans = children.get(groupId) ?? [];
      children.delete(groupId);
      const nextTops = tops.flatMap((id) => (id === groupId ? orphans : [id]));
      if (parentId) {
        children.set(
          parentId,
          (children.get(parentId) ?? []).filter((id) => id !== groupId)
        );
      }
      return {
        ...current,
        groups: buildGroupTree(
          current.groups.filter((g) => g.id !== groupId),
          nextTops,
          children
        ),
        groupByProjectId: Object.fromEntries(
          Object.entries(current.groupByProjectId).flatMap(([projectId, gid]) =>
            gid !== groupId ? [[projectId, gid]] : parentId ? [[projectId, parentId]] : []
          )
        ),
      };
    });
  }

  /** Move a group one place up (`-1`) or down (`1`) among its siblings. */
  moveGroup(groupId: string, direction: -1 | 1): void {
    const parentId = this.parentGroupId(groupId) ?? null;
    const siblings = this.siblingGroupIds(parentId);
    const from = siblings.indexOf(groupId);
    if (from === -1) return;
    this.placeGroup(groupId, parentId, from + direction);
  }

  /**
   * Move a top-level group to `index` among the top-level groups, where `index`
   * counts positions before the group is removed (0 = first, length = last).
   */
  moveGroupTo(groupId: string, index: number): void {
    const tops = this.siblingGroupIds(null);
    const from = tops.indexOf(groupId);
    if (from === -1 || index < 0 || index > tops.length) return;
    this.placeGroup(groupId, null, index > from ? index - 1 : index);
  }

  /** Ids of the groups under `parentId` (`null` = top level), in display order. */
  siblingGroupIds(parentId: string | null): string[] {
    const { tops, children } = groupLists(this.projectGroups);
    return parentId === null ? tops : (children.get(parentId) ?? []);
  }

  /**
   * Put a group at `index` among the groups under `parentId` (`null` = top
   * level), not counting the group itself. Only a group without subgroups can
   * become a subgroup, and only of a top-level group. The new parent opens.
   */
  placeGroup(groupId: string, parentId: string | null, index: number): void {
    this.updateGroups((groups) => {
      const { parents, tops, children } = groupLists(groups);
      if (!groups.some((g) => g.id === groupId)) return groups;
      if (parentId !== null) {
        const parentIsTopLevel = groups.some((g) => g.id === parentId) && !parents.has(parentId);
        if (parentId === groupId || !parentIsTopLevel || children.has(groupId)) return groups;
      }
      const without = (ids: readonly string[]) => ids.filter((id) => id !== groupId);
      const nextTops = without(tops);
      const nextChildren = new Map([...children].map(([id, ids]) => [id, without(ids)]));
      const target = parentId === null ? nextTops : (nextChildren.get(parentId) ?? []);
      target.splice(Math.max(0, Math.min(index, target.length)), 0, groupId);
      if (parentId !== null) nextChildren.set(parentId, target);
      return buildGroupTree(
        groups.map((g) =>
          g.id !== parentId
            ? g
            : {
                ...g,
                collapsed: false,
                ...(g.order && { order: reorderSubgroupKeys(g.order, target) }),
              }
        ),
        nextTops,
        nextChildren
      );
    });
  }

  /**
   * Put a project or group at `index` among the children of `parentId`, not
   * counting the item itself. In a top-level group its projects and subgroups
   * mix; at the top level (`null`) the ungrouped projects come before the groups.
   */
  placeChild(item: SidebarChild, parentId: string | null, index: number): void {
    const key = childKey(item);
    const children = (
      parentId === null ? this.topLevelChildren() : this.groupChildren(parentId)
    ).filter((child) => childKey(child) !== key);
    const at = Math.max(0, Math.min(index, children.length));
    const before = children.slice(0, at);
    if (item.kind === 'project') {
      const projectIndex = before.filter((c) => c.kind === 'project').length;
      this.placeProject(item.projectId, parentId, projectIndex);
    } else {
      this.placeGroup(item.groupId, parentId, before.filter((c) => c.kind === 'group').length);
    }
    if (parentId === null) return;
    const order = [...before, item, ...children.slice(at)].map(childKey);
    this.updateGroups((groups) => groups.map((g) => (g.id === parentId ? { ...g, order } : g)));
  }

  /** Put a project last in a group (a top-level group's last row, after its subgroups). */
  addProjectToGroup(projectId: string, groupId: string): void {
    this.placeProject(projectId, groupId, Number.MAX_SAFE_INTEGER);
  }

  /** The ungrouped projects, then the top-level groups. */
  private topLevelChildren(): SidebarChild[] {
    return [
      ...(this.projectSections[0]?.projectIds ?? []).map(projectChild),
      ...this.siblingGroupIds(null).map(groupChild),
    ];
  }

  /** Move a project into a group (`null` = ungrouped), keeping its relative order. */
  moveProjectToGroup(projectId: string, groupId: string | null): void {
    this.updateGroupsState((current) => ({
      ...current,
      groupByProjectId: this.withProjectGroup(current.groupByProjectId, projectId, groupId),
    }));
  }

  /**
   * Place a project at `index` within a section (`groupId: null` = ungrouped).
   * Rewrites `projectOrder` to the full display order so section order and the
   * stored order stay consistent. A collapsed target group is expanded so the
   * dropped project stays visible.
   */
  placeProject(projectId: string, groupId: string | null, index: number): void {
    const sections = this.projectSections.map((section) => ({
      groupId: section.group?.id ?? null,
      projectIds: section.projectIds.filter((id) => id !== projectId),
    }));
    const target = sections.find((section) => section.groupId === groupId);
    if (!target) return;
    target.projectIds.splice(Math.max(0, Math.min(index, target.projectIds.length)), 0, projectId);
    const opened = new Set([groupId, groupId && this.parentGroupId(groupId)]);
    this.updateGroupsState((current) => ({
      ...current,
      groups: current.groups.map((g) => (opened.has(g.id) ? { ...g, collapsed: false } : g)),
      groupByProjectId: this.withProjectGroup(current.groupByProjectId, projectId, groupId),
    }));
    this.setProjectOrder(sections.flatMap((section) => section.projectIds));
  }

  mergeTaskOrder(projectId: string, tasks: TaskStore[]): TaskStore[] {
    const stored = this.taskOrderByProject[projectId] ?? [];
    const byId = new Map(tasks.map((t) => [t.data.id, t] as const));
    const seen = new Set<string>();
    const result: TaskStore[] = [];
    for (const id of stored) {
      const t = byId.get(id);
      if (t) {
        result.push(t);
        seen.add(id);
      }
    }
    // New tasks (not in the manual order) are sorted by date and prepended so
    // they always appear at the top rather than buried after manually-ordered tasks.
    const newTasks = tasks
      .filter((t) => !seen.has(t.data.id))
      .sort((a, b) => this.compareSidebarTasks(a, b));
    return [...newTasks, ...result];
  }

  setTaskOrder(projectId: string, orderedIds: string[]): void {
    this.updateState((current) => ({
      ...current,
      taskOrderByProject: { ...current.taskOrderByProject, [projectId]: orderedIds },
    }));
  }

  private get state(): WorkbenchSidebarState {
    return this._handle?.value ?? this._fallbackState;
  }

  private updateState(update: (current: WorkbenchSidebarState) => WorkbenchSidebarState): void {
    if (this._handle) {
      this._handle.update(update);
    } else {
      this._fallbackState = update(this._fallbackState);
    }
  }

  private get groupsState(): WorkbenchSidebarGroupsState {
    return this._groupsHandle?.value ?? this._fallbackGroupsState;
  }

  private updateGroupsState(
    update: (current: WorkbenchSidebarGroupsState) => WorkbenchSidebarGroupsState
  ): void {
    if (this._groupsHandle) {
      this._groupsHandle.update(update);
    } else {
      this._fallbackGroupsState = update(this._fallbackGroupsState);
      this._pendingGroupUpdates.push(update);
    }
  }

  private updateGroups(update: (current: SidebarProjectGroup[]) => SidebarProjectGroup[]): void {
    this.updateGroupsState((current) => ({ ...current, groups: update(current.groups) }));
  }

  private setGroupCollapsed(groupId: string, collapsed: boolean): void {
    this.updateGroups((groups) => groups.map((g) => (g.id === groupId ? { ...g, collapsed } : g)));
  }

  /**
   * Assign (or with `null`, clear) a project's group. Entries for projects that
   * no longer exist are dropped on every write so the map cannot grow unbounded.
   */
  private withProjectGroup(
    current: Record<string, string>,
    projectId: string,
    groupId: string | null
  ): Record<string, string> {
    const next: Record<string, string> = {};
    for (const [id, gid] of Object.entries(current)) {
      if (id !== projectId && this.projectManager.projects.has(id)) next[id] = gid;
    }
    if (groupId) next[projectId] = groupId;
    return next;
  }

  private updateExpandedProjects(update: (current: string[]) => string[]): void {
    this.updateState((current) => ({
      ...current,
      expandedProjectIds: update(current.expandedProjectIds),
    }));
  }

  private compareSidebarTasks(a: TaskStore, b: TaskStore): number {
    const kind = sortKindFor(this.taskSortBy);
    const ia = getSortInstant(a, kind) ?? '';
    const ib = getSortInstant(b, kind) ?? '';
    const d = ib.localeCompare(ia);
    if (d !== 0) return d;
    return a.data.id.localeCompare(b.data.id);
  }

  private compareSidebarProjects(a: ProjectStore, b: ProjectStore): number {
    const d = b.createdAt.localeCompare(a.createdAt);
    if (d !== 0) return d;
    return a.id.localeCompare(b.id);
  }

  private sortTasksForSidebar(tasks: TaskStore[]): TaskStore[] {
    return [...tasks].sort((a, b) => this.compareSidebarTasks(a, b));
  }
}

/** `groups` with `group` inserted after `after` (first for `null`, last for `undefined` or a missing id). */
function insertGroupAfter(
  groups: readonly SidebarProjectGroup[],
  group: SidebarProjectGroup,
  after: string | null | undefined
): SidebarProjectGroup[] {
  const at = after === null ? 0 : groups.findIndex((g) => g.id === after) + 1;
  if (at <= 0 && after !== null) return [...groups, group];
  return [...groups.slice(0, at), group, ...groups.slice(at)];
}
