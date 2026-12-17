import {
    cleanUp,
    context,
    home,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, InboxDoc, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
    BotPoliciesDoc,
    DeletedDoc,
    HeldDoc,
    HooksDoc,
    type RemovedSession,
    RepoWatchesDoc,
    SessionsDoc,
    WatchDoc,
} from "../../../../src/server/storage/docs.ts";
import { exampleMarkdown } from "../../../../src/server/extensions/nadi-evals/template.ts";
import { createHandler } from "../../../../src/server/http.ts";
import { BotMailRelayDoc } from "../../../../src/server/nadi/bots/coordination/intercom.ts";
import { DelegationsDoc } from "../../../../src/server/nadi/bots/coordination/delegations.ts";
import { GroupsDoc } from "../../../../src/server/nadi/bots/coordination/groups.ts";
import {
    checkCompactSpace,
    LARGE_DATABASE_BYTES,
    purgeConversationsFromSqlite,
    readLastPurge,
    readPendingPurge,
    writePendingPurge,
} from "../../../../src/server/storage/sqlite-purge.ts";

after(cleanUp);

function startHttp(app: Awaited<ReturnType<typeof openApp>>) {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    return new Promise<{ url: string; token: string; close: () => Promise<void> }>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address() as AddressInfo;

            resolve({
                url: `http://127.0.0.1:${port}`,
                token: app.config.ownerToken,
                close: () => {
                    server.closeAllConnections();

                    return new Promise<void>((done) => server.close(() => done()));
                },
            });
        });
    });
}

async function apiPost(
    url: string,
    token: string,
    path: string,
    body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
    const response = await fetch(`${url}${path}`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "x-pocket": "1",
        },
        body: JSON.stringify(body),
    });

    return {
        status: response.status,
        json: (await response.json().catch(() => ({}))) as Record<string, unknown>,
    };
}

