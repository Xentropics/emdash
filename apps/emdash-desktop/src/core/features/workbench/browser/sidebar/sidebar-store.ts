import { computed, makeAutoObservable, observable, reaction } from 'mobx';
import { type ProjectStore } from '@core/features/projects/api/browser/stores/project';
import type { ProjectManagerStore } from '@core/features/projects/api/browser/stores/project-manager';
import { asAvailableProject } from '@core/features/projects/api/browser/stores/project-selectors';
import type { TaskStore } from '@core/features/tasks/api/browser/stores/task-store';
import { taskManagerStoreToken } from '@core/features/tasks/contributions/browser/project-store-tokens';
import {
  workbenchSidebarMemento,
  workbenchSidebarPinsMemento,
  type WorkbenchSidebarPinsState,
  type WorkbenchSidebarState,
} from '@core/features/workbench/contributions/mementos';
import type { MementoHandle } from '@core/primitives/mementos/browser';
import {
  registeredTaskData,
  unregisteredTaskData,
} from '@core/primitives/task-state/browser/task-state';
import { projectPrefixes } from './project-prefix';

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
  | { kind: 'project'; projectId: string }
  | { kind: 'task'; projectId: string; taskId: string };

export type PinnedSortBy = NonNullable<WorkbenchSidebarPinsState['sortBy']>;
const PINNED_SORT_CYCLE: readonly PinnedSortBy[] = ['manual', 'title', 'project'];
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

const DEFAULT_PINNED_LIST_RATIO = 0.4;
export const MIN_PINNED_LIST_RATIO = 0.1;
export const MAX_PINNED_LIST_RATIO = 0.8;

export function clampPinnedListRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_PINNED_LIST_RATIO;
  return Math.min(MAX_PINNED_LIST_RATIO, Math.max(MIN_PINNED_LIST_RATIO, ratio));
}

/** Key of a pinned task in the saved pin order. */
export function pinKey(projectId: string, taskId: string): string {
  return `${projectId}:${taskId}`;
}

function splitPinKey(key: string): [projectId: string, taskId: string] {
  const at = key.indexOf(':');
  return [key.slice(0, at), key.slice(at + 1)];
}

export class SidebarStore {
  private _handle: MementoHandle<WorkbenchSidebarState> | undefined;
  private _fallbackState: WorkbenchSidebarState = workbenchSidebarMemento.default;
  private _pinsHandle: MementoHandle<WorkbenchSidebarPinsState> | undefined;
  private _fallbackPinsState: WorkbenchSidebarPinsState = workbenchSidebarPinsMemento.default;
  private readonly _revealedProjectIds = observable.set<string>();

  constructor(private readonly projectManager: ProjectManagerStore) {
    // `_handle` must stay observable: computeds reading `state` before the
    // memento handle is attached would otherwise capture zero dependencies
    // and freeze at the fallback value forever.
    makeAutoObservable<
      SidebarStore,
      | '_fallbackState'
      | '_handle'
      | '_fallbackPinsState'
      | 'manualPinnedEntries'
      | 'manualPinnedPairs'
      | '_pinsHandle'
      | '_revealedProjectIds'
      | 'projectManager'
    >(this, {
      _fallbackState: false,
      _handle: observable.ref,
      _fallbackPinsState: observable.ref,
      _pinsHandle: observable.ref,
      _revealedProjectIds: false,
      projectManager: false,
      expandedProjectIds: computed.struct,
      sidebarRows: computed,
      pinnedSidebarEntries: computed,
      manualPinnedEntries: computed,
      manualPinnedPairs: computed,
      projectPrefixes: computed,
    });
    // Forget the saved position of a task once it is unpinned (from any place),
    // so pinning it again puts it at the end like any newly pinned task.
    reaction(
      () => this.unpinnedOrderKeys,
      (keys) => {
        if (keys.length > 0)
          this.updatePins({ order: this.pinnedOrder.filter((k) => !keys.includes(k)) });
      }
    );
  }

  get projectOrder(): string[] {
    return this.state.projectOrder;
  }

  get taskOrderByProject(): Record<string, string[]> {
    return this.state.taskOrderByProject;
  }

