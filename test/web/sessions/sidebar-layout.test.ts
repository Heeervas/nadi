import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import {
    assignItemToFolder,
    botKey,
    createFolder,
    defaultSidebarLayout,
    deleteFolder,
    folderKey,
    folderOfItem,
    folderRailAbbr,
    groupKey,
    isItemPinned,
    isPulsePinned,
    isRoutinePinned,
    isValidRoutineKey,
    moveItemInFolder,
    moveTopOrder,
    normalizeSidebarLayout,
    parseSidebarLayout,
    pinnedSessionIds,
    renameFolder,
    resolveSidebarItems,
    setSidebarFilter,
    toggleFolderCollapsed,
    toggleFolderSeparator,
    togglePinnedCollapsed,
    togglePinnedItem,
    togglePinnedPulse,
    togglePinnedRoutine,
    togglePinnedSession,
    // @ts-expect-error: a browser module, without types.
} from "../../../web/sessions/list/sidebar-layout.js";
import {
    collapsedBotSessions,
    expandedSidebarProfileSessions,
    globalSessionRows,
    inBotList,
    optedInRoutineLatestIds,
    paneActivity,
    profileSessions,
    resolveBotActiveDelegations,
    selectBotRoutineSessions,
    SIDEBAR_COLLAPSED_UNREAD_CAP,
    SIDEBAR_EXPANDED_MAX,
    sidebarProfileSessions,
    // @ts-expect-error: a browser module, without types.
} from "../../../web/bots/profile-session-list.js";

/** A layout as it comes back from where it was saved. */
const saved = (layout: unknown) => parseSidebarLayout(JSON.stringify(layout));

test("pin/unpin, pinned collapse, and filter independence of Pinned strip", () => {
    let layout = defaultSidebarLayout();

    layout = togglePinnedItem(layout, botKey("work"));
    layout = togglePinnedItem(layout, groupKey("launch"));
    assert.equal(isItemPinned(layout, botKey("work")), true);
    assert.equal(isItemPinned(layout, groupKey("launch")), true);

    // Switching filter to Bots or Groups must NEVER hide items in the Pinned strip.
    const botsOnly = resolveSidebarItems(setSidebarFilter(layout, "bots"), {
        botIds: ["work", "scout"],
        groupIds: ["launch", "design"],
    });

    assert.deepEqual(botsOnly.pinnedKeys, ["bot:work", "group:launch"]);
    assert.deepEqual(botsOnly.unfolderedBots, ["bot:work", "bot:scout"]);
    assert.deepEqual(botsOnly.unfolderedGroups, []);

    const groupsOnly = resolveSidebarItems(setSidebarFilter(layout, "groups"), {
        botIds: ["work", "scout"],
        groupIds: ["launch", "design"],
    });

    assert.deepEqual(groupsOnly.pinnedKeys, ["bot:work", "group:launch"]);
    assert.deepEqual(groupsOnly.unfolderedBots, []);
    assert.deepEqual(groupsOnly.unfolderedGroups, ["group:launch", "group:design"]);

    layout = togglePinnedCollapsed(layout);
    assert.equal(layout.pinnedCollapsed, true);
    layout = togglePinnedItem(layout, botKey("work"));
    assert.deepEqual(layout.pinned, ["group:launch"]);
});