function initGitRepo(dir: string): void {
    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    writeFileSync(join(dir, "README.md"), "hello\n");
    execFileSync("git", ["add", "README.md"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

async function openWithModel(dataDir: string, opts?: Parameters<typeof openApp>[3]) {
    const app = await openApp(scriptedModel(), dataDir, undefined, opts);

    await app.setDefaultModel(owner(app), { provider: "faux", modelId: "faux-1" });

    return app;
}

test("1. tombstone fence rejects open tabs, HTTP routes, durable admissions, and aborts/unlinks mid-stream uploads", async (t) => {
    const dataDir = join(root, "tombstone-fence");
    const app = await openWithModel(dataDir);

    t.after(() => app.close());
    const http = await startHttp(app);

    t.after(() => http.close());

    const me = owner(app);
    const { id } = await app.commands.createSession(me, { title: "To tombstone" });
    const handle = await app.conversation(id);

    await say(app, id, "hello before removal");

    // Seed a held message so we can also test sendHeld rejection after tombstoning.
    await app.harness.commit(async (tx) => {
        (await tx.doc(HeldDoc, id)).items.push({
            key: "h1",
            content: "held text",
            mode: "followUp",
            requestId: "held-req-1",
            heldAt: Date.now(),
        });
    }, context);

    await app.commands.updateSession(id, me, { archived: true });

    // Start a slow streaming upload BEFORE tombstoning and pause mid-body.
    const uploadDone = new Promise<{
        status?: number;
        body?: string;
        disconnected: boolean;
    }>((resolve, reject) => {
        let settled = false;

        const finish = (result: { status?: number; body?: string; disconnected: boolean }) => {
            if (!settled) {
                settled = true;
                resolve(result);
            }
        };

        const req = httpRequest(
            `${http.url}/api/c/${String(id)}/upload?name=stream.bin`,
            {
                method: "POST",
                headers: {
                    authorization: `Bearer ${http.token}`,
                    "content-type": "application/octet-stream",
                    "x-pocket": "1",
                },
            },
            (res) => {
                const chunks: Buffer[] = [];

                res.on("data", (c: Buffer) => chunks.push(c));
                res.on("end", () =>
                    finish({
                        status: res.statusCode ?? 0,
                        body: Buffer.concat(chunks).toString(),
                        disconnected: false,
                    }),
                );
                res.on("error", () => finish({ disconnected: true }));
            },
        );

        req.on("error", () => finish({ disconnected: true }));
        req.write(Buffer.alloc(1024, 65));

        // Tombstone the session mid-upload!
        setTimeout(() => {
            void app.sessionCleanup
                .remove(me.id, [Number(id)])
                .then(() => {
                    if (!req.destroyed) {
                        req.write(Buffer.alloc(1024, 66));
                        req.end();
                    }
                })
                .catch(reject);
        }, 60);
    });

    const uploadResult = await uploadDone;

    // A slow machine can finish the removal before the upload is admitted: then it is refused as unknown (404).
    assert.ok(
        uploadResult.disconnected || uploadResult.status === 409 || uploadResult.status === 404,
        `Expected mid-stream upload disconnect or 409/404 refusal, got ${JSON.stringify(uploadResult)}`,
    );

    // Verify no partial uploaded file remained on disk.
    const uploadDir = join(dataDir, "uploads", String(id));
    const remainingFiles = existsSync(uploadDir) ? readdirSync(uploadDir) : [];

    assert.deepEqual(
        remainingFiles,
        [],
        "Partial upload must be unlinked after mid-stream tombstone",
    );

    // Separately verify a fresh post-tombstone HTTP upload is refused with 404 (not synthetic).
    const postTombstoneUpload = await fetch(
        `${http.url}/api/c/${String(id)}/upload?name=after.bin`,
        {
            method: "POST",
            headers: {
                authorization: `Bearer ${http.token}`,
                "content-type": "application/octet-stream",
                "x-pocket": "1",
            },
            body: Buffer.from("late upload"),
        },
    );

    assert.equal(postTombstoneUpload.status, 404);

    // Verify canSee, conversation(), HTTP /api/c/:id/*, submit, sendHeld, and durable admission via cached handle all reject.
    assert.equal(app.canSee(me, id), false);
    await assert.rejects(() => app.conversation(id), /removed/i);
    await assert.rejects(
        () => app.commands.submit(id, me, { text: "late", requestId: "late-1" }),
        /not shared|removed/i,
    );
    await assert.rejects(() => app.commands.sendHeld(id, me), /not shared|removed/i);
    // Even using the previously acquired Conversation handle directly, durable admission inside tx MUST reject!
    await assert.rejects(
        () =>
            handle.submit(
                {
                    type: "input",
                    content: "bypass attempt",
                    whenBusy: "followUp",
                    requestId: "bypass-1",
                },
                context,
            ),
        /removed/i,
    );

    const submitHttp = await apiPost(http.url, http.token, `/api/c/${String(id)}/submit`, {
        text: "late http",
        requestId: "late-http-1",
    });

    assert.equal(submitHttp.status, 404);

    // Tombstone exists with done timestamp.
    const deleted = await app.harness.snapshot(DeletedDoc, context);

    assert.ok(deleted?.items[String(id)]?.done !== undefined);
});

test("2. fork chain A -> B -> C: deleting B keeps C accessible, keeps A's uploads readable by C, and preserves shared worktree & branch", async (t) => {
    const dataDir = join(root, "fork-chain");
    const repoDir = join(root, "fork-repo");

    initGitRepo(repoDir);
    const app = await openWithModel(dataDir);

    t.after(() => app.close());
    const me = owner(app);

    // Create A in a git worktree and put an upload in A's upload folder.
    const { id: idA } = await app.commands.createSession(me, {
        cwd: repoDir,
        title: "Session A",
        worktree: true,
    });

    await say(app, idA, "turn in A");
    const uploadA = join(app.workspace.uploadDirectory(idA), "note-a.txt");

    writeFileSync(uploadA, "from A");
    const metaA = app.sessionMeta(idA)!;

    assert.ok(metaA.worktree !== undefined);

    // Find A's assistant entry and fork A -> B (sharing A's worktree folder) -> C (sharing A's worktree folder).
    const entriesA = await (await app.conversation(idA)).entries({}, 20, undefined, context);
    const replyA = entriesA.items.find((e) => e.kind === "pi.assistant")!;
    const { id: idB } = await app.commands.fork(idA, me, {
        entryId: Number(replyA.id),
        worktree: false,
    });

    await say(app, idB, "turn in B");
    const uploadB = join(app.workspace.uploadDirectory(idB), "note-b.txt");

    writeFileSync(uploadB, "from B");
    const entriesB = await (await app.conversation(idB)).entries({}, 20, undefined, context);
    const replyB = entriesB.items.findLast((e) => e.kind === "pi.assistant")!;
    const { id: idC } = await app.commands.fork(idB, me, {
        entryId: Number(replyB.id),
        worktree: false,
    });

    // Archive and remove intermediate fork B while C survives.
    await app.commands.updateSession(idB, me, { archived: true });
    const [outcomeB] = await app.sessionCleanup.remove(me.id, [Number(idB)]);

    assert.equal(outcomeB?.done, true);

    // CRITICAL Sol adjustment: deleting B must NOT block surviving fork C (tombstone ancestor is ownership-only, NEVER forkedFrom)!
    assert.equal(app.isDeleted(idB), true);
    assert.equal(app.isDeleted(idC), false);
    assert.equal(app.canSee(me, idC), true);
    await say(app, idC, "C still works after B is tombstoned");

    // CRITICAL: C can STILL resolve A's upload walking through B's DeletedDoc tombstone!
    const guest = { ...me, role: "viewer" as const };
    const resolvedFromC = app.workspace.conversationFile(guest, idC, uploadA);

    assert.equal(readFileSync(resolvedFromC, "utf8"), "from A");

    // Stage 1 leaves B's upload file intact on disk until explicit Stage 2 purge.
    assert.equal(existsSync(uploadB), true);

    // Storage status reports B as retainedByForks (not eligible to purge while C survives).
    const status = await app.sessionCleanup.storageStatus(me.id);

    assert.equal(status.retainedByForks, 1);
    assert.equal(status.pendingPurge, 0);

    // Shared worktree guard: A's worktree is shared by C, so A's plan marks it "shared" and never removes it or its git branch.
    await app.commands.updateSession(idA, me, { archived: true });
    const [planA] = await app.sessionCleanup.plan(me.id, [Number(idA)]);

    assert.equal(planA?.worktree?.state, "shared");
    const [wtClean] = await app.sessionCleanup.cleanUp(me.id, [Number(idA)]);

    assert.equal(wtClean?.done, false);
    assert.equal(existsSync(metaA.worktree.path), true);
    const branchList = execFileSync("git", ["branch", "--list", metaA.worktree.branch], {
        cwd: repoDir,
        encoding: "utf8",
    });

    assert.ok(branchList.includes(metaA.worktree.branch), "Git branch must never be deleted");
});

test("3. bulk cleanup skips archived sessions with repeating/one-shot schedules, hooks, repo watches, or PR watches; explicit removal cancels them and prunes only matching receipts", async (t) => {
    const dataDir = join(root, "bulk-deps");
    const app = await openApp(scriptedModel(), dataDir);

    t.after(() => app.close());
    const me = owner(app);

    const { id: sOneShot } = await app.commands.createSession(me, { title: "One-shot sched" });
    const { id: sRepeat } = await app.commands.createSession(me, { title: "Repeating sched" });
    const { id: sHook } = await app.commands.createSession(me, { title: "With hook" });
    const { id: sRepoWatch } = await app.commands.createSession(me, { title: "With repo watch" });
    const { id: sPrWatch } = await app.commands.createSession(me, { title: "With PR watch" });
    const { id: sClean } = await app.commands.createSession(me, { title: "Clean archived" });

    // Add a pending ONE-SHOT schedule (Sol adjustment #2!).
    await app.schedules.add(sOneShot, {
        when: "in 1h",
        text: "ping once",
        zone: "UTC",
        by: { id: me.id, name: me.name },
    });
    // Add a REPEATING schedule.
    await app.schedules.add(sRepeat, {
        when: "every 1h",
        text: "ping daily",
        zone: "UTC",
        by: { id: me.id, name: me.name },
    });
    // Add a webhook, a repo watch, a native PR watch, and receipt entries in SessionsDoc.
    await app.harness.commit(async (tx) => {
        (await tx.doc(HooksDoc)).items["hk-1"] = {
            id: "hk-1",
            secret: "sec",
            name: "deploy",
            instructions: "run",
            target: Number(sHook),
            by: me.id,
            createdAt: Date.now(),
            count: 0,
        };
        (await tx.doc(RepoWatchesDoc)).items["rw-1"] = {
            id: "rw-1",
            repo: "owner/repo",
            events: ["issues"],
            instructions: "watch",
            branch: "main",
            target: Number(sRepoWatch),
            by: me.id,
            byPi: false,
            createdAt: Date.now(),
            since: new Date().toISOString(),
            taskId: 9999 as unknown as TaskId,
            next: Date.now() + 60_000,
            seen: [],
            count: 0,
            errors: 0,
        };
        (await tx.doc(WatchDoc, sPrWatch)).watch = {
            repo: "owner/repo",
            number: 42,
            url: "https://github.com/owner/repo/pull/42",
            title: "PR 42",
            branch: "feat",
            by: me.id,
            createdAt: Date.now(),
            taskId: 9998 as unknown as TaskId,
            status: "watching",
            next: Date.now() + 60_000,
            sent: 0,
            max: 10,
            since: new Date().toISOString(),
            seen: [],
            lastNewsAt: Date.now(),
            errors: 0,
        };
        const cat = await tx.doc(SessionsDoc);

        cat.pendingProfileSessions = {
            "match-key": { id: 888_001, anchor: Number(sClean), textHash: "abc" },
            "other-key": { id: 888_002, anchor: Number(sOneShot), textHash: "def" },
        };
        cat.routineCreates = {
            "match-rc": {
                sessionId: Number(sClean),
                scheduleId: "sch-1",
                anchor: Number(sClean),
                fingerprint: "fp1",
                at: Date.now(),
            },
            "other-rc": {
                sessionId: Number(sOneShot),
                scheduleId: "sch-2",
                anchor: Number(sOneShot),
                fingerprint: "fp2",
                at: Date.now(),
            },
        };
    }, context);

    for (const id of [sOneShot, sRepeat, sHook, sRepoWatch, sPrWatch, sClean]) {
        await app.commands.updateSession(id, me, { archived: true });
    }

    const allIds = [sOneShot, sRepeat, sHook, sRepoWatch, sPrWatch, sClean].map(Number);
    const bulkPlans = await app.sessionCleanup.plan(me.id, allIds, { bulk: true });
    const byId = new Map(bulkPlans.map((p) => [p.id, p]));

    assert.match(byId.get(Number(sOneShot))?.blocked ?? "", /schedule/i);
    assert.match(byId.get(Number(sRepeat))?.blocked ?? "", /schedule/i);
    assert.match(byId.get(Number(sHook))?.blocked ?? "", /webhook/i);
    assert.match(byId.get(Number(sRepoWatch))?.blocked ?? "", /repository watch/i);
    assert.match(byId.get(Number(sPrWatch))?.blocked ?? "", /PR watch/i);
    assert.equal(byId.get(Number(sClean))?.blocked, undefined);

    // Bulk removal removes ONLY sClean and skips all 5 active-dependency sessions with explicit reasons.
    const bulkOutcomes = await app.sessionCleanup.remove(me.id, allIds, { bulk: true });

    assert.equal(bulkOutcomes.filter((o) => o.done).length, 1);
    assert.equal(bulkOutcomes.find((o) => o.id === Number(sClean))?.done, true);

    // Verify receipt pruning removed ONLY matching keys, keeping unrelated keys intact!
    const catAfter = await app.harness.snapshot(SessionsDoc, context);

    assert.equal(catAfter?.pendingProfileSessions?.["match-key"], undefined);
    assert.ok(catAfter?.pendingProfileSessions?.["other-key"] !== undefined);
    assert.equal(catAfter?.routineCreates?.["match-rc"], undefined);
    assert.ok(catAfter?.routineCreates?.["other-rc"] !== undefined);

    // Explicit single-session removal (bulk: false) cancels pending one-shot schedule & PR watch cleanly!
    const [explicitOneShot] = await app.sessionCleanup.remove(me.id, [Number(sOneShot)], {
        bulk: false,
    });
    const [explicitPr] = await app.sessionCleanup.remove(me.id, [Number(sPrWatch)], {
        bulk: false,
    });

    assert.equal(explicitOneShot?.done, true);
    assert.equal(explicitPr?.done, true);
    assert.equal((await app.schedules.list(sOneShot)).length, 0);
    assert.equal(await app.watches.get(sPrWatch), undefined);
});

test("4. DB-identity verification: restored older DB skips live sessions, logs durably in last-purge.json, and boots cleanly", async (t) => {
    const dataDir = join(root, "db-identity");
    const app1 = await openWithModel(dataDir);
    const me = owner(app1);

    const { id: sLive } = await app1.commands.createSession(me, { title: "Live in backup" });
    const { id: sAlreadyRemoved } = await app1.commands.createSession(me, {
        title: "Removed before backup",
    });

    await say(app1, sLive, "keep me");
    await say(app1, sAlreadyRemoved, "remove me");
    await app1.commands.updateSession(sAlreadyRemoved, me, { archived: true });
    await app1.sessionCleanup.remove(me.id, [Number(sAlreadyRemoved)]);
    await app1.close();

    // Snapshot the SQLite DB at this point (sLive is STILL LIVE; sAlreadyRemoved is tombstoned & done).
    const backupDb = join(root, "backup-pocket.sqlite");

    copyFileSync(join(dataDir, "pocket.sqlite"), backupDb);

    // Reopen, remove sLive too, schedule purge for BOTH sLive and sAlreadyRemoved, then close.
    const app2 = await openApp(scriptedModel(), dataDir);

    await app2.commands.updateSession(sLive, me, { archived: true });
    await app2.sessionCleanup.remove(me.id, [Number(sLive)]);
    const scheduled = await app2.sessionCleanup.schedulePurge(me.id, { compact: false });

    assert.equal(scheduled.sessions, 2);
    await app2.close();

    // Simulate restoring the older backup DB while pending-purge.json still asks to purge sLive + sAlreadyRemoved!
    copyFileSync(backupDb, join(dataDir, "pocket.sqlite"));

    for (const suffix of ["-wal", "-shm"]) {
        rmSync(join(dataDir, `pocket.sqlite${suffix}`), { force: true });
    }

    // Boot cleanly on the restored DB!
    const app3 = await openApp(scriptedModel(), dataDir);

    t.after(() => app3.close());

    // sLive MUST still exist and be readable; sAlreadyRemoved (genuinely tombstoned in backup) was purged!
    assert.ok(
        app3.sessionMeta(sLive) !== undefined,
        "Live session in restored DB must NEVER be purged",
    );
    assert.equal(
        readPendingPurge(dataDir),
        undefined,
        "pending-purge.json must be cleared to avoid crash loops",
    );

    const last = readLastPurge(dataDir);

    assert.ok(last !== undefined);
    assert.ok(last.skippedKeys?.includes(String(sLive)), "sLive must be recorded in skippedKeys");
    assert.match(last.skippedReasons?.[String(sLive)] ?? "", /live/i);
    assert.ok(last.purgedKeys.includes(String(sAlreadyRemoved)));
});

test("5. Evals owner_task_id trial conversations are protected when parent survives or task is active, and expanded/purged cleanly when terminal", async (t) => {
    const dataDir = join(root, "eval-owner-task");
    const app = await openWithModel(dataDir);
    const me = owner(app);

    const { id: survivingSession } = await app.commands.createSession(me, {
        title: "Surviving eval host",
    });
    const { id: removedSession } = await app.commands.createSession(me, {
        title: "Removed eval host",
    });

    await say(app, survivingSession, "host 1");
    await say(app, removedSession, "host 2");
    await app.commands.updateSession(removedSession, me, { archived: true });
    await app.sessionCleanup.remove(me.id, [Number(removedSession)]);
    await app.close();

    // Directly insert Pi Durable 1.7.0 `owner_task_id` trial conversations into SQLite to verify exact SQLite purge behavior.
    const dbPath = join(dataDir, "pocket.sqlite");
    const db = await openNodeSqliteDatabase(dbPath);

    t.after(() => db.close());

    const liveTaskId = 900_001;
    const liveTrialId = 900_002;
    const removedTaskId = 900_011;
    const removedTrialId = 900_012;
    const activeTrialTaskId = 900_013;

    await db.transaction(async (tx) => {
        // 1) Surviving session owns task -> owns liveTrialId.
        await tx.run(
            `INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record) VALUES (?, ?, 'noid-evals.run', 'terminal', 0, 1, '{}')`,
            liveTaskId,
            Number(survivingSession),
        );
        await tx.run(
            `INSERT INTO conversations (id, owner_conversation_id, owner_task_id, record) VALUES (?, NULL, ?, '{}')`,
            liveTrialId,
            liveTaskId,
        );
        // 2) Removed session owns task -> owns removedTrialId, which currently has a NON-TERMINAL task!
        await tx.run(
            `INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record) VALUES (?, ?, 'noid-evals.run', 'terminal', 0, 1, '{}')`,
            removedTaskId,
            Number(removedSession),
        );
        await tx.run(
            `INSERT INTO conversations (id, owner_conversation_id, owner_task_id, record) VALUES (?, NULL, ?, '{}')`,
            removedTrialId,
            removedTaskId,
        );
        await tx.run(
            `INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record) VALUES (?, ?, 'pi.generation', 'running', 0, 0, '{}')`,
            activeTrialTaskId,
            removedTrialId,
        );
    });

    // Pass 1: Attempting to purge liveTrialId (owned by survivingSession's task) AND removedSession (whose trial has a running task) MUST keep BOTH!
    const pass1 = await purgeConversationsFromSqlite(
        db,
        new Map([
            [String(liveTrialId), [liveTrialId]],
            [String(removedSession), [Number(removedSession)]],
        ]),
    );

    assert.ok(
        pass1.keptKeys.includes(String(liveTrialId)),
        "Surviving session's owner_task_id trial must be protected",
    );
    assert.ok(
        pass1.keptKeys.includes(String(removedSession)),
        "Removed session with active owner_task_id trial task must be protected",
    );
    assert.equal(pass1.purgedConversations.length, 0);

    // Mark the removed trial's task terminal -> Pass 2 MUST expand and purge BOTH removedSession and removedTrialId while still keeping liveTrialId!
    await db.run(`UPDATE tasks SET status = 'terminal' WHERE id = ?`, activeTrialTaskId);
    const pass2 = await purgeConversationsFromSqlite(
        db,
        new Map([
            [String(liveTrialId), [liveTrialId]],
            [String(removedSession), [Number(removedSession)]],
        ]),
    );

    assert.ok(pass2.keptKeys.includes(String(liveTrialId)));
    assert.ok(pass2.purgedKeys.includes(String(removedSession)));
    assert.ok(pass2.purgedConversations.includes(Number(removedSession)));
    assert.ok(pass2.purgedConversations.includes(removedTrialId));

    const remainingTrial = await db.get(
        `SELECT id FROM conversations WHERE id = ?`,
        removedTrialId,
    );
    const survivingTrial = await db.get(`SELECT id FROM conversations WHERE id = ?`, liveTrialId);

    assert.equal(remainingTrial, undefined);
    assert.ok(survivingTrial !== undefined);
});

test("6. Nadi bot guards: Om, chatArchived, file-backed (!fileClaimReleased), and referenced bots refused; UI-created & fileClaimReleased retired bots succeed and prune auxiliary docs", async (t) => {
    const dataDir = join(root, "bot-guards");
    const app = await openApp(scriptedModel(), dataDir, undefined, { mainBot: true });

    t.after(() => app.close());
    const me = owner(app);

    const omId = app.sessionTools.mainBotSession()!;

    // 1) Om (main bot) is hard-blocked.
    await assert.rejects(() => app.sessionCleanup.removeBot(me.id, Number(omId)), /main bot/i);

    // Create a UI bot (file === undefined).
    const createdUi = await app.bots.create(me, {
        name: "HelperUI",
        role: "helper",
        kind: "host",
        folder: work,
    });
    const uiBotId = createdUi.id as unknown as ConversationId;
    const uiBotProfileId = app.sessionMeta(uiBotId)!.bot!.id;

    // 2) chatArchived: true alone NEVER qualifies!
    await app.commands.updateSession(uiBotId, me, { archived: true });
    assert.equal(app.sessionMeta(uiBotId)?.chatArchived, true);
    assert.equal(app.sessionMeta(uiBotId)?.archived, undefined);
    await assert.rejects(
        () => app.sessionCleanup.removeBot(me.id, Number(uiBotId)),
        /Retire the bot first/i,
    );

    // Retire the UI bot (`archived: true`).
    await app.bots.setRetired(me, uiBotId, true);

    // 3) Default bulk cleanup targets non-anchor sessions only (excludes retired bots).
    assert.equal(app.sessionCleanup.archivedSessionIds(me.id, 0).includes(Number(uiBotId)), false);
    const [bulkBotOutcome] = await app.sessionCleanup.remove(me.id, [Number(uiBotId)], {
        bulk: true,
    });

    assert.equal(bulkBotOutcome?.done, false);
    assert.match(bulkBotOutcome?.why ?? "", /individually|bulk/i);

    // 4) File-backed retired bot (`file !== undefined && !fileClaimReleased`) is refused and agent file untouched!
    const agentsDir = join(home, ".agents", "agents");

    mkdirSync(agentsDir, { recursive: true });
    const agentFilePath = join(agentsDir, "file-backed-bot.md");

    writeFileSync(agentFilePath, "---\nname: FileBacked\ndescription: test\n---\nInstructions\n");
    const createdFile = await app.bots.create(me, {
        name: "FileBacked",
        role: "file",
        kind: "host",
        folder: work,
    });
    const fileBotId = createdFile.id as unknown as ConversationId;

    await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(fileBotId)]!;

        meta.archived = true;
        meta.bot!.file = agentFilePath;
    }, context);

    await assert.rejects(
        () => app.sessionCleanup.removeBot(me.id, Number(fileBotId)),
        /agent file/i,
    );
    assert.equal(existsSync(agentFilePath), true, "Agent file on disk must NEVER be touched");

    // Once fileClaimReleased === true, deleting succeeds!
    await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(fileBotId)]!;

        meta.bot!.fileClaimReleased = true;
    }, context);
    const releasedOutcome = await app.sessionCleanup.removeBot(me.id, Number(fileBotId));

    assert.equal(releasedOutcome.done, true);
    assert.equal(existsSync(agentFilePath), true, "Agent file on disk must STILL never be touched");

    // 5) Surviving references, unsettled delegations, and active group rounds block deleting UI-created retired bot.
    const { id: refSession } = await app.commands.createSession(me, { title: "Ref child" });

    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(refSession)]!.botStartedFrom = Number(uiBotId);
    }, context);
    await assert.rejects(
        () => app.sessionCleanup.removeBot(me.id, Number(uiBotId)),
        /Surviving sessions/i,
    );

    // Clear session ref, add unsettled delegation receipt.
    await app.harness.commit(async (tx) => {
        delete (await tx.doc(SessionsDoc)).items[String(refSession)]!.botStartedFrom;
        (await tx.doc(DelegationsDoc)).items["del-1"] = {
            source: omId,
            owner: me.id,
            input: 1 as never,
            tool: 2 as never,
            route: {
                target: uiBotId,
                bot: uiBotProfileId,
                name: "HelperUI",
                cwd: work,
                place: "host",
            },
            brief: "work",
            watch: 3 as never,
            deadline: Date.now() + 60_000,
        };
    }, context);
    await assert.rejects(
        () => app.sessionCleanup.removeBot(me.id, Number(uiBotId)),
        /delegations/i,
    );

    // Settle delegation, add active group round + BotPolicies + BotMailRelay.
    await app.harness.commit(async (tx) => {
        (await tx.doc(DelegationsDoc)).items["del-1"]!.settledAt = Date.now();
        (await tx.doc(DelegationsDoc)).items["del-1"]!.outcome = "Completed";
        (await tx.doc(GroupsDoc)).groups["grp-1"] = {
            id: "grp-1",
            name: "Team",
            members: ["noid", uiBotProfileId],
            messages: [],
            createdAt: Date.now(),
            round: { taskId: 10 as unknown as TaskId, messageId: "m1", asking: uiBotProfileId },
        };
        const policies = await tx.doc(BotPoliciesDoc);

        policies.bots[uiBotProfileId] = { file: { tools: ["read"] } };
        policies.sessionFile = {
            ...(policies.sessionFile ?? {}),
            [String(uiBotId)]: { file: { tools: ["read"] } },
        };
        policies.derivedSkills = { ...(policies.derivedSkills ?? {}), [String(uiBotId)]: ["s1"] };
        policies.derivedPreloadSkills = {
            ...(policies.derivedPreloadSkills ?? {}),
            [String(uiBotId)]: ["s1"],
        };
        (await tx.doc(BotMailRelayDoc)).pairs[`${uiBotProfileId}|noid`] = 4;
        (await tx.doc(BotMailRelayDoc)).pairs["other|noid"] = 2;
    }, context);
    await assert.rejects(
        () => app.sessionCleanup.removeBot(me.id, Number(uiBotId)),
        /group round/i,
    );

    // End the group round -> delete succeeds AND prunes all auxiliary docs cleanly!
    await app.harness.commit(async (tx) => {
        delete (await tx.doc(GroupsDoc)).groups["grp-1"]!.round;
    }, context);

    const uiOutcome = await app.sessionCleanup.removeBot(me.id, Number(uiBotId));

    assert.equal(uiOutcome.done, true);

    const policiesAfter = await app.harness.snapshot(BotPoliciesDoc, context);
    const groupsAfter = await app.harness.snapshot(GroupsDoc, context);
    const relayAfter = await app.harness.snapshot(BotMailRelayDoc, context);

    assert.equal(policiesAfter?.bots[uiBotProfileId], undefined);
    assert.equal(policiesAfter?.sessionFile?.[String(uiBotId)], undefined);
    assert.equal(policiesAfter?.derivedSkills?.[String(uiBotId)], undefined);
    assert.equal(policiesAfter?.derivedPreloadSkills?.[String(uiBotId)], undefined);
    assert.deepEqual(groupsAfter?.groups["grp-1"]?.members, ["noid"]);
    assert.equal(relayAfter?.pairs[`${uiBotProfileId}|noid`], undefined);
    assert.equal(relayAfter?.pairs["other|noid"], 2, "Unrelated bot-mail relay pair must remain");
});

