// The session list's tree (`web/sessions/list/session-tree.js`): linked sessions under the one that started them, how many each row
// has under it, and folding them away.
import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error: a browser module, without types.
import * as sessionTree from "../../../web/sessions/list/session-tree.js";
// @ts-expect-error: a browser module, without types.
import * as visibility from "../../../web/sessions/list/session-visibility.js";

const {
    compactFolder,
    delegatedActionsOf,
    delegatedContextOf,
    delegatedCostOf,
    delegatedDetailsOf,
    delegatedEnvOf,
    delegatedKindOf,
    formatCost,
    sessionForest,
    unfolded,
} = sessionTree;

type Row = { session: { id: number }; branches: boolean[]; descendants: number };

const session = (id: number, updatedAt: number, from?: number) => ({
    id,
    updatedAt,
    cwd: "/work",
    ...(from === undefined ? {} : { linkedFrom: { id: from } }),
});

const sessions = [
    session(1, 10),
    session(2, 20, 1),
    session(3, 30, 1),
    session(4, 40, 3),
    session(5, 5),
];

test("each row counts the rows under it, at any depth", () => {
    const { rows } = sessionForest(sessions) as { rows: Map<number, Row[]> };
    const counts = Object.fromEntries(rows.get(1)!.map((row) => [row.session.id, row.descendants]));

    assert.deepEqual(counts, { 1: 3, 2: 0, 3: 1, 4: 0 });
    assert.equal(rows.get(5)![0]!.descendants, 0);
});

test("a chain of links however long is counted, not run out of stack", () => {
    const length = 15_000;
    const chain = Array.from({ length }, (_, index) =>
        session(index + 1, index, index === 0 ? undefined : index),
    );
    const { rows } = sessionForest(chain) as { rows: Map<number, Row[]> };

    assert.equal(rows.get(1)![0]!.descendants, length - 1);
});

test("links that loop still show every session once, with what is under each counted", () => {
    // 1 and 2 name each other; 3 hangs off 1, 4 off 3, and 6 off the loop 5 ↔ 6 by way of 7.
    const looped = [
        session(1, 10, 2),
        session(2, 20, 1),
        session(3, 30, 1),
        session(4, 40, 3),
        session(5, 50, 6),
        session(6, 60, 7),
        session(7, 70, 6),
    ];
    const { roots, rows } = sessionForest(looped) as {
        roots: { id: number }[];
        rows: Map<number, Row[]>;
    };
    const shape = roots.map((root) =>
        rows.get(root.id)!.map((row) => [row.session.id, row.descendants]),
    );

    assert.deepEqual(
        shape
            .flat()
            .map(([id]) => id)
            .sort(),
        [1, 2, 3, 4, 5, 6, 7],
    );
    // As before links that end were remembered: each loop is broken where it was found first.
    assert.deepEqual(shape, [
        [
            [6, 1],
            [7, 0],
        ],
        [[5, 0]],
        [
            [1, 3],
            [3, 1],
            [4, 0],
            [2, 0],
        ],
    ]);
});

test("a folded row hides the rows under it, and only those", () => {
    const { rows } = sessionForest(sessions) as { rows: Map<number, Row[]> };
    const family = rows.get(1)!;
    const ids = (folded: number[]) =>
        (unfolded(family, new Set(folded)) as Row[]).map((row) => row.session.id);

    // Newest first under each row: 3 (30) before 2 (20).
    assert.deepEqual(ids([]), [1, 3, 4, 2]);
    assert.deepEqual(ids([1]), [1]);
    assert.deepEqual(ids([3]), [1, 3, 2]);
    // A fold on a row with nothing under it changes nothing.
    assert.deepEqual(ids([2]), [1, 3, 4, 2]);
});