test("folder CRUD, mixed bot+group membership, separators, and non-destructive delete", () => {
    let layout = defaultSidebarLayout();

    layout = createFolder(layout, "Core Ops");
    const folderId = layout.folders[0].id;

    assert.equal(layout.folders[0].name, "Core Ops");
    assert.equal(layout.folders[0].collapsed, false);
    assert.equal(layout.folders[0].separatorAfter, false);

    layout = assignItemToFolder(layout, botKey("work"), folderId);
    layout = assignItemToFolder(layout, groupKey("launch"), folderId);
    assert.equal(folderOfItem(layout, botKey("work")), folderId);
    assert.equal(folderOfItem(layout, groupKey("launch")), folderId);

    layout = toggleFolderSeparator(layout, folderId);
    layout = toggleFolderCollapsed(layout, folderId);
    layout = renameFolder(layout, folderId, "Operations");
    assert.equal(layout.folders[0].name, "Operations");
    assert.equal(layout.folders[0].collapsed, true);
    assert.equal(layout.folders[0].separatorAfter, true);

    // Moving an item to another folder enforces single-folder membership.
    layout = createFolder(layout, "Research");
    const secondId = layout.folders[1].id;

    layout = assignItemToFolder(layout, botKey("work"), secondId);
    assert.equal(folderOfItem(layout, botKey("work")), secondId);
    assert.deepEqual(layout.folders[0].items, ["group:launch"]);
    assert.deepEqual(layout.folders[1].items, ["bot:work"]);

    // Filter projects mixed folder cleanly without mutating layout.
    const groupsView = resolveSidebarItems(setSidebarFilter(layout, "groups"), {
        botIds: ["work", "scout"],
        groupIds: ["launch", "design"],
    });

    assert.equal(groupsView.folders.length, 1);
    assert.equal(groupsView.folders[0].id, folderId);
    assert.deepEqual(groupsView.folders[0].items, ["group:launch"]);
    assert.deepEqual(groupsView.unfolderedGroups, ["group:design"]);

    // Deleting a folder returns its items to unfoldered and preserves pins.
    layout = togglePinnedItem(layout, groupKey("launch"));
    layout = deleteFolder(layout, folderId);
    assert.equal(layout.folders.length, 1);
    assert.equal(folderOfItem(layout, groupKey("launch")), null);
    assert.equal(isItemPinned(layout, groupKey("launch")), true);

    const afterDelete = resolveSidebarItems(layout, {
        botIds: ["work", "scout"],
        groupIds: ["launch"],
    });

    assert.deepEqual(afterDelete.unfolderedGroups, ["group:launch"]);
    assert.deepEqual(afterDelete.unfolderedBots, ["bot:scout"]);
});

test("persistence round-trip, malformed storage recovery, and late groups", () => {
    assert.deepEqual(parseSidebarLayout("{not valid json"), defaultSidebarLayout());

    let layout = createFolder(defaultSidebarLayout(), "Work");
    const folderId = layout.folders[0].id;

    layout = togglePinnedItem(layout, botKey("work"));
    layout = togglePinnedItem(layout, groupKey("g1"));
    layout = assignItemToFolder(layout, botKey("work"), folderId);
    layout = assignItemToFolder(layout, groupKey("g1"), folderId);
    layout = toggleFolderSeparator(layout, folderId);
    layout = setSidebarFilter(layout, "bots");

    assert.deepEqual(saved(layout), layout);

    // Rendering while groups are not yet loaded hides them visually WITHOUT mutating saved layout.
    const beforeGroupsLoad = resolveSidebarItems(layout, { botIds: ["work"], groupIds: [] });

    assert.deepEqual(beforeGroupsLoad.pinnedKeys, ["bot:work"]);
    assert.deepEqual(layout.pinned, ["bot:work", "group:g1"]);

    // Normalization strips invalid keys and deduplicates across folders.
    const normalized = normalizeSidebarLayout({
        pinned: ["bot:a", "bad:x", "bot:a", "group:"],
        filter: "invalid",
        folders: [
            { id: "f1", name: " One ", items: ["bot:a", "group:g1", "bad"] },
            { id: "f2", name: "Two", items: ["bot:a", "group:g2"] },
            { id: "f1", name: "Duplicate id", items: ["bot:b"] },
        ],
    });

    assert.deepEqual(normalized.pinned, ["bot:a"]);
    assert.equal(normalized.filter, "all");
    assert.equal(normalized.folders.length, 2);
    assert.deepEqual(normalized.folders[0].items, ["bot:a", "group:g1"]);
    assert.deepEqual(normalized.folders[1].items, ["group:g2"]);
});