test("7. disk-space precheck, optional VACUUM (default false), large-DB threshold, and Stage 2 deferred file unlink", async (t) => {
    const dataDir = join(root, "disk-vacuum");
    const app1 = await openWithModel(dataDir);
    const me = owner(app1);

    const { id } = await app1.commands.createSession(me, { title: "Big session" });

    await say(app1, id, "x".repeat(4000));
    const uploadPath = join(app1.workspace.uploadDirectory(id), "blob.bin");

    writeFileSync(uploadPath, Buffer.alloc(4096, 42));

    await app1.commands.updateSession(id, me, { archived: true });
    await app1.sessionCleanup.remove(me.id, [Number(id)]);

    // Stage 1 keeps upload file intact until explicit Stage 2 purge!
    assert.equal(existsSync(uploadPath), true, "Stage 1 must not unlink uploads");

    // Disk-space precheck refuses compact: true when DB filesystem OR tmpdir() lacks free space.
    const sqlite = app1.sqliteDatabase()!;

    await assert.rejects(
        () => checkCompactSpace(sqlite.db, sqlite.path, { availableBytesOverride: 1024 }),
        /Not enough free disk space/i,
    );
    await assert.rejects(
        () => checkCompactSpace(sqlite.db, sqlite.path, { tempAvailableBytesOverride: 1024 }),
        /Not enough free temporary space/i,
    );
    await assert.rejects(
        () =>
            app1.sessionCleanup.schedulePurge(me.id, {
                compact: true,
                availableBytesOverride: 1024,
            }),
        /Not enough free disk space/i,
    );

    // Default schedulePurge sets compact: false (no auto-VACUUM).
    const schedDefault = await app1.sessionCleanup.schedulePurge(me.id);

    assert.equal(schedDefault.compact, false);
    assert.equal(LARGE_DATABASE_BYTES, 256 * 1024 * 1024);

    // Cancel and re-schedule with explicit compact: true.
    assert.equal(app1.sessionCleanup.cancelPurge(me.id).cancelled, true);
    const schedCompact = await app1.sessionCleanup.schedulePurge(me.id, { compact: true });

    assert.equal(schedCompact.compact, true);
    await app1.close();

    // Restart executes Stage 2 pre-open SQLite purge + deferred upload unlink + VACUUM!
    const app2 = await openApp(scriptedModel(), dataDir);

    t.after(() => app2.close());

    assert.equal(existsSync(uploadPath), false, "Stage 2 purge must unlink unretained upload file");
    const last = readLastPurge(dataDir);

    assert.ok(last !== undefined);
    assert.equal(last.compacted, true);
    assert.equal(last.synced, true);
    assert.ok(last.purgedKeys.includes(String(id)));
    assert.ok(last.rowsDeleted > 0);
    assert.ok((last.fileBytesFreed ?? 0) >= 4096);

    const deletedAfter = await app2.harness.snapshot(DeletedDoc, context);

    assert.ok(deletedAfter?.items[String(id)]?.purged !== undefined);

    // Extra guard: verify writePendingPurge with compact: false runs without VACUUM on next restart.
    writePendingPurge(dataDir, {
        version: 1,
        requestedAt: Date.now(),
        requestedBy: me.id,
        compact: false,
        groups: {},
        nextSeq: 0,
    });
    await app2.close();

    const app3 = await openApp(scriptedModel(), dataDir);

    t.after(() => app3.close());
    const last3 = readLastPurge(dataDir);

    assert.equal(last3?.compacted, false);
});

