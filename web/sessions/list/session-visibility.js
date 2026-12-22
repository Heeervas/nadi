// Pure quiet-view delegation visibility, default-folding, counts, and lens helpers (zero store/seen imports).
import { isDelegation, parentIdOf } from "./session-kind.js";
import { sessionForest, unfolded } from "./session-tree.js";

const isAnchor = (s) => s.bot !== undefined || s.groupRoom !== undefined;

export const isActionableDelegation = (s, { currentId, pinned, isHot, needsAttention }) =>
    s.id === currentId ||
    pinned.has(s.id) ||
    s.delegationReview === true ||
    isHot(s) ||
    needsAttention(s);

const actionableSig = (s, unread) =>
    `${s.id}:${s.updatedAt ?? 0}:${s.endedAt ?? 0}:${+Boolean(s.busy)}${+Boolean(s.waiting)}${+Boolean(s.failed)}${+Boolean(s.delegationReview)}${+Boolean(s.wroteLast)}${+Boolean(unread?.has(s.id))}:${s.subagents?.working ?? 0}:${s.subagents?.waiting ?? 0}:${s.subagents?.failed ?? 0}`;

const parentOf = (child, byId, folders) => {
    const p = byId.get(parentIdOf(child));

    return p && !p.archived && p.id !== child.id && (!folders || p.cwd === child.cwd)
        ? p
        : undefined;
};

function walkAncestors(session, byId, folders, visit) {
    const seen = new Set([session.id]);

    for (
        let p = parentOf(session, byId, folders);
        p && !seen.has(p.id);
        p = parentOf(p, byId, folders)
    ) {
        if (visit(p) === true) {
            return true;
        }

        seen.add(p.id);
    }

    return false;
}

function collectActionable(bucket, lookup, folders, pinned, isActionable, unread) {
    const actionableIds = new Set();
    const byAncestor = new Map();

    for (const s of bucket) {
        if (isDelegation(s) && isActionable(s)) {
            actionableIds.add(s.id);

            if (!pinned.has(s.id)) {
                const sig = actionableSig(s, unread);

                walkAncestors(s, lookup, folders, (p) => {
                    byAncestor.set(p.id, [...(byAncestor.get(p.id) ?? []), sig]);
                });
            }
        }
    }

    return {
        actionableIds,
        actionableAncestors: new Map([...byAncestor].map(([id, s]) => [id, s.sort().join(",")])),
    };
}

/** Filter a rendered bucket for quiet views (1B + M1 + M2 + M3 shelf-safe). */
export function filterQuietBucket(bucket, opts) {
    const {
        folders = false,
        pinned = new Set(),
        isActionable,
        allById,
        forkParents,
        keepBots,
    } = opts;
    const byId = new Map(bucket.map((s) => [s.id, s]));
    const { actionableIds, actionableAncestors } = collectActionable(
        bucket,
        allById ?? byId,
        folders,
        pinned,
        isActionable,
        opts.unread,
    );
    const roots = new Set(
        bucket
            .filter((s) => !isDelegation(s) && (!isAnchor(s) || forkParents?.has(s.id)))
            .map((s) => s.id),
    );
    const idleDelegationIds = new Set();
    const kept = bucket.filter((s) =>
        !isDelegation(s)
            ? keepBots || !isAnchor(s) || forkParents?.has(s.id) || actionableAncestors.has(s.id)
            : actionableIds.has(s.id) ||
              (walkAncestors(s, byId, folders, (p) => roots.has(p.id)) &&
                  (idleDelegationIds.add(s.id), true)),
    );

    return { kept, actionableIds, actionableAncestors, idleDelegationIds };
}

export function quietFoldsFor(rows, state, heldOpen, actionableAncestors) {
    const expanded = new Set(state.expandedLinked);
    const collapsed = state.collapsedLinked ?? {};
    const folds = new Set();

    for (const s of rows) {
        const id = parentIdOf(s);
        const sig = id === undefined ? undefined : actionableAncestors.get(id);

        if (
            id !== undefined &&
            !heldOpen.has(id) &&
            (sig !== undefined ? collapsed[id] === sig : !expanded.has(id))
        ) {
            folds.add(id);
        }
    }

    return folds;
}

export function nextFoldState(state, id, { defaultFolded = true, autoSig = null } = {}) {
    const known = new Set(state.sessions.map((s) => s.id));
    const live = (x) => !state.sessionsLoaded || known.has(x);
    const collapsed = Object.fromEntries(
        Object.entries(state.collapsedLinked).filter(([k]) => Number(k) !== id && live(Number(k))),
    );
    const expanded = state.expandedLinked.filter((x) => x !== id && live(x));

    if (defaultFolded && autoSig === null) {
        return {
            expandedLinked: state.expandedLinked.includes(id) ? expanded : [...expanded, id],
            collapsedLinked: collapsed,
            persistExpanded: true,
        };
    }

    const target = defaultFolded ? autoSig : "";

    if (state.collapsedLinked[id] !== target) {
        collapsed[id] = target;
    }

    const dropExp = defaultFolded && state.expandedLinked.includes(id);

    return {
        expandedLinked: dropExp ? expanded : state.expandedLinked,
        collapsedLinked: collapsed,
        persistExpanded: dropExp,
    };
}

