import {
    atWork as isWorkingChat,
    compareSessionRecency,
    compareTreeSiblings,
    groupDirectForks,
} from "../sessions/list/session-kind.js";

/** Maximum inline sessions shown under a bot in the sidebar after clicking "Show more". */
export const SIDEBAR_EXPANDED_MAX = 10;

/** Maximum pure-unread sessions shown inline under a collapsed bot before showing "+N more unread". */
export const SIDEBAR_COLLAPSED_UNREAD_CAP = 5;

function isBotFork(chat, profileId, anchorId) {
    if (chat.forkedFrom === undefined) {
        return false;
    }

    return (
        chat.forkedFrom.ownerBot?.botId === profileId ||
        (anchorId !== undefined && chat.forkedFrom.id === anchorId)
    );
}

function isDelegationChat(chat) {
    if (
        !chat ||
        chat.archived ||
        chat.routine !== undefined ||
        chat.bot !== undefined ||
        chat.groupRoom !== undefined
    ) {
        return false;
    }

    return (
        chat.delegatedFrom !== undefined ||
        chat.linkedFrom !== undefined ||
        (chat.profileId !== undefined && chat.botSidebarSession !== true)
    );
}

/** Whether a delegation chat is active right now (working, waiting for approval, or open/lingering). */
export function isActiveDelegation(chat, { activeId = undefined, isWorking = isWorkingChat } = {}) {
    if (!isDelegationChat(chat)) {
        return false;
    }

    return (
        chat.waiting === true || isWorking(chat) || (activeId !== undefined && chat.id === activeId)
    );
}

/** Stable grouping key per routine: `(homeSessionId, scheduleId)`. */
export function routineGroupKey(chat) {
    if (!chat) {
        return null;
    }

    if (chat.routineRun?.home !== undefined && chat.routineRun?.schedule !== undefined) {
        return `${chat.routineRun.home}:${chat.routineRun.schedule}`;
    }

    if (chat.routine !== undefined) {
        return `${chat.id}:${chat.routine}`;
    }

    return null;
}

function belongsToBot(chat, profileId, anchorId) {
    return (
        chat.bot?.id === profileId ||
        chat.profileId === profileId ||
        chat.worksFor?.id === profileId ||
        isBotFork(chat, profileId, anchorId)
    );
}

function routinePriorityRank(chat, { activeId, isWorking, isFailed, isUnread, includeIdle }) {
    if (chat.waiting === true) {
        return 0;
    }

    if (isWorking(chat)) {
        return 1;
    }

    if (isFailed(chat)) {
        return 2;
    }

    if (isUnread(chat)) {
        return 3;
    }

    if (includeIdle || (activeId !== undefined && chat.id === activeId)) {
        return 4;
    }

    return null;
}

function routinePicks(sessions, priority) {
    const best = new Map();

    for (const chat of sessions) {
        const key = routineGroupKey(chat);

        if (key === null) {
            continue;
        }

        const rank = routinePriorityRank(chat, priority);
        const prev = best.get(key);

        if (rank === null || (prev && prev.rank < rank)) {
            continue;
        }

        if (!prev || rank < prev.rank || compareSessionRecency(chat, prev.chat) < 0) {
            best.set(key, { rank, chat });
        }
    }

    return new Set([...best.values()].map(({ chat }) => chat));
}

/** All groups routine runs; a search or the Routines lens lists every matching run. */
export function globalSessionRows(sessions, { tab, lens, needle, matches, isFailed, isUnread }) {
    const scoped = tab === "recent" && lens === "routines";
    const rows = sessions.filter((chat) => !chat.routineEmptyHome);

    if (needle || scoped) {
        return rows.filter(
            (chat) => (!scoped || chat.routine !== undefined) && (!needle || matches(chat)),
        );
    }

    if (lens !== "all" || tab === "archived" || tab === "priority") {
        return rows;
    }

    const picked = routinePicks(
        rows.filter((chat) => !chat.archived),
        {
            isWorking: isWorkingChat,
            isFailed,
            isUnread,
            includeIdle: true,
        },
    );

    return rows.filter((chat) => chat.routine === undefined || picked.has(chat));
}

