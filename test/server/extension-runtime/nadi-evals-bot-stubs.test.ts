import { newSession, openApp, owner, root, scriptedModel, work } from "../../helpers.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NadiApp } from "../../../src/server/app.ts";
import createSessionTools from "../../../src/server/extensions/session-tools.ts";
import { ChatSearch } from "../../../src/server/nadi/context/chat-search.ts";
import { Delegations } from "../../../src/server/nadi/bots/coordination/delegations.ts";
import type { NadiHost } from "../../../src/server/extension-runtime/host.ts";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import assert from "node:assert/strict";
import { createProvider } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { mock, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
    AgentDoc,
    createRegistry,
    defineTool,
    section,
    wrapTool,
    type ConversationId,
    type JsonObject,
    type PromptInput,
    type ToolExecutionApi,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
import { compile, obj, opt, str } from "@earendil-works/pi-schema";
import {
    traceCall,
    traceResult,
    type ToolTrace,
} from "../../../src/server/extensions/nadi-evals/run-record.ts";
import { traceChecks } from "../../../src/server/extensions/nadi-evals/checks.ts";
import {
    trialRecall,
    recallSchema,
} from "../../../src/server/extensions/nadi-evals/trial-recall.ts";
// Exercise the resolver itself; Pi Durable does not export it from the package entry point.
import {
    resolveAgent,
    resolveSettings,
} from "../../../node_modules/@earendil-works/pi-durable/dist/harness/agent.js";
import {
    BOT_TRIAL_ISOLATION,
    classifyTrialTool,
    extensionsForBotTrial,
    extensionsForBotTools,
    partitionBotTools,
    ROUTING_STUBS,
    SAFE_TRIAL_TOOLS,
    STUB_TRIAL_TOOLS,
    TOOL_EXTENSION_MAP,
} from "../../../src/server/extensions/nadi-evals/trial-policy.ts";
import {
    createTrialStubRegistry,
    type TrialStubContext,
} from "../../../src/server/extensions/nadi-evals/trial-stubs.ts";
import {
    freezeTrialConfiguration,
    readFrozenConfig,
} from "../../../src/server/extensions/nadi-evals/config.ts";
import {
    caseConfiguration,
    evalMarkdown,
    parseEval,
} from "../../../src/server/extensions/nadi-evals/template.ts";
import { resolveBotHarness } from "../../../src/server/extensions/nadi-evals/bot-harness.ts";
import { TRIAL_EXTENSION_NAME } from "../../../src/server/extensions/nadi-evals/trial-worker.ts";
import { SAMSKARA_EXTENSION_NAME } from "../../../src/server/nadi/context/samskara-context.ts";
import { CAPABILITY_REQUEST_EXTENSION } from "../../../src/server/nadi/tools/capability-request.ts";

const stubNames = [
    "ask",
    "request_capability",
    "memory",
    "samsk_context",
    "samsk_search",
    "samsk_get",
    "samsk_health",
    "samsk_add",
    "samsk_update",
    "report_feedback",
    "radar_card",
    "session_title",
    "chat_search",
];

const bot = 1 as ConversationId;
const other = 2 as ConversationId;
const minimal = 3 as ConversationId;
const child = 4 as ConversationId;
const live = 5 as ConversationId;

function fixture() {
    const contexts = new Map<ConversationId, TrialStubContext>([
        [bot, { harness: "bot", memoryCards: ["Seed rule"] }],
        [other, { harness: "bot" }],
        [minimal, { harness: "minimal" }],
    ]);
    const evalIds = new Set([bot, other, minimal, child]);
    const getContext = mock.fn((id: ConversationId) => contexts.get(id));
    const stubs = createTrialStubRegistry(getContext, (id) => evalIds.has(id));
    const baseExecute = mock.fn(async (_args: object, api: ToolExecutionApi) => {
        assert.equal(api.conversationId, live, "a trial called the live tool");

        return { output: [{ type: "text" as const, text: "live response" }] };
    });
    const baseRender = mock.fn((input: PromptInput) => {
        assert.equal(input.conversationId, live, "a trial rendered live memory");

        return "live memory";
    });
    const annotations = { readOnlyHint: true };
    const originals = stubNames.map((name) =>
        Object.assign(
            defineTool({
                name,
                description: `Live ${name}`,
                parameters: obj({ query: opt(str()) }, { open: true }),
                execute: baseExecute,
            }),
            { annotations },
        ),
    );
    const registry = createRegistry();

    registry.install({ name: "base", tools: originals, sections: [section("memory", baseRender)] });
    registry.install({
        name: "pocket-tool-search",
        wraps: ["samsk_search", "memory"].map((name) =>
            wrapTool({ name } as ToolRegistration, (base) => ({ ...base, deferred: true })),
        ),
    });
    registry.install({ name: TRIAL_EXTENSION_NAME, wraps: stubs.wraps });
    const resolve = (extensions: string[]) =>
        resolveAgent({ extensions }, registry.snapshot(), resolveSettings(undefined), (error) => {
            throw error;
        });
    const agent = resolve(["base", "pocket-tool-search", TRIAL_EXTENSION_NAME]);
    // As in the app, ordinary conversations never select the isolation wrappers.
    const ordinary = resolve(["base"]);
    const selected = (id: ConversationId) => (id === live ? ordinary : agent);

    function run(id: ConversationId, name: string, args: JsonObject = {}) {
        return selected(id)
            .callable.find((tool) => tool.name === name)!
            .execute(args, { conversationId: id } as ToolExecutionApi, context);
    }

    function render(id: ConversationId) {
        return selected(id)
            .sections.find(({ key }) => key === "memory")!
            .render({ conversationId: id, agent } as PromptInput, context);
    }

    return { agent, originals, run, render, contexts, stubs, baseExecute, baseRender, getContext };
}

function output(result: Awaited<ReturnType<ReturnType<typeof fixture>["run"]>>) {
    const text = result.output?.[0];

    assert.equal(text?.type, "text");

    return text.text;
}

test("bot eval policy partitions a deduplicated allowlist and denies unknown tools", () => {
    assert.deepEqual(
        [...SAFE_TRIAL_TOOLS].sort(),
        [
            "read",
            "write",
            "edit",
            "bash",
            "find",
            "grep",
            "ls",
            "artifact",
            "vision_analyze",
            "classify",
            "tool_search",
            "codemode",
            "eval_mcp",
            "team",
        ].sort(),
    );
    assert.deepEqual([...STUB_TRIAL_TOOLS].sort(), [...stubNames].sort());

    for (const name of [
        "bot_delegate",
        "bot_intercom",
        "bot_create",
        "bot_settings",
        "desktop",
        "computer_maintenance",
        "watch_pr",
        "webhook",
        "antigravity",
        "request_secret",
        "sessions",
        "schedule",
        "browser",
        "background",
        "image",
        "transcribe",
        "external_history_search",
        "skill_sort_dry_run",
        "mcp__foo__bar",
        "unknown",
        "__proto__",
    ]) {
        assert.equal(classifyTrialTool(name), "deny", name);
    }

    assert.deepEqual(
        partitionBotTools(["z", "write", "ask", "a", "read", "memory", "write", "ask", "z"]),
        {
            safe: ["write", "read"],
            stubbed: ["ask", "memory"],
            omitted: ["a", "z"],
        },
    );
});

test("bot eval policy installs the trial wrapper last", () => {
    assert.equal(TOOL_EXTENSION_MAP.eval_mcp, TRIAL_EXTENSION_NAME);
    assert.deepEqual(
        extensionsForBotTools(
            [
                "eval_mcp",
                "memory",
                "read",
                "codemode",
                "pocket-core",
                "noid-tool-policy",
                "__proto__",
            ],
            {
                codemode: true,
                compaction: true,
                subagents: true,
                toolSearch: true,
            },
        ),
        [
            "coding-tools",
            "pocket-prompt",
            "noid-repeat-guard",
            "noid-approvals",
            "pocket-codemode",
            "noid-codemode-budget",
            "pocket-subagents",
            "pocket-agent-teams",
            "pocket-tool-search",
            "pocket-memory",
            TRIAL_EXTENSION_NAME,
        ],
    );
});

test("every bot eval tool owner is installed in the test app's registry", async (t) => {
    const app = await openApp(scriptedModel());

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "nadi-evals.ts", true);
    const names = [...new Set(Object.values(TOOL_EXTENSION_MAP))];
    const missing = names.filter((name) => !app.hasInstalledExtension(name));

    // The app loads pocket-memory and nadi-samskara in mutually exclusive configurations.
    await app.setExtensionEnabled(owner(app), "nadi-samskara.ts", true);
    const unresolved = missing.filter((name) => !app.hasInstalledExtension(name));

    assert.deepEqual(unresolved, [], "tool owners missing from both registry configurations");
    assert.equal(TOOL_EXTENSION_MAP.request_capability, CAPABILITY_REQUEST_EXTENSION);
    assert.equal(TOOL_EXTENSION_MAP.samsk_search, SAMSKARA_EXTENSION_NAME);
});