export function orderFromForest(list, state, folds, excludeRecencyIds = null) {
    const { roots, rows } = sessionForest(list, { pinned: state.pinned, excludeRecencyIds });
    const family = (root) => unfolded(rows.get(root.id), folds).map((row) => row.session);
    const pinned = state.pinned.map((id) => roots.find((root) => root.id === id)).filter(Boolean);

    return [
        ...pinned.flatMap(family),
        ...roots.filter((root) => !pinned.includes(root)).flatMap(family),
    ];
}

function quietWorkspace(state, isHot, folders = false) {
    const active = state.sessions.filter((s) => !s.archived && s.groupRoom === undefined);
    const pinned = new Set(state.pinned);

    return filterQuietBucket(active, {
        folders,
        pinned,
        keepBots: true,
        unread: new Set(state.unread),
        isActionable: (s) =>
            isActionableDelegation(s, {
                currentId: state.conversationId,
                pinned,
                isHot: (row) => isHot(row, state),
                needsAttention: () => false,
            }),
    });
}

export function quietWorkspaceOrder(state, isHot, heldOpen) {
    const { kept, actionableAncestors, idleDelegationIds } = quietWorkspace(state, isHot);

    return orderFromForest(
        kept,
        state,
        quietFoldsFor(kept, state, heldOpen, actionableAncestors),
        idleDelegationIds,
    );
}

export function pruneWorkspaceCollapsed(state, isHot) {
    const entries = Object.entries(state.collapsedLinked);

    if (!entries.some(([, sig]) => sig !== "")) {
        return null;
    }

    const a1 = quietWorkspace(state, isHot).actionableAncestors;
    const a2 = quietWorkspace(state, isHot, true).actionableAncestors;
    const kept = entries.filter(
        ([k, sig]) => sig === "" || a1.get(Number(k)) === sig || a2.get(Number(k)) === sig,
    );

    return kept.length === entries.length ? null : Object.fromEntries(kept);
}

export const countVisibleSessions = (list, idleIds) =>
    list.filter((s) => !s.archived && !isAnchor(s) && !idleIds.has(s.id)).length;

export function groupVisibleCount(rows, childrenByParent, idleIds) {
    if (!idleIds) {
        return rows.length;
    }

    const all = rows.map((r) => r.session);

    for (let i = 0; i < all.length; i++) {
        all.push(...(childrenByParent.get(all[i].id) ?? []));
    }

    return countVisibleSessions(all, idleIds);
}

export function linkedTreeParents(sessions, byId, folders) {
    const parents = new Set();

    for (const s of sessions) {
        const p = parentOf(s, byId, folders);

        if (!s.archived && p !== undefined) {
            parents.add(p.id);
        }
    }

    return parents;
}

const LENS_MATCH = {
    groups: (s) => s.groupRoom !== undefined,
    delegations: (s) => isDelegation(s),
    attention: (s, ctx) => ctx.needsAttention(s),
    working: (s, ctx) => ctx.isWorking(s),
    forks: (s, ctx) => s.forkedFrom !== undefined || ctx.forkParents.has(s.id),
    routines: (s, ctx) => ctx.ownerRoutines && s.routine !== undefined,
};

export function matchesSessionLens(s, ctx) {
    if (Boolean(s.archived) !== ctx.archived) {
        return false;
    }

    if (
        s.groupRoom !== undefined &&
        !ctx.groupRoomLenses.has(ctx.activeLens) &&
        !(ctx.priority && ctx.needsAttention(s)) &&
        !ctx.treeParents.has(s.id)
    ) {
        return false;
    }

    return LENS_MATCH[ctx.activeLens]
        ? LENS_MATCH[ctx.activeLens](s, ctx)
        : s.bot === undefined ||
              ctx.archived ||
              (ctx.priority && ctx.needsAttention(s)) ||
              ctx.forkParents.has(s.id) ||
              ctx.treeParents.has(s.id);
}

export const isQuietDelegationsView = ({ archived, needle, tab, activeLens }) =>
    !archived && needle === "" && (tab === "folders" || (tab === "recent" && activeLens === "all"));

export const shouldPeekGroupRow = (s, { conversationId, isHot, needsAttention, forkOpens }) =>
    s.id === conversationId ||
    s.delegationReview === true ||
    isHot(s) ||
    needsAttention(s) ||
    forkOpens;

export function resolveListView(ctx) {
    const rawBucket = ctx.shelfShownIds
        ? ctx.shown.filter((s) => !ctx.shelfShownIds.has(s.id))
        : ctx.shown;
    const { state } = ctx;

    if (!ctx.quietDelegations) {
        const folded = new Set(
            Object.entries(state.collapsedLinked)
                .filter(([, sig]) => sig === "")
                .map(([id]) => Number(id)),
        );

        for (const id of ctx.heldOpen) {
            folded.delete(id);
        }

        return {
            bucketShown: rawBucket,
            actionableAncestors: new Map(),
            idleDelegationIds: null,
            folded,
            headerCount: ctx.baseCount,
        };
    }

    const { kept, actionableAncestors, idleDelegationIds } = filterQuietBucket(rawBucket, {
        folders: ctx.folders,
        pinned: ctx.pinnedSet,
        isActionable: ctx.isActionable,
        allById: ctx.sessionsById,
        forkParents: ctx.forkParents,
        unread: new Set(state.unread),
    });

    return {
        bucketShown: kept,
        actionableAncestors,
        idleDelegationIds,
        folded: quietFoldsFor(kept, state, ctx.heldOpen, actionableAncestors),
        headerCount: countVisibleSessions(
            ctx.shelfShownIds ? [...ctx.attentionSessions, ...kept] : kept,
            idleDelegationIds,
        ),
    };
}
