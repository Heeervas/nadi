import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import {
    type App,
    cleanUp,
    context,
    lastText,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "../../helpers.ts";
import { createHandler } from "../../../src/server/http.ts";
import {
    ArtifactsDoc,
    BotWorkspaceDoc,
    NotesDoc,
    PinsDoc,
    ScheduleDoc,
    SessionsDoc,
} from "../../../src/server/storage/docs.ts";
import { NOTE_ENTRY } from "../../../src/server/sessions/records/entry-format.ts";
import { TITLE_PROMPT } from "../../../src/server/sessions/lifecycle/titles.ts";

const model = scriptedModel((request) => {
    const { text } = lastText(request as never);

    if (text.startsWith(TITLE_PROMPT)) {
        return fauxAssistantMessage([fauxText("🟢 Fixture Session")]);
    }

    return fauxAssistantMessage([fauxText(`Reply: ${text}`)]);
});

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
    const createdA = await app.bots.create(owner(app), {
        name: "work",
        kind: "host",
        folder: work,
        role: "Work operator",
    });
    const createdB = await app.bots.create(owner(app), {
        name: "scout",
        kind: "host",
        folder: work,
        role: "Scout",
    });
    const om = app.bots.list().find((item) => item.bot.main === true)!;

    return {
        app,
        anchorA: createdA.id as unknown as ConversationId,
        anchorB: createdB.id as unknown as ConversationId,
        omAnchor: om.conversationId,
    };
}