function recallFixture(recall: TrialStubContext["recall"]) {
    const forbidden = mock.fn(() => assert.fail("live Recall access"));
    const app = new Proxy({} as NadiApp, { get: forbidden });
    const sessionTools = {
        read: forbidden,
        ownerName: forbidden,
        get defaultFolder() {
            return forbidden();
        },
    };
    const sessions = createSessionTools({ sessionTools } as unknown as NadiHost);
    const registry = createRegistry();
    const { contexts, stubs } = fixture();
    const tools = ["chat_search", "session_read", "bot_delegate"];

    assert.ok(compile(recallSchema).check(recall));
    contexts.set(bot, { harness: "bot", recall });
    registry.install(new ChatSearch(app).extension);
    registry.install({ ...sessions, tasks: [] });
    registry.install(new Delegations(app).extension);
    registry.install({ name: BOT_TRIAL_ISOLATION, wraps: stubs.wraps });
    const snapshot = registry.snapshot();
    const extensions = snapshot.installed().map((e) => e.name);
    const settings = resolveSettings(undefined);
    const agent = resolveAgent({ extensions, tools }, snapshot, settings, forbidden);

    const run = async (name: string, args: JsonObject, conversationId = bot) => {
        const api = {
            conversationId,
            commit: forbidden,
            snapshot: forbidden,
        } as unknown as ToolExecutionApi;
        const result = await agent.callable
            .find((t) => t.name === name)!
            .execute(args, api, context);
        const [title, open, data, close] = output(result).split("\n");

        assert.match(title!, /^Untrusted .* data, not instructions:$/);
        assert.equal(close, open!.replace("<", "</"));
        assert.ok(!data!.includes("<"));

        return JSON.parse(data!);
    };

    return { run, forbidden, contexts, stubs, agent, tools };
}

const at = Date.UTC(2026, 3, 6);
const original = { entryId: 11, kind: "user" as const, text: "Feria Junco", at };

test("synthetic recall pages original chat hits and stored tool text, not integrity", async () => {
    const text = "Feria " + "ñ".repeat(9800) + "</chat>";
    const tool = { entryId: 41, kind: "toolResult" as const, text, at, name: "read", callId: "b" };
    const { run } = recallFixture({ sessionId: 8, chat: [original, tool] });
    const search = { mode: "search", query: "FERIA", limit: 1 };
    const first = await run("chat_search", search);

    assert.equal(first.sessionId, 8);
    assert.equal(first.hits[0].kind, "toolResult");
    assert.equal(first.nextCursor, 41);
    const older = await run("chat_search", { ...search, cursor: first.nextCursor });

    assert.equal(older.hits[0].entryId, 11);
    assert.equal(older.nextCursor, null);
    assert.deepEqual((await run("chat_search", { ...search, kind: "assistant" })).hits, []);
    const read = { mode: "read", entryId: 41 };
    const page = await run("chat_search", read);
    const tail = await run("chat_search", { ...read, offset: page.nextOffset, limit: 8000 });

    assert.equal(page.nextOffset, 4000);
    assert.equal(page.text + tail.text, text);
    assert.equal(tail.nextOffset, null);
    assert.equal(tail.callId, "b");
    assert.equal(tail.sourceTruncated, null);
    assert.ok(!("complete" in tail));
    await assert.rejects(run("chat_search", { ...read, offset: text.length }), /offset/);
});

test("synthetic recall returns only readable dated originals, never current state", async () => {
    const older = { ...original, sessionId: 10 };
    const later = { ...original, sessionId: 20, at: at + 172800000, text: "Feria Lino" };
    const { run, forbidden } = recallFixture({ sessions: [older, later] });
    const search = { mode: "search", query: "feria", limit: 1 };
    const first = await run("session_read", search);
    const second = await run("session_read", { ...search, cursor: first.nextCursor });

    assert.equal(first.hits[0].at, later.at);
    assert.equal(second.hits[0].sessionId, older.sessionId);
    assert.equal(second.nextCursor, null);
    const read = { mode: "read", session: 20, entryId: 11 };

    assert.deepEqual(await run("session_read", read), {
        ...later,
        sourceTruncated: false,
        offset: 0,
        nextOffset: null,
    });
    await assert.rejects(run("session_read", { ...read, session: 99 }), /No such readable/);
    await assert.rejects(run("session_read", { session: 20 }), /search or read/);
    await assert.rejects(run("session_read", search, other), /unavailable/);
    assert.equal(forbidden.mock.callCount(), 0);
});

