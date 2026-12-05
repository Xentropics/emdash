import { randomUUID } from 'node:crypto';
import { err, ok, type Result } from '@emdash/shared';
import { isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { MementoModelKey } from '@core/primitives/mementos/api';
import { projects } from '@core/services/app-db/node/schema';
import type { MementosRuntimeClient } from '@core/services/runtime-broker/api/clients';
import type { McpToolDependencies } from './dependencies';

/**
 * Sidebar project groups are a fork feature (feat/sidebar-project-groups), kept
 * in the app-wide `workbench.sidebar-groups` memento. The shape is repeated here
 * rather than imported so these tools build without that branch; it must stay in
 * step with `workbenchSidebarGroupsMemento` in workbench/contributions/mementos.ts.
 * The sidebar observes the memento, so changes made here show up at once.
 */
export const PROJECT_GROUPS_MEMENTO_KEY: MementoModelKey = {
  mementoId: 'workbench.sidebar-groups',
  kind: 'app',
  key: '',
};

// Loose objects: fields this build doesn't know are kept on write, so a newer
// sidebar's data survives a change made here.
const groupSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  collapsed: z.boolean(),
  /** Parent group of a subgroup (one level deep; see feat/sidebar-project-subgroups). */
  parentId: z.string().optional(),
});

const groupsStateSchema = z.looseObject({
  version: z.literal('1'),
  groups: z.array(groupSchema),
  groupByProjectId: z.record(z.string(), z.string()),
});

type ProjectGroup = z.infer<typeof groupSchema>;

/**
 * Subgroup id -> parent id, as the sidebar resolves it: only a parent that
 * exists and is itself top-level counts; any other `parentId` means top-level.
 */
function groupParents(groups: readonly ProjectGroup[]): Map<string, string> {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const isTopLevel = (g: ProjectGroup) =>
    !g.parentId || g.parentId === g.id || !byId.has(g.parentId);
  const parents = new Map<string, string>();
  for (const group of groups) {
    const parent = group.parentId ? byId.get(group.parentId) : undefined;
    if (parent && parent.id !== group.id && isTopLevel(parent)) parents.set(group.id, parent.id);
  }
  return parents;
}

/** Groups in display order: each top-level group followed by its subgroups. */
function treeOrder(groups: readonly ProjectGroup[]): ProjectGroup[] {
  const parents = groupParents(groups);
  return groups
    .filter((g) => !parents.has(g.id))
    .flatMap((top) => [top, ...groups.filter((g) => parents.get(g.id) === top.id)]);
}

/** Checks that `parentGroupId` can take `groupId` (if given) as a subgroup. */
function checkParent(
  state: ProjectGroupsState,
  parentGroupId: string,
  groupId?: string
): Result<void, string> {
  const parents = groupParents(state.groups);
  if (!state.groups.some((g) => g.id === parentGroupId)) {
    return err(`Project group not found: ${parentGroupId}`);
  }
  if (parents.has(parentGroupId)) {
    return err('Subgroups go one level deep: the parent must be a top-level group');
  }
  if (groupId === parentGroupId) return err('A group cannot be its own parent');
  if (groupId && [...parents.values()].includes(groupId)) {
    return err('A group with subgroups cannot become a subgroup');
  }
  return ok();
}

export type ProjectGroupsState = z.infer<typeof groupsStateSchema>;

const EMPTY_STATE: ProjectGroupsState = { version: '1', groups: [], groupByProjectId: {} };

/** Reads and writes the groups memento; injected so the tools stay testable. */
export type ProjectGroupsStore = Readonly<{
  read(): Promise<ProjectGroupsState>;
  write(state: ProjectGroupsState): Promise<Result<void, string>>;
}>;

type GroupsDependencies = Pick<McpToolDependencies, 'db' | 'projectGroups'>;

export function parseProjectGroupsRow(
  row: { version: string; data: string } | null
): ProjectGroupsState {
  if (!row || row.version !== '1') return EMPTY_STATE;
  try {
    const parsed = groupsStateSchema.safeParse(JSON.parse(row.data));
    return parsed.success ? parsed.data : EMPTY_STATE;
  } catch {
    return EMPTY_STATE;
  }
}

async function projectNames(dependencies: GroupsDependencies): Promise<Map<string, string>> {
  const rows = await dependencies.db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(isNull(projects.deletedAt));
  return new Map(rows.map((row) => [row.id, row.name]));
}