test("per-bot pinned sessions persist, sort first, stay past cap, and include Om forks", () => {
    let layout = togglePinnedSession(defaultSidebarLayout(), "om", 42);

    layout = togglePinnedSession(layout, "om", 99);
    assert.deepEqual(pinnedSessionIds(layout, "om"), [99, 42]);
    assert.deepEqual(pinnedSessionIds(saved(layout), "om"), [99, 42]);

    const sessions = [
        { id: 3, bot: { id: "om", name: "Om", main: true }, updatedAt: 500 },
        { id: 10, forkedFrom: { id: 3, ownerBot: { botId: "om" } }, updatedAt: 400 },
        { id: 11, forkedFrom: { id: 3, ownerBot: { botId: "om" } }, updatedAt: 300 },
        { id: 42, forkedFrom: { id: 3 }, updatedAt: 100 },
    ];
    const shown = sidebarProfileSessions(sessions, "om", 2, {
        pinnedIds: pinnedSessionIds(layout, "om"),
    });

    assert.deepEqual(
        shown.map((s: { id: number }) => s.id),
        [42, 10],
    );

    const pastCap = sidebarProfileSessions(sessions, "om", 1, {
        pinnedIds: [11, 42],
    });

    assert.deepEqual(
        pastCap.map((s: { id: number }) => s.id),
        [11, 42],
    );

    layout = togglePinnedSession(layout, "om", 42);
    assert.deepEqual(pinnedSessionIds(layout, "om"), [99]);
});

test("folderRailAbbr builds crisp 3-char uppercase pills", () => {
    assert.equal(folderRailAbbr("  Work  "), "WOR");
    assert.equal(folderRailAbbr("Research"), "RES");
    assert.equal(folderRailAbbr("ai"), "AI");
    assert.equal(folderRailAbbr(""), "");
});

test("topOrder seeds cleanly, supports mixed folder+bot+group reorder, preserves filtered entries, and persists", () => {
    let layout = createFolder(defaultSidebarLayout(), "Core");
    const coreId = layout.folders[0].id;

    layout = createFolder(layout, "Lab");
    const labId = layout.folders[1].id;

    layout = assignItemToFolder(layout, botKey("inside"), coreId);

    // Default seeding without topOrder: folders first, then unfoldered bots (in botOrder), then groups.
    const initial = resolveSidebarItems(layout, {
        botIds: ["inside", "alpha", "beta"],
        groupIds: ["ops"],
    });

    assert.deepEqual(
        initial.topEntries.map((entry: { key: string }) => entry.key),
        [folderKey(coreId), folderKey(labId), botKey("alpha"), botKey("beta"), groupKey("ops")],
    );

    // Move loose bot `alpha` above `Core` folder, then move `ops` group between `Core` and `Lab`.
    let visible = initial.topEntries.map((entry: { key: string }) => entry.key);

    layout = moveTopOrder(layout, visible, botKey("alpha"), 0);
    const afterBotUp = resolveSidebarItems(layout, {
        botIds: ["inside", "alpha", "beta"],
        groupIds: ["ops"],
    });

    visible = afterBotUp.topEntries.map((entry: { key: string }) => entry.key);
    assert.deepEqual(visible, [
        botKey("alpha"),
        folderKey(coreId),
        folderKey(labId),
        botKey("beta"),
        groupKey("ops"),
    ]);

    layout = moveTopOrder(layout, visible, groupKey("ops"), 2);
    const afterGroupMid = resolveSidebarItems(layout, {
        botIds: ["inside", "alpha", "beta"],
        groupIds: ["ops"],
    });

    assert.deepEqual(
        afterGroupMid.topEntries.map((entry: { key: string }) => entry.key),
        [botKey("alpha"), folderKey(coreId), groupKey("ops"), folderKey(labId), botKey("beta")],
    );

    // Persistence round-trip keeps topOrder intact and strips orphaned folder keys.
    assert.deepEqual(saved(layout).topOrder, layout.topOrder);

    const withOrphan = normalizeSidebarLayout({
        ...layout,
        topOrder: ["folder:gone", ...layout.topOrder, "bad:key", botKey("alpha")],
    });

    assert.deepEqual(withOrphan.topOrder, layout.topOrder);

    // Reordering while filtered to `bots` preserves hidden `ops` group's slot.
    const botsFiltered = resolveSidebarItems(setSidebarFilter(layout, "bots"), {
        botIds: ["inside", "alpha", "beta"],
        groupIds: ["ops"],
    });
    const botVisible = botsFiltered.topEntries.map((entry: { key: string }) => entry.key);

    layout = moveTopOrder(layout, botVisible, botKey("beta"), 0);
    const fullAfterFilteredMove = resolveSidebarItems(layout, {
        botIds: ["inside", "alpha", "beta"],
        groupIds: ["ops"],
    });

    assert.equal(fullAfterFilteredMove.topEntries[0].key, botKey("beta"));
    assert.equal(fullAfterFilteredMove.topEntries[2].key, groupKey("ops"));

    // Deleting a folder removes its folder key from topOrder.
    layout = deleteFolder(layout, labId);
    assert.equal(layout.topOrder.includes(folderKey(labId)), false);
});