test("bot home: folders, pins, archive -> GET -> restore preservation, auth, and Om anchor", async () => {
    const { app, anchorA, anchorB, omAnchor } = await makeFixture("bot-home-crud");

    await withApi(app, async (call) => {
        const startChild = async (anchor: ConversationId, requestId: string) => {
            const res = await call(`profile-sessions/${anchor}`, { requestId });
            const json = await res.json();

            assert.equal(res.status, 200, JSON.stringify(json));

            return json.id as number;
        };

        const child1 = await startChild(anchorA, "bh-1");
        const child2 = await startChild(anchorA, "bh-2");
        const otherBotChild = await startChild(anchorB, "bh-other");

        // Auth: non-owner and session-scoped user must be rejected on BOTH GET and POST.
        const guest = app.config.addUser("guest", "guest");
        const scoped = app.config.addUser("scoped", "owner", [String(anchorA)]);

        assert.equal((await call(`bot-home/${anchorA}`, undefined, guest.token)).status, 403);
        assert.equal((await call(`bot-home/${anchorA}`, undefined, scoped.token)).status, 403);
        assert.equal(
            (
                await call(
                    `bot-home/${anchorA}/pin`,
                    { sessionId: child1, pinned: true },
                    guest.token,
                )
            ).status,
            403,
        );
        assert.equal(
            (
                await call(
                    `bot-home/${anchorA}/folders`,
                    { action: "create", name: "Q3" },
                    scoped.token,
                )
            ).status,
            403,
        );

        // Anchor ("Infinite session") cannot be manually unpinned or moved; cross-bot IDs rejected.
        assert.equal(
            (await call(`bot-home/${anchorA}/pin`, { sessionId: Number(anchorA), pinned: false }))
                .status,
            400,
        );
        assert.equal(
            (await call(`bot-home/${anchorA}/pin`, { sessionId: otherBotChild, pinned: true }))
                .status,
            404,
        );

        // Create, duplicate-reject, rename folder, assign child1, pin child1.
        const createdFolderRes = await call(`bot-home/${anchorA}/folders`, {
            action: "create",
            name: "  Trimestre  ",
        });

        assert.equal(createdFolderRes.status, 200);
        const createdFolderBody = await createdFolderRes.json();
        const folderId = createdFolderBody.folders[0].id as string;

        assert.equal(createdFolderBody.folders[0].name, "Trimestre");
        assert.equal(
            (await call(`bot-home/${anchorA}/folders`, { action: "create", name: "trimestre" }))
                .status,
            409,
        );
        assert.equal(
            (
                await call(`bot-home/${anchorA}/folders`, {
                    action: "rename",
                    id: folderId,
                    name: "Q3",
                })
            ).status,
            200,
        );
        assert.equal(
            (await call(`bot-home/${anchorA}/assign`, { sessionId: child1, folderId })).status,
            200,
        );
        assert.equal(
            (await call(`bot-home/${anchorA}/pin`, { sessionId: child1, pinned: true })).status,
            200,
        );

        // Archive preservation (Astra MAJOR #1): archive -> GET -> restore keeps pin and folder!
        await app.commands.updateSession(child1 as unknown as ConversationId, owner(app), {
            archived: true,
        });
        const whileArchivedRes = await call(`bot-home/${anchorA}`);

        assert.equal(whileArchivedRes.status, 200);
        const whileArchived = await whileArchivedRes.json();

        assert.deepEqual(whileArchived.workspace.pinnedSessionIds, []);
        assert.equal(whileArchived.workspace.folderCounts[folderId], 0);
        assert.deepEqual(whileArchived.recentIds, [child2]);

        // Unrelated write mutation while child1 is archived must ALSO preserve child1's pin & folder!
        assert.equal(
            (await call(`bot-home/${anchorA}/pin`, { sessionId: child2, pinned: true })).status,
            200,
        );
        assert.equal(
            (await call(`bot-home/${anchorA}/pin`, { sessionId: child2, pinned: false })).status,
            200,
        );

        // Stored doc must NOT have been mutated by GET or pruned of archived child1 on writes!
        const storedAfterGet = await app.harness.snapshot(BotWorkspaceDoc, anchorA, context);

        assert.deepEqual(storedAfterGet?.pinnedSessionIds, [child1]);
        assert.equal(storedAfterGet?.sessionFolder[String(child1)], folderId);

        // Omitting folderId on /assign must reject 400 and keep the existing assignment; explicit null removes it.
        await app.commands.updateSession(child1 as unknown as ConversationId, owner(app), {
            archived: false,
        });
        assert.equal((await call(`bot-home/${anchorA}/assign`, { sessionId: child1 })).status, 400);
        const stillAssigned = await (await call(`bot-home/${anchorA}`)).json();

        assert.equal(stillAssigned.workspace.sessionFolder[String(child1)], folderId);
        assert.equal(
            (await call(`bot-home/${anchorA}/assign`, { sessionId: child1, folderId: null }))
                .status,
            200,
        );
        const unassigned = await (await call(`bot-home/${anchorA}`)).json();

        assert.equal(unassigned.workspace.sessionFolder[String(child1)], undefined);

        // Re-assign so delete-folder assertion below verifies unassign-on-delete.
        assert.equal(
            (await call(`bot-home/${anchorA}/assign`, { sessionId: child1, folderId })).status,
            200,
        );

        // Verify restored pin & folder both present.
        const restored = await (await call(`bot-home/${anchorA}`)).json();

        assert.deepEqual(restored.workspace.pinnedSessionIds, [child1]);
        assert.equal(restored.workspace.sessionFolder[String(child1)], folderId);
        assert.equal(restored.workspace.folderCounts[folderId], 1);

        // Deleting folder unassigns sessions without deleting conversations.
        const delRes = await call(`bot-home/${anchorA}/folders`, {
            action: "delete",
            id: folderId,
        });

        assert.equal(delRes.status, 200);
        const afterDel = await (await call(`bot-home/${anchorA}`)).json();

        assert.deepEqual(afterDel.workspace.folders, []);
        assert.deepEqual(afterDel.workspace.pinnedSessionIds, [child1]);
        assert.equal(app.isDeleted(child1 as unknown as ConversationId), false);

        // Om (main bot) anchor is supported directly on GET /api/bot-home/:omAnchor.
        const omRes = await call(`bot-home/${omAnchor}`);

        assert.equal(omRes.status, 200);
        const omBody = await omRes.json();

        assert.equal(omBody.anchor, Number(omAnchor));
        assert.equal(omBody.infinite.conversationId, Number(omAnchor));

        // Retired anchor is rejected with 404.
        await app.bots.setRetired(owner(app), anchorB, true);
        assert.equal((await call(`bot-home/${anchorB}`)).status, 404);
    });
});