/** Tabs can overlap: a bot's routine run belongs in all three. */
export function paneActivity(state, { isUnread, isFailed, isGroupUnread }) {
    const dots = new Set();
    const anchors = new Set(state.sessions.filter((chat) => chat.bot).map((chat) => chat.id));

    for (const chat of state.sessions) {
        if (chat.archived) {
            continue;
        }

        if (chat.routineHeld) {
            dots.add("routines");
        }

        if (
            chat.routineEmptyHome ||
            !(chat.busy || chat.waiting || isUnread(chat, state) || isFailed(chat, state))
        ) {
            continue;
        }

        if (chat.routine !== undefined) {
            dots.add("routines");
        }

        if (!chat.groupRoom) {
            markChatPanes(chat, anchors, dots);
        }
    }

    if (groupActivity(state, isGroupUnread)) {
        dots.add("bots");
    }

    return dots;
}

function groupActivity(state, isGroupUnread) {
    return state.groups?.some(
        (group) => group.waiting || group.answering || isGroupUnread(group, state),
    );
}

function markChatPanes(chat, anchors, dots) {
    if (chat.bot === undefined) {
        dots.add("sessions");
    }

    if (
        chat.bot ||
        chat.profileId ||
        chat.worksFor ||
        chat.forkedFrom?.ownerBot ||
        anchors.has(chat.forkedFrom?.id)
    ) {
        dots.add("bots");
    }
}

function compareRunCreation(a, b) {
    return (
        (b.createdAt ?? b.updatedAt ?? 0) - (a.createdAt ?? a.updatedAt ?? 0) ||
        (b.id ?? 0) - (a.id ?? 0)
    );
}

function belongsToRoutineBot(chat, profileId) {
    return (
        !chat.archived &&
        !chat.routineEmptyHome &&
        (chat.profileId === profileId ||
            chat.bot?.id === profileId ||
            chat.worksFor?.id === profileId)
    );
}

/** Latest unarchived eligible run per opted-in routine key, by creation order (`createdAt`, then `id`). */
export function optedInRoutineLatestIds(sessions, profileId, pinnedRoutineKeys = []) {
    if (!pinnedRoutineKeys?.length) {
        return new Set();
    }

    const opted = new Set(pinnedRoutineKeys);
    const latestByKey = new Map();

    for (const chat of sessions) {
        const key = belongsToRoutineBot(chat, profileId) ? routineGroupKey(chat) : null;

        if (key === null || !opted.has(key)) {
            continue;
        }

        const prev = latestByKey.get(key);

        if (!prev || compareRunCreation(chat, prev) < 0) {
            latestByKey.set(key, chat);
        }
    }

    return new Set([...latestByKey.values()].map((chat) => chat.id));
}

/**
 * Select eligible routine runs for a bot in the Bots sidebar:
 * pinned runs, latest-by-creation run of opted-in routines, one separate actionable winner
 * (`waiting > working > failed-unseen > unread`), and currently open linger, deduplicated by id.
 */
export function selectBotRoutineSessions(
    sessions,
    profileId,
    {
        pinnedIds = [],
        pinnedRoutineKeys = [],
        activeId = undefined,
        isWorking = isWorkingChat,
        isFailed = () => false,
        isUnread = () => false,
    } = {},
) {
    const pinned = new Set(pinnedIds);
    const eligible = sessions.filter(
        (chat) =>
            !chat.archived &&
            !chat.routineEmptyHome &&
            routineGroupKey(chat) !== null &&
            (chat.profileId === profileId ||
                chat.bot?.id === profileId ||
                chat.worksFor?.id === profileId),
    );
    const optedLatest = optedInRoutineLatestIds(eligible, profileId, pinnedRoutineKeys);
    const actionablePool = eligible.filter(
        (chat) => !pinned.has(chat.id) && !optedLatest.has(chat.id),
    );
    const actionable = routinePicks(actionablePool, { activeId, isWorking, isFailed, isUnread });
    const byId = new Map();

    for (const chat of eligible) {
        if (pinned.has(chat.id) || optedLatest.has(chat.id) || chat.id === activeId) {
            byId.set(chat.id, chat);
        }
    }

    for (const chat of actionable) {
        byId.set(chat.id, chat);
    }

    return [...byId.values()].sort(compareSessionRecency);
}

function topLevelDelegation(chat, parent, profileId, anchorId) {
    if (parent && !parent.archived) {
        if (belongsToBot(parent, profileId, anchorId)) {
            return true;
        }

        if (parent.bot || parent.profileId || parent.worksFor || parent.forkedFrom?.ownerBot) {
            return false;
        }
    }

    return chat.profileId === profileId || chat.worksFor?.id === profileId;
}