  get expandedProjectIds(): ReadonlySet<string> {
    return new Set([...this.state.expandedProjectIds, ...this._revealedProjectIds]);
  }

  get taskSortBy(): SidebarTaskSortBy {
    return this.state.taskSortBy;
  }

  attachMemento(handle: MementoHandle<WorkbenchSidebarState>): void {
    if (this._handle) throw new Error('Sidebar memento is already attached');
    this._handle = handle;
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

  get sidebarRows(): SidebarRow[] {
    const rows: SidebarRow[] = [];
    for (const project of this.orderedProjects) {
      const projectId = project.id;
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
          rows.push({ kind: 'task', projectId, taskId: task.data.id });
        }
      }
    }
    return rows;
  }

  /** Visible tasks in the same order they are rendered in the project tree (pinned ones included). */
  get visibleTaskEntries(): { projectId: string; taskId: string }[] {
    return this.sidebarRows
      .filter((row): row is Extract<SidebarRow, { kind: 'task' }> => row.kind === 'task')
      .map(({ projectId, taskId }) => ({ projectId, taskId }));
  }

  /**
   * Flat list of pinned tasks from available Project contexts, in the saved pin
   * order. Tasks pinned since the order was last saved follow, in project-tree
   * sort order. A pinned task also stays in its project's list.
   */
  get pinnedSidebarEntries(): { projectId: string; taskId: string }[] {
    const sortBy = this.pinnedSortBy;
    if (sortBy === 'manual') return this.manualPinnedEntries;
    const key = ({ projectId, task }: { projectId: string; task: TaskStore }): string[] => {
      const title = task.data.name ?? '';
      if (sortBy === 'title') return [title];
      const project = this.projectManager.projects.get(projectId);
      return [project?.name ?? '', title];
    };
    const keyed = this.manualPinnedPairs.map((pair) => ({
      entry: { projectId: pair.projectId, taskId: pair.task.data.id },
      key: key(pair),
    }));
    keyed.sort((a, b) => {
      for (let i = 0; i < a.key.length; i++) {
        const d = collator.compare(a.key[i] ?? '', b.key[i] ?? '');
        if (d !== 0) return d;
      }
      return 0;
    });
    return keyed.map(({ entry }) => entry);
  }

  get pinnedSortBy(): PinnedSortBy {
    return this.pinsState.sortBy ?? 'manual';
  }

  /** Switch to the next sort of the Pinned list: your order, title, project/title. */
  cyclePinnedSort(): void {
    const index = PINNED_SORT_CYCLE.indexOf(this.pinnedSortBy);
    this.updatePins({ sortBy: PINNED_SORT_CYCLE[(index + 1) % PINNED_SORT_CYCLE.length] });
  }

  /** Pinned tasks in the user's own order (dragged or added). */
  private get manualPinnedEntries(): { projectId: string; taskId: string }[] {
    return this.manualPinnedPairs.map(({ projectId, task }) => ({
      projectId,
      taskId: task.data.id,
    }));
  }

  private get manualPinnedPairs(): { projectId: string; task: TaskStore }[] {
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
    const positions = new Map(this.pinnedOrder.map((key, index) => [key, index]));
    const unsaved = positions.size;
    const position = (projectId: string, task: TaskStore) =>
      positions.get(pinKey(projectId, task.data.id)) ?? unsaved;
    pairs.sort(
      (a, b) =>
        position(a.projectId, a.task) - position(b.projectId, b.task) ||
        this.compareSidebarTasks(a.task, b.task)
    );
    return pairs;
  }

  /**
   * Visible task IDs for a project in sidebar order, pinned ones included. Archived tasks are
   * and automation tasks are excluded. Independent of expand state so Next/Previous
   * Task navigation works even when the project is collapsed.
   */
  visibleTaskIdsForProject(projectId: string): string[] {
    const project = this.projectManager.projects.get(projectId);
    if (!project) return [];
    const context = asAvailableProject(project);
    if (!context) return [];
    const tasks = Array.from(context.get(taskManagerStoreToken).tasks.values()).filter(
      isVisibleRegularTask
    );
    const manualOrder = this.taskOrderByProject[projectId];
    const ordered = manualOrder?.length
      ? this.mergeTaskOrder(projectId, tasks)
      : this.sortTasksForSidebar(tasks);
    return ordered.map((t) => t.data.id);
  }

  attachPinsMemento(handle: MementoHandle<WorkbenchSidebarPinsState>): void {
    if (this._pinsHandle) throw new Error('Sidebar pins memento is already attached');
    this._pinsHandle = handle;
  }

  /**
   * Save the Pinned list's order after a drag. A sorted list that is dragged
   * becomes the user's own order.
   */
  setPinnedOrder(entries: readonly { projectId: string; taskId: string }[]): void {
    this.updatePins({ order: this.mergeShownOrder(entries), sortBy: 'manual' });
  }

  /**
   * The saved order with `entries`, the tasks the list shows, in their new order.
   * Saved tasks it doesn't show (their project is unavailable) keep their places;
   * the shown tasks fill the other places.
   */
  private mergeShownOrder(entries: readonly { projectId: string; taskId: string }[]): string[] {
    const shown = entries.map(({ projectId, taskId }) => pinKey(projectId, taskId));
    const shownSet = new Set(shown);
    const queue = [...shown];
    const order = this.pinnedOrder.map((key) => (shownSet.has(key) ? queue.shift()! : key));
    return [...order, ...queue];
  }

  /** The saved order, as `projectId:taskId` keys; empty if the saved value is malformed. */
  private get pinnedOrder(): string[] {
    const order = this.pinsState.order;
    return Array.isArray(order) ? order.filter((key) => typeof key === 'string') : [];
  }

  /** Saved keys of tasks that are loaded and no longer pinned. */
  private get unpinnedOrderKeys(): string[] {
    return this.pinnedOrder.filter((key) => {
      const [projectId, taskId] = splitPinKey(key);
      const project = this.projectManager.projects.get(projectId);
      const context = project && asAvailableProject(project);
      const task = context?.get(taskManagerStoreToken).tasks.get(taskId);
      return task !== undefined && !task.data.isPinned;
    });
  }

  private updatePins(patch: Partial<WorkbenchSidebarPinsState>): void {
    if (this._pinsHandle) {
      this._pinsHandle.update((current) => ({ ...current, ...patch }));
    } else {
      this._fallbackPinsState = { ...this._fallbackPinsState, ...patch };
    }
  }

  get isPinnedListCollapsed(): boolean {
    return this.pinsState.collapsed ?? false;
  }

  toggleCollapsedPinnedList(): void {
    this.updatePins({ collapsed: !this.isPinnedListCollapsed });
  }

  /**
   * Save the Pinned list's order with a task placed at `index`, for a task about to be
   * pinned by dropping it on the list.
   */
  placePinnedEntry(entry: { projectId: string; taskId: string }, index: number): void {
    const key = pinKey(entry.projectId, entry.taskId);
    const entries = this.manualPinnedEntries.filter((e) => pinKey(e.projectId, e.taskId) !== key);
    // A sorted list places the task by its sort; keep it last in the user's order.
    const at = this.pinnedSortBy === 'manual' ? index : entries.length;
    entries.splice(Math.max(0, Math.min(at, entries.length)), 0, entry);
    this.updatePins({ order: this.mergeShownOrder(entries) });
  }

  /** Unique 3-character code per project, shown before pinned tasks. */
  get projectPrefixes(): Map<string, string> {
    // Oldest first, so existing projects keep their code when one is added.
    const projects = Array.from(this.projectManager.projects.values())
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((p) => ({ id: p.id, name: p.name ?? '' }));
    return projectPrefixes(projects);
  }

  /** Largest share of the sidebar the Pinned list may take. */
  get pinnedListMaxHeightRatio(): number {
    return clampPinnedListRatio(this.pinsState.maxHeightRatio ?? DEFAULT_PINNED_LIST_RATIO);
  }

  setPinnedListMaxHeightRatio(ratio: number): void {
    this.updatePins({ maxHeightRatio: clampPinnedListRatio(ratio) });
  }

  private get pinsState(): WorkbenchSidebarPinsState {
    return this._pinsHandle?.value ?? this._fallbackPinsState;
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
      taskOrderByProject: {
        ...current.taskOrderByProject,
        [projectId]: orderedIds,
      },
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