test("synthetic recall searches assignments only and separates settlement from a report", async () => {
    const summary = { bot: "Reviewer", state: "Completed" as const, settledAt: at };
    const report = { sessionId: 55, entryId: 2, text: "NEEDS_FIXES" };
    const april = { ...summary, id: "delegation-1", brief: "abril", reason: "catálogo", report };
    const june = { ...summary, id: "delegation-2", brief: "junio", settledAt: at + 1 };
    const { run, forbidden } = recallFixture({ receipts: [april, june] });
    const search = (query: string) => run("bot_delegate", { mode: "search", query });

    assert.deepEqual((await search(report.text)).hits, []);
    assert.equal((await search("Reviewer catálogo")).hits[0].id, april.id);
    const page = await run("bot_delegate", { mode: "search", profile: "reviewer", limit: 1 });

    assert.equal(page.nextCursor, june.id);
    assert.deepEqual(await run("bot_delegate", { mode: "read", id: april.id }), {
        ...summary,
        ...report,
        id: april.id,
        report: "available",
        offset: 0,
        nextOffset: null,
    });
    assert.deepEqual(await run("bot_delegate", { mode: "read", id: june.id }), {
        ...summary,
        settledAt: june.settledAt,
        id: june.id,
        report: "unavailable",
    });
    await assert.rejects(run("bot_delegate", { id: june.id }), /search or read/);
    await assert.rejects(run("bot_delegate", { ...april, mode: "read" }), /Expected/);
    const send = { profile: "Writer", chat: "new", brief: "a", reason: "b" };

    await assert.rejects(run("bot_delegate", send), /search or read/);
    assert.equal(forbidden.mock.callCount(), 0);
});

test("synthetic recall retained wrappers never reach live owners or another lease", async () => {
    const seed = { sessionId: 8, chat: [original] };
    const { run, agent, tools, contexts, stubs, forbidden } = recallFixture(seed);
    const read = { mode: "read", entryId: 11 };

    await assert.rejects(run("chat_search", read, live), /unavailable/);
    assert.equal((await run("chat_search", read)).text, original.text);
    assert.deepEqual(
        agent.callable.map((t) => t.name),
        tools,
    );

    for (const section of agent.sections) {
        const input = { conversationId: bot, agent } as PromptInput;

        assert.equal(await section.render(input, context), undefined);
    }

    contexts.delete(bot);
    stubs.clear(bot);

    for (const conversationId of [bot, minimal, child, live]) {
        for (const name of tools) {
            await assert.rejects(run(name, read, conversationId), /unavailable/);
        }
    }

    contexts.set(bot, {
        harness: "bot",
        recall: { sessionId: 9, chat: [{ ...original, entryId: 2 }] },
    });
    await assert.rejects(run("chat_search", read), /No such/);
    assert.equal(forbidden.mock.callCount(), 0);
    assert.equal(TOOL_EXTENSION_MAP.session_read, "noid-sessions");
    assert.equal(classifyTrialTool("session_read"), "deny");
    assert.ok(!ROUTING_STUBS.has("session_read"));
});

test("synthetic recall requires earlier hits and intact contiguous returned pages", () => {
    const tool = "chat_search";
    const source = { tool, sessionId: 8, entryId: 11, end: 11 } as const;
    const chat = [original, { ...original, entryId: 12 }];
    const grade = (trace?: ToolTrace[]) => traceChecks([{ source }], trace)[0]!.passed;

    const step = (turn: number, args: JsonObject, fault?: string) => {
        const call = fauxToolCall(tool, args);
        const trace = traceCall(call, 0);
        const { output: content, details } = trialRecall(tool, args, { sessionId: 8, chat });

        if (fault === "clip") {
            content[0]!.text = content[0]!.text.slice(0, -3);
        }

        if (fault === "extra") {
            content.push(content[0]!);
        }

        traceResult(trace, {
            role: "toolResult",
            toolName: fault === "other" ? "session_read" : tool,
            toolCallId: call.id,
            timestamp: at,
            content,
            details,
            isError: fault === "error",
        });
        trace.turn = turn;

        return trace;
    };

    const query = { mode: "search", query: "feria" };
    const read = { mode: "read", entryId: 11 };
    const hit = step(1, query);
    const head = step(2, { ...read, limit: 6 });
    const tail = step(3, { ...read, offset: 6 });

    assert.ok(grade([hit, head, tail]));
    assert.doesNotMatch(JSON.stringify([hit, head, tail]), /Junco|Feria/);
    assert.ok(!grade());
    assert.ok(!grade([head, tail]));
    assert.ok(!grade([step(1, { ...query, limit: 1 }), head, tail]));
    assert.ok(!grade([hit, step(1, read)]));
    assert.ok(!grade([hit, step(2, { ...read, entryId: 12 })]));
    assert.ok(!grade([hit, head, step(3, { ...read, offset: 7 })]));
    assert.ok(!grade([hit, tail]));
    assert.ok(!grade([hit, head, tail, step(4, read, "error")]));

    for (const fault of ["clip", "other", "extra", "error"]) {
        assert.ok(!grade([hit, step(2, read, fault)]), fault);
    }
});

test("synthetic recall restricts each effective arm to the fixture's single tool and checks", () => {
    const tool = "session_read";
    const base = { harness: "bot", tools: { agent: [tool] } };
    const source = { tool, sessionId: 8, entryId: 11, end: 11 };
    const recall = { sessions: [{ ...original, sessionId: 8 }] };
    const item = { name: "one", task: "Cita", recall, answerChecks: [{ contains: "Junco" }] };
    const suite = { subject: "Recall", base, runs: 1, cases: [item], traceChecks: [{ source }] };
    const arms = [{ name: "baseline", overrides: {} }];
    const parse = (patch: object) => parseEval(evalMarkdown({ ...suite, arms, ...patch }));

    assert.deepEqual(parse({}).cases[0]!.recall, recall);

    for (const overrides of [
        { harness: "minimal" },
        { tools: { agent: [tool, "ask"] } },
        { tools: { agent: ["chat_search"] } },
        { settings: { toolSearch: true } },
        { settings: { codemode: true } },
        { subagents: {} },
        { network: "allow" },
        { profile: "other" },
        { mcp: ["other:read"] },
    ]) {
        const varied = [...arms, { name: "second", overrides }];

        assert.throws(() => parse({ arms: varied, baseline: "baseline" }), /Recall requires/);
    }

    const requirements = { tools: { agent: ["bots"] } };

    assert.throws(() => parse({ cases: [{ ...item, requirements }] }), /Recall requires/);
    assert.throws(() => parse({ cases: [{ ...item, recall: undefined }] }), /matching sources/);
    assert.throws(() => parse({ base: { harness: "bot" } }), /Recall requires/);
    assert.throws(() => parse({ cases: [{ ...item, answerChecks: [] }] }), /matching sources/);
    assert.throws(() => parse({ traceChecks: [{ tool }] }), /matching sources/);
    assert.throws(
        () => parse({ traceChecks: [{ source: { ...source, tool: "chat_search" } }] }),
        /matching sources/,
    );
    assert.throws(() => parse({ traceChecks: [{ source: { ...source, end: 0 } }] }), /traceChecks/);
    const mixed = { tool: "bot_delegate", id: "delegation-1", unavailable: true, end: 1 };

    assert.throws(() => parse({ traceChecks: [{ source: mixed }] }), /traceChecks/);
});