test("expandedSidebarProfileSessions caps inline sessions at 10 while keeping pinned and active at top", () => {
    assert.equal(SIDEBAR_EXPANDED_MAX, 10);

    const sessions = Array.from({ length: 12 }, (_, idx) => ({
        id: 100 - idx,
        updatedAt: 1000 - idx,
        busy: idx === 10,
    }));
    const expanded = expandedSidebarProfileSessions(
        // Put pinned session id=90 first, matching allSidebarProfileSessions output.
        [sessions[10], ...sessions.filter((_, idx) => idx !== 10)],
        { pinnedIds: [90], activeId: 89, limit: SIDEBAR_EXPANDED_MAX },
    );

    assert.equal(expanded.length, 10);
    assert.equal(expanded[0].id, 90);
    assert.equal(expanded[1].id, 89);

    // Lists of <= 10 sessions preserve their full order untouched.
    const shortList = sessions.slice(0, 7);

    assert.deepEqual(
        expandedSidebarProfileSessions(shortList, { activeId: shortList[6]?.id }).map(
            (chat: { id: number }) => chat.id,
        ),
        shortList.map((chat) => chat.id),
    );
});

test("moveItemInFolder reorders bots and groups inside a folder, respects bounds, and preserves filtered entries", () => {
    let layout = createFolder(defaultSidebarLayout(), "Ops");
    const opsId = layout.folders[0].id;

    layout = assignItemToFolder(layout, botKey("alpha"), opsId);
    layout = assignItemToFolder(layout, groupKey("standup"), opsId);
    layout = assignItemToFolder(layout, botKey("beta"), opsId);

    // Boundary and invalid moves are safe no-ops.
    assert.deepEqual(moveItemInFolder(layout, opsId, botKey("alpha"), -1).folders[0].items, [
        "bot:alpha",
        "group:standup",
        "bot:beta",
    ]);
    assert.deepEqual(moveItemInFolder(layout, opsId, botKey("beta"), 1).folders[0].items, [
        "bot:alpha",
        "group:standup",
        "bot:beta",
    ]);
    assert.deepEqual(moveItemInFolder(layout, "missing", botKey("alpha"), 1), layout);

    // Move bottom bot up one slot, then move top bot down one slot.
    layout = moveItemInFolder(layout, opsId, botKey("beta"), -1);
    assert.deepEqual(layout.folders[0].items, ["bot:alpha", "bot:beta", "group:standup"]);

    layout = moveItemInFolder(layout, opsId, botKey("alpha"), 1);
    assert.deepEqual(layout.folders[0].items, ["bot:beta", "bot:alpha", "group:standup"]);

    // Moving while filtered to bots preserves hidden group's slot.
    layout = moveItemInFolder(layout, opsId, botKey("alpha"), -1, [
        botKey("beta"),
        botKey("alpha"),
    ]);
    assert.deepEqual(layout.folders[0].items, ["bot:alpha", "bot:beta", "group:standup"]);

    // Persists cleanly through storage round-trip.
    assert.deepEqual(saved(layout).folders[0].items, ["bot:alpha", "bot:beta", "group:standup"]);
});

