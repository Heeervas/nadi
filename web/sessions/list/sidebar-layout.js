// Client-side organization of the unified Bots & Groups sidebar: pinned strip, mixed folders,
// optional separators, and inline All / Bots / Groups filter. Pure helpers so tests run in Node.

export const SIDEBAR_LAYOUT_KEY = "nadi.sidebarLayout";
export const SIDEBAR_FILTERS = ["all", "bots", "groups"];

const VALID_FILTERS = new Set(SIDEBAR_FILTERS);
const RESERVED_IDS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_OPT_INS = 128;

function isValidEntityId(value) {
    return typeof value === "string" && /^[\w.:-]{1,128}$/.test(value) && !RESERVED_IDS.has(value);
}

export function isValidRoutineKey(key) {
    if (typeof key !== "string") {
        return false;
    }

    const at = key.indexOf(":");

    return at > 0 && /^[1-9]\d{0,11}$/.test(key.slice(0, at)) && isValidEntityId(key.slice(at + 1));
}

function uniqueValidStrings(list, check, max = MAX_OPT_INS) {
    if (!Array.isArray(list)) {
        return [];
    }

    const seen = new Set();
    const out = [];

    for (const entry of list) {
        if (!check(entry) || seen.has(entry)) {
            continue;
        }

        seen.add(entry);
        out.push(entry);

        if (out.length >= max) {
            break;
        }
    }

    return out;
}

/** Key for a non-main bot in `pinned` or a folder's `items`. */
export function botKey(botId) {
    return `bot:${botId}`;
}

/** Key for a group in `pinned` or a folder's `items`. */
export function groupKey(groupId) {
    return `group:${groupId}`;
}

/** Key for a folder in `topOrder`. */
export function folderKey(folderId) {
    return `folder:${folderId}`;
}

/** Parse `"bot:<id>"` or `"group:<id>"`; returns `null` for any other value. */
export function parseItemKey(key) {
    if (typeof key !== "string") {
        return null;
    }

    if (key.startsWith("bot:") && key.length > 4) {
        return { kind: "bot", id: key.slice(4) };
    }

    if (key.startsWith("group:") && key.length > 6) {
        return { kind: "group", id: key.slice(6) };
    }

    return null;
}

export function isValidItemKey(key) {
    return parseItemKey(key) !== null;
}

/** Parse `"folder:<id>"`, `"bot:<id>"`, or `"group:<id>"` for top-level sidebar ordering. */
export function parseTopKey(key) {
    if (typeof key !== "string") {
        return null;
    }

    if (key.startsWith("folder:") && key.length > 7) {
        return { kind: "folder", id: key.slice(7) };
    }

    return parseItemKey(key);
}

export function isValidTopKey(key) {
    return parseTopKey(key) !== null;
}

export function defaultSidebarLayout() {
    return {
        pinned: [],
        pinnedCollapsed: false,
        pinnedSessions: {},
        pinnedRoutines: [],
        pinnedPulses: [],
        folders: [],
        topOrder: [],
        filter: "all",
    };
}

function normalizePinnedSessions(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return {};
    }

    const out = {};

    for (const [botId, ids] of Object.entries(raw)) {
        const cleanBotId = typeof botId === "string" ? botId.trim() : "";

        if (!cleanBotId || !Array.isArray(ids)) {
            continue;
        }

        const seen = new Set();
        const cleanIds = [];

        for (const id of ids) {
            if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) {
                continue;
            }

            seen.add(id);
            cleanIds.push(id);
        }

        if (cleanIds.length > 0) {
            out[cleanBotId] = cleanIds;
        }
    }

    return out;
}

function uniqueValidKeys(list, exclude = null) {
    if (!Array.isArray(list)) {
        return [];
    }

    const seen = new Set();
    const out = [];

    for (const key of list) {
        if (!isValidItemKey(key) || seen.has(key) || exclude?.has(key)) {
            continue;
        }

        seen.add(key);
        out.push(key);
    }

    return out;
}

