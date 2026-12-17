// Unified `team` router (PR 2C): deterministic auto-selection, GPT optional-arg normalization,
// durable operation ownership & `bot_delegate` wait parity (M6), replay & one `team` grant for both engines (M7),
// worktree `accept` + `linkedFrom.role` (PR 2D), and silent bidirectional Q&A (`ask`/`reply`).
import {
    type App,
    cleanUp,
    context,
    home,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    recordCost,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createHandler } from "../../../../src/server/http.ts";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    AgentDoc,
    type ConversationId,
    LiveDoc,
    type TaskId,
    type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import {
    normalizeTeamArgs,
    selectTeamEngine,
} from "../../../../src/server/nadi/bots/coordination/team-router.ts";
import { callKey } from "../../../../src/server/sessions/lifecycle/linked-sessions.ts";
import { requestFor } from "../../../../src/server/sessions/submissions/requests.ts";
import {
    DelegationsDoc,
    type Receipt,
} from "../../../../src/server/nadi/bots/coordination/delegation-provenance.ts";
import {
    findWorkConflict,
    worktreeResourceKey,
} from "../../../../src/server/nadi/bots/coordination/work-guard.ts";
import { SessionsDoc, TeamWorkDoc, TurnsDoc } from "../../../../src/server/storage/docs.ts";

after(cleanUp);

function makeGitRepo(name: string, parentDir = root): string {
    const dir = join(parentDir, name);

    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    writeFileSync(join(dir, "README.md"), "hello\n");
    execFileSync("git", ["add", "README.md"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    return dir;
}

function makeToolApi(
    app: App,
    conversationId: ConversationId,
    taskId: number,
    callId: string,
): ToolExecutionApi {
    const api: Partial<ToolExecutionApi> = {
        conversationId,
        taskId: taskId as unknown as TaskId,
        callId,
        models: app.models,
        agent: (async (ctx: typeof context) =>
            (await app.harness.snapshot(AgentDoc, conversationId, ctx))!) as never,
        snapshot: ((token: unknown, id: unknown, ctx: unknown) =>
            app.harness.snapshot(
                token as never,
                id as never,
                ctx as never,
            )) as ToolExecutionApi["snapshot"],
        commit: (fn, ctx) => app.harness.commit(fn, ctx),
        conversation: (id, ctx) => app.harness.conversation(id, ctx),
    };

    return api as ToolExecutionApi;
}

function gate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });

    return { promise, release };
}

test("normalizeTeamArgs strips empty optional values but keeps tools: [], and selectTeamEngine resolves worktree deterministically", () => {
    const normalized = normalizeTeamArgs({
        action: " start ",
        message: "Do work",
        agent: "   ",
        folder: "",
        memory: null,
        title: "",
        model: "",
        thinking: "",
        tools: [],
        extra: {},
        mode: "quick",
        worktree: true,
    });

    assert.equal(normalized.action, "start");
    assert.equal(normalized.message, "Do work");
    assert.equal(normalized.agent, undefined);
    assert.equal(normalized.folder, undefined);
    assert.equal(normalized.memory, undefined);
    // An explicit empty ceiling: no tools, never "inherit".
    assert.deepEqual(normalized.tools, []);
    assert.equal(normalizeTeamArgs({ action: "start", tools: null }).tools, undefined);
    assert.equal((normalized as Record<string, unknown>).extra, undefined);

    const both = { canQuick: true, canSession: true, sourceCwd: "/repo/a" };

    assert.deepEqual(selectTeamEngine(normalized, both), {
        engine: "session",
        promotedWorktree: true,
    });
    assert.deepEqual(selectTeamEngine({ action: "start", message: "x", agent: "Reviewer" }, both), {
        engine: "quick",
        promotedWorktree: false,
    });
    assert.deepEqual(selectTeamEngine({ action: "start", message: "x", folder: "/repo/b" }, both), {
        engine: "session",
        promotedWorktree: false,
    });
    assert.deepEqual(
        selectTeamEngine({ action: "start", mode: "quick", message: "x", folder: "/repo/b" }, both),
        { engine: "session", promotedWorktree: false },
    );
    assert.deepEqual(
        selectTeamEngine({ action: "start", mode: "quick", message: "x", folder: "/repo/a" }, both),
        { engine: "session", promotedWorktree: false },
    );
    assert.deepEqual(selectTeamEngine({ action: "start", message: "x", role: "build" }, both), {
        engine: "session",
        promotedWorktree: false,
    });
    assert.deepEqual(
        selectTeamEngine(
            { action: "start", message: "x", agent: "Reviewer" },
            { canQuick: false, canSession: true, sourceCwd: "/repo/a" },
        ),
        { engine: "session", promotedWorktree: false },
    );
});