test("collapsedBotSessions keeps urgent/active rows and caps pure unreads at 5", () => {
    assert.equal(SIDEBAR_COLLAPSED_UNREAD_CAP, 5);
    const unreadIds = new Set([10, 11, 12, 13, 14, 15, 16, 17]);
    const roots = [
        { id: 1, waiting: true, updatedAt: 900 },
        { id: 2, busy: true, updatedAt: 850 },
        ...Array.from(unreadIds, (id) => ({ id, updatedAt: 800 - id })),
        { id: 99, updatedAt: 50 }, // idle, active linger
        { id: 100, updatedAt: 40 }, // idle, hidden
    ];
    const peek = collapsedBotSessions(roots, {
        activeId: 99,
        isUnread: (c: { id: number }) => unreadIds.has(c.id),
    });

    assert.deepEqual(
        peek.chats.map((c: { id: number }) => c.id),
        [1, 2, 10, 11, 12, 13, 14, 99],
    );
    assert.equal(peek.hiddenUnreadCount, 3);
    assert.equal(peek.totalUnreadCount, 8);

    const expanded = collapsedBotSessions(roots, {
        activeId: 99,
        isUnread: (c: { id: number }) => unreadIds.has(c.id),
        showAllUnread: true,
    });

    assert.equal(expanded.hiddenUnreadCount, 0);
    assert.equal(expanded.chats.length, 11);
});

test("selectBotRoutineSessions picks max 1 per routine by waiting > working > failed > unread and newest", () => {
    const unread = new Set([201, 202, 205]);
    const sessions = [
        // Routine A (home 50, sched s1): older working beats newer unread
        {
            id: 201,
            profileId: "om",
            routine: "s1",
            routineRun: { home: 50, schedule: "s1" },
            updatedAt: 900,
        },
        {
            id: 202,
            profileId: "om",
            routine: "s1",
            routineRun: { home: 50, schedule: "s1" },
            busy: true,
            updatedAt: 800,
        },
        // Routine B (home 50, sched s2): waiting beats working
        {
            id: 203,
            profileId: "om",
            routine: "s2",
            routineRun: { home: 50, schedule: "s2" },
            busy: true,
            updatedAt: 950,
        },
        {
            id: 204,
            profileId: "om",
            routine: "s2",
            routineRun: { home: 50, schedule: "s2" },
            waiting: true,
            updatedAt: 700,
        },
        // Routine C (dedicated home 205): unread included; idle routine 206 excluded
        { id: 205, profileId: "om", routine: "s3", updatedAt: 600 },
        { id: 206, profileId: "om", routine: "s4", updatedAt: 500 },
    ];
    const picked = selectBotRoutineSessions(sessions, "om", {
        isUnread: (c: { id: number }) => unread.has(c.id),
    });

    assert.deepEqual(
        picked.map((c: { id: number }) => c.id),
        [202, 204, 205],
    );
    // Active linger keeps an open routine run even when idle.
    const lingering = selectBotRoutineSessions(sessions, "om", {
        activeId: 206,
        isUnread: (c: { id: number }) => unread.has(c.id),
    });

    assert.equal(
        lingering.some((c: { id: number }) => c.id === 206),
        true,
    );
});

test("selectBotRoutineSessions retains pinned routine runs without stealing actionable slot", () => {
    const pinnedSessions = [
        { id: 1, bot: { id: "om", name: "Om", main: true }, updatedAt: 2000 },
        { id: 10, profileId: "om", botSidebarSession: true, updatedAt: 1900 },
        { id: 11, profileId: "om", botSidebarSession: true, updatedAt: 1800 },
        {
            id: 301,
            profileId: "om",
            routine: "s1",
            routineRun: { home: 40, schedule: "s1" },
            updatedAt: 500,
        },
        {
            id: 302,
            profileId: "om",
            routine: "s1",
            routineRun: { home: 40, schedule: "s1" },
            failed: true,
            updatedAt: 1500,
        },
    ];
    const pickedWithPin = selectBotRoutineSessions(pinnedSessions, "om", {
        pinnedIds: [301],
        isFailed: (c: { id: number }) => c.id === 301 || c.id === 302,
    });

    assert.deepEqual(
        pickedWithPin.map((c: { id: number }) => c.id),
        [302, 301],
    );
    assert.equal(
        inBotList(pinnedSessions[3], pinnedSessions, 1, {
            pinnedByBot: { om: [301] },
        }),
        true,
    );
});

