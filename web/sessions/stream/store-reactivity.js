// Pure store reactivity, session/group indexing, reconciliation, and selective cache-eviction helpers.
import { useEffect, useRef, useState } from "preact/hooks";
import { prefixKey } from "../../text-hash.js";

const SELECTIVE_EVICT_MAX_DROPPED = 10;

export function uid() {
    if (typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
    }

    const b = crypto.getRandomValues(new Uint8Array(16));

    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const readBrowserPreference = (storage, key, legacyPrefix = "pocket.") =>
    storage.getItem(key) ?? storage.getItem(legacyPrefix + key.slice("nadi.".length));

export const cachedList = (key) => {
    try {
        const ids = JSON.parse(readBrowserPreference(localStorage, key) ?? "[]");

        return Array.isArray(ids) ? ids : [];
    } catch {
        return [];
    }
};

export const emptyView = () => ({
    conversation: null,
    entries: new Map(),
    order: [],
    live: { busy: false },
    inbox: [],
    agent: null,
    stats: { cost: 0 },
    approvals: [],
    artifacts: [],
    subagents: [],
    authors: {},
    reactions: {},
    pins: [],
    turns: { on: false, asks: [] },
    decisions: {},
    schedules: [],
    scratches: null,
    goal: null,
    watch: null,
    branch: null,
    subagentsHeld: null,
    delegations: [],
    held: [],
    run: null,
    build: null,
});

/** A view without what only the running server can say: the run, the calls waiting, and the queue never go to disk. */
export const viewForDisk = ({
    preloadedSkills: _preloaded,
    live: _live,
    approvals: _approvals,
    inbox: _inbox,
    held: _held,
    ...view
}) => view;

/** A view the device kept, over an empty one: a field newer code added, or an older record's volatile one, is empty. */
export const viewFromDisk = (view) => ({ ...emptyView(), ...viewForDisk(view) });

const structEqual = (a, b, deep) => {
    if (Object.is(a, b) || typeof a !== "object" || !a || typeof b !== "object" || !b) {
        return Object.is(a, b);
    }

    const eq = deep ? deepEqual : Object.is;

    return Array.isArray(a) || Array.isArray(b)
        ? Array.isArray(a) &&
              Array.isArray(b) &&
              a.length === b.length &&
              a.every((v, i) => eq(v, b[i]))
        : Object.keys(a).length === Object.keys(b).length &&
              Object.keys(a).every((k) => Object.hasOwn(b, k) && eq(a[k], b[k]));
};

export const shallowEqual = (a, b) => structEqual(a, b, false);
const deepEqual = (a, b) => structEqual(a, b, true);

export const createStoreSelectorHook =
    (store) =>
    (selector, eq = Object.is) => {
        const refs = useRef({ selector, eq, selected: undefined });
        const selected = selector(store.state);

        Object.assign(refs.current, { selector, eq, selected });
        const [, bump] = useState(0);

        useEffect(() => {
            let active = true;

            const check = (state) => {
                const next = active ? refs.current.selector(state) : refs.current.selected;

                if (active && !refs.current.eq(refs.current.selected, next)) {
                    refs.current.selected = next;
                    bump((n) => n + 1);
                }
            };

            check(store.state);
            const stop = store.subscribe(check);

            return () => {
                active = false;
                stop();
            };
        }, []);

        return selected;
    };

const cachedWeak = (cache, key, build) => {
    let value = cache.get(key);

    if (value === undefined) {
        cache.set(key, (value = build()));
    }

    return value;
};

const sessionIndexCache = new WeakMap();
const groupIndexCache = new WeakMap();

export const getSessionIndex = (sessions) =>
    cachedWeak(sessionIndexCache, sessions, () => {
        const sessionsById = new Map();
        const botsById = new Map();
        const botObjectsById = new Map();

        for (const s of sessions) {
            sessionsById.set(s.id, s);

            if (s.bot !== undefined) {
                botsById.set(s.bot.id, s);
                botObjectsById.set(s.bot.id, s.bot);
            }
        }

        return { sessionsById, botsById, botObjectsById };
    });

export const getGroupIndex = (groups) =>
    cachedWeak(groupIndexCache, groups, () => new Map(groups.map((g) => [g.id, g])));

export function reconcileSessions(before, incoming) {
    if (before === incoming || !Array.isArray(before) || before.length === 0) {
        return incoming;
    }

    const { sessionsById } = getSessionIndex(before);
    const next = incoming.map((c) => {
        const prev = sessionsById.get(c.id);

        return prev !== undefined && deepEqual(prev, c) ? prev : c;
    });

    return before.length === next.length && next.every((row, i) => before[i] === row)
        ? before
        : next;
}

export function stillMoving(moving, sessions) {
    const done = new Set(
        sessions.filter((s) => moving[s.id] === Boolean(s.archived)).map((s) => String(s.id)),
    );

    return done.size === 0
        ? moving
        : Object.fromEntries(Object.entries(moving).filter(([k]) => !done.has(k)));
}

export const createEvictionTracker = () => {
    let globalGen = 0;
    const byId = new Map();

    return {
        token: (id) => `${globalGen}:${byId.get(id) ?? 0}`,
        bump: (id) => byId.set(id, (byId.get(id) ?? 0) + 1),
        bumpAll: () => void globalGen++,
    };
};

export function collectParentMap(subagentOf, keptViews, state) {
    const parentMap = new Map(subagentOf);
    const views = [
        state.view,
        ...[...keptViews.values()].map((k) => k.view),
        ...Object.values(state.rooms ?? {}).map((r) => r.view),
    ];

    for (const view of views) {
        const id = view?.conversation?.id;

        if (id === undefined) {
            continue;
        }

        if (view.conversation.parent?.id !== undefined) {
            parentMap.set(id, view.conversation.parent.id);
        }

        (view.subagents ?? []).forEach(
            (a) => a.conversationId !== undefined && parentMap.set(a.conversationId, id),
        );
    }

    return parentMap;
}

export const collectMemoryIds = (keptViews, unsaved, state) =>
    new Set(
        [
            ...keptViews.keys(),
            ...unsaved,
            state.conversationId,
            state.view.conversation?.id,
            ...Object.entries(state.rooms ?? {}).map(
                ([k, r]) => r.view.conversation?.id ?? Number(k),
            ),
        ].filter((id) => id != null && Number.isFinite(id)),
    );

export function classifyAncestry(id, listedIds, removedIds, parentMap) {
    const seen = new Set();

    for (let at = id; at !== undefined && !seen.has(at); at = parentMap.get(at)) {
        if (removedIds.has(at) || listedIds.has(at)) {
            return removedIds.has(at) ? "removed" : "listed";
        }

        seen.add(at);
    }

    return "uncertain";
}

export function planSessionEviction(before, incoming, { parentMap, memoryIds }) {
    const listedIds = new Set(incoming.map((s) => s.id));
    const removedIds = new Set(before.filter((s) => !listedIds.has(s.id)).map((s) => s.id));
    const tooMany =
        removedIds.size > SELECTIVE_EVICT_MAX_DROPPED ||
        (before.length > 4 && removedIds.size > before.length / 2);

    if (removedIds.size === 0 || tooMany) {
        return { mode: removedIds.size === 0 ? "none" : "forget", evictIds: removedIds, listedIds };
    }

    const evictIds = new Set(removedIds);

    for (const id of new Set([...memoryIds, ...parentMap.keys()])) {
        const status = classifyAncestry(id, listedIds, removedIds, parentMap);

        if (status === "uncertain" && memoryIds.has(id)) {
            return { mode: "forget", evictIds, listedIds };
        }

        if (status === "removed") {
            evictIds.add(id);
        }
    }

    return { mode: "selective", evictIds, listedIds };
}

export const evictedActiveAndRoomsPatch = (state, evictIds) => {
    const activeRemoved =
        evictIds.has(state.conversationId) || evictIds.has(state.view.conversation?.id);
    const hitRooms = Object.entries(state.rooms).filter(
        ([k, r]) => evictIds.has(Number(k)) || evictIds.has(r.view.conversation?.id),
    );
    const patch = {
        ...(activeRemoved && { view: { ...state.view, build: null } }),
        ...(hitRooms.length > 0 && {
            rooms: {
                ...state.rooms,
                ...Object.fromEntries(
                    hitRooms.map(([k, r]) => [k, { ...r, view: { ...r.view, build: null } }]),
                ),
            },
        }),
    };

    return { activeRemoved, patch };
};

export function createIdleDebounce(fn, delayMs, idleTimeoutMs) {
    let timer;
    let idle;

    const cancel = () => {
        clearTimeout(timer);

        if (idle !== undefined && typeof cancelIdleCallback === "function") {
            cancelIdleCallback(idle);
        }

        timer = idle = undefined;
    };

    return {
        cancel,
        schedule: () => {
            cancel();
            timer = setTimeout(() => {
                timer = undefined;
                idle =
                    typeof requestIdleCallback === "function"
                        ? requestIdleCallback(() => ((idle = undefined), fn()), {
                              timeout: idleTimeoutMs,
                          })
                        : (fn(), undefined);
            }, delayMs);
        },
    };
}

/** Whether a device's record is a session `id` this person (`owner`) may be shown, once its run or content is checked. */
export const fitsDeviceRecord = (found, id, { owner, format }) =>
    found !== undefined &&
    found.record?.format === format &&
    found.info.owner === owner &&
    found.record.view?.conversation?.id === id &&
    found.record.view.build != null &&
    found.record.view.entries instanceof Map &&
    Array.isArray(found.record.view.order);

/** Whether this run of the server sent it all: only then may it show before the server's view of it comes. */
export const sentByRun = ({ info, record }, build) =>
    info.build === build && record.view.build === build && record.view.run === build;

/** What a view has of its session, named by content (`prefixKey`): null with nothing to name. */
export function haveOfView(view, id, loadedFrom) {
    if (view.conversation?.id !== id || view.build == null) {
        return null;
    }

    const count = view.order.length;
    const from = loadedFrom(view);
    const key =
        from < count
            ? prefixKey(view.order, from, count, (index) => view.entries.get(view.order[index]))
            : undefined;

    return key === undefined ? null : `${from}.${count}.${key}.${view.build}`;
}

/**
 * The view that a full one goes on from (`orderFrom`). One another run of the server sent is worth only what this run
 * says holds (`kept`): exactly those entries stay, as this run's, once they are what the server named; a stream the
 * browser made again names what the tab had when it first connected. Anything else stays as it was, and does not go on.
 */
export function confirmedView(view, data, build) {
    const { kept, orderFrom } = data;

    if (!data.full || !kept || view.run === build || view.build == null) {
        return view;
    }

    const entryAt = (index) => view.entries.get(view.order[index]);

    if (prefixKey(view.order, kept.from, orderFrom, entryAt) !== kept.key) {
        return view;
    }

    const order = view.order.slice(0, orderFrom);
    const entries = new Map(order.slice(kept.from).map((id) => [id, view.entries.get(id)]));

    return { ...view, order, entries, run: build, build };
}

/** An update's agent: from a server of protocol 7 (`keeps`), one that leaves its instructions out keeps those the tab has. */
export const mergeAgent = (had, agent, keeps) =>
    keeps && agent && had?.instructions !== undefined && !("instructions" in agent)
        ? { ...agent, instructions: had.instructions }
        : agent;

/**
 * Whether an update can go into `view`. A whole view needs nothing of it. Anything else goes only into this run's view
 * of the session, not one forgotten since (`build` null) nor another run's that the server has not confirmed.
 */
export function viewGoesOn(view, data, serverBuild) {
    const { full, orderFrom } = data;

    if (full && orderFrom === undefined) {
        return true;
    }

    if (
        view.conversation?.id !== data.conversation.id ||
        view.build === null ||
        view.run !== serverBuild
    ) {
        return false;
    }

    return full
        ? view.order.length >= orderFrom
        : orderFrom === undefined || view.order.length === orderFrom;
}

export function tidyDeviceCache(disk, me, server, ownerOf) {
    if (typeof indexedDB !== "undefined") {
        const owner = server?.deviceCache === true && me ? ownerOf(me) : null;

        void (owner === null ? disk.clear() : disk.drop((info) => info.owner !== owner)).catch(
            () => {},
        );
    }
}

export const keptSize = (view, entrySizes) => {
    const { entries, order, ...rest } = view;
    let size = order.length * 8 + JSON.stringify(rest).length;

    for (const entry of entries.values()) {
        const each = entrySizes.get(entry) ?? JSON.stringify(entry).length;

        entrySizes.set(entry, each);
        size += each;
    }

    return size;
};

export const newestOf = (view, limit) =>
    view.entries.size <= limit
        ? view
        : {
              ...view,
              entries: new Map(
                  view.order
                      .slice(-limit)
                      .map((id) => [id, view.entries.get(id)])
                      .filter(([, entry]) => entry !== undefined),
              ),
          };