async function assertAcceptAndReadOnly(
    app: App,
    parent: ConversationId,
    workerId: ConversationId,
    handle: string,
    repo: string,
) {
    const meta = app.sessionMeta(workerId)!;
    const guest = app.config.addUser("OtherDriver", "guest").user;

    await app.harness.commit(async (tx) => {
        Object.assign(await tx.doc(TurnsDoc, workerId), { on: true, driver: guest.id, asks: [] });
    }, context);
    await assert.rejects(
        app.teamRouter.execute(
            { action: "accept", to: handle },
            makeToolApi(app, parent, 1003, "call-accept-unauth"),
            context,
        ),
        /driving/i,
    );
    await app.harness.commit(async (tx) => {
        Object.assign(await tx.doc(TurnsDoc, workerId), { on: false, driver: undefined, asks: [] });
    }, context);
    const acceptApi = makeToolApi(app, parent, 1004, "call-accept-ok");
    const accepted = await app.teamRouter.execute(
        { action: "accept", to: handle },
        acceptApi,
        context,
    );

    assert.match(accepted.text, /Branch nadi\/.*preserved/);
    assert.equal(app.sessionMeta(workerId)?.worktree?.release, "released");
    assert.equal(existsSync(meta.worktree!.path), false);
    const branches = execFileSync("git", ["branch", "--list", meta.worktree!.branch], {
        cwd: repo,
        encoding: "utf8",
    });

    assert.ok(branches.includes(meta.worktree!.branch), "committed branch is preserved");
    assert.equal(
        (await app.teamRouter.execute({ action: "accept", to: handle }, acceptApi, context)).text,
        accepted.text,
    );
    await assert.rejects(
        app.teamRouter.execute(
            { action: "send", to: handle, message: "more changes" },
            makeToolApi(app, parent, 1005, "call-post-accept-send"),
            context,
        ),
        /read-only/i,
    );
    const conflict = await app.harness.commit(
        (tx) =>
            findWorkConflict(app, tx, {
                callerChat: parent,
                resourceKey: worktreeResourceKey(meta.cwd) ?? `worktree:host:${meta.cwd}`,
                role: "build",
            }),
        context,
    );

    assert.equal(conflict, undefined);
}

test("worktree: true + accept releases checkout cleanly, sets linkedFrom.role, enforces auth, and is replay-safe", async (t) => {
    const repo = makeGitRepo("wt-accept-repo");

    // The lead's uncommitted work stays out of a team worker's checkout.
    writeFileSync(join(repo, "README.md"), "lead edit\n");
    writeFileSync(join(repo, "lead-draft.txt"), "draft\n");
    const app = await openApp(scriptedModel(), join(root, "wt-accept-data"));

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    const parent = await newSession(app, repo);

    await say(app, parent, "init");
    const teamTool = app.registeredTools().find(({ tool }) => tool.name === "team")?.tool;
    const props = (
        teamTool?.parameters as { properties?: Record<string, { description?: string }> }
    )?.properties;

    assert.match(props?.model?.description ?? "", /Omit to inherit/i);
    assert.match(props?.thinking?.description ?? "", /Omit to inherit/i);

    const started = await app.teamRouter.execute(
        {
            action: "start",
            mode: "quick",
            worktree: true,
            title: "Build feature",
            message: "Implement feature",
            role: "build",
            model: "",
            thinking: "",
            folder: null,
        },
        makeToolApi(app, parent, 1001, "call-wt-start"),
        context,
    );

    assert.match(started.text, /worktree: true uses session mode/);
    const workerId = started.details?.worker as ConversationId;
    const handle = started.details?.handle as string;
    const meta = app.sessionMeta(workerId);

    assert.equal(meta?.linkedFrom?.id, Number(parent));
    assert.equal(meta?.linkedFrom?.role, "build");
    assert.equal(meta?.linkedFrom?.agent, undefined);
    assert.ok(existsSync(meta!.worktree!.path));
    assert.equal(readFileSync(join(meta!.worktree!.path, "README.md"), "utf8"), "hello\n");
    assert.equal(existsSync(join(meta!.worktree!.path, "lead-draft.txt")), false);

    await until(async () => {
        const op = Object.values(
            (await app.harness.snapshot(TeamWorkDoc, parent, context))?.operations ?? {},
        )[0];

        return !app.isBusy(workerId) && op?.status === "delivered";
    }, "worker completed and delivered report");

    const reviewStart = await app.teamRouter.execute(
        {
            action: "start",
            mode: "session",
            folder: meta!.cwd,
            role: "review",
            message: "Review changes",
        },
        makeToolApi(app, parent, 1002, "call-review-start"),
        context,
    );
    const reviewWorker = reviewStart.details?.worker as ConversationId;

    assert.equal(app.sessionMeta(reviewWorker)?.linkedFrom?.role, "review");
    await until(() => !app.isBusy(reviewWorker), "review worker finished");
    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(reviewWorker)]!.cwd = work;
    }, context);
    await assertAcceptAndReadOnly(app, parent, workerId, handle, repo);
});

