import { describe, expect, it } from 'vitest';
import { sidebarDrop, type SidebarTree } from './group-drop-target';
import type { SidebarRow } from './sidebar-store';

// pu is ungrouped; group A holds pa1, subgroup s (with ps) and pa2, in that
// order; group B holds pb.
const parents: Record<string, string | undefined> = { A: undefined, s: 'A', B: undefined };
const projectGroups: Record<string, string | undefined> = {
  pu: undefined,
  pa1: 'A',
  ps: 's',
  pa2: 'A',
  pb: 'B',
};

function treeOf(
  groupParents: Record<string, string | undefined> = parents,
  groupOfProject: Record<string, string | undefined> = projectGroups
): SidebarTree {
  const ids = Object.keys(groupParents);
  return {
    parentOf: (id) => groupParents[id],
    siblings: (parentId) => ids.filter((id) => (groupParents[id] ?? null) === parentId),
    groupOf: (projectId) => groupOfProject[projectId],
  };
}

const rowsOf = (...ids: string[]): SidebarRow[] =>
  ids.map((id) =>
    id.startsWith('p') ? { kind: 'project', projectId: id } : { kind: 'group', groupId: id }
  );

describe('sidebarDrop: projects', () => {
  // Folded for a project drag: 0 pu | 1 [A] | 2 pa1 | 3 [s] | 4 ps | 5 pa2 | 6 [B] | 7 pb
  const rows = rowsOf('pu', 'A', 'pa1', 's', 'ps', 'pa2', 'B', 'pb');
  const tree = treeOf();

  it('goes into a subgroup when dropped among its projects', () => {
    expect(sidebarDrop(rows, 5, 4, tree, 0)).toEqual({
      parentId: 's',
      index: 0,
      depth: 2,
      slot: 4,
      changed: true,
    });
  });

  it('keeps its level just below a subgroup, and moves in when dragged right', () => {
    // pa1 dragged down onto ps: it can stay in A (after s) or join s.
    expect(sidebarDrop(rows, 2, 4, tree, 0)).toMatchObject({ parentId: 'A', index: 1, depth: 1 });
    expect(sidebarDrop(rows, 2, 4, tree, 1)).toMatchObject({ parentId: 's', index: 1, depth: 2 });
  });

  it('goes into a group whose header it is dropped on, from either side', () => {
    expect(sidebarDrop(rows, 0, 6, tree, 0)).toMatchObject({ parentId: 'B', index: 0, slot: 6 });
    expect(sidebarDrop(rows, 7, 1, tree, 0)).toMatchObject({ parentId: 'A', index: 0, slot: 2 });
  });

  it('becomes ungrouped above the first group and stays grouped at the end', () => {
    expect(sidebarDrop(rows, 2, 0, tree, -1)).toMatchObject({ parentId: null, index: 0 });
    expect(sidebarDrop(rows, 2, 7, tree, -1)).toMatchObject({ parentId: 'B', index: 1, depth: 1 });
  });

  it('reports a drop in its own place as unchanged', () => {
    expect(sidebarDrop(rows, 5, 5, tree, 0)).toMatchObject({ changed: false, slot: 5 });
  });
});

describe('sidebarDrop: groups', () => {
  // s dragged, folded to its header: 0 pu | 1 [A] | 2 pa1 | 3 [s] | 4 pa2 | 5 [B] | 6 pb
  const rows = rowsOf('pu', 'A', 'pa1', 's', 'pa2', 'B', 'pb');
  const tree = treeOf();

  it('moves between projects of its group', () => {
    expect(sidebarDrop(rows, 3, 4, tree, 0)).toEqual({
      parentId: 'A',
      index: 2,
      depth: 1,
      slot: 4,
      changed: true,
    });
    expect(sidebarDrop(rows, 3, 2, tree, 0)).toMatchObject({ parentId: 'A', index: 0, slot: 2 });
  });

  it('becomes top-level when dragged left where both levels fit', () => {
    expect(sidebarDrop(rows, 3, 4, tree, -1)).toMatchObject({
      parentId: null,
      index: 2,
      depth: 0,
      slot: 4,
    });
  });

  it('goes into another group among its projects', () => {
    expect(sidebarDrop(rows, 3, 6, tree, 0)).toMatchObject({ parentId: 'B', index: 1, slot: 6 });
  });

  it('never sits among the ungrouped projects: it becomes the first group', () => {
    expect(sidebarDrop(rows, 3, 0, tree, 0)).toMatchObject({
      parentId: null,
      index: 1,
      depth: 0,
      slot: 1,
    });
  });

  it('never splits a subgroup', () => {
    // g dragged up over ps, inside subgroup s: it goes to the nearest spot
    // outside s, upward first.
    const t = treeOf({ A: undefined, s: 'A', g: undefined, B: undefined });
    const folded = rowsOf('A', 's', 'ps', 'g', 'B');
    expect(sidebarDrop(folded, 3, 2, t, 0)).toMatchObject({ parentId: 'A', index: 0, slot: 1 });
  });

  it('keeps a group with subgroups at the top level', () => {
    // A dragged with its subgroup s, folded: 0 pu | 1 [A] | 2 [B] | 3 pb
    const folded = rowsOf('pu', 'A', 'B', 'pb');
    expect(sidebarDrop(folded, 1, 3, tree, 1)).toMatchObject({
      parentId: null,
      index: 2,
      depth: 0,
      slot: 3,
    });
  });
});