export type ProjectGroupListing = {
  groups: {
    id: string;
    name: string;
    collapsed: boolean;
    /** The top-level group this is a subgroup of; `null` for a top-level group. */
    parentGroupId: string | null;
    projects: { id: string; name: string }[];
  }[];
  ungroupedProjects: { id: string; name: string }[];
};

export async function listProjectGroups(
  dependencies: GroupsDependencies
): Promise<ProjectGroupListing> {
  const [state, names] = await Promise.all([
    dependencies.projectGroups.read(),
    projectNames(dependencies),
  ]);
  const groupIds = new Set(state.groups.map((group) => group.id));
  const all = [...names].map(([id, name]) => ({ id, name }));
  const parents = groupParents(state.groups);
  const groups = treeOrder(state.groups).map((group) => ({
    id: group.id,
    name: group.name,
    collapsed: group.collapsed,
    parentGroupId: parents.get(group.id) ?? null,
    projects: all.filter((project) => state.groupByProjectId[project.id] === group.id),
  }));
  // A project whose group no longer exists shows as ungrouped, as in the sidebar.
  const ungroupedProjects = all.filter(
    (project) => !groupIds.has(state.groupByProjectId[project.id] ?? '')
  );
  return { groups, ungroupedProjects };
}

function trimmedName(name: string): Result<string, string> {
  const trimmed = name.trim();
  return trimmed ? ok(trimmed) : err('name must not be empty');
}

async function requireProjects(
  dependencies: GroupsDependencies,
  projectIds: readonly string[]
): Promise<Result<void, string>> {
  if (!projectIds.length) return ok();
  const names = await projectNames(dependencies);
  const unknown = projectIds.filter((id) => !names.has(id));
  return unknown.length ? err(`Unknown project id(s): ${unknown.join(', ')}`) : ok();
}

function findGroup(state: ProjectGroupsState, groupId: string): Result<void, string> {
  return state.groups.some((group) => group.id === groupId)
    ? ok()
    : err(`Project group not found: ${groupId}`);
}

export async function createProjectGroup(
  dependencies: GroupsDependencies,
  input: { name: string; projectIds?: string[]; parentGroupId?: string }
): Promise<
  Result<
    { groupId: string; name: string; parentGroupId: string | null; projectIds: string[] },
    string
  >
> {
  const name = trimmedName(input.name);
  if (!name.success) return name;
  const projectIds = [...new Set(input.projectIds ?? [])];
  const known = await requireProjects(dependencies, projectIds);
  if (!known.success) return known;

  const state = await dependencies.projectGroups.read();
  const parentGroupId = input.parentGroupId ?? null;
  if (parentGroupId) {
    const parent = checkParent(state, parentGroupId);
    if (!parent.success) return parent;
  }
  const groupId = `group-${randomUUID()}`;
  const groupByProjectId = { ...state.groupByProjectId };
  for (const projectId of projectIds) groupByProjectId[projectId] = groupId;
  const group: ProjectGroup = parentGroupId
    ? { id: groupId, name: name.data, collapsed: false, parentId: parentGroupId }
    : { id: groupId, name: name.data, collapsed: false };
  const written = await dependencies.projectGroups.write({
    ...state,
    groups: [...state.groups, group],
    groupByProjectId,
  });
  if (!written.success) return written;
  return ok({ groupId, name: name.data, parentGroupId, projectIds });
}

export async function updateProjectGroup(
  dependencies: GroupsDependencies,
  input: { groupId: string; name?: string; collapsed?: boolean; parentGroupId?: string | null }
): Promise<
  Result<
    { groupId: string; name: string; collapsed: boolean; parentGroupId: string | null },
    string
  >
