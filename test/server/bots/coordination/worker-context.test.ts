import {
    cleanUp,
    context,
    home,
    lastText,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    AgentDoc,
    type ConversationId,
    LiveDoc,
    type SubmissionId,
    type Tx,
} from "@earendil-works/pi-durable";
import { inputsEligible } from "../../../../src/server/nadi/bots/coordination/worker-admission.ts";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { COMPUTER_HOME } from "../../../../src/server/nadi/computer/computer.ts";
import { BotPoliciesDoc, SessionsDoc, SubagentsDoc } from "../../../../src/server/storage/docs.ts";
import { GroupsDoc } from "../../../../src/server/nadi/bots/coordination/groups.ts";
import { startProfileSession } from "../../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import {
    resolveSamskaraTarget,
    samskaraInjectionAllowed,
    samskaraOptedOut,
    samskaraTurnEligibility,
    workerNativeAccess,
} from "../../../../src/server/nadi/context/samskara-context.ts";
import {
    sessionPlacement,
    workerIn,
    workerMayWrite,
    workerMemory,
    workerOf,
} from "../../../../src/server/nadi/bots/coordination/worker-context.ts";

const quick = { action: "start", mode: "quick" };
const spawn = (agent: string) => [
    "team",
    { ...quick, name: agent, agent, message: "worker hello" },
];
const probe = (name: string): Parameters<typeof fauxToolCall> => [
    "team",
    { ...quick, name, agent: "target-host", message: "probe memory" },
];
const self = (name: string, memory?: string): Parameters<typeof fauxToolCall> => [
    "team",
    { ...quick, name, agent: "self", message: "worker hello", ...(memory && { memory }) },
];
const calls = new Map<string, Parameters<typeof fauxToolCall>>([
    ["spawn probe", probe("probe")],
    ["spawn probe-ext", probe("probe-ext")],
    ["spawn probe-follow", probe("probe-follow")],
    ["group helper", probe("probe-group")],
    ["send probe-follow", ["team", { action: "send", to: "probe-follow", message: "probe late" }]],
    ["spawn self-reader", self("self-reader")],
    ["spawn self-writer", self("self-writer", "write")],
    ["save self lesson", ["memory", { action: "add", text: "Self workers test first." }]],
    ["spawn target-host", spawn("target-host") as Parameters<typeof fauxToolCall>],
    ["spawn target-computer", spawn("target-computer") as Parameters<typeof fauxToolCall>],
    ["spawn target-reviewer", spawn("target-reviewer") as Parameters<typeof fauxToolCall>],
    ["save lesson", ["memory", { action: "add", text: "Workers build with make." }]],
]);
const probes: {
    id: ConversationId;
    canRead: boolean;
    canWrite: boolean;
    target: boolean;
    profile: string | undefined;
    native: Awaited<ReturnType<typeof workerNativeAccess>>;
}[] = [];

/** From inside a worker's live turn: what Samskara admits for it right now. */
async function probeRunning(): Promise<void> {
    const { namedChildren, selfWorkers } = app.workerBindings();

    for (const key of Object.keys({ ...namedChildren, ...selfWorkers })) {
        const id = Number(key) as unknown as ConversationId;
        const run = (await app.harness.snapshot(LiveDoc, id, context))?.run;

        if (run !== undefined) {
            const access = await samskaraTurnEligibility(app, id, run.taskId, "generation");
            const target = await resolveSamskaraTarget(app, id, run.taskId);

            probes.push({
                id,
                canRead: access.canRead,
                canWrite: access.canWriteProfile,
                target: target !== undefined,
                profile: target?.profile,
                native: await workerNativeAccess(app, id, context),
            });
        }
    }
}

