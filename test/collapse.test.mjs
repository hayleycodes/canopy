import { test } from "node:test";
import assert from "node:assert/strict";
import { collapseChains, foldAbove } from "../src/collapse.js";

// summary → a → b → c → d → e, with e forking into f and g.
const tree = [
  { id: "summary-a", parentId: null, kind: "summary", rootId: "a" },
  { id: "a", parentId: "summary-a" },
  { id: "b", parentId: "a" },
  { id: "c", parentId: "b" },
  { id: "d", parentId: "c" },
  { id: "e", parentId: "d" },
  { id: "f", parentId: "e" },
  { id: "g", parentId: "e" },
];
const ids = (nodes) => nodes.map((n) => n.id).sort();
// Fold these anchors as the app does: snapshot what each covers right now.
const fold = (graph, ...anchorIds) => {
  const { anchors } = collapseChains(graph, new Map());
  return new Map(anchorIds.map((id) => [id, new Set(anchors.get(id).ids)]));
};

test("nothing folded draws the tree as-is but reports every anchor", () => {
  const { nodes, anchors } = collapseChains(tree, new Map());
  assert.deepEqual(ids(nodes), ids(tree));
  // a and b have ≥2 foldable turns below (c only has d); only a is a top anchor.
  assert.deepEqual([...anchors.keys()], ["a", "b"]);
  assert.deepEqual(
    [...anchors].filter(([, v]) => v.top).map(([k]) => k),
    ["a"]
  );
});

test("folding a node hides the single-child run beneath it", () => {
  const { nodes } = collapseChains(tree, fold(tree, "a"));
  assert.deepEqual(ids(nodes), ["a", "chain-b", "e", "f", "g", "summary-a"]);
  const chain = nodes.find((n) => n.id === "chain-b");
  assert.equal(chain.parentId, "a");
  assert.equal(chain.anchorId, "a");
  assert.equal(chain.count, 3); // b, c, d
  assert.equal(nodes.find((n) => n.id === "e").parentId, "chain-b");
});

test("folding mid-chain keeps the anchor and folds only below it", () => {
  const { nodes } = collapseChains(tree, fold(tree, "b"));
  assert.deepEqual(ids(nodes), ["a", "b", "chain-c", "e", "f", "g", "summary-a"]);
});

test("an ancestor's fold swallows a nested one", () => {
  const { nodes } = collapseChains(tree, fold(tree, "a", "b"));
  assert.deepEqual(ids(nodes), ["a", "chain-b", "e", "f", "g", "summary-a"]);
});

test("a kept node splits the run, and a lone leftover doesn't fold", () => {
  const { nodes } = collapseChains(tree, fold(tree, "a"), new Set(["c"]));
  // b alone (run of 1) stays; d alone stays — nothing folds.
  assert.deepEqual(ids(nodes), ids(tree));
});

test("turns that arrive after folding stay visible", () => {
  // summary → a → b → c → d (leaf), folded at a; then the user replies at d.
  const before = tree.slice(0, 5);
  const folded = fold(before, "a");
  assert.deepEqual(ids(collapseChains(before, folded).nodes), ["a", "chain-b", "d", "summary-a"]);
  const after = [...before, { id: "x", parentId: "d" }, { id: "y", parentId: "x" }];
  // d now has a child, so it's foldable — but it wasn't covered by the fold.
  assert.deepEqual(ids(collapseChains(after, folded).nodes), ["a", "chain-b", "d", "summary-a", "x", "y"]);
});

test("a short tree has no anchors", () => {
  const short = tree.slice(0, 3); // summary → a → b
  assert.equal(collapseChains(short, new Map()).anchors.size, 0);
});

// --- foldAbove: the fold a compact node wants (its history, not its children) ---

test("foldAbove hides the node and everything above it, anchored on the first turn", () => {
  // Compact at e: a stays (it anchors), b/c/d/e fold into one card.
  const got = foldAbove(tree, "e");
  assert.equal(got.anchorId, "a");
  assert.deepEqual([...got.ids].sort(), ["b", "c", "d", "e"]);
});

test("the fold lands in two stages, as the compact turn actually arrives", () => {
  // The real shape: a linear thread whose last turn (e) is the leaf you compact.
  const thread = [
    { id: "summary-a", parentId: null, kind: "summary", rootId: "a" },
    { id: "a", parentId: "summary-a" },
    { id: "b", parentId: "a" },
    { id: "c", parentId: "b" },
    { id: "d", parentId: "c" },
    { id: "e", parentId: "d" },
  ];
  const got = foldAbove(thread, "e");
  assert.equal(got.anchorId, "a");
  assert.deepEqual([...got.ids].sort(), ["b", "c", "d", "e"]);
  const folded = new Map([[got.anchorId, new Set(got.ids)]]);

  // Stage 1 — folded the instant the button is clicked. e is still a leaf, and a
  // leaf is never foldable, so it stays on screen with b..d folded beneath a.
  // That's what the streaming compact card hangs under while the turn runs.
  const live = collapseChains(thread, folded);
  assert.deepEqual(ids(live.nodes), ["a", "chain-b", "e", "summary-a"].sort());
  assert.equal(live.nodes.find((n) => n.id === "chain-b").count, 3);

  // Stage 2 — the compact node lands under e. e now has exactly one child, so it
  // joins the run it was always meant to be in, and the compact node re-hangs on
  // the folded card: summary → a → ⋮4 turns → Compacted.
  const landed = collapseChains([...thread, { id: "z", parentId: "e", kind: "compact" }], folded);
  assert.deepEqual(ids(landed.nodes), ["a", "chain-b", "summary-a", "z"].sort());
  assert.equal(landed.nodes.find((n) => n.id === "chain-b").count, 4);
  assert.equal(landed.nodes.find((n) => n.id === "z").parentId, "chain-b");
});

test("foldAbove declines when there's too little history to be worth folding", () => {
  // b's only ancestor is the anchor a, so there's no run of ≥2 to hide.
  assert.equal(foldAbove(tree, "b"), null);
  // a is the first turn under the header — nothing above it at all.
  assert.equal(foldAbove(tree, "a"), null);
});

test("foldAbove stops at a fork, so a branch is never hidden", () => {
  // summary → a → b → c, where b also has a second child x.
  const forked = [
    { id: "summary-a", parentId: null, kind: "summary", rootId: "a" },
    { id: "a", parentId: "summary-a" },
    { id: "b", parentId: "a" },
    { id: "x", parentId: "b" },
    { id: "c", parentId: "b" },
    { id: "d", parentId: "c" },
  ];
  const got = foldAbove(forked, "d");
  // The walk still names them, but b is a fork point and so isn't foldable —
  // collapseChains stops the run there and b stays on screen with both children.
  const { nodes } = collapseChains(forked, new Map([[got.anchorId, new Set(got.ids)]]));
  assert.ok(nodes.some((n) => n.id === "b"), "the fork point stays visible");
  assert.ok(nodes.some((n) => n.id === "x"), "the other branch stays visible");
});