test("opted-in routines select latest run by createdAt, bypass recent caps, and keep single-chat routines", () => {
    const base = normalizeSidebarLayout({
        pinnedRoutines: ["40:s1", "1:constructor", "0:bad"],
        pinnedPulses: ["om", "__proto__"],
    });

    assert.deepEqual(base.pinnedRoutines, ["40:s1"]);
    assert.deepEqual(base.pinnedPulses, ["om"]);
    assert.equal(isValidRoutineKey("40:s1"), true);
    assert.equal(isValidRoutineKey("1:constructor"), false);
    assert.equal(isRoutinePinned(togglePinnedRoutine(base, "50:s2"), "50:s2"), true);
    assert.equal(isPulsePinned(togglePinnedPulse(base, "work"), "work"), true);

    const sessions = [
        { id: 1, bot: { id: "om", name: "Om", main: true }, updatedAt: 5000 },
        { id: 10, profileId: "om", botSidebarSession: true, createdAt: 4000, updatedAt: 4000 },
        { id: 11, profileId: "om", botSidebarSession: true, createdAt: 3000, updatedAt: 3000 },
        {
            id: 401,
            profileId: "om",
            routine: "s1",
            routineRun: { home: 40, schedule: "s1" },
            createdAt: 1000,
            updatedAt: 4500,
        },
        {
            id: 402,
            profileId: "om",
            routine: "s1",
            routineRun: { home: 40, schedule: "s1" },
            createdAt: 2000,
            updatedAt: 2000,
        },
        { id: 500, profileId: "om", routine: "s2", createdAt: 1500, updatedAt: 1500 },
    ];
    const latest = optedInRoutineLatestIds(sessions, "om", ["40:s1", "500:s2"]);

    assert.deepEqual([...latest].sort(), [402, 500]);
    const visible = sidebarProfileSessions(sessions, "om", 1, {
        includeRoutines: true,
        pinnedRoutineKeys: ["40:s1", "500:s2"],
    });

    assert.equal(
        visible.some((c: { id: number }) => c.id === 402),
        true,
        "opted-in latest run bypasses recent cap",
    );
    assert.equal(
        visible.some((c: { id: number }) => c.id === 401),
        false,
        "older replied run does not hijack opted-in latest slot",
    );
    assert.equal(
        visible.some((c: { id: number }) => c.id === 500),
        true,
        "single-chat opted-in routine stays visible",
    );
    assert.equal(inBotList(sessions[4], sessions, 1, { pinnedRoutineKeys: ["40:s1"] }), true);
    const bothActionable = selectBotRoutineSessions(sessions, "om", {
        pinnedRoutineKeys: ["40:s1"],
        isFailed: (c: { id: number }) => c.id === 401 || c.id === 402,
    });

    assert.equal(
        bothActionable.some((c: { id: number }) => c.id === 401),
        true,
        "separate actionable run survives beside actionable opted-in latest run",
    );
    assert.equal(
        bothActionable.some((c: { id: number }) => c.id === 402),
        true,
    );
});

