import type { SidebarRow } from './sidebar-store';

/** How groups nest and where projects are, as far as a drop needs to know. */
export interface SidebarTree {
  /** The group's parent, `undefined` for a top-level group. */
  parentOf(groupId: string): string | undefined;
  /** Ids of the groups under `parentId` (`null` = top level), in order. */
  siblings(parentId: string | null): string[];
  /** The group a project is in, `undefined` when it is ungrouped. */
  groupOf(projectId: string): string | undefined;
}

export type SidebarDrop = {
  /** Group the dragged project or group lands in; `null` for the top level. */
  parentId: string | null;
  /**
   * Position among the children of `parentId`, not counting the dragged row:
   * a group's projects and subgroups in display order, or at the top level the
   * ungrouped projects followed by the groups.
   */
  index: number;
  /** Level it lands at (0 top level, 1 in a group, 2 in a subgroup), for its indent. */
  depth: number;
  /** Row the dragged row slides to, so the list shows where it will land. */
  slot: number;
  /** Whether the drop moves it. */
  changed: boolean;
};

/**
 * Where a project or group dropped on row `to` of the folded `rows` lands. As
 * in an outline, the rows slide to the spot under the pointer and the level
 * there is the one the row already has, unless only one level fits; moving
 * the pointer sideways by `depthOffset` indent steps picks a shallower or
 * deeper level where several fit (just below a subgroup: in it or after it).
 *
 * - A project dropped on a group header from below goes into that group.
 * - A group never splits a subgroup and never sits among the ungrouped
 *   projects; under the pointer it moves to the nearest spot it can take.
 * - A group with subgroups stays top-level.
 */
export function sidebarDrop(
  rows: readonly SidebarRow[],
  from: number,
  to: number,
  tree: SidebarTree,
  depthOffset: number
): SidebarDrop | null {
  const dragged = rows[from];
  const over = rows[to];
  if (!dragged || dragged.kind === 'task' || !over || over.kind === 'task') return null;
  const depthOf = (row: SidebarRow) => rowDepth(row, tree);
  const others = rows.filter((_, i) => i !== from);
  const rangeAt = (slot: number) => depthRange(others, slot, dragged, tree);

  const wanted = dragged.kind === 'project' && over.kind === 'group' && from > to ? to + 1 : to;
  const slot = nearestSlot(wanted, others.length, to >= from ? 1 : -1, (s) => !!rangeAt(s));
  const range = slot === undefined ? undefined : rangeAt(slot);
  if (slot === undefined || !range) return null;

  const ownDepth = depthOf(dragged);
  const depth = Math.max(range.lo, Math.min(range.hi, ownDepth + depthOffset));
  const place = placementAt(others, slot, depth, depthOf);
  const current = placementAt(others, from, ownDepth, depthOf);
  const changed = place.parentId !== current.parentId || place.index !== current.index;
  return { ...place, depth, slot, changed };
}

/** Level of a row: 0 top level, 1 in a group (or a subgroup header), 2 in a subgroup. */
function rowDepth(row: SidebarRow, tree: SidebarTree): number {
  if (row.kind === 'group') return tree.parentOf(row.groupId) ? 1 : 0;
  const groupId = row.kind === 'project' ? tree.groupOf(row.projectId) : undefined;
  if (!groupId) return 0;
  return tree.parentOf(groupId) ? 2 : 1;
}

/**
 * Levels the dragged row can take when inserted before `others[slot]`, or
 * `null` when it cannot go there at all.
 */
function depthRange(
  others: readonly SidebarRow[],
  slot: number,
  dragged: SidebarRow,
  tree: SidebarTree
): { lo: number; hi: number } | null {
  const prev = others[slot - 1];
  const next = others[slot];
  const depthOf = (row: SidebarRow) => rowDepth(row, tree);
  // Deepest: inside the header just above, or level with the row above.
  let hi = !prev ? 0 : prev.kind === 'group' ? depthOf(prev) + 1 : depthOf(prev);
  let lo: number;
  if (dragged.kind === 'group') {
    // A group never sits among the ungrouped projects.
    if (next?.kind === 'project' && depthOf(next) === 0) return null;
    const canNest = tree.siblings(dragged.groupId).length === 0;
    hi = Math.min(hi, canNest ? 1 : 0);
    lo = next ? depthOf(next) : 0;
  } else {
    // Ungrouped projects come before every group.
    const belowAGroup = others.slice(0, slot).some((row) => row.kind === 'group');
    const nextIsTop = !next || (next.kind === 'group' && depthOf(next) === 0);
    lo = nextIsTop ? (belowAGroup ? 1 : 0) : depthOf(next);
  }
  return lo <= hi ? { lo, hi } : null;
}

/** The valid slot nearest `slot`, trying the direction of the drag first on a tie. */
function nearestSlot(
  slot: number,
  max: number,
  direction: 1 | -1,
  valid: (slot: number) => boolean
): number | undefined {
  for (let distance = 0; distance <= max; distance++) {
    const candidates =
      distance === 0 ? [slot] : [slot + direction * distance, slot - direction * distance];
    const found = candidates.find((s) => s >= 0 && s <= max && valid(s));
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * The parent and position a row inserted before `others[slot]` at `depth` gets:
 * the nearest header one level up, and the rows at `depth` between it and the
 * slot.
 */
function placementAt(
  others: readonly SidebarRow[],
  slot: number,
  depth: number,
  depthOf: (row: SidebarRow) => number
): { parentId: string | null; index: number } {
  let index = 0;
  for (let i = slot - 1; i >= 0; i--) {
    const row = others[i];
    if (!row) continue;
    const rowLevel = depthOf(row);
    if (row.kind === 'group' && rowLevel === depth - 1) return { parentId: row.groupId, index };
    if (rowLevel === depth) index++;
  }
  return { parentId: null, index };
}