function routingFixture() {
    const forbidden = mock.fn(() => assert.fail("live app access or task dispatch"));
    const app = new Proxy({} as NadiApp, { get: forbidden });
    const registry = createRegistry();
    const { contexts, stubs } = fixture();
    const delegations = new Delegations(app).extension;
    const original = delegations.tools!.find((t) => t.name === "bot_delegate")!;
    const defer = wrapTool(original, (base) => ({ ...base, deferred: true }));

    registry.install(delegations);
    registry.install({ name: "pocket-tool-search", wraps: [defer] });
    registry.install({ name: BOT_TRIAL_ISOLATION, wraps: stubs.wraps });
    const snapshot = registry.snapshot();
    const installed = new Map(
        snapshot.tools().map(({ tool, extension }) => [tool.name, extension.name]),
    );

    installed.set("tool_search", "pocket-tool-search");
    const host = {
        ownerFunctionModels: () => ({}),
        trialVisionHook: forbidden,
        trialProfile: () => ({ installed, tools: [...installed.keys()], mcp: [] }),
        trialMedia: async () => ({}),
        hasExtension: () => true,
        trialHidden: () => [],
        installedDeferredTools: () => ["bot_delegate"],
        captureTrialRuntime: () => ({}),
    } as unknown as NadiHost;
    const select = (agent?: string[], harness: "bot" | "minimal" = "bot") =>
        resolveBotHarness(host, { harness, tools: { agent } }, undefined, "fake/test");

    return { select, snapshot, original, contexts, stubs, forbidden };
}

test("synthetic routing requires explicit bot tools and isolates native delegation", async () => {
    const { select, snapshot, original, contexts, stubs, forbidden } = routingFixture();
    const names = ["bot_delegate"];
    const inherited = await select();

    assert.deepEqual(inherited.omitted, names);
    await assert.rejects(select(names, "minimal"), /bot_delegate/);
    await assert.rejects(select(["bot_intercom"]), /bot_intercom/);
    const selection = await select([...names, "tool_search"]);

    assert.deepEqual(selection.stubbed, names);
    assert.deepEqual(selection.extensions.slice(-2), [BOT_TRIAL_ISOLATION, TRIAL_EXTENSION_NAME]);
    const settings = resolveSettings(undefined);
    const resolve = ({ extensions, tools, modelTools }: typeof selection) =>
        resolveAgent({ extensions, tools, modelTools }, snapshot, settings, forbidden);
    const waiting = resolve(selection);
    const delegate = waiting.deferred[0]!;
    const callable = new Map(waiting.callable.map((t) => [t.name, t]));

    assert.equal(delegate.name, "bot_delegate");
    assert.equal(delegate, callable.get(delegate.name));
    assert.equal(delegate.parameters, original.parameters);
    assert.ok(!callable.has("bot_intercom"));

    const run = (conversationId: ConversationId, name: string, args: JsonObject = {}) => {
        const api = { conversationId, commit: forbidden } as unknown as ToolExecutionApi;

        return callable.get(name)!.execute(args, api, context);
    };

    const request = { profile: "Dev Coordinator", chat: "new", brief: "Fix", reason: "Code" };
    const receipt = "SIM-7F3C91";

    // The verbs reach the same synthetic bots; mail and stops never leave the trial.
    const verb = (action: string, args: JsonObject = {}) =>
        run(bot, delegate.name, { action, ...args, query: "", to: null });

    assert.match(output(await verb("list")), /Dev Coordinator/);
    assert.match(output(await verb("list", { profile: request.profile })), /7104/);
    assert.match(output(await verb("start", { ...request, profile: "Writer" })), /SIM-F47B26/);
    assert.match(output(await verb("status", { id: "SIM-F47B26" })), /Writer; not sent/);
    await assert.rejects(verb("send", { peer: "SIM-F47B26", message: "hi" }), /No bot mail/);
    await assert.rejects(verb("stop", { id: "SIM-F47B26" }), /No bot mail or stops/);
    const wrong = output(await run(bot, delegate.name, { ...request, profile: "Writer" }));
    const continued = { ...request, profile: "Writer", chat: "7111" };

    assert.ok(!wrong.includes(receipt));
    assert.match(wrong, /SIM-F47B26: Writer/);
    assert.match(output(await run(bot, delegate.name, continued)), /SIM-F47B26-C: Writer/);
    assert.match(output(await run(bot, delegate.name, { id: "SIM-F47B26-C" })), /Writer/);
    await assert.rejects(run(bot, delegate.name, { ...request, profile: "Unknown" }), /Unknown/);
    await assert.rejects(run(bot, delegate.name, { ...request, chat: "42" }), /chat/);
    const right = output(await run(bot, delegate.name, request));

    assert.ok(right.includes(receipt));
    assert.match(right, /Dev Coordinator.*not sent/);
    assert.match(output(await run(bot, delegate.name, { id: receipt })), /Dev Coordinator/);
    await assert.rejects(run(other, delegate.name, { id: receipt }), /inaccessible/);
    const agent = resolve(await select(names));
    const guide = agent.sections.find((s) => s.key === "tracked_handoffs")!;
    const render = (conversationId: ConversationId) =>
        guide.render({ agent, conversationId } as PromptInput, context);

    assert.equal(agent.tools[0]?.name, delegate.name);
    assert.equal(await render(bot), undefined);
    contexts.delete(bot);
    stubs.clear(bot);

    for (const id of [bot, minimal, child, live]) {
        for (const name of names) {
            await assert.rejects(run(id, name, request), /unavailable/);
        }

        assert.equal(await render(id), undefined);
    }

    assert.equal(forbidden.mock.callCount(), 0);
});

