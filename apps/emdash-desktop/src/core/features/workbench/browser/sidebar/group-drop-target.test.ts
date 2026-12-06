import { describe, expect, it } from 'vitest';
import {
  groupDrop,
  projectDropIndex,
  projectPlacementAfterMove,
  type GroupTree,
} from './group-drop-target';
import type { SidebarRow } from './sidebar-store';

// Folded for a project drag: 0 p-ungrouped | 1 [A] | 2 p-a1 | 3 p-a2 | 4 [B] | 5 [C] | 6 p-c
const rows: SidebarRow[] = [
  { kind: 'project', projectId: 'p-ungrouped' },
  { kind: 'group', groupId: 'A' },
  { kind: 'project', projectId: 'p-a1' },
  { kind: 'project', projectId: 'p-a2' },
  { kind: 'group', groupId: 'B' },
  { kind: 'group', groupId: 'C' },
  { kind: 'project', projectId: 'p-c' },
];

/** A tree from `parent` entries; top-level groups map to `undefined`. */
function treeOf(parents: Record<string, string | undefined>): GroupTree {
  const ids = Object.keys(parents);
  return {
    parentOf: (id) => parents[id],
    siblings: (parentId) => ids.filter((id) => (parents[id] ?? null) === parentId),
  };
}

const groupRows = (...ids: string[]): SidebarRow[] =>
  ids.map((id) =>
    id.startsWith('p') ? { kind: 'project', projectId: id } : { kind: 'group', groupId: id }
  );

describe('groupDrop', () => {
  // A dragged group is folded to its header, so it shows no projects or subgroups.
  describe('top-level groups', () => {
    // 0 p | 1 [A] | 2 pa | 3 [B] | 4 [C] | 5 pc
    const list = groupRows('p', 'A', 'pa', 'B', 'C', 'pc');
    const flat = treeOf({ A: undefined, B: undefined, C: undefined });

    it('takes the place of the header it is dropped on', () => {
      expect(groupDrop(list, 4, 3, flat)).toEqual({ parentId: null, index: 1, slot: 3 });
      expect(groupDrop(list, 3, 4, flat)).toEqual({ parentId: null, index: 2, slot: 5 });
    });

    it('goes into a group after its projects when dropped on one of them', () => {
      expect(groupDrop(list, 4, 2, flat)).toEqual({ parentId: 'A', index: 0, slot: 3 });
    });

    it('becomes the first group when dropped on an ungrouped project', () => {
      expect(groupDrop(list, 3, 0, flat)).toEqual({ parentId: null, index: 0, slot: 1 });
    });

    it('keeps a group with subgroups at the top level, right after the group', () => {
      const withSub = treeOf({ A: undefined, B: undefined, C: undefined, c1: 'C' });
      expect(groupDrop(list, 4, 2, withSub)).toEqual({ parentId: null, index: 1, slot: 3 });
    });

    it('returns null when nothing changes', () => {
      expect(groupDrop(list, 3, 3, flat)).toBeNull();
      const withSubB = treeOf({ A: undefined, B: undefined, C: undefined, b1: 'B' });
      expect(groupDrop(list, 3, 2, withSubB)).toBeNull();
    });
  });

  describe('subgroups', () => {
    // 0 [A] | 1 [a1] | 2 [a2] | 3 pa2 | 4 [B] | 5 pb
    const list = groupRows('A', 'a1', 'a2', 'pa2', 'B', 'pb');
    const tree = treeOf({ A: undefined, a1: 'A', a2: 'A', B: undefined });

    it('reorders within its group, including to the end after the last subgroup', () => {
      expect(groupDrop(list, 1, 2, tree)).toEqual({ parentId: 'A', index: 1, slot: 3 });
      expect(groupDrop(list, 1, 3, tree)).toEqual({ parentId: 'A', index: 1, slot: 3 });
      expect(groupDrop(list, 2, 1, tree)).toEqual({ parentId: 'A', index: 0, slot: 1 });
    });

    it("moves into another group when dropped on that group's projects", () => {
      expect(groupDrop(list, 1, 5, tree)).toEqual({ parentId: 'B', index: 0, slot: 5 });
    });

    it('becomes top-level when dropped on a top-level header', () => {
      expect(groupDrop(list, 1, 4, tree)).toEqual({ parentId: null, index: 2, slot: 5 });
      expect(groupDrop(list, 2, 0, tree)).toEqual({ parentId: null, index: 0, slot: 0 });
    });

    it('becomes the first group when dropped on an ungrouped project', () => {
      const withUngrouped = groupRows('p', 'A', 'a1', 'B');
      const t = treeOf({ A: undefined, a1: 'A', B: undefined });
      expect(groupDrop(withUngrouped, 2, 0, t)).toEqual({ parentId: null, index: 0, slot: 1 });
    });
  });
});

describe('projectPlacementAfterMove', () => {
  it('reorders within a group', () => {
    expect(projectPlacementAfterMove(rows, 2, 3)).toEqual({ groupId: 'A', index: 1 });
  });

  it('moves into the group under the header it lands below', () => {
    expect(projectPlacementAfterMove(rows, 0, 1)).toEqual({ groupId: 'A', index: 0 });
    expect(projectPlacementAfterMove(rows, 2, 4)).toEqual({ groupId: 'B', index: 0 });
  });

  it('moves into a following group after its projects', () => {
    expect(projectPlacementAfterMove(rows, 0, 6)).toEqual({ groupId: 'C', index: 1 });
  });

  it('ungroups when moved above the first group header (raw list move)', () => {
    expect(projectPlacementAfterMove(rows, 3, 1)).toEqual({ groupId: null, index: 1 });
    expect(projectPlacementAfterMove(rows, 6, 0)).toEqual({ groupId: null, index: 0 });
  });

  it('ignores moves of anything but a project', () => {
    expect(projectPlacementAfterMove(rows, 1, 0)).toBeNull();
  });
});

describe('projectDropIndex', () => {
  const place = (from: number, to: number) =>
    projectPlacementAfterMove(rows, from, projectDropIndex(rows, from, to));

  it('drops into a group whose header is reached from below', () => {
    expect(place(6, 4)).toEqual({ groupId: 'B', index: 0 });
    expect(place(6, 1)).toEqual({ groupId: 'A', index: 0 });
    expect(place(3, 1)).toEqual({ groupId: 'A', index: 0 });
  });

  it('drops into a group whose header is reached from above', () => {
    expect(place(0, 5)).toEqual({ groupId: 'C', index: 0 });
  });

  it('leaves project targets alone', () => {
    expect(projectDropIndex(rows, 6, 0)).toBe(0);
    expect(place(6, 0)).toEqual({ groupId: null, index: 0 });
  });
});