test("resolveBotActiveDelegations nests working/waiting delegations under caller chat (3b-tree) and lingers open", () => {
    const sessions = [
        { id: 1, bot: { id: "om", name: "Om", main: true }, updatedAt: 1000 },
        { id: 2, bot: { id: "res", name: "Researcher" }, updatedAt: 900 },
        { id: 10, profileId: "om", botSidebarSession: true, title: "Q4 Plan", updatedAt: 800 },
        { id: 50, profileId: "res", delegatedFrom: { id: 10 }, busy: true, updatedAt: 850 },
        { id: 51, profileId: "res", delegatedFrom: { id: 10 }, waiting: true, updatedAt: 840 },
        { id: 52, profileId: "res", delegatedFrom: { id: 10 }, updatedAt: 830 }, // finished
        { id: 54, worksFor: { id: "res" }, linkedFrom: { id: 50 }, busy: true, updatedAt: 835 },
        { id: 53, profileId: "res", delegatedFrom: { id: 1 }, busy: true, updatedAt: 820 }, // from hidden Om anchor
    ];

    const omDels = resolveBotActiveDelegations(sessions, "om", new Set([10]), {});

    assert.deepEqual(
        (omDels.byParent.get(10) ?? []).map((c: { id: number }) => c.id),
        [50, 51],
    );
    assert.deepEqual(
        omDels.topLevel.map((c: { id: number }) => c.id),
        [53],
    );
    // Recipient bot does not duplicate delegations whose parent belongs to Om.
    const resDels = resolveBotActiveDelegations(sessions, "res", new Set(), {});

    assert.equal(resDels.topLevel.length, 0);
    const visible = resolveBotActiveDelegations(sessions, "res", new Set([50]), {});

    assert.equal(visible.byParent.get(50)?.[0].id, 54);
    // Finished delegation lingers while open (activeId = 52) and stays in Bots list.
    const omLinger = resolveBotActiveDelegations(sessions, "om", new Set([10]), { activeId: 52 });

    // The open one first, then the active ones newest first.
    assert.deepEqual(
        (omLinger.byParent.get(10) ?? []).map((c: { id: number }) => c.id),
        [52, 50, 51],
    );
    assert.equal(inBotList(sessions[3], sessions, 5), true);
    assert.equal(inBotList(sessions[5], sessions, 5), false);
    assert.equal(inBotList(sessions[5], sessions, 5, { activeId: 52 }), true);
});

const signals = {
    isUnread: (chat: { id: number }) => chat.id === 2,
    isFailed: (chat: { id: number }) => chat.id === 3,
    isGroupUnread: (group: { id: string }) => group.id === "unread",
};
const routine = { profileId: "om", routine: "daily", title: "News" };
const emptyHome = { ...routine, id: 1, routineEmptyHome: true, waiting: true };
const daily = { ...routine, routineRun: { home: 1, schedule: "daily" } };

test("PaneTabs signal unread and failed bot runs, holds, and group work, not empty or archived chats", () => {
    const dots = (sessions: unknown[], groups: unknown[] = []) =>
        [...paneActivity({ sessions, groups }, signals)].sort();

    for (const id of [2, 3]) {
        assert.deepEqual(dots([{ ...daily, id }]), ["bots", "routines", "sessions"]);
    }

    assert.deepEqual(
        dots([emptyHome, { ...daily, id: 2, archived: true }, { id: 3, groupRoom: {} }]),
        [],
    );
    assert.deepEqual(dots([{ ...emptyHome, routineHeld: true }]), ["routines"]);
    assert.deepEqual(dots([{ id: 2 }]), ["sessions"]);
    assert.deepEqual(dots([{ id: 2, bot: { id: "om" } }]), ["bots"]);
    assert.deepEqual(dots([], [{ id: "unread" }]), ["bots"]);
    assert.deepEqual(dots([], [{ answering: true }]), ["bots"]);
});

test("All picks the most urgent run or newest idle run; search, Routines and View all keep every match", () => {
    const rows = [
        emptyHome,
        { ...daily, id: 2, updatedAt: 20 },
        { ...daily, id: 3, updatedAt: 10 },
        { ...routine, id: 4, title: "Weather", routine: "forecast", updatedAt: 1 },
        {
            ...routine,
            id: 5,
            title: "Weather",
            routine: "forecast",
            routineRun: { home: 4, schedule: "forecast" },
            updatedAt: 5,
        },
        { id: 6, title: "News" },
    ];
    const ids = (list: { id: number }[]) => list.map(({ id }) => id);
    const show = (lens: string, needle = "") =>
        ids(
            globalSessionRows(rows, {
                ...signals,
                tab: "recent",
                lens,
                needle,
                matches: (chat: { title: string }) => chat.title.toLowerCase().includes(needle),
            }),
        );

    assert.deepEqual(show("all"), [3, 5, 6]);
    assert.deepEqual(show("all", "news"), [2, 3, 6]);
    assert.deepEqual(show("routines"), [2, 3, 4, 5]);
    assert.deepEqual(show("routines", "news"), [2, 3]);
    assert.deepEqual(ids(selectBotRoutineSessions(rows, "om", signals)), [3]);
    assert.deepEqual(ids(profileSessions(rows, "om", { includeRoutines: "all" })), [2, 3, 5, 4]);
});