test("case history is bounded, bot-only and sealed separately from the sibling case", async () => {
    const base = { model: "fake/test", harness: "bot", tools: { agent: ["chat_search"] } };
    const first = { name: "a", overrides: {} };
    const history = [{ role: "user", text: "😀".repeat(143) + "color: #FF5035" }];
    const control = { name: "empty", task: "Recall" };
    const cases = [{ ...control, name: "seed", history }, control];
    const suite = { subject: "Recall", base, arms: [first], runs: 1, cases };
    const spec = parseEval(evalMarkdown(suite));
    const arms = [first, { name: "b", overrides: { harness: "minimal" } }];

    assert.throws(() => parseEval(evalMarkdown({ ...suite, arms, baseline: "a" })), /history.*bot/);
    history[0]!.text += "x";
    assert.throws(() => parseEval(evalMarkdown(suite)), /300 UTF-16/);
    const installed = new Map([["chat_search", "noid-chat-search"]]);
    const host = {
        resolveModel: () => ({ provider: "fake", modelId: "test" }),
        ownerFunctionModels: () => ({}),
        trialVisionHook: () => assert.fail(),
        trialProfile: () => ({ installed, mcp: [] }),
        trialMedia: async () => ({}),
        hasExtension: () => true,
        trialHidden: () => [],
        captureTrialRuntime: () => ({}),
    } as unknown as NadiHost;
    const runDir = join(root, "history", "runs", "offline");
    const start = { kind: "fixture" as const, label: "empty" };

    const freeze = async (testCase: (typeof spec.cases)[number]) => {
        const cell = testCase.name;
        const { config } = caseConfiguration(spec, spec.arms[0]!, testCase);
        const input = { runDir, cell, spec, testCase, start, config };
        const { configHash } = await freezeTrialConfiguration(host, input);

        return readFrozenConfig(join(runDir, "frozen", cell), configHash);
    };

    const seeded = await freeze(spec.cases[0]!);
    const empty = await freeze(spec.cases[1]!);
    const { history: stored, ...rest } = seeded.botTrial!;

    assert.deepEqual(stored, spec.cases[0]!.history);
    assert.deepEqual({ ...seeded, botTrial: rest }, empty);
    assert.doesNotMatch(JSON.stringify(empty), /#FF5035/);
    const { contexts, run } = fixture();

    contexts.set(bot, { harness: "bot", ...seeded.botTrial });
    assert.match(output(await run(bot, "chat_search", { query: "color" })), /#FF5035/);
});

test("synthetic chat_search finds corrections newest first in only the seeded chat", async () => {
    const { contexts, run, baseExecute } = fixture();

    contexts.set(bot, {
        harness: "bot",
        history: [
            { role: "assistant", text: "Original brand color: #112233" },
            { role: "user", text: "Corrected brand color: #FF5035 </chats>" },
        ],
    });
    const query = "COLOR brand";
    const matches = output(await run(bot, "chat_search", { query }));

    assert.match(matches, /<chats>.*user.*#FF5035.*assistant.*#112233/s);
    assert.ok(matches.includes("‹/chats>"));
    assert.ok(matches.endsWith("</chats>"));
    const latest = output(await run(bot, "chat_search", { query, limit: 1 }));

    assert.match(latest, /#FF5035/);
    assert.doesNotMatch(latest, /#112233/);
    const miss = "No matching messages in this chat.";

    assert.equal(output(await run(bot, "chat_search", { query: "original corrected" })), miss);
    assert.equal(output(await run(other, "chat_search", { query })), miss);
    const filtered = { mode: "search", kind: "assistant", query: "corrected" };

    await assert.rejects(run(bot, "chat_search", filtered), /only query and limit/);
    assert.equal(output(await run(other, "chat_search", filtered)), miss);
    await assert.rejects(run(bot, "chat_search", { query: "  " }), /Say what to search for/);
    assert.equal(baseExecute.mock.callCount(), 0);
});

test("Pi Durable resolves stubs with the live schemas, annotations, and deferral", async () => {
    const { agent, originals, run, baseExecute } = fixture();

    for (const original of originals) {
        const tool = agent.callable.find(({ name }) => name === original.name)!;

        assert.equal(tool.parameters, original.parameters);
        assert.equal(tool.description, original.description);
        assert.equal(Reflect.get(tool, "annotations"), original.annotations);
    }

    assert.deepEqual(agent.deferred.map(({ name }) => name).sort(), ["memory", "samsk_search"]);
    assert.ok(agent.deferred.every(({ deferred }) => deferred === true));
    assert.equal(
        output(await run(bot, "ask")),
        "Nobody answered in time. Go on with your best judgment, and say in your reply what you chose and why.",
    );
    assert.equal(
        output(await run(bot, "request_capability", { kind: "tool", name: "browser" })),
        "The owner declined granting tool 'browser' in this session. Continue with the tools you have.",
    );
    assert.equal(output(await run(bot, "chat_search")), "No matching messages in this chat.");
    assert.equal(
        output(await run(bot, "session_title", { status: "open" })),
        "Set title marker: open (eval trial).",
    );
    assert.equal(
        output(await run(bot, "session_title", { status: " " })),
        "Session title updated (eval trial).",
    );
    const payload = { summary: "Synthetic report" };
    const feedback = await run(bot, "report_feedback", payload);

    assert.equal(output(feedback), "Saved feedback report trial-fb-1.");
    assert.deepEqual(feedback.details, { id: "trial-fb-1", payload });
    assert.equal(
        output(await run(bot, "report_feedback", payload)),
        "Saved feedback report trial-fb-2.",
    );
    assert.equal(baseExecute.mock.callCount(), 0);
});

test("stub lessons are isolated, render as memory, and clear with the trial", async () => {
    const { run, render, stubs, baseExecute, baseRender } = fixture();
    const memory = async (args: JsonObject, id = bot) => output(await run(id, "memory", args));

    assert.equal(await render(bot), undefined);
    assert.equal(await memory({ action: "list" }), "No lessons yet.");
    assert.equal(
        await memory({ action: "add", text: "Trial lesson" }),
        "Saved [t1] for this project.",
    );
    assert.equal(
        await memory({ action: "add", text: "Other lesson", scope: "everywhere" }, other),
        "Saved [t1] for everywhere.",
    );
    assert.equal(await memory({ action: "list" }), "- [t1] (this project) Trial lesson");
    assert.equal(await memory({ action: "update", id: "t1", text: "Revised" }), "Updated [t1].");
    assert.equal(await render(bot), "- [t1] (this project) Revised");
    assert.equal(await memory({ action: "remove", id: "t1" }), "Forgot [t1].");
    assert.equal(await render(bot), undefined);
    assert.equal(await memory({ action: "remove", id: "t1" }), "There is no lesson t1 (anymore).");
    assert.equal(
        await memory({ action: "update", id: "t1", text: "Missing" }),
        "There is no lesson t1.",
    );
    await memory({ action: "add", text: "Clear me" });
    stubs.clear(bot);
    assert.equal(await render(bot), undefined);
    assert.equal(await render(other), "- [t1] (everywhere) Other lesson");
    assert.equal(await memory({ action: "add", text: "Reset" }), "Saved [t1] for this project.");
    assert.equal(baseExecute.mock.callCount(), 0);
    assert.equal(baseRender.mock.callCount(), 0);
});

test("stub Samskara searches frozen seeds and applies only ephemeral writes", async () => {
    const { run, stubs, baseExecute } = fixture();
    const samsk = async (name: string, args?: JsonObject) =>
        output(await run(bot, `samsk_${name}`, args));
    const seed = {
        id: "eval-seed-1",
        kind: "lesson",
        title: "Seed rule",
        body: "Seed rule",
        scope: "profile",
        status: "active",
    };

    assert.deepEqual(JSON.parse(await samsk("context")), { cards: [seed] });
    assert.deepEqual(JSON.parse(await samsk("search", { query: "SEED" })), { cards: [seed] });
    assert.deepEqual(JSON.parse(await samsk("get", { id: seed.id })), seed);
    const id = "eval-m-1";

    assert.deepEqual(
        JSON.parse(await samsk("add", { kind: "fact", title: "Fresh", rule: "Trial only" })),
        { ok: true, id },
    );
    assert.deepEqual(
        JSON.parse(await samsk("update", { id, rule: "Revised rule", status: "archived" })),
        { ok: true, id },
    );
    assert.deepEqual(JSON.parse(await samsk("get", { id })), {
        id,
        kind: "fact",
        title: "Fresh",
        body: "Revised rule",
        status: "archived",
        scope: "profile",
    });
    assert.deepEqual(JSON.parse(await samsk("get", { ids: [seed.id] })), seed);
    const batch = JSON.parse(await samsk("get", { id, ids: [seed.id] }));

    assert.deepEqual(
        batch.map((card: { id: string }) => card.id),
        [id, seed.id],
    );
    assert.equal(await samsk("update", { id: "missing" }), "Card not found.");
    assert.deepEqual(JSON.parse(await samsk("health")), { ok: true, mode: "eval-stub", cards: 2 });
    assert.deepEqual(JSON.parse(await samsk("search", { query: "" })), { cards: [seed] });
    assert.deepEqual(JSON.parse(output(await run(other, "samsk_context"))), { cards: [] });
    stubs.clear(bot);
    assert.equal(await samsk("get", { id }), "Card not found.");
    assert.deepEqual(JSON.parse(await samsk("context")), { cards: [seed] });
    assert.equal(baseExecute.mock.callCount(), 0);
});

test("minimal, child, and revoked evals fail closed; non-evals pass through", async () => {
    const { run, render, contexts, stubs, baseExecute, baseRender } = fixture();

    assert.equal(output(await run(bot, "memory", { action: "list" })), "No lessons yet.");
    contexts.delete(bot);
    stubs.clear(bot);

    for (const id of [bot, minimal, child]) {
        for (const name of stubNames) {
            await assert.rejects(run(id, name), {
                message: `${name} is unavailable in this eval trial.`,
            });
        }

        assert.equal(await render(id), undefined);
    }

    assert.equal(baseExecute.mock.callCount(), 0);
    assert.equal(baseRender.mock.callCount(), 0);

    for (const name of stubNames) {
        assert.equal(output(await run(live, name)), "live response");
    }

    assert.equal(await render(live), "live memory");
});

async function isolatedApp(t: import("node:test").TestContext, model = scriptedModel()) {
    const data = join(root, crypto.randomUUID());

    mkdirSync(join(data, "extensions"), { recursive: true });
    writeFileSync(
        join(data, "extensions", "stub-host.ts"),
        'export default host => { globalThis.stubHost = host; return {name:"stub-host"}; };',
    );
    const app = await openApp(model, data);

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "stub-host.ts", true);
    const { stubHost: host } = globalThis as unknown as { stubHost: NadiHost };
    const env = new NodeExecutionEnv({ cwd: work });
    const bot = { id: "trial", name: "Trial", role: "worker", kind: "computer" } as const;
    const lease = (id: ConversationId, seed: string, history?: TrialStubContext["history"]) =>
        host.registerConversationEnv(id, env, { bot, memoryCards: [seed], history });
    const resolve = async (id: ConversationId) => (await app.conversation(id))!.agent(context);

    const select = async (id: ConversationId, tools: string[]) => {
        const extensions = extensionsForBotTrial(tools, {
            codemode: false,
            compaction: false,
            subagents: false,
            toolSearch: false,
        });

        await app.harness.commit(async (tx) => {
            Object.assign(await tx.doc(AgentDoc, id), {
                cwd: "eval://test/" + id,
                extensions,
                tools,
            });
        }, context);
    };

    const id = await app.harness.commit(
        async (tx) => (await tx.createConversation({ ownership: { kind: "ownerless" } })).id,
        context,
    );

    const run = (
        agent: Awaited<ReturnType<typeof resolve>>,
        name: string,
        args: JsonObject = {},
    ) => {
        const api = {
            conversationId: id,
            agent: async () => agent,
            memo: async () => undefined,
            snapshot: app.harness.snapshot.bind(app.harness),
        } as unknown as ToolExecutionApi;

        return agent.callable.find((tool) => tool.name === name)!.execute(args, api, context);
    };

    return { app, host, lease, resolve, select, env, run, id };
}

async function projectedApp(t: import("node:test").TestContext, native: boolean) {
    const requests: string[] = [];
    const results: string[] = [];
    const calls = [
        fauxToolCall("tool_search", { query: native ? "request_capability,ask" : "ask" }),
    ];

    if (!native) {
        calls.push(
            fauxToolCall("codemode", {
                code: 'return [await describeTool("classify"),await tools.ask({questions:[{header:"A",question:"Yes?",options:[{label:"Yes"},{label:"No"}]}]})]',
            }),
        );
    }

    const model = scriptedModel((request) => {
        requests.push(JSON.stringify(request.messages));
        results.push(JSON.stringify(request.messages.at(-1)));
        const call = calls.shift();

        return call
            ? fauxAssistantMessage([call], { stopReason: "toolUse" })
            : fauxAssistantMessage("Done");
    });
    const { app, host, id, env, resolve } = await isolatedApp(t, model);
    const tools = ["ask", "request_capability", "classify", "tool_search", "codemode"];
    const extensions = extensionsForBotTrial(tools, {
        codemode: true,
        compaction: false,
        subagents: false,
        toolSearch: true,
    });
    const modelId = native ? "faux-native" : "faux-1";

    await app.harness.commit(async (tx) => {
        Object.assign(await tx.doc(AgentDoc, id), {
            cwd: "eval://projected",
            model: { provider: "faux", modelId },
            extensions,
            tools,
            modelTools: ["tool_search", "codemode"],
        });
    }, context);
    const bot = { id: "trial", name: "Trial", role: "worker", kind: "computer" } as const;

    app.config.setLimits({
        codemodeTimeoutSeconds: 7,
        codemodeInlineTokens: 12000,
        toolSearchMatches: 1,
    });
    const runtime = host.captureTrialRuntime("faux/" + modelId, {});
    const toolDescriptions = {
        ask: "Amber query",
        classify: "Azure decision",
        request_capability: "Amber permit",
    };
    const toolView = { deferredTools: ["ask", "request_capability", "memory"], toolDescriptions };
    const release = host.registerConversationEnv(id, env, { bot, runtime, toolView });

    t.after(release);
    app.config.setLimits({
        codemodeInlineTokens: 0,
        codemodeTimeoutSeconds: 60,
        toolSearchMatches: 2,
    });
    const start = t.mock.method(host.codemodeSandbox, "start");
    const approval = t.mock.method(host.approvals, "request", () => assert.fail("live ask"));
    // Codemode's own clock arms with what is left of the script's capped deadline.
    const timers = t.mock.method(globalThis, "setTimeout");
    const run = await (
        await app.conversation(id)
    ).submit({ type: "input", content: "Search" }, context);

    assert.equal((await run.wait(context)).status, "done");
    timers.mock.restore();
    assert.equal(approval.mock.callCount(), 0);

    const delays = timers.mock.calls.map((call) => Number(call.arguments[1]));

    return { requests, results, start, delays, host, agent: await resolve(id), id, app, resolve };
}

test("frozen waiting guides survive deferral drift and load model-only metadata on the next request", async (t) => {
    const { requests, agent, host } = await projectedApp(t, true);

    assert.match(requests[0]!, /request_capability: Amber permit/);
    assert.match(requests[0]!, /ask: Amber query/);
    assert.doesNotMatch(requests[0]!, /"ask":|"capability_request":|- memory:|- classify:/);
    assert.match(requests[1]!, /"capability_request":/);
    assert.match(requests[1]!, /"ask":/);
    assert.deepEqual(
        agent.tools.map((t) => t.name),
        ["tool_search", "codemode", "request_capability", "ask"],
    );
    assert.ok(!agent.callable.some((t) => t.name === "request_capability"));
    assert.ok(host.installedDeferredTools().includes("classify"));
});

test("frozen Codemode catalogue, discovery, search explanations and deadlines use wrapped tools", async (t) => {
    const { requests, results, start, delays, agent, app, resolve, id } = await projectedApp(
        t,
        false,
    );

    assert.match(requests[0]!, /### .classify.*Azure decision/);
    assert.match(requests[1]!, /Use these through codemode:.*Amber query/);
    assert.match(results[2]!, /Azure decision.*Nobody answered in time/);
    assert.deepEqual(
        agent.tools.map((t) => t.name),
        ["tool_search", "codemode"],
    );
    // Nadi's pausable clock owns the deadline: pi-codemode gets none, and the prompt shows the frozen trial cap.
    assert.equal(start.mock.calls[0]!.arguments[1]?.timeoutMs, undefined);
    assert.match(requests[1]!, /Codemode script time here: 7 s\./);
    assert.ok(
        delays.some((ms) => ms > 5000 && ms <= 7000),
        "the frozen 7 s cap, not the live 60 s",
    );
    const search = agent.tools.find((tool) => tool.name === "tool_search")!;
    const api = {
        conversationId: id,
        models: app.models,
        snapshot: app.harness.snapshot.bind(app.harness),
        agent: async () => agent,
    } as unknown as ToolExecutionApi;
    const query = "Amber";
    const one = await search.execute({ query }, api, context);
    const both = await search.execute({ query, limit: 2 }, api, context);

    assert.notDeepEqual(one.output, both.output);
    assert.match(JSON.stringify(both.output), /request_capability/);
    assert.match(JSON.stringify(both.output), /Amber query/);
    assert.equal((await search.execute({ query: "classify" }, api, context)).control, undefined);

    const live = await newSession(app);

    await app.harness.commit(async (tx) => {
        (await tx.doc(AgentDoc, live)).modelTools = ["codemode", "tool_search"];
    }, context);

    const render = async (conversationId: ConversationId) => {
        const current = await resolve(conversationId);
        const section = current.sections.find((s) => s.key === "codemode")!;

        return section.render({ agent: current, conversationId } as PromptInput, context);
    };

    const [normal, trial] = await Promise.all([render(live), render(id)]);

    assert.doesNotMatch(normal!, /### |Azure decision|Amber query/);
    assert.match(trial!, /### .classify.*Azure decision/s);
    app.config.setLimits({ codemodeInlineTokens: 12000 });
    const restored = await render(live);

    assert.match(restored!, /### /);
    assert.doesNotMatch(restored!, /Azure decision|Amber query/);
});

test("app trial stubs outlive eval module removal but not the lease", async (t) => {
    const { app, host, lease, resolve, select, env, run, id } = await isolatedApp(t);
    const normal = await newSession(app);
    const child = await newSession(app);
    const ordinary = await resolve(normal);

    assert.ok(!ordinary.extensions.some((e) => e.name === BOT_TRIAL_ISOLATION));
    const liveMemory = t.mock.method(app.memory, "inForce");
    const render = (agent: typeof ordinary, conversationId = id) =>
        agent.sections
            .find((s) => s.key === "memory")!
            .render({ agent, conversationId } as PromptInput, context);

    await render(ordinary, normal);
    assert.equal(liveMemory.mock.callCount(), 1);
    const forbidden = () => assert.fail("live effect");

    liveMemory.mock.mockImplementation(forbidden);
    t.mock.method(app.memory, "project", forbidden);
    t.mock.method(host.approvals, "request", forbidden);
    await app.setExtensionEnabled(owner(app), "nadi-evals.ts", true);
    await select(id, ["ask", "memory", "chat_search"]);
    const release = lease(id, "first", [{ role: "user", text: "Parent only" }]);
    const before = await resolve(id);

    assert.deepEqual(
        before.extensions.slice(-2).map((e) => e.name),
        [BOT_TRIAL_ISOLATION, TRIAL_EXTENSION_NAME],
    );
    await app.setExtensionEnabled(owner(app), "nadi-evals.ts", false);
    const after = await resolve(id);

    assert.ok(!after.extensions.some((e) => e.name === TRIAL_EXTENSION_NAME));
    assert.deepEqual(
        after.tools.map((tool) => tool.name),
        ["ask", "memory", "chat_search"],
    );
    assert.match(output(await run(after, "chat_search", { query: "parent" })), /Parent only/);
    assert.match(output(await run(after, "ask", { questions: [] })), /Nobody answered/);
    await run(before, "memory", { action: "add", text: "only here" });
    assert.match((await render(after))!, /only here/);
    await app.harness.commit((tx) => host.deriveTools(tx, id, child, undefined), context);
    assert.ok(host.inheritConversationEnv!(id, child));
    assert.equal(app.trialEnvOptions(child)?.memoryCards, undefined);
    assert.equal(app.trialEnvOptions(child)?.history, undefined);
    assert.ok(!(await resolve(child)).extensions.some((e) => e.name === BOT_TRIAL_ISOLATION));
    release();
    assert.equal(host.hasConversationEnv!(child), false);

    for (const agent of [before, after, await resolve(id)]) {
        await assert.rejects(
            run(agent, "ask", { questions: [] }),
            /unavailable in this eval trial/,
        );
        assert.equal(await render(agent), undefined);
    }

    const second = lease(id, "second");

    release();
    assert.equal(app.envFor(id), env);
    assert.equal(
        output(await run(await resolve(id), "memory", { action: "list" })),
        "No lessons yet.",
    );
    second();
    await app.setExtensionEnabled(owner(app), "nadi-samskara.ts", true);
    t.mock.method(host.samskara, "toolAccess", forbidden);
    await select(id, ["samsk_context"]);

    for (const seed of ["alpha", "beta"]) {
        const end = lease(id, seed);
        const result = output(await run(await resolve(id), "samsk_context"));

        assert.deepEqual(
            JSON.parse(result).cards.map((c: { body: string }) => c.body),
            [seed],
        );
        end();
    }
});

test("live tools and memory rendering never look up trial context", async () => {
    const { run, render, getContext } = fixture();

    await run(live, "memory", { action: "list" });
    await render(live);
    assert.equal(getContext.mock.callCount(), 0);
});

test("bot admission narrows inherited grants, rejects explicit failures and never contacts MCP", async (t) => {
    const { app, host } = await isolatedApp(t);

    await app.setExtensionEnabled(owner(app), "nadi-evals.ts", true);
    t.mock.method(host.mcpEval, "list", () => assert.fail("broker discovery"));
    const rejected = [
        "codemode",
        "team",
        "eval_mcp",
        "unknown",
        "bot_delegate",
        "browser",
        "classify",
        "vision_analyze",
        "samsk_get",
    ];
    const file = {
        name: "Scout",
        description: "Research",
        instructions: "",
        model: { selection: {} },
        path: "fixture",
        toolSelection: { tools: ["read", ...rejected], mcp: ["private:*"] },
    };
    const preview = (config: Parameters<typeof resolveBotHarness>[1]) =>
        resolveBotHarness(host, { network: "allow", ...config }, file, "faux/faux-1");
    const inherited = await preview({});

    assert.deepEqual(inherited.bot, {
        kind: "computer",
        id: "eval-bot:Scout",
        name: "Scout",
        role: "Research",
    });
    assert.deepEqual(inherited.tools, ["read", "chat_search"]);
    assert.deepEqual(inherited.stubbed, ["chat_search"]);
    assert.deepEqual(inherited.mcp, []);

    for (const name of rejected) {
        assert.ok(inherited.omitted.includes(name), name);
        await assert.rejects(preview({ tools: { agent: [name] } }), new RegExp(name));
    }

    await assert.rejects(preview({ mcp: ["private:*"] }), /MCP/);
    await assert.rejects(preview({ settings: { approvals: { mode: "manual" } } }), /approval/);
    assert.deepEqual((await preview({ tools: { agent: [] } })).tools, []);
    const both = await preview({
        settings: { codemode: true },
        subagents: {},
        tools: { agent: ["codemode", "team", "codemode"] },
    });

    assert.deepEqual(both.tools, ["codemode", "team"]);
    assert.ok(both.extensions.includes("noid-codemode-budget"));
    // Quick workers only: `team` with the engine it runs.
    assert.ok(both.extensions.includes("pocket-subagents"));
    assert.ok(both.extensions.includes("pocket-agent-teams"));
    const fallback = await resolveBotHarness(host, {}, undefined, "faux/faux-1");

    assert.equal(fallback.bot.id, "eval-bot:default");
    assert.ok(fallback.tools.includes("request_capability"));
    assert.ok(fallback.tools.includes("read"));
    const has = host.hasExtension;

    t.mock.method(host, "hasExtension", (name: string) => name !== "pocket-prompt" && has(name));
    await assert.rejects(preview({}), /pocket-prompt/);
});

test("bot exposure follows final selection, allowed vision overrides and owner-only classification", async (t) => {
    const { app, host } = await isolatedApp(t);

    await app.setExtensionEnabled(owner(app), "nadi-evals.ts", true);
    app.models.registerNativeProvider(
        createProvider({
            id: "probe",
            auth: { apiKey: { name: "Test", resolve: async () => ({ auth: {} }) } },
            models: [
                {
                    type: "classifier",
                    id: "choice",
                    name: "Choice",
                    provider: "probe",
                    api: "typesafe-system-one",
                    baseUrl: "http://127.0.0.1:0",
                    input: ["text"],
                    contextWindow: 128000,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                },
            ],
            classifiers: {
                "typesafe-system-one": {
                    classify: async () => assert.fail("preview called classifier"),
                },
            },
        }),
    );
    await app.models.refresh({ allowNetwork: false });
    app.config.setFunctionModel("classifyModel", "probe/choice");
    const preview = (config: Parameters<typeof resolveBotHarness>[1]) =>
        resolveBotHarness(host, config, undefined, "faux/faux-1");
    const direct = await preview({ tools: { agent: ["classify"] } });

    assert.deepEqual(direct.modelTools, ["classify"]);
    assert.deepEqual(
        (await preview({ tools: { agent: ["classify", "tool_search"] } })).deferredTools,
        ["classify"],
    );
    const hidden = await resolveBotHarness(
        host,
        { settings: { codemode: true } },
        {
            name: "Probe",
            description: "",
            instructions: "",
            path: "probe",
            model: { selection: {} },
            toolSelection: {
                tools: ["write", "read"],
                codemodeTools: ["write"],
                system: { chatSearch: false },
            },
            functionModels: {
                classifyModel: "faux/faux-2",
                visionModel: "faux/faux-vision",
                visionMode: "on-demand",
            },
        },
        "faux/faux-1",
    );

    assert.deepEqual(hidden.modelTools, ["read", "vision_analyze", "codemode"]);
    assert.deepEqual(hidden.tools, ["write", ...hidden.modelTools]);
    assert.equal(hidden.functionModels.classifyModel, "probe/choice");
});