function uniqueValidTopKeys(list, folderIds) {
    if (!Array.isArray(list)) {
        return [];
    }

    const seen = new Set();
    const out = [];

    for (const key of list) {
        const parsed = parseTopKey(key);

        if (!parsed || seen.has(key)) {
            continue;
        }

        if (parsed.kind === "folder" && !folderIds.has(parsed.id)) {
            continue;
        }

        seen.add(key);
        out.push(key);
    }

    return out;
}

/** Normalize any raw stored object into a valid sidebar layout without throwing. */
export function normalizeSidebarLayout(raw) {
    if (!raw || typeof raw !== "object") {
        return defaultSidebarLayout();
    }

    const pinned = uniqueValidKeys(raw.pinned);
    const pinnedCollapsed = raw.pinnedCollapsed === true;
    const pinnedSessions = normalizePinnedSessions(raw.pinnedSessions);
    const pinnedRoutines = uniqueValidStrings(raw.pinnedRoutines, isValidRoutineKey);
    const pinnedPulses = uniqueValidStrings(raw.pinnedPulses, isValidEntityId);
    const filter = VALID_FILTERS.has(raw.filter) ? raw.filter : "all";
    const folders = [];
    const folderIds = new Set();
    const assigned = new Set();

    if (Array.isArray(raw.folders)) {
        for (const folder of raw.folders) {
            if (!folder || typeof folder !== "object") {
                continue;
            }

            const id = typeof folder.id === "string" ? folder.id.trim() : "";
            const name = typeof folder.name === "string" ? folder.name.trim() : "";

            if (!id || !name || folderIds.has(id)) {
                continue;
            }

            folderIds.add(id);
            const items = uniqueValidKeys(folder.items, assigned);

            for (const item of items) {
                assigned.add(item);
            }

            folders.push({
                id,
                name,
                collapsed: folder.collapsed === true,
                items,
                separatorAfter: folder.separatorAfter === true,
            });
        }
    }

    const topOrder = uniqueValidTopKeys(raw.topOrder, folderIds);

    return {
        pinned,
        pinnedCollapsed,
        pinnedSessions,
        pinnedRoutines,
        pinnedPulses,
        folders,
        topOrder,
        filter,
    };
}

export function parseSidebarLayout(rawJson) {
    if (typeof rawJson !== "string" || rawJson.trim() === "") {
        return defaultSidebarLayout();
    }

    try {
        return normalizeSidebarLayout(JSON.parse(rawJson));
    } catch {
        return defaultSidebarLayout();
    }
}

/** Crisp 3-character uppercase abbreviation for a collapsed rail folder pill (`r4-folder-pills`). */
export function folderRailAbbr(name) {
    return (typeof name === "string" ? name.trim() : "").slice(0, 3).toUpperCase();
}

export function isItemPinned(layout, key) {
    return Array.isArray(layout?.pinned) && layout.pinned.includes(key);
}

export function togglePinnedItem(layout, key) {
    const clean = normalizeSidebarLayout(layout);

    if (!isValidItemKey(key)) {
        return clean;
    }

    const pinned = clean.pinned.includes(key)
        ? clean.pinned.filter((each) => each !== key)
        : [...clean.pinned, key];

    return { ...clean, pinned };
}

export function togglePinnedCollapsed(layout) {
    const clean = normalizeSidebarLayout(layout);

    return { ...clean, pinnedCollapsed: !clean.pinnedCollapsed };
}

export function pinnedSessionIds(layout, botId) {
    if (typeof botId !== "string" || !botId.trim()) {
        return [];
    }

    const ids = layout?.pinnedSessions?.[botId];

    return Array.isArray(ids) ? ids : [];
}