/**
 * Resolve active delegations for a bot (`3b-tree`):
 * - Active delegations whose parent chat is a visible root of this bot nest under that parent (`byParent`).
 * - Active delegations whose parent is this bot's hidden anchor (e.g. Om's anchor), OR whose parent belongs
 *   to no bot (e.g. group/orphan) while targeting this bot, show as top-level fallback rows (`topLevel`).
 */
export function resolveBotActiveDelegations(
    sessions,
    profileId,
    visibleIds,
    { activeId = undefined, isWorking = isWorkingChat } = {},
) {
    const byId = new Map(sessions.map((chat) => [chat.id, chat]));
    const anchor = sessions.find((chat) => chat.bot?.id === profileId);
    const anchorId = anchor?.id;
    const byParent = new Map();
    const topLevel = [];
    const seen = new Set();

    for (const chat of sessions) {
        if (!isActiveDelegation(chat, { activeId, isWorking }) || seen.has(chat.id)) {
            continue;
        }

        const parentId = chat.delegatedFrom?.id ?? chat.linkedFrom?.id;
        const parent = parentId !== undefined ? byId.get(parentId) : undefined;

        if (parent !== undefined && visibleIds.has(parent.id)) {
            seen.add(chat.id);

            if (!byParent.has(parent.id)) {
                byParent.set(parent.id, []);
            }

            byParent.get(parent.id).push(chat);
            continue;
        }

        if (chat.linkedFrom !== undefined && isDelegationChat(parent)) {
            continue;
        }

        if (topLevelDelegation(chat, parent, profileId, anchorId)) {
            seen.add(chat.id);
            topLevel.push(chat);
        }
    }

    // Under a parent: the open one first, then waiting, working or failed, each newest first.
    const order = {
        isCurrent: (chat) => activeId !== undefined && chat.id === activeId,
        isActive: (chat) => chat.waiting === true || isWorking(chat) || chat.failed === true,
        tieOf: (chat) => chat.id ?? 0,
    };

    for (const list of byParent.values()) {
        list.sort((a, b) => compareTreeSiblings(a, b, order));
    }

    topLevel.sort(compareSessionRecency);

    return { byParent, topLevel };
}

/** Unarchived sessions for this bot, most recently updated first. */
export function profileSessions(
    allSessions,
    profileId,
    {
        includeDelegations = true,
        includeRoutines = false,
        pinnedIds = [],
        pinnedRoutineKeys = [],
        activeId = undefined,
        isWorking = isWorkingChat,
        isFailed = () => false,
        isUnread = () => false,
    } = {},
) {
    const sessions = allSessions.filter((chat) => !chat.routineEmptyHome);
    const anchorId = sessions.find((chat) => chat.bot?.id === profileId)?.id;
    const direct = sessions.filter((chat) => {
        if (chat.archived) {
            return false;
        }

        if (chat.routine !== undefined) {
            return includeRoutines === "all" && belongsToBot(chat, profileId, anchorId);
        }

        if (isBotFork(chat, profileId, anchorId)) {
            return true;
        }

        return (
            (chat.bot?.id === profileId || chat.profileId === profileId) &&
            (includeDelegations || chat.botSidebarSession === true)
        );
    });
    const directIds = new Set(direct.map((chat) => chat.id));
    const routineParents = new Set(
        direct
            .map((chat) => chat.forkedFrom?.id)
            .filter((id) => id !== undefined && !directIds.has(id)),
    );
    const extraRoutineParents =
        routineParents.size === 0
            ? []
            : sessions.filter(
                  (chat) =>
                      !chat.archived && chat.routine !== undefined && routineParents.has(chat.id),
              );
    const botRoutines =
        includeRoutines === true
            ? selectBotRoutineSessions(sessions, profileId, {
                  pinnedIds,
                  pinnedRoutineKeys,
                  activeId,
                  isWorking,
                  isFailed,
                  isUnread,
              })
            : [];
    const seen = new Set(directIds);
    const combined = [...direct];

    for (const chat of [...extraRoutineParents, ...botRoutines]) {
        if (!seen.has(chat.id)) {
            seen.add(chat.id);
            combined.push(chat);
        }
    }

    return combined.sort(compareSessionRecency);
}

function isUntouchedAnchor(chat, profileId) {
    return (
        chat.bot?.id === profileId &&
        !chat.busy &&
        !chat.waiting &&
        (!chat.title || chat.title === chat.bot.name)
    );
}