const model = scriptedModel(async (request) => {
    const { role, text } = lastText(request as never);

    if (role === "user" && text.endsWith("probe late")) {
        // The turn that sent it ends first: its provenance decides, not whichever parent run is live.
        await until(async () => !(await running(callerComputer)), "the sender's turn ended");
        await probeRunning();

        return fauxAssistantMessage([fauxText("probed")]);
    }

    if (
        role === "user" &&
        (text.endsWith("probe memory") ||
            text.includes("\nprobe memory\n</linked-session-message>"))
    ) {
        await probeRunning();

        return fauxAssistantMessage([fauxText("probed")]);
    }

    // Outside input reaches the model wrapped: match the instruction at its end, or a Group's mention.
    const asked = (key: string) => text.endsWith(key) || text.includes(`@caller-computer ${key}`);
    const call = role === "user" ? [...calls].find(([key]) => asked(key))?.[1] : undefined;

    return call === undefined
        ? fauxAssistantMessage([fauxText("done")])
        : fauxAssistantMessage([fauxToolCall(...call)], { stopReason: "toolUse" });
});
const open = () => openApp(model, join(root, "worker-context-data"), undefined, { mainBot: true });
let app = await open();
const agents = join(home, ".agents", "agents");
const hostHome = join(work, "target-host-home");
const computerHome = join(home, "Nadi", "computer", "bots", "target-computer");

app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
mkdirSync(agents, { recursive: true });
mkdirSync(hostHome, { recursive: true });
mkdirSync(computerHome, { recursive: true });
writeFileSync(join(hostHome, "AGENTS.md"), "HOST_PROFILE_RULES\n");
writeFileSync(join(computerHome, "AGENTS.md"), "COMPUTER_PROFILE_RULES\n");
after(async () => {
    await app.close();
    cleanUp();
});

/** An agent file's bot: Host with a folder, Computer without one. */
async function bot(name: string, front: string): Promise<ConversationId> {
    const path = join(agents, `${name}.md`);

    writeFileSync(path, `---\nname: ${name}\n${front}\n---\n${name} instructions.\n`);
    await app.bots.syncAgentFiles();

    return app.bots.list({ archived: true }).find(({ bot }) => bot.file === path)!.conversationId;
}

const tools = "tools: [read, memory, team]";
const callerHost = await bot("caller-host", `noidFolder: ${work}\n${tools}`);
const callerComputer = await bot("caller-computer", tools);

await bot("target-host", `noidFolder: ${hostHome}\ntools: [read, memory]`);
await bot("target-computer", "tools: [read, memory]");
await bot(
    "target-reviewer",
    `noidFolder: ${hostHome}\ntools: [read, memory]\nnadi: {memoryInjection: false}`,
);

async function send(id: ConversationId, text: string, webhook = false) {
    const { submissionId } = await app.commands.submit(
        id,
        owner(app),
        { text, requestId: (webhook ? "hook-" : "") + crypto.randomUUID() },
        webhook ? "webhook Fixture" : undefined,
    );

    await (await app.harness.submission(submissionId, context))!.wait(context);

    return (await (await app.conversation(id)).context(context)).messages;
}

const running = async (id: ConversationId) =>
    (await app.harness.snapshot(LiveDoc, id, context))?.run !== undefined;
const lastProbe = (id: ConversationId) => probes.findLast((each) => each.id === id);

function checkProbe(id: ConversationId, profile?: string, write = false) {
    const read = profile !== undefined;

    assert.deepEqual(lastProbe(id), {
        id,
        canRead: read,
        canWrite: write,
        target: read,
        profile,
        native: { read, inject: read, write },
    });
}

async function worker(caller: ConversationId, agent: string): Promise<ConversationId> {
    await send(caller, `spawn ${agent}`);

    return (await app.harness.snapshot(SubagentsDoc, caller, context))!.agents[agent]!
        .conversationId as ConversationId;
}

async function sections(id: ConversationId): Promise<Record<string, string>> {
    const messages = await send(id, "hello");

    return Object.assign(
        {},
        ...messages.filter((message) => message.role === "system").map((each) => each.sections),
    );
}

async function memoryResult(id: ConversationId, ask = "save lesson"): Promise<string> {
    await send(id, ask);
    const entries = await app.transcripts.allEntries(id, true);
    const found = entries.findLast(
        (entry) => entry.kind === "toolResult" && entry.name === "memory",
    );

    return found?.kind === "toolResult" ? found.text : "";
}

async function rebind(child: ConversationId, change: Record<string, unknown>) {
    await app.harness.commit(async (tx) => {
        const named = (await tx.doc(BotPoliciesDoc)).namedChildren![String(child)]!;

        Object.assign(named, change);

        for (const [key, value] of Object.entries(change)) {
            if (value === undefined) {
                delete (named as Record<string, unknown>)[key];
            }
        }
    }, context);
}