test("under a row, what is going on comes first, then the rest, newest first in each", () => {
    const family = [
        session(1, 10),
        session(2, 50, 1),
        { ...session(3, 20, 1), busy: true },
        { ...session(4, 15, 1), waiting: true },
        session(5, 40, 1),
        { ...session(6, 60, 1), failed: true, archived: true },
    ];
    const { rows } = sessionForest(family) as { rows: Map<number, Row[]> };

    assert.deepEqual(
        rows.get(1)!.map((row) => row.session.id),
        [1, 3, 4, 6, 2, 5],
    );
});

test("a chat a bot started hangs under the chat that started it", () => {
    const { rows } = sessionForest([
        session(1, 10),
        { id: 2, updatedAt: 20, cwd: "/work", botStartedFrom: 1 },
    ]) as {
        rows: Map<number, Row[]>;
    };

    assert.deepEqual(
        rows.get(1)!.map((row) => row.session.id),
        [1, 2],
    );
});

test("unified delegated node helpers resolve kind, env, cost, folder, and safe details", () => {
    assert.deepEqual(delegatedKindOf({ edge: "subagent" }), { key: "quick", label: "Quick" });
    assert.deepEqual(
        delegatedKindOf({ edge: "linked", live: { linkedFrom: { role: "builder" } } }),
        {
            key: "session",
            label: "Session",
            role: "builder",
        },
    );
    assert.deepEqual(delegatedKindOf({ edge: "delegation", botName: "Reviewer" }), {
        key: "bot",
        label: "Bot",
        target: "Reviewer",
    });
    assert.equal(delegatedKindOf({ edge: "fork" }), null);

    assert.equal(delegatedEnvOf({ place: "Host" }), "Host");
    assert.equal(delegatedEnvOf({ live: { placement: { env: "computer" } } }), "Computer");
    assert.equal(delegatedEnvOf({ live: { worktree: { environment: "host" } } }), "Host");
    assert.equal(delegatedEnvOf({ live: {} }), null);

    assert.equal(formatCost(0.145), "$0.14");
    assert.equal(formatCost(125.4), "$125");
    assert.equal(formatCost(0), "");
    assert.equal(
        compactFolder("/home/alberto/projects/workspace/deep/repo-name", "/home/alberto"),
        "…/deep/repo-name",
    );
    assert.equal(compactFolder("/home/alberto/nadi", "/home/alberto"), "~/nadi");

    assert.deepEqual(delegatedCostOf({ live: { spent: 0.42, budget: 2 } }), {
        amount: 0.42,
        budget: 2,
    });
    assert.deepEqual(
        delegatedCostOf({}, { isCurrent: true, currentSpend: { spent: 1.5, budget: 5 } }),
        { amount: 1.5, budget: 5 },
    );

    const node = {
        edge: "linked",
        title: "Build PR",
        state: "idle",
        memory: "private memory text should never leak",
        permissions: ["read", "edit"],
        live: {
            cwd: "/home/alberto/projects/nadi",
            placement: { env: "host", folder: "/home/alberto/projects/nadi" },
            linkedFrom: { id: 1, role: "builder" },
            worktree: {
                branch: "feat/tree",
                source: "/home/alberto/projects/nadi",
                release: "released",
            },
            samskaraOff: true,
            spent: 0.31,
        },
    };
    const ctx = delegatedContextOf(node, "/home/alberto");

    assert.equal(ctx.env, "Host");
    assert.equal(ctx.branch, "feat/tree");
    assert.equal(ctx.worktree?.released, true);

    const details = delegatedDetailsOf(node, { home: "/home/alberto" }) as {
        key: string;
        value: string;
    }[];
    const byKey = Object.fromEntries(details.map((row) => [row.key, row.value]));

    assert.equal(byKey.role, "builder");
    assert.equal(byKey.env, "Host");
    assert.equal(byKey.worktree, "feat/tree · released (read-only)");
    assert.equal(byKey.memory, "Off");
    assert.equal(byKey.permissions, "read, edit");
    assert.equal(byKey.cost, "$0.31");
});