/** All eligible unarchived sessions for this bot in sidebar order (excluding untouched anchors and Om's own anchor). */
export function allSidebarProfileSessions(
    sessions,
    profileId,
    {
        includeDelegations = false,
        includeRoutines = false,
        pinnedIds = [],
        pinnedRoutineKeys = [],
        activeId = undefined,
        isWorking = isWorkingChat,
        isFailed = () => false,
        isUnread = () => false,
    } = {},
) {
    const pinned = new Set(pinnedIds);
    const base = profileSessions(sessions, profileId, {
        includeDelegations,
        includeRoutines,
        pinnedIds,
        pinnedRoutineKeys,
        activeId,
        isWorking,
        isFailed,
        isUnread,
    }).filter((chat) => chat.bot?.main !== true && !isUntouchedAnchor(chat, profileId));

    const visibleIds = new Set(base.map((chat) => chat.id));
    const { topLevel: fallbackDelegations } = resolveBotActiveDelegations(
        sessions,
        profileId,
        visibleIds,
        { activeId, isWorking },
    );

    const list = [...base];

    for (const chat of fallbackDelegations) {
        if (!visibleIds.has(chat.id)) {
            visibleIds.add(chat.id);
            list.push(chat);
        }
    }

    list.sort(compareSessionRecency);

    if (pinned.size === 0) {
        return list;
    }

    return [
        ...list.filter((chat) => pinned.has(chat.id)),
        ...list.filter((chat) => !pinned.has(chat.id)),
    ];
}

function branchIsUrgent(
    chat,
    childrenByParent,
    delegationsByParent,
    { activeId, isWorking, isFailed },
) {
    if (
        chat.waiting === true ||
        isWorking(chat) ||
        isFailed(chat) ||
        (activeId !== undefined && chat.id === activeId)
    ) {
        return true;
    }

    const kids = childrenByParent.get(chat.id);

    if (
        kids?.some(
            (kid) =>
                kid.waiting === true ||
                isWorking(kid) ||
                isFailed(kid) ||
                (activeId !== undefined && kid.id === activeId),
        )
    ) {
        return true;
    }

    const dels = delegationsByParent?.get(chat.id);

    return Boolean(dels && dels.length > 0);
}

function branchIsUnread(chat, childrenByParent, { isUnread }) {
    if (isUnread(chat)) {
        return true;
    }

    const kids = childrenByParent.get(chat.id);

    return Boolean(kids?.some((kid) => isUnread(kid)));
}

/**
 * Keep the recent slots even when some are busy; pinned, urgent, unread, active, and branches with hot forks/delegations
 * stay visible past the cap.
 */
export function sidebarProfileSessions(
    sessions,
    profileId,
    count,
    {
        includeDelegations = false,
        includeRoutines = false,
        pinnedIds = [],
        pinnedRoutineKeys = [],
        activeId = undefined,
        isWorking = isWorkingChat,
        isFailed = () => false,
        isUnread = () => false,
    } = {},
) {
    const pinned = new Set(pinnedIds);
    const optedIn = optedInRoutineLatestIds(sessions, profileId, pinnedRoutineKeys);
    const all = allSidebarProfileSessions(sessions, profileId, {
        includeDelegations,
        includeRoutines,
        pinnedIds,
        pinnedRoutineKeys,
        activeId,
        isWorking,
        isFailed,
        isUnread,
    });
    const { roots, childrenByParent } = groupDirectForks(all, { pinnedIds });
    const rootIds = new Set(roots.map((chat) => chat.id));
    const { byParent: delegationsByParent } = resolveBotActiveDelegations(
        sessions,
        profileId,
        rootIds,
        { activeId, isWorking },
    );

    return roots.filter((chat, index) => {
        if (index < count || pinned.has(chat.id) || optedIn.has(chat.id)) {
            return true;
        }

        return (
            branchIsUrgent(chat, childrenByParent, delegationsByParent, {
                activeId,
                isWorking,
                isFailed,
            }) || branchIsUnread(chat, childrenByParent, { isUnread })
        );
    });
}

/**
 * Selective peek list for a collapsed bot (`1a` + `5.2a`):
 * - Always keeps all urgent/active rows (waiting, working, failed-unseen, active linger, active delegation parents).
 * - Keeps pure-unread rows up to `unreadCap` (default 5), or all when `showAllUnread` is true, preserving order.
 */