test("memory modes: read by default, write only for self, and a worker's subagents inherit its binding", () => {
    assert.equal(workerMemory(undefined, false), "read");
    assert.equal(workerMemory("none", false), "none");
    assert.equal(workerMemory("write", true), "write");
    assert.throws(() => workerMemory("write", false), /only for your own profile/);
    assert.equal(workerMayWrite({ memory: "write" }), false);
    assert.equal(workerMayWrite({ memory: "write", self: true }), true);
    assert.equal(workerMayWrite({ memory: "read", self: true }), false);

    const parents = new Map([[3, 2]]);
    const links = { parentOf: (id: ConversationId) => parents.get(Number(id)) as never };
    const child = { bot: "b", cwd: "/w", tools: [], memory: "read" as const };

    assert.equal(workerIn({ namedChildren: { 2: child } }, links, 3 as never)?.id, 2);
    assert.equal(
        workerIn(
            { selfWorkers: { 2: { bot: "b", memory: "read", self: true } } },
            links,
            3 as never,
        )?.child.self,
        true,
    );
    // A child bound before worker memory existed keeps its earlier behaviour.
    const legacy = { 2: { ...child, memory: undefined } };

    assert.equal(workerIn({ namedChildren: legacy }, links, 3 as never), undefined);
});

test("placement: kept at or inside its folder, inherited by subagents and forks, absent on older rows", () => {
    const rows = {
        1: { cwd: "/srv/p", createdAt: 0, updatedAt: 0 },
        2: {
            cwd: "/srv/p",
            createdAt: 0,
            updatedAt: 0,
            placement: { env: "computer" as const, folder: "/srv/p" },
        },
        4: { cwd: "/srv/p", createdAt: 0, updatedAt: 0, forkedFrom: { id: 2 } },
    };
    const parents = new Map([[3, 2]]);
    const links = { parentOf: (id: ConversationId) => parents.get(Number(id)) as never };

    assert.equal(sessionPlacement(rows, links, 1 as never, "/srv/p"), undefined);
    assert.equal(sessionPlacement(rows, links, 2 as never, "/srv/p/sub"), "computer");
    assert.equal(sessionPlacement(rows, links, 3 as never, "/srv/p"), "computer");
    assert.equal(sessionPlacement(rows, links, 4 as never, "/srv/p"), "computer");
    // Moved elsewhere: placement by path again.
    assert.equal(sessionPlacement(rows, links, 2 as never, "/srv/other"), undefined);
});

/** The Computer's home through this machine's copy of it: enough to read context files there. */
function mirroredComputerEnv(cwd: string): ExecutionEnv {
    const mirror = join(home, "Nadi", "computer");
    const local = (path: string) =>
        path === COMPUTER_HOME || path.startsWith(`${COMPUTER_HOME}/`)
            ? mirror + path.slice(COMPUTER_HOME.length)
            : path;
    const remote = (path: string) =>
        path.startsWith(mirror) ? COMPUTER_HOME + path.slice(mirror.length) : path;
    const env = new NodeExecutionEnv({ cwd: local(cwd) });

    return new Proxy(env, {
        get(target, key) {
            const value = Reflect.get(target, key, target) as unknown;

            if (key === "cwd" || typeof value !== "function") {
                return key === "cwd" ? cwd : value;
            }

            return async (...args: unknown[]) => {
                const result = (await (value as (...each: unknown[]) => unknown).apply(
                    target,
                    args.map((arg) => (typeof arg === "string" ? local(arg) : arg)),
                )) as { ok?: boolean; value?: unknown };

                return result?.ok === true && typeof result.value === "string"
                    ? { ...result, value: remote(result.value) }
                    : result;
            };
        },
    });
}

test("borrowed profiles across the four Host/Computer pairings get their workspace AGENTS.md at prompt time only", async (t) => {
    const pairs = [
        [callerHost, "target-host", undefined, /HOST_PROFILE_RULES/],
        [callerHost, "target-computer", /COMPUTER_PROFILE_RULES/, undefined],
        [callerComputer, "target-host", /HOST_PROFILE_RULES/, undefined],
        [callerComputer, "target-computer", undefined, /COMPUTER_PROFILE_RULES/],
    ] as const;

    t.mock.method(app.computer, "env", mirroredComputerEnv);

    for (const [caller, agent, notes, project] of pairs) {
        const child = await worker(caller, agent);
        const label = `${caller === callerHost ? "Host" : "Computer"} → ${agent}`;
        const state = await app.harness.snapshot(AgentDoc, child, context);
        const prompt = await sections(child);

        assert.equal(workerOf(app, child)?.child.memory, "read", label);
        assert.equal(app.onHost(child), app.onHost(caller), label);
        assert.doesNotMatch(state?.instructions ?? "", /PROFILE_RULES/, label);

        if (notes === undefined) {
            assert.equal(prompt.worker_workspace, undefined, label);
        } else {
            assert.match(prompt.worker_workspace ?? "", notes, label);
        }

        if (project !== undefined) {
            assert.match(prompt.project_context ?? "", project, label);
            assert.equal(prompt.project_context?.split("PROFILE_RULES").length, 2, label);
        }

        assert.equal(samskaraInjectionAllowed(app, child), true, label);
    }
});

