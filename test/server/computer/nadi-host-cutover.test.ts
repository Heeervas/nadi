import {
    type App,
    cleanUp,
    context,
    home,
    lastText,
    loadTools,
    modelTexts,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    cpSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../../src/server/http.ts";
import { SubagentsDoc } from "../../../src/server/storage/docs.ts";
import { TITLE_PROMPT } from "../../../src/server/sessions/lifecycle/titles.ts";
import { readAgentFileForEdit } from "../../../src/server/nadi/agent-files/agent-file-edit.ts";
import { BotChangesDoc } from "../../../src/server/nadi/bots/bot-settings.ts";
import { installBotPacks } from "../../../src/server/nadi/bots/bot-packs.ts";
import { Computer } from "../../../src/server/nadi/computer/computer.ts";
import {
    liveHostDevelopment,
    requestSetupOmPlacement,
} from "../../../src/server/nadi/computer/host-cutover.ts";
import { requestFor } from "../../../src/server/sessions/submissions/requests.ts";
import {
    startProfileSession,
    submitProfileSession,
} from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";

// Never talk to a real engine, open a real agent file or use the owner's store.
process.env.NOID_DOCKER = "false";
const folder = join(work, "staged-main-bot");
const data = join(root, "cutover-data");
const backup = join(root, "stopped-backup");
const agentFolder = join(home, ".agents", "agents");
const agentFile = join(agentFolder, "noid.md");
const omFile = join(agentFolder, "om.md");
const note = "last Computer turn";
const model = { provider: "faux", modelId: "faux-1" };
let app: App;
let mainSessionId: ConversationId;
let other: ConversationId;
const start = Date.UTC(2026, 10, 29, 9);
let now = start;
let routine: Awaited<ReturnType<App["commands"]["schedule"]>>;

const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (text.startsWith(TITLE_PROMPT)) {
        return fauxAssistantMessage([fauxText("🟢 Rehearse The Host Move")]);
    }

    const call = role === "user" ? /CALL (\w+) (.+)/.exec(text) : null;

    return call === null
        ? fauxAssistantMessage([fauxText(role === "user" ? `echo ${text}` : text)])
        : fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!))], {
              stopReason: "toolUse",
          });
};

function open(dir = data, until?: string) {
    return openApp(scriptedModel(route), dir, () => now, {
        mainBot: true,
        hostCutoverUntil: until,
    });
}

function windowEnd(minutes = 10) {
    return new Date(now + minutes * 60_000).toISOString();
}

function profile({
    path = folder,
    enabled = true,
    marked = true,
    name = "Om",
    local = "",
    file = agentFile,
    instructions = "Merged main bot instructions.",
} = {}) {
    writeFileSync(
        file,
        `---\n${marked ? "main: true\n" : ""}name: ${name}\nnoidFolder: ${path}\nhostDevelopment: ${String(enabled)}\n${local}---\n${instructions}\n`,
    );
}

async function send(id: ConversationId, text: string, via?: string) {
    const receipt = await app.commands.submit(
        id,
        owner(app),
        {
            text,
            requestId: crypto.randomUUID(),
        },
        via,
    );

    await (await app.harness.submission(receipt.submissionId, context))!.wait(context);
}

async function lastReply(id: ConversationId) {
    return (await app.transcripts.allEntries(id, false)).findLast(
        ({ kind }) => kind === "assistant",
    )!.id;
}

const call = (name: string, args: object) => `CALL ${name} ${JSON.stringify(args)}`;
const write = (name: string) => call("write", { path: join(folder, name), content: name });
const nestedWrite = (name: string) =>
    call("codemode", {
        code: `return await tools.write({path: ${JSON.stringify(join(folder, name))}, content: ${JSON.stringify(name)}})`,
    });
const git = (...args: string[]) =>
    execFileSync("git", ["-C", folder, ...args], { stdio: "ignore" });

before(async () => {
    mkdirSync(folder);
    mkdirSync(agentFolder, { recursive: true });
    profile();
    git("init", "-q");
    writeFileSync(join(folder, "staged.txt"), "from the stopped fixture");
    git("add", "staged.txt");
    git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "staged fixture",
    );
    app = await open();
    mainSessionId = app.sessionTools.mainBotSession()!;
    other = (await app.bots.create(owner(app), { name: "Other bot" })).id;
    await app.commands.configure(mainSessionId, owner(app), { model });
    await app.toolPolicies.save(owner(app), other, { system: { intercomDirect: true } });
    await app.commands.configure(other, owner(app), { model });
    await send(mainSessionId, note);
    app.config.titleModel = "faux/faux-1";
    await send(mainSessionId, call("session_title", {}));
    await send(
        mainSessionId,
        call("team", {
            action: "start",
            mode: "quick",
            name: "old-computer",
            message: "old helper",
        }),
    );
    await app.harness.waitForIdle(context);
    routine = await app.commands.schedule(mainSessionId, owner(app), {
        when: `every day 09:30 ${write("from-routine")}`,
        zone: "UTC",
    });
    await until(
        async () =>
            (await app.harness.inspect(context)).tasks.some(
                ({ record, state }) => record.id === routine.taskId && state.kind === "sleeping",
            ),
        "routine asleep",
    );
    // The stopped fixture is drained as the cutover checks it: every task asleep, no submission. Closed earlier, a
    // task still at work under a loaded machine made every later open refuse (`checkHostCutoverWindow`).
    await until(async () => {
        const { submissions, tasks } = await app.harness.inspect(context);

        return submissions.length === 0 && tasks.every(({ state }) => state.kind === "sleeping");
    }, "all work asleep");
    await app.close();
    cpSync(data, backup, { recursive: true });
});

after(async () => {
    await app?.close();
    cleanUp();
});

test("explicit startup refuses routines and invalid placement without changing the original", async () => {
    await assert.rejects(open(data, windowEnd(40)), /routine can become due/);
    const beforeDue = now;

    now = routine.next + 1;
    await assert.rejects(open(data, windowEnd()), /routine can become due/);
    now = beforeDue;
    const competitor = join(agentFolder, "competing.md");

    writeFileSync(competitor, `---\nmain: true\nname: Noid\nnoidFolder: ${folder}\n---\n`);
    await assert.rejects(open(data, windowEnd()), /Only the owner-managed/);
    rmSync(competitor);
    profile({ path: join(root, "not-there") });
    await assert.rejects(open(data, windowEnd()), /not-there|doesn't exist|isn't there/);
    profile();
    app = await open();
    assert.equal(app.cwdOf(mainSessionId), "/home/nadi/bots/om");
    assert.deepEqual(await app.schedules.list(mainSessionId), [routine]);
    await app.close();
});