function buildDelegateWaitModel(state: {
    coordId: () => ConversationId;
    worker: ReturnType<typeof gate>;
    quick: ReturnType<typeof gate>;
    historical: ReturnType<typeof gate>;
    flags: { worker: boolean; quick: boolean; historical: boolean };
}) {
    return scriptedModel(async (request) => {
        const { text, role } = lastText(request as never);

        if (role === "user" && text.includes("HISTORICAL_UNRELATED_TASK")) {
            state.flags.historical = true;
            await state.historical.promise;

            return fauxAssistantMessage([fauxText("HISTORICAL_DONE")]);
        }

        if (role === "user" && text.includes("DELEGATE_TO_COORD")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("bot_delegate", {
                        profile: "Coordinator",
                        chat: String(state.coordId()),
                        brief: "RUN_TEAM_WORK",
                        reason: "Coordinate both quick and session workers",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        if (role === "user" && text.includes("RUN_TEAM_WORK")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("team", {
                        action: "start",
                        mode: "session",
                        title: "Session worker",
                        message: "DO_OWNED_SESSION_WORK",
                    }),
                    fauxToolCall("team", {
                        action: "start",
                        mode: "quick",
                        name: "quick-helper",
                        message: "DO_OWNED_QUICK_WORK",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        if (role === "user" && text.includes("DO_OWNED_SESSION_WORK")) {
            state.flags.worker = true;
            await state.worker.promise;

            return fauxAssistantMessage([fauxText("OWNED_WORKER_RESULT_42")]);
        }

        if (role === "user" && text.includes("DO_OWNED_QUICK_WORK")) {
            state.flags.quick = true;
            await state.quick.promise;

            return fauxAssistantMessage([fauxText("OWNED_QUICK_RESULT_99")]);
        }

        if (
            role === "user" &&
            (text.includes("OWNED_WORKER_RESULT_42") || text.includes("OWNED_QUICK_RESULT_99"))
        ) {
            return fauxAssistantMessage([fauxText("FINAL_SYNTHESIS_WITH_42_AND_99")]);
        }

        return fauxAssistantMessage([fauxText("ACK")]);
    });
}

test("M6: bot_delegate waits for owned team session & quick workers and ignores unrelated historical linked chats", async (t) => {
    const worker = gate();
    const quick = gate();
    const historical = gate();
    const flags = { worker: false, quick: false, historical: false };
    let coordId!: ConversationId;
    const model = buildDelegateWaitModel({
        coordId: () => coordId,
        worker,
        quick,
        historical,
        flags,
    });
    const app = await openApp(model, join(root, "m6-delegate-wait"), undefined, { mainBot: true });

    t.after(async () => {
        worker.release();
        quick.release();
        historical.release();
        await app.close();
    });
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    const om = app.bots.list().find(({ bot }) => bot.main)!.conversationId;
    const { id: coord } = await app.bots.create(owner(app), {
        name: "Coordinator",
        kind: "host",
        folder: work,
    });

    coordId = coord;
    await app.toolPolicies.save(owner(app), coord, { tools: ["read", "team"] });
    await app.commands.configure(om, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await app.commands.configure(coord, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await say(app, coord, "seed");
    const oldLink = await app.linkedSessions.start(
        coord,
        { title: "Old unrelated", message: "HISTORICAL_UNRELATED_TASK" },
        "old-hist-key",
    );

    await until(() => flags.historical, "historical linked chat busy");
    await say(app, om, "DELEGATE_TO_COORD");
    await until(() => flags.worker && flags.quick, "both owned team workers started");
    await until(() => !app.isBusy(coord), "coordinator ended first turn waiting on workers");

    const receiptOf = async (): Promise<Receipt | undefined> =>
        Object.values((await app.harness.snapshot(DelegationsDoc, context))?.items ?? {})[0];

    await new Promise((r) => setTimeout(r, 300));
    assert.equal(
        (await receiptOf())?.outcome,
        undefined,
        "must not settle before owned workers end",
    );
    worker.release();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(
        (await receiptOf())?.outcome,
        undefined,
        "must not settle while quick worker is still running",
    );
    quick.release();
    await until(
        async () => (await receiptOf())?.delivery === "placed",
        "delegation settled after owned workers reported while historical linked chat stays busy",
    );
    assert.equal((await receiptOf())?.outcome, "Completed");
    assert.equal(app.isBusy(oldLink.session), true, "historical unrelated linked chat still busy");
    assert.match((await modelTexts(app, om)).join("\n"), /FINAL_SYNTHESIS_WITH_42_AND_99/);
});

test("M6: restart between worker completion and report delivery delivers exact bound result once", async (t) => {
    const dir = join(root, "m6-restart-delivery");
    const first = await openApp(scriptedModel(), dir);
    const parent = await newSession(first);

    await first.setExtensionEnabled(owner(first), "agent-teams.ts", true);
    await say(first, parent, "seed");
    const firstRun = await first.linkedSessions.start(
        parent,
        { title: "Crash test", message: "BOUND_RUN_ONE" },
        "crash-run-1",
    );
    const worker = firstRun.session;

    await until(() => !first.isBusy(worker), "run 1 settled");
    await say(first, worker, "NEWER_UNRELATED_RUN_TWO");
    const req1 = requestFor(owner(first).id, callKey(parent, "crash-run-1"));
    const sub1 = await first.harness.commit((tx) => tx.submissionByRequest(worker, req1), context);

    assert.ok(sub1 && sub1.status === "done");
    await first.harness.commit(async (tx) => {
        const doc = await tx.doc(TeamWorkDoc, parent);

        doc.operations["op:restart-test"] = {
            id: "op:restart-test",
            engine: "session",
            handle: firstRun.address,
            worker,
            requestedBy: owner(first).id,
            requestId: req1,
            status: "admitting",
            createdAt: first.now(),
            updatedAt: first.now(),
        };
    }, context);
    await first.close();

    const second = await openApp(scriptedModel(), dir);

    t.after(() => second.close());
    await until(async () => {
        const op = (await second.harness.snapshot(TeamWorkDoc, parent, context))?.operations[
            "op:restart-test"
        ];

        return op?.status === "delivered";
    }, "reconciled operation delivered after restart");
    const op = (await second.harness.snapshot(TeamWorkDoc, parent, context))!.operations[
        "op:restart-test"
    ]!;

    assert.equal(op.submission, sub1.id);
    assert.equal(op.answerEntry, sub1.answer, "report bound to exact completed run");
    const deliveredTexts = (await modelTexts(second, parent)).filter((entry) =>
        entry.includes("BOUND_RUN_ONE"),
    );

    assert.equal(deliveredTexts.length, 1, "run 1 bound answer delivered once");
    assert.ok(!deliveredTexts.some((entry) => entry.includes("NEWER_UNRELATED_RUN_TWO")));
});

test("M6: cancellation with in-flight work produces no post-stop wake", async (t) => {
    const slow = gate();
    const slowApp = await openApp(
        scriptedModel(async (request) => {
            if (lastText(request as never).text.includes("SLOW_CANCEL_WORK")) {
                await slow.promise;
            }

            return fauxAssistantMessage([fauxText("SHOULD_NOT_WAKE")]);
        }),
        join(root, "m6-stop-no-wake"),
    );

    t.after(async () => {
        slow.release();
        await slowApp.close();
    });
    await slowApp.setExtensionEnabled(owner(slowApp), "agent-teams.ts", true);
    const stopParent = await newSession(slowApp);

    await say(slowApp, stopParent, "seed");
    const started = await slowApp.teamRouter.execute(
        { action: "start", mode: "session", title: "Slow", message: "SLOW_CANCEL_WORK" },
        makeToolApi(slowApp, stopParent, 2001, "start-slow"),
        context,
    );
    const slowWorker = started.details!.worker as ConversationId;
    const slowHandle = started.details!.handle as string;

    await until(() => slowApp.isBusy(slowWorker), "slow worker busy");
    const beforeCount = (await modelTexts(slowApp, stopParent)).length;

    await slowApp.teamRouter.execute(
        { action: "stop", to: slowHandle },
        makeToolApi(slowApp, stopParent, 2002, "stop-slow"),
        context,
    );
    slow.release();
    await until(() => !slowApp.isBusy(slowWorker), "slow worker aborted");
    await new Promise((r) => setTimeout(r, 250));
    assert.equal((await modelTexts(slowApp, stopParent)).length, beforeCount);
});

async function sessionApi(app: App, t: import("node:test").TestContext) {
    const listen = { host: "127.0.0.1", port: 0 };
    const server = createServer(createHandler({ app, localOwner: false, listen, restart() {} }));

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
        server.close();
    });
    const { port } = server.address() as { port: number };

    return async (path: string, key: string) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/sessions${path}`, {
            headers: { authorization: `Bearer ${key}`, "X-Pocket": "1", connection: "close" },
        });

        assert.equal(response.status, 200);

        return response.json();
    };
}

test("worker display is owner-only and survives restart, including links predating stored names", async (t) => {
    const data = join(root, "worker-display");
    const dir = join(home, ".agents", "agents");
    const file = join(dir, "worker-stem.md");

    mkdirSync(dir, { recursive: true });
    writeFileSync(file, `---\nname: Scout\nnoidFolder: ${work}\ntools: [read]\n---\nScout.\n`);
    let app = await openApp(scriptedModel(), data);

    t.after(() => app.close());
    t.after(() => rmSync(file));
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    await app.bots.syncAgentFiles();
    const parent = await newSession(app);

    await say(app, parent, "seed");

    const start = async (call: number) => {
        const result = await app.teamRouter.execute(
            {
                action: "start",
                mode: "session",
                agent: "worker-stem",
                name: "  Check\n\u202e  one ",
                role: "review",
                memory: "none",
                message: "Review",
                replace: true,
            },
            makeToolApi(app, parent, call, `worker-${call}`),
            context,
        );
        const id = result.details!.worker as ConversationId;

        await until(() => !app.isBusy(id), "worker settled");

        return id;
    };

    const worker = await start(4010);
    const legacy = await start(4011);
    const botId = app.workerBindings().namedChildren![String(worker)]!.bot;

    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(legacy)]!.linkedFrom = { id: Number(parent) };
    }, context);
    await app.close();
    app = await openApp(scriptedModel(), data);
    const get = await sessionApi(app, t);
    const guest = app.config.addUser("Guest", "guest", [parent, worker, legacy].map(String));
    const rows = async (key: string) => (await get("", key)) as ReturnType<App["sessions"]>;

    type Tree = Awaited<ReturnType<App["sessionLineage"]>>;
    const tree = async (key: string) =>
        ((await get(`/${parent}/lineage`, key)) as Tree).root.children;
    const shared = (await rows(guest.token)).find((row) => row.id === Number(worker))!;

    assert.deepEqual(shared.linkedFrom, { id: Number(parent), role: "review" });
    assert.equal(shared.workerBot ?? shared.workerName ?? shared.memory, undefined);
    const publicTree = await tree(guest.token);

    assert.equal(publicTree.length, 2);
    app.setAccess(owner(app), guest.user.id, { sessions: [String(worker)] });
    const [hidden] = await rows(guest.token);

    assert.equal(hidden?.linkedOrigin, true);
    assert.equal(hidden?.linkedFrom, undefined);
    assert.doesNotMatch(JSON.stringify(publicTree), /Scout|Check one|workerName|botId|memory/);
    const list = await rows(app.config.ownerToken);
    const nodes = await tree(app.config.ownerToken);

    for (const id of [worker, legacy]) {
        const row = list.find((r) => r.id === Number(id))!;
        const node = nodes.find((n) => n.id === Number(id))!;

        assert.deepEqual(row.workerBot, { id: botId, name: "Scout" });
        assert.equal(row.memory, "none");
        assert.equal(node.botId, botId);
        assert.equal(node.botName, "Scout");
        assert.equal(node.memory, "none");
        assert.equal(row.workerName, id === worker ? "Check one" : undefined);
        assert.equal(node.workerName, row.workerName);
        assert.equal(row.linkedFrom?.agent, id === worker ? "Scout" : undefined);
    }
});

test("M7: team grants both engines, an old subagent grant reads as team, and no team grants neither", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "m7-grant-isolation"));

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    const { id: legacy } = await app.bots.create(owner(app), {
        name: "LegacyQuick",
        kind: "host",
        folder: work,
    });
    const { id: none } = await app.bots.create(owner(app), {
        name: "NoTeam",
        kind: "host",
        folder: work,
    });

    await app.toolPolicies.save(owner(app), legacy, { tools: ["read", "subagent"] });
    await app.toolPolicies.save(owner(app), none, { tools: ["read"] });
    const allows = await app.toolPolicies.allows(legacy, context);

    assert.equal(allows("team"), true, "the retired grant is saved as team");
    assert.equal(allows("subagent"), false);

    for (const [mode, call] of [
        ["quick", 3001],
        ["session", 3002],
    ] as const) {
        await assert.rejects(
            app.teamRouter.execute(
                { action: "start", mode, message: `try ${mode}` },
                makeToolApi(app, none, call, `forbid-${mode}`),
                context,
            ),
            new RegExp(
                `not authorized for ${mode === "quick" ? "quick" : "linked session"} workers`,
                "i",
            ),
        );
    }
});

test("M7: replay of start/send/stop and legacy LinkedSessionCallsDoc never duplicates or aborts newer work", async (t) => {
    const secondRun = gate();
    let secondRunStarted = false;
    const app = await openApp(
        scriptedModel(async (request) => {
            if (lastText(request as never).text.includes("LONG_SECOND_RUN")) {
                secondRunStarted = true;
                await secondRun.promise;

                return fauxAssistantMessage([fauxText("SECOND_RUN_SURVIVED")]);
            }

            return fauxAssistantMessage([fauxText("OK")]);
        }),
        join(root, "m7-replay-parity"),
    );

    t.after(async () => {
        secondRun.release();
        await app.close();
    });
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    const parent = await newSession(app);

    await say(app, parent, "seed");
    const legacy = await app.linkedSessions.start(
        parent,
        { message: "legacy task" },
        "3010:legacy-call",
    );
    const legacyReplay = await app.teamRouter.execute(
        { action: "start", agent: "Reviewer", message: "legacy task" },
        makeToolApi(app, parent, 3010, "legacy-call"),
        context,
    );

    assert.equal(legacyReplay.details?.engine, "session");
    assert.equal(legacyReplay.details?.worker, legacy.session);

    const startApi = makeToolApi(app, parent, 3020, "idem-start");
    const firstStart = await app.teamRouter.execute(
        { action: "start", mode: "session", title: "Idem", message: "first msg" },
        startApi,
        context,
    );
    const countBefore = app.sessions().length;
    const secondStart = await app.teamRouter.execute(
        { action: "start", mode: "session", title: "Idem", message: "first msg" },
        startApi,
        context,
    );

    assert.equal(secondStart.text, firstStart.text);
    assert.equal(app.sessions().length, countBefore);
    const worker = firstStart.details!.worker as ConversationId;
    const handle = firstStart.details!.handle as string;

    await until(() => !app.isBusy(worker), "first msg settled");
    const stopApi = makeToolApi(app, parent, 3021, "old-stop-call");
    const stopRes = await app.teamRouter.execute({ action: "stop", to: handle }, stopApi, context);
    const sendApi = makeToolApi(app, parent, 3022, "new-run-send");

    await app.teamRouter.execute(
        { action: "send", to: handle, message: "LONG_SECOND_RUN" },
        sendApi,
        context,
    );
    await until(() => secondRunStarted, "second run started");
    const activeRun = (await app.harness.snapshot(LiveDoc, worker, context))?.run?.taskId;

    assert.ok(activeRun);
    assert.equal(
        (await app.teamRouter.execute({ action: "stop", to: handle }, stopApi, context)).text,
        stopRes.text,
    );
    assert.equal((await app.harness.snapshot(LiveDoc, worker, context))?.run?.taskId, activeRun);
    secondRun.release();
    await until(() => !app.isBusy(worker), "newer run completed normally");
    const msgsBefore = (await modelTexts(app, worker)).length;

    await app.teamRouter.execute(
        { action: "send", to: handle, message: "LONG_SECOND_RUN" },
        sendApi,
        context,
    );
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await modelTexts(app, worker)).length, msgsBefore);
});

test("Work A/B/C bidirectional ask/reply correlates silently without owner-chat pollution and spend is not double counted", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "work-abc-spend"));

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    const lead = await newSession(app);

    await say(app, lead, "seed");
    const started = await app.teamRouter.execute(
        { action: "start", mode: "session", title: "Worker B", message: "Start task" },
        makeToolApi(app, lead, 4001, "start-b"),
        context,
    );
    const workerB = started.details!.worker as ConversationId;
    const workerBAddr = started.details!.handle as string;

    await until(() => !app.isBusy(workerB), "worker B settled");
    const leadAddrForB = await app.linkedSessions.addressOf(workerB, lead);
    const askRes = await app.teamRouter.execute(
        { action: "ask", to: leadAddrForB, message: "Should we keep format X?" },
        makeToolApi(app, workerB, 4002, "b-asks-lead"),
        context,
    );
    const askId = askRes.details?.id as string;

    assert.ok(askId?.startsWith("ask-"));
    await until(
        async () => (await modelTexts(app, lead)).some((m) => m.includes(askId)),
        "correlated ask arrived at lead",
    );
    const replyRes = await app.teamRouter.execute(
        { action: "reply", id: askId, to: workerBAddr, message: "Yes, keep format X." },
        makeToolApi(app, lead, 4003, "lead-replies-b"),
        context,
    );

    assert.match(replyRes.text, new RegExp(`Replied to ${askId}`));
    await until(
        async () => (await modelTexts(app, workerB)).some((m) => m.includes("Yes, keep format X.")),
        "correlated reply arrived at worker B",
    );
    assert.equal(
        (await app.harness.snapshot(TeamWorkDoc, lead, context))?.asks?.[askId]?.status,
        "answered",
    );
    await app.spend.setSessionBudget(owner(app), lead, 5);
    await recordCost(app, lead, 0.3);
    await recordCost(app, workerB, 0.4);
    assert.equal(
        app.spend.summary(owner(app)).sessions.find((s) => s.id === Number(lead))?.spent,
        0.7,
    );
});

function buildReadonlySendModel(coordId: () => ConversationId, workerAddr: () => string) {
    return scriptedModel((request) => {
        const { role, text } = lastText(request as never);

        if (role === "user" && text.includes("DELEGATE_SEND_RELEASED")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("bot_delegate", {
                        profile: "Coord",
                        chat: String(coordId()),
                        brief: "SEND_TO_RELEASED",
                        reason: "Verify failed send to released worker does not hang",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        if (role === "user" && text.includes("SEND_TO_RELEASED")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("team", {
                        action: "send",
                        to: workerAddr(),
                        message: "should fail read-only",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        if (role === "toolResult" && text.includes("read-only")) {
            return fauxAssistantMessage([fauxText("HANDLED_READONLY_SEND")]);
        }

        return fauxAssistantMessage([fauxText("OK")]);
    });
}

test("M1: failed delivery to released worker terminalizes op to failed and does not hang bot_delegate", async (t) => {
    let workerAddr = "";
    let coordId!: ConversationId;
    const app = await openApp(
        buildReadonlySendModel(
            () => coordId,
            () => workerAddr,
        ),
        join(root, "m1-failed-delivery"),
        undefined,
        { mainBot: true },
    );

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    const om = app.bots.list().find(({ bot }) => bot.main)!.conversationId;
    const { id: coord } = await app.bots.create(owner(app), { name: "Coord", folder: work });

    coordId = coord;
    await app.toolPolicies.save(owner(app), coord, { tools: ["read", "team"] });

    for (const id of [om, coord]) {
        await app.commands.configure(id, owner(app), {
            model: { provider: "faux", modelId: "faux-1" },
        });
    }

    await say(app, coord, "seed");
    const started = await app.teamRouter.execute(
        { action: "start", mode: "session", title: "ReleasedWorker", message: "initial work" },
        makeToolApi(app, coord, 5001, "m1-start"),
        context,
    );

    workerAddr = started.details!.handle as string;
    const workerId = started.details!.worker as ConversationId;

    await until(() => !app.isBusy(workerId), "worker settled");
    await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(workerId)]!;

        meta.worktree = {
            source: work,
            path: work,
            branch: "nadi/released-test",
            release: "released",
        };
    }, context);
    await say(app, om, "DELEGATE_SEND_RELEASED");
    await until(async () => {
        const receipts = Object.values(
            (await app.harness.snapshot(DelegationsDoc, context))?.items ?? {},
        );

        return receipts[0]?.delivery === "placed";
    }, "delegation settled after failed send to released worker");
    const ops = Object.values(
        (await app.harness.snapshot(TeamWorkDoc, coord, context))!.operations,
    );
    const failed = ops.filter((op) => op.status === "failed");

    assert.equal(failed.length, 1, "failed delivery op terminalized to failed");
    assert.ok(!ops.some((op) => op.status === "admitting"), "no op stuck in admitting");
    assert.match((await modelTexts(app, om)).join("\n"), /HANDLED_READONLY_SEND/);
});

test("M2: linked worker cannot stop its lead or accept a sibling worktree", async (t) => {
    const repo = makeGitRepo("m2-lead-check-repo");
    const app = await openApp(scriptedModel(), join(root, "m2-lead-check"));

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    const lead = await newSession(app, repo);

    await say(app, lead, "seed");
    const workerA = await app.teamRouter.execute(
        { action: "start", worktree: true, title: "SiblingA", message: "build A" },
        makeToolApi(app, lead, 5101, "m2-start-a"),
        context,
    );
    const workerB = await app.teamRouter.execute(
        { action: "start", mode: "session", title: "SiblingB", message: "work B" },
        makeToolApi(app, lead, 5102, "m2-start-b"),
        context,
    );
    const idA = workerA.details!.worker as ConversationId;
    const idB = workerB.details!.worker as ConversationId;

    await until(() => !app.isBusy(idA) && !app.isBusy(idB), "both siblings settled");
    const leadAddrForB = await app.linkedSessions.addressOf(idB, lead);
    const sibAAddrForB = await app.linkedSessions.addressOf(idB, idA);

    await assert.rejects(
        app.teamRouter.execute(
            { action: "stop", to: leadAddrForB },
            makeToolApi(app, idB, 5103, "m2-stop-lead"),
            context,
        ),
        /Only the lead session/i,
    );
    await assert.rejects(
        app.teamRouter.execute(
            { action: "accept", to: sibAAddrForB },
            makeToolApi(app, idB, 5104, "m2-accept-sibling"),
            context,
        ),
        /Only the lead session/i,
    );
});

test("Minor 1: steered send joining an active run delivers report once", async (t) => {
    const repo = makeGitRepo("minor1-steered-repo");
    const firstTurn = gate();
    let runStarted = false;
    const app = await openApp(
        scriptedModel(async (request) => {
            const { role, text } = lastText(request as never);

            if (role === "user" && text.includes("STEERED_BASE_WORK")) {
                runStarted = true;
                await firstTurn.promise;

                return fauxAssistantMessage([fauxToolCall("read", { path: "README.md" })], {
                    stopReason: "toolUse",
                });
            }

            if (role === "user" && text.includes("STEER_ADDENDUM")) {
                return fauxAssistantMessage([fauxText("STEERED_SINGLE_REPORT")]);
            }

            return fauxAssistantMessage([fauxText("OK")]);
        }),
        join(root, "minor1-steered-dedup"),
    );

    t.after(async () => {
        firstTurn.release();
        await app.close();
    });
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    const lead = await newSession(app, repo);

    await say(app, lead, "seed");
    const started = await app.teamRouter.execute(
        { action: "start", mode: "session", title: "SteerWorker", message: "STEERED_BASE_WORK" },
        makeToolApi(app, lead, 5201, "m1s-start"),
        context,
    );
    const handle = started.details!.handle as string;

    await until(() => runStarted, "worker run active");
    await app.teamRouter.execute(
        { action: "send", to: handle, steer: true, message: "STEER_ADDENDUM" },
        makeToolApi(app, lead, 5202, "m1s-steer"),
        context,
    );
    firstTurn.release();
    await until(async () => {
        const ops = Object.values(
            (await app.harness.snapshot(TeamWorkDoc, lead, context))?.operations ?? {},
        );

        return ops.length === 2 && ops.every((op) => op.status === "delivered");
    }, "both steered operations settled");
    await until(() => !app.isBusy(lead), "lead finished processing report");
    const ops = Object.values((await app.harness.snapshot(TeamWorkDoc, lead, context))!.operations);

    assert.equal(ops[0]!.answerEntry, ops[1]!.answerEntry, "both ops share one settled run answer");
    const reports = (await modelTexts(app, lead)).filter((entry) =>
        entry.includes("STEERED_SINGLE_REPORT"),
    );

    assert.equal(reports.length, 1, "steered send must not wake coordinator a second time");
});

test("Minor 3: stop with two queued steer:false follow-ups succeeds without ReadAfterWrite", async (t) => {
    const busy = gate();
    let started = false;
    const app = await openApp(
        scriptedModel(async (request, options) => {
            if (lastText(request as never).text.includes("QUEUED_STOP_BASE")) {
                started = true;
                await Promise.race([
                    busy.promise,
                    new Promise<void>((resolve) =>
                        options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
                    ),
                ]);
            }

            return fauxAssistantMessage([fauxText("SHOULD_NOT_DELIVER")]);
        }),
        join(root, "minor3-queued-stop"),
    );

    t.after(async () => {
        busy.release();
        await app.close();
    });
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    const lead = await newSession(app);

    await say(app, lead, "seed");
    const res = await app.teamRouter.execute(
        { action: "start", mode: "session", title: "QueueWorker", message: "QUEUED_STOP_BASE" },
        makeToolApi(app, lead, 5301, "m3-start"),
        context,
    );
    const worker = res.details!.worker as ConversationId;
    const handle = res.details!.handle as string;

    await until(() => started, "worker busy");
    await app.teamRouter.execute(
        { action: "send", to: handle, steer: false, message: "FOLLOW_ONE" },
        makeToolApi(app, lead, 5302, "m3-f1"),
        context,
    );
    await app.teamRouter.execute(
        { action: "send", to: handle, steer: false, message: "FOLLOW_TWO" },
        makeToolApi(app, lead, 5303, "m3-f2"),
        context,
    );
    const stopRes = await app.teamRouter.execute(
        { action: "stop", to: handle },
        makeToolApi(app, lead, 5304, "m3-stop"),
        context,
    );

    assert.match(stopRes.text, /^Stopped /);
    busy.release();
    await until(() => !app.isBusy(worker), "worker aborted cleanly");
    const ops = Object.values((await app.harness.snapshot(TeamWorkDoc, lead, context))!.operations);

    assert.equal(ops.length, 3);
    assert.ok(ops.every((op) => op.status === "stopped"));
});
