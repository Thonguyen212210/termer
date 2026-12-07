// Split-tree layout, tmux style. A node is either a leaf { pane: id } or a split
// { dir: 'row' | 'col', children: [node], sizes: [fraction] } whose sizes sum to 1.
'use strict';

const Layout = (() => {
  const isLeaf = (n) => n && n.pane !== undefined;

  function leaves(n, out = []) {
    if (!n) return out;
    if (isLeaf(n)) out.push(n.pane);
    else n.children.forEach((c) => leaves(c, out));
    return out;
  }

  // Collapses single-child splits, merges same-direction nesting, renormalizes sizes.
  function normalize(n) {
    if (!n || isLeaf(n)) return n;
    let children = [];
    let sizes = [];
    n.children.forEach((c, i) => {
      const nc = normalize(c);
      if (!nc) return;
      const size = n.sizes?.[i] ?? 1 / n.children.length;
      if (!isLeaf(nc) && nc.dir === n.dir) {
        nc.children.forEach((cc, j) => {
          children.push(cc);
          sizes.push(size * nc.sizes[j]);
        });
      } else {
        children.push(nc);
        sizes.push(size);
      }
    });
    if (!children.length) return null;
    if (children.length === 1) return children[0];
    const total = sizes.reduce((a, b) => a + b, 0) || 1;
    return { dir: n.dir, children, sizes: sizes.map((s) => s / total) };
  }

  function remove(n, id) {
    if (!n) return null;
    if (isLeaf(n)) return n.pane === id ? null : n;
    return normalize({ dir: n.dir, ...dropNulls(n.children.map((c) => remove(c, id)), n.sizes) });
  }

  function dropNulls(children, sizes) {
    const out = { children: [], sizes: [] };
    children.forEach((c, i) => {
      if (c) {
        out.children.push(c);
        out.sizes.push(sizes[i]);
      }
    });
    return out;
  }

  // Places newId beside targetId. side: left | right | top | bottom.
  function insert(n, targetId, newId, side) {
    const leaf = { pane: newId };
    if (!n) return leaf;
    const dir = side === 'left' || side === 'right' ? 'row' : 'col';
    const before = side === 'left' || side === 'top';
    const walk = (node) => {
      if (isLeaf(node)) {
        if (node.pane !== targetId) return node;
        return { dir, children: before ? [leaf, node] : [node, leaf], sizes: [0.5, 0.5] };
      }
      const i = node.children.findIndex((c) => isLeaf(c) && c.pane === targetId);
      if (i >= 0 && node.dir === dir) {
        // Same direction: become a sibling and take half of the target's share.
        const children = [...node.children];
        const sizes = [...node.sizes];
        const half = sizes[i] / 2;
        sizes[i] = half;
        children.splice(before ? i : i + 1, 0, leaf);
        sizes.splice(before ? i : i + 1, 0, half);
        return { dir, children, sizes };
      }
      return { ...node, children: node.children.map(walk) };
    };
    const out = leaves(n).includes(targetId) ? walk(n) : { dir: 'row', children: [n, leaf], sizes: [0.6, 0.4] };
    return normalize(out);
  }

  function swap(n, a, b) {
    if (!n) return n;
    if (isLeaf(n)) return n.pane === a ? { pane: b } : n.pane === b ? { pane: a } : n;
    return { ...n, children: n.children.map((c) => swap(c, a, b)) };
  }

  // Splits ids into a balanced grid (rows of columns).
  function grid(ids) {
    if (!ids.length) return null;
    const cols = Math.ceil(Math.sqrt(ids.length));
    const rows = [];
    for (let i = 0; i < ids.length; i += cols) rows.push(ids.slice(i, i + cols));
    return normalize({
      dir: 'col',
      sizes: rows.map(() => 1 / rows.length),
      children: rows.map((r) => ({ dir: 'row', sizes: r.map(() => 1 / r.length), children: r.map((id) => ({ pane: id })) })),
    });
  }

  const line = (dir, ids) => (ids.length ? normalize({ dir, sizes: ids.map(() => 1 / ids.length), children: ids.map((id) => ({ pane: id })) }) : null);

  function preset(name, panes) {
    const ids = panes.map((p) => p.id);
    if (name === 'grid') return grid(ids);
    if (name === 'columns') return line('row', ids);
    if (name === 'rows') return line('col', ids);
    // focus: main agents stacked on the left, subagents stacked (or gridded) on the right
    const mains = panes.filter((p) => p.role === 'main').map((p) => p.id);
    const subs = panes.filter((p) => p.role !== 'main').map((p) => p.id);
    if (!mains.length || !subs.length) return grid(ids);
    const right = subs.length <= 4 ? line('col', subs) : grid(subs);
    return normalize({ dir: 'row', sizes: [0.6, 0.4], children: [line('col', mains), right] });
  }

  return { isLeaf, leaves, normalize, remove, insert, swap, preset };
})();