test("bot home: artifact-first preview, cold peekLines without opening rooms, and 13th-oldest folder item", async () => {
    const { app, anchorA } = await makeFixture("bot-home-previews");

    let oldestId!: ConversationId;
    let newestId!: ConversationId;
    let folderId!: string;

    await withApi(app, async (call) => {
        // Create oldestId and write its turn FIRST so the 12 newer siblings sort ahead of it.
        const firstRes = await call(`profile-sessions/${anchorA}`, { requestId: "cold-0" });
        const firstBody = await firstRes.json();

        oldestId = firstBody.id as unknown as ConversationId;
        await say(app, oldestId, "Check Q3 revenue breakdown");

        // Ensure newer siblings have strictly later timestamps.
        await new Promise((resolve) => setTimeout(resolve, 15));

        const ids: number[] = [Number(oldestId)];

        for (let i = 1; i < 13; i++) {
            const res = await call(`profile-sessions/${anchorA}`, { requestId: `cold-${i}` });
            const { id } = await res.json();

            ids.push(id as number);
        }

        newestId = ids[ids.length - 1] as unknown as ConversationId;

        await app.harness.commit(async (tx) => {
            const artifacts = await tx.doc(ArtifactsDoc, newestId);

            artifacts.items["report-old"] = {
                title: "Older Draft",
                type: "markdown",
                versions: [
                    { version: 1, taskId: "t1" as unknown as TaskId, size: 120, createdAt: 1000 },
                ],
            };
            artifacts.items["report-new"] = {
                title: "Q3 Margins Table",
                type: "html",
                versions: [
                    { version: 1, taskId: "t2" as unknown as TaskId, size: 420, createdAt: 2000 },
                    { version: 2, taskId: "t3" as unknown as TaskId, size: 640, createdAt: 5000 },
                ],
            };
        }, context);

        const folderBody = await (
            await call(`bot-home/${anchorA}/folders`, { action: "create", name: "Archivo" })
        ).json();

        folderId = folderBody.folders[0].id as string;
        assert.equal(
            (await call(`bot-home/${anchorA}/assign`, { sessionId: Number(oldestId), folderId }))
                .status,
            200,
        );
    });

    // Reopen a fresh cold app instance on the same data directory so oldestId has NO open Room.
    await app.close();
    const coldApp = await openApp(model, join(root, "bot-home-previews"), undefined, {
        mainBot: true,
    });

    await withApi(coldApp, async (call) => {
        assert.equal(coldApp.openRoom(oldestId), undefined);

        // Root GET caps recents at 12 (excluding oldestId) and includes latest artifact metadata on newestId.
        const rootHome = await (await call(`bot-home/${anchorA}`)).json();

        assert.equal(rootHome.recentIds.length, 12);
        assert.equal(rootHome.totalRecentCount, 13);
        assert.equal(typeof rootHome.capabilities?.agentTag, "string");
        assert.equal(rootHome.capabilities?.skillsLabel, "all");
        assert.equal(rootHome.recentIds.includes(Number(oldestId)), false);
        assert.equal(rootHome.workspace.folderCounts[folderId], 1);
        assert.equal(rootHome.previews[String(newestId)]?.artifact?.artifactId, "report-new");
        assert.equal(rootHome.previews[String(newestId)]?.artifact?.version, 2);
        assert.equal(rootHome.previews[String(newestId)]?.artifact?.title, "Q3 Margins Table");
        assert.equal(coldApp.openRoom(oldestId), undefined);

        // Folder GET filters BEFORE capping, returning cold oldestId's peekLines WITHOUT opening its room!
        const folderHome = await (
            await call(`bot-home/${anchorA}?folder=${encodeURIComponent(folderId)}`)
        ).json();

        assert.deepEqual(folderHome.recentIds, [Number(oldestId)]);
        assert.equal(coldApp.openRoom(oldestId), undefined);
        const oldestLines = folderHome.previews[String(oldestId)]?.lines ?? [];

        assert.ok(
            oldestLines.some((line: { text?: string }) =>
                line.text?.includes("Check Q3 revenue breakdown"),
            ),
            `expected peekLines to contain user text, got ${JSON.stringify(oldestLines)}`,
        );
    });
});

function tagBotRoutine(
    items: Record<string, { routine?: string; routineRun?: unknown; updatedAt?: number }>,
    home: ConversationId,
    id: ConversationId,
    run?: { key: string; admitted?: true; updatedAt?: number },
) {
    items[String(id)]!.routine = "sched-1";

    if (run) {
        items[String(id)]!.routineRun = {
            home: Number(home),
            schedule: "sched-1",
            key: run.key,
            ...(run.admitted ? { admitted: true } : {}),
        };
    }

    if (run?.updatedAt) {
        items[String(id)]!.updatedAt = run.updatedAt;
    }
}

