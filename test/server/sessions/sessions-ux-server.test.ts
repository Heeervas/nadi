import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import { createHandler } from "../../../src/server/http.ts";
import { MAX_WORKSPACE_PINS, setBotHomePin } from "../../../src/server/nadi/bots/bot-home.ts";
import { startProfileSession } from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import { DelegationsDoc } from "../../../src/server/nadi/bots/coordination/delegations.ts";
import type {
    LineageNode,
    LineageResponse,
} from "../../../src/server/sessions/lifecycle/lineage.ts";
import { TITLE_PROMPT } from "../../../src/server/sessions/lifecycle/titles.ts";
import {
    BackgroundDoc,
    type BackgroundTask,
    BotWorkspaceDoc,
    ScheduleDoc,
    SessionsDoc,
    SidebarLayoutDoc,
    SubagentsDoc,
} from "../../../src/server/storage/docs.ts";

/** A subagent answers once this opens. */
let helperGate = Promise.withResolvers<void>();

const model = scriptedModel(async (request) => {
    const { text } = lastText(request as never);

    if (text.startsWith(TITLE_PROMPT)) {
        return fauxAssistantMessage([fauxText("🟢 Fixture Session")]);
    }

    if (JSON.stringify(request).includes("You are the subagent")) {
        await helperGate.promise;

        return fauxAssistantMessage([fauxText("Helper done.")]);
    }

    const spawn = /^SPAWN (\w+)$/.exec(text);

    if (spawn !== null) {
        return fauxAssistantMessage(
            [
                fauxToolCall("team", {
                    action: "start",
                    mode: "quick",
                    name: spawn[1]!,
                    message: "Look.",
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    return fauxAssistantMessage([fauxText(`Reply: ${text}`)]);
});

/** A tracked hand-off as `DelegationsDoc` keeps it, with no run of its own: Stop needs none. */
function seededReceipt(app: App, source: number, target: number, brief: string) {
    return {
        source: source as unknown as ConversationId,
        owner: owner(app).id,
        input: "seeded-input" as never,
        tool: "seeded-tool" as never,
        watch: "seeded-watch" as never,
        deadline: Date.now() + 60_000,
        brief,
        route: {
            target: target as unknown as ConversationId,
            bot: "worker",
            name: "Worker",
            cwd: work,
            place: "host",
        },
    };
}

const nodes = (node: LineageNode): LineageNode[] => [node, ...node.children.flatMap(nodes)];

after(cleanUp);

async function withApi<T>(
    app: App,
    run: (call: (path: string, body?: unknown, token?: string) => Promise<Response>) => Promise<T>,
): Promise<T> {
    const server = createServer(
        createHandler({
            app,
            localOwner: false,
            listen: { host: "127.0.0.1", port: 0 },
            restart() {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    try {
        return await run((path, body, token = app.config.ownerToken) =>
            fetch(`${base}/api/${path}`, {
                headers: {
                    authorization: `Bearer ${token}`,
                    "X-Pocket": "1",
                    "Content-Type": "application/json",
                },
                ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
            }),
        );
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
}

async function makeFixture(name: string) {
    const dataDir = join(root, name);
    const app = await openApp(model, dataDir, undefined, { mainBot: true });

    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const botA = await app.bots.create(owner(app), {
        name: "builder",
        kind: "host",
        folder: work,
        role: "Builder",
    });
    const botB = await app.bots.create(owner(app), {
        name: "researcher",
        kind: "host",
        folder: work,
        role: "Researcher",
    });

    return {
        app,
        anchorA: botA.id as unknown as ConversationId,
        botAId: botA.bot.id,
        anchorB: botB.id as unknown as ConversationId,
        botBId: botB.bot.id,
    };
}

async function forkAtLast(app: App, id: ConversationId) {
    const reply = (await app.transcripts.allEntries(id, false)).findLast(
        ({ kind }) => kind === "assistant",
    )!;

    return app.commands.fork(id, owner(app), { entryId: reply.id });
}

test("Bot Home includes recognized bot forks (depth 1 & 2), allows pinning them, and excludes cross-bot forks", async () => {
    const { app, anchorA, anchorB } = await makeFixture("sessions-ux-forks");

    try {
        await withApi(app, async (call) => {
            const startChild = async (anchor: ConversationId, requestId: string) => {
                const res = await call(`profile-sessions/${anchor}`, { requestId });
                const json = (await res.json()) as { id: number };

                assert.equal(res.status, 200);

                return json.id;
            };

            const baseId = (await startChild(anchorA, "ux-fork-base")) as unknown as ConversationId;

            await say(app, baseId, "Base turn");
            const fork1 = await forkAtLast(app, baseId);
            const fork1Id = fork1.id as unknown as ConversationId;

            await say(app, fork1Id, "Fork 1 turn");
            const fork2 = await forkAtLast(app, fork1Id);

            const otherBase = (await startChild(
                anchorB,
                "ux-fork-other",
            )) as unknown as ConversationId;

            await say(app, otherBase, "Other bot turn");
            const otherFork = await forkAtLast(app, otherBase);

            const homeRes = await call(`bot-home/${anchorA}`);

            assert.equal(homeRes.status, 200);
            const home = (await homeRes.json()) as { recentIds: number[] };

            assert.ok(home.recentIds.includes(fork1.id), "depth-1 fork appears on Bot Home");
            assert.ok(home.recentIds.includes(fork2.id), "depth-2 fork appears on Bot Home");
            assert.ok(!home.recentIds.includes(otherFork.id), "other bot fork excluded");

            const pinRes = await call(`bot-home/${anchorA}/pin`, {
                sessionId: fork1.id,
                pinned: true,
            });

            assert.equal(pinRes.status, 200);
            const pinned = (await pinRes.json()) as { pinnedSessionIds: number[] };

            assert.deepEqual(pinned.pinnedSessionIds, [fork1.id]);

            const badPin = await call(`bot-home/${anchorA}/pin`, {
                sessionId: otherFork.id,
                pinned: true,
            });

            assert.equal(badPin.status, 404);
        });
    } finally {
        await app.close();
    }
});

test("global, Bots and Home pins converge in one revision without pinning plain chats in a bot", async () => {
    const { app, anchorA, botAId } = await makeFixture("global-pins");
    const me = owner(app);

    try {
        const plain = Number(await newSession(app));
        const child = Number((await startProfileSession(app, me, anchorA, "pin-global")).id);
        const layout = { ...app.sidebarLayout.copy(), collapsedBots: ["!om"], unread: [plain] };

        const check = async (rev: number, pinned: boolean) => {
            const pins = pinned ? [child] : [];
            const sidebar = await app.harness.snapshot(SidebarLayoutDoc, context);
            const ws = await app.harness.snapshot(BotWorkspaceDoc, anchorA, context);
            const expected = {
                ...layout,
                sessionPins: [plain, ...pins],
                pinnedSessions: pinned ? { [botAId]: pins } : {},
            };

            assert.deepEqual(sidebar?.users[me.id], { rev, layout: expected });
            assert.deepEqual(ws?.pinnedSessionIds, pins);

            return expected;
        };

        const set = (rev: number, layout: object) =>
            app.sidebarLayout.set(me, { user: me.id, rev, layout });

        await set(0, { ...layout, sessionPins: [plain, child] });
        await set(1, { ...(await check(1, true)), sessionPins: [plain] });
        await check(2, false);
        await setBotHomePin(app, me, anchorA, { sessionId: child, pinned: true });
        await set(3, { ...(await check(3, true)), pinnedSessions: {} });
        await check(4, false);
    } finally {
        await app.close();
    }
});

test("global pins respect the bot's live limit without evicting archived pins", async () => {
    const { app, anchorA, botAId } = await makeFixture("global-pin-limit");
    const me = owner(app);
    const children = [];

    try {
        for (let i = 0; i <= MAX_WORKSPACE_PINS; i++) {
            children.push(Number((await startProfileSession(app, me, anchorA, `cap-${i}`)).id));
        }

        const layout = { ...app.sidebarLayout.copy(), sessionPins: children };

        await app.sidebarLayout.set(me, { user: me.id, rev: 0, layout });
        const saved = (await app.sidebarLayout.hello(me)).sidebarLayout!.layout!;
        const accepted = children.slice(0, MAX_WORKSPACE_PINS);

        assert.deepEqual(saved.sessionPins, accepted);
        assert.deepEqual(saved.pinnedSessions[botAId], accepted);
        const extra = { sessionId: children.at(-1), pinned: true };

        await assert.rejects(setBotHomePin(app, me, anchorA, extra), { status: 400 });
        await app.commands.updateSession(children[0] as unknown as ConversationId, me, {
            archived: true,
        });
        await setBotHomePin(app, me, anchorA, extra);
        const ws = await app.harness.snapshot(BotWorkspaceDoc, anchorA, context);

        assert.deepEqual(new Set(ws?.pinnedSessionIds), new Set(children));
    } finally {
        await app.close();
    }
});

test("Unified per-bot pins sync atomically between Bot Home and SidebarLayout without losing legacy pins", async () => {
    const { app, anchorA, botAId } = await makeFixture("sessions-ux-pins");

    try {
        await withApi(app, async (call) => {
            const startChild = async (requestId: string) => {
                const res = await call(`profile-sessions/${anchorA}`, { requestId });
                const json = (await res.json()) as { id: number };

                assert.equal(res.status, 200);

                return json.id;
            };

            const c1 = await startChild("ux-pin-1");
            const c2 = await startChild("ux-pin-2");

            await app.harness.commit(async (tx) => {
                const doc = await tx.doc(SidebarLayoutDoc);

                doc.users[owner(app).id] = {
                    rev: 1,
                    layout: {
                        pinned: [],
                        pinnedSessions: { [botAId]: [c1] },
                        folders: [],
                        topOrder: [],
                        botOrder: [],
                        sessionPins: [],
                    },
                };
            }, context);

            const firstHome = (await (await call(`bot-home/${anchorA}`)).json()) as {
                workspace: { pinnedSessionIds: number[] };
            };

            assert.deepEqual(firstHome.workspace.pinnedSessionIds, [c1]);

            const pin2 = await call(`bot-home/${anchorA}/pin`, { sessionId: c2, pinned: true });

            assert.equal(pin2.status, 200);
            const sbAfterPin = await app.harness.snapshot(SidebarLayoutDoc, context);

            assert.deepEqual(sbAfterPin?.users[owner(app).id]?.layout.pinnedSessions[botAId], [
                c2,
                c1,
            ]);

            const unpin1 = await call(`bot-home/${anchorA}/pin`, {
                sessionId: c1,
                pinned: false,
            });

            assert.equal(unpin1.status, 200);
            const sbAfterUnpin = await app.harness.snapshot(SidebarLayoutDoc, context);

            assert.deepEqual(sbAfterUnpin?.users[owner(app).id]?.layout.pinnedSessions[botAId], [
                c2,
            ]);

            const currentRev = sbAfterUnpin!.users[owner(app).id]!.rev;
            const sbSet = await app.sidebarLayout.set(owner(app), {
                user: owner(app).id,
                rev: currentRev,
                layout: {
                    pinned: [],
                    pinnedSessions: { [botAId]: [c1] },
                    folders: [],
                    topOrder: [],
                    botOrder: [],
                    sessionPins: [],
                },
            });

            assert.equal(sbSet.accepted, true);
            const wsDoc = await app.harness.snapshot(BotWorkspaceDoc, anchorA, context);

            assert.deepEqual(wsDoc?.pinnedSessionIds, [c1]);
        });
    } finally {
        await app.close();
    }
});

test("POST /api/sessions/:id supports structured naming alongside legacy plain title rename", async () => {
    const { app } = await makeFixture("sessions-ux-rename");

    try {
        const created = await app.commands.createSession(owner(app), {
            cwd: work,
            title: "Original",
        });
        const id = created.id as unknown as ConversationId;

        await withApi(app, async (call) => {
            const r1 = await call(`sessions/${id}`, {
                title: "Clean sidebar refactor",
                naming: { status: "open", effort: "medium" },
            });

            assert.equal(r1.status, 200);
            assert.equal(app.sessionMeta(id)?.title, "🟠 Clean sidebar refactor");
            assert.deepEqual(app.sessionMeta(id)?.naming, {
                body: "Clean sidebar refactor",
                effort: "🟠",
                status: "open",
            });

            const r2 = await call(`sessions/${id}`, {
                title: "Clean sidebar refactor",
                naming: { status: "close", effort: "medium" },
            });

            assert.equal(r2.status, 200);
            assert.equal(app.sessionMeta(id)?.title, "✅ Clean sidebar refactor");

            const r3 = await call(`sessions/${id}`, {
                title: "Plain title again",
                naming: { status: "open", effort: null },
            });

            assert.equal(r3.status, 200);
            assert.equal(app.sessionMeta(id)?.title, "Plain title again");
            assert.equal(app.sessionMeta(id)?.naming, undefined);

            const bad = await call(`sessions/${id}`, {
                title: "Oops",
                naming: { status: "bogus" },
            });

            assert.equal(bad.status, 400);
        });
    } finally {
        await app.close();
    }
});

test("GET /api/sessions/:id/lineage returns authorized multi-hop tree and hides unauthorized sessions from guests", async () => {
    const { app, anchorA, anchorB, botBId } = await makeFixture("sessions-ux-lineage");

    try {
        await withApi(app, async (call) => {
            const startChild = async (anchor: ConversationId, requestId: string) => {
                const res = await call(`profile-sessions/${anchor}`, { requestId });
                const json = (await res.json()) as { id: number };

                assert.equal(res.status, 200);

                return json.id;
            };

            const rootIdNum = await startChild(anchorA, "ux-lin-root");
            const rootId = rootIdNum as unknown as ConversationId;

            await say(app, rootId, "Root turn");
            const forkChat = await forkAtLast(app, rootId);
            const forkId = forkChat.id as unknown as ConversationId;
            const delIdNum = await startChild(anchorB, "ux-lin-del");

            await app.harness.commit(async (tx) => {
                const doc = await tx.doc(DelegationsDoc);

                doc.items["rec-1"] = {
                    source: forkId,
                    owner: owner(app).id,
                    input: "sub-1" as never,
                    tool: "task-1" as never,
                    watch: "watch-1" as never,
                    deadline: Date.now() + 60_000,
                    brief: "Audit rivals",
                    route: {
                        target: delIdNum as unknown as ConversationId,
                        bot: botBId,
                        name: "researcher",
                        cwd: work,
                        place: "host",
                    },
                };
            }, context);

            // Owner-private bot fork stays invisible (404) to guests even if listed in guest.sessions.
            const botGuest = app.config.addUser("BotGuest", "guest", [String(forkId)]);
            const botGuestRes = await call(`sessions/${forkId}/lineage`, undefined, botGuest.token);

            assert.equal(botGuestRes.status, 404);

            // Regular session fork + delegation target BOTH shared with a guest: guest sees fork but NEVER owner delegation receipt.
            const plainRoot = await app.commands.createSession(owner(app), {
                cwd: work,
                title: "Private parent",
            });
            const plainRootId = plainRoot.id as unknown as ConversationId;

            await say(app, plainRootId, "Secret parent turn");
            const plainFork = await forkAtLast(app, plainRootId);
            const sharedTarget = await app.commands.createSession(owner(app), {
                cwd: work,
                title: "Shared target",
            });

            await app.harness.commit(async (tx) => {
                const doc = await tx.doc(DelegationsDoc);

                doc.items["rec-shared"] = {
                    source: plainFork.id as unknown as ConversationId,
                    owner: owner(app).id,
                    input: "sub-2" as never,
                    tool: "task-2" as never,
                    watch: "watch-2" as never,
                    deadline: Date.now() + 60_000,
                    brief: "Owner delegation on shared fork",
                    route: {
                        target: sharedTarget.id as unknown as ConversationId,
                        bot: botBId,
                        name: "researcher",
                        cwd: work,
                        place: "host",
                    },
                };
            }, context);

            const guest = app.config.addUser("Guest", "guest", [
                String(plainFork.id),
                String(sharedTarget.id),
            ]);

            const ownerOnShared = await call(`sessions/${plainFork.id}/lineage`);

            assert.equal(ownerOnShared.status, 200);
            const ownerSharedTree = (await ownerOnShared.json()) as {
                counts: { delegations: number };
            };

            assert.equal(ownerSharedTree.counts.delegations, 1);

            const ownerRes = await call(`sessions/${forkId}/lineage`);

            assert.equal(ownerRes.status, 200);
            const tree = (await ownerRes.json()) as {
                root: {
                    id: number;
                    children: Array<{
                        id: number;
                        edge: string;
                        children: Array<{ id: number; edge: string }>;
                    }>;
                };
                counts: { forks: number; delegations: number };
            };

            assert.equal(tree.root.id, rootIdNum);
            assert.equal(tree.counts.forks, 1);
            assert.equal(tree.counts.delegations, 1);
            assert.equal(tree.root.children[0]?.id, forkChat.id);
            assert.equal(tree.root.children[0]?.children[0]?.id, delIdNum);
            assert.equal(tree.root.children[0]?.children[0]?.edge, "delegation");

            const guestRes = await call(`sessions/${plainFork.id}/lineage`, undefined, guest.token);

            assert.equal(guestRes.status, 200);
            const guestTree = (await guestRes.json()) as {
                root: { id: number; children: unknown[] };
                hiddenParent?: boolean;
                counts: { delegations: number };
            };

            assert.equal(guestTree.root.id, plainFork.id);
            assert.equal(guestTree.hiddenParent, true);
            assert.equal(guestTree.root.children.length, 0);
            assert.equal(guestTree.counts.delegations, 0);
        });
    } finally {
        await app.close();
    }
});

test("Sol review regressions: sidebar-first merge preserves Bot Home pins, status-only rename omits invented effort, deep lineage keeps currentId", async () => {
    const { app, anchorA, botAId } = await makeFixture("sessions-ux-sol-fixes");

    try {
        await withApi(app, async (call) => {
            const start = async (req: string) => {
                const res = await call(`profile-sessions/${anchorA}`, { requestId: req });

                return ((await res.json()) as { id: number }).id;
            };

            const chatA = await start("sol-a");
            const chatB = await start("sol-b");
            const chatC = await start("sol-c");

            // Seed split legacy pins: A in BotWorkspaceDoc only, B in SidebarLayoutDoc only.
            await app.harness.commit(async (tx) => {
                (await tx.doc(BotWorkspaceDoc, anchorA)).pinnedSessionIds = [chatA];
                (await tx.doc(SidebarLayoutDoc)).users[owner(app).id] = {
                    rev: 1,
                    layout: {
                        pinned: [],
                        pinnedSessions: { [botAId]: [chatB] },
                        folders: [],
                        topOrder: [],
                        botOrder: [],
                        sessionPins: [],
                    },
                };
            }, context);

            // Archive Infinite session: pin sync MUST still work because archiving Infinite is not retirement.
            const archRes = await call(`sessions/${anchorA}`, { archived: true });

            assert.equal(archRes.status, 200);

            // Sidebar-first edit pinning C must keep legacy Bot Home pin A AND legacy sidebar pin B.
            const setRes = await call("sidebar-layout", {
                user: owner(app).id,
                rev: 1,
                layout: {
                    pinned: [],
                    pinnedSessions: { [botAId]: [chatC, chatB] },
                    folders: [],
                    topOrder: [],
                    botOrder: [],
                    sessionPins: [],
                },
            });

            assert.equal(setRes.status, 200);
            const setJson = (await setRes.json()) as {
                accepted: boolean;
                layout: { pinnedSessions: Record<string, number[]> };
            };

            assert.equal(setJson.accepted, true);
            assert.deepEqual(setJson.layout.pinnedSessions[botAId], [chatC, chatB, chatA]);

            const homeRes = await call(`bot-home/${anchorA}`);
            const home = (await homeRes.json()) as { workspace: { pinnedSessionIds: number[] } };

            assert.deepEqual(home.workspace.pinnedSessionIds, [chatC, chatB, chatA]);

            // Status-only rename with effort: null must NOT invent an effort chip and must cap length <= 120.
            const longBody = "x".repeat(120);
            const renRes = await call(`sessions/${chatA}`, {
                title: longBody,
                naming: { status: "close", effort: null },
            });

            assert.equal(renRes.status, 200);
            const meta = app.sessionMeta(chatA as unknown as ConversationId);

            assert.equal(meta?.naming?.status, "close");
            assert.equal(meta?.naming?.effort, undefined);
            assert.ok((meta?.title?.length ?? 0) <= 120);

            // Deep 6-hop fork chain: opening hop 5 MUST keep currentId inside the returned tree with truncated=true.
            let tip = chatB as unknown as ConversationId;

            for (let step = 0; step < 5; step++) {
                await say(app, tip, `Turn ${step}`);
                tip = (await forkAtLast(app, tip)).id as unknown as ConversationId;
            }

            const deepRes = await call(`sessions/${tip}/lineage`);

            assert.equal(deepRes.status, 200);
            const deepTree = (await deepRes.json()) as {
                currentId: number;
                truncated?: boolean;
                root: { id: number; children: unknown[] };
            };
            const ids = new Set<number>();

            const collect = (n: { id: number; children?: unknown[] }) => {
                ids.add(n.id);

                for (const c of (n.children ?? []) as Array<{ id: number; children?: unknown[] }>) {
                    collect(c);
                }
            };

            collect(deepTree.root);
            assert.equal(ids.has(Number(tip)), true);
            assert.equal(deepTree.truncated, true);

            // Work handed out below the depth cap keeps its Stop, listed flat.
            await app.harness.commit(async (tx) => {
                (await tx.doc(DelegationsDoc)).items["rec-deep"] = seededReceipt(
                    app,
                    Number(tip),
                    900_100,
                    "Deep work",
                );
            }, context);
            const deeper = (await (
                await call(`sessions/${tip}/lineage`)
            ).json()) as LineageResponse;

            assert.deepEqual(
                deeper.overflowActive?.map((node) => [node.delegationId, node.stopPath]),
                [["rec-deep", "delegations/rec-deep/stop"]],
            );
        });
    } finally {
        await app.close();
    }
});

test("owner /api/sessions emits routineKind (script / recurring / oneshot) and hides it from guests", async () => {
    const { app } = await makeFixture("sessions-ux-routine-kind");

    try {
        const sScript = await app.commands.createSession(owner(app), {
            cwd: work,
            title: "Backup",
        });
        const sRecur = await app.commands.createSession(owner(app), { cwd: work, title: "Digest" });
        const sOnce = await app.commands.createSession(owner(app), { cwd: work, title: "Trains" });

        await app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);

            sessions.items[String(sScript.id)]!.routine = "sched-script";
            sessions.items[String(sRecur.id)]!.routine = "sched-recur";
            sessions.items[String(sOnce.id)]!.routine = "sched-once";

            (await tx.doc(ScheduleDoc, sScript.id as unknown as ConversationId)).items[
                "sched-script"
            ] = {
                id: "sched-script",
                text: "check",
                next: Date.now() + 60_000,
                createdAt: Date.now(),
                script: true,
            } as never;
            (await tx.doc(ScheduleDoc, sRecur.id as unknown as ConversationId)).items[
                "sched-recur"
            ] = {
                id: "sched-recur",
                text: "digest",
                next: Date.now() + 60_000,
                every: { kind: "daily", hour: 8, minute: 0 },
                createdAt: Date.now(),
            } as never;
            (await tx.doc(ScheduleDoc, sOnce.id as unknown as ConversationId)).items["sched-once"] =
                {
                    id: "sched-once",
                    text: "trains",
                    next: Date.now() + 60_000,
                    createdAt: Date.now(),
                } as never;
        }, context);

        const list = app.sessions(owner(app));

        assert.equal(list.find((s) => s.id === sScript.id)?.routineKind, "script");
        assert.equal(list.find((s) => s.id === sRecur.id)?.routineKind, "recurring");
        assert.equal(list.find((s) => s.id === sOnce.id)?.routineKind, "oneshot");

        const guest = app.config.addUser("GuestRoutine", "guest", [String(sScript.id)]);
        const guestList = app.sessions(guest.user);
        const guestRow = guestList.find((s) => s.id === sScript.id);

        assert.ok(guestRow !== undefined);
        assert.equal("routineKind" in guestRow, false);
        assert.equal("routine" in guestRow, false);
    } finally {
        await app.close();
    }
});

test("lineage keys delegations by receipt: Stop only while it can stop, owner-only preview, overflow keeps Stop", async () => {
    const { app } = await makeFixture("sessions-ux-receipts");

    try {
        await withApi(app, async (call) => {
            const source = Number(await newSession(app));
            const target = Number(await newSession(app));
            const other = Number(await newSession(app));

            await app.harness.commit(async (tx) => {
                const { items } = await tx.doc(DelegationsDoc);

                items["rec-open"] = seededReceipt(
                    app,
                    source,
                    target,
                    "Compare  the\npricing pages",
                );
                // Its answer came, and is still on its way to the chat that asked: nothing left to stop.
                items["rec-delivering"] = {
                    ...seededReceipt(app, source, target, "Summarize the notes"),
                    submission: "seeded-submission" as never,
                    outcome: "Completed",
                };
                items["rec-secret"] = seededReceipt(app, source, other, "Read config/auth.json");
            }, context);

            const res = await call(`sessions/${source}/lineage`);
            const raw = await res.text();

            assert.equal(res.status, 200);
            assert.doesNotMatch(raw, /auth\.json/);
            const tree = JSON.parse(raw) as LineageResponse;
            const byKey = new Map(tree.root.children.map((node) => [node.nodeKey, node]));
            const open = byKey.get("delegation:rec-open")!;
            const delivering = byKey.get("delegation:rec-delivering")!;
            const secret = byKey.get("delegation:rec-secret")!;

            assert.deepEqual(
                [open.id, open.delegationId, open.stopPath, open.preview, open.taskState],
                [
                    target,
                    "rec-open",
                    "delegations/rec-open/stop",
                    "Compare the pricing pages",
                    "Queued",
                ],
            );
            assert.deepEqual(
                [delivering.id, delivering.stopPath, delivering.taskState, delivering.reusedTarget],
                [target, undefined, "Running", true],
            );
            assert.deepEqual(
                [secret.preview, secret.stopPath],
                [undefined, "delegations/rec-secret/stop"],
            );
            assert.equal(tree.counts.delegations, 3);

            // Stop ends only the receipt it names, though both share one chat.
            assert.equal((await call("delegations/rec-open/stop", {})).status, 200);
            const items = (await app.harness.snapshot(DelegationsDoc, context))!.items;

            assert.equal(items["rec-open"]!.stoppedBy?.by, "person");
            assert.deepEqual(
                [items["rec-delivering"]!.stoppedBy, items["rec-delivering"]!.outcome],
                [undefined, "Completed"],
            );
            const after = (await (
                await call(`sessions/${source}/lineage`)
            ).json()) as LineageResponse;
            const stopped = after.root.children.find((node) => node.delegationId === "rec-open")!;

            assert.deepEqual([stopped.stopPath, stopped.taskState], [undefined, "Stopped"]);

            // A scoped owner sees neither previews nor receipts in lineage.
            const scoped = { ...owner(app), sessions: [String(source)] };

            assert.ok(
                app.bots.delegations
                    .view(scoped, source as unknown as ConversationId)
                    .every((row) => !("preview" in row)),
            );
            const scopedTree = await app.sessionLineage(
                source as unknown as ConversationId,
                scoped,
            );

            assert.equal(scopedTree.counts.delegations, 0);

            // Past the node cap, work that can still be stopped is listed flat, never dropped; pruned chats are no link.
            await app.harness.commit(async (tx) => {
                const { items: all } = await tx.doc(DelegationsDoc);

                for (let index = 0; index < 45; index++) {
                    all[`rec-many-${index}`] = seededReceipt(app, source, 900_000 + index, "Batch");
                }
            }, context);
            const wide = (await (
                await call(`sessions/${source}/lineage`)
            ).json()) as LineageResponse;
            const overflow = wide.overflowActive ?? [];

            assert.equal(wide.truncated, true);
            assert.ok(nodes(wide.root).length <= 40);
            assert.ok(overflow.length > 0 && overflow.length <= 20);
            // Newest first: the oldest stoppable work is the one past the caps, a pruned chat never a link.
            assert.ok(
                overflow.every(
                    (node) =>
                        node.stopPath !== undefined &&
                        (node.unavailable === true) === (node.id === undefined),
                ),
            );
            assert.ok(overflow.some((node) => node.delegationId === "rec-secret"));
            assert.deepEqual(
                overflow.map((node) => node.updatedAt),
                overflow.map((node) => node.updatedAt).sort((a, b) => b! - a!),
            );
        });
    } finally {
        await app.close();
    }
});

test("a receipt handed on under one of two receipts sharing a chat nests under that one, as its Stop reaches", async () => {
    const { app } = await makeFixture("sessions-ux-receipt-parents");

    try {
        const [source, shared, next, orphan] = [
            await newSession(app),
            await newSession(app),
            await newSession(app),
            await newSession(app),
        ].map(Number) as [number, number, number, number];

        await app.harness.commit(async (tx) => {
            const { items } = await tx.doc(DelegationsDoc);

            items["rec-a"] = seededReceipt(app, source, shared, "First ask");
            items["rec-b"] = seededReceipt(app, source, shared, "Second ask");
            // Newer than its sibling: placed last, it still sorts first.
            items["rec-under-b"] = {
                ...seededReceipt(app, shared, next, "Handed on"),
                deadline: Date.now() + 600_000,
                parent: "rec-b",
            };
            // Its parent is gone: it stays with the chat that handed it on.
            items["rec-no-parent"] = {
                ...seededReceipt(app, shared, orphan, "Handed on"),
                parent: "rec-gone",
            };
        }, context);
        const tree = await app.sessionLineage(source as unknown as ConversationId, owner(app));
        const byKey = new Map(nodes(tree.root).map((node) => [node.nodeKey, node]));
        const under = (key: string) =>
            byKey.get(key)!.children.map((node) => node.delegationId ?? node.nodeKey);

        // The newer receipt, listed first, shows the chat's own hand-offs.
        assert.deepEqual(
            [under("delegation:rec-a"), under("delegation:rec-b")],
            [[], ["rec-under-b", "rec-no-parent"]],
        );
        assert.equal(byKey.get("delegation:rec-a")!.reusedTarget, true);

        // Opened from that chat, with its sibling's chat full: the way to it is still kept, through the receipt it is under.
        const crowd: number[] = [];

        for (let index = 0; index < 40; index++) {
            crowd.push(Number(await newSession(app)));
        }

        await app.harness.commit(async (tx) => {
            const { items } = await tx.doc(DelegationsDoc);

            crowd.forEach((target, index) => {
                items[`rec-crowd-${index}`] = seededReceipt(app, shared, target, "Crowd");
            });
        }, context);
        const inside = await app.sessionLineage(next as unknown as ConversationId, owner(app));
        const viaB = nodes(inside.root).find((node) => node.delegationId === "rec-b");

        assert.ok(nodes(inside.root).length <= 40);
        assert.equal(viaB?.children.find((node) => node.id === next)?.delegationId, "rec-under-b");
    } finally {
        await app.close();
    }
});

test("a chat with many hand-offs shows open work, then the newest; the cap drops the oldest", async () => {
    const { app } = await makeFixture("sessions-ux-newest");

    try {
        const source = Number(await newSession(app));
        const mid = Number(await newSession(app));
        const base = Date.now() + 3_600_000;
        const settled = (from: number, to: number, at: number) => ({
            ...seededReceipt(app, from, to, "Done"),
            deadline: at,
            submission: "seeded-submission" as never,
            outcome: "Completed" as const,
            delivery: "placed" as const,
        });

        await app.harness.commit(async (tx) => {
            const { items } = await tx.doc(DelegationsDoc);

            for (let index = 0; index < 50; index++) {
                items[`rec-old-${index}`] = settled(source, 900_000 + index, base + index * 1000);
            }

            items["rec-open"] = {
                ...seededReceipt(app, source, 800_001, "Still going"),
                deadline: base - 99_000,
            };
            items["rec-mid"] = settled(source, mid, base + 100_000);
            items["rec-mid-a"] = settled(mid, 700_001, base + 1);
            items["rec-mid-b"] = settled(mid, 700_002, base + 2);
        }, context);
        const tree = await app.sessionLineage(source as unknown as ConversationId, owner(app));
        const keys = tree.root.children.map((node) => node.delegationId);
        const kept = keys.filter((key) => key?.startsWith("rec-old-"));

        assert.equal(tree.truncated, true);
        assert.ok(nodes(tree.root).length <= 40);
        assert.deepEqual(keys.slice(0, 3), ["rec-open", "rec-mid", "rec-old-49"]);
        assert.deepEqual(
            kept,
            Array.from({ length: kept.length }, (_, index) => `rec-old-${49 - index}`),
        );
        assert.ok(!keys.includes("rec-old-0"));
        assert.deepEqual(
            tree.root.children[1]!.children.map((node) => node.delegationId),
            ["rec-mid-b", "rec-mid-a"],
        );
    } finally {
        await app.close();
    }
});

test("past the caps, every stoppable task's Stop comes before rows that only need someone", async () => {
    const { app } = await makeFixture("sessions-ux-overflow");

    try {
        const source = await newSession(app);
        const settled = Number(await newSession(app));
        const helpers: ConversationId[] = [];

        for (let index = 0; index < 60; index++) {
            helpers.push(await newSession(app));
        }

        const seed = (from: number, to: number) =>
            app.harness.commit(async (tx) => {
                const { items } = await tx.doc(DelegationsDoc);

                for (let index = from; index < to; index++) {
                    items[`rec-deep-${index}`] = seededReceipt(
                        app,
                        settled,
                        900_000 + index,
                        "Batch",
                    );
                }
            }, context);

        // 60 failed helpers fill the tree and more than the overflow list before the settled hand-off is read; the
        // tasks still running sit under that hand-off's chat.
        await app.harness.commit(async (tx) => {
            const doc = await tx.doc(SubagentsDoc, source);

            helpers.forEach((conversationId, index) => {
                doc.agents[`failed-${index}`] = {
                    conversationId,
                    reported: [],
                    askedAt: index + 1,
                    answeredAt: index + 1,
                    failed: true,
                    error: "Broke.",
                };
            });
            (await tx.doc(DelegationsDoc)).items["rec-settled"] = {
                ...seededReceipt(app, Number(source), settled, "Done"),
                submission: "seeded-submission" as never,
                outcome: "Completed",
            };
        }, context);
        await seed(0, 12);

        const stops = async () => {
            const tree = await app.sessionLineage(source, owner(app));

            assert.equal(tree.truncated, true);
            assert.ok(nodes(tree.root).length <= 40);

            return tree;
        };

        const stopPaths = (tree: LineageResponse) =>
            (tree.overflowActive ?? []).flatMap((node) => node.stopPath ?? []).sort();
        const expected = (count: number) =>
            Array.from(
                { length: count },
                (_, index) => `delegations/rec-deep-${index}/stop`,
            ).sort();
        const some = await stops();

        assert.equal(some.overflowActive?.length, 20);
        assert.deepEqual(stopPaths(some), expected(12));
        assert.equal(some.overflowTruncated, undefined);

        await seed(12, 22);
        const more = await stops();

        assert.equal(more.overflowActive?.length, 20);
        assert.equal(stopPaths(more).length, 20);
        assert.ok(stopPaths(more).every((path) => expected(22).includes(path)));
        assert.equal(more.overflowTruncated, true);
    } finally {
        await app.close();
    }
});

test("lineage shows subagents, opens from inside one, and hides them from people who cannot open their session", async () => {
    const { app } = await makeFixture("sessions-ux-subagents");

    helperGate = Promise.withResolvers<void>();

    try {
        await withApi(app, async (call) => {
            const parent = await newSession(app);
            const other = await newSession(app);

            await say(app, parent, "SPAWN helper");
            await until(
                () => app.subagentChildrenOf(owner(app), parent).some((row) => row.busy),
                "the helper works",
            );
            const child = Number(app.subagentChildrenOf(owner(app), parent)[0]!.conversationId);
            const tree = (await (
                await call(`sessions/${parent}/lineage`)
            ).json()) as LineageResponse;
            const helper = tree.root.children.find((node) => node.edge === "subagent")!;

            assert.deepEqual(
                [
                    helper.id,
                    helper.nodeKey,
                    helper.stopPath,
                    helper.subagent?.name,
                    helper.subagent?.busy,
                ],
                [child, `subagent:${child}`, `c/${child}/abort`, "helper", true],
            );
            assert.equal(tree.counts.subagents, 1);
            assert.equal(helper.preview, "Look.");

            // A reader the session is shared with sees the helper, never the owner-only preview.
            const reader = app.config.addUser("Reader", "guest", [String(parent)]);
            const shared = (await (
                await call(`sessions/${parent}/lineage`, undefined, reader.token)
            ).json()) as LineageResponse;
            const seen = shared.root.children.find((node) => node.id === child);

            assert.deepEqual([seen?.edge, seen?.preview], ["subagent", undefined]);

            const inside = (await (
                await call(`sessions/${child}/lineage`)
            ).json()) as LineageResponse;

            assert.deepEqual(
                [inside.currentId, inside.root.id, inside.root.children[0]?.id],
                [child, Number(parent), child],
            );

            const guest = app.config.addUser("Guest", "guest", [String(other)]);

            assert.equal(
                (await call(`sessions/${child}/lineage`, undefined, guest.token)).status,
                404,
            );

            helperGate.resolve();
            await until(
                () => !app.subagentChildrenOf(owner(app), parent).some((row) => row.busy),
                "the helper answered",
            );
            const done = (await (
                await call(`sessions/${parent}/lineage`)
            ).json()) as LineageResponse;

            assert.equal(done.root.children.find((node) => node.id === child)?.stopPath, undefined);
        });
    } finally {
        helperGate.resolve();
        await app.close();
    }
});

async function assertReviewMarksHidden(
    app: Awaited<ReturnType<typeof openApp>>,
    tabs: ReturnType<typeof fakeTab>[],
    source: ConversationId,
) {
    for (const tab of tabs) {
        app.detach(tab.client);
        tab.client.sessionsSent = undefined;
        await app.attach(tab.client);
        const rows = tab.last("sessions") as unknown as { id: number }[];

        assert.ok(
            rows.some((row) => row.id === Number(source)),
            "the origin itself is visible",
        );

        for (const event of tab.events.filter(({ event }) => event === "sessions")) {
            assert.doesNotMatch(
                JSON.stringify(event.data),
                /delegationReviews|delegationReview|review-receipt/,
            );
        }
    }
}

test("Result in chat: owner-only marks, auto-seen on target open, dismiss/undo persisted", async () => {
    const app = await openApp(model, join(root, "sessions-ux-review"));

    try {
        const source = await newSession(app);
        const target = await newSession(app);
        const user = owner(app);
        const guest = app.config.addUser("Guest", "guest").user;
        const scoped = { ...user, sessions: [String(source)] };
        const ownerTab = fakeTab(undefined, user);
        const guestTab = fakeTab(undefined, guest);
        const scopedTab = fakeTab(undefined, scoped);
        const rowOf = (id: ConversationId) =>
            (
                ownerTab.last("sessions") as unknown as {
                    id: number;
                    title?: string;
                    delegationReviews?: unknown;
                    delegationReview?: boolean;
                }[]
            ).find((row) => row.id === Number(id));

        await app.harness.commit(async (tx) => {
            (await tx.doc(DelegationsDoc)).items["review-receipt"] = seededReceipt(
                app,
                Number(source),
                Number(target),
                "Private fixture brief",
            );
        }, context);
        await app.attach(ownerTab.client);
        await app.commands.updateSession(source, user, { title: "Review origin" });
        await until(() => rowOf(source)?.title === "Review origin", "the prior broadcast");
        assert.equal(rowOf(source)?.delegationReviews, undefined);
        assert.equal(rowOf(target)?.delegationReview, undefined);

        await app.harness.commit(async (tx) => {
            (await tx.doc(DelegationsDoc)).items["review-receipt"]!.outcome = "Needs review";
        }, context);
        await until(() => rowOf(target)?.delegationReview === true, "the review broadcast");
        assert.deepEqual(rowOf(source)?.delegationReviews, [
            { id: "review-receipt", target: Number(target), name: "Worker" },
        ]);
        assert.equal(
            app.sessions(user).some((r) => "delegationReviews" in r || "delegationReview" in r),
            false,
        );
        await assertReviewMarksHidden(app, [guestTab, scopedTab], source);
        await assert.rejects(
            () => app.bots.delegations.setReviewSeen(guest, "review-receipt", { seen: true }),
            /owner/i,
        );
        await assert.rejects(
            () => app.bots.delegations.setReviewSeen(scoped, "review-receipt", { seen: true }),
            /owner/i,
        );

        const dismissed = await app.bots.delegations.setReviewSeen(user, "review-receipt", {
            seen: true,
            allForTarget: true,
        });

        assert.deepEqual(dismissed, ["review-receipt"]);
        await until(() => rowOf(target)?.delegationReview === undefined, "dismiss clears");
        await app.bots.delegations.setReviewSeen(user, "review-receipt", {
            seen: false,
            ids: dismissed,
        });
        await until(() => rowOf(target)?.delegationReview === true, "undo restores");

        const targetTab = fakeTab(target, user);

        await app.attach(targetTab.client);
        await until(() => rowOf(target)?.delegationReview === undefined, "open clears");
        app.detach(targetTab.client);
    } finally {
        await app.close();
    }
});

test("lineage snapshots only the 40 retained sessions, keeping the oldest current child", async (t) => {
    const { app, anchorA } = await makeFixture("sessions-ux-cap");

    try {
        const children: ConversationId[] = [];

        for (let i = 0; i < 45; i++) {
            children.push(await newSession(app));
        }

        const current = children[0]!;

        await app.harness.commit(async (tx) => {
            const { items } = await tx.doc(SessionsDoc);

            for (const child of children) {
                items[String(child)]!.linkedFrom = { id: Number(anchorA) };
            }
        }, context);
        const snapshot = t.mock.method(app.harness, "snapshot");
        const tree = await app.sessionLineage(current, owner(app));
        const reads = snapshot.mock.calls
            .filter((call) => Object.is(call.arguments[0], BackgroundDoc))
            .map((call) => Number(call.arguments[1]));

        assert.equal(tree.truncated, true);
        assert.equal(reads.length, 40);
        assert.ok(reads.includes(Number(current)));
        assert.deepEqual(
            new Set(reads),
            new Set([tree.root.id, ...tree.root.children.map((child) => child.id)]),
        );
    } finally {
        await app.close();
    }
});

test("after a restart, lineage reads no room or transcript, and an in-flight receipt still has Stop", async (t) => {
    const name = "sessions-ux-cold";
    const first = await makeFixture(name);
    const target = Number(await newSession(first.app));

    await first.app.harness.commit(async (tx) => {
        (await tx.doc(DelegationsDoc)).items["rec-live"] = seededReceipt(
            first.app,
            Number(first.anchorA),
            target,
            "Keep going",
        );
    }, context);
    await first.app.close();

    const app = await openApp(model, join(root, name), undefined, { mainBot: true });

    try {
        const lastSaid = t.mock.method(app.transcripts, "lastSaid");
        const ids = [first.anchorA, target as unknown as ConversationId];

        assert.deepEqual(
            ids.map((id) => app.openRoom(id)),
            [undefined, undefined],
        );
        const tree = await app.sessionLineage(first.anchorA, owner(app));

        assert.equal(lastSaid.mock.callCount(), 0);
        assert.deepEqual(
            ids.map((id) => app.openRoom(id)),
            [undefined, undefined],
        );
        assert.equal(
            tree.root.children.find((node) => node.delegationId === "rec-live")?.stopPath,
            "delegations/rec-live/stop",
        );

        // The ordinary list does read last words: the fixture was cold.
        app.sessions(owner(app));
        assert.ok(lastSaid.mock.callCount() > 0);
    } finally {
        await app.close();
    }
});

function makeHostRun(
    id: string,
    startedAt: number,
    extra: Partial<BackgroundTask> = {},
): BackgroundTask {
    return {
        id,
        command: "agy",
        cwd: work,
        pid: 100 + Number(id),
        startedAt,
        status: "running",
        notify: true,
        taskId: `t-${id}` as never,
        read: 0,
        antigravity: {
            folder: work,
            binary: "agy",
            mode: "plan",
            sandbox: true,
            model: "m",
            effort: "",
            agent: "pi-worker",
            autoCompact: "",
            timeLimitMinutes: 0,
            idleTimeoutMinutes: 20,
        },
        ...extra,
    };
}

async function seedHostLineageRuns(
    app: App,
    anchorA: ConversationId,
    target: ConversationId,
    botBId: string,
) {
    const now = Date.now();
    const base = makeHostRun("000001", now - 500);

    await app.harness.commit(async (tx) => {
        const receipts = await tx.doc(DelegationsDoc);

        receipts.items["rec-host-1"] = seededReceipt(app, Number(anchorA), Number(target), "Run 1");
        receipts.items["rec-host-2"] = seededReceipt(app, Number(anchorA), Number(target), "Run 2");
        (await tx.doc(BackgroundDoc, anchorA)).items["000001"] = base;

        const targetBg = await tx.doc(BackgroundDoc, target);

        targetBg.items["000001"] = makeHostRun("000001", now - 1900, {
            status: "exited",
            code: 0,
            delegation: "rec-host-1",
            antigravity: {
                ...base.antigravity!,
                scope: { kind: "delegated", receipt: "rec-host-1", source: target },
            },
        });
        targetBg.items["000002"] = makeHostRun("000002", now - 900, {
            delegation: "rec-host-2",
            antigravity: {
                ...base.antigravity!,
                scope: { kind: "delegated", receipt: "rec-host-2", source: target },
            },
        });
        targetBg.items["000003"] = makeHostRun("000003", now - 800, {
            groupWake: {
                groupId: "g-1",
                messageId: "m-1",
                originRoom: 999,
                members: [botBId],
                botId: botBId,
            },
            antigravity: {
                ...base.antigravity!,
                scope: {
                    kind: "group",
                    groupId: "g-1",
                    request: "r-1",
                    audience: "a-1",
                    source: target,
                },
            },
        });
    }, context);
}

test("non-Group lineage projects owner and delegated Antigravity runs with session-qualified keys, excludes Group jobs, and hides from non-owners", async () => {
    const { app, anchorA, anchorB, botBId } = await makeFixture("sessions-ux-host-lineage");

    try {
        await withApi(app, async (call) => {
            await seedHostLineageRuns(app, anchorA, anchorB, botBId);
            const tree = (await (
                await call(`sessions/${anchorA}/lineage`)
            ).json()) as LineageResponse;
            const directHost = tree.root.children.find((node) => node.edge === "host");
            const rec1 = tree.root.children.find((node) => node.delegationId === "rec-host-1");
            const rec2 = tree.root.children.find((node) => node.delegationId === "rec-host-2");

            assert.equal(directHost?.nodeKey, `host:${Number(anchorA)}:000001`);
            assert.equal(directHost?.hostSessionId, Number(anchorA));
            assert.equal(directHost?.hostRunId, "000001");
            assert.equal(directHost?.state, "working");
            assert.deepEqual(
                rec1?.children.map((node) => node.nodeKey),
                [`host:${Number(anchorB)}:000001`],
            );
            assert.deepEqual(
                rec2?.children.map((node) => node.nodeKey),
                [`host:${Number(anchorB)}:000002`],
            );
            assert.equal(tree.counts.hosts, 3);
            assert.ok(
                !JSON.stringify(tree).includes("000003"),
                "Group-scoped Antigravity jobs never leak into non-Group lineage",
            );

            const guest = app.config.addUser("GuestHost", "guest", [String(anchorA)]);
            const guestRes = await call(`sessions/${anchorA}/lineage`, undefined, guest.token);

            assert.equal(guestRes.status, 404);

            const shared = await newSession(app);

            await app.harness.commit(async (tx) => {
                (await tx.doc(BackgroundDoc, shared)).items["000009"] = makeHostRun(
                    "000009",
                    Date.now(),
                );
            }, context);
            const sharedGuest = app.config.addUser("SharedGuest", "guest", [String(shared)]);
            const guestTree = (await (
                await call(`sessions/${shared}/lineage`, undefined, sharedGuest.token)
            ).json()) as LineageResponse;
            const scoped = app.config.addUser("ScopedOwner", "owner", [String(shared)]);
            const scopedTree = (await (
                await call(`sessions/${shared}/lineage`, undefined, scoped.token)
            ).json()) as LineageResponse;

            assert.equal(guestTree.counts.hosts, 0);
            assert.equal(scopedTree.counts.hosts, 0);
            assert.ok(!JSON.stringify(guestTree).includes("000009"));
            assert.ok(!JSON.stringify(scopedTree).includes("000009"));
        });
    } finally {
        await app.close();
    }
});

test("session hello projects wroteLast for browsers only and survives restarts across p: and u: turns", async () => {
    const dir = join(root, "wrote-last-restart");
    const open = () => openApp(model, dir);
    let app = await open();

    const browserRow = async (a: App, id: ConversationId) => {
        const tab = fakeTab(undefined, owner(a));

        await a.attach(tab.client);
        const list = tab.last("sessions") as unknown as { id: number; wroteLast?: true }[];

        a.detach(tab.client);

        return list.find((s) => s.id === Number(id));
    };

    try {
        const id = await newSession(app);

        await app.commands.submit(
            id,
            owner(app),
            { text: "auto brief", requestId: "delegation-1" },
            "delegation",
        );
        await until(() => !app.isBusy(id) && app.endedAt(id) !== undefined, "p: run finished");
        assert.equal((await browserRow(app, id))?.wroteLast, undefined, "p: is not wroteLast");

        await say(app, id, "human follow-up");
        await until(() => app.attribution.wroteLast(id), "u: human turn sets wroteLast");
        assert.equal((await browserRow(app, id))?.wroteLast, true, "browser hello gets wroteLast");
        assert.equal(
            (
                app.sessions(owner(app)).find((s) => s.id === Number(id)) as
                    { wroteLast?: true } | undefined
            )?.wroteLast,
            undefined,
            "non-browser app.sessions() omits wroteLast",
        );

        await app.close();
        app = await open();
        assert.equal((await browserRow(app, id))?.wroteLast, true, "wroteLast survives restart");

        await app.commands.submit(
            id,
            owner(app),
            { text: "second auto brief", requestId: "delegation-2" },
            "delegation",
        );
        await until(
            () => !app.isBusy(id) && !app.attribution.wroteLast(id),
            "newer p: resets wroteLast",
        );
        assert.equal(
            (await browserRow(app, id))?.wroteLast,
            undefined,
            "newer p: clears wroteLast",
        );

        await app.close();
        app = await open();
        assert.equal(
            (await browserRow(app, id))?.wroteLast,
            undefined,
            "cleared wroteLast survives restart",
        );
    } finally {
        await app.close();
    }
});

async function seedCrossParentDelegation(app: App) {
    const create = async () => Number(await newSession(app));
    const [originA, callerB, queuedC, target, plain, groupRoom, builder] = await Promise.all([
        create(),
        create(),
        create(),
        create(),
        create(),
        create(),
        create(),
    ]);

    await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(SessionsDoc);

        items[String(groupRoom)]!.groupRoom = { groupId: "g1", botId: "b1" };
        items[String(builder)]!.linkedFrom = { id: target, role: "build" };
        const delegations = await tx.doc(DelegationsDoc);

        delegations.chats ??= {};
        delegations.chats[String(target)] = { source: originA };
        delegations.items["rec-origin"] = {
            ...seededReceipt(app, originA, target, "Original task"),
            submission: "sub-a" as never,
            outcome: "Completed",
            delivery: "placed",
            startedAt: 1_000,
            settledAt: 1_500,
        };
        delegations.items["rec-active"] = {
            ...seededReceipt(app, callerB, target, "Active cross-parent task"),
            submission: "sub-b" as never,
            startedAt: 2_000,
        };
        delegations.items["rec-queued"] = {
            ...seededReceipt(app, queuedC, target, "Queued third-party task"),
            submission: "sub-c" as never,
            queued: true,
            startedAt: 3_000,
        };
        delegations.items["rec-group"] = {
            ...seededReceipt(app, groupRoom, target, "Group task"),
            submission: "sub-g" as never,
            startedAt: 4_000,
            group: { groupId: "g1", messageId: "m1", originRoom: groupRoom, members: ["b1"] },
        };
        delegations.items["rec-plain"] = {
            ...seededReceipt(app, callerB, plain, "Into ordinary owner chat"),
            submission: "sub-p" as never,
            startedAt: 5_000,
        };
    }, context);

    return { originA, callerB, target, plain, builder };
}

test("cross-parent delegated chat projects active/latest display parent in sessions and lineage while preserving spend origin", async () => {
    const { app } = await makeFixture("sessions-ux-display-source");

    try {
        await withApi(app, async (call) => {
            const { originA, callerB, target, plain, builder } =
                await seedCrossParentDelegation(app);
            const rowOf = (id: number) =>
                app.sessions(owner(app)).find((session) => session.id === id);

            assert.equal(rowOf(target)?.delegatedFrom?.id, callerB);
            assert.equal(rowOf(plain)?.delegatedFrom, undefined);
            assert.equal(
                Number(app.bots.delegations.sourceOf(target as unknown as ConversationId)),
                originA,
            );
            const tree = (await (
                await call(`sessions/${builder}/lineage`)
            ).json()) as LineageResponse;

            assert.equal(tree.root.id, callerB);

            // Settling keeps callerB until archived, then falls back to originA.
            await app.harness.commit(async (tx) => {
                const rec = (await tx.doc(DelegationsDoc)).items["rec-active"]!;

                rec.outcome = "Completed";
                rec.delivery = "placed";
                rec.settledAt = 2_500;
            }, context);
            assert.equal(rowOf(target)?.delegatedFrom?.id, callerB);

            await app.harness.commit(async (tx) => {
                (await tx.doc(SessionsDoc)).items[String(callerB)]!.archived = true;
            }, context);
            assert.equal(rowOf(target)?.delegatedFrom?.id, originA);
        });
    } finally {
        await app.close();
    }
});