test("delegatedActionsOf unifies Stop, Reply, and Accept across quick, session, and bot nodes", () => {
    const quickWorking = delegatedActionsOf(
        { edge: "subagent", state: "working", agent: { name: "scout", busy: true } },
        { opens: true, isCurrent: false, host: false, steers: true },
    );

    assert.equal(quickWorking.canStopAgent, true);
    assert.equal(quickWorking.canStop, true);
    assert.equal(quickWorking.canReply, true);
    assert.equal(quickWorking.canAccept, false);

    const sessionWorking = delegatedActionsOf(
        { edge: "linked", state: "working", live: { worktree: { branch: "b1" } } },
        { opens: true, isCurrent: false, host: false, steers: true },
    );

    assert.equal(sessionWorking.canStopSession, true);
    assert.equal(sessionWorking.canStop, true);
    assert.equal(sessionWorking.canAccept, false);

    const sessionDone = delegatedActionsOf(
        { edge: "linked", state: "idle", live: { worktree: { branch: "b1" } } },
        { opens: true, isCurrent: false, host: false, steers: true },
    );

    assert.equal(sessionDone.canStop, false);
    assert.equal(sessionDone.canAccept, true);
    assert.equal(sessionDone.canReply, true);

    const released = delegatedActionsOf(
        {
            edge: "linked",
            state: "idle",
            live: { worktree: { branch: "b1", release: "released" } },
        },
        { opens: true, isCurrent: false, host: false, steers: true },
    );

    assert.equal(released.canAccept, false);
    assert.equal(released.canReply, false);
});

test("quiet visibility keeps Infinite bots and folded idle kids, hides group rooms/orphans, keeps N3/M2/D5", () => {
    const plain = { id: 1, updatedAt: 10, cwd: "/a" };
    const idleChild = { id: 2, updatedAt: 99, cwd: "/a", delegatedFrom: { id: 1 } };
    const bot = { id: 3, updatedAt: 20, cwd: "/a", bot: { id: "work" } };
    const botIdle = { id: 4, updatedAt: 90, cwd: "/a", delegatedFrom: { id: 3 } };
    const shelfIdle = { id: 5, updatedAt: 80, cwd: "/a", linkedFrom: { id: 999 } };
    const otherDirIdle = { id: 6, updatedAt: 70, cwd: "/b", delegatedFrom: { id: 1 } };
    const room = { id: 12, updatedAt: 25, cwd: "/a", groupRoom: { id: "g1" } };
    const roomIdle = { id: 13, updatedAt: 95, cwd: "/a", delegatedFrom: { id: 12 } };
    const isHot = (row: { busy?: boolean; failed?: boolean }) =>
        row.busy === true || row.failed === true;
    const isActionable = (s: { id: number; busy?: boolean; failed?: boolean }) =>
        visibility.isActionableDelegation(s, {
            currentId: null,
            pinned: new Set(),
            isHot,
            needsAttention: () => false,
        });
    const quiet = visibility.filterQuietBucket(
        [plain, idleChild, bot, botIdle, shelfIdle, otherDirIdle, room, roomIdle],
        { folders: true, isActionable },
    );

    assert.deepEqual(
        quiet.kept.map((s: { id: number }) => s.id),
        [1, 2, 3, 4],
    );
    assert.equal(visibility.countVisibleSessions(quiet.kept, quiet.idleDelegationIds), 2);
    assert.equal(
        visibility.countVisibleSessions([plain, bot, room], null, { excludeBots: true }),
        1,
    );
    assert.deepEqual(
        [
            ...visibility.quietFoldsFor(
                quiet.kept,
                { expandedLinked: [], collapsedLinked: {} },
                new Set(),
                quiet.actionableAncestors,
            ),
        ],
        [1, 3],
    );
    const { roots } = sessionForest([plain, idleChild, { id: 8, updatedAt: 50, cwd: "/a" }], {
        excludeRecencyIds: quiet.idleDelegationIds,
    }) as { roots: { id: number }[] };

    assert.deepEqual(
        roots.map((r) => r.id),
        [8, 1],
        "N3: idle delegation timestamp does not bump old parent",
    );
    const ws = visibility.quietWorkspaceOrder(
        {
            sessions: [plain, idleChild, bot, botIdle],
            pinned: [],
            unread: [],
            conversationId: null,
            expandedLinked: [],
            collapsedLinked: {},
        },
        isHot,
        new Set(),
    );

    assert.deepEqual(
        ws.map((s: { id: number }) => s.id),
        [3, 1],
        "M2: Infinite bot session stays in workspaceOrder while idle delegations stay hidden",
    );
    const forks = new Map([
        [1, [{ id: 10, updatedAt: 15, cwd: "/a", forkedFrom: { id: 1 } }]],
        [10, [{ id: 11, updatedAt: 16, cwd: "/a", forkedFrom: { id: 10 } }]],
    ]);

    assert.equal(
        visibility.groupVisibleCount(
            [{ session: plain }, { session: idleChild }],
            forks,
            new Set([2]),
        ),
        3,
        "D5: groupVisibleCount includes nested grandchildren forks and excludes idle delegations",
    );
});