test("bot home: includes admitted routineRun (deduped 1 per routine) with clean preview, excludes reserved observer and empty home", async () => {
    const { app, anchorA } = await makeFixture("bot-home-routines");
    const ids: ConversationId[] = [];

    await withApi(app, async (call) => {
        for (const key of ["rt-home", "rt-run1", "rt-run2", "rt-obs"]) {
            const res = await call(`profile-sessions/${anchorA}`, { requestId: key });

            ids.push((await res.json()).id as ConversationId);
        }
    });

    const [home, run1, run2, observer] = ids as [
        ConversationId,
        ConversationId,
        ConversationId,
        ConversationId,
    ];

    await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(SessionsDoc);
        const now = Date.now();

        tagBotRoutine(items, home, home);
        tagBotRoutine(items, home, run1, { key: "k1", admitted: true, updatedAt: now + 1000 });
        tagBotRoutine(items, home, run2, { key: "k2", admitted: true, updatedAt: now + 2000 });
        tagBotRoutine(items, home, observer, { key: "k3" });
        (await tx.doc(ScheduleDoc, home)).items["sched-1"] = {
            id: "sched-1",
            taskId: 1 as unknown as TaskId,
            text: "Daily Digest",
            content: "",
            next: now + 60_000,
            zone: "UTC",
            script: true,
            perRun: { passive: true },
            runs: 2,
            createdAt: now,
        };
    }, context);

    await (
        await (
            await app.conversation(run2)
        ).submit(
            {
                type: "write",
                entry: {
                    kind: NOTE_ENTRY,
                    data: { name: "Daily Digest", text: "ran", scriptOutput: "CLEAN_REPORT_LINE" },
                },
            },
            context,
        )
    ).wait(context);
    await app.close();
    const reopened = await openApp(model, join(root, "bot-home-routines"), undefined, {
        mainBot: true,
    });

    await withApi(reopened, async (call) => {
        reopened.sessions(owner(reopened));
        await new Promise((resolve) => setTimeout(resolve, 40));
        const body = await (await call(`bot-home/${anchorA}`)).json();

        assert.equal(body.recentIds.includes(Number(home)), false, "empty perRun home excluded");
        assert.equal(body.recentIds.includes(Number(run2)), true);
        assert.equal(body.recentIds.includes(Number(run1)), false);
        assert.equal(body.recentIds.includes(Number(observer)), false);
        const lines = body.previews[String(run2)]?.lines ?? [];

        assert.ok(
            lines.some(
                (l: { text?: string }) =>
                    l.text?.includes("CLEAN_REPORT_LINE") && !l.text?.includes("<gate-context"),
            ),
        );
    });
});

async function seedBotShelfDocs(
    app: App,
    ids: {
        anchorA: ConversationId;
        activeId: ConversationId;
        archivedId: ConversationId;
        routineRunId: ConversationId;
        observerId: ConversationId;
        groupRoomId: ConversationId;
        botBChildId: ConversationId;
    },
) {
    const now = Date.now();

    await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(SessionsDoc);

        items[String(ids.archivedId)]!.archived = true;
        items[String(ids.archivedId)]!.title = "Pulse";
        tagBotRoutine(items, ids.activeId, ids.routineRunId, {
            key: "sh-k1",
            admitted: true,
            updatedAt: now + 500,
        });
        tagBotRoutine(items, ids.activeId, ids.observerId, { key: "sh-k2" });
        items[String(ids.groupRoomId)]!.groupRoom = { groupId: "grp-1", botId: "work" };

        const addArt = async (cid: ConversationId, id: string, title: string, at: number) => {
            (await tx.doc(ArtifactsDoc, cid)).items[id] = {
                title,
                type: "html",
                versions: [
                    { version: 1, taskId: "t1" as unknown as TaskId, size: 128, createdAt: at },
                ],
            };
        };

        for (const [cid, id, title, at] of [
            [ids.anchorA, "shared", "Infinite Art", now + 100],
            [ids.activeId, "shared", "Active Art", now + 400],
            [ids.archivedId, "pulse-art", "Pulse Report", now + 300],
            [ids.routineRunId, "rt-art", "Routine Report", now + 200],
            [ids.observerId, "obs-art", "Hidden Observer", now + 900],
            [ids.groupRoomId, "grp-art", "Hidden Group", now + 950],
            [ids.botBChildId, "shared", "Bot B Art", now + 999],
        ] as const) {
            await addArt(cid, id, title, at);
        }

        const meId = owner(app).id;

        (await tx.doc(PinsDoc, ids.activeId)).items.push({
            id: "e1",
            entryId: 1,
            text: "Active pin",
            author: "Pi",
            by: meId,
            at: now + 200,
        });
        (await tx.doc(PinsDoc, ids.archivedId)).items.push({
            id: "c1",
            chatId: "chat-1",
            text: "Archived chat pin",
            author: "Owner",
            by: meId,
            at: now + 350,
        });
        (await tx.doc(PinsDoc, ids.groupRoomId)).items.push({
            id: "e9",
            entryId: 9,
            text: "Hidden group pin",
            author: "Pi",
            by: meId,
            at: now + 900,
        });

        for (const [cid, text, at] of [
            [ids.anchorA, "Bot A anchor note", now + 100],
            [ids.archivedId, "Archived session note", now + 300],
            [ids.groupRoomId, "Hidden group note", now + 500],
        ] as const) {
            Object.assign(await tx.doc(NotesDoc, cid), { text, rev: 1, by: meId, at });
        }
    }, context);
}