export function togglePinnedSession(layout, botId, sessionId) {
    const clean = normalizeSidebarLayout(layout);
    const cleanBotId = typeof botId === "string" ? botId.trim() : "";

    if (!cleanBotId || !Number.isSafeInteger(sessionId) || sessionId <= 0) {
        return clean;
    }

    const current = clean.pinnedSessions[cleanBotId] ?? [];
    const nextIds = current.includes(sessionId)
        ? current.filter((id) => id !== sessionId)
        : [sessionId, ...current];
    const pinnedSessions = { ...clean.pinnedSessions };

    if (nextIds.length > 0) {
        pinnedSessions[cleanBotId] = nextIds;
    } else {
        delete pinnedSessions[cleanBotId];
    }

    return { ...clean, pinnedSessions };
}

export function isRoutinePinned(layout, key) {
    return Array.isArray(layout?.pinnedRoutines) && layout.pinnedRoutines.includes(key);
}

export function togglePinnedRoutine(layout, key) {
    const clean = normalizeSidebarLayout(layout);

    if (!isValidRoutineKey(key)) {
        return clean;
    }

    const pinnedRoutines = clean.pinnedRoutines.includes(key)
        ? clean.pinnedRoutines.filter((each) => each !== key)
        : [...clean.pinnedRoutines, key].slice(0, MAX_OPT_INS);

    return { ...clean, pinnedRoutines };
}

export function isPulsePinned(layout, botId) {
    return Array.isArray(layout?.pinnedPulses) && layout.pinnedPulses.includes(botId);
}

export function togglePinnedPulse(layout, botId) {
    const clean = normalizeSidebarLayout(layout);

    if (!isValidEntityId(botId)) {
        return clean;
    }

    const pinnedPulses = clean.pinnedPulses.includes(botId)
        ? clean.pinnedPulses.filter((each) => each !== botId)
        : [...clean.pinnedPulses, botId].slice(0, MAX_OPT_INS);

    return { ...clean, pinnedPulses };
}

export function setSidebarFilter(layout, filter) {
    const clean = normalizeSidebarLayout(layout);

    if (!VALID_FILTERS.has(filter)) {
        return clean;
    }

    return { ...clean, filter };
}

function nextFolderId(folders, name) {
    const slug =
        name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 24) || "folder";
    const used = new Set(folders.map((folder) => folder.id));
    let candidate = `folder-${slug}`;
    let step = 2;

    while (used.has(candidate)) {
        candidate = `folder-${slug}-${step}`;
        step += 1;
    }

    return candidate;
}

export function createFolder(layout, name, id = undefined) {
    const clean = normalizeSidebarLayout(layout);
    const trimmed = typeof name === "string" ? name.trim() : "";

    if (!trimmed) {
        return clean;
    }

    const requestedId = typeof id === "string" ? id.trim() : "";
    const used = new Set(clean.folders.map((folder) => folder.id));
    const folderId =
        requestedId && !used.has(requestedId) ? requestedId : nextFolderId(clean.folders, trimmed);

    const nextFolders = [
        ...clean.folders,
        {
            id: folderId,
            name: trimmed,
            collapsed: false,
            items: [],
            separatorAfter: false,
        },
    ];
    let topOrder = clean.topOrder;

    if (topOrder.length > 0) {
        const key = folderKey(folderId);
        let insertAt = 0;

        for (let i = 0; i < topOrder.length; i += 1) {
            if (topOrder[i].startsWith("folder:")) {
                insertAt = i + 1;
            }
        }

        topOrder = [...topOrder.slice(0, insertAt), key, ...topOrder.slice(insertAt)];
    }

    return {
        ...clean,
        folders: nextFolders,
        topOrder,
    };
}

export function renameFolder(layout, folderId, name) {
    const clean = normalizeSidebarLayout(layout);
    const trimmed = typeof name === "string" ? name.trim() : "";

    if (!trimmed || !clean.folders.some((folder) => folder.id === folderId)) {
        return clean;
    }

    return {
        ...clean,
        folders: clean.folders.map((folder) =>
            folder.id === folderId ? { ...folder, name: trimmed } : folder,
        ),
    };
}

/** Deleting a folder removes only the folder container; its bots/groups return to unfoldered. */
export function deleteFolder(layout, folderId) {
    const clean = normalizeSidebarLayout(layout);

    if (!clean.folders.some((folder) => folder.id === folderId)) {
        return clean;
    }

    const removedKey = folderKey(folderId);

    return {
        ...clean,
        folders: clean.folders.filter((folder) => folder.id !== folderId),
        topOrder: clean.topOrder.filter((key) => key !== removedKey),
    };
}