export function collapsedBotSessions(
    roots,
    {
        childrenByParent = new Map(),
        delegationsByParent = new Map(),
        activeId = undefined,
        isWorking = isWorkingChat,
        isFailed = () => false,
        isUnread = () => false,
        unreadCap = SIDEBAR_COLLAPSED_UNREAD_CAP,
        showAllUnread = false,
    } = {},
) {
    const chats = [];
    let totalUnreadCount = 0;
    let shownUnreadCount = 0;

    for (const chat of roots) {
        if (
            branchIsUrgent(chat, childrenByParent, delegationsByParent, {
                activeId,
                isWorking,
                isFailed,
            })
        ) {
            chats.push(chat);
            continue;
        }

        if (branchIsUnread(chat, childrenByParent, { isUnread })) {
            totalUnreadCount += 1;

            if (showAllUnread || shownUnreadCount < unreadCap) {
                chats.push(chat);
                shownUnreadCount += 1;
            }
        }
    }

    return {
        chats,
        totalUnreadCount,
        hiddenUnreadCount: Math.max(0, totalUnreadCount - shownUnreadCount),
    };
}

/**
 * Cap expanded inline sidebar sessions to `limit` (default 10), keeping pinned and active/running
 * sessions (or parents of running/active forks) at the top when the bot has more than `limit` total sessions.
 */
export function expandedSidebarProfileSessions(
    allChats,
    {
        pinnedIds = [],
        activeId = undefined,
        limit = SIDEBAR_EXPANDED_MAX,
        priorityPredicate = null,
    } = {},
) {
    if (allChats.length <= limit) {
        return allChats;
    }

    const pinned = new Set(pinnedIds);
    const pinnedChats = allChats.filter((chat) => pinned.has(chat.id));
    const rest = allChats.filter((chat) => !pinned.has(chat.id));
    const isPriority = (chat) =>
        chat.id === activeId ||
        chat.busy === true ||
        chat.waiting === true ||
        (typeof priorityPredicate === "function" && priorityPredicate(chat));
    const priority = rest.filter(isPriority);
    const others = rest.filter((chat) => !isPriority(chat));
    const ordered = [...pinnedChats, ...priority, ...others];

    return ordered.slice(0, Math.max(limit, pinnedChats.length + priority.length));
}

function directBotId(chat) {
    return chat?.bot?.id ?? chat?.profileId ?? chat?.worksFor?.id;
}

function ownerProfileId(chat, sessions) {
    const parentId = chat.delegatedFrom?.id ?? chat.linkedFrom?.id;
    const parent =
        parentId !== undefined ? sessions.find((item) => item.id === parentId) : undefined;

    return directBotId(parent) ?? directBotId(chat) ?? chat.forkedFrom?.ownerBot?.botId;
}

/**
 * Whether the Bots list shows this session: a bot's own session (its row), a visible root under the bot,
 * a direct fork or active delegation nested under a visible root right now, or a bot routine while open/eligible.
 */
export function inBotList(
    chat,
    sessions,
    count,
    {
        includeDelegations = false,
        includeRoutines = true,
        pinnedIds = [],
        pinnedByBot = undefined,
        pinnedRoutineKeys = [],
        activeId = undefined,
        isWorking = isWorkingChat,
        isFailed = () => false,
        isUnread = () => false,
    } = {},
) {
    if (chat.bot !== undefined) {
        return true;
    }

    const profileId = ownerProfileId(chat, sessions);

    if (profileId === undefined) {
        return false;
    }

    const resolvedPins = pinnedByBot?.[profileId] ?? pinnedIds;
    const all = allSidebarProfileSessions(sessions, profileId, {
        includeDelegations,
        includeRoutines,
        pinnedIds: resolvedPins,
        pinnedRoutineKeys,
        activeId,
        isWorking,
        isFailed,
        isUnread,
    });
    const { roots, childrenByParent } = groupDirectForks(all, { pinnedIds: resolvedPins });
    const rootIds = new Set(roots.map((item) => item.id));
    const { byParent: delegationsByParent } = resolveBotActiveDelegations(
        sessions,
        profileId,
        rootIds,
        { activeId, isWorking },
    );
    const visibleRoots = sidebarProfileSessions(sessions, profileId, count, {
        includeDelegations,
        includeRoutines,
        pinnedIds: resolvedPins,
        pinnedRoutineKeys,
        activeId,
        isWorking,
        isFailed,
        isUnread,
    });

    return visibleRoots.some(
        (root) =>
            root.id === chat.id ||
            (childrenByParent.get(root.id)?.some((kid) => kid.id === chat.id) ?? false) ||
            (delegationsByParent.get(root.id)?.some((del) => del.id === chat.id) ?? false),
    );
}