// Render the actual htm components, replacing only browser shell dependencies.
async function routineViews() {
    const stub = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;
    const store = stub(`
        export const store = {state: { users: [{id:'guest', sessions:[5]}] }};
        export const actions = {}, api = null, scoped = () => false, opened = [];
        export const navigate = id => opened.push(id);
    `);
    const ui = stub(`
        import htm from ${JSON.stringify(import.meta.resolve("htm"))};
        export const Icon = 'icon', formatWhen = String;
        export const html = htm.bind((type, props, ...children) => typeof type === 'function'
            ? type({...props, children}) : {type, ...props, children: children.flat().filter(Boolean)});
    `);
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier.endsWith("/stream/store.js")) {
                return { url: store, shortCircuit: true };
            }

            if (specifier.endsWith("/shell/ui.js")) {
                return { url: ui, shortCircuit: true };
            }

            if (specifier.endsWith("/shell/controls.js")) {
                return { url: stub("export const InfoTip = 'tip';"), shortCircuit: true };
            }

            return next(specifier, context);
        },
    });
    const load = (path: string) => import(new URL(`../../../web/${path}.js`, import.meta.url).href);

    try {
        return {
            ...(await load("triggers/routine-fields")),
            ...(await load("triggers/routine-page/activity")),
            ...(await load("access/gate-ui")),
            ...(await import(store)),
        };
    } finally {
        hooks.deregister();
    }
}

test("script creation distinguishes own chat from fresh; program choices exclude unrelated and shared chats", async () => {
    const { buildRoutinePayload, RunChatSelect } = await routineViews();
    const fields = { script: true, title: "News", when: "daily", gate: "news" };

    assert.equal(buildRoutinePayload({ ...fields, runIn: null }).keepHome, true);
    assert.equal(buildRoutinePayload({ ...fields, runIn: "fresh" }).keepHome, undefined);
    const sessions = [
        emptyHome,
        { id: 2, profileId: "other" },
        { id: 3, profileId: "om" },
        { id: 4, profileId: "om", archived: true },
        { id: 5, profileId: "om" },
        { id: 6, profileId: "om", groupRoom: {} },
    ];
    const [select] = RunChatSelect({ sessions, value: "fresh", botId: "om", fresh: true });

    assert.deepEqual(
        select.children.map((o: { value: string }) => o.value),
        ["fresh", "", "3"],
    );
});

test("script and report links navigate in-app; silent runs do not link or repeat gate results", async () => {
    const { activity, RunsList, opened } = await routineViews();
    const row = { sessionId: 1 };
    const program = { decision: "report", delivery: "delivered" };
    const items = activity(
        row,
        [
            { at: 5, scriptOutcome: "delivered", chat: 2 },
            { at: 4, program, chat: 3 },
            { at: 3, program },
            { at: 2, scriptOutcome: "silent" },
            { at: 1, scriptOutcome: "failed" },
        ],
        [
            { at: 5, outcome: "woke" },
            { at: 2, outcome: "skipped" },
            { at: 1, outcome: "error" },
            { at: 0, outcome: "busy" },
        ],
    );
    const { children } = RunsList({ items, row });

    assert.equal(children.length, 6);
    assert.equal(children[0].children[0].children[0].name, "bolt");
    assert.equal(children[3].type, "div");

    for (const [i, id] of [2, 3, 1].entries()) {
        const click = new Event("click", { cancelable: true });

        assert.equal(children[i].href, `/s/${id}`);
        children[i].onClick(click);
        assert.ok(click.defaultPrevented);
    }

    assert.deepEqual(opened, [2, 3, 1]);
});