test("8. bot policy ancestry survives deleting intermediate fork B in A (private bot) -> B -> C", async (t) => {
    const dataDir = join(root, "bot-ancestry");
    const app = await openWithModel(dataDir);

    t.after(() => app.close());
    const me = owner(app);
    const guest = { ...me, id: "guest-1", name: "Guest", role: "viewer" as const };

    // Create private host bot A with restricted tools.
    const created = await app.bots.create(
        me,
        {
            name: "PrivateBot",
            role: "private",
            kind: "host",
            folder: work,
        },
        undefined,
        { tools: ["read"] },
    );
    const idA = created.id;

    await app.commands.configure(idA, me, {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    await say(app, idA, "turn in bot A");

    const entriesA = await (await app.conversation(idA)).entries({}, 20, undefined, context);
    const replyA = entriesA.items.find((entry) => entry.kind === "pi.assistant")!;
    const { id: idB } = await app.commands.fork(idA, me, { entryId: Number(replyA.id) });

    await say(app, idB, "turn in fork B");

    const entriesB = await (await app.conversation(idB)).entries({}, 20, undefined, context);
    const replyB = entriesB.items.findLast((entry) => entry.kind === "pi.assistant")!;
    const { id: idC } = await app.commands.fork(idB, me, { entryId: Number(replyB.id) });

    // Sanity check before deleting B.
    assert.equal(app.bots.toolOrigin(idC)?.bot?.id, created.bot.id);
    assert.equal(app.bots.toolOrigin(idC)?.forked, true);
    assert.equal(app.canSee(guest, idC), false);

    // Archive and delete intermediate fork B.
    await app.commands.updateSession(idB, me, { archived: true });
    const [outcomeB] = await app.sessionCleanup.remove(me.id, [Number(idB)]);

    assert.equal(outcomeB?.done, true);
    assert.equal(app.isDeleted(idB), true);
    assert.equal(app.isDeleted(idC), false);

    // After deleting B, C MUST still resolve A's bot policy AND retain the bot-fork visibility guard!
    const originC = app.bots.toolOrigin(idC);

    assert.equal(originC?.id, idA);
    assert.equal(originC?.bot?.id, created.bot.id);
    assert.equal(originC?.forked, true);
    assert.equal(app.canSee(guest, idC), false, "Guest must remain blocked from bot fork C");
    assert.equal(app.canSee(me, idC), true);

    // Retiring A must still block deleting A while surviving descendant C chains through tombstone B!
    await app.bots.setRetired(me, idA, true);
    await assert.rejects(
        () => app.sessionCleanup.removeBot(me.id, Number(idA)),
        /Surviving sessions/i,
    );

    // B stays retained for C and is not eligible for purge while C survives.
    const status = await app.sessionCleanup.storageStatus(me.id);

    assert.equal(status.retainedByForks, 1);
    assert.equal(status.pendingPurge, 0);
});

test("9a. Stage 1 reports complete after draining queued inbox items and background tasks", async (t) => {
    const dataDir = join(root, "drain-all");
    let releaseModel: (() => void) | undefined;
    const blockingModel = scriptedModel(async () => {
        await new Promise<void>((resolve) => {
            releaseModel = resolve;
        });

        return fauxAssistantMessage("done");
    });
    const app = await openApp(blockingModel, dataDir);

    t.after(() => {
        releaseModel?.();

        return app.close();
    });
    await app.setDefaultModel(owner(app), { provider: "faux", modelId: "faux-1" });
    const me = owner(app);

    const { id: s1 } = await app.commands.createSession(me, { title: "Idle queued + background" });
    const handle1 = await app.conversation(s1);

    // Start a real detached background task on s1 (runs as a background durable task).
    await app.background.start(s1, { command: "sleep 30", requestedBy: me.id });

    // Start a blocked run, queue an `onAbort: "keep"` input, then abort only the ordinary run so s1 becomes idle
    // while the `onAbort: "keep"` item remains queued in InboxDoc!
    const firstSub = await handle1.submit(
        { type: "input", content: "block me", whenBusy: "followUp", requestId: "block-1" },
        context,
    );

    void firstSub;
    await handle1.submit(
        {
            type: "input",
            content: "kept queued item",
            whenBusy: "followUp",
            onAbort: "keep",
            requestId: "keep-1",
        },
        context,
    );
    releaseModel?.();
    await handle1.abort(context);

    // Confirm s1 is idle (`isBusy === false`), yet still has BOTH the queued inbox item AND the live background task!
    assert.equal(app.isBusy(s1), false);
    const inboxBefore = await app.harness.snapshot(InboxDoc, s1, context);

    assert.equal(inboxBefore?.items.length, 1, "onAbort: keep submission must still be queued");
    const inspectBefore = await app.harness.inspect(context);

    assert.ok(
        inspectBefore.tasks.some((task) => task.record.conversationId === s1),
        "Background task must still be live before removal",
    );
    assert.ok(
        inspectBefore.submissions.some((sub) => sub.conversationId === s1),
        "Queued submission must still be unsettled before removal",
    );

    // Archive s1 and confirm bulk cleanup skips it because of the active background task.
    await app.commands.updateSession(s1, me, { archived: true });
    const [bulkPlan] = await app.sessionCleanup.plan(me.id, [Number(s1)], { bulk: true });

    assert.match(bulkPlan?.blocked ?? "", /background task/i);

    // Explicit removal drains ALL durable work (background task + queued inbox) and stamps `done`.
    const [outcome1] = await app.sessionCleanup.remove(me.id, [Number(s1)], { bulk: false });

    assert.deepEqual(outcome1, { id: Number(s1), done: true, drain: "complete" });

    const inspectAfter = await app.harness.inspect(context);

    assert.equal(
        inspectAfter.tasks.filter((task) => task.record.conversationId === s1).length,
        0,
        "All durable background tasks must be terminal after finish",
    );
    assert.equal(
        inspectAfter.submissions.filter((sub) => sub.conversationId === s1).length,
        0,
        "All queued inbox submissions must be settled after finish",
    );
    const inboxAfter = await app.harness.snapshot(InboxDoc, s1, context);

    assert.equal(inboxAfter?.items.length ?? 0, 0);
    const deleted1 = (await app.harness.snapshot(DeletedDoc, context))?.items[String(s1)];

    assert.ok(deleted1?.done !== undefined, "done must be stamped once all durable work drained");
});

test("9b. Browser close failure leaves removed sessions with cleanup pending, not stayed", async (t) => {
    const app = await openWithModel(join(root, "drain-pending"));

    t.after(() => app.close());
    const http = await startHttp(app);

    t.after(() => http.close());
    const me = owner(app);
    const { id: direct } = await app.commands.createSession(me, { title: "Direct drain retry" });
    const { id: batch } = await app.commands.createSession(me, { title: "Job drain retry" });

    for (const id of [direct, batch]) {
        await app.commands.updateSession(id, me, { archived: true });
    }

    const origClose = app.browsers.close.bind(app.browsers);
    const failOnce = new Set([Number(direct), Number(batch)]);

    t.mock.method(app.browsers, "close", async (convId: number) => {
        if (failOnce.delete(convId)) {
            throw new Error("simulated browser close failure");
        }

        return origClose(convId);
    });
    const response = await apiPost(http.url, http.token, "/api/x/session-cleanup/remove", {
        ids: [Number(direct)],
    });
    const job = app.sessionCleanup.startRemove(me.id, [Number(batch)]);

    await until(
        () => app.sessionCleanup.jobStatus(me.id)?.phase !== "removing",
        "removal job terminal status",
    );
    const finished = app.sessionCleanup.jobStatus(me.id);

    assert.deepEqual(response, {
        status: 200,
        json: { outcomes: [{ id: Number(direct), done: true, drain: "pending" }] },
    });
    assert.equal(finished?.id, job.id);
    assert.equal(finished?.phase, "done");
    assert.equal(finished.completed, 1);
    assert.equal(finished.removedCount, 1);
    assert.equal(finished.pendingDrainCount, 1);
    assert.equal(finished.failedCount, 0);
    assert.equal(finished.firstError, undefined);
    assert.match(finished.detail, /1 with cleanup pending/);
    assert.doesNotMatch(finished.detail, /simulated browser close failure|purge/i);

    const before = await app.harness.snapshot(DeletedDoc, context);

    assert.ok(before);

    for (const id of [direct, batch]) {
        const record: RemovedSession | undefined = before.items[String(id)];

        assert.equal(app.canSee(me, id), false);
        assert.ok(record);
        assert.equal(record.done, undefined);
        assert.ok(record.left?.length);
    }

    await app.sessionCleanup.resume();
    const after = await app.harness.snapshot(DeletedDoc, context);

    assert.ok(after);

    for (const id of [direct, batch]) {
        const record: RemovedSession | undefined = after.items[String(id)];

        assert.ok(record);
        assert.ok(record.done !== undefined);
        assert.equal(record.left, undefined);
    }
});

test("10. isDeletedInTx rejects eval approval, PR watch creation, and repo watch creation on tombstoned sessions", async (t) => {
    const dataDir = join(root, "task-tombstone-guards");
    const app = await openWithModel(dataDir);

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "nadi-evals.ts", true);
    const http = await startHttp(app);

    t.after(() => http.close());
    const me = owner(app);

    // 1) PR watch creation (`watches.ts`): tombstone races during `gh` lookup -> rejected inside durable tx!
    const { id: sPr } = await app.commands.createSession(me, { title: "PR watch race" });

    await app.commands.updateSession(sPr, me, { archived: true });

    app.watches.gh = async (args: string[]) => {
        if (args[0] === "pr" && args[1] === "view") {
            return JSON.stringify({
                number: 77,
                url: "https://github.com/acme/api/pull/77",
                title: "Test PR",
                headRefName: "feat/test",
                isCrossRepository: false,
                state: "OPEN",
            });
        }

        if (args[0] === "auth") {
            return "Logged in";
        }

        // Tombstone the session right before `watches.start` enters `app.harness.commit`!
        if (!app.isDeleted(sPr)) {
            await app.sessionCleanup.remove(me.id, [Number(sPr)]);
        }

        return JSON.stringify({
            permissions: { push: true },
            default_branch: "main",
        });
    };

    await assert.rejects(
        () => app.watches.start(sPr, me.id, { pr: "https://github.com/acme/api/pull/77" }),
        /removed/i,
    );
    assert.equal(await app.watches.get(sPr), undefined);

    // 2) Repo watch creation (`repo-watches.ts`): tombstone races during `requirePush` -> rejected inside durable tx!
    const { id: sRepo } = await app.commands.createSession(me, { title: "Repo watch race" });

    await app.commands.updateSession(sRepo, me, { archived: true });

    app.watches.gh = async () => {
        if (!app.isDeleted(sRepo)) {
            await app.sessionCleanup.remove(me.id, [Number(sRepo)]);
        }

        return JSON.stringify({
            permissions: { push: true },
            default_branch: "main",
        });
    };

    await assert.rejects(
        () =>
            app.repoWatches.add(me, {
                repo: "acme/api",
                events: ["issues"],
                instructions: "triage",
                target: sRepo,
                byPi: false,
            }),
        /removed/i,
    );
    const repoWatchesAfter = await app.harness.snapshot(RepoWatchesDoc, context);

    assert.equal(
        Object.values(repoWatchesAfter?.items ?? {}).filter((w) => w.target === Number(sRepo))
            .length,
        0,
    );

    // 3) Evals approval (`noid-evals/runner.ts`): preview saved on live session, session tombstoned, approve rejected!
    const { id: sEval } = await app.commands.createSession(me, { title: "Eval race" });
    const markdown = exampleMarkdown.replace('"base": {', '"base": {\n    "model": "faux/faux-1",');

    const tplRes = await apiPost(http.url, http.token, "/api/x/nadi-evals/templates", {
        name: "tombstone-suite",
        markdown,
    });

    assert.equal(tplRes.status, 200, JSON.stringify(tplRes.json));
    const tpl = (tplRes.json as { template: { id: string; revision: string } }).template;

    const previewRes = await apiPost(http.url, http.token, "/api/x/nadi-evals/preview", {
        templateId: tpl.id,
        templateRevision: tpl.revision,
        conversationId: String(sEval),
    });

    assert.equal(previewRes.status, 200);
    const previewRun = (previewRes.json as { run: { id: string; manifestHash: string } }).run;

    // Now archive and tombstone sEval before approving the preview!
    await app.commands.updateSession(sEval, me, { archived: true });
    await app.sessionCleanup.remove(me.id, [Number(sEval)]);

    const approveRes = await apiPost(
        http.url,
        http.token,
        `/api/x/nadi-evals/runs/${previewRun.id}/approve`,
        { manifestHash: previewRun.manifestHash },
    );

    assert.equal(approveRes.status, 404);
    assert.match(String(approveRes.json.error ?? ""), /removed/i);

    const inspectFinal = await app.harness.inspect(context);

    assert.equal(
        inspectFinal.tasks.filter((task) => task.record.conversationId === sEval).length,
        0,
        "Rejected eval approval must not leave any durable task",
    );
});

test("11. worktree with any git-ignored file (not just .env) is refused in plan/cleanUp and preserved across Stage 2 purge", async (t) => {
    const dataDir = join(root, "ignored-worktree");
    const repoDir = join(root, "ignored-repo");

    initGitRepo(repoDir);
    writeFileSync(join(repoDir, ".gitignore"), "*.sqlite\n*.ignored\n");
    execFileSync("git", ["add", ".gitignore"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "add gitignore"], { cwd: repoDir });

    const app1 = await openWithModel(dataDir);
    const me = owner(app1);

    const { id } = await app1.commands.createSession(me, {
        cwd: repoDir,
        title: "Worktree with ignored report",
        worktree: true,
    });

    await say(app1, id, "generated a local report");
    const worktree = app1.sessionMeta(id)!.worktree!;
    const ignoredReport = join(worktree.path, "local-report.sqlite");

    writeFileSync(ignoredReport, "important local sqlite data");

    await app1.commands.updateSession(id, me, { archived: true });

    // plan() marks worktree state "ignored" and blocks removal while the ignored file sits in it.
    const [plan] = await app1.sessionCleanup.plan(me.id, [Number(id)]);

    assert.equal(plan?.worktree?.state, "ignored");
    assert.match(plan?.blocked ?? "", /git-ignored/i);

    // cleanUp() refuses to remove the worktree and leaves the ignored file intact.
    const [wtOutcome] = await app1.sessionCleanup.cleanUp(me.id, [Number(id)]);

    assert.equal(wtOutcome?.done, false);
    assert.match(wtOutcome?.why ?? "", /git-ignored/i);
    assert.equal(existsSync(ignoredReport), true);

    // Now test Stage 2 defense-in-depth: if a worktree was clean during Stage 1 and an ignored file appears
    // before Stage 2 runs on restart, Stage 2 MUST still preserve the worktree and ignored file!
    rmSync(ignoredReport);
    const [stage1] = await app1.sessionCleanup.remove(me.id, [Number(id)]);

    assert.equal(stage1?.done, true);
    writeFileSync(ignoredReport, "recreated before Stage 2 restart");
    await app1.sessionCleanup.schedulePurge(me.id, { compact: false });
    await app1.close();

    const app2 = await openApp(scriptedModel(), dataDir);

    t.after(() => app2.close());

    assert.equal(
        existsSync(ignoredReport),
        true,
        "Stage 2 startup purge MUST preserve worktrees containing any git-ignored file",
    );
    assert.equal(readFileSync(ignoredReport, "utf8"), "recreated before Stage 2 restart");
});

test("purging a deleted session removes its tool-output copies and revisions, not a surviving session's", async (t) => {
    const { ToolOutputDoc } = await import("../../../../src/server/storage/docs.ts");
    const dataDir = join(root, "tool-output-purge");
    const app = await openWithModel(dataDir);

    t.after(() => app.close());
    const me = owner(app);
    const { id } = await app.commands.createSession(me, { title: "Remove tool output" });
    const { id: keep } = await app.commands.createSession(me, { title: "Keep tool output" });
    const key = "123";
    const text = "saved tool text";

    await app.harness.commit(async (tx) => {
        await tx.doc(ToolOutputDoc, id, key, { text });
        await tx.doc(ToolOutputDoc, keep, key, { text: "surviving text" });
    }, context);
    const db = app.sqliteDatabase()!.db;
    const stored = await db.get<{ id: number }>(
        "SELECT id FROM documents WHERE owner_id = ? AND kind = ?",
        Number(id),
        ToolOutputDoc.definition.kind,
    );

    assert.ok(stored);
    const revisions = "SELECT document_id FROM document_revisions WHERE document_id = ?";

    assert.ok(await db.get(revisions, stored.id), "the removed copy really exists on disk");
    await app.commands.updateSession(id, me, { archived: true });
    await app.sessionCleanup.remove(me.id, [Number(id)]);
    await assert.rejects(
        app.workspace.downloadFile(id, me, `tool-output:${key}`),
        /removed|shared/,
    );
    await app.sessionCleanup.schedulePurge(me.id);
    await app.close();

    const reopened = await openApp(scriptedModel(), dataDir);

    t.after(() => reopened.close());
    const reopenedDb = reopened.sqliteDatabase()!.db;

    assert.ok(readLastPurge(dataDir)?.purgedKeys.includes(String(id)));
    assert.equal(
        await reopenedDb.get("SELECT id FROM documents WHERE id = ?", stored.id),
        undefined,
    );
    assert.equal(await reopenedDb.get(revisions, stored.id), undefined);
    assert.deepEqual(await reopened.harness.snapshot(ToolOutputDoc, keep, key, context), {
        text: "surviving text",
    });
});

test("startup purge ignores Computer checkouts even with a matching Host folder proof", async (t) => {
    const data = join(root, "computer-purge");
    const cwd = join(root, "purge-source");

    initGitRepo(cwd);
    const first = await openWithModel(data);
    const me = owner(first);
    const { id } = await first.commands.createSession(me, { cwd, worktree: true });
    const tree = first.sessionMeta(id)!.worktree!;

    await first.commands.updateSession(id, me, { archived: true });
    const [removed] = await first.sessionCleanup.remove(me.id, [Number(id)]);

    assert.equal(removed?.done, true);
    await first.harness.commit(async (tx) => {
        const row = (await tx.doc(DeletedDoc)).items[String(id)]!;

        assert.equal(row.folders?.worktree?.state, "verified");
        row.worktree!.environment = "computer";
    }, context);
    await first.sessionCleanup.schedulePurge(me.id, { compact: false });
    await first.close();
    const next = await openApp(scriptedModel(), data);

    t.after(() => next.close());
    assert.ok(next.deletedSession(id)?.purged);
    assert.ok(existsSync(tree.path));
});
