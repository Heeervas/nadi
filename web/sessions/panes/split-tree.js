import { isSessionTarget, validTarget } from "../target.js";

export const MAX_PANES = 4;
export const MIN_RATIO = 0.2;
export const MAX_RATIO = 0.8;
export const KEY_V1 = "nadi.panes.v1";
export const KEY_V2 = "nadi.panes.v2";

const validRatio = (ratio) => typeof ratio === "number" && !Number.isNaN(ratio);
const clampRatio = (ratio) => Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio));
const leaf = (id, active) => ({ kind: "leaf", id, tabs: [active], active });
const split = (id, axis, a, b, ratio = 0.5) => ({ kind: "split", id, axis, ratio, a, b });
const nodeIds = (root) => (root ? [root.id, ...nodeIds(root.a), ...nodeIds(root.b)] : []);

function reserveId(used, id) {
    let candidate = typeof id === "string" && id ? id : "p1";

    for (let n = 1; used.has(candidate); n++) {
        candidate = `p${n}`;
    }

    used.add(candidate);

    return candidate;
}

export const makeLeaf = (sessionId, existingRoot = null) =>
    validTarget(sessionId) ? leaf(reserveId(new Set(nodeIds(existingRoot))), sessionId) : null;

export const collectLeaves = (root) =>
    root?.kind === "split" ? [root.a, root.b].flatMap(collectLeaves) : [root].filter(Boolean);
export const countLeaves = (root) => collectLeaves(root).length;
export const findLeaf = (root, leafId) =>
    collectLeaves(root).find(({ id }) => id === leafId) ?? null;
export const findLeafBySession = (root, sessionId) =>
    collectLeaves(root).find(({ tabs }) => tabs.includes(sessionId)) ?? null;

// Rewrite bottom-up: empty branches collapse and untouched subtrees retain identity.
function rewrite(root, visit) {
    if (root?.kind !== "split") {
        return root == null ? null : visit(root);
    }

    const a = rewrite(root.a, visit);
    const b = rewrite(root.b, visit);
    const branch = a === root.a && b === root.b ? root : { ...root, a, b };

    return a && b ? visit(branch) : (a ?? b);
}

const edit = (root, id, update) => rewrite(root, (node) => (node.id === id ? update(node) : node));
const withTabs = (node, tabs, active) => (tabs.length ? { ...node, tabs, active } : null);
const closeResult = (root, nextActiveSessionId = null) => ({ root, nextActiveSessionId });
const replaceTab = (node, id, old = node.active) =>
    withTabs(node, node.tabs.toSpliced(node.tabs.indexOf(old), 1, id), id);

export function closeLeaf(root, leafId) {
    const leaves = collectLeaves(root);
    const index = leaves.findIndex(({ id }) => id === leafId);

    const neighbor = leaves[index + 1] ?? leaves[index - 1];
    const next = index < 0 ? root : edit(root, leafId, () => null);

    return closeResult(next, index < 0 ? null : neighbor?.active);
}

export function closeTab(root, leafId, sessionId) {
    const target = findLeaf(root, leafId);
    const index = target?.tabs.indexOf(sessionId) ?? -1;

    if (index < 0) {
        return closeResult(root, target?.active);
    }

    if (target.tabs.length === 1) {
        return closeLeaf(root, leafId);
    }

    const tabs = target.tabs.toSpliced(index, 1);
    const active = tabs.includes(target.active) ? target.active : (tabs[index] ?? tabs.at(-1));
    const next = edit(root, leafId, () => withTabs(target, tabs, active));

    return closeResult(next, active);
}

const edgeAxes = { left: "row", right: "row", top: "col", bottom: "col" };

export function splitLeaf(root, targetLeafId, edge, sessionId) {
    const axis = Object.hasOwn(edgeAxes, edge) ? edgeAxes[edge] : null;
    const target = findLeaf(root, targetLeafId);
    const source = findLeafBySession(root, sessionId);
    const loneTab = source === target && target?.tabs.length === 1;
    const unchanged = { root, changed: false, limitReached: false };

    if (!axis || !target || !validTarget(sessionId) || loneTab) {
        return unchanged;
    }

    const remaining = source ? closeTab(root, source.id, sessionId).root : root;

    if (countLeaves(remaining) >= MAX_PANES) {
        return { ...unchanged, limitReached: true };
    }

    const used = new Set(nodeIds(root));
    const added = leaf(reserveId(used), sessionId);
    const id = reserveId(used);
    const before = ["left", "top"].includes(edge);
    const next = edit(remaining, targetLeafId, (kept) =>
        split(id, axis, before ? added : kept, before ? kept : added),
    );

    return { root: next, changed: true, limitReached: false, leafId: added.id };
}

