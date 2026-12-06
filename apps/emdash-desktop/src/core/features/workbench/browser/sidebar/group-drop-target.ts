import { arrayMove } from '@dnd-kit/sortable';
import type { SidebarRow } from './sidebar-store';

/** How the groups nest, as far as a group drop needs to know. */
export interface GroupTree {
  /** The group's parent, `undefined` for a top-level group. */
  parentOf(groupId: string): string | undefined;
  /** Ids of the groups under `parentId` (`null` = top level), in order. */
  siblings(parentId: string | null): string[];
}

export type GroupDrop = {
  /** Parent of the group after the drop; `null` for a top-level group. */
  parentId: string | null;
  /** Position among the groups under `parentId`, not counting the moved group. */
  index: number;
  /** Row the dragged header slides to, so the list shows where it will land. */
  slot: number;
};

/**
 * Where a group dropped on row `to` lands. A group only sits between whole
 * groups, so it lands at the level of the row it is dropped on:
 * - on a header it takes that header's place, as a sibling of that group;
 * - on a project it goes into that project's group, right after the subgroup
 *   the project is in, or first among the subgroups for a top-level group's
 *   own projects; on an ungrouped project it becomes the first group.
 * A group with subgroups stays top-level: dropped inside another group it goes
 * right after that group. `slot` is the row it lands on, which the sliding rows
 * show. `null` when nothing changes.
 */
export function groupDrop(
  rows: readonly SidebarRow[],
  from: number,
  to: number,
  tree: GroupTree
): GroupDrop | null {
  const dragged = rows[from];
  const over = rows[to];
  if (dragged?.kind !== 'group' || !over || over.kind === 'task' || from === to) return null;
  const groupId = dragged.groupId;
  const canNest = tree.siblings(groupId).length === 0;
  const siblings = (parentId: string | null) =>
    tree.siblings(parentId).filter((id) => id !== groupId);
  const after = (id: string, parentId: string | null) => siblings(parentId).indexOf(id) + 1;

  let place: { parentId: string | null; index: number };
  const header = over.kind === 'group' ? over.groupId : sectionHeader(rows, to, from);
  const top = header && (tree.parentOf(header) ?? header);
  if (!header || !top) {
    place = { parentId: null, index: 0 };
  } else if (over.kind === 'group') {
    const parentId = tree.parentOf(header) ?? null;
    const before = siblings(parentId).indexOf(header) + (from < to ? 1 : 0);
    place =
      parentId && !canNest
        ? { parentId: null, index: after(parentId, null) }
        : { parentId, index: before };
  } else if (!canNest) {
    place = { parentId: null, index: after(top, null) };
  } else {
    place = { parentId: top, index: header === top ? 0 : after(header, top) };
  }

  const currentParent = tree.parentOf(groupId) ?? null;
  if (
    place.parentId === currentParent &&
    tree.siblings(currentParent).indexOf(groupId) === place.index
  ) {
    return null;
  }
  return {
    ...place,
    slot: groupSlot(
      rows.filter((_, i) => i !== from),
      place,
      tree,
      groupId
    ),
  };
}

/** Id of the group header above row `at`, skipping row `skip`; `undefined` when ungrouped. */
function sectionHeader(rows: readonly SidebarRow[], at: number, skip: number): string | undefined {
  for (let i = at - 1; i >= 0; i--) {
    const row = rows[i];
    if (i !== skip && row?.kind === 'group') return row.groupId;
  }
  return undefined;
}

/**
 * Row the group's header lands on in `others` (the rows without it): before
 * the sibling it goes in front of, or else at the end of its parent group.
 */
function groupSlot(
  others: readonly SidebarRow[],
  place: { parentId: string | null; index: number },
  tree: GroupTree,
  groupId: string
): number {
  const headerRow = (id: string | undefined) =>
    others.findIndex((row) => row.kind === 'group' && row.groupId === id);
  const next = headerRow(tree.siblings(place.parentId).filter((id) => id !== groupId)[place.index]);
  if (next !== -1) return next;
  if (place.parentId === null) return others.length;
  const parentRow = headerRow(place.parentId);
  const end = others.findIndex(
    (row, i) => i > parentRow && row.kind === 'group' && !tree.parentOf(row.groupId)
  );
  return end === -1 ? others.length : end;
}

export type ProjectPlacement = {
  /** Group to place the project in; `null` for the ungrouped section. */
  groupId: string | null;
  /** Position among that section's projects, not counting the moved project. */
  index: number;
};

/**
 * Where a project lands after the sortable list moves its row from `from` to
 * `to`, as the sliding rows show it: in the section of the nearest group
 * header above it (none means ungrouped), after the projects between that
 * header and it. Moving above the first header ungroups the project.
 */
export function projectPlacementAfterMove(
  rows: readonly SidebarRow[],
  from: number,
  to: number
): ProjectPlacement | null {
  const moved = arrayMove([...rows], from, to);
  if (moved[to]?.kind !== 'project') return null;
  let groupId: string | null = null;
  let index = 0;
  for (let i = to - 1; i >= 0; i--) {
    const row = moved[i];
    if (row?.kind === 'group') {
      groupId = row.groupId;
      break;
    }
    if (row?.kind === 'project') index++;
  }
  return { groupId, index };
}

/**
 * Target index for a project dropped on row `to`. A group header always means
 * "into this group": coming from below, the list would put the project above
 * the header (in the section before it), so it takes the slot just under the
 * header instead. Every other target is used as is.
 */
export function projectDropIndex(rows: readonly SidebarRow[], from: number, to: number): number {
  return rows[to]?.kind === 'group' && from > to ? to + 1 : to;
}