test("Host cutover uses the normalized CFG folder and preserves the original phone conversation", async () => {
    profile({
        path: join(root, "ignored-legacy-folder"),
        local: `noid:\n  noidFolder: ${folder}\n`,
    });
    app = await open(data, windowEnd());
    assert.equal(app.sessionTools.mainBotSession(), mainSessionId);
    assert.equal(app.sessionMeta(mainSessionId)?.bot?.workspacePath, folder);
    assert.equal(app.cwdOf(mainSessionId), folder);
    assert.equal((await app.harness.snapshot(AgentDoc, mainSessionId, context))?.cwd, folder);
    assert.deepEqual((await app.agentState(mainSessionId))?.model, model);
    assert.equal(app.onHost(other), false);
    assert.deepEqual(await app.schedules.list(mainSessionId), [routine]);
    assert.ok(JSON.stringify(await app.transcripts.allEntries(mainSessionId, true)).includes(note));
    const { tools, deferred, callable } = await (
        await app.conversation(mainSessionId)
    ).agent(context);

    assert.ok(![...tools, ...deferred, ...callable].some(({ name }) => name === "desktop"));
    await app.close();
    app = await open(data, windowEnd());
    assert.deepEqual(
        app.bots
            .list()
            .filter(({ bot }) => bot.main)
            .map(({ conversationId }) => conversationId),
        [mainSessionId],
    );

    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart() {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
        const port = (server.address() as { port: number }).port;
        const response = await fetch(
            `http://127.0.0.1:${port}/api/c/${String(mainSessionId)}/view?path=staged.txt`,
            {
                headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
            },
        );

        assert.equal(response.status, 200);
        assert.match(await response.text(), /from the stopped fixture/);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test("moved Om dispatches to private Host and Computer sessions on internal turns, but refuses external webhook relays and revoked opt-in", async (t) => {
    const host = (await app.commands.createSession(owner(app), { cwd: folder })).id;
    const computer = (
        await app.commands.createSession(owner(app), { cwd: "/home/noid/fixture-target" })
    ).id;

    for (const id of [host, computer]) {
        await app.commands.configure(id, owner(app), { model });
        await app.sessionTools.read(mainSessionId, Number(id));
    }

    const denied = /cannot send work across execution environments/;
    const message = "fixture dispatch only";
    const externalMessage = "external webhook relay blocked";

    // External webhook -> bot_delegate -> Host Om carries hook-relay- and is blocked from Host dispatch.
    await app.commands.submit(
        other,
        owner(app),
        {
            text: call("bot_delegate", {
                action: "send",
                to: "Om",
                message: call("session_send", {
                    session: Number(host),
                    message: externalMessage,
                    report: false,
                }),
            }),
            requestId: "hook-cutover-relay-1",
        },
        "webhook External",
    );
    await app.harness.waitForIdle(context);
    assert.match((await modelTexts(app, mainSessionId)).join("\n"), denied);
    assert.ok(!(await modelTexts(app, host)).join("\n").includes(externalMessage));

    // Legitimate internal bot_delegate -> Host Om dispatches to private Host AND Computer sessions.
    await send(
        other,
        call("bot_delegate", {
            action: "send",
            to: "Om",
            message: call("session_send", { session: Number(host), message, report: false }),
        }),
    );
    await app.harness.waitForIdle(context);
    assert.ok((await modelTexts(app, host)).join("\n").includes(message));
    await app.sessionTools.send(
        mainSessionId,
        Number(computer),
        message,
        false,
        "computer-control",
    );
    await app.harness.waitForIdle(context);
    assert.ok((await modelTexts(app, computer)).join("\n").includes(message));
    await send(host, "independent owner input unchanged");
    assert.match((await modelTexts(app, host)).join("\n"), /independent owner input unchanged/);

    // Revoking liveHostDevelopment blocks Host dispatch across schedule, watchPr, and repoWatch.
    profile({ enabled: false });

    const unreachable = async () => {
        throw new Error("fixture must not reach watch backend");
    };

    const pr = t.mock.method(app.watches, "start", unreachable);
    const repo = t.mock.method(app.repoWatches, "add", unreachable);

    await assert.rejects(
        app.sessionTools.schedule(mainSessionId, Number(host), "in 20m", message, "sched"),
        denied,
    );
    await assert.rejects(
        app.sessionTools.watchPr(mainSessionId, Number(host), undefined, "watch"),
        denied,
    );
    await assert.rejects(
        app.sessionTools.addRepoWatch(
            mainSessionId,
            { repo: "fixture/unused", events: ["issues"], to: Number(host) },
            "repo-watch",
        ),
        denied,
    );
    assert.deepEqual(await app.schedules.list(host), []);
    assert.equal(pr.mock.callCount() + repo.mock.callCount(), 0);
    profile({ enabled: true });
});

test("the adopted file is readable/followable in owner Tools but not writable; Om keeps inline model readback", async () => {
    const original = readFileSync(agentFile, "utf8");
    const view = await app.toolPolicies.view(owner(app), mainSessionId);

    assert.equal(view.profileDefaults.fileUnavailable, false);
    assert.equal(view.profileDefaults.file?.readOnly, true);
    assert.equal(view.profileDefaults.file?.revision, undefined);
    assert.ok(!app.bots.agentFiles().some(({ path }) => path === agentFile));
    await app.toolPolicies.followLocalFile(owner(app), mainSessionId);
    await send(mainSessionId, call("bot_settings", {}));
    const settings = (await modelTexts(app, mainSessionId)).at(-1)!;

    assert.match(settings, /Model: [^\n]*faux\/faux-1/);
    assert.match(settings, /cannot be changed through bot_settings/);

    for (const patch of [{ name: "Renamed main bot" }, { instructions: "Replaced." }]) {
        await send(mainSessionId, call("bot_settings", { action: "update", ...patch }));
        assert.match(
            (await modelTexts(app, mainSessionId)).at(-1)!,
            /cannot be changed through bot_settings/,
        );
    }

    assert.equal(
        (await app.harness.snapshot(BotChangesDoc, mainSessionId, context))?.changes.length ?? 0,
        0,
    );
    await assert.rejects(
        app.toolPolicies.saveFile(owner(app), mainSessionId, {
            revision: view.profileDefaults.file?.revision,
            tools: ["bash"],
        }),
        { status: 403 },
    );
    await assert.rejects(app.bots.saveSkills(owner(app), mainSessionId, null), { status: 403 });
    const currentModel = await app.bots.modelSettings(owner(app), mainSessionId);

    assert.deepEqual(currentModel.model, model);
    assert.equal(currentModel.fileReadOnly, true);
    assert.equal(currentModel.file, undefined);
    await assert.rejects(
        app.bots.saveModelDefaults(owner(app), mainSessionId, {
            revision: readAgentFileForEdit(agentFile).revision,
            model: "faux/faux-2",
        }),
        { status: 403 },
    );
    assert.equal(readFileSync(agentFile, "utf8"), original);
});

test("Host automation accepts owner and internal turns but not external event turns", async () => {
    const text = call("gate", { action: "list" });
    const conversation = await app.conversation(mainSessionId);
    const behalf = (key: string) => requestFor(owner(app).id, key);

    await loadTools(app, mainSessionId, "gate");
    await send(mainSessionId, text);
    assert.match((await modelTexts(app, mainSessionId)).at(-1)!, /No gate scripts/);

    for (const requestId of [crypto.randomUUID(), behalf("bot-mail-fixture")]) {
        const submission = await conversation.submit(
            { type: "input", content: text, requestId },
            context,
        );

        await submission.wait(context);
        assert.match((await modelTexts(app, mainSessionId)).at(-1)!, /No gate scripts/);
    }

    for (const key of ["rwatch-fixture", "watch-fixture", "hook-fixture"]) {
        for (const requestId of [behalf(key), key]) {
            const submission = await conversation.submit(
                { type: "input", content: text, requestId },
                context,
            );

            await submission.wait(context);
            assert.match(
                (await modelTexts(app, mainSessionId)).at(-1)!,
                /Automation tools are blocked/,
                requestId,
            );
        }
    }
});

test("Host Om can use the enabled Memory and Agent Teams tools", async (t) => {
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    await send(mainSessionId, call("memory", { action: "list" }));
    assert.match((await modelTexts(app, mainSessionId)).at(-1)!, /No lessons yet/);
    await send(mainSessionId, call("team", { action: "list" }));
    assert.match((await modelTexts(app, mainSessionId)).at(-1)!, /No linked sessions yet/);
});

test("ordinary picker and fresh bot_delegate override work after Host adoption without a new approval", async () => {
    const path = join(agentFolder, "model-fixture.md");

    writeFileSync(
        path,
        `---\nname: Model Fixture\nmodel: faux/faux-1\nnoid:\n  noidFolder: ${folder}\n---\nSynthetic delegate fixture.\n`,
    );
    await app.bots.syncAgentFiles();
    const target = app.bots.list().find(({ bot }) => bot.file === path)?.conversationId;

    assert.ok(target);
    const picker = await app.bots.modelSettings(owner(app), target);

    assert.ok(picker.file?.revision);
    const saved = await app.bots.saveModelDefaults(owner(app), target, {
        revision: picker.file.revision,
        model: "faux/faux-2",
    });

    assert.equal(saved.file?.model, "faux/faux-2");
    assert.deepEqual(
        (await app.agentState(target))?.model,
        model,
        "the original chat stays pinned",
    );
    const beforeApprovals = app.approvals.all().length;
    const handoff = call("bot_delegate", {
        profile: "Model Fixture",
        chat: "new",
        reason: "Test the exact fresh model override.",
        brief: "Synthetic delegation from an ordinary bot mail turn.",
        model: "faux/faux-vision",
        thinking: "off",
    });

    await send(other, call("bot_delegate", { action: "send", to: "Om", message: handoff }));
    await app.harness.waitForIdle(context);
    const fresh = Object.entries(app.sessionCatalogue()).find(
        ([, meta]) => meta.profileSession?.anchor === Number(target),
    );

    assert.ok(fresh);
    const childId = Number(fresh[0]) as ConversationId;

    assert.deepEqual((await app.agentState(childId))?.model, {
        provider: "faux",
        modelId: "faux-vision",
    });
    assert.equal(app.approvals.all().length, beforeApprovals);
});

test("moved Om can check/stop old Computer quick workers through team, start bounded Host ones, and blocks unsafe starts", async (t) => {
    const agents = async () =>
        (await app.harness.snapshot(SubagentsDoc, mainSessionId, context))?.agents;
    const old = (await agents())?.["old-computer"];

    assert.ok(old && !app.onHost(old.conversationId));
    await send(mainSessionId, call("session_title", { status: "waiting" }));
    assert.equal(app.sessionMeta(mainSessionId)?.naming?.status, "waiting");
    await send(mainSessionId, call("team", { action: "status", to: "old-computer" }));
    assert.match((await modelTexts(app, mainSessionId)).join("\n"), /old-computer: idle/);
    await send(mainSessionId, call("team", { action: "stop", to: "old-computer" }));
    assert.equal((await agents())?.["old-computer"]?.stoppedBy?.by, "parent");

    // Cross-environment send to the pre-cutover Computer subagent stays blocked.
    await send(
        mainSessionId,
        call("team", { action: "send", to: "old-computer", message: "no send" }),
    );
    assert.ok(!(await modelTexts(app, old.conversationId)).join("\n").includes("no send"));

    // Eligible direct-owner Host Om turn can spawn a bounded Host subagent cleanly.
    await send(
        mainSessionId,
        call("team", {
            action: "start",
            mode: "quick",
            name: "new-host",
            message: "host worker check",
        }),
    );
    await app.harness.waitForIdle(context);
    const spawned = (await agents())?.["new-host"];

    assert.ok(spawned, "Host subagent was spawned");
    assert.equal(app.onHost(spawned.conversationId), true, "spawned subagent runs on Host");
    await until(
        async () =>
            (await modelTexts(app, mainSessionId)).some((text) =>
                text.includes("[subagent new-host answered"),
            ),
        "new-host subagent report",
    );

    // Depth limit & privilege boundary: the Host quick worker has no team tool and cannot nest or run maintenance.
    const childAgent = await (await app.conversation(spawned.conversationId)).agent(context);

    assert.ok(!childAgent.tools.some(({ name }) => name === "team" || name === "subagent"));
    assert.ok(!childAgent.tools.some(({ name }) => name === "computer_maintenance"));
    await send(
        spawned.conversationId,
        call("team", { action: "start", mode: "quick", name: "nested", message: "must not nest" }),
    );
    assert.equal(
        (await app.harness.snapshot(SubagentsDoc, spawned.conversationId, context))?.agents.nested,
        undefined,
    );

    // Follow-up send to the Host subagent works on an eligible turn.
    await send(
        mainSessionId,
        call("team", { action: "send", to: "new-host", message: "second host check" }),
    );
    await app.harness.waitForIdle(context);
    assert.ok(
        (await modelTexts(app, spawned.conversationId)).join("\n").includes("second host check"),
    );

    // External webhook/relay turn is blocked from spawning Host subagents.
    await app.commands.submit(
        other,
        owner(app),
        {
            text: call("bot_delegate", {
                action: "send",
                to: "Om",
                message: call("team", {
                    action: "start",
                    mode: "quick",
                    name: "from-hook",
                    message: "blocked hook spawn",
                }),
            }),
            requestId: "hook-subagent-relay-1",
        },
        "webhook External",
    );
    await app.harness.waitForIdle(context);
    assert.equal((await agents())?.["from-hook"], undefined);

    // Guest invite on Host Om blocks spawning Host subagents.
    app.config.addInvite("host-subagent-invite", {
        role: "guest",
        session: String(mainSessionId),
        expiresAt: now + 60_000,
        createdBy: owner(app).id,
    });
    await send(
        mainSessionId,
        call("team", {
            action: "start",
            mode: "quick",
            name: "from-invited",
            message: "blocked invite spawn",
        }),
    );
    app.config.removeInvite("host-subagent-invite");
    assert.equal((await agents())?.["from-invited"], undefined);

    // Named Computer bot target via `agent:` stays on Host in caller's cwd (never crosses Host -> Computer).
    const computerFile = join(agentFolder, "computer-only.md");

    writeFileSync(computerFile, "---\nname: Computer Only\n---\nComputer bot.\n");
    t.after(() => rmSync(computerFile, { force: true }));
    await app.bots.syncAgentFiles();
    await send(
        mainSessionId,
        call("team", {
            action: "start",
            mode: "quick",
            name: "cross-env",
            agent: "Computer Only",
            message: "must stay on host",
        }),
    );
    await app.harness.waitForIdle(context);
    const crossEnv = (await agents())?.["cross-env"];

    assert.ok(crossEnv, "Host Om can borrow a Computer profile locally on Host");
    assert.equal(
        app.onHost(crossEnv.conversationId),
        true,
        "borrowed Computer profile stays on Host",
    );
    assert.equal(app.cwdOf(crossEnv.conversationId), app.cwdOf(mainSessionId));

    // Over-budget session cannot spawn a Host subagent.
    const heldMock = t.mock.method(
        app.spend,
        "heldBack",
        () => "this session reached its $1.00 spend limit",
    );

    await send(
        mainSessionId,
        call("team", {
            action: "start",
            mode: "quick",
            name: "over-budget",
            message: "blocked by spend cap",
        }),
    );
    heldMock.mock.restore();
    assert.equal((await agents())?.["over-budget"], undefined);

    // Disabling hostDevelopment blocks spawning Host subagents while still allowing status/stop.
    profile({ enabled: false });
    await send(
        mainSessionId,
        call("team", {
            action: "start",
            mode: "quick",
            name: "no-dev",
            message: "blocked without dev opt-in",
        }),
    );
    assert.equal((await agents())?.["no-dev"], undefined);
    await send(mainSessionId, call("team", { action: "status", to: "new-host" }));
    assert.match((await modelTexts(app, mainSessionId)).join("\n"), /new-host: idle/);
    profile({ enabled: true });
});

test("Computer maintenance is direct-only in original Host Om and refuses routine, mail and Codemode inputs", async (t) => {
    const tool = "computer_maintenance";
    const maintenance = call(tool, { action: "recreate" });
    const queued = t.mock.method(
        app.computer,
        "requestModelMaintenance",
        (action: "restart" | "recreate", allowed: () => boolean) => {
            assert.ok(allowed());

            return { waiting: action };
        },
    );
    const agent = await (await app.conversation(mainSessionId)).agent(context);

    assert.ok(agent.tools.some(({ name }) => name === tool));
    assert.ok(![...agent.callable, ...agent.deferred].some(({ name }) => name === tool));
    const view = await app.toolPolicies.view(owner(app), mainSessionId, mainSessionId);

    assert.equal(view.thisChat?.tools.find(({ name }) => name === tool)?.state, "direct");
    assert.doesNotMatch(
        JSON.stringify((await app.toolPolicies.groups(owner(app))).groups),
        /computer_maintenance/,
    );
    assert.ok(
        !(await (await app.conversation(other)).agent(context)).tools.some(
            ({ name }) => name === tool,
        ),
    );

    await send(mainSessionId, maintenance);
    assert.equal(queued.mock.callCount(), 1);
    assert.match((await modelTexts(app, mainSessionId)).join("\n"), /Waiting: recreate/);
    await send(other, maintenance);
    await send(other, call("bot_delegate", { action: "send", to: "Om", message: maintenance }));
    await app.harness.waitForIdle(context);
    assert.match((await modelTexts(app, mainSessionId)).join("\n"), /requires a direct owner turn/);
    const scheduled = await app.commands.schedule(mainSessionId, owner(app), {
        when: "in 1h " + maintenance,
    });

    await app.commands.runSchedule(mainSessionId, owner(app), scheduled.id);
    await app.harness.waitForIdle(context);
    await app.schedules.cancel(mainSessionId, scheduled.id);
    await send(
        mainSessionId,
        call("codemode", { code: 'return await tools.computer_maintenance({action: "recreate"})' }),
    );
    await send(mainSessionId, call(tool, { action: "recreate", binds: [] }));
    profile({ enabled: false });
    assert.equal(queued.mock.calls[0]!.arguments[1](), false);
    await send(mainSessionId, maintenance);
    assert.equal(queued.mock.callCount(), 1);
    profile();
});

test("/reload keeps an explicit Host maintenance pick with groups and respects exclusions", async (t) => {
    const tool = "computer_maintenance";
    const group = "fixture-group";

    app.config.editToolGroup(group, { definition: { tools: [tool] } });
    t.after(async () => {
        app.config.editToolGroup(group, null);
        profile();
        await app.bots.reload(owner(app), mainSessionId);
    });
    const queued = t.mock.method(app.computer, "requestModelMaintenance", () => ({
        waiting: "restart",
    }));
    const cases = [
        { tools: ["artifact", tool], exclude: ["write"], enabled: true },
        { tools: ["artifact"], exclude: ["write"], enabled: false },
        { tools: ["artifact", tool], exclude: ["write", tool], enabled: false },
    ];

    for (const { tools, exclude, enabled } of cases) {
        profile({
            local: `tools: ${JSON.stringify(tools)}\ntoolGroups: [core-coding, fixture-group]\nexcludeTools: ${JSON.stringify(exclude)}\n`,
        });
        await app.bots.reload(owner(app), mainSessionId);
        const names = (await (await app.conversation(mainSessionId)).agent(context)).tools.map(
            ({ name }) => name,
        );

        assert.equal(names.includes(tool), enabled);
        assert.ok(names.includes("artifact") && names.includes("read"));
        assert.ok(!names.includes("write"));
        await send(mainSessionId, call(tool, { action: "restart" }));
        assert.equal(queued.mock.callCount(), 1);
    }
});

test("Om's original chat can develop on Host on eligible internal turns while the live grant holds", async (t) => {
    await send(mainSessionId, write("from-owner"));
    assert.equal(readFileSync(join(folder, "from-owner"), "utf8"), "from-owner");
    await send(
        mainSessionId,
        call("session_start", {
            folder,
            title: "checked host worktree",
            worktree: true,
            message: "first input from the guarded start",
            report: false,
        }),
    );
    const child = Object.entries(app.sessionCatalogue()).find(
        ([, meta]) => meta.title === "checked host worktree",
    );

    assert.ok(child?.[1].worktree);
    assert.equal(child[1].botStartedFrom, Number(mainSessionId));
    const childId = Number(child[0]) as ConversationId;

    await app.harness.waitForIdle(context);
    assert.match(
        JSON.stringify(await app.transcripts.allEntries(childId, true)),
        /first input from the guarded start/,
    );
    const deniedMaintenance = t.mock.method(app.computer, "requestModelMaintenance", () => ({
        waiting: "recreate",
    }));

    assert.ok(
        !(await (await app.conversation(childId)).agent(context)).tools.some(
            ({ name }) => name === "computer_maintenance",
        ),
    );
    await send(childId, call("computer_maintenance", { action: "recreate" }));
    assert.equal(deniedMaintenance.mock.callCount(), 0);
    await send(childId, write("from-derived"));
    await send(
        other,
        call("bot_delegate", { action: "send", to: "Om", message: write("from-mail") }),
    );
    await app.harness.waitForIdle(context);
    assert.match(
        JSON.stringify(await app.transcripts.allEntries(mainSessionId, true)),
        /Message from Other bot/,
    );
    // External webhook -> bot_delegate -> Om carries hook-relay- and stays refused on Host writes.
    await app.commands.submit(
        other,
        owner(app),
        {
            text: call("bot_delegate", {
                action: "send",
                to: "Om",
                message: write("from-hook-relay"),
            }),
            requestId: "hook-write-relay-1",
        },
        "webhook External",
    );
    await app.harness.waitForIdle(context);
    await app.close();
    now = routine.next + 1;
    app = await open();
    await until(
        async () => (await app.schedules.list(mainSessionId))[0]?.runs === 1,
        "same routine ran",
    );
    await app.harness.waitForIdle(context);
    const [after] = await app.schedules.list(mainSessionId);

    assert.equal(after?.id, routine.id);
    assert.equal(after?.history?.length, 1);
    await send(mainSessionId, nestedWrite("from-owner-codemode"));
    assert.equal(readFileSync(join(folder, "from-owner-codemode"), "utf8"), "from-owner-codemode");
    assert.equal(readFileSync(join(folder, "from-derived"), "utf8"), "from-derived");
    assert.equal(readFileSync(join(folder, "from-mail"), "utf8"), "from-mail");
    assert.equal(readFileSync(join(folder, "from-routine"), "utf8"), "from-routine");
    profile({ enabled: false });
    await send(mainSessionId, nestedWrite("from-nested"));
    await send(childId, write("from-derived-revoked"));

    for (const name of ["from-hook-relay", "from-nested", "from-derived-revoked"]) {
        assert.ok(!existsSync(join(folder, name)), name);
    }

    profile({ marked: false });
    await app.bots.syncAgentFiles();
    await send(mainSessionId, write("from-unmarked"));
    assert.ok(!existsSync(join(folder, "from-unmarked")));
    assert.equal(app.sessionTools.mainBotSession(), mainSessionId);
    assert.equal(app.bots.list().filter(({ bot }) => bot.name === "Om").length, 1);
});

test("legacy main file can still rename Om without changing its Host placement", async () => {
    profile({ name: "Noid" });
    await app.bots.syncAgentFiles();
    assert.equal(app.sessionMeta(mainSessionId)?.bot?.name, "Noid");
    profile({ name: "Om" });
    await app.bots.syncAgentFiles();
    assert.equal(app.sessionMeta(mainSessionId)?.bot?.name, "Om");
    assert.equal(app.onHost(mainSessionId), true, "editing the file never changes placement");
});

test("Host Om's owner-authored om.md stays the single source of truth when setup runs again", async () => {
    const user = owner(app);
    const original = readFileSync(agentFile, "utf8");
    const { id: fresh } = await startProfileSession(app, user, mainSessionId, "fresh-host-om");

    await send(fresh, write("fresh-owner"));
    assert.equal(readFileSync(join(folder, "fresh-owner"), "utf8"), "fresh-owner");

    await installBotPacks(app, { packs: [], setupOm: true, folder });
    assert.equal(readFileSync(agentFile, "utf8"), original);
    await send(mainSessionId, write("owner-file-still-governs"));
    assert.equal(
        readFileSync(join(folder, "owner-file-still-governs"), "utf8"),
        "owner-file-still-governs",
    );

    assert.equal(app.cwdOf(mainSessionId), folder);
    await send(fresh, nestedWrite("fresh-restored"));
    assert.ok(existsSync(join(folder, "fresh-restored")));
    profile({ enabled: false });

    try {
        await send(fresh, write("fresh-revoked"));
        assert.ok(!existsSync(join(folder, "fresh-revoked")));
    } finally {
        profile();
    }
});

test(
    "fresh owner Om, its private fork, and private fresh-Om children use Host while shared/revoked turns cannot",
    exerciseFreshOmTurns,
);

async function exerciseFreshOmTurns() {
    const user = owner(app);
    const { id } = await startProfileSession(app, user, mainSessionId, "fresh-automatic");
    const schedule = await app.commands.schedule(id, user, {
        when: `in 10m ${write("fresh-schedule")}`,
    });

    await app.schedules.runNow(id, schedule.id);
    await app.harness.waitForIdle(context);
    assert.equal(readFileSync(join(folder, "fresh-schedule"), "utf8"), "fresh-schedule");

    const conversation = await app.conversation(id);

    // Exercise Durable turn provenance, independent of how each sender routes to a chat.
    for (const [name, requestId, allowed] of [
        ["fresh-result", "requested-result:delegation-1", true],
        ["fresh-hook", "hook-om-host-fixture", false],
        ["fresh-hook-relay", requestFor(user.id, "hook-relay-om-host-fixture"), false],
    ] as const) {
        const submission = await conversation.submit(
            { type: "input", content: write(name), requestId },
            context,
        );

        await submission.wait(context);
        assert.equal(existsSync(join(folder, name)), allowed, requestId);
    }

    app.config.addInvite("fresh-host-invite", {
        role: "guest",
        session: String(id),
        expiresAt: app.now() + 60_000,
        createdBy: user.id,
    });

    try {
        await send(id, write("fresh-invited"), "bot Other bot");
        assert.ok(!existsSync(join(folder, "fresh-invited")));
    } finally {
        app.config.removeInvite("fresh-host-invite");
    }

    const { user: guest } = app.config.addUser("Fresh chat guest", "guest", [String(id)]);

    try {
        await send(id, write("fresh-shared"));
        assert.ok(!existsSync(join(folder, "fresh-shared")));
    } finally {
        app.config.removeUser(guest.id);
    }

    await send(id, write("fresh-private"), "bot Other bot");
    assert.equal(readFileSync(join(folder, "fresh-private"), "utf8"), "fresh-private");
    const { id: fork } = await app.commands.fork(id, user, { entryId: await lastReply(id) });

    await send(fork, write("fresh-fork"));
    assert.equal(readFileSync(join(folder, "fresh-fork"), "utf8"), "fresh-fork");
    const { user: forkGuest } = app.config.addUser("Fork guest", "guest", [String(fork)]);

    try {
        await send(fork, write("fresh-fork-shared"));
        assert.ok(!existsSync(join(folder, "fresh-fork-shared")));
    } finally {
        app.config.removeUser(forkGuest.id);
    }

    await send(
        id,
        call("team", { action: "start", mode: "quick", name: "fresh-helper", message: "Hello" }),
    );
    await app.harness.waitForIdle(context);
    assert.ok(
        (await modelTexts(app, id)).join("\n").includes(`Environment: Host (${folder}).`),
        "team quick start receipt includes Host environment and folder",
    );
    const child = (await app.harness.snapshot(SubagentsDoc, id, context))?.agents["fresh-helper"];

    assert.ok(child && app.onHost(child.conversationId));
    await send(child.conversationId, write("fresh-subagent"));
    assert.equal(readFileSync(join(folder, "fresh-subagent"), "utf8"), "fresh-subagent");
}

test("Om self-delegation works via self and Om without polluting agentFiles", async () => {
    assert.ok(!app.bots.agentFiles().some((f) => f.name.toLowerCase() === "om"));
    await send(
        mainSessionId,
        call("team", {
            action: "start",
            mode: "quick",
            name: "om-self",
            agent: "self",
            message: "Self",
        }),
    );
    await send(
        mainSessionId,
        call("team", {
            action: "start",
            mode: "quick",
            name: "om-named",
            agent: "Om",
            message: "Named",
        }),
    );
    await app.harness.waitForIdle(context);
    const omAgents = (await app.harness.snapshot(SubagentsDoc, mainSessionId, context))?.agents;

    assert.ok(omAgents?.["om-self"] && omAgents?.["om-named"]);
    assert.match(
        (await app.harness.snapshot(AgentDoc, omAgents["om-self"].conversationId, context))
            ?.instructions ?? "",
        /Merged main bot instructions/,
    );
});

test(
    "fresh-Om team children and upfront Host pre-checks enforce privacy and revocation",
    exerciseFreshOmTeamAndPrechecks,
);

async function exerciseFreshOmTeamAndPrechecks() {
    const user = owner(app);
    const { id } = await startProfileSession(app, user, mainSessionId, "fresh-team-check");

    await send(
        id,
        call("team", { action: "start", mode: "quick", name: "child-check", message: "Hi" }),
    );
    await app.harness.waitForIdle(context);
    const child = (await app.harness.snapshot(SubagentsDoc, id, context))?.agents["child-check"]!;

    await app.setExtensionEnabled(user, "agent-teams.ts", true);

    try {
        await send(
            id,
            call("team", {
                action: "start",
                title: "fresh-team-worker",
                message: write("fresh-team-file"),
            }),
        );
        await app.harness.waitForIdle(context);
        assert.ok(
            (await modelTexts(app, id)).join("\n").includes(`Environment: Host (${folder}).`),
        );
        assert.equal(readFileSync(join(folder, "fresh-team-file"), "utf8"), "fresh-team-file");

        const { user: lateGuest } = app.config.addUser("Fresh child guest", "guest", [String(id)]);

        try {
            await send(child.conversationId, write("fresh-subagent-shared"));
            assert.ok(!existsSync(join(folder, "fresh-subagent-shared")));
            const beforeCount = Object.keys(app.sessionCatalogue()).length;

            await send(
                id,
                call("team", { action: "start", title: "blocked-team", message: "fail upfront" }),
            );
            assert.equal(Object.keys(app.sessionCatalogue()).length, beforeCount);
        } finally {
            app.config.removeUser(lateGuest.id);
        }

        profile({ enabled: false });

        try {
            const beforeCount = Object.keys(app.sessionCatalogue()).length;

            await assert.rejects(
                app.linkedSessions.start(id, { message: "revoked team" }, "revoked-team-start"),
                /Host linked sessions require/,
            );
            await assert.rejects(
                app.sessionTools.start(id, { folder, title: "revoked" }, "revoked-s-start"),
                /Host session_start requires/,
            );
            assert.equal(Object.keys(app.sessionCatalogue()).length, beforeCount);
        } finally {
            profile();
        }
    } finally {
        // On by default: `team` runs every quick worker in the tests after this one.
        await app.setExtensionEnabled(user, "agent-teams.ts", true);
    }
}

test("a first-submit Om history fork keeps live Host access through source removal and restart", async () => {
    const user = owner(app);
    const { id: source, submissionId } = await submitProfileSession(app, user, mainSessionId, {
        attempt: "host-fork-draft",
        text: "A first draft question",
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    const { id: fork } = await app.commands.fork(source, user, {
        entryId: await lastReply(source),
    });

    assert.equal(app.bots.of(fork)?.id, app.bots.of(mainSessionId)?.id);
    assert.equal(app.ownerOpenedOmAnchor(fork), undefined);
    await send(fork, call("read", { path: join(folder, "staged.txt") }));
    assert.match((await modelTexts(app, fork)).join("\n"), /from the stopped fixture/);
    await send(
        fork,
        call("request_capability", { kind: "tool", name: "read", reason: "Read the fixture" }),
    );
    assert.match((await modelTexts(app, fork)).join("\n"), /You already have tool/);
    const bash = call("bash", { command: "printf fork-bash > fork-bash.txt" });

    await send(fork, bash);
    assert.equal(readFileSync(join(folder, "fork-bash.txt"), "utf8"), "fork-bash");
    await app.commands.updateSession(source, user, { archived: true });
    const [removed] = await app.sessionCleanup.remove(user.id, [Number(source)]);

    assert.equal(removed?.done, true);
    await app.close();
    profile({ enabled: false });
    app = await open();

    try {
        await send(fork, write("first-fork-revoked"));
        assert.ok(!existsSync(join(folder, "first-fork-revoked")));
    } finally {
        profile();
    }

    await send(fork, write("first-fork-restored"));
    assert.equal(readFileSync(join(folder, "first-fork-restored"), "utf8"), "first-fork-restored");
});

test("Om schedules keep external provenance across a restart, without blocking internal schedules", async () => {
    const user = owner(app);
    const { id } = await startProfileSession(app, user, mainSessionId, "fresh-external-reminder");
    const scheduleWrite = (name: string) =>
        call("schedule", { action: "add", when: "every 10m", message: write(name) });
    const conversation = await app.conversation(id);

    await loadTools(app, id, "schedule");
    const submission = await conversation.submit(
        {
            type: "input",
            content: scheduleWrite("external-reminder"),
            requestId: "hook-schedule-fixture",
        },
        context,
    );

    await submission.wait(context);
    await send(id, scheduleWrite("internal-reminder"), "bot Other bot");
    const schedules = await app.schedules.list(id);

    assert.equal(schedules.length, 2, (await modelTexts(app, id)).join("\n"));
    await app.close();
    now = Math.max(...schedules.map(({ next }) => next)) + 1;
    app = await open();
    await until(
        async () => (await app.schedules.list(id)).every(({ runs }) => runs === 1),
        "both reminders sent",
    );
    await app.harness.waitForIdle(context);
    assert.equal(readFileSync(join(folder, "internal-reminder"), "utf8"), "internal-reminder");
    assert.ok(!existsSync(join(folder, "external-reminder")));
    assert.match((await modelTexts(app, id)).join("\n"), /Host development requires/);

    for (const { id: scheduleId } of schedules) {
        await app.schedules.cancel(id, scheduleId);
    }
});

test("Session Tools holds and releases due schedules in Infinite and owner-opened fresh Om", async () => {
    const user = owner(app);
    const { id: fresh } = await startProfileSession(
        app,
        user,
        mainSessionId,
        "fresh-schedule-hold",
    );
    const targets = [
        [mainSessionId, "infinite-held"],
        [fresh, "fresh-held"],
    ] as const;
    const pending = [];

    for (const [id, name] of targets) {
        const schedule = await app.commands.schedule(id, user, { when: `in 10m ${write(name)}` });

        pending.push({ id, name, schedule });
    }

    await app.setExtensionEnabled(user, "session-tools.ts", false);

    try {
        await app.close();
        now = Math.max(...pending.map(({ schedule }) => schedule.next)) + 1;
        app = await open();

        for (const { id, name, schedule } of pending) {
            await until(async () => {
                const current = (await app.schedules.list(id)).find(({ id }) => id === schedule.id);

                return current === undefined || current.next > now;
            }, `${name} reached its due time`);
            await app.harness.waitForIdle(context);
            assert.ok(!existsSync(join(folder, name)), name);
            assert.equal(
                (await app.schedules.list(id)).find(({ id }) => id === schedule.id)?.runs,
                0,
            );
        }
    } finally {
        await app.setExtensionEnabled(owner(app), "session-tools.ts", true);
    }

    const holdMs = app.schedules.holdMs;

    await app.close();
    now += holdMs + 1;
    app = await open();

    for (const { name } of pending) {
        await until(() => existsSync(join(folder, name)), `${name} released`);
    }

    await app.harness.waitForIdle(context);
});

test("fresh Om and its fork cannot use a Host grant revoked during live-turn validation", async (t) => {
    const user = owner(app);
    const { id: fresh } = await startProfileSession(
        app,
        user,
        mainSessionId,
        "fork-grant-revocation",
    );

    await send(fresh, "Seed a revocation probe");
    const { id: fork } = await app.commands.fork(fresh, user, { entryId: await lastReply(fresh) });
    const validate = app.isPrivateOwnerAutomationTurn.bind(app);
    const validated = new Set<ConversationId>();

    t.mock.method(
        app,
        "isPrivateOwnerAutomationTurn",
        async (...args: Parameters<typeof validate>) => {
            const eligible = await validate(...args);

            if ((args[0] === fresh || args[0] === fork) && eligible) {
                validated.add(args[0]);
                profile({ enabled: false });
            }

            return eligible;
        },
    );

    for (const id of [fresh, fork]) {
        const path = `revoked-during-turn-check-${id}`;

        try {
            await send(id, write(path), "bot Other bot");
            assert.ok(validated.has(id), "the turn check passed before the grant was revoked");
            assert.equal(existsSync(join(folder, path)), false);
            assert.match((await modelTexts(app, id)).at(-1) ?? "", /Host development requires/);
        } finally {
            profile();
        }
    }
});

test("session_start delivers from Infinite and fresh Om and grants private fresh children Host development", async () => {
    const user = owner(app);
    const { id: fresh } = await startProfileSession(app, user, mainSessionId, "fresh-start-sender");
    const { id: unrelatedHost } = await app.commands.createSession(user, { cwd: folder });

    for (const source of [mainSessionId, fresh]) {
        const title = `started from ${source}`;
        const message = `first message from ${source}`;

        await send(
            source,
            call("session_start", { folder, title, message, report: false }),
            "bot Other bot",
        );
        await app.harness.waitForIdle(context);
        assert.ok(
            (await modelTexts(app, source)).join("\n").includes(`Environment: Host (${folder}).`),
            `session_start receipt includes Host environment and folder (${source})`,
        );
        const child = Object.entries(app.sessionCatalogue()).find(
            ([, meta]) => meta.title === title,
        );

        assert.ok(child, title);
        assert.equal(child[1].botStartedFrom, Number(source));
        const id = Number(child[0]) as ConversationId;
        const received = await app.transcripts.allEntries(id, false);

        assert.equal(
            received.filter((entry) => entry.kind === "user" && entry.text.includes(message))
                .length,
            1,
            title,
        );

        if (source === fresh) {
            await app.sessionTools.send(
                source,
                Number(id),
                "follow-up from fresh Om",
                false,
                "later",
            );
            await app.harness.waitForIdle(context);
            assert.match(
                JSON.stringify(await app.transcripts.allEntries(id, true)),
                /follow-up from fresh Om/,
            );
            await send(id, write("fresh-start-child-write"));
            assert.equal(
                readFileSync(join(folder, "fresh-start-child-write"), "utf8"),
                "fresh-start-child-write",
            );
            await assert.rejects(
                app.sessionTools.send(
                    source,
                    Number(unrelatedHost),
                    "unrelated host",
                    false,
                    "nope",
                ),
                /cannot send work across execution environments/,
            );
        }
    }
});

test("a private stopped disposable restore reopens with the same Computer identity and untouched routine", async () => {
    await app.close();
    const restored = join(root, "restore-target");

    cpSync(backup, restored, { recursive: true });
    app = await open(restored);
    assert.equal(app.sessionTools.mainBotSession(), mainSessionId);
    assert.equal(app.onHost(mainSessionId), false);
    assert.deepEqual(await app.schedules.list(mainSessionId), [routine]);
    assert.ok(JSON.stringify(await app.transcripts.allEntries(mainSessionId, true)).includes(note));
    assert.ok(existsSync(join(folder, "from-owner")), "workspace input survives restore");
});

test("cutover refuses a claimed file already bound to another bot; rejected markers never retire it", async () => {
    await app.close();
    const collision = join(root, "bound-profile-data");

    writeFileSync(
        agentFile,
        "---\nname: Work Fixture\ndelegates: [Other Bot]\ntools: [read]\n---\nOriginal instructions.\n",
    );
    app = await open(collision);
    const original = app.bots.list().find(({ bot }) => bot.name === "Work Fixture");

    assert.ok(original);
    await app.close();
    profile();
    await assert.rejects(open(collision, windowEnd()), /already bound to another bot/);

    for (const claim of [true, false]) {
        writeFileSync(
            agentFile,
            `---\nname: Noid\nmain: ${claim}\ndelegates: []\nnoidFolder: ${folder}\n---\nDo not replace the ordinary binding.\n`,
        );
        app = await open(collision);
        const id: ConversationId = original.conversationId;

        assert.deepEqual(app.sessionMeta(id)?.bot, original.bot);
        assert.notEqual(app.sessionMeta(id)?.archived, true);
        assert.equal((await app.agentState(id))?.instructions, "Original instructions.");
        const view = await app.toolPolicies.view(owner(app), id, id);

        assert.deepEqual(view.delegationReadiness?.delegates, ["other bot"]);
        assert.ok((await app.toolPolicies.allows(id, context))("bot_delegate"));
        assert.equal(app.onHost(app.sessionTools.mainBotSession()!), false);
        await app.close();
    }
});

test("explicit cutover refuses two main claims and does not fall back past an invalid om.md", async () => {
    await app.close();
    const duplicate = join(root, "duplicate-main");

    cpSync(backup, duplicate, { recursive: true });
    now = start;
    profile();
    profile({ file: omFile });

    try {
        await assert.rejects(open(duplicate, windowEnd()), /om\.md and noid\.md.*main: true/);
        profile({ file: omFile, marked: false });
        await assert.rejects(open(duplicate, windowEnd()), /om\.md must.*main: true/);
    } finally {
        rmSync(omFile);
    }
});

test("Om keeps its original Host bot and stored instructions when adopting an empty om.md", async () => {
    const renamed = join(root, "renamed-main");

    cpSync(backup, renamed, { recursive: true });
    now = start;
    profile({ name: "Noid", instructions: "" });
    app = await open(renamed, windowEnd());
    const stored = (await app.agentState(mainSessionId))?.instructions;
    const roster = app.bots.list({ archived: true }).map(({ conversationId }) => conversationId);

    assert.ok(stored);
    assert.equal(app.sessionMeta(mainSessionId)?.bot?.file, agentFile);
    assert.equal(liveHostDevelopment(app, mainSessionId), true);

    renameSync(agentFile, omFile);
    const canonical = {
        file: omFile,
        path: join(root, "ignored-legacy-folder"),
        local: `nadi:\n  noidFolder: ${folder}\n`,
    };

    profile({ ...canonical, marked: false, instructions: "" });
    await app.bots.syncAgentFiles();
    assert.equal(liveHostDevelopment(app, mainSessionId), false);
    assert.ok(!app.bots.agentFiles().some(({ path }) => path === omFile));
    assert.deepEqual(
        app.bots.list({ archived: true }).map(({ conversationId }) => conversationId),
        roster,
    );
    await app.close();

    profile({ ...canonical, instructions: "" });
    app = await open(renamed);
    const bot = app.sessionMeta(mainSessionId)?.bot;

    assert.equal(bot?.file, omFile);
    assert.equal(bot.name, "Om");
    assert.deepEqual(
        app.bots.list({ archived: true }).map(({ conversationId }) => conversationId),
        roster,
    );
    assert.equal(liveHostDevelopment(app, mainSessionId), true);
    assert.equal(app.bots.boundAgentFile(bot)?.path, omFile);
    assert.equal((await app.toolPolicies.view(owner(app), mainSessionId)).instructions, stored);
    await app.bots.reload(owner(app), mainSessionId);
    assert.equal((await app.agentState(mainSessionId))?.instructions, stored);

    const instructions = "New instructions from om.md.";

    profile({ ...canonical, instructions });
    await app.bots.syncAgentFiles();
    assert.equal((await app.agentState(mainSessionId))?.instructions, instructions);
    profile({ ...canonical, instructions: "" });
    await app.bots.syncAgentFiles();
    assert.equal((await app.agentState(mainSessionId))?.instructions, instructions);

    renameSync(omFile, agentFile);
    profile({ name: "Noid", marked: false, instructions: "" });
    await app.bots.syncAgentFiles();
    assert.ok(!app.bots.agentFiles().some(({ path }) => path === agentFile));

    profile({ instructions: "" });
    await app.bots.syncAgentFiles();
    // A vanished canonical file cannot automatically transfer the binding to an old fallback.
    assert.equal(app.sessionMeta(mainSessionId)?.bot?.file, omFile);
    assert.equal(liveHostDevelopment(app, mainSessionId), false);
    assert.deepEqual(
        (await app.toolPolicies.view(owner(app), mainSessionId)).delegation.recipients,
        [],
    );
    renameSync(agentFile, omFile);
    profile({ ...canonical, instructions: "" });
    await app.bots.syncAgentFiles();
    assert.deepEqual(
        app.bots.list({ archived: true }).map(({ conversationId }) => conversationId),
        roster,
    );
    assert.equal(liveHostDevelopment(app, mainSessionId), true);
    await app.bots.reload(owner(app), mainSessionId);
    assert.equal((await app.agentState(mainSessionId))?.instructions, instructions);
});

test("Om rebinds its Host workspace when the old folder is renamed and om.md points to the new canonical folder", async () => {
    await app.close();
    const movedData = join(root, "moved-workspace-data");
    const oldFolder = join(root, "main-bot-workspace-rename-src");
    const newFolder = join(root, "om-workspace-rename-dst");

    if (existsSync(agentFile)) {
        rmSync(agentFile);
    }

    mkdirSync(oldFolder, { recursive: true });
    writeFileSync(join(oldFolder, "keep.txt"), "kept\n");
    cpSync(backup, movedData, { recursive: true });
    now = start;
    profile({ file: omFile, path: oldFolder, instructions: "" });
    app = await open(movedData, windowEnd());
    assert.equal(app.cwdOf(mainSessionId), oldFolder);
    assert.equal(liveHostDevelopment(app, mainSessionId), true);
    await app.close();

    // While the old folder still exists, pointing om.md elsewhere must not silently rebind.
    mkdirSync(newFolder, { recursive: true });
    profile({ file: omFile, path: newFolder, instructions: "" });
    app = await open(movedData);
    assert.equal(app.cwdOf(mainSessionId), oldFolder);
    assert.equal(liveHostDevelopment(app, mainSessionId), false);
    await app.close();

    // Once the old folder is renamed to the new path, sync rebinds cwd and workspacePath cleanly.
    rmSync(newFolder, { recursive: true, force: true });
    renameSync(oldFolder, newFolder);
    app = await open(movedData);
    assert.equal(app.cwdOf(mainSessionId), newFolder);
    assert.equal(app.sessionMeta(mainSessionId)?.bot?.workspacePath, newFolder);
    assert.equal((await app.agentState(mainSessionId))?.cwd, newFolder);
    assert.equal(liveHostDevelopment(app, mainSessionId), true);
    assert.ok(existsSync(join(newFolder, "keep.txt")));
});

test("Host→Docker setup return falls back to /home/nadi/bots/om when /nadi is unavailable", async (t) => {
    await app.close();
    rmSync(omFile, { force: true });
    rmSync(agentFile, { force: true });

    let managedReady = true;
    const probedFolders: (string | undefined)[] = [];

    t.mock.method(Computer.prototype, "linuxEngineReachable", async () => true);
    t.mock.method(Computer.prototype, "managedWorkspaceReady", async (folder?: string) => {
        probedFolders.push(folder);

        return managedReady;
    });

    const dir = join(root, "setup-return-fallback");
    const first = await open(dir);
    const omId = first.bots.list().find(({ bot }) => bot.main === true)!.conversationId;

    assert.equal(first.cwdOf(omId), "/nadi/bots/om");
    await requestSetupOmPlacement(first, omId, "host");
    await first.close();

    const onHost = await open(dir);

    assert.equal(onHost.onHost(omId), true);
    assert.equal(onHost.sessionMeta(omId)?.bot?.setupPlacement?.computerCwd, "/nadi/bots/om");
    managedReady = false;
    probedFolders.length = 0;
    await requestSetupOmPlacement(onHost, omId, "docker");
    await onHost.close();

    const returned = await open(dir);

    t.after(() => returned.close());
    assert.ok(
        probedFolders.includes("/nadi/bots/om"),
        `expected managedWorkspaceReady('/nadi/bots/om'), got: ${JSON.stringify(probedFolders)}`,
    );
    assert.equal(returned.onHost(omId), false);
    assert.equal(returned.cwdOf(omId), "/home/nadi/bots/om");
    assert.equal(
        returned.sessionMeta(omId)?.bot?.setupPlacement?.computerCwd,
        "/home/nadi/bots/om",
    );
});