export const activateTab = (root, leafId, sessionId) =>
    edit(root, leafId, (node) =>
        node.active !== sessionId && node.tabs?.includes(sessionId)
            ? { ...node, active: sessionId }
            : node,
    );

export function addTabToLeaf(root, targetLeafId, sessionId, index) {
    const target = findLeaf(root, targetLeafId);

    if (!target || !validTarget(sessionId)) {
        return root;
    }

    const source = findLeafBySession(root, sessionId);
    const remaining =
        source && source !== target ? closeTab(root, source.id, sessionId).root : root;
    const tabs = target.tabs.filter((id) => id !== sessionId);
    const at = Number.isFinite(index) && index >= 0 && index <= tabs.length ? index : tabs.length;

    const next = withTabs(target, tabs.toSpliced(at, 0, sessionId), sessionId);

    return edit(remaining, target.id, () => next);
}

export function swapOrReplaceLeaf(root, targetLeafId, sessionId, { replace = false } = {}) {
    const target = findLeaf(root, targetLeafId);

    if (!target || !validTarget(sessionId)) {
        return root;
    }

    const source = findLeafBySession(root, sessionId);

    if (source === target) {
        return activateTab(root, target.id, sessionId);
    }

    if (source) {
        const next = edit(root, target.id, () => withTabs(target, source.tabs, source.active));

        return edit(next, source.id, () => withTabs(source, target.tabs, target.active));
    }

    const next = replace
        ? replaceTab(target, sessionId)
        : withTabs(target, [...target.tabs, sessionId], sessionId);

    return edit(root, target.id, () => next);
}

export const resizeSplit = (root, id, ratio) =>
    edit(root, id, (node) =>
        node.kind === "split" && validRatio(ratio) && node.ratio !== clampRatio(ratio)
            ? { ...node, ratio: clampRatio(ratio) }
            : node,
    );

export function reconcileTree(root, { isAvailable, activeSessionId, lastActiveSessionId }) {
    const pruned = rewrite(root, (node) => {
        if (node.kind === "split") {
            return node;
        }

        const tabs = node.tabs.filter((id) => isAvailable(id));
        const active = tabs.includes(node.active) ? node.active : tabs[0];

        return tabs.length === node.tabs.length ? node : withTabs(node, tabs, active);
    });

    if (!pruned || !validTarget(activeSessionId) || !isAvailable(activeSessionId)) {
        return pruned;
    }

    const current = findLeafBySession(pruned, activeSessionId);

    if (current) {
        return activateTab(pruned, current.id, activeSessionId);
    }

    const last = findLeafBySession(pruned, lastActiveSessionId);
    const target = last ?? collectLeaves(pruned)[0];
    const next = replaceTab(target, activeSessionId, last ? lastActiveSessionId : target.active);

    return edit(pruned, target.id, () => next);
}

function sanitize(root) {
    const ids = new Set();
    const sessions = new Set();
    let panes = 0;

    return rewrite(root, (node) => {
        if (node.kind === "split") {
            const axis = node.axis === "col" ? "col" : "row";
            const ratio = validRatio(node.ratio) ? clampRatio(node.ratio) : 0.5;

            return split(reserveId(ids, node.id), axis, node.a, node.b, ratio);
        }

        if (panes === MAX_PANES || node.kind !== "leaf" || !Array.isArray(node.tabs)) {
            return null;
        }

        const tabs = [...new Set(node.tabs)].filter((id) => validTarget(id) && !sessions.has(id));

        if (!tabs.length) {
            return null;
        }

        const active = tabs.includes(node.active) ? node.active : tabs[0];

        tabs.forEach((id) => sessions.add(id));
        panes++;

        return { kind: "leaf", id: reserveId(ids, node.id), tabs, active };
    });
}

function migrate(raw) {
    const ids = Array.isArray(raw) ? [...new Set(raw)] : [];

    const eligible = ids.every(isSessionTarget) ? ids.slice(0, MAX_PANES) : [];
    const [a, b, c, d] = eligible.map((id, i) => leaf(`p${i + 1}`, id));
    const top = b ? split("p5", "row", a, b) : (a ?? null);
    const bottom = d ? split("p6", "row", c, d) : c;

    return bottom ? split("p7", "col", top, bottom) : top;
}

export function parseLayout(rawV2, rawV1) {
    let root;

    try {
        root = rawV2?.version === 2 ? sanitize(rawV2.root) : null;
    } catch {
        // A corrupt v2 payload must not prevent recovery from v1.
    }

    return root ?? migrate(rawV1);
}

export const serializeLayout = (root) => (root ? { version: 2, root } : null);
export const toV1Ids = (root) =>
    collectLeaves(root)
        .map((node) => node.active)
        .filter(isSessionTarget);