export function toggleFolderCollapsed(layout, folderId) {
    const clean = normalizeSidebarLayout(layout);

    return {
        ...clean,
        folders: clean.folders.map((folder) =>
            folder.id === folderId ? { ...folder, collapsed: !folder.collapsed } : folder,
        ),
    };
}

export function toggleFolderSeparator(layout, folderId) {
    const clean = normalizeSidebarLayout(layout);

    return {
        ...clean,
        folders: clean.folders.map((folder) =>
            folder.id === folderId ? { ...folder, separatorAfter: !folder.separatorAfter } : folder,
        ),
    };
}

/** Assign `key` to `folderId`, or pass `null`/`""` to move it back to unfoldered. */
export function assignItemToFolder(layout, key, folderId) {
    const clean = normalizeSidebarLayout(layout);

    if (!isValidItemKey(key)) {
        return clean;
    }

    const targetId =
        typeof folderId === "string" && clean.folders.some((folder) => folder.id === folderId)
            ? folderId
            : null;

    return {
        ...clean,
        folders: clean.folders.map((folder) => {
            const without = folder.items.filter((item) => item !== key);

            return folder.id === targetId
                ? { ...folder, items: [...without, key] }
                : { ...folder, items: without };
        }),
    };
}

export function folderOfItem(layout, key) {
    if (!Array.isArray(layout?.folders) || !isValidItemKey(key)) {
        return null;
    }

    const found = layout.folders.find((folder) => folder.items.includes(key));

    return found ? found.id : null;
}

/**
 * Reorder `key` inside `visibleKeys` to `targetIndex`, merging the new order back into `fullList`
 * while preserving the positions of any hidden/filtered-out entries.
 */
function mergeVisibleReorder(fullList, visibleKeys, key, targetIndex, isValidKey) {
    if (!Array.isArray(visibleKeys) || !isValidKey(key)) {
        return null;
    }

    const visible = [];
    const visibleSet = new Set();

    for (const each of visibleKeys) {
        if (isValidKey(each) && !visibleSet.has(each)) {
            visibleSet.add(each);
            visible.push(each);
        }
    }

    const from = visible.indexOf(key);

    if (from === -1 || from === targetIndex || targetIndex < 0 || targetIndex >= visible.length) {
        return null;
    }

    const reordered = [...visible];

    reordered.splice(from, 1);
    reordered.splice(targetIndex, 0, key);

    const next = [];
    let cursor = 0;

    for (const existing of fullList) {
        if (visibleSet.has(existing)) {
            if (cursor < reordered.length) {
                next.push(reordered[cursor]);
                cursor += 1;
            }
        } else {
            next.push(existing);
        }
    }

    while (cursor < reordered.length) {
        next.push(reordered[cursor]);
        cursor += 1;
    }

    return next;
}

/**
 * Reorder a visible top-level sidebar entry (`folder:<id>`, `bot:<id>`, or `group:<id>`) to `targetIndex`,
 * preserving relative positions of any hidden entries (e.g. filtered-out groups) in `topOrder`.
 */
export function moveTopOrder(layout, visibleKeys, key, targetIndex) {
    const clean = normalizeSidebarLayout(layout);
    const nextTopOrder = mergeVisibleReorder(
        clean.topOrder,
        visibleKeys,
        key,
        targetIndex,
        isValidTopKey,
    );

    if (!nextTopOrder) {
        return clean;
    }

    const folderIds = new Set(clean.folders.map((folder) => folder.id));

    return {
        ...clean,
        topOrder: uniqueValidTopKeys(nextTopOrder, folderIds),
    };
}

/**
 * Move `itemKey` inside `folderId` by `delta` (`-1` up, `+1` down) within `visibleKeys` (defaulting to
 * the folder's full `items`), preserving relative positions of any hidden/filtered-out entries.
 */