test("bot home shelf: aggregates artifacts, pins, anchorNotes and sessionNotes across active/archived/routine sessions, enforces auth and exclusions, and stays cold", async () => {
    const { app, anchorA, anchorB } = await makeFixture("bot-home-shelf");
    let activeId!: ConversationId;
    let archivedId!: ConversationId;
    let routineRunId!: ConversationId;
    let observerId!: ConversationId;
    let groupRoomId!: ConversationId;
    let botBChildId!: ConversationId;

    await withApi(app, async (call) => {
        const guest = app.config.addUser("shelf-guest", "guest");
        const scoped = app.config.addUser("shelf-scoped", "owner", [String(anchorA)]);

        assert.equal((await call(`bot-home/${anchorA}/shelf`, undefined, guest.token)).status, 403);
        assert.equal(
            (await call(`bot-home/${anchorA}/shelf`, undefined, scoped.token)).status,
            403,
        );

        const mk = async (anchor: ConversationId, key: string) =>
            (await (await call(`profile-sessions/${anchor}`, { requestId: key })).json())
                .id as ConversationId;

        activeId = await mk(anchorA, "sh-active");
        archivedId = await mk(anchorA, "sh-archived");
        routineRunId = await mk(anchorA, "sh-routine-run");
        observerId = await mk(anchorA, "sh-observer");
        groupRoomId = await mk(anchorA, "sh-group-room");
        botBChildId = await mk(anchorB, "sh-botb");
    });

    await seedBotShelfDocs(app, {
        anchorA,
        activeId,
        archivedId,
        routineRunId,
        observerId,
        groupRoomId,
        botBChildId,
    });
    await app.close();
    const cold = await openApp(model, join(root, "bot-home-shelf"), undefined, { mainBot: true });

    await withApi(cold, async (call) => {
        assert.equal(cold.openRoom(archivedId), undefined);
        const res = await call(`bot-home/${anchorA}/shelf`);

        assert.equal(res.status, 200);
        const body = await res.json();

        assert.deepEqual(
            body.artifacts.map((a: { title: string }) => a.title),
            ["Active Art", "Pulse Report", "Routine Report", "Infinite Art"],
        );
        assert.equal("taskId" in body.artifacts[0].versions[0], false);
        assert.deepEqual(
            body.pins.map((p: { text: string }) => p.text),
            ["Archived chat pin", "Active pin"],
        );
        assert.equal(body.anchorNotes.text, "Bot A anchor note");
        assert.deepEqual(
            body.sessionNotes.map((n: { text: string }) => n.text),
            ["Archived session note"],
        );
        assert.equal(cold.openRoom(archivedId), undefined);

        const bodyB = await (await call(`bot-home/${anchorB}/shelf`)).json();

        assert.deepEqual(
            bodyB.artifacts.map((a: { title: string }) => a.title),
            ["Bot B Art"],
        );
    });
});