test("a worker in its caller's repository subfolder reads the repository root's AGENTS.md", async () => {
    const repo = join(root, "worker-context-repo");
    const sub = join(repo, "sub");

    mkdirSync(sub, { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "AGENTS.md"), "REPO_ROOT_RULES\n");
    const { id: there } = await startProfileSession(app, owner(app), callerHost, "repo-sub", {
        folder: sub,
    });
    const child = await worker(there, "target-computer");

    assert.equal(app.cwdOf(child), sub);
    assert.match((await sections(child)).project_context ?? "", /REPO_ROOT_RULES/);
});

test("worker memory follows incognito, auto-inject-off profiles, none, read, and self write on both surfaces", async () => {
    const reviewer = await worker(callerHost, "target-reviewer");

    assert.equal(samskaraInjectionAllowed(app, reviewer), false, "Reviewer-like profile");

    const { id: incognito } = await startProfileSession(app, owner(app), callerHost, "incog", {
        samskaraOff: true,
    });
    const hidden = await worker(incognito, "target-host");

    assert.equal(samskaraInjectionAllowed(app, hidden), false, "incognito root");
    assert.equal(samskaraOptedOut(app, hidden), true, "incognito root");
    assert.match(await memoryResult(hidden), /Memory is off for this worker/, "incognito root");

    const child = await worker(callerHost, "target-computer");

    assert.match(await memoryResult(child), /can read memory but not change it/);
    assert.equal(samskaraInjectionAllowed(app, child), true);

    await rebind(child, { memory: "none" });
    assert.match(await memoryResult(child), /Memory is off for this worker/);
    assert.equal(samskaraInjectionAllowed(app, child), false);
    assert.equal(samskaraOptedOut(app, child), true);

    // `write` without `self` (never created so) is still refused.
    await rebind(child, { memory: "write" });
    assert.match(await memoryResult(child), /can read memory but not change it/);

    await rebind(child, { memory: "write", self: true });
    assert.match(await memoryResult(child), /^Saved \[/);
    // Its prompt has the lesson while it reads memory, and loses it once memory is off.
    assert.match((await sections(child)).memory ?? "", /Workers build with make/);
    await rebind(child, { memory: "none", self: undefined });
    assert.doesNotMatch((await sections(child)).memory ?? "", /Workers build with make/);
    // A profile that injects no memory gets no lessons in its prompt, and may still only read.
    assert.doesNotMatch((await sections(reviewer)).memory ?? "", /Workers build with make/);
    assert.match(await memoryResult(reviewer), /can read memory but not change it/);

    // A child bound before worker memory existed keeps its earlier behaviour.
    await rebind(child, { memory: undefined, self: undefined });
    assert.equal(workerOf(app, child), undefined);
    assert.equal(samskaraInjectionAllowed(app, child), false);
    assert.equal(samskaraOptedOut(app, child), false);
    assert.doesNotMatch(await memoryResult(child), /worker/);
    // Rendered earlier, now cleared: no workspace notes for an unbound child.
    assert.equal((await sections(child)).worker_workspace ?? undefined, undefined);
});

test("Samskara admits a worker's live turn: borrowed reads only, self+write writes, a webhook's worker never reads", async () => {
    // Work its caller sent it: an internal input, read-only.
    const child = await worker(callerHost, "probe");

    await until(async () => lastProbe(child) !== undefined, "the worker ran");
    checkProbe(child, "target-host");
    // The owner writing to it directly still cannot write a borrowed profile's memory.
    await send(child, "probe memory");
    checkProbe(child, "target-host");
    await rebind(child, { memory: "write", self: true });
    await send(child, "probe memory");
    checkProbe(child, "target-host", true);
    await rebind(child, { memory: "none", self: undefined });
    await send(child, "probe memory");
    checkProbe(child);

    // Spawned by a webhook turn (a Host caller may not spawn there at all; a Computer one may): never reads,
    // not even after that turn ends.
    await send(callerComputer, "spawn probe-ext", true);
    const outside = (await app.harness.snapshot(SubagentsDoc, callerComputer, context))!.agents[
        "probe-ext"
    ]!.conversationId as ConversationId;

    await until(async () => lastProbe(outside) !== undefined, "the webhook's worker ran");
    assert.equal(workerOf(app, outside)?.child.spawnInputs?.length, 1);
    checkProbe(outside);
    await send(outside, "probe memory");
    checkProbe(outside);
});

test("a self worker is bound by its real spawn: it reads by default, and writes only when asked", async () => {
    const reader = await worker(callerHost, "self-reader");
    const writer = await worker(callerHost, "self-writer");

    assert.equal(workerOf(app, reader)?.child.memory, "read");
    assert.equal(workerOf(app, writer)?.child.self, true);
    assert.equal(app.workerBindings().namedChildren?.[String(writer)], undefined, "no named child");
    assert.match(
        await memoryResult(reader, "save self lesson"),
        /can read memory but not change it/,
    );
    assert.match(await memoryResult(writer, "save self lesson"), /^Saved \[/);
});

test("follow-up work keeps the provenance of the turn that sent it, after that turn ends", async () => {
    const child = await worker(callerComputer, "probe-follow");

    await until(async () => lastProbe(child) !== undefined, "the worker ran");
    assert.equal(lastProbe(child)?.canRead, true);
    await send(callerComputer, "send probe-follow", true);
    await until(async () => probes.filter(({ id }) => id === child).length === 2, "follow-up ran");
    checkProbe(child);
    // The owner's own next message to it is the owner's again.
    await send(child, "probe memory");
    assert.equal(lastProbe(child)?.canRead, true);
});

async function linked(lead: ConversationId, memory?: string, agent = "self", webhook = false) {
    const title = `linked-${calls.size}`;

    calls.set(title, [
        "team",
        {
            action: "start",
            mode: "session",
            ...(memory === undefined ? {} : { agent, memory }),
            title,
            message: "probe memory",
        },
    ]);
    await until(async () => !(await running(lead)), "lead finished prior reports");
    await send(lead, title, webhook);
    const row = Object.entries(app.sessionCatalogue()).find(([, meta]) => meta.title === title);

    assert.equal(row?.[1].linkedFrom?.id, Number(lead), title);
    const id = Number(row![0]) as ConversationId;

    await until(
        async () => (memory === undefined || lastProbe(id) !== undefined) && !(await running(id)),
        title,
    );

    return id;
}

test("linked self reads its lead profile; only write on a direct owner turn changes lessons", async () => {
    const reader = await linked(callerHost, "read");

    checkProbe(reader, "caller-host");
    assert.equal(samskaraInjectionAllowed(app, reader), true);
    assert.match(await memoryResult(reader), /can read memory but not change it/);
    const writer = await linked(callerHost, "write");

    checkProbe(writer, "caller-host");
    await send(writer, "probe memory");
    checkProbe(writer, "caller-host", true);
    calls.set("linked save", ["memory", { action: "add", text: "Linked workers run tests." }]);
    assert.match(await memoryResult(writer, "linked save"), /^Saved \[/);
    assert.match((await sections(reader)).memory ?? "", /Linked workers run tests/);
});

test("linked workers reject incognito leads, invited sessions and external spawns or follow-ups", async () => {
    const { id } = await startProfileSession(app, owner(app), callerHost, "hidden-link", {
        samskaraOff: true,
    });

    checkProbe(await linked(id, "read"));
    const outside = await linked(callerComputer, "write", "self", true);

    checkProbe(outside);
    await send(outside, "probe memory");
    checkProbe(outside);
    const child = await linked(callerComputer, "write");

    checkProbe(child, "caller-computer");
    const to = await app.linkedSessions.addressOf(callerComputer, child);

    calls.set("relay linked", ["team", { action: "send", to, message: "probe memory" }]);
    await until(async () => !(await running(callerComputer)), "initial report settled");
    await send(callerComputer, "relay linked", true);
    await until(async () => probes.filter((p) => p.id === child).length === 2, "external relay");
    checkProbe(child);
    await send(child, "probe memory");
    checkProbe(child, "caller-computer", true);
    app.config.addInvite("worker-invite", {
        createdBy: owner(app).id,
        expiresAt: app.now() + 60_000,
        role: "guest",
        session: String(child),
    });
    await send(child, "probe memory");
    checkProbe(child);
    assert.equal(samskaraOptedOut(app, child), true);
});

test("a named quick helper under a bare linked session reads unless the lead is incognito", async () => {
    const { id: hidden } = await startProfileSession(app, owner(app), callerHost, "hidden-bare", {
        samskaraOff: true,
    });

    for (const lead of [callerHost, hidden]) {
        const bare = await linked(lead);

        assert.equal(workerOf(app, bare), undefined);
        const child = await worker(bare, "probe");

        await until(async () => lastProbe(child) !== undefined, "bare session's helper ran");
        checkProbe(child, lead === callerHost ? "target-host" : undefined);
    }
});

test("a named quick helper cannot escape a linked worker's memory or spawn restrictions", async () => {
    for (const [mode, external] of [
        ["read", false],
        ["none", false],
        ["read", true],
    ] as const) {
        const parent = await linked(callerComputer, mode, "self", external);
        const allowed = mode === "read" && !external;

        checkProbe(parent, allowed ? "caller-computer" : undefined);
        const child = await worker(parent, "probe");

        await until(async () => lastProbe(child) !== undefined, "linked helper ran");
        checkProbe(child, allowed ? "target-host" : undefined);
    }
});

test("a Group's helper never gets private memory", async () => {
    const main = app.bots.list().find(({ bot }) => bot.main)!.bot.id;
    const member = app.bots.of(callerComputer)!.id;
    const group = await app.groups.create(owner(app), { name: "Helpers", members: [member, main] });

    await app.groups.send(owner(app), group.id, { text: "@caller-computer group helper" });
    await until(
        async () => !(await app.groups.get(owner(app), group.id)).answering,
        "the room answered",
    );
    const room = (await app.harness.snapshot(GroupsDoc, context))!.groups[group.id]!.rooms![
        member
    ]!;
    const child = (await app.harness.snapshot(SubagentsDoc, room as never, context))!.agents[
        "probe-group"
    ]!.conversationId as ConversationId;

    await until(async () => lastProbe(child) !== undefined, "the helper ran");
    // Group rooms cannot start sessions directly. Exercise the stored edge against the real room.
    const session = await linked(callerComputer, "write");

    checkProbe(session, "caller-computer");
    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(session)]!.linkedFrom = { id: Number(room) };
    }, context);
    await send(session, "probe memory");
    checkProbe(session);
    assert.ok(workerOf(app, child) !== undefined, "a worker");
    checkProbe(child);
    assert.deepEqual(await workerNativeAccess(app, child, context), {
        read: false,
        inject: false,
        write: false,
    });
});