> {
  if (
    input.name === undefined &&
    input.collapsed === undefined &&
    input.parentGroupId === undefined
  ) {
    return err('Pass name, collapsed, parentGroupId or a combination');
  }
  const name = input.name === undefined ? undefined : trimmedName(input.name);
  if (name && !name.success) return name;

  const state = await dependencies.projectGroups.read();
  const found = findGroup(state, input.groupId);
  if (!found.success) return found;
  if (input.parentGroupId) {
    const parent = checkParent(state, input.parentGroupId, input.groupId);
    if (!parent.success) return parent;
  }
  let groups = state.groups.map((group) => {
    if (group.id !== input.groupId) return group;
    const next = {
      ...group,
      ...(name && { name: name.data }),
      ...(input.collapsed !== undefined && { collapsed: input.collapsed }),
    };
    if (input.parentGroupId === undefined) return next;
    const { parentId: _, ...topLevel } = next;
    return input.parentGroupId === null ? topLevel : { ...topLevel, parentId: input.parentGroupId };
  });
  if (input.parentGroupId !== undefined) {
    // Last among its new siblings, as in the sidebar.
    const moved = groups.find((group) => group.id === input.groupId)!;
    groups = [...groups.filter((group) => group.id !== input.groupId), moved];
  }
  const written = await dependencies.projectGroups.write({ ...state, groups });
  if (!written.success) return written;
  const updated = groups.find((group) => group.id === input.groupId)!;
  return ok({
    groupId: updated.id,
    name: updated.name,
    collapsed: updated.collapsed,
    parentGroupId: groupParents(groups).get(updated.id) ?? null,
  });
}

export async function deleteProjectGroup(
  dependencies: GroupsDependencies,
  input: { groupId: string }
): Promise<
  Result<
    {
      groupId: string;
      deleted: true;
      /** Projects now in no group (those of a deleted top-level group). */
      ungroupedProjectIds: string[];
      /** Projects moved to the parent group (those of a deleted subgroup). */
      movedToParentProjectIds: string[];
      /** Subgroups that are now top-level groups. */
      promotedSubgroupIds: string[];
    },
    string
  >
> {
  const state = await dependencies.projectGroups.read();
  const found = findGroup(state, input.groupId);
  if (!found.success) return found;
  const parents = groupParents(state.groups);
  const parentId = parents.get(input.groupId);
  const projectIds = Object.entries(state.groupByProjectId)
    .filter(([, groupId]) => groupId === input.groupId)
    .map(([projectId]) => projectId);
  const subgroups = state.groups.filter((group) => parents.get(group.id) === input.groupId);
  const promoted = subgroups.map(({ parentId: _, ...group }) => group);
  // Subgroups take the deleted group's place, as in the sidebar.
  const groups = state.groups.flatMap((group) => {
    if (group.id === input.groupId) return promoted;
    return subgroups.some((s) => s.id === group.id) ? [] : [group];
  });
  const written = await dependencies.projectGroups.write({
    ...state,
    groups,
    groupByProjectId: Object.fromEntries(
      Object.entries(state.groupByProjectId).flatMap(([projectId, groupId]) =>
        groupId !== input.groupId ? [[projectId, groupId]] : parentId ? [[projectId, parentId]] : []
      )
    ),
  });
  if (!written.success) return written;
  return ok({
    groupId: input.groupId,
    deleted: true,
    ungroupedProjectIds: parentId ? [] : projectIds,
    movedToParentProjectIds: parentId ? projectIds : [],
    promotedSubgroupIds: subgroups.map((group) => group.id),
  });
}

export async function setProjectGroup(
  dependencies: GroupsDependencies,
  input: { projectId: string; groupId: string | null }
): Promise<Result<{ projectId: string; groupId: string | null }, string>> {
  const known = await requireProjects(dependencies, [input.projectId]);
  if (!known.success) return known;
  const state = await dependencies.projectGroups.read();
  if (input.groupId !== null) {
    const found = findGroup(state, input.groupId);
    if (!found.success) return found;
  }
  const groupByProjectId = { ...state.groupByProjectId };
  if (input.groupId === null) delete groupByProjectId[input.projectId];
  else groupByProjectId[input.projectId] = input.groupId;
  const written = await dependencies.projectGroups.write({ ...state, groupByProjectId });
  if (!written.success) return written;
  return ok({ projectId: input.projectId, groupId: input.groupId });
}

/** The groups store backed by the mementos worker, which the sidebar also observes. */
export function createMementoProjectGroupsStore(
  getClient: () => Promise<Pick<MementosRuntimeClient, 'memento'>>
): ProjectGroupsStore {
  return {
    async read() {
      const client = await getClient();
      const snapshot = await client.memento.state(PROJECT_GROUPS_MEMENTO_KEY, 'value').snapshot();
      return parseProjectGroupsRow(snapshot.data);
    },
    async write(state) {
      const client = await getClient();
      const saved = await client.memento.mutate('save', {
        key: PROJECT_GROUPS_MEMENTO_KEY,
        input: { version: '1', data: JSON.stringify(state), updatedAt: Date.now() },
      });
      return saved.success ? ok() : err(`Could not save project groups: ${saved.error.message}`);
    },
  };
}