export function moveItemInFolder(layout, folderId, itemKey, delta, visibleKeys = null) {
    const clean = normalizeSidebarLayout(layout);

    if (!isValidItemKey(itemKey) || !Number.isInteger(delta) || delta === 0) {
        return clean;
    }

    const folder = clean.folders.find((each) => each.id === folderId);

    if (!folder) {
        return clean;
    }

    const scope = Array.isArray(visibleKeys) ? visibleKeys : folder.items;
    const from = scope.indexOf(itemKey);

    if (from === -1) {
        return clean;
    }

    const nextItems = mergeVisibleReorder(
        folder.items,
        scope,
        itemKey,
        from + delta,
        isValidItemKey,
    );

    if (!nextItems) {
        return clean;
    }

    return {
        ...clean,
        folders: clean.folders.map((each) =>
            each.id === folderId ? { ...each, items: uniqueValidKeys(nextItems) } : each,
        ),
    };
}

function matchesFilter(key, filter) {
    if (filter === "bots") {
        return key.startsWith("bot:");
    }

    if (filter === "groups") {
        return key.startsWith("group:");
    }

    return true;
}

/**
 * Project the sidebar layout against currently available non-main bots and groups without mutating `layout`.
 * Om sits outside this projection, and `pinnedKeys` is never affected by `layout.filter`.
 */
export function resolveSidebarItems(layout, { botIds = [], groupIds = [] } = {}) {
    const clean = normalizeSidebarLayout(layout);
    const availableBots = new Set(botIds.map(String));
    const availableGroups = new Set(groupIds.map(String));

    const isAvailable = (key) => {
        const parsed = parseItemKey(key);

        if (!parsed) {
            return false;
        }

        return parsed.kind === "bot"
            ? availableBots.has(parsed.id)
            : availableGroups.has(parsed.id);
    };

    // Pinned strip is independent of the All / Bots / Groups filter.
    const pinnedKeys = clean.pinned.filter(isAvailable);
    const foldered = new Set();
    const folders = [];

    for (const folder of clean.folders) {
        const liveItems = folder.items.filter(isAvailable);

        for (const key of liveItems) {
            foldered.add(key);
        }

        const visibleItems = liveItems.filter((key) => matchesFilter(key, clean.filter));

        if (clean.filter === "all" || visibleItems.length > 0) {
            folders.push({
                ...folder,
                items: visibleItems,
                totalItems: liveItems.length,
            });
        }
    }

    const unfolderedBots =
        clean.filter === "groups"
            ? []
            : botIds.map((id) => botKey(String(id))).filter((key) => !foldered.has(key));
    const unfolderedGroups =
        clean.filter === "bots"
            ? []
            : groupIds.map((id) => groupKey(String(id))).filter((key) => !foldered.has(key));

    const defaultEntries = [
        ...folders.map((folder) => ({
            kind: "folder",
            id: folder.id,
            key: folderKey(folder.id),
            folder,
        })),
        ...unfolderedBots.map((key) => ({
            kind: "bot",
            id: key.slice(4),
            key,
        })),
        ...unfolderedGroups.map((key) => ({
            kind: "group",
            id: key.slice(6),
            key,
        })),
    ];
    const entryByKey = new Map(defaultEntries.map((entry) => [entry.key, entry]));
    const emitted = new Set();
    const topEntries = [];

    for (const key of clean.topOrder) {
        const entry = entryByKey.get(key);

        if (entry && !emitted.has(key)) {
            emitted.add(key);
            topEntries.push(entry);
        }
    }

    for (const entry of defaultEntries) {
        if (!emitted.has(entry.key)) {
            emitted.add(entry.key);
            topEntries.push(entry);
        }
    }

    return {
        filter: clean.filter,
        pinnedKeys,
        pinnedCollapsed: clean.pinnedCollapsed,
        folders,
        unfolderedBots,
        unfolderedGroups,
        unfolderedItems: [...unfolderedBots, ...unfolderedGroups],
        topEntries,
    };
}
