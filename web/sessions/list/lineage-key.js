// Family-scoped lineage refresh signatures: unrelated session broadcasts keep the exact same key, while any
// topology, status, title, subagent, or Host change inside this chat's or Group's family updates it immediately.

const graphCache = new WeakMap();
const SCALARS =
    "id busy waiting failed archived delegationReview linkedOrigin endedAt title background botStartedFrom routine routineKind profileId workerName".split(
        " ",
    );
const AGENT_KEYS =
    "conversationId busy reporting failed stopped hidden dealt askedAt answeredAt".split(" ");
const DELEG_KEYS = "id target state status reviewPending".split(" ");
const TASK_KEYS = "id target state status outcome reviewPending".split(" ");
const joinKeys = (list, keys) => list.map((o) => keys.map((k) => o[k] ?? "").join(":")).join(",");
const pushMap = (map, k, v) => (map.has(k) ? map.get(k).push(v) : map.set(k, [v]));

function lineageGraphOf(sessions) {
    let graph = graphCache.get(sessions);

    if (graph) {
        return graph;
    }

    const [byId, adj, byGroup] = [new Map(), new Map(), new Map()];

    for (const s of sessions) {
        if (!Number.isFinite(s?.id)) {
            continue;
        }

        byId.set(s.id, s);

        for (const p of [
            s.forkedFrom?.id,
            s.linkedFrom?.id,
            s.delegatedFrom?.id,
            s.botStartedFrom,
        ]) {
            if (Number.isFinite(p) && p !== s.id) {
                pushMap(adj, s.id, p);
                pushMap(adj, p, s.id);
            }
        }

        if (typeof s.groupRoom?.groupId === "string" && s.groupRoom.groupId) {
            pushMap(byGroup, s.groupRoom.groupId, s.id);
        }
    }

    graphCache.set(sessions, (graph = { byId, adj, byGroup }));

    return graph;
}

const sessionPart = (s) =>
    JSON.stringify([
        SCALARS.map((k) => s[k]),
        s.naming,
        s.subagents,
        s.failedAgents?.length ?? 0,
        s.approval && [s.approval.count, s.approval.at],
        s.forkedFrom?.id,
        s.linkedFrom && [s.linkedFrom.id, s.linkedFrom.role],
        s.delegatedFrom?.id,
        s.bot && [s.bot.id, s.bot.name],
        s.workerBot && [s.workerBot.id, s.workerBot.name],
        s.groupRoom?.groupId,
    ]);

function collectFamilyIds({ byId, adj, byGroup }, seedIds, groupId) {
    const [visited, queue] = [new Set(), []];
    const add = (id) =>
        Number.isFinite(id) && !visited.has(id) && (visited.add(id), queue.push(id));

    seedIds.forEach(add);
    (groupId ? byGroup.get(groupId) : null)?.forEach(add);

    for (let i = 0; i < queue.length; i++) {
        (adj.get(queue[i]) ?? []).forEach(add);
        const g = byId.get(queue[i])?.groupRoom?.groupId;

        (g ? byGroup.get(g) : null)?.forEach(add);
    }

    return visited;
}

export function lineageFamilyFingerprint(sessions, { seedIds = [], groupId = null } = {}) {
    if (!Array.isArray(sessions) || sessions.length === 0) {
        return "";
    }

    const graph = lineageGraphOf(sessions);

    return [...collectFamilyIds(graph, seedIds, groupId)]
        .map((id) => graph.byId.get(id))
        .filter(Boolean)
        .sort((a, b) => a.id - b.id)
        .map(sessionPart)
        .join("\x1e");
}

export function sessionLineageSignature(opts) {
    if (opts.path === null) {
        return "";
    }

    const [delegations, agents, sessions] = [
        opts.delegations ?? [],
        opts.agents ?? [],
        opts.sessions ?? [],
    ];
    const seedIds = [
        opts.conversationId,
        opts.parentId ?? (opts.here ? opts.view?.parent?.id : undefined),
        ...delegations.map((d) => Number(d.target)),
    ];
    const fSig = lineageFamilyFingerprint(sessions, { seedIds });

    return `${joinKeys(delegations, DELEG_KEYS)}|${joinKeys(agents, AGENT_KEYS)}|${fSig}|${opts.open ? "open" : "closed"}`;
}

export function groupLineageSignature({ group, sessions = [], open = false }) {
    if (!group?.id) {
        return "";
    }

    const tasks = group.tasks ?? [];
    const lSig = (group.live ?? []).map((r) => `${r.botId}:${r.messageId}`).join(",");
    const fSig = lineageFamilyFingerprint(sessions, {
        seedIds: tasks.map((t) => Number(t.target)),
        groupId: group.id,
    });

    return `${joinKeys(tasks, TASK_KEYS)}|${lSig}|${fSig}|${open ? "open" : "closed"}`;
}

export const hasLineageInput = (fetched, id, agents, delegations) =>
    agents.length > 0 ||
    delegations.length > 0 ||
    (fetched?.currentId === id &&
        hasShapedRelations(fetched.root, id, fetched, fetched.overflowActive ?? []));

export const hasShapedRelations = (root, id, tree, overflow) =>
    root.id !== id || root.children.length > 0 || tree.hiddenParent === true || overflow.length > 0;

export const hasGroupLineageNodes = (tree) =>
    (tree?.root?.children?.length ?? 0) > 0 || (tree?.overflowActive?.length ?? 0) > 0;
