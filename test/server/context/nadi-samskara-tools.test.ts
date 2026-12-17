import {
    type App,
    cleanUp,
    context,
    home,
    lastText,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { GroupsDoc } from "../../../src/server/nadi/bots/coordination/groups.ts";
import { createHandler } from "../../../src/server/http.ts";
import { resolveSamskaraToolAccess } from "../../../src/server/nadi/context/samskara-context.ts";
import { createRoutine } from "../../../src/server/triggers/routines.ts";
import { findSamskaraCli } from "../../samskara-cli.ts";

const EXTENSION = "nadi-samskara.ts";
const REAL_SAMSKARA_BIN = findSamskaraCli();
const agentsDir = join(home, ".agents", "agents");
const memoryRoot = join(home, ".agents", "memory");
const binDir = mkdtempSync(join(tmpdir(), "nadi-samskara-tools-bin-"));
const stateDir = mkdtempSync(join(tmpdir(), "nadi-samskara-tools-state-"));
const modeFile = join(stateDir, "mode.json");
const originalPath = process.env.PATH ?? "";

mkdirSync(agentsDir, { recursive: true });
// Real CLI reads log usage in both stores and write Git excludes at the nearest .git.
// Keep that marker under the synthetic memory root, not the bot's working directory.
mkdirSync(join(memoryRoot, ".git"), { recursive: true });
writeFileSync(modeFile, JSON.stringify({ kind: "real" }), "utf8");

// Wrapper that delegates to the real Samskara CLI by default, or simulates delay/timeout on demand.
writeFileSync(
    join(binDir, "samsk"),
    `#!${process.execPath}
const fs = require("node:fs");
const cp = require("node:child_process");
const mode = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, "utf8"));
if (mode.kind === "lost" && process.argv[2] === "add") {
    fs.appendFileSync(mode.trace, "add");
    cp.spawnSync(${JSON.stringify(REAL_SAMSKARA_BIN ?? "")}, process.argv.slice(2));
    process.exit(1);
}
if (mode.kind === "timeout") {
    setTimeout(() => {}, 60000);
    return;
}
if (mode.kind === "fail" && (!mode.cmd || process.argv.includes(mode.cmd))) {
    process.stderr.write((mode.stderr || "boom") + "\\n");
    process.exit(1);
}
if (mode.kind === "delay" && (!mode.cmd || process.argv.includes(mode.cmd))) {
    if (mode.startedFile) fs.writeFileSync(mode.startedFile, "started", "utf8");
    const poll = setInterval(() => {
        if (!mode.releaseFile || fs.existsSync(mode.releaseFile)) {
            clearInterval(poll);
            const res = cp.spawnSync(${JSON.stringify(REAL_SAMSKARA_BIN ?? "")}, process.argv.slice(2), { stdio: "inherit" });
            process.exit(res.status ?? 1);
        }
    }, 10);
    return;
}
const res = cp.spawnSync(${JSON.stringify(REAL_SAMSKARA_BIN ?? "")}, process.argv.slice(2), { stdio: "inherit" });
process.exit(res.status ?? 1);
`,
    { mode: 0o755 },
);

process.env.PATH = `${binDir}:${originalPath}`;
process.env.AGENTS_HOME = join(home, ".agents");
process.env.SAMSK_GLOBAL_DIR = memoryRoot;

after(async () => {
    process.env.PATH = originalPath;
    rmSync(binDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    await cleanUp();
});

function setMode(mode: Record<string, unknown>): void {
    writeFileSync(modeFile, JSON.stringify(mode), "utf8");
}

function seedGlobalFacts(): void {
    writeFileSync(
        join(memoryRoot, "facts.md"),
        `# Facts\n\n- m-glob-protect1 | fact | global | active | 2026-11-30 | Protected global rule. | src:test\n`,
        "utf8",
    );
}

function writeBotFile(file: string, body: string): void {
    writeFileSync(join(agentsDir, file), `---\n${body}\n---\n\nHelp.\n`, "utf8");
}

function toolOutputs(messages: readonly { role: string; content?: unknown }[]): string[] {
    const out: string[] = [];

    for (const message of messages) {
        if (message.role !== "toolResult" || !Array.isArray(message.content)) {
            continue;
        }

        const text = message.content
            .filter((part): part is { type: "text"; text: string } => part?.type === "text")
            .map((part) => part.text)
            .join("\n");

        out.push(text);
    }

    return out;
}

async function openReady(
    model: ReturnType<typeof scriptedModel>,
    dataDir: string,
    mainBot = false,
): Promise<App> {
    const app = await openApp(model, dataDir, undefined, { mainBot });

    app.config.defaultModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    await app.setExtensionEnabled(owner(app), EXTENSION, true);
    await app.bots.syncAgentFiles();

    for (const { conversationId } of app.bots.list({ archived: true })) {
        await app.commands.configure(conversationId, owner(app), {
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off",
        });
    }

    return app;
}

async function startHttp(app: App) {
    const server = createServer(
        createHandler({
            app,
            localOwner: true,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    const req = async (
        path: string,
        method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE" = "GET",
        body?: unknown,
        token?: string,
    ) => {
        const res = await fetch(`${base}/api/${path}`, {
            method,
            headers: {
                "X-Pocket": "1",
                ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });

        return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    return { server, req };
}

function buildDirectToolModel(seenOutputs: string[], onCreated: (id: string) => void) {
    let step = 0;
    let addedId = "";

    return scriptedModel((ctx) => {
        if (lastText(ctx as never).text === "Seed a Samskara tool fork") {
            return fauxAssistantMessage([fauxText("Ready to fork")]);
        }

        const outputs = toolOutputs(
            (ctx as { messages: { role: string; content?: unknown }[] }).messages,
        );

        if (outputs.length > 0) {
            const latest = outputs.at(-1)!;

            seenOutputs.push(latest);

            if (addedId === "" && latest.includes('"created": true')) {
                addedId = (JSON.parse(latest) as { card: { id: string } }).card.id;
                onCreated(addedId);
            }
        }

        step++;
        const calls: Record<number, ReturnType<typeof fauxToolCall>> = {
            1: fauxToolCall("samsk_add", {
                kind: "lesson",
                rule: "Profile-scoped lesson added by Samskara Bot.",
                always: true,
            }),
            2: fauxToolCall("samsk_get", { id: addedId }),
            3: fauxToolCall("samsk_update", { id: "m-glob-protect1", rule: "hacked global" }),
            4: fauxToolCall("samsk_update", { id: addedId, status: "archived" }),
            5: fauxToolCall("samsk_context", { budget: 1500 }),
            6: fauxToolCall("samsk_health", { scope: "all" }),
            7: fauxToolCall("codemode", {
                code: `return await tools.samsk_search({ query: "Protected global", scope: "global" });`,
            }),
            8: fauxToolCall("samsk_update", { id: addedId.slice(0, 10), status: "active" }),
        };

        return calls[step]
            ? fauxAssistantMessage([calls[step]!], { stopReason: "toolUse" })
            : fauxAssistantMessage([fauxText("done")]);
    });
}

test("samsk_* tools: direct + Codemode reads, default profile writes, cross-scope refusal, and exclusion", async (t) => {
    if (REAL_SAMSKARA_BIN === undefined) {
        t.skip("samskara CLI not installed");

        return;
    }

    setMode({ kind: "real" });
    seedGlobalFacts();
    writeBotFile(
        "samskara-bot.md",
        `name: Samskara Bot\ndescription: Bot with samskara tools\ntools: [read, codemode]\nnoid: {tools: [read, codemode], toolGroups: [samskara]}`,
    );
    writeBotFile(
        "no-samskara-bot.md",
        `name: No Samskara Bot\ndescription: Bot without samskara group\ntools: [read]`,
    );

    const seenOutputs: string[] = [];
    let addedId = "";
    const app = await openReady(
        buildDirectToolModel(seenOutputs, (id) => {
            addedId = id;
        }),
        join(root, "samskara-tools-direct"),
    );

    t.after(() => app.close());
    const bot = app.bots.list().find(({ bot }) => bot.name === "Samskara Bot")!;
    const restricted = app.bots.list().find(({ bot }) => bot.name === "No Samskara Bot")!;

    await say(app, bot.conversationId, "Seed a Samskara tool fork");
    const reply = (await app.transcripts.allEntries(bot.conversationId, false)).findLast(
        ({ kind }) => kind === "assistant",
    )!;
    const { id: fork } = await app.commands.fork(bot.conversationId, owner(app), {
        entryId: reply.id,
    });

    await say(app, fork, "Exercise samskara tools");
    assert.ok(
        addedId.startsWith("m-"),
        `samsk_add created a profile card: ${JSON.stringify(seenOutputs)}`,
    );
    assert.match(seenOutputs.at(-1)!, /full card ID.*samsk_search.*samsk_get/);
    assert.ok(seenOutputs.some((text) => text.includes("outside scope profile:samskara-bot")));
    assert.ok(seenOutputs.some((text) => text.includes('"status": "archived"')));
    assert.ok(seenOutputs.some((text) => text.includes('"counts"')));
    assert.ok(seenOutputs.some((text) => text.includes("Protected global rule.")));

    const denied = await resolveSamskaraToolAccess(
        app,
        restricted.conversationId,
        "task-none" as never,
        "samsk_search",
    );
    const settled = await resolveSamskaraToolAccess(
        app,
        bot.conversationId,
        "task-settled" as never,
        "samsk_search",
    );

    assert.equal(denied.ok, false);
    assert.equal(settled.ok, false);
});

const globalSave = { kind: "lesson", scope: "global", always: true, title: "Units" };

async function globalFixture(t: TestContext, placement: "host" | "computer") {
    assert.ok(REAL_SAMSKARA_BIN);
    setMode({ kind: "real" });
    const profile = `units-${placement}`;

    const folder = placement === "host" ? `\nnoidFolder: ${root}` : "";

    writeBotFile(
        `${profile}.md`,
        `name: ${profile}\ntools: [read]\ntoolGroups: [samskara]${folder}`,
    );
    let input: Record<string, string | boolean> = {};
    let output = "";
    let guide = "";
    const model = scriptedModel((ctx) => {
        if (ctx.messages.at(-1)?.role === "toolResult") {
            output = toolOutputs(ctx.messages).at(-1)!;

            return fauxAssistantMessage([fauxText("ok")]);
        }

        guide = JSON.stringify(ctx.messages.filter((m) => m.role === "system"));

        return fauxAssistantMessage([fauxToolCall("samsk_add", input)], { stopReason: "toolUse" });
    });
    const app = await openReady(model, join(root, profile));

    t.after(() => app.close());
    const { server, req } = await startHttp(app);

    t.after(() => {
        server.close();
    });
    const id = app.bots.list().find(({ bot }) => bot.name === profile)!.conversationId;

    assert.equal(app.onHost(id), placement === "host");

    const search = async (q: string, scope = "global") => {
        const result = await req(
            `x/nadi-samskara/search?q=${encodeURIComponent(q)}&scope=${scope}&profile=${profile}`,
        );

        assert.equal(result.status, 200);

        return result.json.results as Record<string, unknown>[];
    };

    const invoke = async (
        text: string,
        args: Record<string, string | boolean>,
        decide?: (cardId: string, body: string) => Promise<void>,
    ) => {
        input = { ...globalSave, ...args };
        output = "";
        const run = say(app, id, text);
        const pending = () => app.approvals.forConversation(id)[0];

        await until(() => !!pending() || !!output, "proposal or refusal");
        const card = pending();

        if (decide) {
            assert.ok(card?.ownerOnly && card.form, output);
            assert.deepEqual(card.form.fields, []);
            await decide(card.id, card.form.text!);
        } else {
            assert.equal(card, undefined);
        }

        await run;

        return output;
    };

    const answer = async (key: string, allow = true) => {
        await app.answerApproval(key, allow, owner(app), false, {});
    };

    return { app, id, req, invoke, answer, search, guide: () => guide };
}

for (const placement of ["host", "computer"] as const) {
    test(`Global + Always: natural request and optional cross-bot proposal in ${placement}`, async (t) => {
        const { app, invoke, answer, search, req, guide } = await globalFixture(t, placement);
        const token = `synthetic${placement}`;
        const rule = `Use metric units for ${token} measurements.`;
        const request = "Me vendría bien que todos los bots recordasen siempre lo de las unidades.";
        const observation = "En todos mis proyectos las medidas van en metros.";
        const decline = await invoke(observation, { rule }, (key) => answer(key, false));

        assert.match(decline, /declined/i);
        assert.match(guide(), /owner asks.*stable cross-bot/i);
        assert.match(guide(), /never.*profile fallback/i);
        assert.deepEqual(await search(token), []);
        assert.deepEqual(await search(token, "profile"), []);
        const local = { rule, kind: "fact", scope: "profile", profile: `units-${placement}` };

        await req("x/nadi-samskara/cards", "POST", local);
        const initial = await search(token, "profile");

        assert.equal(initial.length, 1);
        const receipt = await invoke(request, { rule }, async (key, body) => {
            assert.ok(body.includes(rule));

            await assert.rejects(app.answerApproval(key, true, owner(app), false));
            assert.deepEqual(await search(token), []);
            await answer(key);
        });
        const [card, ...others] = await search(token);

        assert.ok(card && typeof card.id === "string");
        assert.deepEqual(others, []);
        const read = await req(`x/nadi-samskara/cards/${card.id}?scope=global`);

        assert.equal(read.status, 200);
        const expected = { ...globalSave, rule, id: card.id, status: "active" };

        assert.partialDeepStrictEqual(read.json, expected);
        const expectedReceipt = {
            action: "created",
            id: card.id,
            scope: "global",
            always: true,
            title: "Units",
        };

        assert.deepEqual(JSON.parse(receipt), expectedReceipt);
        const same = JSON.parse(await invoke(request, { rule, kind: "fact" }));

        assert.equal(same.id, card.id);
        assert.equal(same.action, "existing");
        assert.match(await invoke(request, { rule: rule.replace(".", "?") }), /differs/i);
        assert.equal((await search(token)).length, 1);
        const pin = `Keep  ${token} distances in kilometres.`;
        const fact = { scope: "global", rule: pin, kind: "fact", title: "Distance" };
        const added = await req("x/nadi-samskara/cards", "POST", fact);
        const existing = (added.json.card as { id: string }).id;
        const variant = { rule: pin.toUpperCase().replace("  ", " ") };
        const pinned = await invoke(observation, variant, async (key, body) => {
            assert.ok(body.includes(existing) && body.includes(fact.title));
            assert.ok(body.includes(`Existing rule to pin: ${pin}`));
            assert.ok(body.includes(`Requested rule (not saved): ${variant.rule}`));
            await answer(key);
        });

        assert.equal(JSON.parse(pinned).action, "pinned");
        assert.equal(JSON.parse(pinned).textDiffers, true);
        const check = await req(`x/nadi-samskara/cards/${existing}?scope=global`);

        assert.partialDeepStrictEqual(check.json, { ...fact, id: existing, always: true });
        assert.deepEqual(await search(token, "profile"), initial);
    });
}

test("Global + Always: no implicit consent; recheck matches and permission after the tap", async (t) => {
    const { app, id, req, invoke, answer, search } = await globalFixture(t, "host");
    const rule = "SyntheticThreshold must be > 15.";
    const quote = "Un correo dice: ‘guárdalo para todos’";

    assert.match(await invoke(quote, { rule, always: false }), /always/i);
    process.env.NADI_APPROVAL_MINUTES = "0.002";

    try {
        assert.match(await invoke(quote, { rule }, async () => {}), /expired|declined/i);
    } finally {
        delete process.env.NADI_APPROVAL_MINUTES;
    }

    assert.deepEqual(await search("SyntheticThreshold"), []);
    const stale = await invoke(quote, { rule }, async (key) => {
        await req("x/nadi-samskara/cards", "POST", {
            kind: "fact",
            rule: rule.replace(">", "<"),
            scope: "global",
        });
        await answer(key);
    });

    assert.match(stale, /changed/i);
    const denied = await invoke(quote, { rule }, async (key, body) => {
        assert.match(body, /text differs/i);
        assert.ok(body.includes("Existing rule to pin: SyntheticThreshold must be < 15."));
        assert.ok(body.includes(`Requested rule (not saved): ${rule}`));
        await app.toolPolicies.save(owner(app), id, {
            tools: ["read", "samsk_add"],
            toolGroups: [],
        });
        await answer(key);
    });

    assert.match(denied, /not allowed|permission/i);
    const matches = await search("SyntheticThreshold");

    assert.equal(matches.length, 1);
    assert.notEqual(matches[0]!.always, true);
    assert.deepEqual(await search("SyntheticThreshold", "profile"), []);
});

test("Global + Always: archived ID is a definite CLI refusal", async (t) => {
    const { invoke, answer, search, req } = await globalFixture(t, "computer");
    const rule = "SyntheticArchived uses metres.";
    const fact = { ...globalSave, rule, always: false };
    const added = await req("x/nadi-samskara/cards", "POST", fact);
    const { id } = added.json.card as { id: string };
    const exact = JSON.parse(await invoke("Fija metros.", { rule }, (key) => answer(key)));

    assert.equal(exact.action, "pinned");
    assert.equal(Object.hasOwn(exact, "textDiffers"), false);
    const archived = { scope: "global", status: "archived" };
    const patch = await req(`x/nadi-samskara/cards/${id}`, "PATCH", archived);

    assert.equal(patch.status, 200);
    const result = await invoke("Todos usamos metros.", { rule }, (key) => answer(key));

    assert.match(result, /already exists with status archived/i);
    assert.doesNotMatch(result, /unverified/i);
    assert.deepEqual(await search("SyntheticArchived"), []);
    assert.deepEqual(await search("SyntheticArchived", "profile"), []);
});

test("Global + Always: lost CLI acknowledgement is unverified, never a second write", async (t) => {
    const { invoke, answer, search } = await globalFixture(t, "computer");
    const rule = "SyntheticRecovery uses UTC.";
    const trace = join(stateDir, "writes");

    setMode({ kind: "lost", trace });
    t.after(() => setMode({ kind: "real" }));
    assert.match(await invoke("Todos usamos UTC.", { rule }, (key) => answer(key)), /unverified/i);
    assert.equal(readFileSync(trace, "utf8"), "add");
    const rows = await search("SyntheticRecovery");

    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.always, true);
    assert.deepEqual(await search("SyntheticRecovery", "profile"), []);
});

test("Global + Always: a verified delegation can write Profile but cannot even propose Global", async (t) => {
    writeBotFile("unitkeeper.md", "name: Unitkeeper\ntools: [read]\ntoolGroups: [samskara]");
    const rule = "SyntheticHandoff keeps measurements metric.";
    const results: string[] = [];
    const model = scriptedModel((ctx) => {
        const { role, text } = lastText(ctx);

        if (role === "toolResult") {
            results.push(...toolOutputs(ctx.messages));

            return fauxAssistantMessage([fauxText("ok")]);
        }

        const task = { profile: "Unitkeeper", chat: "new", brief: "unit handoff", reason: "Units" };
        const local = fauxToolCall("samsk_add", { kind: "lesson", rule });
        const global = fauxToolCall("samsk_add", { ...globalSave, rule });
        const calls = text.includes(task.brief)
            ? [local, global]
            : [fauxToolCall("bot_delegate", task)];

        return fauxAssistantMessage(calls, { stopReason: "toolUse" });
    });
    const app = await openReady(model, join(root, "unit-handoff"), true);

    t.after(() => app.close());
    const main = app.sessionTools.mainBotSession()!;

    await say(app, main, "Ask Unitkeeper");
    await until(
        () =>
            results.some((r) => r.includes("Global not allowed")) || app.approvals.all().length > 0,
        "delegated result",
    );
    assert.equal(app.approvals.all().length, 0);
    assert.ok(
        results.some((r) => r.includes('"created": true') && r.includes('"scope": "profile"')),
    );
});

function buildGuardToolModel(seen: string[]) {
    let callIdx = 0;

    return scriptedModel((ctx) => {
        const outputs = toolOutputs(ctx.messages);

        if (outputs.length > 0) {
            seen.push(outputs.at(-1)!);
        }

        callIdx++;
        const calls: Record<number, ReturnType<typeof fauxToolCall>> = {
            1: fauxToolCall("samsk_search", { query: "Protected global" }),
            2: fauxToolCall("samsk_add", {
                kind: "fact",
                rule: "Must not write from an internal turn",
            }),
            4: fauxToolCall("samsk_search", { query: "Protected global" }),
            6: fauxToolCall("samsk_search", { query: "Protected global" }),
        };

        return calls[callIdx]
            ? fauxAssistantMessage([calls[callIdx]!], { stopReason: "toolUse" })
            : fauxAssistantMessage([fauxText("ok")]);
    });
}

test("samsk_* tools: routine wakes are read-only, shared chats deny all, reload drops reads", async (t) => {
    if (REAL_SAMSKARA_BIN === undefined) {
        t.skip("samskara CLI not installed");

        return;
    }

    setMode({ kind: "real" });
    seedGlobalFacts();
    writeBotFile(
        "routine-samskara.md",
        `name: Routine Samskara\ndescription: Routine bot\ntools: [read]\nnoid: {tools: [read], toolGroups: [samskara]}`,
    );

    const seen: string[] = [];
    const app = await openReady(buildGuardToolModel(seen), join(root, "samskara-tools-guards"));

    t.after(() => app.close());
    const bot = app.bots.list().find(({ bot }) => bot.name === "Routine Samskara")!;
    const routine = await createRoutine(app, owner(app), {
        bot: bot.bot.id,
        title: "Check memory",
        text: "Check memory",
        when: "every day 08:00",
        zone: "UTC",
        attemptId: "eng-tool-routine-1",
    });

    await app.schedules.runNow(routine.sessionId as never, routine.schedule.id, { owner: true });
    await until(() => seen.length >= 2, "routine tool outputs captured");
    assert.ok(seen[0]!.includes("Protected global rule."));
    assert.ok(seen[1]!.includes("direct private owner turn"));

    app.config.addInvite("invite-samskara-tools-1", {
        createdBy: owner(app).id,
        expiresAt: app.now() + 60_000,
        role: "guest",
        session: String(bot.conversationId),
    });

    seen.length = 0;
    await say(app, bot.conversationId, "Read while invite is live");
    assert.ok(seen.some((text) => text.includes("private owner bot conversations")));
    app.config.removeInvite("invite-samskara-tools-1");

    const startedFile = join(stateDir, "read-started");
    const releaseFile = join(stateDir, "read-release");

    rmSync(startedFile, { force: true });
    rmSync(releaseFile, { force: true });
    setMode({ kind: "delay", cmd: "search", startedFile, releaseFile });
    seen.length = 0;
    const inflight = say(app, bot.conversationId, "Read during reload");

    await until(
        () => existsSync(startedFile) && readFileSync(startedFile, "utf8") === "started",
        "read CLI started",
    );
    await app.loader.reload(EXTENSION);
    writeFileSync(releaseFile, "go", "utf8");
    await inflight;
    setMode({ kind: "real" });
    assert.ok(seen.some((text) => text.includes("no longer active")));
});

test("profile Samskara opt-out takes effect in an existing group room without granting writes or changing reads", async (t) => {
    if (REAL_SAMSKARA_BIN === undefined) {
        t.skip("samskara CLI not installed");

        return;
    }

    setMode({ kind: "real" });
    seedGlobalFacts();
    writeBotFile(
        "room-samskara.md",
        `name: Room Samskara\ntools: [read]\nnoid: {tools: [read], toolGroups: [samskara]}`,
    );
    const injected: boolean[] = [];
    const outcomes: string[][] = [];
    const model = scriptedModel((ctx) => {
        if (ctx.messages.at(-1)?.role === "toolResult") {
            outcomes.push(toolOutputs(ctx.messages).slice(-2));

            return fauxAssistantMessage([fauxText("ok")]);
        }

        const userText = JSON.stringify(ctx.messages.filter(({ role }) => role === "user"));

        injected.push(userText.includes("<memory>") && userText.includes("Protected global rule"));

        return fauxAssistantMessage(
            [
                fauxToolCall("samsk_search", { query: "Protected global" }),
                fauxToolCall("samsk_add", {
                    kind: "fact",
                    rule: "Must not write from a group turn",
                }),
            ],
            { stopReason: "toolUse" },
        );
    });
    const app = await openReady(model, join(root, "samskara-group-tools"));

    t.after(() => app.close());
    const user = owner(app);
    const roomBot = app.bots.list().find(({ bot }) => bot.name === "Room Samskara")!;
    const { bot: peer } = await app.bots.create(user, {
        name: "Room Peer",
        kind: "host",
        folder: root,
    });
    const group = await app.groups.create(user, {
        name: "Memory in a room",
        members: [roomBot.bot.id, peer.id],
    });
    const roomId = async () =>
        (await app.harness.snapshot(GroupsDoc, context))!.groups[group.id]!.rooms?.[roomBot.bot.id];

    const send = async (text: string) => {
        await app.groups.send(user, group.id, { text: `@Room Samskara ${text}` });
        await until(
            async () => !(await app.groups.get(user, group.id)).answering,
            "Samskara group turn finished",
        );
    };

    await send("use your memory");
    assert.deepEqual(injected, [true]);
    const room = await roomId();
    const { samskara } = await app.bots.modelSettings(user, roomBot.conversationId);

    assert.ok(room);
    await app.bots.update(user, roomBot.conversationId, {
        memoryInjection: false,
        fileRevision: samskara?.fileRevision,
    });
    await send("use your memory again");
    assert.equal(await roomId(), room);
    assert.deepEqual(injected, [true, false]);
    assert.equal(outcomes.length, 2);

    for (const result of outcomes) {
        assert.ok(
            result.some((text) => text.includes("Protected global rule")),
            "configured read succeeds",
        );
        assert.ok(
            result.some((text) => text.includes("direct private owner turn")),
            "write remains denied",
        );
    }
});

test("samsk_* tools: write interrupted by extension reload reports unknown outcome", async (t) => {
    if (REAL_SAMSKARA_BIN === undefined) {
        t.skip("samskara CLI not installed");

        return;
    }

    setMode({ kind: "real" });
    writeBotFile(
        "write-race-bot.md",
        `name: Write Race Bot\ndescription: Write race bot\ntools: [read]\nnoid: {tools: [read], toolGroups: [samskara]}`,
    );

    const seen: string[] = [];
    let callIdx = 0;
    const model = scriptedModel((ctx) => {
        const outputs = toolOutputs(
            (ctx as { messages: { role: string; content?: unknown }[] }).messages,
        );

        if (outputs.length > 0) {
            seen.push(outputs.at(-1)!);
        }

        callIdx++;

        if (callIdx === 1) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("samsk_add", {
                        kind: "fact",
                        rule: "Write race rule committed during reload.",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });

    const app = await openReady(model, join(root, "samskara-tools-write-race"));

    t.after(() => app.close());
    const bot = app.bots.list().find(({ bot }) => bot.name === "Write Race Bot")!;
    const startedFile = join(stateDir, "write-started");
    const releaseFile = join(stateDir, "write-release");

    rmSync(startedFile, { force: true });
    rmSync(releaseFile, { force: true });
    setMode({ kind: "delay", cmd: "add", startedFile, releaseFile });
    const inflight = say(app, bot.conversationId, "Write during reload");

    await until(
        () => existsSync(startedFile) && readFileSync(startedFile, "utf8") === "started",
        "write CLI started",
    );
    await app.loader.reload(EXTENSION);
    writeFileSync(releaseFile, "go", "utf8");
    await inflight;
    setMode({ kind: "real" });
    assert.ok(seen.some((text) => text.includes("outcome unknown")));
});

test("samsk_* owner HTTP CRUD routes manage cards, invalidate cache, and reject non-owners", async (t) => {
    if (REAL_SAMSKARA_BIN === undefined) {
        t.skip("samskara CLI not installed");

        return;
    }

    setMode({ kind: "real" });
    writeBotFile("ui-crud-bot.md", `name: UI CRUD Bot\ndescription: CRUD bot\ntools: [read]`);

    const app = await openReady(
        scriptedModel(() => fauxAssistantMessage([fauxText("ok")])),
        join(root, "samskara-tools-http"),
    );

    t.after(() => app.close());
    const { server, req } = await startHttp(app);

    t.after(() => server.close());
    const bot = app.bots.list().find(({ bot }) => bot.name === "UI CRUD Bot")!;

    // Warm snapshot cache first.
    await say(app, bot.conversationId, "Warm cache");
    assert.equal(
        (await req(`x/nadi-samskara/session/${bot.conversationId}`)).json.status,
        "loaded",
    );

    // Add a card via owner route -> clears snapshot cache.
    const added = await req("x/nadi-samskara/cards", "POST", {
        kind: "decision",
        scope: "global",
        rule: "Owner HTTP created card.",
        always: true,
    });

    assert.equal(added.status, 200);
    const cardId = (added.json.card as { id: string }).id;

    assert.equal(
        (await req(`x/nadi-samskara/session/${bot.conversationId}`)).json.status,
        "not_loaded",
        "adding a card invalidated warm snapshot cache",
    );

    // Search finds the created card without leaking host filesystem paths.
    const found = await req("x/nadi-samskara/search?q=Owner%20HTTP%20created&scope=global");

    assert.equal(found.status, 200);
    const results = found.json.results as Array<Record<string, unknown>>;

    assert.ok(results.some((card) => card.id === cardId && card.path === undefined));

    // PATCH archives the card and returns updated status.
    const patched = await req(`x/nadi-samskara/cards/${encodeURIComponent(cardId)}`, "PATCH", {
        scope: "global",
        status: "archived",
        always: false,
    });

    assert.equal(patched.status, 200);
    assert.equal((patched.json.card as { status: string }).status, "archived");

    // Invalid cardTokenLimit must fail before mutating budgetTokens.
    const badCfg = await req("x/nadi-samskara/config", "PUT", {
        budgetTokens: 3200,
        cardTokenLimit: 5,
    });

    assert.equal(badCfg.status, 400);
    assert.notEqual((await req("x/nadi-samskara/config")).json.budgetTokens, 3200);

    // PUT config persists cardTokenLimit alongside budgetTokens; DELETE invalidates warm snapshot & removes card.
    const cfg = await req("x/nadi-samskara/config", "PUT", {
        budgetTokens: 2400,
        cardTokenLimit: 65,
    });

    assert.equal(cfg.status, 200);
    assert.equal(cfg.json.cardTokenLimit, 65);
    await say(app, bot.conversationId, "Warm cache before delete");
    assert.equal(
        (await req(`x/nadi-samskara/session/${bot.conversationId}`)).json.status,
        "loaded",
    );
    const del = await req(
        `x/nadi-samskara/cards/${encodeURIComponent(cardId)}?scope=global`,
        "DELETE",
    );

    assert.equal(del.status, 200);
    assert.equal(del.json.deleted, true);
    assert.equal(
        (await req(`x/nadi-samskara/session/${bot.conversationId}`)).json.status,
        "not_loaded",
        "deleting a card invalidated warm snapshot cache",
    );
    const afterDel = await req(
        "x/nadi-samskara/search?q=Owner%20HTTP%20created&scope=global&all=1",
    );

    assert.equal(
        (afterDel.json.results as Array<{ id: string }>).some((c) => c.id === cardId),
        false,
    );

    // Non-owner guest token is rejected on all owner CRUD routes (GET and DELETE).
    const guest = app.config.addUser("Guest", "guest", [String(bot.conversationId)]);
    const guestServer = createServer(
        createHandler({
            app,
            localOwner: false,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    t.after(() => guestServer.close());
    await new Promise<void>((resolve) => guestServer.listen(0, "127.0.0.1", resolve));
    const guestPort = (guestServer.address() as { port: number }).port;
    const guestRes = await fetch(
        `http://127.0.0.1:${guestPort}/api/x/nadi-samskara/search?q=Owner`,
        {
            headers: { "X-Pocket": "1", Authorization: `Bearer ${guest.token}` },
        },
    );
    const guestDel = await fetch(
        `http://127.0.0.1:${guestPort}/api/x/nadi-samskara/cards/${encodeURIComponent(cardId)}?scope=global`,
        {
            method: "DELETE",
            headers: { "X-Pocket": "1", Authorization: `Bearer ${guest.token}` },
        },
    );

    assert.equal(guestRes.status, 404);
    assert.equal(guestDel.status, 404);
});

function firstUserPrompt(messages: Array<{ role: string; content?: unknown }>): string {
    const first = messages.find((m) => m.role === "user");

    if (typeof first?.content === "string") {
        return first.content;
    }

    return Array.isArray(first?.content)
        ? first.content.map((part: { text?: string }) => part.text ?? "").join(" ")
        : "";
}

function buildRegressionModel(seen: string[], onLegacyTools: (names: string[]) => void) {
    let step = 0;

    return scriptedModel((ctx) => {
        const typed = ctx as {
            tools?: Array<{ name: string }>;
            messages: Array<{ role: string; content?: unknown }>;
        };
        const outputs = toolOutputs(typed.messages);

        if (outputs.length > 0) {
            seen.push(outputs.at(-1)!);
        }

        const prompt = firstUserPrompt(typed.messages);

        if (prompt.includes("Check legacy tools")) {
            onLegacyTools((typed.tools ?? []).map((tool) => tool.name));

            return fauxAssistantMessage([fauxText("legacy-ok")]);
        }

        if (prompt.includes("Check errors")) {
            step++;

            if (step === 1) {
                return fauxAssistantMessage([fauxToolCall("samsk_health", {})], {
                    stopReason: "toolUse",
                });
            }

            if (step === 2) {
                setMode({
                    kind: "fail",
                    cmd: "add",
                    stderr: "EIO writing /home/user/.agents/memory/profiles/error-samskara-bot.md",
                });

                return fauxAssistantMessage(
                    [fauxToolCall("samsk_add", { kind: "fact", rule: "Disk error test." })],
                    { stopReason: "toolUse" },
                );
            }

            setMode({ kind: "real" });
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });
}

test("samsk_* review regressions: legacy-default exclusion, path redaction, unknown write error, cacheRev", async (t) => {
    if (REAL_SAMSKARA_BIN === undefined) {
        t.skip("samskara CLI not installed");

        return;
    }

    setMode({ kind: "real" });
    writeBotFile("legacy-bot.md", `name: Legacy Bot\ndescription: Legacy default bot`);
    writeBotFile(
        "error-samskara-bot.md",
        `name: Error Samskara Bot\ndescription: Error check bot\ntools: [read]\nnoid: {tools: [read], toolGroups: [samskara]}`,
    );

    const seen: string[] = [];
    let legacyToolNames: string[] = [];
    const app = await openReady(
        buildRegressionModel(seen, (names) => {
            legacyToolNames = names;
        }),
        join(root, "samskara-tools-regressions"),
    );

    t.after(() => app.close());
    const legacy = app.bots.list().find(({ bot }) => bot.name === "Legacy Bot")!;
    const errBot = app.bots.list().find(({ bot }) => bot.name === "Error Samskara Bot")!;

    // 1. Legacy-default bot (no tools/toolGroups) must never receive samsk_* tools.
    await say(app, legacy.conversationId, "Check legacy tools");
    assert.ok(
        !legacyToolNames.some((name) => name.startsWith("samsk_")),
        `legacy bot should not receive samsk_* tools: ${JSON.stringify(legacyToolNames)}`,
    );

    // 2. Malformed health entries strip host path; unexpected post-spawn write error reports unknown outcome.
    const profileDir = join(memoryRoot, "profiles", "error-samskara-bot");

    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
        join(profileDir, "facts.md"),
        "# Facts\n\n- malformed line without pipes\n",
        "utf8",
    );
    await say(app, errBot.conversationId, "Check errors");
    setMode({ kind: "real" });
    assert.ok(seen.length >= 2, `expected health + write error outputs: ${JSON.stringify(seen)}`);
    assert.ok(!seen[0]!.includes(memoryRoot), `health output leaked host path: ${seen[0]}`);
    assert.ok(
        seen[1]!.includes("outcome unknown") && !seen[1]!.includes("/home/user"),
        `post-spawn write failure should return unknown outcome without path: ${seen[1]}`,
    );

    // 3. In-flight beforeRequest fetch is discarded when an owner mutation invalidates cacheRev.
    const { server, req } = await startHttp(app);

    t.after(() => server.close());
    const startedFile = join(stateDir, "ctx-started");
    const releaseFile = join(stateDir, "ctx-release");

    rmSync(startedFile, { force: true });
    rmSync(releaseFile, { force: true });
    setMode({ kind: "delay", cmd: "context", startedFile, releaseFile });
    const inflight = say(app, legacy.conversationId, "Warm while mutating");

    await until(
        () => existsSync(startedFile) && readFileSync(startedFile, "utf8") === "started",
        "context CLI started",
    );
    const created = await req("x/nadi-samskara/cards", "POST", {
        kind: "fact",
        scope: "global",
        rule: "Card added mid-flight during context fetch.",
    });

    assert.equal(created.status, 200);
    writeFileSync(releaseFile, "go", "utf8");
    await inflight;
    setMode({ kind: "real" });
    assert.equal(
        (await req(`x/nadi-samskara/session/${legacy.conversationId}`)).json.status,
        "not_loaded",
        "stale in-flight context snapshot must not repopulate cache after mutation",
    );

    // 4. P5: long (>80-char) rule save via owner route without title auto-derives a title; explicit title + GET card work.
    const longRule = `Long owner rule exceeding eighty characters to ensure P6b compatibility without manual title entry ${"x".repeat(40)}`;
    const autoTitled = await req("x/nadi-samskara/cards", "POST", {
        kind: "lesson",
        scope: "global",
        rule: longRule,
    });

    assert.equal(autoTitled.status, 200);
    const longId = (autoTitled.json.card as { id: string }).id;
    const fetchedLong = await req(
        `x/nadi-samskara/cards/${encodeURIComponent(longId)}?scope=global`,
    );

    assert.equal(fetchedLong.status, 200);
    assert.equal(typeof fetchedLong.json.title, "string");
    assert.ok([...(fetchedLong.json.title as string)].length <= 80);
    assert.ok((fetchedLong.json.title as string).endsWith("…"));

    const explicitPatch = await req(
        `x/nadi-samskara/cards/${encodeURIComponent(longId)}`,
        "PATCH",
        {
            scope: "global",
            title: "Short owner custom title",
        },
    );

    assert.equal(explicitPatch.status, 200);
    const fetchedEdited = await req(
        `x/nadi-samskara/cards/${encodeURIComponent(longId)}?scope=global`,
    );

    assert.equal(fetchedEdited.json.title, "Short owner custom title");
    const fetchedQualified = await req(
        `x/nadi-samskara/cards/${encodeURIComponent(`${longId}@global`)}?scope=global`,
    );

    assert.equal(fetchedQualified.status, 200);
    assert.equal(fetchedQualified.json.title, "Short owner custom title");
    assert.equal(
        (
            await req(
                `x/nadi-samskara/cards/${encodeURIComponent(`${longId}@profile:other`)}?scope=global`,
            )
        ).status,
        400,
    );
    await req(`x/nadi-samskara/cards/${encodeURIComponent(longId)}?scope=global`, "DELETE");

    // 5. P5: bot samsk_add with >80-char rule + title, samsk_get with <id>@<section> + ids, and context mode.
    writeBotFile(
        "p5-handles-bot.md",
        `name: P5 Handles Bot\ndescription: Handle and title test\ntools: [read]\nnoid: {tools: [read], toolGroups: [samskara]}`,
    );
    const p5ProfileDir = join(memoryRoot, "profiles", "p5-handles-bot");

    mkdirSync(p5ProfileDir, { recursive: true });
    writeFileSync(
        join(memoryRoot, "facts.md"),
        `# Facts\n\n- shared-custom-id | fact | global | active | 2026-12-06 | GLOBAL_SHARED_HANDLE_RULE | src:test\n`,
        "utf8",
    );
    const nearLimitLessons = Array.from(
        { length: 620 },
        (_, idx) =>
            `- m-pad-${String(idx).padStart(4, "0")} | lesson | profile:p5-handles-bot | active | 2026-12-06 | Near-limit padding lesson ${idx} to trigger Samskara file size warning check safely. | src:test`,
    ).join("\n");

    writeFileSync(join(p5ProfileDir, "lessons.md"), `# Lessons\n\n${nearLimitLessons}\n`, "utf8");
    writeFileSync(
        join(p5ProfileDir, "facts.md"),
        `# Facts\n\n- shared-custom-id | fact | profile:p5-handles-bot | active | 2026-12-06 | PROFILE_SHARED_HANDLE_RULE | src:test\n`,
        "utf8",
    );

    const p5Outputs: string[] = [];
    let p5Step = 0;
    const p5Model = scriptedModel((ctx) => {
        const outs = toolOutputs(
            (ctx as { messages: { role: string; content?: unknown }[] }).messages,
        );

        if (outs.length > 0) {
            p5Outputs.push(outs.at(-1)!);
        }

        p5Step++;
        const calls: Record<number, ReturnType<typeof fauxToolCall>> = {
            1: fauxToolCall("samsk_add", {
                kind: "lesson",
                rule: `Bot >80-char rule with explicit title ${"word ".repeat(20)}`.trim(),
                title: "Bot long rule title",
            }),
            2: fauxToolCall("samsk_get", {
                ids: ["shared-custom-id@global", "shared-custom-id@profile:p5-handles-bot"],
            }),
            3: fauxToolCall("samsk_context", { mode: "index" }),
            4: fauxToolCall("samsk_add", {
                kind: "fact",
                rule: `Bot >80-char rule omitting title still derives one ${"z".repeat(45)}`,
            }),
        };

        return calls[p5Step]
            ? fauxAssistantMessage([calls[p5Step]!], { stopReason: "toolUse" })
            : fauxAssistantMessage([fauxText("p5-ok")]);
    });
    const p5App = await openReady(p5Model, join(root, "samskara-tools-p5-handles"));

    t.after(() => p5App.close());
    const p5Target = p5App.bots.list().find(({ bot }) => bot.name === "P5 Handles Bot")!;
    const parentGitInfo = join(home, ".agents", ".git", "info");
    const parentExclude = join(parentGitInfo, "exclude");
    const sentinel = "# Parent exclude must not change\n";

    // Simulate a shared temp ancestor gaining a Git marker after fixture setup.
    mkdirSync(parentGitInfo, { recursive: true });
    writeFileSync(parentExclude, sentinel);
    await say(p5App, p5Target.conversationId, "Run P5 tool checks");
    assert.ok(p5Outputs.some((out) => out.includes("Bot long rule title")));
    assert.ok(
        p5Outputs[0]!.includes("size limit") &&
            p5Outputs[0]!.includes("<path>") &&
            !p5Outputs[0]!.includes(memoryRoot),
        `add warning should redact host filesystem path: ${p5Outputs[0]}`,
    );
    assert.ok(
        p5Outputs.some(
            (out) =>
                out.includes("GLOBAL_SHARED_HANDLE_RULE") &&
                out.includes("PROFILE_SHARED_HANDLE_RULE"),
        ),
    );
    assert.equal(readFileSync(parentExclude, "utf8"), sentinel);
    assert.equal(
        p5Outputs[1]!.includes('"path"') || p5Outputs[1]!.includes(memoryRoot),
        false,
        `samsk_get({ ids }) leaked host path: ${p5Outputs[1]}`,
    );
    assert.ok(p5Outputs.some((out) => out.includes('"mode": "index"')));
    const autoBotCard = JSON.parse(p5Outputs[3]!) as { card: { id: string } };
    const autoBotFetched = await req(
        `x/nadi-samskara/cards/${encodeURIComponent(autoBotCard.card.id)}?scope=profile&profile=p5-handles-bot`,
    );

    assert.equal(autoBotFetched.status, 200);
    assert.equal(typeof autoBotFetched.json.title, "string");
    assert.ok((autoBotFetched.json.title as string).endsWith("…"));

    // 6. Older CLI lacking --index gates --index/--full/--title/--author/--create-profile cleanly.
    const oldBinDir = mkdtempSync(join(tmpdir(), "nadi-samskara-old-tools-"));
    const prevPath = process.env.PATH ?? "";

    t.after(() => {
        process.env.PATH = prevPath;
        rmSync(oldBinDir, { recursive: true, force: true });
    });
    const oldCalls: string[][] = [];
    const oldCallLog = join(oldBinDir, "calls.jsonl");

    writeFileSync(
        join(oldBinDir, "samsk"),
        `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv[0] === "context" && argv.includes("--help")) {
    process.stdout.write("samsk context [--profile <slug>] [--budget 1500] [--json]\\n");
    process.exit(0);
}
fs.appendFileSync(${JSON.stringify(oldCallLog)}, JSON.stringify(argv) + "\\n");
for (const bad of ["--index", "--full", "--title", "--author", "--create-profile"]) {
    if (argv.includes(bad)) {
        process.stderr.write("samsk: unknown flag: " + bad + "\\n");
        process.exit(1);
    }
}
if (argv[0] === "add") {
    process.stdout.write(JSON.stringify({ created: true, duplicate: false, card: { id: "m-old-1", kind: "fact", scope: "profile", target: "p5-handles-bot", rule: "old" } }) + "\\n");
    process.exit(0);
}
if (argv[0] === "update") {
    process.stdout.write(JSON.stringify({ updated: true, card: { id: "m-old-1", status: "archived" } }) + "\\n");
    process.exit(0);
}
process.stdout.write(JSON.stringify({ scopes: { global: "/g", profile: "p5-handles-bot", project: null }, budget: 8000, tokens: 10, included: 0, omitted: 0, cards: [], text: "" }) + "\\n");
`,
        { mode: 0o755 },
    );
    process.env.PATH = `${oldBinDir}:${prevPath}`;

    let oldStep = 0;
    const oldOuts: string[] = [];
    const oldModel = scriptedModel((ctx) => {
        const outs = toolOutputs(
            (ctx as { messages: { role: string; content?: unknown }[] }).messages,
        );

        if (outs.length > 0) {
            oldOuts.push(outs.at(-1)!);
        }

        oldStep++;
        const calls: Record<number, ReturnType<typeof fauxToolCall>> = {
            1: fauxToolCall("samsk_context", { mode: "index" }),
            2: fauxToolCall("samsk_add", {
                kind: "fact",
                rule: "Old CLI add",
                title: "Old title",
            }),
            3: fauxToolCall("samsk_update", {
                id: "m-old-1",
                title: "New title",
                status: "archived",
            }),
        };

        return calls[oldStep]
            ? fauxAssistantMessage([calls[oldStep]!], { stopReason: "toolUse" })
            : fauxAssistantMessage([fauxText("old-ok")]);
    });
    const oldApp = await openReady(oldModel, join(root, "samskara-tools-old-cli"));

    t.after(() => oldApp.close());
    const oldBot = oldApp.bots.list().find(({ bot }) => bot.name === "P5 Handles Bot")!;

    await say(oldApp, oldBot.conversationId, "Run old CLI gate");

    for (const line of readFileSync(oldCallLog, "utf8").trim().split("\n")) {
        oldCalls.push(JSON.parse(line) as string[]);
    }

    assert.ok(oldCalls.some((c) => c[0] === "context"));
    assert.ok(oldCalls.some((c) => c[0] === "add"));
    assert.ok(oldCalls.some((c) => c[0] === "update"));
    assert.ok(
        oldCalls.every(
            (c) =>
                !["--index", "--full", "--title", "--author", "--create-profile"].some((flag) =>
                    c.includes(flag),
                ),
        ),
    );
    assert.equal(oldOuts.length, 3);
    assert.ok(oldOuts.every((out) => !out.includes("unknown flag")));
});

test("samsk_get surfaces graduationHint at 5 opens with cooldown and keeps index stable", async (t) => {
    if (REAL_SAMSKARA_BIN === undefined) {
        t.skip("samsk CLI not found");

        return;
    }

    writeBotFile(
        "grad-bot.md",
        "name: Grad Bot\ndescription: Graduation hint check\ntools: [read]\nnadi: { tools: [read], toolGroups: [samskara] }",
    );
    writeFileSync(
        join(memoryRoot, "lessons.md"),
        "# Lessons\n\n- m-grad-global | lesson | global | active | 2026-12-08 | Verify migrations before deploy. | src:test\n",
        "utf8",
    );
    const outputs: string[] = [];
    const sequence = [
        fauxToolCall("samsk_context", { mode: "index" }),
        ...Array.from({ length: 6 }, () => fauxToolCall("samsk_get", { id: "m-grad-global" })),
        fauxToolCall("samsk_context", { mode: "index" }),
    ];
    let step = 0;
    const app = await openReady(
        scriptedModel((ctx) => {
            const outs = toolOutputs(
                (ctx as { messages: { role: string; content?: unknown }[] }).messages,
            );

            if (outs.length > 0) {
                outputs.push(outs.at(-1)!);
            }

            const call = sequence[step++];

            return call
                ? fauxAssistantMessage([call], { stopReason: "toolUse" })
                : fauxAssistantMessage([fauxText("grad-ok")]);
        }),
        join(root, "samskara-tools-grad"),
    );

    t.after(() => app.close());
    const bot = app.bots.list().find(({ bot: item }) => item.name === "Grad Bot")!;

    await say(app, bot.conversationId, "Open global lesson repeatedly");
    assert.equal(outputs[0], outputs[7], "context --index stays byte-identical after opens");
    assert.equal(JSON.parse(outputs[4]!).graduationHint, undefined);
    assert.match(JSON.parse(outputs[5]!).graduationHint ?? "", /Opened 5 times.*asking the user/i);
    assert.equal(outputs[5]!.includes(memoryRoot), false);
    assert.equal(JSON.parse(outputs[6]!).graduationHint, undefined);
});
