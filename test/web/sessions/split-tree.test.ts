import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error: browser module without types.
import * as panes from "../../../web/sessions/panes/split-tree.js";
// @ts-expect-error: browser module without types.
import * as targets from "../../../web/sessions/target.js";

type Shape = { id: string } & (
    | { kind: "leaf"; active: number }
    | { kind: "split"; a: Shape; b: Shape; axis: string; ratio: number }
);
const layout = (...ids: number[]) => panes.parseLayout(null, ids);
const shape = (node: Shape): string =>
    node.kind === "leaf"
        ? String(node.active)
        : `${node.axis}@${node.ratio}(${shape(node.a)},${shape(node.b)})`;
const nodeIds = (node: Shape): string[] =>
    node.kind === "leaf" ? [node.id] : [node.id, ...nodeIds(node.a), ...nodeIds(node.b)];

for (const [ids, expected] of [
    [[1], "1"],
    [[1, 2], "row@0.5(1,2)"],
    [[1, 2, 3], "col@0.5(row@0.5(1,2),3)"],
    [[1, 2, 3, 4], "col@0.5(row@0.5(1,2),row@0.5(3,4))"],
] as const) {
    test(`v1 migration: ${ids.length} panes`, () => {
        assert.equal(shape(layout(...ids)), expected);
    });
}

test("round-trips an open layout without overwriting v1 with inactive tabs", () => {
    const root = panes.addTabToLeaf(layout(1, 2), "p1", 3);
    const wire = JSON.parse(JSON.stringify(panes.serializeLayout(root)));

    assert.equal(wire.version, 2);
    assert.deepEqual(panes.parseLayout(wire, [9]), root);
    assert.deepEqual(panes.toV1Ids(root), [3, 2]);
    assert.equal(panes.serializeLayout(null), null);
});

test("shared threads move between tabs and panes, leaving only numeric sessions in v1", () => {
    const group = "group:team-1";
    const root = panes.addTabToLeaf(layout(1, 2), "p1", group);

    assert.deepEqual(root.a.tabs, [1, group]);
    const split = panes.splitLeaf(root, "p2", "bottom", group).root;
    const saved = panes.serializeLayout(split);
    const restored = panes.parseLayout(JSON.parse(JSON.stringify(saved)), null);

    assert.deepEqual(
        panes.collectLeaves(restored).map((leaf: Shape & { tabs: unknown[] }) => leaf.tabs),
        [[1], [2], [group]],
    );
    assert.deepEqual(panes.toV1Ids(restored), [1, 2]);
    const moved = panes.addTabToLeaf(restored, "p2", group);

    assert.deepEqual(panes.closeTab(moved, "p2", group).root, layout(1, 2));

    for (const bad of ["group:", "group:a/b", "group:../", "group:" + "x".repeat(65), "1"]) {
        assert.equal(panes.makeLeaf(bad), null);
    }
});

test("target helpers discriminate sessions, groups, and extension pages and reject malformed page targets", () => {
    const page = targets.pageTarget("nadi-apps", "apps");

    assert.equal(page, "page:nadi-apps:apps");
    assert.deepEqual(targets.parsePageTarget(page), { module: "nadi-apps", id: "apps" });
    assert.equal(targets.isPageTarget(page), true);
    assert.equal(targets.isGroupTarget(page), false);
    assert.equal(targets.isSessionTarget(page), false);
    assert.equal(targets.validTarget(page), true);

    assert.equal(targets.isSessionTarget(42), true);
    assert.equal(targets.isPageTarget(42), false);
    assert.equal(targets.isGroupTarget("group:team-1"), true);
    assert.equal(targets.isPageTarget("group:team-1"), false);
    assert.equal(
        targets.routeTarget({ conversationId: 5, groupTarget: null, pageTarget: page }),
        page,
    );
    assert.equal(
        targets.pendingTarget(page, { me: { role: "owner" }, sessionsLoaded: false }),
        false,
    );

    for (const bad of [
        "page:",
        "page:nadi-apps",
        "page:nadi-apps:",
        "page::apps",
        "page:nadi-apps:a:b",
        "page:../x:apps",
        "page:nadi-apps:a/b",
        `page:${"x".repeat(65)}:apps`,
        `page:nadi-apps:${"y".repeat(65)}`,
    ]) {
        assert.equal(targets.isPageTarget(bad), false, bad);
        assert.equal(targets.validTarget(bad), false, bad);
        assert.equal(panes.makeLeaf(bad), null, bad);
    }

    assert.equal(targets.pageTarget("bad/mod", "apps"), null);
    assert.equal(targets.pageTarget("nadi-apps", ""), null);
    assert.deepEqual(targets.queryPageTarget("?page=nadi-apps:apps"), {
        module: "nadi-apps",
        id: "apps",
    });
    assert.equal(targets.queryPageTarget("?ext=nadi-apps&page=apps"), null);
    assert.equal(targets.queryPageTarget("?page=bad/x"), null);
});