test("M1 manual collapse of auto-opened parent prunes on clear and re-opens on new reply/failure", () => {
    const plain = { id: 1, updatedAt: 10, cwd: "/a" };
    const reviewChild = {
        id: 7,
        updatedAt: 60,
        cwd: "/a",
        delegatedFrom: { id: 1 },
        delegationReview: true,
    };
    const isHot = (row: { failed?: boolean }) => row.failed === true;
    const isActionable = (s: { id: number; failed?: boolean }) =>
        visibility.isActionableDelegation(s, {
            currentId: null,
            pinned: new Set(),
            isHot,
            needsAttention: () => false,
        });
    const first = visibility.filterQuietBucket([plain, reviewChild], { isActionable });
    const sig = first.actionableAncestors.get(1);

    assert.equal(
        visibility
            .quietFoldsFor(
                first.kept,
                { expandedLinked: [], collapsedLinked: {} },
                new Set(),
                first.actionableAncestors,
            )
            .has(1),
        false,
    );
    const manual = visibility.nextFoldState(
        { sessions: first.kept, sessionsLoaded: true, expandedLinked: [], collapsedLinked: {} },
        1,
        { defaultFolded: true, autoSig: sig },
    );

    assert.equal(manual.persistExpanded, false);
    assert.equal(
        visibility
            .quietFoldsFor(
                first.kept,
                { expandedLinked: [], collapsedLinked: manual.collapsedLinked },
                new Set(),
                first.actionableAncestors,
            )
            .has(1),
        true,
    );
    assert.deepEqual(
        visibility.pruneWorkspaceCollapsed(
            {
                sessions: [plain, { ...reviewChild, delegationReview: false }],
                pinned: [],
                unread: [],
                conversationId: null,
                expandedLinked: [],
                collapsedLinked: manual.collapsedLinked,
            },
            isHot,
        ),
        {},
        "clearing pending result prunes ephemeral collapse",
    );
    const failed = visibility.filterQuietBucket(
        [plain, { ...reviewChild, delegationReview: false, failed: true }],
        { isActionable },
    );

    assert.equal(
        visibility
            .quietFoldsFor(
                failed.kept,
                { expandedLinked: [], collapsedLinked: manual.collapsedLinked },
                new Set(),
                failed.actionableAncestors,
            )
            .has(1),
        false,
        "new delegation failure auto-opens previously collapsed parent",
    );
});

test("matchesSessionLens keeps Infinite bots out of Priority only", () => {
    const empty = new Set();
    const bot = { id: 3, bot: { id: "buzz" } };
    const ok = (s: object, priority = false) =>
        visibility.matchesSessionLens(s, {
            archived: false,
            activeLens: "all",
            priority,
            treeParents: empty,
            groupRoomLenses: empty,
            needsAttention: () => false,
        });

    assert.ok(ok(bot) && !ok(bot, true) && !ok({ id: 12, groupRoom: {} }));
});