test("a linked named worker reads its own profile across restart but never writes", async () => {
    const child = await linked(callerHost, "read", "target-host");

    checkProbe(child, "target-host");
    await app.close();
    app = await open();
    probes.length = 0;
    await send(child, "probe memory");
    checkProbe(child, "target-host");
    await rebind(child, { memory: "write" });
    assert.match(await memoryResult(child), /can read memory but not change it/);
});

test("a worker's input is followed to the run that sent it: held resends too; sent-form ids and outside runs are not", async () => {
    const requests: Record<number, string> = {
        1: "p:owner:direct",
        2: "p:owner:subagent-10",
        3: "p:owner:subagent-10~1~2",
        4: "p:owner:subagent-forged",
        5: "p:owner:subagent-11",
        6: "p:owner:subagent-reports:7",
    };
    const tasks: Record<number, object> = {
        10: { dispatch: [1] },
        11: { dispatch: [1], dispatchExternal: true },
    };
    const tx = {
        submission: async (id: number) => ({ requestId: requests[id] }),
        task: async (id: number) => ({ input: tasks[id] }),
    } as unknown as Tx;
    const eligible = (input: number) =>
        inputsEligible(tx, [input as unknown as SubmissionId], "owner");

    assert.deepEqual(await Promise.all([1, 2, 3, 4, 5, 6].map(eligible)), [
        true,
        true,
        true,
        false,
        false,
        true,
    ]);
});