test("extension page targets split, tab, focus, round-trip persistence, and close without affecting groups", () => {
    const page = targets.pageTarget("nadi-apps", "apps");
    const group = "group:team-1";
    const split = panes.splitLeaf(layout(1), "p1", "right", page);

    assert.equal(split.changed, true);
    const withGroup = panes.splitLeaf(split.root, "p1", "bottom", group).root;
    const saved = panes.serializeLayout(withGroup);
    const restored = panes.parseLayout(JSON.parse(JSON.stringify(saved)), null);

    assert.deepEqual(
        panes.collectLeaves(restored).map((leaf: Shape & { tabs: unknown[] }) => leaf.tabs),
        [[1], [group], [page]],
    );
    assert.deepEqual(panes.toV1Ids(restored), [1]);

    const tabbed = panes.addTabToLeaf(restored, "p1", page);
    const activated = panes.activateTab(tabbed, "p1", page);

    assert.equal(panes.findLeaf(activated, "p1").active, page);
    const closed = panes.closeTab(activated, "p1", page);

    assert.equal(closed.nextActiveSessionId, 1);
    assert.deepEqual(
        panes.collectLeaves(closed.root).map((leaf: Shape & { tabs: unknown[] }) => leaf.tabs),
        [[1], [group]],
    );
});

test("sanitizes corrupt v2 tabs and node IDs, clamps ratios, collapses empty leaves and caps panes", () => {
    const dirtyLeaf = (...tabs: unknown[]) => ({ kind: "leaf", id: "p1", tabs, active: 99 });
    const branch = (a: unknown, b: unknown, ratio: number) => ({
        kind: "split",
        id: "p1",
        axis: "row",
        ratio,
        a,
        b,
    });
    const first = branch(dirtyLeaf(1, 0, 2, 2, 2.5, "3", Infinity), dirtyLeaf(2), 0);
    const left = branch(first, dirtyLeaf(2, 3), -1);
    const right = branch(dirtyLeaf(4), branch(dirtyLeaf(5), dirtyLeaf(6), NaN), 2);
    const root = panes.parseLayout({ version: 2, root: branch(left, right, 0.5) }, [9]);
    const ids = nodeIds(root);

    assert.equal(shape(root), "row@0.5(row@0.2(1,3),row@0.8(4,5))");
    assert.deepEqual(panes.findLeafBySession(root, 1).tabs, [1, 2]);
    assert.equal(new Set(ids).size, ids.length);
});

test("unusable v2 falls back to valid unique v1 IDs or null", () => {
    const bad = { version: 2, root: { kind: "leaf", tabs: "corrupt" } };

    assert.deepEqual(panes.toV1Ids(panes.parseLayout(bad, [1, 1, 2, 3, 4, 5])), [1, 2, 3, 4]);
    assert.equal(panes.parseLayout(bad, [1, -2]), null);
    assert.equal(panes.parseLayout("bad", {}), null);
});

for (const [edge, expected] of [
    ["left", "row@0.5(2,1)"],
    ["right", "row@0.5(1,2)"],
    ["top", "col@0.5(2,1)"],
    ["bottom", "col@0.5(1,2)"],
]) {
    test(`split on the ${edge}`, () => {
        const original = Object.freeze(panes.makeLeaf(1));
        const result = panes.splitLeaf(original, original.id, edge, 2);

        assert.equal(shape(result.root), expected);
        assert.equal(result.changed, true);
        assert.equal(result.limitReached, false);
        assert.equal(panes.findLeaf(result.root, result.leafId).active, 2);
        assert.ok(!nodeIds(result.root).includes(panes.makeLeaf(3, result.root).id));
    });
}

test("at four panes, only a move that collapses the source can split another pane", () => {
    const root = layout(1, 2, 3, 4);
    const withTabs = panes.addTabToLeaf(root, "p2", 5);
    const refused = { root: withTabs, changed: false, limitReached: true };

    assert.deepEqual(panes.splitLeaf(withTabs, "p1", "right", 6), refused);
    assert.deepEqual(panes.splitLeaf(withTabs, "p1", "right", 5), refused);
    assert.deepEqual(panes.splitLeaf(root, "p1", "right", 1), {
        root,
        changed: false,
        limitReached: false,
    });
    const moved = panes.splitLeaf(withTabs, "p2", "bottom", 1);

    assert.equal(moved.changed, true);
    assert.equal(panes.countLeaves(moved.root), 4);
    assert.deepEqual(panes.toV1Ids(moved.root), [5, 1, 3, 4]);
    assert.deepEqual(panes.toV1Ids(withTabs), [1, 5, 3, 4]);
});

test("splitting an existing tab out of its own leaf does not duplicate it", () => {
    const root = panes.addTabToLeaf(layout(1), "p1", 2);
    const moved = panes.splitLeaf(root, "p1", "right", 2);

    assert.deepEqual(panes.findLeaf(moved.root, "p1").tabs, [1]);
    assert.equal(panes.findLeaf(moved.root, moved.leafId).active, 2);
});

test("moving and reordering a tab inserts it once and closes an emptied source pane", () => {
    const root = panes.addTabToLeaf(layout(1, 2), "p2", 3);
    const moved = panes.addTabToLeaf(root, "p2", 1, 1);
    const reordered = panes.addTabToLeaf(moved, "p2", 1, Infinity);

    assert.equal(moved.kind, "leaf");
    assert.deepEqual(moved.tabs, [2, 1, 3]);
    assert.deepEqual(reordered.tabs, [2, 3, 1]);
    assert.equal(reordered.active, 1);
});

test("center drops swap whole tab sets, activate locally, and append or explicitly replace new tabs", () => {
    const root = panes.addTabToLeaf(layout(1, 2), "p1", 3);
    const swapped = panes.swapOrReplaceLeaf(root, "p2", 1);
    const activated = panes.swapOrReplaceLeaf(swapped, "p2", 1);
    const appended = panes.swapOrReplaceLeaf(activated, "p2", 4);
    const replaced = panes.swapOrReplaceLeaf(appended, "p2", 5, { replace: true });

    assert.deepEqual(swapped.a.tabs, [2]);
    assert.deepEqual(swapped.b.tabs, [1, 3]);
    assert.deepEqual(panes.toV1Ids(swapped), [2, 3]);
    assert.equal(activated.b.active, 1);
    assert.deepEqual(appended.b.tabs, [1, 3, 4]);
    assert.deepEqual(replaced.b.tabs, [1, 3, 5]);
    assert.equal(replaced.b.active, 5);
});

test("closing chooses a neighboring tab, then a neighboring pane, then null", () => {
    const root = panes.addTabToLeaf(layout(1, 2), "p1", 3, 0);
    const tab = panes.closeTab(root, "p1", 3);
    const pane = panes.closeTab(tab.root, "p1", 1);

    assert.equal(tab.nextActiveSessionId, 1);
    assert.equal(pane.root.kind, "leaf");
    assert.equal(pane.nextActiveSessionId, 2);
    assert.deepEqual(panes.closeLeaf(pane.root, "p2"), { root: null, nextActiveSessionId: null });
});

test("resize clamps the selected split without changing the original tree", () => {
    const root = layout(1, 2, 3);
    const resized = panes.resizeSplit(root, root.a.id, 0);

    assert.equal(shape(resized), "col@0.5(row@0.2(1,2),3)");
    assert.equal(root.a.ratio, 0.5);
    assert.equal(panes.resizeSplit(resized, root.id, 1).ratio, 0.8);
});

test("reconcile prunes missing sessions and follows existing, last-active, then first-active slots", () => {
    const root = panes.addTabToLeaf(layout(1, 2, 3), "p2", 4);
    const isAvailable = (id: number) => id !== 3;
    const current = panes.reconcileTree(root, {
        isAvailable,
        activeSessionId: 2,
        lastActiveSessionId: 4,
    });
    const last = panes.reconcileTree(current, {
        isAvailable,
        activeSessionId: 5,
        lastActiveSessionId: 4,
    });
    const first = panes.reconcileTree(last, {
        isAvailable,
        activeSessionId: 6,
        lastActiveSessionId: 3,
    });

    assert.equal(shape(current), "row@0.5(1,2)");
    assert.deepEqual(last.b.tabs, [2, 5]);
    assert.deepEqual(panes.toV1Ids(first), [6, 5]);
    assert.equal(
        panes.reconcileTree(first, { isAvailable: (id: number) => id === 9, activeSessionId: 9 }),
        null,
    );
});
