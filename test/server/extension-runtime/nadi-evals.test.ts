import {
    type App,
    cleanUp,
    context,
    home,
    lastText,
    loadTools,
    modelTexts,
    newSession,
    openApp,
    owner,
    recordCost,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import {
    chmodSync,
    createWriteStream,
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { dirname, join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
    createAssistantMessageEventStream,
    createProvider,
    type Api,
    type AssistantMessage,
    type Context,
    type Model,
    type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import {
    AgentDoc,
    CompactionEntry,
    configure,
    type ConversationId,
    SystemEntry,
    type TaskId,
    type ToolExecutionApi,
    type Tx,
} from "@earendil-works/pi-durable";
import { err, ExecutionError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { NadiApp } from "../../../src/server/app.ts";
import { Browsers } from "../../../src/server/browser.ts";
import { findBrowser } from "../../../src/server/browser/discovery.ts";
import { createHandler } from "../../../src/server/http.ts";
import type {
    NadiHost,
    QuickStartArgs,
    QuickWorkerEngine,
} from "../../../src/server/extension-runtime/host.ts";
import {
    BotPoliciesDoc,
    McpCatalogDoc,
    McpServersDoc,
    SessionsDoc,
    SubagentsDoc,
} from "../../../src/server/storage/docs.ts";
import createSubagents from "../../../src/server/extensions/subagents.ts";
import { McpExecConnection } from "../../../src/server/nadi/mcp/connections.ts";
import {
    EvalSandbox,
    type SandboxOptions,
} from "../../../src/server/extensions/nadi-evals/sandbox.ts";
import {
    answerChecks,
    freezeTrialConfiguration,
    sha256,
    type FrozenConfig,
} from "../../../src/server/extensions/nadi-evals/config.ts";
import {
    commandChecks,
    fileAssertions,
    traceChecks,
} from "../../../src/server/extensions/nadi-evals/checks.ts";
import { CLAUDE_CLI_PROVIDER } from "../../../src/server/nadi/function-models/claude-cli.ts";
import { RunsDoc } from "../../../src/server/extensions/nadi-evals/queue.ts";
import {
    EvalRunner,
    preview,
    saveTemplate,
    TemplatesDoc,
    type Run,
    type Template,
} from "../../../src/server/extensions/nadi-evals/runner.ts";
import {
    detectEV1bRequirements,
    evalMarkdown,
    exampleMarkdown,
    parseEval,
} from "../../../src/server/extensions/nadi-evals/template.ts";
import {
    approvalSubject,
    formatSingleTrial,
    type EvalCard,
} from "../../../src/server/extensions/nadi-evals/tool-views.ts";
import { defaultLimit } from "../../../src/server/runtime/limits.ts";
import { prepareWorkspace } from "../../../src/server/extensions/nadi-evals/workspace.ts";
import type { RunView } from "../../../src/server/extensions/nadi-evals/run-record.ts";
import { evalSummary } from "../../../src/server/extensions/nadi-evals/report.ts";
import { installTrialBudget } from "../../../src/server/extensions/nadi-evals/trial-worker.ts";
import { RadarDoc } from "../../../src/server/extensions/nadi-radar.ts";

// @ts-expect-error: a browser module, without types.
import * as evalUi from "../../../src/server/extensions/nadi-evals-ui/model.js";

const { deriveRunModel, parseSuitePreview } = evalUi;
const EXTENSION = "nadi-evals.ts";
const LUNA = "example-route/codex/gpt-6-luna";
const dataDir = join(root, "evals");
const hostSlot = globalThis as unknown as { evalFixtureHost: NadiHost };
let app: App;
let server: Server;
let failCardOnce: string | undefined;
let base: string;
let conversationId: ConversationId;
let botId: ConversationId;
let isolatedCalls: { prompt: string; systemPrompt?: string }[] = [];
const receipts: string[] = [];
const offeredTools: string[][] = [];
const offeredPrompts: string[] = [];
/** Team's guide line naming the models the owner allows quick workers, in the last prompt offered. */
let lastModelsGuide: string | undefined;
const askTool = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
    fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

function scriptedEvalTool(message: string) {
    const [kind, id = "", first, limit = "1"] = message.split(":");
    const runId = id ?? "";

    switch (kind) {
        case "inline-run": {
            const spec = { name: TEXT_SUITE, markdown: evalMarkdown(editableExample()) };
            const args = {
                neither: {},
                both: { templateId: TEXT_SUITE, spec },
                revision: { templateRevision: "old", spec },
            };

            return askTool("eval_run", {
                ...(id in args ? args[id as keyof typeof args] : { spec }),
                previewOnly: id !== "ask",
            });
        }

        case "codemode-preview":
            return askTool("codemode", {
                code: `text(await tools.eval_run({ templateId: "${CODEMODE_SUITE}", previewOnly: true }));`,
            });
        case "preview":
            return askTool("eval_run", { templateId: "tool-suite", previewOnly: true });
        case "run-card":
            return askTool("eval_run", { templateId: id || "tool-suite" });
        case "report-trials":
            return askTool("eval_report", {
                runId,
                view: "trials",
                offset: +(first ?? "0"),
                limit: +limit,
            });
        case "report-trial":
            return askTool("eval_report", {
                runId,
                view: "trial",
                trialId: first ?? "",
                maxAnswerChars: +limit,
            });
        case "report":
            return askTool("eval_report", { runId });
        default:
            return undefined;
    }
}

function delegatedEvalTool(message: string, offered: string[]) {
    if (message.includes("eval-offer-probe")) {
        return askTool("codemode", {
            code: `text({ offered: !!(await describeTool("eval_run")), direct: ${offered.includes("eval_run")} });`,
        });
    }

    if (message.includes("delegated-run")) {
        return askTool("eval_run", { templateId: TEXT_SUITE });
    }

    if (message.includes("delegated-list")) {
        return askTool("eval_list", { kind: "templates" });
    }
}

const liveReadTools: ReturnType<typeof getCurrentTools> = [];
const EVAL_CHILD_START = {
    action: "start",
    mode: "quick",
    name: "eval-child",
    message: "child draft",
};

/** Records the tools offered to the model, team's models guide for the frozen-models test and P1.2's live read tool. */
function noteOfferedTools(messages: Parameters<typeof getCurrentTools>[0], message: string) {
    const tools = getCurrentTools(messages);
    const offered = tools.map(({ name }) => name);

    lastModelsGuide =
        /allows team workers on these models[^\n]*/.exec(getCurrentSystemPrompt(messages))?.[0] ??
        "";
    offeredTools.push(offered);

    if (message.startsWith("P1.2 live control: ")) {
        liveReadTools.push(...tools.filter(({ name }) => name === "read"));
    }

    return offered;
}

const chat = scriptedModel((request) => {
    const { role, text } = lastText(request);
    const message = text.replace(/^(?:\[(?:from: [^\]]+|scheduled|via [^\]]+)\] )+/, "");
    const offered = noteOfferedTools(request.messages, message);

    offeredPrompts.push(getCurrentSystemPrompt(request.messages));

    if (role === "toolResult") {
        receipts.push(text);

        return fauxAssistantMessage("Done");
    }

    if (message === "probe-e" || message === "probe-r") {
        return message === "probe-e"
            ? askTool("bash", { command: "cat LIVE_ONLY_SENTINEL.txt 2>&1; cat trial-only.txt" })
            : askTool("read", { path: "trial-only.txt" });
    }

    if (message === "spawn") {
        return askTool("team", EVAL_CHILD_START);
    }

    if (message === "list") {
        return askTool("eval_list", { kind: "all", limit: 5 });
    }

    if (message === "codemode-list") {
        return askTool("codemode", {
            code: 'text(await tools.eval_list({ kind: "templates", limit: 10 }));',
        });
    }

    if (message === "get") {
        return askTool("eval_get", { templateId: "docker-skill-deliverable", maxChars: 400 });
    }

    if (message.startsWith("delegate-eval:")) {
        const [, profile = "", chatId = "new", brief = "delegated-list"] = message.split(":");

        return askTool("bot_delegate", {
            profile,
            brief,
            chat: chatId,
            reason: "Check eval templates",
        });
    }

    if (message.startsWith("delegate-two-wave:")) {
        const [, first = "", second = ""] = message.split(":");

        return askTool("bot_delegate", {
            profile: first,
            brief: `wave-one:${second}`,
            chat: "new",
            reason: "Wave one",
        });
    }

    if (message.includes("wave-one:")) {
        const next = /wave-one:([^\s<]+)/.exec(message)?.[1] ?? "";

        return fauxAssistantMessage(`WAVE_ONE_DONE:${next}`);
    }

    if (message.includes("WAVE_ONE_DONE:")) {
        const next = /WAVE_ONE_DONE:([^\s<]+)/.exec(message)?.[1] ?? "";

        return askTool("bot_delegate", {
            profile: next,
            brief: "delegated-list",
            chat: "new",
            reason: "Wave two",
        });
    }

    if (message.includes("Result of request ")) {
        return askTool("eval_list", { kind: "runs", limit: 2 });
    }

    if (message === "nested") {
        return askTool("nested_eval", {});
    }

    if (message.includes("draft")) {
        return askTool("eval_draft", {
            name: "tool-suite",
            markdown: evalMarkdown(editableExample()),
        });
    }

    return (
        delegatedEvalTool(message, offered) ??
        scriptedEvalTool(
            message.includes("@EvalBot inline-run:ask") ? "inline-run:ask" : message,
        ) ??
        fauxAssistantMessage("Noted")
    );
});
const luna = fauxProvider({
    provider: "example-route",
    models: [{ id: "codex/gpt-6-luna" }],
    tokensPerSecond: 2000,
});
const claudeCode = fauxProvider({
    provider: CLAUDE_CLI_PROVIDER,
    api: CLAUDE_CLI_PROVIDER,
    models: [{ id: "sonnet" }],
    tokensPerSecond: 2000,
});
const noCap = fauxProvider({
    provider: "no-cap",
    models: [{ id: "uncapped" }],
    tokensPerSecond: 2000,
});

Object.assign(noCap.models[0]!, { compat: { supportsMaxOutputTokens: false } });

let clockOffset = 0;
const open = () =>
    openApp(chat, dataDir, () => Date.now() + clockOffset, {
        configureModels: (models) => {
            models.registerNativeProvider(luna.provider);
            models.registerNativeProvider(claudeCode.provider);
            models.registerNativeProvider(noCap.provider);
        },
    });

const evalFixtureRequest: RequestListener = (request, response) => {
    if (failCardOnce && request.url?.includes(`/runs/${failCardOnce}?card=1`)) {
        failCardOnce = undefined;
        response.writeHead(503).end("{}");

        return;
    }

    void createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} })(
        request,
        response,
    );
};

before(async () => {
    const dropIns = join(dataDir, "extensions");

    mkdirSync(dropIns, { recursive: true });
    writeFileSync(
        join(dropIns, "eval-fixture.ts"),
        `
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
export default (host) => {
    globalThis.evalFixtureHost = host;
    return defineExtension({ name: "eval-fixture", tools: [defineTool({
        name: "nested_eval", description: "Call eval_run through a nested tool.", parameters: obj({}),
        execute: async (_args, api) => {
            const result = await api.executeTool("eval_run", { templateId: "tool-suite" }, BACKGROUND_CONTEXT);
            return { output: [{ type: "text", text: JSON.stringify(result) }] };
        },
    })] });
};`,
    );
    app = await open();
    assert.equal(app.loader.list().find(({ file }) => file === EXTENSION)?.enabled, false);
    await app.setExtensionEnabled(owner(app), "eval-fixture.ts", true);
    await app.setExtensionEnabled(owner(app), EXTENSION, true);
    conversationId = await newSession(app);
    botId = (
        await app.bots.create(owner(app), {
            name: "EvalBot",
            role: "Private eval drafting bot",
            instructions: "Draft eval suites.",
            color: "#7aa2f7",
            kind: "host",
            folder: work,
        })
    ).id;
    await app.commands.configure(botId, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    server = createServer(evalFixtureRequest);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/x/nadi-evals/`;
    luna.setResponses(
        Array.from({ length: 20 }, () => (request) => {
            const { text: prompt } = lastText(request);
            const systemPrompt = request.messages.some(
                ({ role, content }) =>
                    role === "system" && JSON.stringify(content).includes("Skill formatting"),
            );

            isolatedCalls.push({ prompt, ...(systemPrompt ? { systemPrompt: "formatting" } : {}) });

            return fauxAssistantMessage(
                systemPrompt
                    ? JSON.stringify({ id: prompt.includes("AX-17") ? "AX-17" : "BX-42" })
                    : "unformatted",
            );
        }),
    );
    // Runnable copies belong to the fixture, not to the app's model-free examples.
    const { templates } = await call<{ templates: Template[] }>("templates");

    await saveFixtureSuite(TEXT_SUITE);
    await saveFixtureSuite(
        DOCKER_SUITE,
        templates.find(({ id }) => id === "docker-skill-deliverable")!.markdown,
    );
});

after(async () => {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

async function call<T>(
    path: string,
    body?: object,
    {
        token = app.config.ownerToken,
        status = 200,
        header = true,
        method,
    }: { token?: string; status?: number; header?: boolean; method?: "DELETE" } = {},
) {
    const response = await fetch(`${base}${path}`, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: {
            authorization: `Bearer ${token}`,
            ...(header ? { "x-pocket": "1" } : {}),
            "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();

    assert.equal(response.status, status, `${path}: ${JSON.stringify(data).slice(0, 700)}`);

    return data as T;
}

function editableExample(markdown = exampleMarkdown) {
    const { arms, ...spec } = parseEval(markdown);

    return {
        ...spec,
        base: { ...spec.base, model: LUNA },
        arms: arms.map(({ name, overrides }) => ({ name, overrides })),
    };
}

const TEXT_SUITE = "fixture-text-suite";
const CODEMODE_SUITE = "fixture-codemode-card";
const DOCKER_SUITE = "fixture-docker-suite";
const saveFixtureSuite = async (name: string, markdown = exampleMarkdown) =>
    call<{ template: Template }>("templates", {
        name,
        markdown: evalMarkdown(editableExample(markdown)),
    });

const makePreview = async (templateId = TEXT_SUITE) =>
    (await call<{ run: Run }>("preview", { templateId })).run;
const approve = (run: Run) =>
    call<{ run: RunView }>(`runs/${run.id}/approve`, { manifestHash: run.manifestHash });
const details = (id: string) =>
    call<{ run: RunView; summary: ReturnType<typeof evalSummary>; markdown: string }>(`runs/${id}`);

function completionReply(outcome: "stop" | "error" | "aborted", paid: boolean) {
    const message = fauxAssistantMessage(
        outcome === "stop" ? [fauxToolCall("bash", {}), { type: "text", text: "answer" }] : [],
        { stopReason: outcome },
    );

    message.model = "faux-1";
    message.provider = "faux";
    message.usage.input = paid ? 5 : 0;
    message.usage.totalTokens = message.usage.input;
    message.usage.cost.total = paid ? 0.25 : 0;

    return message;
}

test("isolated completion sends one clean request and accounts for only reported usage", async (t) => {
    const host = hostSlot.evalFixtureHost;
    const payerId = owner(app).id;
    const controller = new AbortController();
    let outcome: "stop" | "error" | "aborted" = "stop";
    const request = {
        conversationId,
        payerId,
        model: "faux/faux-1",
        prompt: "isolated words",
        systemPrompt: "Only these instructions",
        maxOutputTokens: 87,
        signal: controller.signal,
    };

    const scripted: App["models"]["completeSimple"] = async (model, input, options) => {
        assert.equal(model.id, "faux-1");
        assert.deepEqual(
            input.messages.map(({ role, content }) => [role, content]),
            [["user", request.prompt]],
        );
        assert.equal(input.systemPrompt, request.systemPrompt);
        assert.equal(input.tools, undefined);
        assert.equal(options?.maxTokens, 87);
        assert.equal(options?.maxRetries, 0);
        assert.equal(options?.cacheRetention, "none");
        assert.equal(options?.signal, request.signal);

        if (outcome === "aborted") {
            controller.abort();
        }

        return completionReply(outcome, outcome !== "aborted");
    };

    const model = t.mock.method(app.models, "completeSimple", scripted);
    const before = app.spend.personSpent(payerId);
    const success = await host.completeIsolated(request);

    assert.equal(success.toolCallsRejected, true);
    assert.equal(success.text, "answer");
    assert.equal(success.usage?.input, 5);
    outcome = "error";
    assert.equal((await host.completeIsolated(request)).usage?.input, 5);
    outcome = "aborted";
    assert.equal((await host.completeIsolated(request)).usage, null);
    assert.equal(app.spend.personSpent(payerId), before + 0.5);
    await assert.rejects(
        host.completeIsolated({ ...request, model: "missing/model" }),
        /not available/,
    );
    const signIn = t.mock.method(app.providers, "needsSignIn", () => true);

    await assert.rejects(host.completeIsolated(request), /sign-in/);
    signIn.mock.restore();
    await app.spend.setSessionBudget(owner(app), conversationId, 0.25);
    await assert.rejects(
        host.completeIsolated({ ...request, signal: new AbortController().signal }),
        /spend limit/,
    );
    assert.equal(model.mock.callCount(), 3);
    await app.spend.setSessionBudget(owner(app), conversationId, null);
    await assert.rejects(
        host.completeIsolated({ ...request, model: `${CLAUDE_CLI_PROVIDER}/sonnet` }),
        /maxOutputTokens/,
    );
    await assert.rejects(
        host.completeIsolated({ ...request, model: "no-cap/uncapped" }),
        /maxOutputTokens/,
    );
});

test("isolated completion sends maxTokens on the provider wire request", async (t) => {
    const bodies: Record<string, unknown>[] = [];
    const wire = createServer(async (request, response) => {
        const chunks: Buffer[] = [];

        for await (const chunk of request) {
            chunks.push(chunk as Buffer);
        }

        bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
        const reply = {
            id: "wire-1",
            choices: [{ index: 0, delta: { content: "wire-ok" }, finish_reason: "stop" }],
        };

        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`);
    });

    await new Promise<void>((resolve) => wire.listen(0, "127.0.0.1", resolve));
    t.after(() => {
        app.models.unregisterProvider("eval-wire");
        wire.closeAllConnections();
        wire.close();
    });
    const { port } = wire.address() as { port: number };

    app.models.registerProvider("eval-wire", {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: "openai-completions",
        apiKey: "fixture-only",
        models: [
            {
                id: "cap-check",
                name: "Wire Cap Check",
                input: ["text"],
                reasoning: false,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 100_000,
                maxTokens: 4096,
            },
        ],
    });
    const result = await hostSlot.evalFixtureHost.completeIsolated({
        conversationId,
        payerId: owner(app).id,
        model: "eval-wire/cap-check",
        prompt: "wire prompt",
        systemPrompt: "wire system",
        maxOutputTokens: 87,
        signal: new AbortController().signal,
    });

    assert.equal(result.text, "wire-ok");
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0]?.max_completion_tokens ?? bodies[0]?.max_tokens, 87);
    assert.equal(bodies[0]?.tools, undefined);
});

async function send(text: string, target = botId, user = owner(app), via?: string) {
    const { submissionId } = await app.commands.submit(
        target,
        user,
        { text, requestId: crypto.randomUUID() },
        via,
    );

    await (await app.harness.submission(submissionId, context))!.wait(context);
}

const refused = /Evals tools require a direct message from the owner/;

test("fresh Evals admit no repository or model until an owner chooses one", async (t) => {
    const cleanHome = join(root, "eval-clean-home");

    const homeVar = process.platform === "win32" ? "USERPROFILE" : "HOME";
    const originalHome = process.env[homeVar];

    process.env[homeVar] = cleanHome;
    t.after(() => {
        if (originalHome === undefined) {
            delete process.env[homeVar];
        } else {
            process.env[homeVar] = originalHome;
        }
    });
    const { templates } = await call<{ templates: Template[] }>("templates");
    const examples = templates.filter(({ id }) =>
        ["skill-text-ab", "docker-skill-deliverable"].includes(id),
    );

    assert.equal(examples.length, 2);
    assert.deepEqual(await call("settings"), {
        settings: { evalsRoot: join(cleanHome, "nadi-evals"), repoRoots: [], concurrency: 1 },
    });

    for (const template of examples) {
        assert.equal(parseEval(template.markdown).base.model, undefined);
        const refusal = await call<{ error: string }>(
            "preview",
            { templateId: template.id },
            { status: 400 },
        );

        assert.match(refusal.error, /needs (?:an explicit model|a model)/);
    }

    assert.deepEqual(await call("runs"), { runs: [] });
    assert.equal(isolatedCalls.length, 0);
});

test("eval tools are offered only in private bot sessions on direct owner turns and never dispatch", async () => {
    const guest = app.config.addUser("Guest", "guest");
    const scoped = app.config.addUser("Scoped", "guest", [String(conversationId)]);
    const seeded = await call<{ templates: Template[]; defaultConversationId: string }>(
        "templates",
    );

    assert.equal(seeded.defaultConversationId, String(conversationId));
    assert.equal(seeded.templates[0]?.id, "skill-text-ab");
    // Standard owner-only routes are hidden (404) from a signed-in guest; a missing CSRF header is 403.
    await call("templates", undefined, { token: guest.token, status: 404 });
    await call("templates", undefined, { token: scoped.token, status: 404 });
    await call(
        "preview",
        { templateId: "skill-text-ab" },
        { token: guest.token, header: false, status: 403 },
    );
    // An ordinary shareable session never even receives eval_draft/eval_run in its offered tools.
    await send("check-tools", conversationId);
    const sharedOffered = offeredTools.at(-1) ?? [];

    assert.equal(sharedOffered.includes("eval_draft"), false);
    assert.equal(sharedOffered.includes("eval_run"), false);
    await send("guest draft", conversationId, guest.user);
    assert.match(receipts.at(-1)!, /not found|not available|not enabled|Evals tools/i);
    // Inside a private bot session, external webhooks and non-codemode nested calls are refused, while internal owner bot turns work.
    await send("list", botId, owner(app), "Another bot");
    assert.match(receipts.at(-1)!, /"skill-text-ab"/);
    const { submissionId: hookSub } = await app.commands.submit(
        botId,
        owner(app),
        { text: "draft", requestId: "hook-eval-ext" },
        "webhook External",
    );

    await (await app.harness.submission(hookSub, context))!.wait(context);
    assert.match(receipts.at(-1)!, refused);
    const schedule = await app.commands.schedule(botId, owner(app), {
        when: "in 10m list",
        zone: "UTC",
    });
    const count = receipts.length;

    await app.commands.runSchedule(botId, owner(app), schedule.id);
    await until(() => receipts.length > count, "routine tool reply");
    assert.match(receipts.at(-1)!, /"skill-text-ab"/);
    await until(() => !app.isBusy(botId), "routine turn to finish");
    await send("draft", botId);
    assert.equal(offeredTools.at(-2)?.includes("eval_draft"), true);
    assert.equal(offeredTools.at(-2)?.includes("eval_run"), true);
    assert.match(receipts.at(-1)!, /"templateId":"tool-suite"/);
    await send("nested", botId);
    assert.match(receipts.at(-1)!, refused);
    await send("preview", botId);
    assert.match(receipts.at(-1)!, /^\{"runId":/);
    const output = JSON.parse(receipts.at(-1)!) as {
        runId: string;
        manifestHash: string;
        next: string;
    };
    const { run } = await details(output.runId);

    await call(
        `runs/${run.id}/approve`,
        { manifestHash: run.manifestHash },
        { token: guest.token, status: 404 },
    );
    assert.equal(run.state, "preview");
    assert.equal(run.manifestHash, output.manifestHash);
    assert.match(output.next, /Approve & Run/);
    assert.equal(isolatedCalls.length, 0);
});

test("a subagent cannot draft an eval", async () => {
    await send("spawn", botId);
    const child = app.subagents().find(({ name }) => name === "eval-child")!.conversationId;

    await until(
        async () =>
            (await modelTexts(app, child)).some((text) =>
                /Evals tools require|not found|not available|not enabled/i.test(text),
            ),
        "subagent tool refusal",
    );
});

test("legacy templates preview untouched; saves require the canonical fence", async () => {
    const name = "old-fence-suite";
    const canonical = evalMarkdown(editableExample());
    const legacy = canonical.replace("```nadi-eval", "```noid-eval");
    const revision = sha256(legacy);

    assert.match(canonical, /^```nadi-eval$/m);
    await app.harness.commit(async (tx) => {
        (await tx.doc(TemplatesDoc)).templates.push({
            id: name,
            name,
            markdown: legacy,
            revision,
            updatedAt: 1,
        });
    }, context);
    await makePreview(name);
    const { templates } = await call<{ templates: Template[] }>("templates");
    const stored = templates.find(({ id }) => id === name);

    assert.equal(stored?.markdown, legacy);
    assert.equal(stored?.revision, revision);
    await call("templates", { name: "old-fence-create", markdown: legacy }, { status: 400 });
    await call(
        "templates",
        { name, markdown: legacy, expectedRevision: revision },
        { status: 400 },
    );
    await call("templates", { name, markdown: canonical, expectedRevision: revision });
});

test("template saves require expectedRevision and preview refuses uncapped adapters", async () => {
    const spec = editableExample();
    const { template } = await call<{ template: Template }>("templates", {
        name: "cas-suite",
        markdown: evalMarkdown(spec),
    });

    await call("templates", { name: "cas-suite", markdown: evalMarkdown(spec) }, { status: 409 });
    await call(
        "templates",
        { name: "cas-suite", markdown: evalMarkdown(spec), expectedRevision: "stale" },
        { status: 409 },
    );
    await call(
        "templates",
        { name: "brand-new-suite", markdown: evalMarkdown(spec), expectedRevision: "stale" },
        { status: 409 },
    );
    const updated = await call<{ template: Template }>("templates", {
        name: "cas-suite",
        markdown: `${evalMarkdown(spec)}\n`,
        expectedRevision: template.revision,
    });

    assert.notEqual(updated.template.revision, template.revision);
    const claudeSpec = editableExample();

    claudeSpec.base.model = `${CLAUDE_CLI_PROVIDER}/sonnet`;
    const { template: claudeTpl } = await call<{ template: Template }>("templates", {
        name: "claude-cap-suite",
        markdown: evalMarkdown(claudeSpec),
    });

    await call("preview", { templateId: claudeTpl.id }, { status: 400 });
});

test("HTTP approval freezes both arms and checks each case; old incompatible previews cannot dispatch", async () => {
    const { template: approvedSuite } = await saveFixtureSuite("approval-suite");
    const spec = editableExample();

    spec.cases[1]!.requirements = { network: "deny" };
    const { template, requiresEV1b } = await call<{ template: Template; requiresEV1b: string[] }>(
        "templates",
        { name: "network-suite", markdown: evalMarkdown(spec) },
    );
    const blocked = await makePreview(approvedSuite.id);

    assert.match(requiresEV1b.join(), /network/);
    // Legacy EV1a recorded an ineligible preview instead of preparing Docker inputs.
    await app.harness.commit(async (tx) => {
        const stored = (await tx.doc(RunsDoc)).runs.find(({ id }) => id === blocked.id)!;

        stored.requiresEV1b = requiresEV1b;
    }, context);
    await call(
        `runs/${blocked.id}/approve`,
        { manifestHash: blocked.manifestHash },
        { status: 409 },
    );
    await call("preview", { templateId: template.id, templateRevision: "old" }, { status: 409 });
    await call("preview", { templateId: template.id, conversationId: "99999999" }, { status: 404 });
    const preview = await makePreview(approvedSuite.id);

    assert.equal(preview.executorVersion, "ev1a-v1");
    assert.equal(preview.cost.maxCalls, 4);
    assert.ok(preview.trials.every((trial) => trial.materialized.model === LUNA));
    await call(`runs/${preview.id}/approve`, { manifestHash: "wrong" }, { status: 409 });
    assert.equal(isolatedCalls.length, 0);
    const { run: running } = await approve(preview);

    assert.ok(running.taskId);
    await app.harness.waitForTask(Number(running.taskId) as TaskId, context);
    const { run, summary, markdown } = await details(preview.id);

    assert.equal(run.state, "done");
    assert.equal(isolatedCalls.length, 4);
    assert.equal(isolatedCalls[0]?.prompt, isolatedCalls[1]?.prompt);
    assert.equal(isolatedCalls[2]?.prompt, isolatedCalls[3]?.prompt);
    assert.deepEqual(
        isolatedCalls.map(({ systemPrompt }) => !!systemPrompt),
        [false, true, false, true],
    );
    assert.equal(summary.completedTrials, 4);
    assert.deepEqual(
        summary.arms.map(({ passCount, deltaPassed }) => [passCount, deltaPassed]),
        [
            [0, 0],
            [2, 2],
        ],
    );
    assert.match(markdown, /Paired trials/);
    assert.match(markdown, new RegExp(preview.templateRevision));
    const rating = { verdict: "better", note: "Both synthetic IDs extracted." };

    assert.deepEqual(
        (await call<{ run: Run }>(`runs/${preview.id}/rate`, rating)).run.rating,
        rating,
    );
    await call(
        `runs/${preview.id}/approve`,
        { manifestHash: preview.manifestHash },
        { status: 409 },
    );
});

test("report pages pin the manifest and preserve full summary totals", async () => {
    const preview = await makePreview();
    const { run, summary, markdown } = await details(
        `${preview.id}?offset=2&limit=1&manifestHash=${preview.manifestHash}`,
    );

    assert.equal(run.trials.length, 1);
    assert.equal(run.trials[0]?.caseIndex, 1);
    assert.equal(summary.totalTrials, 4);
    assert.match(markdown, /### ticket \/ baseline/);
    assert.doesNotMatch(markdown, /### shipment/);
    await call(`runs/${preview.id}?manifestHash=wrong`, undefined, { status: 409 });
});

test("approval refuses trial inputs that no longer match the sealed digest", async () => {
    const run = await makePreview();
    const calls = isolatedCalls.length;

    await app.harness.commit(async (tx) => {
        const stored = (await tx.doc(RunsDoc)).runs.find(({ id }) => id === run.id)!;

        stored.trials[0]!.materialized.prompt = "changed after preview";
    }, context);
    await call(`runs/${run.id}/approve`, { manifestHash: run.manifestHash }, { status: 409 });
    assert.equal(isolatedCalls.length, calls);
});

test("archive and restore keep a frozen run readable and preserve its manifest", async () => {
    const run = await makePreview();
    const path = `runs/${run.id}/archive`;
    const guest = app.config.addUser("Eval lifecycle guest", "guest");

    const archivedInList = async () => {
        const { runs } = await call<{ runs: { id: string; archived: boolean }[] }>("runs");

        return runs.find(({ id }) => id === run.id)?.archived;
    };

    assert.equal(await archivedInList(), false);
    await call(path, { archived: true }, { token: guest.token, status: 404 });
    await call(path, { archived: "true" }, { status: 400 });
    await call(path, { archived: true });
    assert.equal(await archivedInList(), true);
    assert.equal((await details(run.id)).run.archived, true);
    assert.equal((await details(run.id)).run.manifestHash, run.manifestHash);
    await call(path, { archived: false });
    assert.equal(await archivedInList(), false);
    assert.equal((await details(run.id)).run.manifestHash, run.manifestHash);
});

test("deleting a run removes its record and only its verified artifact directory", async () => {
    await call("settings", { evalsRoot: evalStorage });
    await saveFixtureSuite("delete-run-fixture", (await detailsForTemplate(DOCKER_SUITE)).markdown);
    const run = await makePreview("delete-run-fixture");
    const path = `runs/${run.id}`;
    const guest = app.config.addUser("Eval delete guest", "guest");

    assert.ok(run.runDir && existsSync(run.runDir));
    await call(path, undefined, { method: "DELETE", token: guest.token, status: 404 });
    assert.equal((await details(run.id)).run.id, run.id);
    assert.ok(existsSync(run.runDir));
    await call(path, undefined, { method: "DELETE" });
    await call(path, undefined, { status: 404 });
    assert.equal(existsSync(run.runDir), false);

    const spoof = await makePreview("delete-run-fixture");
    const sentinel = writeFixture(join(root, "outside-eval-root", "keep.txt"), "keep");

    await app.harness.commit(async (tx) => {
        const stored = (await tx.doc(RunsDoc)).runs.find(({ id }) => id === spoof.id)!;

        stored.runDir = join(sentinel, "..");
    }, context);
    await call(`runs/${spoof.id}`, undefined, { method: "DELETE" });
    await call(`runs/${spoof.id}`, undefined, { status: 404 });
    assert.equal(readFileSync(sentinel, "utf8"), "keep");
    assert.ok(spoof.runDir && existsSync(spoof.runDir));
});

async function detailsForTemplate(id: string) {
    const { templates } = await call<{ templates: Template[] }>("templates");
    const template = templates.find((item) => item.id === id);

    assert.ok(template, `Missing suite ${id}`);

    return template;
}

test("suite archive, restore and delete never change its historical run", async (t) => {
    const { template } = await saveFixtureSuite("suite-lifecycle");
    const run = await makePreview(template.id);
    const path = `templates/${template.id}`;
    const guest = app.config.addUser("Eval suite guest", "guest");

    await call(`${path}/archive`, { archived: true }, { token: guest.token, status: 404 });
    await call(path, undefined, { method: "DELETE", token: guest.token, status: 404 });
    await call(`${path}/archive`, { archived: true });
    assert.equal((await detailsForTemplate(template.id)).archived, true);
    assert.equal((await detailsForTemplate(template.id)).revision, template.revision);
    await call("templates", {
        name: template.name,
        markdown: template.markdown,
        expectedRevision: template.revision,
    });
    assert.equal((await detailsForTemplate(template.id)).archived, true);
    await call(`${path}/archive`, { archived: false });
    assert.equal((await detailsForTemplate(template.id)).archived, false);
    await call(path, undefined, { method: "DELETE" });
    await call(path, undefined, { method: "DELETE", status: 404 });
    await call(`${path}/archive`, { archived: false }, { status: 404 });

    const { templates } = await call<{ templates: Template[] }>("templates");
    const historical = (await details(run.id)).run;

    assert.ok(!templates.some(({ id }) => id === template.id));
    assert.deepEqual(historical.spec, run.spec);
    assert.equal(historical.manifestHash, run.manifestHash);

    const starter = await detailsForTemplate("docker-skill-deliverable");

    t.after(() =>
        app.harness.commit(async (tx) => {
            (await tx.doc(TemplatesDoc)).templates.push(starter);
        }, context),
    );
    await call(`templates/${starter.id}`, undefined, { method: "DELETE" });
    const afterDelete = await call<{ templates: Template[] }>("templates");

    assert.ok(!afterDelete.templates.some(({ id }) => id === starter.id));
});

const storedRun = async (id: string) =>
    (await app.harness.snapshot(RunsDoc, context))!.runs.find((run) => run.id === id)!;

async function waitForEval(id: string) {
    await until(async () => (await storedRun(id)).state === "done", `eval ${id} drained`);
    await app.harness.waitForTask(Number((await storedRun(id)).taskId) as TaskId, context);
}

test("Stop ignores the late result and drains only after the active call exits", async (t) => {
    let dispatchedDone = false;
    const dispatched = Promise.withResolvers<AbortSignal>();
    const complete = Promise.withResolvers<ReturnType<typeof completionReply>>();

    const scripted: App["models"]["completeSimple"] = async (_model, _input, options) => {
        if (dispatchedDone) {
            return completionReply("stop", false);
        }

        dispatchedDone = true;
        dispatched.resolve(options!.signal!);

        return complete.promise;
    };

    const model = t.mock.method(app.models, "completeSimple", scripted);
    const preview = await makePreview();
    const other = await makePreview();
    const before = app.spend.personSpent(owner(app).id);
    const { run } = await approve(preview);
    const signal = await dispatched.promise;

    assert.equal((await details(run.id)).run.trials[0]?.phase, "dispatching");
    assert.equal((await approve(other)).run.state, "queued");
    const path = `runs/${run.id}`;

    try {
        await call(`${path}/archive`, { archived: true }, { status: 409 });
        await call(path, undefined, { method: "DELETE", status: 409 });
        assert.equal((await call<{ run: Run }>(`${path}/stop`, {})).run.state, "cancelled");
        assert.equal(signal.aborted, true);
        await call(path, undefined, { method: "DELETE", status: 409 });
        assert.equal((await storedRun(other.id)).state, "queued");
        assert.equal(model.mock.callCount(), 1);
    } finally {
        complete.resolve(completionReply("stop", true));
    }

    await app.harness.waitForTask(Number(run.taskId) as TaskId, context);
    const stopped = (await details(run.id)).run;

    assert.equal(stopped.state, "cancelled");
    assert.equal(stopped.trials[0]?.usage, null);
    assert.equal(app.spend.personSpent(owner(app).id), before + 0.25);
    await waitForEval(other.id);
});

test("FIFO positions, guards and automatic completion drain use the same queue", async (t) => {
    const first = await makePreview();
    const second = await makePreview();
    const third = await makePreview();
    const release = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let calls = 0;

    t.mock.method(app.models, "completeSimple", async () => {
        await (++calls <= first.trials.length ? release.promise : finish.promise);

        return completionReply("stop", false);
    });

    try {
        await approve(first);
        assert.equal((await approve(second)).run.queuePosition, 1);
        assert.equal((await approve(third)).run.queuePosition, 2);
        const { runs } = await call<{ runs: RunView[] }>("runs");

        assert.equal(runs.find(({ id }) => id === second.id)?.queuePosition, 1);
        assert.equal((await details(third.id)).run.queuePosition, 2);
        const path = `runs/${second.id}`;

        assert.equal((await call<RunView>(`${path}?card=1`)).queuePosition, 1);

        for (const [action, body] of [
            ["approve", { manifestHash: second.manifestHash }],
            ["archive", { archived: true }],
            ["rate", { verdict: "better", note: "" }],
            ["case-rating", { caseIndex: 0, label: "cant_tell" }],
            ["stop", {}],
            ["regrade", {}],
        ] as const) {
            await call(`${path}/${action}`, body, { status: 409 });
        }

        await call(path, undefined, { method: "DELETE", status: 409 });
        release.resolve();
        await until(
            async () => (await storedRun(second.id)).state === "running",
            "FIFO head started",
        );
        assert.equal((await details(third.id)).run.queuePosition, 1);
        await call(`${path}/dequeue`, {}, { status: 409 });
        assert.equal((await storedRun(second.id)).state, "running");
    } finally {
        release.resolve();
        finish.resolve();
    }

    await waitForEval(third.id);
    assert.equal((await storedRun(second.id)).state, "done");
    assert.equal(calls, first.trials.length + second.trials.length + third.trials.length);
});

test("owner dequeue and clear restore queued approvals without touching the active eval", async (t) => {
    const guest = app.config.addUser("Eval queue guest", "guest");
    const release = Promise.withResolvers<void>();

    t.mock.method(app.models, "completeSimple", async () => {
        await release.promise;

        return completionReply("stop", false);
    });
    const active = await makePreview();
    const other = await makePreview();
    const path = `runs/${other.id}/dequeue`;

    try {
        await approve(active);
        await approve(other);
        await call(path, {}, { token: guest.token, status: 404 });
        const { run } = await call<{ run: Run }>(path, {});

        assert.equal(run.state, "preview");
        assert.ok(!("queuedAt" in run || "queuedFrom" in run));
        await approve(other);
        await approve(await makePreview());
        await call("queue/clear", {}, { token: guest.token, status: 404 });
        const { cleared, runs } = await call<{ cleared: number; runs: Run[] }>("queue/clear", {});

        assert.equal(cleared, 2);
        assert.deepEqual(
            runs.map((r) => r.state),
            ["preview", "preview"],
        );
        assert.equal((await storedRun(other.id)).state, "preview");
        assert.equal((await storedRun(active.id)).state, "running");
    } finally {
        release.resolve();
    }

    await waitForEval(active.id);
});

test("Stop all holds approvals; Resume all skips deleted chats and changed inputs, not frozen history", async (t) => {
    const chat = await newSession(app);
    const { run: removed } = await call<{ run: Run }>("preview", {
        templateId: TEXT_SUITE,
        conversationId: chat,
    });
    const changed = await makePreview();
    const { template } = await saveFixtureSuite("queued-history");
    const good = await makePreview(template.id);

    t.mock.method(app.models, "completeSimple", async () => completionReply("stop", false));
    await app.pauseAll.stopAll(owner(app));

    try {
        for (const run of [removed, changed, good]) {
            assert.equal((await approve(run)).run.state, "queued");
        }

        await app.commands.updateSession(chat, owner(app), { archived: true });
        const [deleted] = await app.sessionCleanup.remove(owner(app).id, [Number(chat)]);

        assert.equal(deleted?.done, true);
        await app.harness.commit(async (tx) => {
            (await tx.doc(RunsDoc)).runs.find((r) => r.id === changed.id)!.manifestHash = "invalid";
        }, context);
        await call(`templates/${template.id}`, undefined, { method: "DELETE" });
        assert.equal((await storedRun(good.id)).taskId, undefined);
    } finally {
        app.pauseAll.resumeAll();
    }

    await waitForEval(good.id);

    for (const run of [removed, changed]) {
        const restored = await storedRun(run.id);

        assert.equal(restored.state, "preview");
        assert.equal(restored.taskId, undefined);
        assert.equal(restored.queuedAt, undefined);
    }
});

test("reopen drains queued approvals by timestamp then id without a browser read", async () => {
    const previews = [await makePreview(), await makePreview()].sort((a, b) =>
        a.id.localeCompare(b.id),
    );

    await app.pauseAll.stopAll(owner(app));

    for (const preview of [...previews].reverse()) {
        await approve(preview);
    }

    await app.harness.commit(async (tx) => {
        for (const run of (await tx.doc(RunsDoc)).runs) {
            if (run.state === "queued") {
                run.queuedAt = 123;
            }
        }
    }, context);
    await app.close();
    app = await open();
    await waitForEval(previews[1]!.id);
    const first = await storedRun(previews[0]!.id);
    const second = await storedRun(previews[1]!.id);

    assert.equal(first.state, "done");
    assert.ok(Number(first.taskId) < Number(second.taskId));
});

async function stageRestart(run: Run, dispatching = 1) {
    const docker = run.executorVersion === "ev1b-v1";
    const task = new EvalRunner(hostSlot.evalFixtureHost).task;

    // Persist the exact crash boundary with the handler absent, so it cannot run until reopening the database.
    await app.setExtensionEnabled(owner(app), EXTENSION, false);
    const id = await app.harness.commit(async (tx) => {
        const stored = (await tx.doc(RunsDoc)).runs.find(({ id }) => id === run.id)!;
        const id = await tx.createTask(
            task,
            { runId: run.id },
            {
                ownership: { kind: "conversation" },
                conversationId,
                background: true,
                ...(docker ? { abandonOnRestart: true } : {}),
            },
        );

        stored.state = "running";
        stored.taskId = String(id);

        for (const trial of stored.trials.slice(0, dispatching)) {
            trial.phase = "dispatching";
        }

        return id;
    }, context);

    app.config.setExtensionEnabled(EXTENSION, true);
    await app.close();
    app = await open();

    return id;
}

test("restart pauses a dispatching run without a second paid call; orphaned runs reconcile on read", async () => {
    const run = await makePreview();
    const before = isolatedCalls.length;
    const id = await stageRestart(run);

    await app.harness.waitForTask(id, context);
    const { run: paused, summary } = await details(run.id);

    assert.equal(paused.state, "paused");
    assert.equal(paused.trials[0]?.outcome, "interrupted");
    assert.equal(paused.trials[0]?.usage, null);
    assert.equal(paused.trials[1]?.phase, "pending");
    assert.equal(summary.arms[0]?.unknownUsageCount, 1);
    assert.match(paused.trials[0]?.detail ?? "", /spend totals may include/);
    assert.equal(isolatedCalls.length, before);
    const path = `runs/${run.id}/resume`;

    const guest = app.config.addUser("Eval resume guest", "guest");

    await call(path, { manifestHash: run.manifestHash }, { token: guest.token, status: 404 });
    await call(`runs/${run.id}/case-rating`, { caseIndex: 0, label: "cant_tell" });
    await call(`runs/${run.id}/regrade`, { answerChecks: [{ contains: "never dispatched" }] });
    await call(path, { manifestHash: "wrong" }, { status: 409 });
    await app.pauseAll.stopAll(owner(app));

    try {
        const queued = await call<{ run: Run }>(path, { manifestHash: run.manifestHash });

        assert.equal(queued.run.state, "queued");
        const { run: restored } = await call<{ run: Run }>(`runs/${run.id}/dequeue`, {});

        assert.equal(restored.state, "paused");
        assert.equal(restored.queuedFrom, undefined);
        assert.deepEqual(restored.trials, paused.trials);
    } finally {
        app.pauseAll.resumeAll();
    }

    const resumes = await Promise.all(
        [0, 1].map(() =>
            fetch(`${base}${path}`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "x-pocket": "1",
                    "content-type": "application/json",
                },
                body: JSON.stringify({ manifestHash: run.manifestHash }),
            }),
        ),
    );

    assert.deepEqual(resumes.map(({ status }) => status).sort(), [200, 409]);
    const { run: admitted } = (await resumes.find(({ ok }) => ok)!.json()) as { run: Run };

    assert.notEqual(admitted.taskId, String(id));
    await app.harness.waitForTask(Number(admitted.taskId) as TaskId, context);
    const { run: resumed } = await details(run.id);

    assert.equal(resumed.state, "done");
    assert.equal(resumed.manifestHash, run.manifestHash);
    assert.deepEqual(resumed.trials[0], paused.trials[0]);
    assert.equal(isolatedCalls.length, before + run.trials.length - 1);
    assert.equal(
        isolatedCalls
            .slice(before)
            .filter(({ prompt }) => prompt === resumed.trials[0]?.materialized.prompt).length,
        1,
    );
    const orphan = await makePreview();

    await app.harness.commit(async (tx) => {
        const stored = (await tx.doc(RunsDoc)).runs.find(({ id }) => id === orphan.id)!;

        stored.state = "running";
    }, context);
    const { runs } = await call<{ runs: { id: string; state: string }[] }>("runs");

    assert.equal(runs.find(({ id }) => id === orphan.id)?.state, "paused");
    await call(`runs/${orphan.id}/stop`, {});
    await call(`runs/${orphan.id}/resume`, { manifestHash: orphan.manifestHash }, { status: 409 });
    assert.equal(isolatedCalls.length, before + run.trials.length - 1);
});

test("eval JSON errors distinguish syntax, duplicate keys and schema fields", () => {
    const hint = /See eval_get\(\{ templateId: "skill-text-ab" \}\)/;

    for (const [markdown, reason] of [
        ["```nadi-eval\nsecret-draft\n```", /^Invalid nadi-eval JSON: .+/],
        [
            exampleMarkdown.replace('"runs": 1', '"runs": 1, "runs": 2'),
            /duplicate key.*line \d+, column \d+/i,
        ],
        [
            evalMarkdown({ ...editableExample(), cases: [{ name: "shipment" }], runs: 0 }),
            /(?=.*cases\[0\]\.task is required)(?=.*runs: expected >= 1)/,
        ],
    ] as const) {
        assert.throws(
            () => parseEval(markdown),
            (error: Error) => {
                assert.match(error.message, reason);
                assert.match(error.message, hint);
                assert.doesNotMatch(error.message, /secret-draft/);

                return true;
            },
        );
    }
});

test("the Markdown parser rejects extra fences and unbounded regex/schema checks", () => {
    const legacy = exampleMarkdown.replace("```nadi-eval", "```noid-eval");

    for (const extra of [legacy, exampleMarkdown, "```noid-eval\n{}"]) {
        assert.throws(() => parseEval(`${exampleMarkdown}\n${extra}`), /exactly one closed/);
    }

    assert.throws(
        () => parseEval(legacy.replace('"runs": 1', '"runs": 1, "runs": 2')),
        /duplicate/,
    );
    const spec = editableExample();

    const quantified = ["^(a+)+$", "(a|a)+$", "((a|b))+", "(a|b){2,}", "^(a+|b)$"];

    for (const regex of [...quantified, "(a|b)\\1", "a|\\p{L}", "a|".repeat(32) + "a"]) {
        spec.answerChecks = [{ regex }];
        assert.throws(() => parseEval(evalMarkdown(spec)), /fixed-width atoms/);
    }

    for (const [regex, answer] of [
        ["^(yes|no)$", "no"],
        ["^(PASS|FAIL|SKIP)$", "SKIP"],
        ["^yes$|^no$", "yes"],
        ["^(?:a|b)$", "b"],
    ] as const) {
        spec.answerChecks = [{ regex }];
        parseEval(evalMarkdown(spec));
        assert.ok(answerChecks([{ regex }], answer)[0]?.passed);
        assert.equal(answerChecks([{ regex }], answer + "!")[0]?.passed, false);
    }

    spec.answerChecks = [{ schema: { pattern: "^(a+)+$" } }];
    assert.throws(() => parseEval(evalMarkdown(spec)), /keyword pattern/);
});

const chromium = findBrowser();

async function evalBrowserPage(t: TestContext, label: string) {
    const browsers = new Browsers({
        dataDir: join(root, label),
        executable: chromium!,
        load: async () => undefined,
        save: () => {},
    });

    t.after(() => browsers.closeAll({ final: true }));

    const page = await browsers.open(1);

    await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
    await page.navigate(
        new URL(`/login?token=${encodeURIComponent(app.config.ownerToken)}`, base).href,
    );

    return page;
}

async function previewFixtureSuite(
    page: Awaited<ReturnType<typeof evalBrowserPage>>,
    name: string,
) {
    await page.evaluate(`
        const titles = document.querySelectorAll('[aria-label="Suites"] .ev-row-title');
        const title = [...titles].find((el) => el.textContent === ${JSON.stringify(name)});
        title.closest('button').click();
    `);
    await page.click({ label: "Preview run" });
    assert.ok(await page.waitFor({ text: "Approve & Run" }));
    await page.click({ selector: ".ev-preview-strip .ev-fold-btn" });
    assert.ok(await page.waitFor({ selector: ".ev-preview-strip .ev-frozen-item" }));
    const { runs } = await call<{ runs: Pick<Run, "id" | "templateId" | "state">[] }>("runs");
    const preview = runs.find((run) => run.templateId === name && run.state === "preview");

    assert.ok(preview, `Missing preview for ${name}`);

    return preview.id;
}

async function waitForEvalsMenu(page: EvalBrowser) {
    await until(
        async () =>
            (await page.evaluate(`
                const ui = await import("/extensions/extension-ui.js");
                typeof ui.extensionMenuItems().find((item) => item.label === "Evals")?.run === "function";
            `)) === "true",
        "Evals menu action to register",
    );
}

test(
    "Evals UI: owner previews, approves and rates a 4-trial run on mobile Chromium",
    { skip: chromium === undefined ? "no Chromium-based browser" : false },
    async (t) => {
        luna.setResponses([
            fauxAssistantMessage('{"id":"AX-17"}'),
            fauxAssistantMessage('{"id":"BX-42"}'),
            fauxAssistantMessage('{"id":"AX-17"}'),
            fauxAssistantMessage('{"id":"BX-42"}'),
        ]);
        const page = await evalBrowserPage(t, "evals-chromium");

        await page.navigate(new URL(`/s/${conversationId}`, base).href);
        await waitForEvalsMenu(page);
        // Evals is its own page (rail and launcher), not a Settings page.
        await page.evaluate(`
            const ui = await import("/extensions/extension-ui.js");
            ui.extensionMenuItems().find((item) => item.label === "Evals").run();
        `);
        const opened = await page.waitFor({ text: "Suites" });

        if (!opened) {
            throw new Error(`Evals page text: ${await page.evaluate("document.body.innerText")}`);
        }

        assert.ok(await page.waitFor({ selector: '#eval-lab-tab-suites[aria-selected="true"]' }));
        assert.ok(await page.waitFor({ text: TEXT_SUITE }));
        await page.click({ label: "New suite" });
        assert.ok(await page.waitFor({ selector: "textarea.ev-textarea" }));
        const starter = await page.evaluate(`document.querySelector("textarea.ev-textarea").value`);

        assert.match(starter, /^```nadi-eval$/m);
        assert.equal(parseEval(starter).base.model, undefined);
        assert.ok(await page.waitFor({ text: "Set base.model" }));
        await page.click({ label: "Cancel" });
        const runId = await previewFixtureSuite(page, TEXT_SUITE);
        // The owner sees the exact frozen system prompt (inline skills) and caps before approving.
        const frozen = await page.evaluate(
            `document.querySelector('.ev-frozen-item').parentElement.innerText`,
        );

        assert.match(frozen, /Skill formatting:/);
        assert.match(frozen, /\(none\)/);
        assert.match(frozen, /max 4096 tok/);
        assert.match(frozen, /120s/);
        await page.click({ label: "Approve & Run" });
        await until(
            async () => (await details(runId)).run.state === "done",
            "text run done",
            15_000,
        );
        assert.ok(await page.waitFor({ text: "2/2 judged" }));
        assert.ok(await page.waitFor({ text: "baseline → skill" }));
        await page.click({ selector: ".ev-fold-strip .ev-fold-row" });
        await page.click({ label: "better" });
        await page.type({ selector: ".ev-verdict-row input" }, "Verified on phone");
        await page.click({ label: "Save verdict" });
        assert.ok(await page.waitFor({ text: "Verdict: better" }));
        assert.deepEqual((await details(runId)).run.rating, {
            verdict: "better",
            note: "Verified on phone",
        });
    },
);

const POLISH_SUITE = "fixture-polish-suite";
const LONG_PROMPT = `Extract the shipment ID.\n${"Read the synthetic shipment.\n".repeat(10)}Done.`;
const FIRST_COMMAND_LINE = `python3 - <<'PY' # ${"long line ".repeat(45).trim()}`;
const COMMAND = `${FIRST_COMMAND_LINE}\nprint('script body')\nPY`;

type EvalBrowser = Awaited<ReturnType<typeof evalBrowserPage>>;

async function stagePolishRun() {
    const spec = editableExample();

    spec.cases[0]!.task = LONG_PROMPT;
    await saveFixtureSuite(
        POLISH_SUITE,
        evalMarkdown({ ...spec, subject: "Polish fixture subject" }),
    );
    const run = await makePreview(POLISH_SUITE);

    await app.harness.commit(async (tx) => {
        const stored = (await tx.doc(RunsDoc)).runs.find(({ id }) => id === run.id)!;
        const a = stored.trials.find(({ arm, caseIndex }) => arm === 0 && caseIndex === 0)!;
        const b = stored.trials.find(({ arm, caseIndex }) => arm === 1 && caseIndex === 0)!;

        stored.state = "done";

        for (const trial of stored.trials) {
            trial.phase = "done";
            trial.outcome = "passed";
        }

        a.outcome = "failed";
        a.commandChecks = [
            {
                command: COMMAND,
                exitCode: 1,
                truncated: false,
                log: "setup\nopening file\n\nAssertionError: expected a receipt\ntrace ended\n",
            },
        ];
        b.outcome = "limit";
        b.detail = "Trial wall-clock limit elapsed.";
    }, context);

    return run.id;
}

async function checkPolishedErrorRun(page: EvalBrowser) {
    await page.click({ selector: '[aria-label="Cases"] .ev-row' });
    assert.ok(await page.waitFor({ selector: ".ev-trial-error" }));
    assert.match(
        await page.evaluate(`document.querySelector('.ev-trial-error').textContent`),
        /limit.*wall-clock limit elapsed/i,
    );
    assert.ok(await page.waitFor({ text: "Show full prompt" }));
    assert.equal(
        await page.evaluate(
            `document.querySelector('.ev-prompt-text').scrollHeight > document.querySelector('.ev-prompt-text').clientHeight`,
        ),
        "true",
    );
    await page.click({ label: "Show full prompt" });
    assert.ok(await page.waitFor({ text: "Collapse" }));
    await page.click({ label: "Collapse" });

    const command = await page.evaluate(`document.querySelector('.ev-cmd-text').textContent`);
    const clamped = await page.evaluate(`
        const el = document.querySelector('.ev-cmd-text');
        const style = getComputedStyle(el);
        style.whiteSpace === 'nowrap' && style.textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth;
    `);
    const preview = await page.evaluate(`document.querySelector('.ev-check-error').textContent`);

    assert.equal(command, FIRST_COMMAND_LINE);
    assert.equal(clamped, "true");
    assert.equal(preview, "opening file\nAssertionError: expected a receipt\ntrace ended");
    await page.click({ selector: ".ev-fold-item > button:has(.ev-cmd-text)" });
    assert.ok(await page.waitFor({ text: "script body" }));
    assert.ok(await page.waitFor({ text: "Workspace-dependent" }));
    assert.equal(await page.evaluate(`document.querySelector('.ev-check-error') === null`), "true");
}

async function assertEvalPaneFits(page: EvalBrowser) {
    const overflow = await page.evaluate(`
        const pane = document.querySelector('.ev-pane');
        const right = pane.getBoundingClientRect().right;
        pane.scrollWidth <= pane.clientWidth ? '' : JSON.stringify({
            width: pane.clientWidth, contentWidth: pane.scrollWidth,
            out: [...pane.querySelectorAll('*')].filter(el => el.getClientRects().length && el.getBoundingClientRect().right > right + 1)
                .slice(0, 24).map(el => [el.nodeName, el.getAttribute('class'), el.getBoundingClientRect().right - right, el.clientWidth, el.scrollWidth])
        });
    `);

    assert.equal(overflow, "", overflow);
}

test("Eval Lab run rows show state tones and summary progress", { skip: !chromium }, async (t) => {
    const page = await evalBrowserPage(t, "evals-row-status");

    await waitForEvalsMenu(page);
    await page.evaluate(`
        const runs = [
            { state: 'running', finishedTrials: 1 },
            { state: 'queued', queuePosition: 1 },
            { state: 'paused', finishedTrials: 3 },
            { state: 'done', finishedTrials: 4, errorCount: 0 },
            { state: 'done', finishedTrials: 4, errorCount: 1, rating: { verdict: 'better' } },
            { state: 'preview' },
        ].map((run, id) => ({ id: String(id), templateId: '${TEXT_SUITE}', createdAt: 1000 - id,
            armCount: 2, totalTrials: 4, finishedTrials: 0, ...run }));
        const originalFetch = window.fetch;
        window.fetch = async (url, init) => url === '/api/x/nadi-evals/runs'
            ? Response.json({ runs }) : originalFetch(url, init);
        (await import('/extensions/extension-ui.js')).openPage('nadi-evals', 'evals');
    `);
    assert.ok(await page.waitFor({ text: TEXT_SUITE }));
    await page.type({ selector: 'input[aria-label="Search suites"]' }, TEXT_SUITE);
    await page.click({ selector: '[aria-label="Suites"] .ev-row' });
    assert.ok(await page.waitFor({ selector: '.ev-plain-list .ev-run-row[data-run-id="0"]' }));
    await assertEvalPaneFits(page);
    await page.click({ label: "View all in Runs" });
    assert.ok(await page.waitFor({ selector: ".ev-runs-index .ev-run-row" }));
    await assertEvalPaneFits(page);
    assert.ok(await page.waitFor({ selector: '.ev-bar-icon[aria-label="Clear queue"] svg' }));
    const rows = await page.evaluate(`
        JSON.stringify([...document.querySelectorAll('.ev-runs-index .ev-run-row')].map(row => {
            const pill = row.querySelector('.ev-pill');
            const bar = row.querySelector('.ev-row-main [role="progressbar"]');
            const tone = [...pill.classList].find(name => name.startsWith('ev-pill--'));
            return [tone, pill.textContent, bar ? bar.getAttribute('aria-valuenow') ?? 'missing' : null];
        }));
    `);

    assert.deepEqual(JSON.parse(rows), [
        ["ev-pill--running", "Running", "25"],
        ["ev-pill--queued", "Queued #1", null],
        ["ev-pill--warn", "Paused", "75"],
        ["ev-pill--done", "Done", null],
        ["ev-pill--error", "better", null],
        ["ev-pill--draft", "Draft", null],
    ]);
});

test(
    "Eval Lab opens Suites, connects run history, renders errors compactly, and confirms delete",
    { skip: !chromium },
    async (t) => {
        const id = await stagePolishRun();
        const page = await evalBrowserPage(t, "evals-w4b-chromium");
        const runRow = `.ev-run-row[data-run-id="${id}"]`;

        await until(
            async () =>
                (await page.evaluate(
                    `(await import('/extensions/extension-ui.js')).openPage('nadi-evals', 'evals')`,
                )) === "true",
            "open the registered Evals page",
        );
        assert.ok(await page.waitFor({ selector: '#eval-lab-tab-suites[aria-selected="true"]' }));
        await page.type({ selector: 'input[aria-label="Search suites"]' }, POLISH_SUITE);
        const suite = '[aria-label="Suites"] .ev-row';

        assert.match(
            await page.evaluate(`document.querySelector('${suite}').textContent`),
            /fixture-polish-suite.*1 run · last [^·]+ ago · Errors/s,
        );
        await page.click({ selector: suite });
        await page.click({ label: "Duplicate" });
        assert.equal(
            await page.evaluate(`document.querySelector('input[maxlength="48"]').value`),
            `${POLISH_SUITE}-copy`,
        );
        assert.match(
            await page.evaluate(`document.querySelector('textarea.ev-textarea').value`),
            /Polish fixture subject/,
        );
        await page.click({ label: "Cancel" });
        await page.click({ selector: suite });
        assert.ok(await page.waitFor({ text: "Recent runs" }));
        await page.click({ selector: `${runRow} > .ev-row` });
        assert.ok(await page.waitFor({ selector: ".ev-all-runs" }));
        await checkPolishedErrorRun(page);
        await assertEvalPaneFits(page);
        await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        await assertEvalPaneFits(page);
        await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });

        await page.click({ selector: ".ev-suite-link" });
        assert.ok(await page.waitFor({ text: "View all in Runs" }));
        await page.click({ label: "View all in Runs" });
        assert.ok(await page.waitFor({ text: `Suite: ${POLISH_SUITE}` }));
        await page.click({ label: "Errors" });
        await page.type({ selector: 'input[aria-label="Search runs"]' }, "fixture subject");
        await page.click({ selector: `${runRow} > .ev-row` });
        assert.ok(await page.waitFor({ selector: ".ev-all-runs" }));
        await page.click({ label: "Archive" });
        assert.ok(await page.waitFor({ selector: ".ev-run-context .ev-pill" }));
        assert.equal((await details(id)).run.archived, true);
        await page.click({ selector: ".ev-all-runs" });
        await page.click({ label: "Archived" });
        assert.ok(await page.waitFor({ selector: runRow }));
        await page.click({ label: "Delete" });
        assert.ok(await page.waitFor({ text: "Delete?" }));
        await page.click({ label: "Cancel" });
        assert.equal((await details(id)).run.id, id);
        await page.click({ label: "Delete" });
        await page.click({ label: "Confirm" });
        await until(
            async () => (await page.evaluate(`!document.querySelector('${runRow}')`)) === "true",
            "deleted run removed from the index",
        );
        await call(`runs/${id}`, undefined, { status: 404 });
    },
);

test(
    "queued chat approval follows Clear queue back to its saved preview",
    { skip: !chromium },
    async (t) => {
        const page = await evalBrowserPage(t, "eval-queued-card");

        await page.navigate(new URL(`/s/${botId}`, base).href);
        await app.pauseAll.stopAll(owner(app));

        try {
            const turn = send(`run-card:${TEXT_SUITE}`);

            await until(
                () => app.approvals.all().some(({ tool }) => tool === "eval_run"),
                "queue approval",
            );
            const approval = app.approvals.all().find(({ tool }) => tool === "eval_run")!;

            await app.answerApproval(approval.id, true, owner(app));
            await turn;
            const card = await latestEvalCard();

            assert.equal(card?.state, "queued");
            assert.equal(card.queuePosition, 1);
            const queued = '[data-part="eval-card"][data-state="queued"]';

            assert.ok(await page.waitFor({ selector: queued }));
            assert.match(
                await page.evaluate(`document.querySelector('${queued}').textContent`),
                /Queued #1.*Remove from queue/s,
            );
            await call("queue/clear", {});
            await until(
                async () =>
                    (await page.evaluate(
                        `!document.querySelector('${queued}') && [...document.querySelectorAll('[data-part="eval-card"][data-state="preview"]')].some(c => c.textContent.includes("Preview saved"))`,
                    )) === "true",
                "queued card restored",
            );
        } finally {
            app.pauseAll.resumeAll();
        }
    },
);

test(
    "C2 chat card keeps its verdict after reload and deep-links to the frozen run",
    { skip: !chromium },
    async (t) => {
        const page = await evalBrowserPage(t, "evals-chat-card");
        const chatUrl = new URL(`/s/${botId}`, base).href;

        await page.navigate(chatUrl);
        luna.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("No matching id")));
        const turn = send(`run-card:${TEXT_SUITE}`);
        const ready = '[data-part="approval"][data-state="ready"]';
        const finished = '[data-part="eval-card"][data-state="done"]';

        assert.ok(await page.waitFor({ selector: ready }));
        await page.click({ selector: `${ready} > details > summary` });
        assert.ok(await page.waitFor({ text: "View exact JSON" }));
        const approval = app.approvals.all().find(({ tool }) => tool === "eval_run")!;
        const { runId: previewId } = JSON.parse(
            approval.subject.slice(approval.subject.indexOf("\n{") + 1),
        );

        t.after(async () => {
            failCardOnce = undefined;

            if (app.approvals.all().some(({ id }) => id === approval.id)) {
                await app.answerApproval(approval.id, false, owner(app));
            }

            await turn;
        });
        await page.click({ label: "Edit" });
        assert.ok(await page.waitFor({ selector: '#eval-lab-tab-suites[aria-selected="true"]' }));
        await page.navigate(chatUrl);
        assert.ok(await page.waitFor({ selector: `${ready} button.primary` }));
        failCardOnce = previewId;
        await page.click({ label: "Run eval" });
        await until(
            () => !app.approvals.all().some(({ id }) => id === approval.id),
            "chat approval answered",
        );
        await turn;
        assert.ok(await page.waitFor({ selector: finished }));
        assert.equal(failCardOnce, undefined, "the card recovered from the injected 503");
        assert.match(
            await page.evaluate(`document.querySelector('${finished}').textContent`),
            /No change in checks/,
        );
        await page.navigate(chatUrl);
        assert.ok(await page.waitFor({ selector: finished }));
        assert.ok(await page.waitFor({ selector: `${finished} button.primary` }));
        await page.click({ selector: `${finished} button.primary` });
        assert.ok(await page.waitFor({ text: "2/2 judged" }));
        const runId = (await latestEvalCard())!.runId;

        assert.equal(
            await page.evaluate('new URLSearchParams(location.search).get("runId")'),
            runId,
        );
        assert.ok(await page.waitFor({ text: "baseline → skill" }));
        await page.evaluate(
            `(await import('/extensions/extension-ui.js')).openPage('nadi-evals', 'evals', { runId: 'missing-run' })`,
        );
        assert.ok(await page.waitFor({ text: "No such eval run" }));
        assert.ok(await page.waitFor({ selector: "button.ev-all-runs" }));
        await page.evaluate(`document.querySelector('button.ev-all-runs').focus()`);
        await page.press("Enter");
        assert.ok(await page.waitFor({ selector: 'input[aria-label="Search runs"]' }));
    },
);

test(
    "a challenger limit appears as execution incomplete, not Broke",
    { skip: !chromium },
    async (t) => {
        const page = await evalBrowserPage(t, "evals-limit-card");

        await page.navigate(new URL(`/s/${botId}`, base).href);
        luna.setResponses([
            fauxAssistantMessage('{"id":"AX-17"}'),
            fauxAssistantMessage("Truncated", { stopReason: "length" }),
            fauxAssistantMessage('{"id":"BX-42"}'),
            fauxAssistantMessage('{"id":"BX-42"}'),
        ]);
        const turn = send(`run-card:${TEXT_SUITE}`);

        await until(
            () => app.approvals.all().some(({ tool }) => tool === "eval_run"),
            "limit run approval",
        );
        await app.answerApproval(
            app.approvals.all().find(({ tool }) => tool === "eval_run")!.id,
            true,
            owner(app),
        );
        await turn;
        const card = (await latestEvalCard())!;

        await until(
            async () => (await details(card.runId)).run.state === "done",
            "limit run settled",
        );
        const outcomes = (await details(card.runId)).run.trials.map(({ outcome }) => outcome);

        assert.deepEqual(outcomes, ["passed", "limit", "passed", "passed"]);
        await page.navigate(new URL(`/s/${botId}`, base).href);
        assert.ok(await page.waitFor({ text: "Incomplete 1" }));
        const cardText = await page.evaluate(`
        const cards = document.querySelectorAll('[data-part="eval-card"][data-state="done"]');
        return [...cards].at(-1)?.textContent;
    `);

        assert.doesNotMatch(cardText, /Broke/i);
    },
);

test(
    "Codemode persists a nested eval preview and renders its card on reload",
    { skip: !chromium },
    async (t) => {
        await saveFixtureSuite(CODEMODE_SUITE);
        await send("codemode-preview");
        const result = await latestEvalDetails<{ calls: { name: string; evalCard?: EvalCard }[] }>(
            "codemode",
        );
        const card = result?.calls.find(({ name }) => name === "eval_run")?.evalCard;

        assert.ok(card?.previewOnly);
        assert.equal((await details(card.runId)).run.manifestHash, card.manifestHash);
        const page = await evalBrowserPage(t, "evals-codemode-card");

        await page.navigate(new URL(`/s/${botId}`, base).href);
        assert.ok(await page.waitFor({ text: CODEMODE_SUITE }));
        await page.evaluate(`
            const cards = document.querySelectorAll('[data-part="eval-card"][data-state="preview"]');
            const target = [...cards].find((el) => el.querySelector('strong').textContent === ${JSON.stringify(CODEMODE_SUITE)});
            target.querySelector('button').click();
        `);
        assert.ok(await page.waitFor({ text: "Approve & Run" }));
        assert.equal(
            await page.evaluate('new URLSearchParams(location.search).get("runId")'),
            card.runId,
        );
    },
);

test(
    "Open in Eval Lab waits for registration after one preview card click",
    { skip: !chromium },
    async (t) => {
        const { templates } = await call<{ templates: Template[] }>("templates");

        if (!templates.some(({ id }) => id === CODEMODE_SUITE)) {
            await saveFixtureSuite(CODEMODE_SUITE);
        }

        await send("codemode-preview");
        const result = await latestEvalDetails<{ calls: { evalCard?: EvalCard }[] }>("codemode");
        const runId = result?.calls[0]?.evalCard?.runId;
        const release = Promise.withResolvers<void>();
        let requested = false;

        const intercept: RequestListener = (request, response) => {
            if (request.url?.startsWith("/x/nadi-evals/") && request.url.endsWith("/index.js")) {
                requested = true;
                void release.promise.then(() => evalFixtureRequest(request, response));
            } else {
                evalFixtureRequest(request, response);
            }
        };

        server.off("request", evalFixtureRequest).on("request", intercept);
        t.after(() => {
            release.resolve();
            server.off("request", intercept).on("request", evalFixtureRequest);
        });

        const page = await evalBrowserPage(t, "evals-codemode-card-delayed");

        await page.navigate(new URL(`/s/${botId}`, base).href);
        await until(() => requested, "the held Eval Lab module request");
        assert.ok(await page.waitFor({ text: CODEMODE_SUITE }));
        await page.evaluate(`
        const cards = document.querySelectorAll('[data-part="eval-card"][data-state="preview"]');
        const target = [...cards].findLast((el) => el.querySelector('strong').textContent === ${JSON.stringify(CODEMODE_SUITE)});
        target.querySelector('button').click();
    `);
        release.resolve();
        assert.ok(await page.waitFor({ text: "Approve & Run" }));
        assert.equal(
            await page.evaluate('new URLSearchParams(location.search).get("runId")'),
            runId,
        );
    },
);

async function isolatedConversation() {
    const id = await newSession(app);

    await app.harness.commit((tx) => configure(tx, id, { cwd: "eval://lease-test/1" }), context);

    return id;
}

test("eval cwd fails closed after lease release; a tool cannot use that marker as an MCP grant", async () => {
    const id = await isolatedConversation();
    const host = hostSlot.evalFixtureHost;
    const env = new NodeExecutionEnv({ cwd: work });
    const release = host.registerConversationEnv(id, env);

    assert.equal(app.envFor(id), env);
    assert.equal(app.onHost(id), false);
    assert.equal((await host.toolsAllowed(id, context))("eval_mcp"), true);
    assert.equal((await host.toolsAllowed(conversationId, context))("eval_mcp"), false);
    assert.throws(() => host.registerConversationEnv(id, env), /already has/);
    release();
    assert.equal(app.onHost(id), false);
    assert.equal((await host.toolsAllowed(id, context))("eval_mcp"), false);
    const envAfter = app.envFor(id);

    assert.equal(envAfter.id, "nadi:isolated-missing");
    const command = await envAfter.exec(["true"], undefined, context);
    const file = await envAfter.readTextFile("package.json", context);

    assert.match(command.ok ? "ran on host" : command.error.message, /lease expired or missing/);
    assert.equal(file.ok, false);
    assert.equal((await app.harness.snapshot(AgentDoc, id, context))?.cwd, "eval://lease-test/1");
});

function runTrialSubagent(host: NadiHost, cid: ConversationId, args: object) {
    const api = {
        conversationId: cid,
        taskId: 1 as TaskId,
        models: app.models,
        snapshot: (d: never, k?: never) =>
            k ? app.harness.snapshot(d, k, context) : app.harness.snapshot(d, context),
        commit: async (fn: never) => (await app.conversation(cid))!.commit(fn, context),
        conversation: (x: ConversationId) => app.conversation(x),
        agent: async () => ({
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off" as const,
            tools: [{ name: "read" }, { name: "bash" }, { name: "team" }],
            callable: [],
            deferred: [],
        }),
    };
    // The quick-worker engine `team` runs, built on this host.
    let engine: QuickWorkerEngine | undefined;

    createSubagents({ ...host, registerQuickEngine: (each) => ((engine = each), () => {}) });
    const { action, ...rest } = args as { action: "start" | "send" } & QuickStartArgs;
    const run = api as unknown as ToolExecutionApi;

    return action === "send" ? engine!.send(rest, run, context) : engine!.start(rest, run, context);
}

async function makeTrial(t: TestContext, opts?: object) {
    const host = hostSlot.evalFixtureHost;
    const trialDir = join(root, "trial-sub-env");
    const env = new NodeExecutionEnv({ cwd: trialDir });
    const id = await isolatedConversation();
    const release = host.registerConversationEnv(id, env, opts as never);

    mkdirSync(trialDir, { recursive: true });
    t.after(release);
    await app.harness.commit(async (tx) => {
        Object.assign(await tx.doc(AgentDoc, id), {
            cwd: "eval://trial-sub/1",
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off",
            maxTurns: 4,
            compaction: { enabled: false, backgroundTokens: 0 },
            extensions: [
                "coding-tools",
                "pocket-subagents",
                "pocket-agent-teams",
                "noid-evals-trial",
            ],
            tools: ["read", "bash", "team", "eval_mcp"],
        });
    }, context);

    return { host, id, env, trialDir, release };
}

const trialBot = { id: "trial", name: "Trial", role: "Worker", kind: "computer" };

test("a bot trial turn runs the real Samskara owner without resolving live memory", async (t) => {
    const { host, id } = await makeTrial(t, { bot: trialBot });
    const previous = app.loader
        .list()
        .find((m) => m.enabled && ["memory.ts", "nadi-samskara.ts"].includes(m.file));

    await app.setExtensionEnabled(owner(app), "nadi-samskara.ts", true);
    t.after(async () => {
        await app.setExtensionEnabled(owner(app), "nadi-samskara.ts", false);

        if (previous) {
            await app.setExtensionEnabled(owner(app), previous.file, true);
        }
    });
    assert.ok(host.hasExtension("nadi-samskara"));
    const target = t.mock.method(host.samskara, "target", () => assert.fail("live target"));

    await app.harness.commit(async (tx) => {
        (await tx.doc(AgentDoc, id)).extensions = ["nadi-samskara", "noid-evals-trial"];
    }, context);
    const run = await (await app.conversation(id))!.submit(
        { type: "input", content: "ping", requestId: crypto.randomUUID() },
        context,
    );

    assert.equal((await run.wait(context)).status, "done");
    assert.equal(target.mock.callCount(), 0);
});

test("trial policy follows each exact AgentDoc, including named and unnamed children", async (t) => {
    const minimal = ["coding-tools", "pocket-codemode", "noid-codemode-budget", "noid-evals-trial"];
    const extra = ["pocket-ask", "pocket-memory", "pocket-artifacts", "nadi-samskara", "synthetic"];

    for (const bot of [undefined, trialBot]) {
        const { id, host } = await makeTrial(t, { bot });

        await app.harness.commit(async (tx) => {
            Object.assign(await tx.doc(AgentDoc, id), {
                extensions: [...minimal, "pocket-subagents", "pocket-agent-teams", ...extra],
                tools: [
                    "read",
                    "bash",
                    "team",
                    "eval_mcp",
                    "codemode",
                    "request_capability",
                    ...(bot ? ["ask", "artifact", "memory"] : []),
                ],
            });
        }, context);

        for (const named of [
            undefined,
            {
                path: "worker",
                toolSelection: { tools: ["read", "bash"] },
                requestedTools: ["read", "codemode"],
            },
        ]) {
            const child = await app.harness.commit(async (tx) => {
                const child = await tx.createConversation({ ownership: { kind: "ownerless" } });

                await host.deriveTools(tx, id, child.id, named, [
                    "pocket-subagents",
                    "pocket-agent-teams",
                    "pocket-ask",
                ]);
                assert.ok(host.inheritConversationEnv!(id, child.id));

                return child.id;
            }, context);
            const state = await app.harness.snapshot(AgentDoc, child, context);

            assert.deepEqual(state?.extensions, bot ? minimal : [...minimal, ...extra.slice(1)]);
            assert.deepEqual(state?.tools, named ? ["read"] : ["read", "bash", "codemode"]);
            const allowed = await host.toolsAllowed(child, context);

            assert.deepEqual(
                ["write", "bash", "eval_mcp", "ask", "read"].filter(allowed),
                named ? ["read"] : ["bash", "read"],
            );
        }
    }
});

test("bot trial search and effects skip live policy and lose authority at lease release", async (t) => {
    const { host, id, release } = await makeTrial(t, { bot: trialBot });
    const forbidden = () => assert.fail("live policy");

    t.mock.method(app.bots, "toolOrigin", forbidden);
    t.mock.method(app, "sessionMeta", forbidden);
    t.mock.method(app, "turnFacts", forbidden);
    const allowed = await host.toolsAllowed(id, context);
    const lookup = await host.inspectToolSearch!(
        id,
        1 as TaskId,
        "read",
        {} as never,
        allowed,
        context,
    );

    assert.deepEqual(["write", "read", "eval_mcp"].filter(lookup.canLoad), ["read"]);
    assert.deepEqual(lookup.notes(true), []);
    const api = {
        conversationId: id,
        snapshot: app.harness.snapshot.bind(app.harness),
    } as ToolExecutionApi;

    await app.toolPolicies.atEffect("read", api, context);
    await assert.rejects(app.toolPolicies.atEffect("eval_mcp", api, context), /trial/i);
    await app.harness.commit(async (tx) => {
        delete (await tx.doc(AgentDoc, id)).tools;
    }, context);
    assert.equal((await host.toolsAllowed(id, context))("read"), false);
    release();
    assert.equal(allowed("read"), false);
    assert.equal((await host.toolsAllowed(id, context))("read"), false);
    await assert.rejects(app.toolPolicies.atEffect("read", api, context), /trial/i);
});

test("trial child provider failure reaches the parent without live routing or a notice", async (t) => {
    const { host, id } = await makeTrial(t, { bot: trialBot });
    const forbidden = () => assert.fail("live delegation authority");
    const notice = t.mock.fn();
    const isolated = {
        ...host,
        notice,
        isDirectOwnerModelTurn: forbidden,
        helperOrigin: forbidden,
        helperRoute: forbidden,
    };
    const child = await isolatedConversation();

    assert.ok(host.inheritConversationEnv!(id, child));
    const input = { name: "worker", conversationId: child, message: "test", followUp: false };
    const [, reporter] = createSubagents(isolated).tasks!;
    const { deliver } = reporter!.definition.phases as Record<
        string,
        (...a: never[]) => Promise<void>
    >;
    const checkpoints: unknown[] = [];
    const runtime = {
        conversationId: id,
        snapshot: app.harness.snapshot.bind(app.harness),
        conversation: async () => ({
            admit: async () => 1,
            submit: async () => ({
                id: 1,
                wait: async () => ({ status: "unanswered", reason: "no_model" }),
            }),
        }),
        watchDoc: async () => undefined,
        commit: async (fn: never) => checkpoints.push(await app.harness.commit(fn, context)),
    };

    await deliver!({ id: 1, input } as never, runtime as never, context as never);
    assert.match(JSON.stringify(checkpoints), /worker failed/);
    assert.equal(notice.mock.callCount(), 0);
    await runTrialSubagent(isolated, id, { action: "start", name: "fresh", message: "Hello" });
    await runTrialSubagent(isolated, id, { action: "send", name: "fresh", message: "Again" });
    await until(
        async () =>
            (await app.harness.snapshot(SubagentsDoc, id, context))?.agents.fresh?.answeredAt !==
            undefined,
        "trial child answered",
    );
});

async function waitToolText(cid: ConversationId) {
    let text = "";

    await until(async () => {
        const res = (await (await app.conversation(cid))!.context(context)).messages.filter(
            (m) => m.role === "toolResult",
        );

        return !app.isBusy(cid) && res.length > 0 && Boolean((text = JSON.stringify(res)));
    }, "child tool");

    return text;
}

async function setupTrialSubagent(t: TestContext) {
    const liveFile = join(root, "live-reviewer.md");
    const compFile = join(root, "comp-reviewer.md");
    const liveSentinel = join(work, "LIVE_ONLY_SENTINEL.txt");
    const agentsMd = join(work, "AGENTS.md");
    const savedModels = [...app.config.subagentModels];
    const compBot = await app.bots.create(owner(app), { name: "CompReviewer", kind: "computer" });
    const prof = (name: string, instructions: string, path: string) => ({
        name,
        description: "D",
        instructions,
        path,
        toolSelection: { tools: ["read"] },
    });
    const { host, id, env, trialDir, release } = await makeTrial(t, {
        subagentProfiles: [
            prof("FrozenReviewer", "FROZEN_INSTRUCTIONS", liveFile),
            prof("FrozenComp", "FROZEN_COMP", compFile),
        ],
    });

    writeFileSync(join(trialDir, "trial-only.txt"), "TRIAL_OK");
    writeFileSync(liveSentinel, "LIVE_HOST_SECRET");
    writeFileSync(agentsMd, "LIVE_AGENTS_SENTINEL");
    writeFileSync(liveFile, "---\nname: LiveReviewer\ndescription: Live\n---\nLive body.");
    writeFileSync(compFile, "---\nname: CompReviewer\ndescription: Comp\n---\nComp body.");
    t.after(async () => {
        app.config.subagentModels = savedModels;
        [agentsMd, liveSentinel].forEach((p) => rmSync(p, { force: true }));
        await app.harness.commit(async (tx) => {
            delete (await tx.doc(SessionsDoc)).items[String(botId)]?.bot?.file;
            delete (await tx.doc(SessionsDoc)).items[String(compBot.id)]?.bot?.file;
        }, context);
    });
    app.config.subagentModels = ["faux/live-only"];
    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(botId)]!.bot!.file = liveFile;
        (await tx.doc(SessionsDoc)).items[String(compBot.id)]!.bot!.file = compFile;
    }, context);

    return { host, id, env, release };
}

test("trial subagents isolate unnamed and named children from live docs, AGENTS.md, env, extensions and models", async (t) => {
    const { host, id, env, release } = await setupTrialSubagent(t);

    const gIn = { conversationId: id, agent: { tools: [{ name: "team" }], callable: [] } };
    const guide = await createSubagents(host).sections![0]!.render(gIn as never, context);
    const p0 = structuredClone(await app.harness.snapshot(BotPoliciesDoc, context));
    const s0 = structuredClone(await app.harness.snapshot(SessionsDoc, context));
    const names = host.agentFiles(id).map((f) => f.name);
    const run = (a: object, h: NadiHost = host) => runTrialSubagent(h, id, a);
    const fail = (a: object, re: RegExp, h: NadiHost = host) => assert.rejects(() => run(a, h), re);

    const spawn = async (name: string, message: string, agent?: string) => {
        const res = await run({ action: "start", name, message, ...(agent ? { agent } : {}) });
        const cid = res.conversationId;

        t.after(async () => (await app.conversation(cid))?.abort(context, { background: true }));

        return cid;
    };

    assert.deepEqual(names, ["FrozenReviewer", "FrozenComp"]);
    assert.deepEqual(host.subagentModels(id), []);
    assert.deepEqual(host.subagentModels(conversationId), ["faux/live-only"]);
    assert.doesNotMatch(String(guide), /faux\/live-only/);
    await fail({ action: "start", name: "m", message: "H", model: "faux/live-only" }, /choose/);
    await fail({ action: "start", name: "a", message: "H", agent: "EvalBot" }, /EvalBot/);

    const uId = await spawn("u", "probe-e");
    const nId = await spawn("n", "Go", "FrozenReviewer");
    const cId = await spawn("c", "probe-r", "FrozenComp");
    const [uOut, cOut] = await Promise.all([waitToolText(uId), waitToolText(cId)]);
    const snap = (x: ConversationId) => app.harness.snapshot(AgentDoc, x, context);
    const [uDoc, nDoc, cDoc] = await Promise.all([snap(uId), snap(nId), snap(cId)]);
    const cwd = "eval://trial-sub/1";
    const ext = ["coding-tools", "noid-evals-trial"];
    const oldHost = { ...host, hasConversationEnv: undefined, inheritConversationEnv: undefined };

    assert.ok(uDoc && nDoc?.instructions && cDoc?.instructions);
    assert.deepEqual([uDoc.cwd, nDoc.cwd, cDoc.cwd], [cwd, cwd, cwd]);
    assert.deepEqual([uDoc.extensions, nDoc.extensions, cDoc.extensions], [ext, ext, ext]);
    assert.deepEqual([uDoc.tools, uDoc.maxTurns], [["read", "bash"], 4]);
    assert.deepEqual([nDoc.tools, cDoc.tools], [["read"], ["read"]]);
    assert.deepEqual([app.envFor(uId), app.envFor(nId), app.envFor(cId)], [env, env, env]);
    assert.deepEqual([app.onHost(uId), app.onHost(cId)], [false, false]);
    assert.ok(uOut.includes("TRIAL_OK") && cOut.includes("TRIAL_OK"));
    assert.doesNotMatch(`${uOut}\n${cOut}`, /LIVE_HOST_SECRET/);
    assert.match(nDoc.instructions, /FROZEN_INSTRUCTIONS/);
    assert.match(cDoc.instructions, /FROZEN_COMP/);
    assert.doesNotMatch(nDoc.instructions, /LIVE_AGENTS_SENTINEL/);
    assert.deepEqual(await app.harness.snapshot(BotPoliciesDoc, context), p0);
    assert.deepEqual(await app.harness.snapshot(SessionsDoc, context), s0);
    await fail({ action: "start", name: "old", message: "H" }, /active trial/, oldHost);
    await fail({ action: "send", name: "n", message: "H" }, /active trial/, oldHost);

    release();
    assert.equal(host.hasConversationEnv?.(uId), false);
    assert.equal(host.hasConversationEnv?.(nId), false);
    assert.equal(host.hasConversationEnv?.(cId), false);
    assert.equal(app.envFor(nId).id, "nadi:isolated-missing");
    await fail({ action: "send", name: "n", message: "Again" }, /active trial/);
});

test("a trial's team runs quick workers only: session, worktree and folder starts are refused", async (t) => {
    const { id } = await makeTrial(t);
    const sessions = Object.keys(app.sessionCatalogue()).length;
    const starts = [
        { mode: "session" },
        { worktree: true },
        { mode: "quick", worktree: true },
        { folder: work },
        { mode: "quick", folder: work },
    ];

    for (const [i, extra] of starts.entries()) {
        await assert.rejects(
            app.teamRouter.execute(
                { action: "start", message: "H", ...extra },
                { conversationId: id, taskId: 1, callId: `trial-only-quick-${i}` } as never,
                context,
            ),
            /Eval trials run quick workers only/,
            JSON.stringify(extra),
        );
    }

    assert.equal(Object.keys(app.sessionCatalogue()).length, sessions, "no worker was made");
});

test("trial subagent lease race, reporter recheck, and a frozen models guide ignore live models", async (t) => {
    const saved = [...app.config.subagentModels];
    const { host, id: rId, release: rRel } = await makeTrial(t);
    const liveId = await newSession(app);
    const race: NadiHost = {
        ...host,
        deriveTools: async (...a) => (await host.deriveTools(...a), rRel()),
    };
    const tryRace = () => runTrialSubagent(race, rId, { action: "start", name: "r", message: "H" });

    t.after(() => app.setSubagentModels(owner(app), saved));
    await assert.rejects(tryRace, /inherit trial/);
    assert.deepEqual((await app.harness.snapshot(SubagentsDoc, rId, context))?.agents, {});

    const chId = await isolatedConversation();
    const input = { name: "r", conversationId: chId, message: "H", followUp: false };

    for (const p of [
        { hasConversationEnv: (x: ConversationId) => x === chId },
        { hasConversationEnv: (x: ConversationId) => x === rId },
        { hasConversationEnv: undefined, inheritConversationEnv: undefined },
    ]) {
        let n = 0;
        let last: unknown;
        const rt = {
            conversationId: rId,
            conversation: async () => ({ admit: async () => ++n }),
            commit: async (fn: never) => (last = await app.harness.commit(fn, context)),
        };
        const { deliver } = createSubagents({ ...host, ...p }).tasks![1]!.definition
            .phases as Record<string, (...a: never[]) => Promise<void>>;

        await deliver!({ id: 1, input } as never, rt as never, context as never);
        assert.deepEqual([n, last], [0, { status: "terminal", outcome: { status: "aborted" } }]);
    }

    const ask = async (cid: ConversationId) => {
        lastModelsGuide = undefined;
        const req = { type: "input" as const, content: "ping", requestId: crypto.randomUUID() };

        await (await (await app.conversation(cid))!.submit(req, context)).wait(context);

        return lastModelsGuide!;
    };

    await app.setSubagentModels(owner(app), []);
    const [live0, t0] = [await ask(liveId), await ask((await makeTrial(t)).id)];
    const tf = await ask((await makeTrial(t, { subagentModels: [LUNA] })).id);

    await app.setSubagentModels(owner(app), [LUNA]);
    const [live1, t1] = [await ask(liveId), await ask((await makeTrial(t)).id)];

    // Team's guide names the allowed models: live ones in a live chat, only the lease's frozen ones in a trial.
    assert.deepEqual([live0, t0, t1], ["", "", ""]);
    assert.ok(live1.includes(LUNA) && tf.includes(LUNA), `${live1}\n${tf}`);
});

test("trial subagents fail closed without env, freeze subagents.profiles, and preview allows subagents", async (t) => {
    const host = hostSlot.evalFixtureHost;
    const mId = await isolatedConversation();
    const cId = await newSession(app);
    const derive = () => app.harness.commit((tx) => host.deriveTools(tx, mId, cId), context);
    const trySpawn = () =>
        runTrialSubagent(host, mId, { action: "start", name: "x", message: "H" });

    assert.deepEqual([host.agentFiles(mId), host.subagentModels(mId)], [[], []]);
    assert.equal(host.inheritConversationEnv?.(mId, cId), false);
    await assert.rejects(derive, /active trial/);
    await assert.rejects(trySpawn, /active trial/);
    assert.deepEqual((await app.harness.snapshot(SubagentsDoc, mId, context))?.agents, {});

    const liveFile = join(root, "freeze-subagent.md");
    const runDir = join(root, "freeze-subagent-run", "runs", "r1");
    const md = evalMarkdown({
        subject: "Subagent freeze",
        base: { model: LUNA, tools: { agent: ["read"] }, subagents: { profiles: ["SubHelper"] } },
        arms: [{ name: "base", overrides: {} }],
        runs: 1,
        cases: [{ name: "c1", task: "Check." }],
    });
    const spec = parseEval(md);
    const helper = {
        name: "SubHelper",
        description: "H",
        instructions: "Frozen.",
        path: liveFile,
        model: { selection: {} },
        toolSelection: { tools: ["read", "browser"] },
    };

    writeFileSync(liveFile, "---\nname: SubHelper\ndescription: H\n---\nFrozen.");
    t.mock.method(host, "ownerAgentFiles", () => [helper]);
    const freezeReq = { runDir, cell: "1-1", spec, testCase: spec.cases[0]!, config: spec.base };
    const start = { kind: "fixture" as const, label: "empty" };
    const cfg = await freezeTrialConfiguration(host, { ...freezeReq, start });
    const cfgFile = join(runDir, "frozen/1-1/configuration.json");
    const saved = JSON.parse(readFileSync(cfgFile, "utf8")) as FrozenConfig;
    const tpl = { id: "sub-suite", name: "sub-suite", markdown: md, revision: "r", updatedAt: 0 };

    assert.ok(detectEV1bRequirements(spec).includes("subagents requires EV1b"));
    assert.deepEqual(cfg.effective.subagents, { profiles: ["SubHelper"] });
    assert.deepEqual(saved.subagentProfiles?.[0]?.tools, ["read"]);
    const settings = { evalsRoot: evalStorage, repoRoots: [], concurrency: 1 };
    const run = await preview(host, tpl, owner(app).id, conversationId, settings);

    t.after(() => rmSync(run.runDir!, { force: true, recursive: true }));
    assert.deepEqual(run.trials[0]?.ev1b?.subagents, { profiles: ["SubHelper"] });
});

function subagentReply(
    onChild: (
        n: number,
        tr: string,
        s?: AbortSignal,
        maxTokens?: number,
    ) => AssistantMessage | Promise<AssistantMessage>,
    children: number,
    onWaiting = (_opts?: SimpleStreamOptions): AssistantMessage | Promise<AssistantMessage> =>
        fauxAssistantMessage("Waiting."),
) {
    return (
        req: { messages: Parameters<typeof getCurrentSystemPrompt>[0] },
        opts?: SimpleStreamOptions,
    ) => {
        const tr = JSON.stringify(req.messages);
        const n = req.messages.filter((m) => m.role === "toolResult").length;

        const system = getCurrentSystemPrompt(req.messages);
        const summary = system.includes("context summarization assistant");

        if (summary || system.includes("You work for another agent")) {
            return onChild(summary ? -1 : n, tr, opts?.signal, opts?.maxTokens);
        }

        if (tr.includes("scout answered")) {
            return fauxAssistantMessage(`Parent: ${tr.match(/TRIAL_CLUE_42/)?.[0] ?? "none"}`);
        }

        if (n !== 0) {
            return onWaiting(opts);
        }

        const start = { action: "start", mode: "quick", agent: "SubHelper", message: "Go" };
        const calls = Array.from({ length: children }, (_, i) =>
            fauxToolCall("team", { ...start, name: i === 0 ? "scout" : `scout-${i}` }),
        );

        return fauxAssistantMessage(calls, { stopReason: "toolUse" });
    };
}

function setupSubagentEval(t: TestContext) {
    injectDocker(t);
    const liveFile = join(root, `sub-helper-${crypto.randomUUID()}.md`);
    const helper = {
        name: "SubHelper",
        description: "Helper",
        instructions: "Read clue.txt.",
        path: liveFile,
        model: { selection: {} },
        toolSelection: { tools: ["read"] },
    };

    writeFileSync(liveFile, "---\nname: SubHelper\ndescription: Helper\n---\nRead clue.txt.");
    t.after(() => rmSync(liveFile, { force: true }));
    t.mock.method(hostSlot.evalFixtureHost, "ownerAgentFiles", () => [helper]);

    return async (
        limits: Partial<FrozenConfig["effective"]["limits"]>,
        onChild: Parameters<typeof subagentReply>[0],
        onStarted?: (runId: string) => Promise<void>,
        children = 1,
        onWaiting?: Parameters<typeof subagentReply>[2],
    ) => {
        await call("settings", { evalsRoot: evalStorage, repoRoots: [], concurrency: 1 });
        const name = `sub-e2e-${crypto.randomUUID().slice(0, 8)}`;
        const md = evalMarkdown({
            subject: "Trial subagent runtime",
            base: {
                model: LUNA,
                tools: { agent: ["read"] },
                subagents: { profiles: ["SubHelper"] },
                limits,
            },
            arms: [{ name: "base", overrides: {} }],
            runs: 1,
            cases: [
                { name: "c1", task: "Check.", start: { files: { "clue.txt": "TRIAL_CLUE_42\n" } } },
            ],
            answerChecks: [{ contains: "TRIAL_CLUE_42" }],
        });

        await call("templates", { name, markdown: md });
        const { run } = await call<{ run: Run }>("preview", { templateId: name });

        luna.setResponses(
            Array.from({ length: 12 + children }, () =>
                subagentReply(onChild, children, onWaiting),
            ),
        );
        const { run: approved } = await approve(run);

        await onStarted?.(approved.id);
        await app.harness.waitForTask(Number(approved.taskId) as TaskId, context);
        const { run: final } = await call<{ run: Run }>(`runs/${approved.id}`);

        return { run: final, trial: final.trials[0]! };
    };
}

test("trial subagent runs in trial env, reports to parent, writes child trace, and shares caps", async (t) => {
    const run = setupSubagentEval(t);
    const ok = await run({ maxRounds: 5, maxTokens: 50_000 }, (n, tr) =>
        n === 0
            ? askTool("read", { path: "clue.txt" })
            : fauxAssistantMessage(`Found ${tr.match(/TRIAL_CLUE_42/)?.[0]}`),
    );
    const traceFile = join(ok.run.runDir!, "trials", ok.trial.id, "trace.json");
    const trace = JSON.parse(readFileSync(traceFile, "utf8")) as {
        turns: { agent: string; tools?: string[] }[];
    };

    assert.deepEqual([ok.trial.outcome, ok.trial.rounds], ["passed", 2]);
    assert.match(ok.trial.answer ?? "", /TRIAL_CLUE_42/);
    assert.ok(ok.trial.artifacts?.some((a) => a.relPath === "trace.json"));
    assert.ok(trace.turns.some((x) => x.agent === "trial"));
    assert.ok(trace.turns.some((x) => x.agent === "scout" && x.tools?.includes("read")));

    const tok = await run({ maxRounds: 5, maxTokens: 100_000, maxOutputTokens: 200 }, () =>
        fauxAssistantMessage("x".repeat(1200)),
    );

    assert.equal(tok.trial.outcome, "limit");
    assert.match(tok.trial.detail ?? "", /token/);
    assert.ok((tok.trial.usage?.output ?? 0) >= 200);

    const beforeRounds = luna.state.callCount;
    const rnd = await run({ maxRounds: 2, maxTokens: 50_000 }, (n) =>
        n < 2 ? askTool("read", { path: "clue.txt" }) : fauxAssistantMessage("Done"),
    );

    assert.equal(rnd.trial.outcome, "limit");
    assert.match(rnd.trial.detail ?? "", /maxRounds/);
    assert.equal(luna.state.callCount - beforeRounds, 2);
});

test("parent round two leaves room for a child while still in flight", async (t) => {
    const run = setupSubagentEval(t);
    const parentStarted = Promise.withResolvers<void>();
    const stream = app.models.streamSimple.bind(app.models);
    const outputCap = 1000;
    let childCap: number | undefined;
    let parentCap: number | undefined;

    t.mock.method(app.models, "streamSimple", (...args: Parameters<typeof stream>) => {
        if (getCurrentSystemPrompt(args[1].messages).includes("You work for another agent")) {
            return lazyStream(args[0], async () => {
                await parentStarted.promise;

                return stream(...args);
            });
        }

        return stream(...args);
    });
    const { trial } = await run(
        { maxRounds: 8, maxTokens: 50_000, maxOutputTokens: outputCap, maxSeconds: 5 },
        (_n, _tr, _signal, cap) => {
            childCap = cap;

            return fauxAssistantMessage("Found TRIAL_CLUE_42");
        },
        undefined,
        1,
        async (opts) => {
            parentCap = opts?.maxTokens;
            parentStarted.resolve();
            await until(() => childCap !== undefined, "child admitted during parent stream", 2000);

            return fauxAssistantMessage("Waiting.");
        },
    );

    assert.equal(trial.outcome, "passed");
    assert.ok(parentCap && childCap && parentCap + childCap <= outputCap);
});

async function runAdmissionFixture(model: string, thinking?: "low", outputCap?: number) {
    const name = `admission-${crypto.randomUUID().slice(0, 8)}`;
    const markdown = evalMarkdown({
        subject: "Trial admission",
        base: {
            model,
            thinking,
            limits: { preset: "standard", maxOutputTokens: outputCap, maxSeconds: 5 },
        },
        arms: [{ name: "base", overrides: {} }],
        runs: 1,
        cases: [{ name: "c1", task: "Check.", start: { files: { "clue.txt": "clue" } } }],
        answerChecks: [{ contains: "Done" }],
    });

    await call("templates", { name, markdown });
    const { run } = await approve(await makePreview(name));

    await app.harness.waitForTask(Number(run.taskId) as TaskId, context);

    return (await details(run.id)).run.trials[0]!;
}

test("standard trial dispatches with thinking on an adaptive 128k model", async (t) => {
    injectDocker(t);
    const adaptive = fauxProvider({
        provider: "eval-adaptive",
        api: "anthropic-messages",
        models: [{ id: "claude-sonnet-4-6", maxTokens: 128_000, reasoning: true }],
    });

    Object.assign(adaptive.getModel(), { compat: { forceAdaptiveThinking: true } });
    app.models.registerNativeProvider(adaptive.provider);
    t.after(() => app.models.unregisterProvider("eval-adaptive"));
    adaptive.setResponses([
        (_req, opts) => {
            assert.equal(opts?.reasoning, "low");
            assert.ok(opts?.maxTokens && opts.maxTokens < 128_000);

            return fauxAssistantMessage("Done");
        },
    ]);
    const trial = await runAdmissionFixture("eval-adaptive/claude-sonnet-4-6", "low");

    assert.deepEqual([trial.outcome, adaptive.state.callCount], ["passed", 1]);
});

test("trial admission releases room on synchronous throw and rejected result", async (t) => {
    injectDocker(t);
    let attempts = 0;
    let reached = false;
    const failure = new Error("fixture stream failed");
    const probe = {
        streamSimple(..._args: Parameters<typeof app.models.streamSimple>) {
            if (++attempts === 1) {
                throw failure;
            }

            const reply = createAssistantMessageEventStream();

            reply.end(fauxAssistantMessage("Done"));

            if (attempts === 2) {
                reply.result = () => Promise.reject(failure);
            }

            return reply;
        },
    };

    installTrialBudget(probe);
    luna.setResponses([
        async (_req, opts, _state, model) => {
            const request = { messages: [] };
            const first = probe.streamSimple(model, request, opts).result();
            // Queue before the first failure returns its room; the third admission also needs that room.
            const second = probe.streamSimple(model, request, opts).result();
            const third = probe.streamSimple(model, request, opts).result();
            const results = await Promise.all([first, second, third]);

            assert.deepEqual(
                results.map(({ stopReason }) => stopReason),
                ["error", "error", "stop"],
            );
            reached = true;

            return fauxAssistantMessage("Done");
        },
    ]);
    const trial = await runAdmissionFixture(LUNA, undefined, luna.getModel().maxTokens + 100);

    assert.deepEqual([trial.outcome, attempts, reached], ["passed", 3, true]);
});

test("Docker trial settles unclamped Claude Code usage and limits a follow-up turn", async (t) => {
    injectDocker(t);
    const model = `${CLAUDE_CLI_PROVIDER}/sonnet`;

    claudeCode.setResponses([
        (_, opts) => {
            assert.ok(!Object.hasOwn(opts!, "maxTokens"));

            return fauxAssistantMessage("Done");
        },
        askTool("ls", {}),
        fauxAssistantMessage("x".repeat(800)),
    ]);
    const ok = await runAdmissionFixture(model);

    assert.equal(ok.outcome, "passed", ok.detail ?? "");
    assert.ok(ok.usage && ok.usage.output > 0 && ok.usage.input + ok.usage.cacheWrite > 0);
    // The 200-token reply alone fits; adding the preceding tool call exceeds the cap.
    await draftSmoke("claude-limit", {
        base: { model, tools: { agent: ["ls"] }, limits: { maxOutputTokens: 201 } },
    });
    const { run } = await runPreview(await makePreview("claude-limit"));
    const trial = run.trials[0]!;

    assert.equal(trial.outcome, "limit", trial.detail ?? "");
    assert.ok((trial.usage?.output ?? 0) > 201);
});

test("Docker trial refuses a model that cannot honor its output reservation", async (t) => {
    injectDocker(t);
    const before = noCap.state.callCount;
    const trial = await runAdmissionFixture("no-cap/uncapped");

    assert.deepEqual([trial.outcome, noCap.state.callCount], ["model error", before]);
});

test("eight parallel trial children share a small output budget", async (t) => {
    const run = setupSubagentEval(t);
    const caps: number[] = [];
    const { trial } = await run(
        { maxRounds: 12, maxTokens: 100_000, maxOutputTokens: 1000 },
        async (_n, _tr, _signal, cap = 2000) => {
            caps.push(cap);
            await until(() => caps.length === 8, "all eight requests");

            return fauxAssistantMessage("x".repeat(4 * cap));
        },
        undefined,
        8,
    );

    assert.equal(caps.length, 8);
    assert.ok(caps.reduce((sum, cap) => sum + cap, 0) <= 1000);
    assert.ok(trial.usage && trial.usage.output > 0 && trial.usage.output <= 1000);
});

test("child compaction is charged before its next request", async (t) => {
    const run = setupSubagentEval(t);
    const host = hostSlot.evalFixtureHost;
    const derive = host.deriveTools.bind(host);

    t.mock.method(host, "deriveTools", async (...args: Parameters<typeof derive>) => {
        await derive(...args);
        const compaction = { enabled: true, reserveTokens: 127_000, keepRecentTokens: 1 };

        await configure(args[0], args[2], {
            compaction: { modelOverrides: { [LUNA]: compaction } },
        });
    });
    const calls: number[] = [];
    const { trial } = await run({ maxRounds: 8, maxTokens: 8000, maxOutputTokens: 7000 }, (n) => {
        calls.push(n);
        const text = { type: "text" as const, text: "x".repeat(4400) };
        const read = fauxToolCall("read", { path: "clue.txt" });

        return n === 0
            ? fauxAssistantMessage([text, read], { stopReason: "toolUse" })
            : fauxAssistantMessage("x".repeat(32_000));
    });

    assert.deepEqual([trial.outcome, calls], ["limit", [0, -1]]);
    assert.match(trial.detail ?? "", /token/);
    assert.ok(trial.usage && trial.usage.output > 8000);
});

test("trial deadline and token cap abort every in-flight child", async (t) => {
    const run = setupSubagentEval(t);

    for (const reason of ["token", "wall-clock"]) {
        let started = 0;
        let aborted = 0;
        const maxSeconds = reason === "token" ? 10 : 3;
        const { trial } = await run(
            { maxRounds: 8, maxTokens: 50_000, maxOutputTokens: 200, maxSeconds },
            async (_n, _tr, signal) => {
                if (++started === 3 && reason === "token") {
                    return fauxAssistantMessage("x".repeat(1000));
                }

                await delay(15_000, undefined, { signal }).catch(() => aborted++);

                return fauxAssistantMessage("", { stopReason: "aborted" });
            },
            undefined,
            3,
        );

        const expectedAborts = reason === "token" ? 2 : 3;

        assert.deepEqual([started, aborted, trial.outcome], [3, expectedAborts, "limit"]);
        assert.ok(trial.detail?.includes(reason), trial.detail ?? "missing limit detail");
    }
});

test("stopping a trial stops its running subagent and live model changes add no system entry", async (t) => {
    const run = setupSubagentEval(t);
    const started = Promise.withResolvers<void>();
    let childAborted = false;
    const stopped = await run(
        { maxRounds: 5, maxTokens: 50_000 },
        async (_n, _tr, signal) => {
            started.resolve();
            await delay(10_000, undefined, { signal }).catch(() => {
                childAborted = true;
            });

            return fauxAssistantMessage("", { stopReason: "aborted" });
        },
        async (runId) => {
            await started.promise;
            await call(`runs/${runId}/stop`, {});
        },
    );

    assert.deepEqual(
        [childAborted, stopped.run.state, stopped.trial.outcome],
        [true, "cancelled", "interrupted"],
    );

    const saved = [...app.config.subagentModels];

    t.after(() => app.setSubagentModels(owner(app), saved));
    await app.setSubagentModels(owner(app), []);
    const { id } = await makeTrial(t);
    const conv = (await app.conversation(id))!;
    const sysCount = async () =>
        (await conv.entries({}, 128, undefined, context)).items.filter((e) => SystemEntry.is(e))
            .length;

    const ping = async () => {
        lastModelsGuide = undefined;
        const req = { type: "input" as const, content: "ping", requestId: crypto.randomUUID() };

        await (await conv.submit(req, context)).wait(context);
    };

    await ping();
    const before = await sysCount();

    await app.setSubagentModels(owner(app), [LUNA]);
    await ping();
    assert.equal(await sysCount(), before);
    assert.equal(lastModelsGuide, "", "the trial's guide keeps its frozen (empty) models");
});

async function mcpFixture(
    requireApproval: boolean,
    enabled = true,
    generation = 1,
    digest = "sha",
) {
    await app.harness.commit(async (tx) => {
        const servers = await tx.doc(McpServersDoc);
        const catalog = await tx.doc(McpCatalogDoc);

        servers.servers = [
            {
                name: "fixture",
                url: "https://fixture.invalid/mcp",
                enabled,
                generation,
                timeout: 1,
                requireApproval,
                toolExposure: { "hidden-fixture": "hidden" },
            },
        ];
        catalog.entries = [
            {
                generation,
                discovery: { state: "discovered", checkedAt: 0, toolCount: 2 },
                tools: [
                    {
                        name: "read-fixture",
                        description: "Read fixture",
                        digest,
                        inputSchema: { type: "object" },
                    },
                    {
                        name: "hidden-fixture",
                        description: "Hidden tool",
                        digest: "hidden-sha",
                        inputSchema: { type: "object" },
                    },
                ],
            },
        ];
    }, context);
}

test("eval MCP broker rechecks live grants, exposure, pins, enabled state and approval and redacts the result", async (t) => {
    await app.setExtensionEnabled(owner(app), "nadi-mcp.ts", true);
    t.after(() => app.setExtensionEnabled(owner(app), "nadi-mcp.ts", false));
    await mcpFixture(false);

    const id = await isolatedConversation();
    const host = hostSlot.evalFixtureHost;
    const release = host.registerConversationEnv(id, new NodeExecutionEnv({ cwd: work }));
    const api = { conversationId: id } as ToolExecutionApi;
    const grant = ["fixture"];
    const list = await host.mcpEval.list(grant);
    const tool = list.tools[0]!;
    const pin = { generation: tool.generation, digest: tool.digest };
    const called = t.mock.method(
        McpExecConnection.prototype,
        "call",
        async (...[, , , authorize]: Parameters<McpExecConnection["call"]>) => {
            await authorize(new AbortController().signal);

            return {
                result: { content: [{ type: "text", text: "fake-token" }] },
                secrets: ["fake-token"],
            };
        },
    );

    assert.equal(host.mcpEval.isEnabled(), true);
    assert.deepEqual(list.missing, []);
    assert.deepEqual(
        list.tools.map(({ name }) => name),
        [tool.name],
    );
    assert.match(
        JSON.stringify(await host.mcpEval.call(grant, tool.name, {}, api, context, pin)),
        /redacted/,
    );
    await assert.rejects(
        host.mcpEval.call(grant, "fixture_hidden_fixture", {}, api, context),
        /no longer granted/,
    );
    await mcpFixture(false, true, 1, "changed-sha");
    await assert.rejects(
        host.mcpEval.call(grant, tool.name, {}, api, context, pin),
        /no longer granted/,
    );
    await mcpFixture(false, true, 2, "sha");
    await assert.rejects(
        host.mcpEval.call(grant, tool.name, {}, api, context, pin),
        /no longer granted/,
    );
    await mcpFixture(false);
    await assert.rejects(
        host.mcpEval.call(["fixture:no-match"], tool.name, {}, api, context, pin),
        /no longer granted/,
    );
    await mcpFixture(true);
    assert.deepEqual((await host.mcpEval.list(grant)).blockedApproval, [tool.name]);
    await assert.rejects(
        host.mcpEval.call(grant, tool.name, {}, api, context, pin),
        /no longer granted/,
    );
    await mcpFixture(false, false);
    assert.deepEqual((await host.mcpEval.list(grant)).missing, grant);
    await assert.rejects(
        host.mcpEval.call(grant, tool.name, {}, api, context, pin),
        /no longer granted/,
    );
    await mcpFixture(false);
    release();
    await assert.rejects(
        host.mcpEval.call(grant, tool.name, {}, api, context, pin),
        /no longer granted/,
    );
    assert.equal(called.mock.callCount(), 1);
    assert.deepEqual(host.approvals.all(), []);
});

const evalStorage = join(root, "eval-storage");

function git(cwd: string, ...args: string[]) {
    return execFileSync(
        "git",
        ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=eval@local", ...args],
        {
            encoding: "utf8",
            env: {
                PATH: "/usr/bin:/bin",
                GIT_CONFIG_GLOBAL: "/dev/null",
                GIT_CONFIG_NOSYSTEM: "1",
            },
        },
    ).trim();
}

function writeFixture(path: string, body: string) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, body);

    return path;
}

async function unpack(path: string, input: NodeJS.ReadableStream) {
    // tar can exit successfully on the end markers before Node observes EOF. Finish the
    // transfer first, so pipeline still reports real input errors, not a closed stdin.
    const archive = path + ".tar";

    try {
        await pipeline(input, createWriteStream(archive));
        execFileSync("tar", ["-xf", archive, "-C", path]);
    } finally {
        rmSync(archive, { force: true });
    }
}

test("fake Docker consumes the entire tar stream even when the end markers arrive before EOF", async () => {
    const src = join(root, "padded-source");
    const dest = join(root, "padded-destination");

    writeFixture(join(src, "example"), "contents");
    mkdirSync(dest);
    const archive = execFileSync("tar", ["-cf", "-", "-C", src, "example"]);

    // Legal trailing zero padding larger than a pipe. The reader must not abandon the writer.
    await unpack(dest, Readable.from([archive, Buffer.alloc(1024 * 1024)]));
    assert.equal(readFileSync(join(dest, "example"), "utf8"), "contents");
});

type FakeContainers = Map<string, { path: string; labels: string[] }>;

function listFakeContainers(containers: FakeContainers, args: readonly string[]) {
    const filters = args.filter((part) => part.startsWith("label=")).map((part) => part.slice(6));
    const fields = [...args.at(-1)!.matchAll(/\.Label "([^"]+)"/g)];

    return [...containers]
        .filter(([, { labels }]) => filters.every((filter) => labels.includes(filter)))
        .map(([id, { labels }]) =>
            [
                id,
                ...fields.map(
                    ([, key]) => labels.find((label) => label.startsWith(`${key}=`))?.split("=")[1],
                ),
            ].join(" "),
        )
        .join("\n");
}

function fakeDocker(failRemoval?: () => boolean) {
    const trace: string[][] = [];
    const containers: FakeContainers = new Map();
    const directory = join(root, "fake-eval-containers", crypto.randomUUID());
    let last = 0;
    let peak = 0;

    function create(labels: string[]) {
        const id = (++last).toString(16).padStart(64, "0");
        const path = join(directory, id);

        mkdirSync(path, { recursive: true });
        containers.set(id, { path, labels });
        peak = Math.max(peak, containers.size);

        return id;
    }

    const options: SandboxOptions = {
        async docker(args, input) {
            trace.push([...args]);

            switch (args[0]) {
                case "image":
                    return "present";
                case "ps":
                    return listFakeContainers(containers, args);
                case "run":
                    return create(args.filter((arg, index) => args[index - 1] === "--label"));

                case "exec": {
                    const cwd = containers.get(args[args.indexOf("tar") - 1] ?? args[1]!)!.path;

                    if (input) {
                        const dest =
                            args.at(-1) === "/home/nadi/evaluator" ? `${cwd}-evaluator` : cwd;

                        mkdirSync(dest, { recursive: true });
                        await unpack(dest, input);

                        if (dest !== cwd) {
                            const file = join(dest, "key.txt");

                            chmodSync(dest, 0o700); // Only the fake Docker unpacks in a host fixture.

                            trace.push([
                                "grader",
                                readFileSync(file, "utf8"),
                                String(lstatSync(file).mode & 0o222),
                            ]);
                        }

                        return "";
                    }

                    git(cwd, "init", "-q");
                    git(cwd, "add", "-A");
                    git(cwd, "commit", "--allow-empty", "-qm", "Frozen eval start");

                    return git(cwd, "rev-parse", "HEAD");
                }

                case "rm": {
                    if (failRemoval?.()) {
                        throw new Error("fixture Docker removal failure");
                    }

                    const item = containers.get(args[2]!);

                    if (item) {
                        rmSync(item.path, { recursive: true, force: true });
                        containers.delete(args[2]!);
                    }

                    return "";
                }

                default:
                    throw new Error(`Unexpected Docker call ${args[0]}`);
            }
        },
        async dockerBinary(args, path) {
            trace.push(["capture", ...args]);
            execFileSync("tar", ["-cf", path, "-C", containers.get(args[1]!)!.path, "."]);
        },
        connect: (_engine, id, container) => ({
            env: new NodeExecutionEnv({ cwd: containers.get(container)!.path }),
            close: () => trace.push(["closed", id]),
        }),
    };

    const image = `sha256:${"e".repeat(64)}`;

    return { options, image, trace, create, containers, peak: () => peak };
}

function fakeAgent(t: TestContext) {
    const native = join(root, "eval-skills", "Report.Format");
    const support = join(root, "eval-skills", "Support.Data");
    const ref = writeFixture(join(support, "data.txt"), "frozen support\n");
    const nativeEntry = writeFixture(
        join(native, "SKILL.md"),
        `Use [data](${ref}) to help format the report.`,
    );
    const supportEntry = writeFixture(join(support, "SKILL.md"), "Support package.");
    const profile = writeFixture(
        join(root, "eval-agents", "Eval-Builder.md"),
        "Agent instructions.",
    );

    const agent: Pick<NadiHost, "ownerAgentFiles" | "skills"> = {
        ownerAgentFiles: () => [
            {
                name: "Eval Builder",
                path: profile,
                folder: root,
                description: "Trial author",
                instructions: "Frozen agent instructions.",
                model: {
                    selection: {
                        model: { provider: "example-route", modelId: "codex/gpt-6-luna" },
                    },
                },
                toolSelection: {
                    tools: ["bash", "subagent"],
                    skills: ["Report.Format"],
                    preloadSkills: ["Report.Format"],
                    mcp: ["fixture"],
                },
            },
        ],
        skills: () =>
            [
                ["Report.Format", native, nativeEntry],
                ["Support.Data", support, supportEntry],
            ].map(([name, baseDir, filePath]) => ({
                name: name!,
                baseDir: baseDir!,
                filePath: filePath!,
                description: "Fixture skill\n   for reports.",
                sourceInfo: {
                    path: filePath!,
                    source: "test",
                    scope: "temporary",
                    origin: "top-level",
                },
                disableModelInvocation: false,
            })),
    };

    t.mock.method(hostSlot.evalFixtureHost, "ownerAgentFiles", agent.ownerAgentFiles);
    t.mock.method(hostSlot.evalFixtureHost, "skills", agent.skills);

    return ref;
}

function injectDocker(t: TestContext, failRemoval?: () => boolean) {
    const fake = fakeDocker(failRemoval);
    // The fake engine must also resolve its own image; never ask the owner's Computer.
    const sandbox = new EvalSandbox(
        {
            dataDir: hostSlot.evalFixtureHost.dataDir,
            computerDocker: () => ({
                binary: "false",
                image: fake.image,
                hostArgs: [],
                currentImage: async () => {
                    fake.trace.push(["resolve-image"]);

                    return fake.image;
                },
            }),
        },
        fake.options,
    );
    const open = sandbox.open.bind(sandbox);
    const reap = sandbox.reap.bind(sandbox);

    t.mock.method(EvalSandbox.prototype, "open", open);
    t.mock.method(EvalSandbox.prototype, "reap", reap);

    return fake;
}

async function dockerSuite() {
    const repoRoots = [join(root, "eval-repos")];
    const repo = join(repoRoots[0]!, "fixture-repo");
    const file = writeFixture(join(repo, "shipment.txt"), "AX-17\n");

    writeFixture(join(repo, "evaluator", "key.txt"), "answer key excluded\n");
    writeFixture(join(repo, "evaluator/.nadi/private.txt"), "not admitted");
    writeFixture(
        join(evalStorage, "docker-test/evaluator/.noid/private.txt"),
        "not admitted either",
    );
    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "Initial");
    const pinned = git(repo, "rev-parse", "HEAD");
    const settings = { evalsRoot: evalStorage, repoRoots, concurrency: 1 };

    assert.deepEqual(await call("settings", settings), { settings });
    await call("settings", { concurrency: 5 }, { status: 400 });
    await call(
        "preview",
        { templateId: "docker-skill-deliverable", concurrency: 2.5 },
        { status: 400 },
    );
    await call("templates", {
        name: "docker-test",
        markdown: evalMarkdown({
            subject: "Compare sandbox artifacts",
            base: {
                profile: "Eval-Builder",
                network: "deny",
                limits: { maxRounds: 1 },
                instructions: {
                    files: { "AGENTS.md": "Frozen workspace instructions." },
                    prompt: "Trial prefix",
                },
            },
            baseline: "baseline",
            arms: [
                { name: "baseline", overrides: {} },
                { name: "memory", overrides: { memory: { cards: ["fixed memory card"] } } },
            ],
            runs: 1,
            cases: [
                {
                    name: "repo",
                    task: "Write the card",
                    start: { repo: "fixture-repo", ref: "HEAD" },
                },
                {
                    name: "inline",
                    task: "Write the card",
                    start: { files: { "shipment.txt": "AX-17\n" } },
                },
            ],
            checks: [
                {
                    command:
                        "test ! -e evaluator/key.txt && grep -qx AX-17 result.json && printf '%05000d' 0",
                },
            ],
            assertions: [{ path: "card.html", contains: "AX-17" }],
            artifacts: { paths: ["card.html"] },
        }),
    });

    return { file, repo, pinned };
}

function dockerResponses(calls: string[]) {
    luna.setResponses(
        Array.from({ length: 4 }, () => async (request) => {
            const tools = getCurrentTools(request.messages).map(({ name }) => name);
            const transcript = JSON.stringify(request.messages);

            assert.deepEqual(tools, ["bash"]);
            assert.match(transcript, /Frozen agent instructions/);
            assert.match(transcript, /Preloaded skills/);
            assert.match(transcript, /\.\.\/Support\.Data\/data.txt/);
            assert.match(transcript, /Frozen workspace instructions/);
            assert.match(transcript, /Trial prefix/);
            calls.push(transcript);

            return askTool("bash", {
                command:
                    "grep -q 'frozen support' .agents/skills/Support.Data/data.txt && cp shipment.txt result.json && printf '<b>AX-17</b>' > card.html && git add result.json card.html && git -c user.name=trial -c user.email=trial@local commit -qm 'trial work'",
            });
        }),
    );
}

async function checkDownload(run: Run) {
    const first = run.trials[0]!;
    const path = `runs/${run.id}/trials/${first.id}/artifact`;
    const url = `${base}${path}?path=deliverables/card.html`;
    const headers = { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" };
    const response = await fetch(url, { headers });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/html");
    assert.match(response.headers.get("content-disposition") ?? "", /^attachment/);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(await response.text(), "<b>AX-17</b>");
    await call(`${path}?path=../../record.json`, undefined, { status: 404 });
    await call(`${path}?path=deliverables/card.html`, undefined, { status: 403, header: false });
    const guest = app.config.addUser("Artifact guest", "guest");

    await call(`${path}?path=deliverables/card.html`, undefined, {
        status: 404,
        token: guest.token,
    });
    const artifact = join(run.runDir!, "trials", first.id, "deliverables/card.html");

    rmSync(artifact);
    symlinkSync(join(run.runDir!, "record.json"), artifact);
    await call(`${path}?path=deliverables/card.html`, undefined, { status: 404 });
}

function checkTrialArtifacts(run: Run, trial: Run["trials"][number]) {
    assert.match(trial.diffSummary?.preview ?? "", /card.html/);
    assert.ok(trial.artifacts?.some(({ relPath }) => relPath === "deliverables/result.json"));
    assert.ok(trial.artifacts?.some(({ kind }) => kind === "bundle"));
    const dir = join(run.runDir!, "trials", trial.id);

    assert.equal(
        JSON.parse(readFileSync(join(dir, "checks.json"), "utf8")).commandChecks[0].log.length,
        5000,
    );
    assert.equal(trial.materialized.systemPrompt, undefined);
}

function checkDockerResult(run: Run) {
    assert.equal(run.state, "done");
    assert.equal(run.trials.length, 4);
    assert.ok(readFileSync(join(run.runDir!, "report.md"), "utf8").includes("ev1b-v1"));

    for (const trial of run.trials) {
        assert.equal(trial.outcome, "limit", trial.detail ?? "missing trial result");
        assert.match(trial.detail ?? "", /maxRounds/);
        assert.equal(trial.rounds, 1);
        assert.equal(trial.commandChecks?.[0]?.exitCode, 0);
        assert.equal(trial.commandChecks?.[0]?.commandTrust, "workspace");
        assert.equal(trial.commandChecks?.[0]?.log.length, 4096);
        assert.equal(trial.commandChecks?.[0]?.truncated, true);
        assert.equal(trial.fileAssertions?.[0]?.passed, true);
        checkTrialArtifacts(run, trial);
    }
}

test("EV1b freezes Git, profiles and preloads, then runs two slots with closed tools and downloadable evidence", async (t) => {
    const fake = injectDocker(t);
    const support = fakeAgent(t);
    const repo = await dockerSuite();
    const { run } = await call<{ run: Run }>("preview", {
        templateId: "docker-test",
        concurrency: 2,
    });
    const requests: string[] = [];

    assert.equal(run.executorVersion, "ev1b-v1");
    assert.equal(run.concurrency, 2);
    assert.deepEqual(run.requiresEV1b, []);
    assert.equal(run.trials[0]?.ev1b?.pinnedRef, repo.pinned);
    assert.deepEqual(run.trials[0]?.ev1b?.skills, ["Report.Format", "Support.Data"]);
    assert.deepEqual(run.trials[0]?.ev1b?.mcp, ["fixture"]);
    assert.ok(!existsSync(join(run.runDir!, "frozen/1-1/grader/.nadi")));
    assert.ok(!existsSync(join(run.runDir!, "frozen/1-1/grader/.noid")));
    assert.ok(!fake.trace.some(([verb]) => verb === "run" || verb === "image"));
    writeFileSync(support, "live skill changed\n");
    writeFileSync(repo.file, "different ref\n");
    writeFileSync(join(repo.repo, "evaluator/key.txt"), "live grader changed\n");
    git(repo.repo, "commit", "-qam", "Move HEAD");
    await call("settings", { concurrency: 4 });
    // Settings are shared by the suite: put concurrency back so later tests start from one slot.
    t.after(() => call("settings", { concurrency: 1 }));
    dockerResponses(requests);
    const { run: approved } = await approve(run);

    await app.harness.waitForTask(Number(approved.taskId) as TaskId, context);
    assert.equal(requests.length, 4);
    assert.equal(fake.peak(), 2);
    assert.equal(fake.containers.size, 0);
    const launches = fake.trace.filter(([verb]) => verb === "run");
    const verifiers = launches.filter((args) =>
        args.includes("NADI_EVALUATOR=/home/nadi/evaluator"),
    );
    const captures = fake.trace.filter(([verb]) => verb === "capture");

    assert.equal(fake.trace.filter(([verb]) => verb === "resolve-image").length, 4);
    assert.equal(launches.length, 8);
    assert.equal(verifiers.length, 4);
    assert.ok(launches.every((args) => args.includes(fake.image) && args.includes("--pull=never")));

    for (const args of verifiers) {
        assert.ok(args.includes("--network=none") && args.includes("--read-only"));
        assert.ok(!args.some((arg) => ["--mount", "-v", "--volume"].includes(arg)));
    }

    assert.equal(captures.length, 4);

    for (const capture of captures) {
        assert.match(capture.at(-1)!, /kill -STOP -1[\s\S]*tar/);
        const removed = fake.trace.findIndex(([verb, , id]) => verb === "rm" && id === capture[2]);

        assert.ok(removed > fake.trace.indexOf(capture));
    }

    assert.deepEqual(
        fake.trace.filter(([verb]) => verb === "grader"),
        [
            ["grader", "answer key excluded\n", "0"],
            ["grader", "answer key excluded\n", "0"],
        ],
    );
    const { run: done } = await details(run.id);
    const closedIds = fake.trace.filter(([verb]) => verb === "closed").map(([, id]) => id);

    assert.deepEqual(
        new Set(closedIds),
        new Set(done.trials.map((trial) => `nadi:eval:${run.id}:${trial.id}`)),
    );
    checkDockerResult(done);
    await checkDownload(done);
});

test("failed Docker teardown blocks deletion until the eval container can be reaped", async (t) => {
    let failRemoval = true;
    const fake = injectDocker(t, () => failRemoval);

    luna.setResponses([() => fauxAssistantMessage("AX-17")]);
    const preview = await makePreview(DOCKER_SUITE);
    const { run } = await approve(preview);

    await app.harness.waitForTask(Number(run.taskId) as TaskId, context);
    assert.equal(fake.containers.size, 1);
    const report = join(preview.runDir!, "report.md");
    const before = readFileSync(report, "utf8");
    const path = `runs/${run.id}`;

    await call(path, undefined, { method: "DELETE", status: 409 });
    const stored = (await details(run.id)).run;

    assert.equal(stored.cleanupPending, true);
    assert.equal(stored.manifestHash, preview.manifestHash);
    assert.equal(readFileSync(report, "utf8"), before);

    const waiting = await makePreview();

    assert.equal((await approve(waiting)).run.state, "queued");
    await app.pauseAll.stopAll(owner(app));
    failRemoval = false;
    app.pauseAll.resumeAll();
    await waitForEval(waiting.id);
    assert.equal((await storedRun(run.id)).cleanupPending, undefined);
    await call(path, undefined, { method: "DELETE" });
    assert.equal(fake.containers.size, 0);
    assert.ok(!existsSync(preview.runDir!));
});

test("skills.include requires EV1b and validates explicit skill names", async () => {
    const spec = editableExample();
    const withInclude = (name: string) =>
        evalMarkdown({ ...spec, base: { ...spec.base, skills: { include: [name] } } });
    const { requiresEV1b } = await call<{ requiresEV1b: string[] }>("templates", {
        name: "skill-include-requirement",
        markdown: withInclude("Report.Format"),
    });

    assert.deepEqual(requiresEV1b, ["skills.include requires EV1b"]);
    assert.throws(() => parseEval(withInclude(".")), /Invalid eval skill name/);
});

const hiddenSkill =
    "---\ndescription: Internal workflow\ndisable-model-invocation: true\n---\nHidden body";

test("EV1b previews discoverable native skill packages without preloading them", async (t) => {
    fakeAgent(t);
    await call("settings", { evalsRoot: evalStorage });
    const native = join(root, "eval-skills", "Report.Format");
    const entry = "Read [rules](references/rules.md) to format the report.";
    const rules = "Use [data](../../Support.Data/data.txt) from the support package.";
    const inline =
        "---\ndescription: |\n  Draft a report\n  from notes </skills>.\n---\nInline body";
    const plain = "A skill without frontmatter.";
    const malformed = "---\ndescription: [\n---\nA skill with invalid YAML.";
    const suite = "skill-catalog";
    const overrides = {
        profile: "Eval-Builder",
        skills: {
            include: ["Report.Format", "Support.Data"],
            remove: ["Support.Data"],
            replace: { plain, malformed },
            add: { "Report.Format": inline, hidden: hiddenSkill },
        },
    };
    const spec = {
        subject: "Discover frozen skills by description",
        base: { model: LUNA, skills: { include: ["Report.Format", "Report.Format"] } },
        baseline: "native",
        arms: [
            { name: "native", overrides: { skills: { replace: {} } } },
            { name: "inline", overrides },
        ],
        runs: 1,
        cases: [{ name: "one", task: "Read the relevant skill." }],
    };

    writeFixture(join(native, "SKILL.md"), entry);
    writeFixture(join(native, "references/rules.md"), rules);
    writeFixture(join(native, "assets/layout.txt"), "report layout\n");
    await call("templates", { name: suite, markdown: evalMarkdown(spec) });
    const run = await makePreview(suite);
    const folder = (cell: string) => join(run.runDir!, "frozen", cell);
    const config = (cell: string): FrozenConfig =>
        JSON.parse(readFileSync(join(folder(cell), "configuration.json"), "utf8"));
    const skill = (cell: string, path: string) =>
        readFileSync(join(folder(cell), "input/.agents/skills", path), "utf8");
    const nativeConfig = config("1-1");
    const inlineConfig = config("1-2");

    assert.deepEqual(nativeConfig.effective.preloadSkills, []);
    assert.deepEqual(nativeConfig.effective.skills, ["Report.Format", "Support.Data"]);
    assert.deepEqual(nativeConfig.skillSnapshot.names, nativeConfig.effective.skills);
    assert.equal(skill("1-1", "Report.Format/SKILL.md"), entry);
    assert.equal(skill("1-1", "Report.Format/references/rules.md"), rules);
    assert.equal(skill("1-1", "Report.Format/assets/layout.txt"), "report layout\n");
    assert.equal(skill("1-1", "Support.Data/data.txt"), "frozen support\n");
    assert.match(nativeConfig.systemPrompt, /In \.agents\/skills\/<name>\/SKILL\.md:/);
    assert.match(nativeConfig.systemPrompt, /^- Report\.Format: Fixture skill for reports\.$/m);
    assert.doesNotMatch(nativeConfig.systemPrompt, /Preloaded skills:|format the report\./);

    assert.deepEqual(inlineConfig.effective.preloadSkills, []);
    assert.deepEqual(inlineConfig.effective.skills, [
        "Report.Format",
        "hidden",
        "malformed",
        "plain",
    ]);
    assert.equal(skill("1-2", "Report.Format/SKILL.md"), inline);
    assert.equal(skill("1-2", "hidden/SKILL.md"), hiddenSkill);
    assert.throws(() => skill("1-2", "Support.Data/SKILL.md"), { code: "ENOENT" });
    assert.match(
        inlineConfig.systemPrompt,
        /^- Report\.Format: Draft a report from notes &lt;\/skills>\.$/m,
    );
    assert.match(inlineConfig.systemPrompt, /^- malformed\n- plain$/m);
    assert.doesNotMatch(
        inlineConfig.systemPrompt,
        /Preloaded skills:|Internal workflow|^- hidden/m,
    );
});

test("EV1b refuses to freeze standalone skills with local supports but allows illustrative paths", async (t) => {
    const baseDir = join(root, "standalone-skills");
    const filePath = writeFixture(join(baseDir, "report.md"), "Example path: `./rules.md`.");
    const support = join(baseDir, "rules.md");
    const suite = "standalone-skill";
    const spec = editableExample();
    const markdown = evalMarkdown({
        ...spec,
        base: { ...spec.base, skills: { include: ["report"] } },
    });

    const refuse = async (reason: RegExp) => {
        const { error } = await call<{ error: string }>(
            "preview",
            { templateId: suite },
            { status: 400 },
        );

        assert.match(error, reason);
    };

    t.mock.method(
        hostSlot.evalFixtureHost,
        "skills",
        () =>
            [
                {
                    name: "report",
                    description: "Format reports.",
                    baseDir,
                    filePath,
                    sourceInfo: {
                        path: filePath,
                        source: "test",
                        scope: "temporary",
                        origin: "top-level",
                    },
                    disableModelInvocation: false,
                },
            ] satisfies ReturnType<NadiHost["skills"]>,
    );
    await call("settings", { evalsRoot: evalStorage });
    await call("templates", { name: suite, markdown });
    assert.deepEqual((await makePreview(suite)).trials[0]?.ev1b?.skills, ["report"]);

    writeFixture(support, "Real support file.");
    await refuse(/standalone skill.*directory package.*<name>\/SKILL\.md/i);

    rmSync(support);
    symlinkSync(join(baseDir, "missing.md"), support);
    await refuse(/symlinks/);
    writeFileSync(filePath, "Read [rules](.git/rules.md).");
    await refuse(/protected location/);
});

test("EV1b refuses a removed package dependency or an inline disabled preload", async (t) => {
    fakeAgent(t);
    await call("settings", { evalsRoot: evalStorage });
    const spec = editableExample();

    for (const [name, skills, error] of [
        [
            "removed-support",
            { include: ["Report.Format"], remove: ["Support.Data"] },
            /needs a removed package: Support\.Data/,
        ],
        [
            "hidden-preload",
            { add: { hidden: hiddenSkill }, preload: ["hidden"] },
            /preload is not available.*hidden/,
        ],
    ] as const) {
        const markdown = evalMarkdown({ ...spec, base: { ...spec.base, skills } });

        await call("templates", { name, markdown });
        const failure = await call<{ error: string }>(
            "preview",
            { templateId: name },
            { status: 400 },
        );

        assert.match(failure.error, error);
    }
});

test("EV1b preserves the answer, usage, diff and deliverable when verification starts after expiry", async (t) => {
    injectDocker(t);
    fakeAgent(t);
    t.after(() => {
        clockOffset = 0;
    });
    await call("settings", { evalsRoot: evalStorage });
    await call("templates", {
        name: "docker-expiry",
        markdown: evalMarkdown({
            subject: "Verify expiry evidence",
            base: { profile: "Eval-Builder", limits: { maxSeconds: 30 } },
            vary: { "limits.maxTokens": [1024, 2048] },
            runs: 1,
            cases: [{ name: "one", task: "Write the card", start: { files: {} } }],
            checks: [{ command: "test -f card.txt" }],
            assertions: [{ path: "card.txt", contains: "draft" }],
            artifacts: { paths: ["card.txt"] },
        }),
    });
    const { run } = await call<{ run: Run }>("preview", {
        templateId: "docker-expiry",
        concurrency: 1,
    });

    const write = () => askTool("bash", { command: "printf draft > card.txt" });

    const answer = () => {
        clockOffset += 30_000;

        return fauxAssistantMessage("Partial answer");
    };

    luna.setResponses([write, answer, write, answer]);
    const { run: approved } = await approve(run);

    await app.harness.waitForTask(Number(approved.taskId) as TaskId, context);
    const { run: done } = await details(run.id);
    const trial = done.trials[0]!;
    const dir = join(done.runDir!, "trials", trial.id);

    assert.equal(trial.outcome, "limit");
    assert.match(trial.commandChecks?.[0]?.error ?? "", /wall-clock limit/);
    assert.match(trial.fileAssertions?.[0]?.detail ?? "", /wall-clock limit/);
    assert.equal(trial.answer, "Partial answer");
    assert.ok(trial.usage && trial.usage.output > 0);
    assert.match(trial.diffSummary?.preview ?? "", /card.txt/);
    assert.equal(readFileSync(join(dir, "deliverables/card.txt"), "utf8"), "draft");
});

test("verification records in-flight deadline aborts but still propagates Stop", async (t) => {
    const env = new NodeExecutionEnv({ cwd: work });
    const config = {
        checks: [{ command: "exec sleep 2" }],
        assertions: [{ path: "card.txt" }],
        effective: { sandbox: { timeoutSeconds: 2 } },
    } as FrozenConfig;

    t.mock.method(env, "canonicalPath", async (_path: string, ctx: typeof context) => {
        await delay(400, undefined, { signal: ctx.abortSignal });

        throw new Error("The assertion was not cancelled");
    });
    const left = () => 0.05;
    const [check] = await commandChecks(env, config, context, left);
    const [assertion] = await fileAssertions(env, config, context, left);
    const stop = new Error("Stopped by owner");

    assert.match(check?.error ?? "", /wall-clock limit/);
    assert.equal(check?.exitCode, null);
    assert.equal(check?.executionError, "limit");
    assert.match(assertion?.detail ?? "", /wall-clock limit/);
    await assert.rejects(
        fileAssertions(env, config, { ...context, abortSignal: AbortSignal.abort(stop) }, () => 0),
        stop,
    );
});

test("a frozen launcher can still depend on a workspace test", async () => {
    const grader = join(root, "frozen-launcher");
    const launcher = writeFixture(join(grader, "check.sh"), "sh workspace-test.sh\n");
    const cwd = join(root, "launcher-workspace");

    writeFixture(join(cwd, "workspace-test.sh"), "exit 7\n");
    const command = "sh /home/nadi/evaluator/check.sh";
    const env = new NodeExecutionEnv({ cwd });
    const exec = env.exec.bind(env);

    // Translate only the container path in this filesystem fixture, not the command under test.
    env.exec = (_command, options, ctx) => exec(["sh", launcher], options, ctx);
    const [check] = await commandChecks(
        env,
        {
            checks: [{ command }],
            graderHash: sha256("sh workspace-test.sh\n"),
            effective: { sandbox: { timeoutSeconds: 2 } },
        } as FrozenConfig,
        context,
    );

    assert.equal(check?.exitCode, 7);
    assert.equal(check?.frozenEntry, true);
    assert.equal(check?.commandTrust, "workspace");
});

async function inheritedEvalProfile(t: TestContext, name: string) {
    await call("settings", { evalsRoot: evalStorage });
    const profile = `---\nname: ${name}\nnoidFolder: ${work}\nmodel: inherit\n---\nFixture only.\n`;
    const file = writeFixture(join(home, ".agents", "agents", `${name}.md`), profile);

    t.after(() => rmSync(file, { force: true }));
    await app.bots.syncAgentFiles();
    const anchor = app.bots.list().find(({ bot }) => bot.file === file)!.conversationId;

    return { profile, file, anchor };
}

async function trustEvalWorkspace(project: string) {
    mkdirSync(join(project, ".git"), { recursive: true });
    const trusted = await app.commands.createSession(owner(app), { cwd: project });

    app.setProjectTrust(trusted.id, owner(app), "trust");
}

async function draftProfileSuite(suite: string, profile: string, model?: string, thinking?: "off") {
    await call("templates", {
        name: suite,
        markdown: evalMarkdown({
            subject: "Profile's own effective settings",
            baseline: "profile",
            base: {
                profile,
                network: "deny",
                ...(model === undefined ? {} : { model }),
                ...(thinking === undefined ? {} : { thinking }),
            },
            arms: [
                { name: "profile", overrides: {} },
                { name: "override", overrides: { model: "faux/faux-vision" } },
            ],
            runs: 1,
            cases: [{ name: "one", task: "Do not launch a model" }],
        }),
    });
}

const trialPairs = (run: Run) =>
    run.trials.map(({ materialized }) => [materialized.model, materialized.thinking]);

test("EV1b freezes trial overrides and effective profile defaults independently", async (t) => {
    const name = "Eval inherited";
    const { profile, file, anchor } = await inheritedEvalProfile(t, name);
    const project = join(root, "eval-profile-workspace");

    await trustEvalWorkspace(project);
    await app.bots.update(owner(app), anchor, { workspacePath: project });
    const defaults = writeFixture(
        join(project, ".pi", "settings.json"),
        JSON.stringify({
            defaultProvider: "faux",
            defaultModel: "faux-2",
            defaultThinkingLevel: "off",
        }),
    );
    const suite = "profile-pair-ev1b";
    const coordinator = (await app.agentState(botId))?.model;

    await draftProfileSuite(suite, name);
    const inherited = await makePreview(suite);

    assert.deepEqual(trialPairs(inherited), [
        ["faux/faux-2", "off"],
        ["faux/faux-vision", "off"],
    ]);
    assert.notEqual(inherited.trials[0]?.configHash, inherited.trials[1]?.configHash);
    assert.equal(readFileSync(file, "utf8"), profile);
    assert.deepEqual((await app.agentState(botId))?.model, coordinator);
    writeFileSync(file, profile.replace("model: inherit", "model: faux/faux-1"));
    assert.deepEqual(trialPairs(await makePreview(suite)), [
        ["faux/faux-1", "off"],
        ["faux/faux-vision", "off"],
    ]);
    assert.deepEqual(trialPairs((await details(inherited.id)).run), trialPairs(inherited));
    writeFileSync(file, profile.replace("model: inherit", "model: inherit\nthinking: high"));
    const thinking = await call<{ error: string }>(
        "preview",
        { templateId: suite },
        { status: 400 },
    );

    assert.match(thinking.error, /does not support thinking high/);
    await draftProfileSuite("profile-explicit-off-ev1b", name, undefined, "off");
    assert.deepEqual(
        trialPairs(await makePreview("profile-explicit-off-ev1b")),
        trialPairs(inherited),
    );
    writeFileSync(file, profile);
    writeFileSync(defaults, "{ malformed fixture");
    const failure = await call<{ error: string }>(
        "preview",
        { templateId: suite },
        { status: 400 },
    );

    assert.match(
        failure.error,
        /cannot resolve the inherited model.*set the trial model explicitly/i,
    );
    assert.doesNotMatch(failure.error, /malformed fixture|Invalid JSON/);
    await draftProfileSuite("explicit-profile-ev1b", name, "faux/faux-vision");
    assert.deepEqual(trialPairs(await makePreview("explicit-profile-ev1b")), [
        ["faux/faux-vision", "off"],
        ["faux/faux-vision", "off"],
    ]);
});

test("EV1b arms inherit the profile's effective tools; tools.agent [] and no selection stay tool-free", async (t) => {
    const name = "Eval tool groups";
    const { file, profile } = await inheritedEvalProfile(t, name);
    const suite = "profile-tool-groups-ev1b";
    const armTools = async () =>
        (await makePreview(suite)).trials.map((trial) => trial.ev1b?.tools);

    await call("templates", {
        name: suite,
        markdown: evalMarkdown({
            subject: "Profile tool groups",
            baseline: "profile",
            base: { profile: name, model: "faux/faux-1", network: "deny" },
            arms: [
                { name: "profile", overrides: {} },
                { name: "none", overrides: { tools: { agent: [] } } },
            ],
            runs: 1,
            cases: [{ name: "one", task: "Do not launch a model" }],
        }),
    });
    writeFileSync(
        file,
        profile.replace(
            "model: inherit",
            "model: inherit\ntools: [subagent]\ntoolGroups: [core-coding]\nexcludeTools: [bash]",
        ),
    );
    assert.deepEqual(await armTools(), [["edit", "find", "grep", "ls", "read", "write"], []]);
    writeFileSync(file, profile);
    assert.deepEqual(await armTools(), [[], []]);
});

test("EV1b blocks protected or linked workspace defaults without invoking their reader or leaking paths", async (t) => {
    const name = "Eval guarded workspace";
    const { anchor } = await inheritedEvalProfile(t, name);
    const denied = join(root, ".worktrees", "private-eval-workspace");
    const linked = join(root, "linked-eval-settings");
    const missing = join(root, "missing-eval-workspace");

    for (const folder of [denied, linked, missing]) {
        await trustEvalWorkspace(folder);
    }

    const payload = JSON.stringify({
        defaultProvider: "faux",
        defaultModel: "faux-2",
        note: "private-fixture-content",
    });
    const privateDefaults = writeFixture(join(denied, ".pi", "settings.json"), payload);

    mkdirSync(join(linked, ".pi"));
    symlinkSync(privateDefaults, join(linked, ".pi", "settings.json"));
    const readModel = app.commands.sessionStartModel.bind(app.commands);
    const reader = t.mock.method(app.commands, "sessionStartModel", readModel);
    const suite = "guarded-model-ev1b";

    await draftProfileSuite(suite, name);

    for (const workspacePath of [denied, linked, missing]) {
        await app.bots.update(owner(app), anchor, { workspacePath });

        if (workspacePath === missing) {
            rmSync(missing, { recursive: true });
        }

        const { error } = await call<{ error: string }>(
            "preview",
            { templateId: suite },
            { status: 400 },
        );

        assert.match(error, /cannot resolve the inherited model.*set the trial model explicitly/i);
        assert.equal(error.includes(root), false);
        assert.doesNotMatch(error, /private-fixture-content/);
    }

    assert.equal(reader.mock.callCount(), 0);
    await draftProfileSuite("guarded-explicit-ev1b", name, "faux/faux-vision");
    assert.deepEqual(trialPairs(await makePreview("guarded-explicit-ev1b")), [
        ["faux/faux-vision", "off"],
        ["faux/faux-vision", "off"],
    ]);
    assert.equal(reader.mock.callCount(), 0);
});

test("EV1b reloaded against an older Host only refuses the new inheritance path", async (t) => {
    const name = "Eval older Host";
    const { file, profile } = await inheritedEvalProfile(t, name);
    const host = hostSlot.evalFixtureHost;
    const guarded = host.ownerGuardedAgentFileModel;

    t.after(() => {
        host.ownerGuardedAgentFileModel = guarded;
    });
    delete host.ownerGuardedAgentFileModel;
    const suite = "older-host-profile-ev1b";

    await draftProfileSuite(suite, name);
    const { error } = await call<{ error: string }>(
        "preview",
        { templateId: suite },
        { status: 400 },
    );

    assert.match(error, /restart Nadi.*set the trial model explicitly/i);
    writeFileSync(file, profile.replace("model: inherit", "model: faux/faux-1"));
    assert.deepEqual(trialPairs(await makePreview(suite)), [
        ["faux/faux-1", "off"],
        ["faux/faux-vision", "off"],
    ]);
    writeFileSync(file, profile);
    await draftProfileSuite("older-host-explicit-ev1b", name, "faux/faux-vision");
    assert.deepEqual(trialPairs(await makePreview("older-host-explicit-ev1b")), [
        ["faux/faux-vision", "off"],
        ["faux/faux-vision", "off"],
    ]);
});

test("EV1b fixture preview rejects links and excludes evaluator payload aliases", async () => {
    await call("settings", { evalsRoot: evalStorage });

    const suite = "fixture-admission";
    const fixture = join(evalStorage, suite, "input");
    const spec = editableExample();

    spec.cases[0]!.start = { fixture: "input" };
    writeFixture(join(fixture, "evaluator/key.txt"), "unseen holdout");
    writeFixture(join(fixture, "alias.txt"), "unseen holdout");
    writeFixture(join(fixture, "start.txt"), "allowed input");
    symlinkSync(join(fixture, "start.txt"), join(fixture, "link.txt"));
    await call("templates", { name: suite, markdown: evalMarkdown(spec) });
    await call("preview", { templateId: suite }, { status: 400 });
    rmSync(join(fixture, "link.txt"));

    const run = await makePreview(suite);
    const frozen = join(run.runDir!, "frozen", "1-1", "input");

    assert.equal(readFileSync(join(frozen, "start.txt"), "utf8"), "allowed input");
    assert.throws(() => readFileSync(join(frozen, "alias.txt")), /ENOENT/);
    assert.throws(() => readFileSync(join(frozen, "evaluator/key.txt")), /ENOENT/);
});

test("EV1b recovery interrupts all dispatches and reaps only this Om's orphans without replay", async (t) => {
    const fake = injectDocker(t);
    const before = luna.getPendingResponseCount();
    const run = await makePreview(DOCKER_SUITE);
    const instance = sha256(dataDir).slice(0, 12);
    const labels = ["nadi.eval=1", `nadi.eval.run=${run.id}`];
    const ours = fake.create([...labels, `nadi.eval.instance=${instance}`]);
    const foreign = fake.create([...labels, "nadi.eval.instance=someone-else"]);
    const legacy = fake.create([
        "noid.eval=1",
        `noid.eval.instance=${instance}`,
        `noid.eval.run=${run.id}`,
    ]);
    const notices = t.mock.method(NadiApp.prototype, "ownerNotice");
    const id = await stageRestart(run, 2);

    await app.harness.waitForTask(id, context);
    const { run: paused } = await details(run.id);

    assert.equal(paused.state, "paused");
    assert.deepEqual(
        paused.trials.map(({ outcome }) => outcome),
        ["interrupted", "interrupted"],
    );
    assert.deepEqual(
        fake.trace.filter(([verb]) => verb === "rm"),
        [["rm", "-f", ours]],
    );
    assert.deepEqual([...fake.containers.keys()], [foreign, legacy]);
    assert.ok(
        notices.mock.calls.some(
            ({ arguments: [level, text] }) =>
                level === "warning" && text.includes(run.id) && text.includes("pre-cutover"),
        ),
    );
    assert.equal(luna.getPendingResponseCount(), before);
    // The operator removes the legacy container; release the global barrier before the next run.
    fake.containers.delete(legacy);
    app.pauseAll.resumeAll();
    await until(async () => !(await storedRun(run.id)).cleanupPending, "legacy cleanup released");
});

test("EV1b Stop releases both leased containers and keeps the work so far", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const fake = injectDocker(t);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];

    t.after(() => release.resolve());
    luna.setResponses(
        Array.from({ length: 2 }, () => async (_request, options) => {
            signals.push(options!.signal!);

            if (signals.length === 2) {
                entered.resolve();
            }

            await release.promise;

            return fauxAssistantMessage("Late result");
        }),
    );
    const preview = (
        await call<{ run: Run }>("preview", {
            templateId: DOCKER_SUITE,
            concurrency: 2,
        })
    ).run;
    const { run } = await approve(preview);

    await entered.promise;
    assert.equal(fake.containers.size, 2);

    for (const { path } of fake.containers.values()) {
        writeFixture(join(path, "work.txt"), "half done\n");
        writeFixture(join(path, ".gitignore"), "node_modules\n");
        writeFixture(join(path, "node_modules/dep/index.js"), "dependency\n");
    }

    const progress = run.trials.map(({ id }) => join(run.runDir!, "progress", `${id}.diff`));

    t.mock.timers.tick(60_000);
    await until(() => progress.every((path) => existsSync(path)), "both copies of the work so far");

    for (const { path } of fake.containers.values()) {
        assert.match(git(path, "status", "--porcelain"), /^\?\? work\.txt$/m);
    }

    assert.equal((await call<{ run: Run }>(`runs/${run.id}/stop`, {})).run.state, "cancelled");
    await until(
        () => fake.containers.size === 0 && signals.every(({ aborted }) => aborted),
        "both stopped Docker slots",
    );
    release.resolve();
    await app.harness.waitForTask(Number(run.taskId) as TaskId, context);
    const { run: stopped } = await details(run.id);

    assert.deepEqual(
        stopped.trials.map(({ outcome }) => outcome),
        ["interrupted", "interrupted"],
    );
    assert.ok(stopped.trials.every(({ artifacts }) => artifacts === undefined));
    assert.ok(progress.every((path) => readFileSync(path, "utf8").includes("+half done")));
});

test(
    "Evals UI: owner inspects EV1b settings, Docker preview, deliverables and sandboxed HTML preview on mobile Chromium",
    { skip: chromium === undefined ? "no Chromium-based browser" : false },
    async (t) => {
        injectDocker(t);
        await call("settings", { evalsRoot: evalStorage, concurrency: 1 });
        luna.setResponses(
            Array.from(
                { length: 2 },
                () => async () =>
                    askTool("bash", {
                        command:
                            "mkdir -p out && printf '{\"id\":\"AX-17\"}' > out/summary.json && printf '<h1>AX-17</h1>' > out/summary.html",
                    }),
            ),
        );
        const page = await evalBrowserPage(t, "evals-ev1b-chromium");

        await page.navigate(new URL(`/s/${conversationId}`, base).href);
        await waitForEvalsMenu(page);
        // Evals is its own page (rail and launcher), not a Settings page.
        await page.evaluate(`
            const ui = await import("/extensions/extension-ui.js");
            ui.extensionMenuItems().find((item) => item.label === "Evals").run();
        `);
        assert.ok(await page.waitFor({ text: "Suites" }));
        await page.click({ label: "Settings" });
        assert.ok(await page.waitFor({ text: "Evals root" }));
        // The back stack drops taps during its 280ms settling window after a sheet moves.
        await page.waitFor({ ms: 300 });
        await page.click({
            selector: '[aria-label="Eval Lab settings"] button[aria-label="Close"]',
        });
        await page.waitFor({ ms: 300 });
        assert.ok(await page.waitFor({ selector: '#eval-lab-tab-suites[aria-selected="true"]' }));
        assert.ok(await page.waitFor({ text: DOCKER_SUITE }));
        const runId = await previewFixtureSuite(page, DOCKER_SUITE);

        assert.ok(await page.waitFor({ text: "EV1b Docker" }));
        const facts = JSON.parse(
            await page.evaluate(
                `Array.from(document.querySelectorAll('.ev-preview-facts > span'), el => el.innerText)`,
            ),
        );

        assert.deepEqual(facts.slice(0, 6), [
            "2 trials (2 × 1 × 1)",
            "96 max rounds (all trials)",
            "48 max rounds / trial",
            "4,000,000 total tokens / trial",
            "65,536 output tokens / trial (where set)",
            "900s limit / trial",
        ]);
        const frozen = await page.evaluate(
            `document.querySelector('.ev-frozen-item').parentElement.innerText`,
        );

        assert.match(frozen, /Shell checks.*\n.*json\.load/i);
        assert.match(frozen, /Write valid, self-contained HTML and JSON\./);
        assert.match(frozen, /Read shipment\.txt;/);
        assert.ok(await page.waitFor({ text: "Approve & Run" }));
        await page.click({ label: "Approve & Run" });
        await until(
            async () => (await details(runId)).run.state === "done",
            "Docker run done",
            15_000,
        );
        await page.click({ selector: '[aria-label="Cases"] .ev-row' });
        assert.ok(await page.waitFor({ text: "Deliverables (2)" }));
        assert.ok(await page.waitFor({ text: "Bundle (.tar.gz)" }));
        await page.evaluate(`
            const row = [...document.querySelectorAll('.ev-artifact-row')].find((r) => r.textContent.includes('summary.html'));
            [...row.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Preview').click();
        `);
        assert.ok(await page.waitFor({ text: "Opaque-origin sandbox" }));
        const frame = 'iframe.ev-html-frame[title="summary.html"][src="/a/frame"][sandbox]';

        assert.ok(await page.waitFor({ selector: `${frame}:not([sandbox~="allow-same-origin"])` }));
    },
);

test("eval_run shows the frozen case and command on the approval card", async () => {
    const turn = send(`run-card:${DOCKER_SUITE}`, botId);

    await until(() => app.approvals.all().some(({ tool }) => tool === "eval_run"), "Docker card");
    const card = app.approvals.all().find(({ tool }) => tool === "eval_run")!;

    await app.answerApproval(card.id, false, owner(app));
    await turn;
    const { runId } = JSON.parse(receipts.at(-1)!) as { runId: string };
    const { run } = await details(runId);

    assert.ok(card.subject.includes(run.spec.cases[0]!.task));
    assert.ok(card.subject.includes(JSON.stringify(run.spec.checks![0]!.command)));
    assert.ok(card.subject.includes(run.manifestHash));
    const shown = JSON.parse(card.subject.slice(card.subject.indexOf("\n") + 1)) as {
        localTools: { arm: string; case: string; tools: string[] }[];
        maxBudgetPerTrial: unknown;
        maxRoundsAcrossTrials: number;
    };

    assert.deepEqual(shown.maxBudgetPerTrial, {
        maxRounds: 48,
        maxTokens: 4_000_000,
        maxOutputTokens: 65_536,
        maxSeconds: 900,
    });
    assert.equal(shown.maxRoundsAcrossTrials, 96);
    assert.ok(!("maxCalls" in shown));
    const cell = (arm: number, caseIndex: number) =>
        shown.localTools.find(
            (row) =>
                row.arm === run.spec.arms[arm]!.name &&
                row.case === run.spec.cases[caseIndex]!.name,
        )?.tools;

    assert.equal(shown.localTools.length, run.spec.arms.length * run.spec.cases.length);

    for (const { arm, caseIndex, ev1b } of run.trials) {
        assert.deepEqual(cell(arm, caseIndex), ev1b!.tools);
    }
});

test("disabling Evals with a pending approval leaves the run in preview", async () => {
    const beforeCalls = isolatedCalls.length;
    const turn = send(`run-card:${TEXT_SUITE}`, botId);

    await until(() => app.approvals.all().some(({ tool }) => tool === "eval_run"), "pending card");
    const card = app.approvals.all().find(({ tool }) => tool === "eval_run")!;
    const { runs } = (await app.harness.snapshot(RunsDoc, context))!;
    const run = runs.at(-1)!;

    await app.setExtensionEnabled(owner(app), EXTENSION, false);

    try {
        await app.answerApproval(card.id, true, owner(app));
        await turn;
    } finally {
        await app.setExtensionEnabled(owner(app), EXTENSION, true);
    }

    assert.match(receipts.at(-1)!, /Evals was turned off while waiting for approval/);
    const stored = (await details(run.id)).run;

    assert.equal(stored.state, "preview");
    assert.equal(stored.taskId, undefined);
    assert.equal(isolatedCalls.length, beforeCalls);
});

test("eval_report paginates trial rows by serialized UTF-8 bytes", async (t) => {
    await app.setLimits(owner(app), { evalViewBytes: 24_000 });
    t.after(() => app.setLimits(owner(app), { evalViewBytes: null }));

    const run = await makePreview();
    const large = "界".repeat(300);

    await app.harness.commit(async (tx) => {
        const stored = (await tx.doc(RunsDoc)).runs.find(({ id }) => id === run.id)!;

        for (const trial of stored.trials) {
            trial.detail = large;
            trial.answer = large.repeat(60);
            trial.commandChecks = Array.from({ length: 14 }, () => ({
                command: large,
                log: "",
                exitCode: 0,
                truncated: false,
            }));
        }

        stored.trials.push(
            ...Array.from({ length: 252 }, (_, i) => ({ ...run.trials[0]!, id: `extra-${i}` })),
        );
    }, context);
    await send(`report:${run.id}`);
    const summaryText = receipts.at(-1)!;
    const summary = JSON.parse(summaryText) as {
        totalTrials: number;
        trialsIndexTruncated: boolean;
    };

    assert.ok(Buffer.byteLength(summaryText, "utf8") <= 24_000);
    assert.equal(summary.totalTrials, 256);
    assert.equal(summary.trialsIndexTruncated, true);

    await send(`report-trials:${run.id}:0:50`);
    const text = receipts.at(-1)!;
    const page = JSON.parse(text) as {
        trials: { id: string }[];
        nextOffset: number;
        truncated: boolean;
    };

    assert.ok(Buffer.byteLength(text, "utf8") <= 24_000);
    assert.ok(page.trials.length > 0 && page.trials.length < run.trials.length);
    assert.equal(page.truncated, true);
    assert.equal(page.nextOffset, page.trials.length);
    await send(`report-trials:${run.id}:${page.nextOffset}:1`);
    const nextPage = JSON.parse(receipts.at(-1)!) as { trials: { id: string }[] };

    assert.equal(nextPage.trials[0]?.id, run.trials[page.nextOffset]!.id);

    await send(`report-trial:${run.id}:${run.trials[0]!.id}:16000`);
    const trialText = receipts.at(-1)!;
    const report = JSON.parse(trialText) as { trial: { answer: string; answerTruncated: boolean } };

    assert.ok(Buffer.byteLength(trialText, "utf8") <= 24_000);
    assert.ok(report.trial.answer.length > 0);
    assert.equal(report.trial.answerTruncated, true);
});

test("the single trial view fits verdict details before a long trace at minimum bytes", async () => {
    const run = await makePreview();
    const trial = run.trials[0]!;
    const limit: typeof defaultLimit = (key) =>
        key === "evalViewBytes" || key === "evalDetailChars" ? 16_000 : defaultLimit(key);

    trial.trace = Array(100).fill({ turn: 1, tool: "bash", args: "x".repeat(200) });
    trial.traceChecks = [{ tool: "bash", max: 0, count: 100, passed: false }];
    trial.answer = '"'.repeat(10_000);
    const out = formatSingleTrial(run, trial.id, undefined, limit);

    assert.ok(Buffer.byteLength(JSON.stringify(out)) <= 16_000);
    assert.deepEqual(out.trial.traceChecks, trial.traceChecks);
    assert.equal(out.trial.answerTruncated, true);
    assert.equal(out.trial.traceTruncated, true);
});

test("eval_list and eval_get are incremental and the Evals prompt guide is gated", async () => {
    // 1. Prompt guide appears only where eval tools are offered (bot chat, not ordinary shared session).
    await send("check-guide", conversationId);
    assert.equal(offeredPrompts.at(-1)?.includes("```nadi-eval"), false);
    await send("list", botId);
    assert.equal(offeredTools.at(-2)?.includes("eval_list"), true);
    assert.equal(offeredTools.at(-2)?.includes("eval_get"), true);
    assert.equal(offeredTools.at(-2)?.includes("eval_report"), true);
    assert.equal(offeredPrompts.at(-2)?.includes("```nadi-eval"), true);

    const listed = JSON.parse(receipts.at(-1)!) as {
        templates: { id: string; revision: string }[];
        runs: { id: string; state: string }[];
    };

    assert.ok(listed.templates.some(({ id }) => id === "skill-text-ab"));
    assert.ok(listed.templates.some(({ id }) => id === "docker-skill-deliverable"));
    assert.ok(Array.isArray(listed.runs));

    // 2. eval_get returns bounded Markdown slice with truncation metadata.
    await send("get", botId);
    const got = JSON.parse(receipts.at(-1)!) as {
        id: string;
        revision: string;
        truncated: boolean;
        markdown: string;
        totalChars: number;
    };

    assert.equal(got.id, "docker-skill-deliverable");
    assert.equal(got.truncated, true);
    assert.equal(got.markdown.length, 400);
    assert.ok(got.totalChars > 400);
});

async function latestEvalDetails<T>(tool: string) {
    const { entries } = await (await app.conversation(botId)).context(context);
    const result = entries.findLast(
        ({ model }) => model?.[0]?.role === "toolResult" && model[0].toolName === tool,
    )?.model?.[0];

    return result?.role === "toolResult" ? (result.details as T | undefined) : undefined;
}

const latestEvalCard = async () =>
    (await latestEvalDetails<{ evalCard?: EvalCard }>("eval_run"))?.evalCard;

async function evalInventory() {
    const [runs, templates] = await Promise.all([
        app.harness.snapshot(RunsDoc, context),
        app.harness.snapshot(TemplatesDoc, context),
    ]);

    return [runs?.runs.length, templates?.templates.length];
}

test("inline eval_run requires exactly one input and saves a distinct frozen draft", async () => {
    const before = await evalInventory();

    for (const [mode, error] of [
        ["neither", /exactly one/],
        ["both", /exactly one/],
        ["revision", /revision cannot/i],
    ] as const) {
        await send(`inline-run:${mode}`);
        assert.match(receipts.at(-1)!, error);
    }

    assert.deepEqual(await evalInventory(), before);
    await send("inline-run:preview");
    const card = await latestEvalCard();

    assert.ok(card);
    const { run } = await details(card.runId);

    assert.match(run.templateId, /^adhoc-/);
    const { templates } = await call<{ templates: Template[] }>("templates");

    assert.equal(templates.find(({ id }) => id === run.templateId)?.revision, run.templateRevision);
    assert.deepEqual(card, {
        runId: run.id,
        manifestHash: run.manifestHash,
        name: run.name,
        subject: run.spec.subject,
        arms: run.spec.arms.map(({ name }) => name),
        caseCount: run.spec.cases.length,
        repeats: run.spec.runs,
        trials: run.trials.length,
        mode: "prompt",
        network: "deny",
        state: "preview",
        previewOnly: true,
    });
    assert.deepEqual(
        await evalInventory(),
        before.map((count) => count! + 1),
    );
    assert.deepEqual(app.approvals.all(), []);
});

async function evalSender(name: string) {
    const user = owner(app);
    const sender = await app.bots.create(user, { name, kind: "host", folder: work });

    await app.commands.configure(sender.id, user, {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    await app.toolPolicies.save(user, sender.id, { delegates: ["EvalBot"] });

    return sender;
}

const delegateToEval = (sender: ConversationId, brief: string) =>
    send(`delegate-eval:EvalBot:${botId}:${brief}`, sender);

test("Group hides direct and Codemode eval tools without hiding them in private delegated chat", async () => {
    const user = owner(app);
    const origin = app.bots.list().find(({ conversationId }) => conversationId === botId)!;
    const { bot: peer, id: sender } = await evalSender("Eval Peer");
    const group = await app.groups.create(user, {
        name: "Shared eval",
        members: [origin.bot.id, peer.id],
    });
    const before = await evalInventory();
    const start = receipts.length;
    const offered = offeredTools.length;
    const probe = "eval-offer-probe";

    await app.groups.send(user, group.id, { text: `@EvalBot ${probe}` });
    await until(
        async () => !(await app.groups.get(user, group.id)).answering,
        "Group Codemode probe finished",
    );
    assert.match(receipts.slice(start).join("\n"), /"offered":false/);
    assert.ok(
        offeredTools
            .slice(offered)
            .every((names) => !names.some((name) => name.startsWith("eval_"))),
    );
    await app.groups.send(user, group.id, { text: "@EvalBot inline-run:ask" });
    await until(
        async () => !(await app.groups.get(user, group.id)).answering,
        "eval Group finished",
    );
    assert.match(
        receipts.slice(start).join("\n"),
        /tool call blocked|not available|not offered|not enabled/i,
    );
    assert.deepEqual(await evalInventory(), before);
    assert.deepEqual(app.approvals.all(), []);

    const privateStart = receipts.length;

    await delegateToEval(sender, probe);
    await until(
        () =>
            receipts
                .slice(privateStart)
                .some((reply) => /"offered":true,"direct":true/.test(reply)),
        "private Codemode offer",
    );
    await until(() => !app.isBusy(botId) && !app.isBusy(sender), "delegated probe settled");
});

test("revoking a delegation while an eval approval waits leaves the run in preview", async () => {
    const { id: sender } = await evalSender("Eval Sender");
    const start = receipts.length;

    await delegateToEval(sender, "delegated-run");
    await until(
        () => app.approvals.all().some(({ tool }) => tool === "eval_run"),
        "delegated approval",
    );
    const card = app.approvals.all().find(({ tool }) => tool === "eval_run")!;
    const { runId } = JSON.parse(card.subject.slice(card.subject.indexOf("\n{") + 1));

    await app.toolPolicies.save(owner(app), sender, { delegates: [] });
    await app.answerApproval(card.id, true, owner(app));
    await until(() => !app.isBusy(botId) && !app.isBusy(sender), "delegated turn settled");
    assert.equal((await details(runId)).run.state, "preview");
    assert.match(receipts.slice(start).join("\n"), /may no longer delegate/);
});

test("eval_run timeout keeps the preview and persists a timed_out card", async (t) => {
    const prev = process.env.NADI_APPROVAL_MINUTES;

    process.env.NADI_APPROVAL_MINUTES = "0.01";
    t.after(() => {
        if (prev === undefined) {
            delete process.env.NADI_APPROVAL_MINUTES;
        } else {
            process.env.NADI_APPROVAL_MINUTES = prev;
        }
    });
    await send(`run-card:${TEXT_SUITE}`);
    const card = await latestEvalCard();

    assert.equal(card?.state, "timed_out");
    assert.equal(card.previewOnly, false);
    assert.equal((await details(card.runId)).run.state, "preview");
});

test("eval_run is owner-only and an approved run is available via eval_report", async () => {
    // eval_run raises an owner-only approval card: Deny keeps the preview, Allow runs it.
    const guest = app.config.addUser("EvalGuest", "guest");
    const callsBeforeDeny = isolatedCalls.length;
    const denyTurn = send("run-card", botId);

    await until(() => app.approvals.all().some(({ tool }) => tool === "eval_run"), "deny card");
    const denyCard = app.approvals.all().find(({ tool }) => tool === "eval_run")!;

    assert.equal(denyCard.ownerOnly, true);
    assert.match(app.cannotAllow(guest.user, denyCard) ?? "", /Only the owner/);
    assert.equal(app.cannotAllow(owner(app), denyCard), undefined);
    await app.answerApproval(denyCard.id, false, owner(app));
    await denyTurn;

    const denied = JSON.parse(receipts.at(-1)!) as {
        runId: string;
        state: string;
        approved: boolean;
    };

    assert.equal(denied.approved, false);
    assert.equal(denied.state, "preview");
    assert.equal((await latestEvalCard())?.state, "denied");
    assert.equal(isolatedCalls.length, callsBeforeDeny);

    // Now Allow via the approval card in chat and verify trials run and report incrementally.
    luna.setResponses([
        () => fauxAssistantMessage("Shipped concise answer 1"),
        () => fauxAssistantMessage("Shipped concise answer 2"),
        () => fauxAssistantMessage("Shipped concise answer 3"),
        () => fauxAssistantMessage("Shipped concise answer 4"),
    ]);
    const allowTurn = send("run-card", botId);

    await until(() => app.approvals.all().some(({ tool }) => tool === "eval_run"), "allow card");
    const allowCard = app.approvals.all().find(({ tool }) => tool === "eval_run")!;

    await app.answerApproval(allowCard.id, true, owner(app));
    await allowTurn;

    const launched = JSON.parse(receipts.at(-1)!) as {
        runId: string;
        state: string;
        approved: boolean;
    };

    assert.equal(launched.approved, true);
    assert.equal(launched.state, "running");
    const card = await latestEvalCard();

    assert.equal(card?.state, "running");
    assert.equal(card.runId, launched.runId);
    await until(async () => (await details(launched.runId)).run.state === "done", "approved run");
    await call(`runs/${launched.runId}/rate`, { verdict: "better", note: "Clear winner" });

    // eval_report returns a summary with the owner's verdict, a trial page, and a clipped answer.
    await send(`report:${launched.runId}`, botId);
    const repSummary = JSON.parse(receipts.at(-1)!) as {
        run: { id: string; state: string; rating: { verdict: string; note: string } };
        summary: ReturnType<typeof evalSummary>;
        trialsIndex: { id: string }[];
    };

    assert.equal(repSummary.run.id, launched.runId);
    assert.equal(repSummary.run.rating.verdict, "better");
    assert.equal(repSummary.run.rating.note, "Clear winner");
    assert.equal(repSummary.trialsIndex.length, 4);

    await send(`report-trials:${launched.runId}`, botId);
    const repTrials = JSON.parse(receipts.at(-1)!) as {
        trials: { id: string }[];
        totalTrials: number;
    };

    assert.equal(repTrials.totalTrials, 4);
    assert.equal(repTrials.trials.length, 1);

    await send(`report-trial:${launched.runId}:${repSummary.trialsIndex[0]!.id}:12`, botId);
    const repOne = JSON.parse(receipts.at(-1)!) as {
        trial: { id: string; answer: string; answerTruncated: boolean };
    };

    assert.equal(repOne.trial.id, repSummary.trialsIndex[0]!.id);
    assert.equal(repOne.trial.answer.length, 12);
    assert.equal(repOne.trial.answerTruncated, true);
});

test("eval tools allow owner-rooted delegations and requested results, but refuse routine-rooted turns", async (t) => {
    const delegated = await openApp(chat, join(root, "evals-delegated"), undefined, {
        mainBot: true,
    });

    t.after(() => delegated.close());
    await delegated.setExtensionEnabled(owner(delegated), EXTENSION, true);

    const mainId = delegated.bots.list().find(({ bot }) => bot.main)!.conversationId;
    const workerId = (
        await delegated.bots.create(owner(delegated), {
            name: "EvalBot",
            role: "Private eval drafting bot",
            instructions: "Draft eval suites.",
            color: "#7aa2f7",
            kind: "host",
            folder: work,
        })
    ).id;

    for (const id of [mainId, workerId]) {
        await delegated.commands.configure(id, owner(delegated), {
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off",
        });
    }

    const person = owner(delegated);
    const text = `delegate-eval:EvalBot:${String(workerId)}`;
    const beforeDirect = receipts.length;

    await delegated.commands.submit(mainId, person, { text, requestId: crypto.randomUUID() });
    await until(
        () =>
            receipts.slice(beforeDirect).some((reply) => reply.includes('"skill-text-ab"')) &&
            receipts.slice(beforeDirect).some((reply) => reply.includes('"totalRuns"')) &&
            !delegated.isBusy(mainId),
        "owner-rooted delegation and requested result eval_list",
    );
    const beforeHook = receipts.length;

    await delegated.commands.submit(
        mainId,
        person,
        { text, requestId: "hook-eval-delegation-1" },
        "webhook External",
    );
    await until(
        () => receipts.length >= beforeHook + 3 && !delegated.isBusy(mainId),
        "webhook-relayed delegation and result tool replies",
    );
    assert.equal(receipts.slice(beforeHook).filter((reply) => refused.test(reply)).length, 2);
});

test("saveTemplate treats blank expectedRevision as omitted when creating and requires real revision on update", async () => {
    const store = {
        templates: [] as {
            id: string;
            name: string;
            markdown: string;
            revision: string;
            updatedAt: number;
        }[],
    };
    const tx = { doc: async () => store } as never;
    const first = {
        id: "blank-rev",
        name: "blank-rev",
        markdown: "# v1",
        revision: "rev-1",
        updatedAt: 1,
    };

    await saveTemplate(tx, first, "");
    assert.equal(store.templates.length, 1);
    await assert.rejects(
        saveTemplate(tx, { ...first, markdown: "# v2", revision: "rev-2" }, "   "),
        /already exists/i,
    );
    await saveTemplate(tx, { ...first, markdown: "# v2", revision: "rev-2" }, "rev-1");
    assert.equal(store.templates[0]?.revision, "rev-2");
});

test("eval tools work inside Codemode on direct owner turns and across two sequential delegation waves", async (t) => {
    // 1. Direct owner turn calling eval_list through Codemode succeeds (non-codemode nested_eval stays refused).
    const beforeCode = receipts.length;

    await send("codemode-list", botId);
    const codeReply = receipts.slice(beforeCode).join("\n");

    assert.match(codeReply, /"skill-text-ab"/);
    assert.doesNotMatch(codeReply, refused);

    // 2. Two sequential top-level waves preserve owner-root proof without increasing lineage depth.
    const seq = await openApp(chat, join(root, "evals-two-wave"), undefined, { mainBot: true });

    t.after(() => seq.close());
    await seq.setExtensionEnabled(owner(seq), EXTENSION, true);
    const mainId = seq.bots.list().find(({ bot }) => bot.main)!.conversationId;
    const firstId = (
        await seq.bots.create(owner(seq), {
            name: "WaveOne",
            kind: "host",
            folder: work,
        })
    ).id;
    const secondId = (
        await seq.bots.create(owner(seq), {
            name: "WaveTwo",
            kind: "host",
            folder: work,
        })
    ).id;

    for (const id of [mainId, firstId, secondId]) {
        await seq.commands.configure(id, owner(seq), {
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off",
        });
    }

    const beforeSeq = receipts.length;

    await seq.commands.submit(mainId, owner(seq), {
        text: "delegate-two-wave:WaveOne:WaveTwo",
        requestId: crypto.randomUUID(),
    });
    await until(
        () =>
            receipts.slice(beforeSeq).some((reply) => reply.includes('"skill-text-ab"')) &&
            receipts.slice(beforeSeq).some((reply) => reply.includes('"totalRuns"')) &&
            !seq.isBusy(mainId),
        "wave-two eval_list and second wake eval_list both succeed",
    );
    assert.equal(
        receipts.slice(beforeSeq).some((reply) => refused.test(reply)),
        false,
    );
});

const smokeSpec = {
    subject: "Check an evaluation run",
    base: { model: LUNA },
    arms: [{ name: "smoke", overrides: {} }],
    cases: [{ name: "one", task: "Complete the trial" }],
    runs: 1,
};

const draftSmoke = (name: string, patch: object) =>
    call<{ template: Template }>("templates", {
        name,
        markdown: evalMarkdown({ ...smokeSpec, ...patch }),
    });

async function runPreview(run: Run) {
    const { run: running } = await approve(run);

    await app.harness.waitForTask(Number(running.taskId) as TaskId, context);

    return details(run.id);
}

test("EV1b rejects protected Git sources at preview and before transfer", async () => {
    const suite = "protected-git-source";
    const fixture = join(evalStorage, suite, "input");
    const requested = ".nadi/repo";
    const source = join(fixture, requested);

    writeFixture(join(source, "sample.txt"), "synthetic private data");
    git(source, "init", "-q");
    git(source, "add", ".");
    git(source, "commit", "-qm", "Initial");
    await call("settings", { evalsRoot: evalStorage, repoRoots: [fixture] });
    await draftSmoke(suite, {
        cases: [{ name: "repo", task: "check", start: { repo: requested, ref: "HEAD" } }],
    });
    const { error } = await call<{ error: string }>(
        "preview",
        { templateId: suite },
        { status: 400 },
    );
    const forbidden = /Git repository source is inside a protected location/;

    assert.match(error, forbidden);

    const frozen = join(evalStorage, suite, "frozen-input");
    const policy = { version: 2 as const, paths: [], sources: [], identities: [], hashes: [] };
    const start = {
        kind: "repo",
        label: "Frozen Git",
        source,
        pinnedRef: git(source, "rev-parse", "HEAD"),
    } as const;

    mkdirSync(frozen);
    await assert.rejects(
        prepareWorkspace(frozen, sha256(""), policy, start, new AbortController().signal),
        forbidden,
    );
});

test("EV1b excludes .nadi from fixtures and Git transfer", async (t) => {
    injectDocker(t);
    const suite = "protected-nadi";
    const fixture = join(evalStorage, suite, "input");
    const repoRoot = join(root, "protected-repos");
    const repo = join(repoRoot, "source");

    for (const dir of [fixture, repo]) {
        writeFixture(join(dir, ".nadi/private.txt"), "synthetic private data");
        writeFixture(join(dir, "public.txt"), "normal data");
    }

    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "Initial");
    await call("settings", { evalsRoot: evalStorage, repoRoots: [repoRoot], concurrency: 1 });
    await draftSmoke(suite, {
        cases: [
            { name: "repo", task: "check", start: { repo: "source", ref: "HEAD" } },
            { name: "fixture", task: "check", start: { fixture: "input" } },
        ],
        checks: [{ command: "test -f public.txt && test ! -e .nadi" }],
    });
    const run = await makePreview(suite);
    const frozen = join(run.runDir!, "frozen", "2-1", "input");

    assert.equal(readFileSync(join(frozen, "public.txt"), "utf8"), "normal data");
    assert.ok(!existsSync(join(frozen, ".nadi")));
    luna.setResponses([fauxAssistantMessage("Done"), fauxAssistantMessage("Done")]);
    const done = await runPreview(run);

    assert.deepEqual(
        done.run.trials.map(({ outcome }) => outcome),
        ["passed", "passed"],
    );
    assert.equal(done.summary.baseline, "smoke");
    assert.equal(done.summary.arms[0]?.deltaPassed, undefined);
    assert.match(done.markdown, /Single-arm smoke run; no comparison/);
    assert.doesNotMatch(done.markdown, /Δ passed|Paired trials/);
});

test("draft names excluded inline inputs and invalid matrix fields", async () => {
    const inline = (path: string) => ({
        cases: [{ ...smokeSpec.cases[0], start: { files: { [path]: "x" } } }],
    });
    const instructions = (path: string) => ({ base: { instructions: { files: { [path]: "x" } } } });

    for (const [patch, reason] of [
        [inline(".nadi/private.txt"), /protected.*\.nadi\/private\.txt/i],
        [inline("evaluator/key"), /evaluator\/key/],
        [inline("answers"), /answers.*answers\/secret/],
        [instructions("answers/secret/AGENTS.md"), /answers\/secret\/AGENTS.md.*answers\/secret/],
        [instructions(".git/AGENTS.md"), /protected.*\.git\/AGENTS.md/i],
        [{ arms: undefined, vary: { "limits.maxTokens": [0] } }, /limits\.maxTokens/],
    ] as const) {
        const markdown = evalMarkdown({
            ...smokeSpec,
            evaluatorOnly: ["answers/secret"],
            ...patch,
        });
        const { error } = await call<{ error: string }>(
            "templates",
            { name: "protected-inline", markdown },
            { status: 400 },
        );

        assert.match(error, reason);
    }
});

test("draft resolves Codemode from the arm and case together", () => {
    const tools = { agent: ["codemode"] };
    const enabled = { settings: { codemode: true } };

    const parse = (base: object, requirements = {}, overrides = {}) => {
        const arms = [{ name: "one", overrides }];
        const cases = [{ ...smokeSpec.cases[0], requirements }];

        return parseEval(evalMarkdown({ ...smokeSpec, base, arms, cases }));
    };

    const hint =
        /Enable Codemode via settings.codemode: true instead of listing codemode in tools\.agent\./;

    parse(botSpec({ tools }), enabled);
    parse(botSpec(), { tools }, enabled);
    assert.throws(() => parse({}, {}, { tools }), hint);
    assert.throws(() => parse(botSpec(), { tools }), hint);
    assert.throws(() => parse({ tools, ...enabled }), hint);
});

test("EV1b freezes six Builder-sized preload bodies in request order", async () => {
    await call("settings", { evalsRoot: evalStorage });
    const preload = ["Router", "Quality", "Rules", "Behavior", "Projects", "Technique"];
    const entries = preload.map(
        (name) => [name, `${name}\n${"Builder fixture.\n".repeat(500)}End ${name}.`] as const,
    );
    const expected = entries.map(
        ([name, body]) => `## ${name} (.agents/skills/${name}/SKILL.md)\n\n${body}`,
    );

    await draftSmoke("preload-builder-size", {
        base: { ...smokeSpec.base, skills: { preload, add: Object.fromEntries(entries) } },
    });
    const { id } = await makePreview("preload-builder-size");
    const { run } = await details(id);

    assert.equal(
        run.trials[0]?.materialized.systemPrompt?.split("\n\nPreloaded skills:\n\n")[1],
        expected.join("\n\n"),
    );
});

test("EV1b checks the default preload count and cumulative UTF-8 bytes at preview", async () => {
    await call("settings", { evalsRoot: evalStorage });
    const names = Array.from({ length: 11 }, (_, i) => `Skill-${i}`);

    for (const [suite, add, message] of [
        [
            "preload-count",
            Object.fromEntries(names.map((name) => [name, "a skill"])),
            /at most 10 skills \/ 96 KiB/,
        ],
        [
            "preload-bytes",
            { First: "é".repeat(24 * 1024), Second: `${"é".repeat(24 * 1024)}!` },
            /exceeds its byte limit/,
        ],
    ] as const) {
        await draftSmoke(suite, {
            base: { ...smokeSpec.base, skills: { preload: Object.keys(add), add } },
        });
        const { error } = await call<{ error: string }>(
            "preview",
            { templateId: suite },
            { status: 400 },
        );

        assert.match(error, message);
    }
});

test("EV1b resolves presets at preview, with per-arm explicit overrides", async () => {
    await call("settings", { evalsRoot: evalStorage });
    await draftSmoke("budget-presets", {
        base: { ...smokeSpec.base, network: "deny" },
        baseline: "default",
        arms: [
            { name: "default", overrides: {} },
            { name: "quick", overrides: { limits: { preset: "quick", maxRounds: 6 } } },
            { name: "standard", overrides: { limits: { preset: "standard" } } },
            { name: "deep", overrides: { limits: { preset: "deep" } } },
        ],
    });
    const run = await makePreview("budget-presets");

    const standard = {
        maxTokens: 4_000_000,
        maxRounds: 48,
        maxSeconds: 900,
        maxOutputTokens: 65_536,
    };

    assert.deepEqual(
        run.trials.map(({ ev1b }) => ev1b?.limits),
        [
            standard,
            { maxTokens: 1_000_000, maxRounds: 6, maxSeconds: 300, maxOutputTokens: 32_768 },
            standard,
            { maxTokens: 12_000_000, maxRounds: 120, maxSeconds: 2_400, maxOutputTokens: 200_000 },
        ],
    );
    assert.equal(run.cost.maxOutputTokens, 200_000);
});

test("legacy saved template and frozen configuration hashes survive; EV1a rejects conflicting output caps", async (t) => {
    injectDocker(t);
    await call("settings", { evalsRoot: evalStorage, repoRoots: [], concurrency: 1 });
    const spec = {
        subject: "Legacy compatibility witness",
        base: { model: LUNA, limits: { maxTokens: 1234 } },
        arms: [
            { name: "base", overrides: {}, baseline: true },
            { name: "other", overrides: {} },
        ],
        cases: [{ name: "plain", task: "Legacy task" }],
        runs: 1,
    };
    // Golden values captured on e933595; config hashes re-captured 2026-12-11 after the owner raised
    // default trial budgets (partial limits now inherit the standard preset). Template revisions are unchanged.
    const expected = [
        [
            "legacy-token-witness",
            spec.base,
            "562b2212bfff7c2d536a290bb9c58717c1bfe810551854b5bb33c3bfab1996c8",
            "9912775f68a9f15eaf59c19c1a7bf18b9b7f1cb15f54b217729b86be8fc0cc7f",
        ],
        [
            "legacy-docker-witness",
            { ...spec.base, network: "deny" },
            "80afa9961e901c99f91bc65fac97076280b2abc2c06acdd976541f981a78a721",
            "b0098e51ed20441e00fcc00abc6f512c95df11e98868658fe168d7270bc53d57",
        ],
    ] as const;

    for (const [suite, base, revision, configHash] of expected) {
        const { template } = await draftSmoke(suite, { ...spec, base });
        const pending = await makePreview(template.id);
        const { run: saved } = await details(`${pending.id}?manifestHash=${pending.manifestHash}`);

        assert.equal(template.revision, revision);
        assert.equal(saved.templateRevision, revision);
        const body =
            pending.runDir === undefined
                ? JSON.stringify(pending.trials[0]!.materialized)
                : readFileSync(join(pending.runDir, "frozen/1-1/configuration.json"), "utf8");

        assert.doesNotMatch(body, /"(harness|botTrial|modelTools|deferredTools)":/);
        assert.doesNotMatch((await details(pending.id)).markdown, /Bot: /);
        // The Docker snapshot binds the machine's absolute input paths. Normalize only the temp root.
        assert.equal(sha256(body.replace(evalStorage, "/evals")), configHash);
        luna.setResponses([fauxAssistantMessage("Done"), fauxAssistantMessage("Done")]);
        const { run: finished } = await runPreview(pending);

        assert.equal(finished.state, "done");
        assert.equal(finished.manifestHash, saved.manifestHash);
        assert.deepEqual(
            finished.trials.map(({ outcome }) => outcome),
            ["not_judged", "not_judged"],
        );
    }

    const limits = { maxOutputTokens: 1234 };

    await draftSmoke("output-alias", { base: { ...smokeSpec.base, limits } });
    assert.equal((await makePreview("output-alias")).cost.maxOutputTokens, 1234);
    await draftSmoke("conflicting-limits", {
        base: { ...smokeSpec.base, limits: { ...limits, maxTokens: 100 } },
    });
    const { error } = await call<{ error: string }>(
        "preview",
        { templateId: "conflicting-limits" },
        { status: 400 },
    );

    assert.match(error, /use one output limit/);
});

const supportedEvalModel = "eval-recording/codex/gpt-5.4";
const unsupportedEvalModel = "eval-recording/normal-only";

async function recordingEvalProvider(
    respond: (payload: Record<string, unknown>, input: Context) => AssistantMessage,
    contextWindow = 128_000,
) {
    function stream(model: Model<Api>, input: Context, options?: SimpleStreamOptions) {
        const events = createAssistantMessageEventStream();
        const raw = { model: model.id, prompt_cache_key: "session" };

        void Promise.resolve(options?.onPayload?.(raw, model)).then(
            (shaped) => {
                const message = {
                    ...respond((shaped ?? raw) as typeof raw, input),
                    model: model.id,
                    provider: model.provider,
                    api: model.api,
                };

                events.end(message);
            },
            (error) =>
                events.end(
                    fauxAssistantMessage([], { stopReason: "error", errorMessage: String(error) }),
                ),
        );

        return events;
    }

    app.models.registerNativeProvider(
        createProvider({
            id: "eval-recording",
            auth: { apiKey: { name: "Recording only", resolve: async () => ({ auth: {} }) } },
            models: ["codex/gpt-5.4", "normal-only"].map((id) => ({
                id,
                name: id,
                api: "openai-responses",
                provider: "eval-recording",
                reasoning: false,
                input: ["text"],
                baseUrl: "http://127.0.0.1:0",
                contextWindow,
                maxTokens: 4096,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            })),
            api: { stream, streamSimple: stream },
        }),
    );
    await app.models.refresh({ allowNetwork: false });
}

test("EV1b offers per-arm tool descriptions without changing parameters or live tools", async (t) => {
    injectDocker(t);
    const observed: ReturnType<typeof getCurrentTools>[number][] = [];

    await recordingEvalProvider((_payload, { messages }) => {
        const read = getCurrentTools(messages).find(({ name }) => name === "read");

        if (read) {
            observed.push(read);
        }

        return fauxAssistantMessage("Done");
    });
    const live = await newSession(app);

    await loadTools(app, live, "read");
    await send("P1.2 live control: before", live);

    const descriptions = { baseline: "Read variant A", challenger: "Read variant B" };

    await draftSmoke("trial-tool-descriptions", {
        base: { model: supportedEvalModel, tools: { agent: ["read"] } },
        baseline: "baseline",
        arms: Object.entries(descriptions).map(([name, read]) => ({
            name,
            overrides: { tools: { descriptions: { read } } },
        })),
    });
    const { run, markdown } = await runPreview(await makePreview("trial-tool-descriptions"));

    await send("P1.2 live control: after", live);

    assert.equal(observed.length, 2);
    assert.equal(liveReadTools.length, 2);
    assert.deepEqual(liveReadTools[1], liveReadTools[0]);

    for (const [arm, description] of Object.entries(descriptions)) {
        assert.deepEqual(
            observed.find((tool) => tool.description === description),
            {
                ...liveReadTools[0],
                description,
            },
        );
        assert.ok(
            markdown.includes(`### ${arm} / one\n\n    ${JSON.stringify({ read: description })}`),
        );
    }

    for (const target of run.trials) {
        await send(`report-trial:${run.id}:${target.id}`);
        const { trial } = JSON.parse(receipts.at(-1)!);
        const arm = run.spec.arms[target.arm]!.name as keyof typeof descriptions;

        assert.deepEqual(trial.toolDescriptions, { read: descriptions[arm] });
    }

    const [baseline, challenger] = run.trials;

    assert.ok(baseline?.configHash && challenger?.configHash);
    assert.notEqual(baseline.configHash, challenger.configHash);
});

test("EV1b rejects descriptions for unloaded tools and still rejects declarations", async () => {
    const cases = [
        {
            name: "unknown",
            tools: { descriptions: { unknown_tool: "No such tool" } },
            match: /tools\.descriptions.*unknown_tool/,
        },
        {
            name: "unselected",
            tools: { agent: ["read"], descriptions: { write: "Not selected" } },
            match: /tools\.descriptions.*write/,
        },
        {
            name: "declarations",
            tools: { declarations: "read" },
            match: /tools\.declarations is not supported/,
        },
    ];

    for (const { name, tools, match } of cases) {
        const suite = `trial-invalid-${name}`;

        await draftSmoke(suite, { base: { model: LUNA, tools } });
        const { error } = await call<{ error: string }>(
            "preview",
            { templateId: suite },
            { status: 400 },
        );

        assert.match(error, match);
    }
});

test("EV1b uses workspace-local search tools, explicit opt-outs and supported Fast requests", async (t) => {
    injectDocker(t);
    const leases = t.mock.method(hostSlot.evalFixtureHost, "registerConversationEnv");
    const observed: { tier: unknown; tools: string[]; results: string[] }[] = [];

    await recordingEvalProvider((payload, input) => {
        const tools = getCurrentTools(input.messages)
            .map(({ name }) => name)
            .sort();
        const results = input.messages
            .filter(({ role }) => role === "toolResult")
            .map(({ content }) => JSON.stringify(content));

        observed.push({ tier: payload.service_tier, tools, results });

        if (tools.length && results.length === 0) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("find", { pattern: "marker.txt" }),
                    fauxToolCall("grep", { pattern: "test-search-hit" }),
                    fauxToolCall("ls", {}),
                ],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage("Done");
    });
    await draftSmoke("trial-options", {
        base: {
            model: supportedEvalModel,
            fast: true,
            settings: { compaction: true },
            tools: { agent: ["find", "grep", "ls"] },
        },
        baseline: "fast",
        arms: [
            { name: "fast", overrides: {} },
            {
                name: "normal",
                overrides: { fast: false, settings: { compaction: false }, tools: { agent: [] } },
            },
            {
                name: "unsupported",
                overrides: { model: unsupportedEvalModel, tools: { agent: [] } },
            },
        ],
        cases: [
            {
                name: "search",
                task: "Search",
                start: { files: { "marker.txt": "test-search-hit" } },
            },
        ],
    });
    const { run } = await runPreview(await makePreview("trial-options"));

    assert.deepEqual(
        run.trials.map(({ outcome }) => outcome),
        ["not_judged", "not_judged", "not_judged"],
    );
    assert.deepEqual(
        observed.map(({ tier }) => tier),
        ["priority", "priority", undefined, undefined],
    );
    assert.deepEqual(
        observed.map(({ tools }) => tools),
        [["find", "grep", "ls"], ["find", "grep", "ls"], [], []],
    );
    const results = observed[1]!.results;

    assert.equal(results.length, 3);

    for (const result of results) {
        assert.match(result, /marker\.txt/);
    }

    assert.ok(results.some((result) => result.includes("test-search-hit")));
    const agents = await Promise.all(
        leases.mock.calls.map(({ arguments: [id] }) => app.harness.snapshot(AgentDoc, id, context)),
    );

    assert.deepEqual(
        agents.map((agent) => agent?.compaction?.enabled),
        [true, false, true],
    );
});

test("trace-only suites show checks and Docker, but vacuous trace checks are refused", () => {
    const markdown = (min: number, max?: number) =>
        evalMarkdown({ ...smokeSpec, traceChecks: [{ tool: "read", min, max }] });
    const suite = parseSuitePreview(markdown(0, 0));

    assert.throws(() => parseEval(markdown(0)), /traceChecks requires max when min is 0/);
    assert.equal(suite?.checkedCount, 1);
    assert.equal(suite?.isEv1b, true);
    assert.throws(() => parseEval(markdown(2, 1)), /min cannot exceed max/);
});

test("ordered trace rules reject malformed steps and unsafe args regex", () => {
    const read = { tool: "read" };
    const unsafe = { ...read, args: { regex: "(x+)+" } };
    const parse = (rule: unknown) => parseEval(evalMarkdown({ ...smokeSpec, traceChecks: [rule] }));

    for (const order of [[read], Array(11).fill(read), [read, {}], [read, { ...read, min: 1 }]]) {
        assert.throws(() => parse({ order }), /traceChecks/);
    }

    assert.throws(() => parse({ order: [read, read], max: 1 }), /traceChecks/);
    parse({ order: [read, { ...read, args: { regex: "^(yes|no)$" } }] });
    assert.throws(() => parse({ order: [read, unsafe] }), /fixed-width atoms/);
});

test("EV1b grades ordered trace steps and reports the verdict", async (t) => {
    injectDocker(t);
    const order = [
        { tool: "bash", args: { contains: "tru" } },
        { tool: "bash", args: { regex: "^false$" }, resultKind: "error" as const },
    ];
    const responses = ["true", "exit 1", "false"].map((command) => askTool("bash", { command }));

    await recordingEvalProvider(() => responses.shift() ?? fauxAssistantMessage("Done"));
    await call("settings", { evalsRoot: evalStorage, concurrency: 1 });
    await draftSmoke("trace-order", {
        base: { model: supportedEvalModel, tools: { agent: ["bash"] } },
        traceChecks: [{ order }],
    });
    const { run } = await runPreview(await makePreview("trace-order"));
    const trial = run.trials[0]!;

    await send(`report-trial:${run.id}:${trial.id}`);
    assert.equal(trial.outcome, "passed", trial.detail ?? "");
    assert.deepEqual(JSON.parse(receipts.at(-1)!).trial.traceChecks, [{ order, passed: true }]);
    const trace = trial.trace!;
    const grade = (entries?: typeof trace) => traceChecks([{ order }], entries)[0]!;
    const missing = { order, passed: false, detail: "Ordered trace step 2 (bash) not found" };

    assert.deepEqual(grade(trace.toReversed()), missing);
    assert.deepEqual(grade(trace.filter(({ args }) => args !== "false")), missing);
    assert.deepEqual(grade(), { order, passed: false, detail: "trace unavailable" });
});

test("EV1b reports ordered tool results and judges trace counts per trial", async (t) => {
    injectDocker(t);
    const model = fauxProvider({
        provider: "trace-fixture",
        models: [{ id: "images", input: ["text", "image"] }],
    });

    app.models.registerNativeProvider(model.provider);
    await app.models.refresh({ allowNetwork: false });
    await call("settings", { evalsRoot: evalStorage, concurrency: 1 });

    const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const command = `printf '%s%s' hidden- result # ${"x".repeat(220)} bash-tail`;
    const imageCalls = [
        fauxToolCall("read", { path: "a.png" }),
        fauxToolCall("read", { path: "b.png" }),
    ];

    for (const [bounds, outcome] of [
        [{ min: 2, max: 2 }, "passed"],
        [{ max: 1 }, "failed"],
    ] as const) {
        const name = `trace-max-${bounds.max}`;
        const fixture = join(evalStorage, name, "input");

        mkdirSync(fixture, { recursive: true });
        writeFileSync(join(fixture, "a.png"), Buffer.from(png, "base64"));
        writeFileSync(join(fixture, "b.png"), Buffer.from(png, "base64"));
        const check = { tool: "read", ...bounds, resultKind: "image" };

        await draftSmoke(name, {
            base: {
                model: "trace-fixture/images",
                tools: { agent: ["read", "bash"] },
                settings: { codemode: true },
            },
            cases: [{ ...smokeSpec.cases[0], start: { fixture: "input" } }],
            traceChecks: [check],
        });
        model.setResponses([
            fauxAssistantMessage(imageCalls, { stopReason: "toolUse" }),
            askTool("bash", { command }),
            askTool("read", { path: "missing.txt" }),
            askTool("codemode", { code: 'text("Hello");' }),
            fauxAssistantMessage("Done"),
        ]);
        const { run } = await runPreview(await makePreview(name));

        await send(`report-trial:${run.id}:${run.trials[0]!.id}`);
        const raw = receipts.at(-1)!;
        const { trial } = JSON.parse(raw);

        assert.equal(trial.outcome, outcome, raw);
        assert.deepEqual(trial.traceChecks, [{ ...check, count: 2, passed: outcome === "passed" }]);
        assert.deepEqual(trial.trace, [
            { turn: 1, tool: "read", args: "a.png", resultKind: "image", mimeType: "image/png" },
            { turn: 1, tool: "read", args: "b.png", resultKind: "image", mimeType: "image/png" },
            { turn: 2, tool: "bash", args: command.slice(0, 199) + "…", resultKind: "text" },
            { turn: 3, tool: "read", args: "missing.txt", resultKind: "error" },
            { turn: 4, tool: "codemode", args: "code", resultKind: "text" },
        ]);
        assert.ok(
            !raw.includes(png) && !raw.includes("hidden-result") && !raw.includes("bash-tail"),
        );

        await send(`report:${run.id}`);
        const { summary } = JSON.parse(receipts.at(-1)!);

        assert.deepEqual(summary.arms[0].traceMetrics, {
            tracedTrials: 1,
            callsByTool: { read: 3, bash: 1, codemode: 1 },
            multiCallTurns: 1,
            codemodeCalls: 1,
            imageResults: 2,
        });
    }
});

test("EV1b preserves a completed receipt when a malformed result makes tracing unavailable", async (t) => {
    injectDocker(t);
    let rounds = 0;

    await recordingEvalProvider(() =>
        ++rounds <= 2 ? askTool("ls", {}) : fauxAssistantMessage("Done"),
    );
    await call("settings", { evalsRoot: evalStorage, concurrency: 1 });
    const check = { tool: "read", max: 0 };

    await draftSmoke("malformed-trace", {
        base: { model: supportedEvalModel, tools: { agent: ["ls"] } },
        traceChecks: [check],
        checks: [{ command: "true" }],
    });
    const proto = await app.harness.commit((tx) => Object.getPrototypeOf(tx) as Tx, context);
    const scan = proto.scanEntries;

    async function corruptResult(this: Tx, ...args: Parameters<Tx["scanEntries"]>) {
        const page = await scan.apply(this, args);
        const items = page.items.map((entry) => {
            const message = entry.model?.[0];

            return message?.role === "toolResult" && message.toolName === "ls"
                ? { ...entry, model: [{ ...message, content: null }] }
                : entry;
        });

        return { ...page, items };
    }

    t.mock.method(proto, "scanEntries", corruptResult);
    const { run } = await runPreview(await makePreview("malformed-trace"));
    const trial = run.trials[0]!;

    assert.equal(trial.outcome, "failed");
    assert.equal(trial.answer, "Done");
    assert.ok(trial.usage);
    assert.equal(trial.rounds, 2);
    assert.equal(trial.commandChecks?.[0]?.exitCode, 0);
    assert.equal(trial.trace, undefined);
    assert.deepEqual(trial.traceChecks, [{ ...check, passed: false, detail: "trace unavailable" }]);
});

test("EV1b compacts in the foreground and receipts include pre-compaction rounds and summary usage", async (t) => {
    injectDocker(t);
    const leases = t.mock.method(hostSlot.evalFixtureHost, "registerConversationEnv");
    const calls: string[] = [];
    let toolRounds = 0;

    await recordingEvalProvider((_payload, { messages }) => {
        const summary = getCurrentSystemPrompt(messages).includes(
            "context summarization assistant",
        );

        if (summary || toolRounds === 2) {
            calls.push(summary ? "summary" : "answer");
            const reply = fauxAssistantMessage(summary ? "Trial progress" : "Done");

            return { ...reply, usage: { ...reply.usage, input: 10, output: 5, totalTokens: 15 } };
        }

        calls.push("tool");
        // First request is in the background-only band, second exceeds the blocking threshold.
        const input = ++toolRounds === 1 ? 90_000 : 115_000;
        const reply = fauxAssistantMessage(
            [{ type: "text", text: "round ".repeat(16_000) }, fauxToolCall("ls", {})],
            { stopReason: "toolUse" },
        );

        return { ...reply, usage: { ...reply.usage, input, output: 1, totalTokens: input + 1 } };
    });
    await draftSmoke("blocking-compaction", {
        base: {
            model: supportedEvalModel,
            tools: { agent: ["ls"] },
            settings: { compaction: true },
        },
    });
    const { run } = await runPreview(await makePreview("blocking-compaction"));
    const [trial] = run.trials;
    const childId = leases.mock.calls[0]!.arguments[0];
    const child = (await app.harness.conversation(childId, context))!;
    const { items } = await child.entries({}, 32, undefined, context);

    const { messages } = await child.context(context);
    const activeRounds = messages.filter(
        (message) => message.role === "assistant" && message.stopReason === "toolUse",
    );
    const agent = await app.harness.snapshot(AgentDoc, childId, context);

    assert.equal(agent?.compaction?.modelOverrides?.[supportedEvalModel]?.backgroundTokens, 0);
    assert.deepEqual(calls, ["tool", "tool", "summary", "answer"]);
    assert.equal(items.filter(CompactionEntry.is).length, 1);
    assert.equal(activeRounds.length, 1);
    assert.equal(trial?.outcome, "not_judged");
    assert.equal(trial?.rounds, 2);
    assert.deepEqual(trial?.usage, { input: 205_020, output: 12, cacheRead: 0, cacheWrite: 0 });
});

test("EV1b applies output and legacy total caps to accumulated model usage, including cache in the total", async (t) => {
    injectDocker(t);
    await recordingEvalProvider((_payload, { messages }) => {
        const reply = messages.some(({ role }) => role === "toolResult")
            ? fauxAssistantMessage("Done")
            : askTool("ls", {});

        return {
            ...reply,
            usage: {
                ...reply.usage,
                input: 10,
                output: 10,
                cacheRead: 450,
                cacheWrite: 110,
                totalTokens: 580,
            },
        };
    });
    await draftSmoke("cumulative-caps", {
        base: { model: supportedEvalModel, tools: { agent: ["ls"] } },
        baseline: "control",
        arms: [
            { name: "control", overrides: { limits: { maxTokens: 5_000 } } },
            { name: "output", overrides: { limits: { maxTokens: 5_000, maxOutputTokens: 20 } } },
            { name: "total", overrides: { limits: { maxTokens: 1_500 } } },
        ],
    });
    const { run } = await runPreview(await makePreview("cumulative-caps"));

    assert.deepEqual(
        run.trials.map(({ outcome, usage }) => [outcome, usage?.output]),
        [
            ["not_judged", 20],
            ["limit", 10],
            ["limit", 10],
        ],
    );
    assert.ok(
        run.trials
            .slice(1)
            .every(({ detail }) => detail?.includes("token or provider output limit")),
    );
});

test("zero-check runs are not judged, but execution errors still take precedence", async (t) => {
    const fake = injectDocker(t);
    const guest = app.config.addUser("Eval rating guest", "guest");
    const answer = fauxAssistantMessage("Complete saved answer");
    const failure = fauxAssistantMessage("", { stopReason: "error" });

    for (const docker of [false, true]) {
        const suite = docker ? "docker-unjudged" : "isolated-unjudged";

        await draftSmoke(suite, {
            runs: 2,
            base: { model: LUNA, ...(docker ? { network: "allow" } : {}) },
        });
        const preview = await makePreview(suite);

        assert.equal(preview.executorVersion, docker ? "ev1b-v1" : "ev1a-v1");
        luna.setResponses([answer, failure]);
        const { run } = await runPreview(preview);

        assert.deepEqual(
            run.trials.map(({ outcome }) => outcome),
            ["not_judged", "model error"],
        );
        assert.deepEqual(run.caseRatings, []);
        assert.deepEqual(run.revisions, []);
        const regrade = `runs/${run.id}/regrade`;
        const body = {
            caseChecks: { one: { answerChecks: [{ contains: "Complete saved answer" }] } },
        };

        await call(regrade, body, { token: guest.token, status: 404 });
        const graded = await call<{ run: Run }>(regrade, body);

        assert.equal(graded.run.revisions?.[0]?.trials[0]?.checks[0]?.passed, true);

        await app.harness.commit(async (tx) => {
            const stored = (await tx.doc(RunsDoc)).runs.find(({ id }) => id === run.id)!;

            stored.trials[0]!.outcome = "passed";
        }, context);
        const view = await details(run.id);
        const cell = view.summary.cases[0]!.arms[0]!;

        assert.equal(view.run.trials[0]!.outcome, "not_judged");
        assert.equal(cell.status, "incomplete");
        assert.equal(cell.passRate, null);
        assert.equal(view.summary.arms[0]!.passRate, null);
        assert.ok(!("comparisons" in view.summary.cases[0]!));
        const stored = (await app.harness.snapshot(RunsDoc, context))!.runs.find(
            ({ id }) => id === run.id,
        )!;

        assert.equal(stored.trials[0]!.outcome, "passed");
    }

    const launches = fake.trace.filter(([verb]) => verb === "run");

    assert.deepEqual(
        launches.map((args) => args.find((arg) => arg.startsWith("--network="))),
        ["--network=bridge", "--network=none", "--network=bridge", "--network=none"],
    );
    assert.equal(fake.containers.size, 0);
});

test("a verifier transport error stays out of paired pass and failure counts", async (t) => {
    injectDocker(t);
    const exec = NodeExecutionEnv.prototype.exec;
    const command = "printf verifier";

    t.mock.method(
        NodeExecutionEnv.prototype,
        "exec",
        async function (this: NodeExecutionEnv, ...args: Parameters<typeof exec>) {
            if (args[0] === command && (await this.readTextFile("outage", context)).ok) {
                return err(new ExecutionError("unknown", "Synthetic verifier connection lost"));
            }

            return exec.apply(this, args);
        },
    );
    await draftSmoke("verifier-outage", {
        base: { model: LUNA, tools: { agent: ["bash"] } },
        baseline: "smoke",
        arms: [...smokeSpec.arms, { name: "challenger", overrides: {} }],
        checks: [{ command }],
    });
    luna.setResponses([
        fauxAssistantMessage("Done"),
        askTool("bash", { command: "touch outage" }),
        fauxAssistantMessage("Done"),
    ]);
    const preview = (
        await call<{ run: Run }>("preview", { templateId: "verifier-outage", concurrency: 1 })
    ).run;
    const { run, summary } = await runPreview(preview);

    assert.deepEqual(
        run.trials.map(({ outcome }) => outcome),
        ["passed", "tool call"],
    );
    assert.equal(run.trials[1]?.commandChecks?.[0]?.exitCode, null);
    assert.equal(summary.cases[0]?.comparisons?.[0]?.status, "incomplete");
    assert.equal(summary.arms[1]?.judgedCount, 0);
});

test("case deltas compare each named challenger and keep unjudged/unfinished trials out of the pass denominator", async () => {
    const matrix = [
        [["passed", "passed"], ["failed", "failed"], "broke"],
        [["failed", "failed"], ["passed", "passed"], "fixed"],
        [["passed", "passed"], ["passed", "failed"], "flaky"],
        [["passed", "passed"], ["passed", "passed"], "same"],
        [["not_judged", "not_judged"], ["not_judged", "not_judged"], "not_judged"],
        [["passed", "passed"], ["passed", "model error"], "incomplete"],
        [["passed", "passed"], ["passed", undefined], "incomplete"],
    ] as const;

    await draftSmoke("case-deltas", {
        runs: 2,
        baseline: "base",
        arms: ["base", "variant", "control"].map((name) => ({ name, overrides: {} })),
        cases: matrix.map((_, i) => ({ name: `case-${i}`, task: "Answer" })),
        answerChecks: [{ contains: "pass" }],
    });
    const run = await makePreview("case-deltas");

    for (const trial of run.trials) {
        const pair = matrix[trial.caseIndex]!;
        const outcome = pair[trial.arm === 1 ? 1 : 0][trial.repetition - 1];

        trial.phase = outcome === undefined ? "pending" : "done";
        trial.outcome = outcome;
    }

    const { cases } = evalSummary(run);

    assert.deepEqual(
        cases.map(({ caseIndex, comparisons }) => [
            caseIndex,
            ...comparisons!.map(({ challengerArm, status }) => [challengerArm, status]),
        ]),
        matrix.map(([base, , delta], i) => [
            i,
            ["variant", delta],
            ["control", base[0] === "not_judged" ? "not_judged" : "same"],
        ]),
    );
    const cells = cases.map(({ arms }) => arms[1]!);

    assert.deepEqual(
        cells.map(({ k, judgedCount, passAll, passAny }) => [k, judgedCount, passAll, passAny]),
        [
            [2, 2, false, false],
            [2, 2, true, true],
            [2, 2, false, true],
            [2, 2, true, true],
            [2, 0, null, null],
            [2, 1, null, true],
            [1, 1, true, true],
        ],
    );
    assert.equal(cells[6]!.totalCount, 2);
    assert.equal(cells[6]!.passRate, 1);
});

test("run model uses the selected challenger verdict and server repeat stats", async () => {
    await draftSmoke("ui-selected-challenger", {
        runs: 2,
        baseline: "a",
        arms: ["a", "b", "c"].map((name) => ({ name, overrides: {} })),
        answerChecks: [{ contains: "pass" }],
    });
    const run = await makePreview("ui-selected-challenger");

    for (const trial of run.trials) {
        trial.phase = "done";
        trial.outcome = trial.arm === 1 ? "failed" : "passed";
    }

    const summary = evalSummary(run);

    assert.equal(summary.cases[0]?.status, "broke");

    // Run details may be paged: no raw challenger repeats in this response.
    const { rows, passAll, passAny, passK } = deriveRunModel(
        { ...run, trials: run.trials.filter(({ arm }) => arm === 0) },
        summary,
        {},
        2,
    );

    assert.equal(rows[0]?.outcome, "same");
    assert.deepEqual(rows[0]?.statsB, { ...summary.cases[0]?.arms[2], label: "2/2" });
    assert.deepEqual([passAll, passAny, passK], ["100%", "100%", 2]);
});

test("owner case ratings record abstention without changing the manifest or deterministic results", async () => {
    await draftSmoke("rating-scope", {
        baseline: "smoke",
        arms: [...smokeSpec.arms, { name: "challenger", overrides: {} }],
        cases: [
            ...smokeSpec.cases,
            { name: "two", task: "Answer", answerChecks: [{ contains: "yes" }] },
        ],
    });
    const preview = await makePreview("rating-scope");

    luna.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("yes")));
    const original = await runPreview(preview);
    const guest = app.config.addUser("Case rating guest", "guest");
    const path = `runs/${preview.id}/case-rating`;
    const rating = { caseIndex: 0, label: "cant_tell", note: "No criterion." };

    await call(path, rating, { token: guest.token, status: 404 });
    await call(path, { ...rating, challengerArm: "smoke" }, { status: 400 });
    await call(path, rating);
    await call(path, { caseIndex: 1, label: "b_better" });
    const view = await details(preview.id);

    assert.equal(view.run.manifestHash, preview.manifestHash);
    assert.deepEqual(view.run.trials, original.run.trials);
    assert.deepEqual(
        view.summary.cases.map(({ status, comparisons }) => [
            status,
            comparisons?.[0]?.humanRating?.label,
        ]),
        [
            ["not_judged", "cant_tell"],
            ["same", "b_better"],
        ],
    );
});

test("offline regrade reads the full answer and verified deliverables without changing original evidence", async (t) => {
    injectDocker(t);
    await draftSmoke("offline-grade", {
        base: { model: LUNA, tools: { agent: ["bash"] }, network: "deny" },
        artifacts: { paths: ["card.txt"] },
    });
    const preview = await makePreview("offline-grade");
    const full = `${"a".repeat(17_000)}tail-marker`;

    luna.setResponses([
        askTool("bash", { command: "printf 'complete card' > card.txt" }),
        fauxAssistantMessage(full),
    ]);
    const { run } = await runPreview(preview);
    const trial = run.trials[0]!;

    assert.ok(!trial.answer?.includes("tail-marker"));
    const dir = join(run.runDir!, "trials", trial.id);
    const evidence = join(dir, "deliverables", "card.txt");
    const model = t.mock.method(hostSlot.evalFixtureHost, "completeIsolated");
    const pending = luna.getPendingResponseCount();
    const path = `runs/${run.id}/regrade`;

    await call(
        path,
        { caseChecks: { renamed: { answerChecks: [{ contains: "tail-marker" }] } } },
        { status: 400 },
    );
    const { run: graded } = await call<{ run: Run }>(path, {
        caseChecks: {
            one: { answerChecks: [{ contains: "tail-marker" }, { contains: "absent" }] },
        },
        assertions: [
            { path: "card.txt", contains: "complete" },
            { path: "card.txt", contains: "absent" },
            { path: "missing.txt", exists: false },
        ],
        checks: [{ command: "exit 0" }],
    });
    const revision = graded.revisions![0]!;

    assert.equal(revision.revision, 1);
    const [result] = revision.trials;

    assert.deepEqual(
        result!.checks.map(({ passed }) => passed),
        [true, false],
    );
    assert.deepEqual(
        result!.fileAssertions.map(({ passed }) => passed),
        [true, false, null],
    );
    assert.match(
        (result!.fileAssertions[2] as { reason: string }).reason,
        /absence cannot be inferred/,
    );
    assert.match(result!.commandChecks[0]!.reason, /not retained offline/);
    assert.equal(readFileSync(join(dir, "answer.txt"), "utf8"), full);
    assert.equal(readFileSync(evidence, "utf8"), "complete card");
    assert.deepEqual(graded.spec, run.spec);
    assert.deepEqual(graded.trials, run.trials);
    assert.equal(graded.manifestHash, run.manifestHash);

    writeFileSync(evidence, "tampered card");
    await call(path, { assertions: [{ path: "card.txt" }] });
    const after = await details(run.id);

    assert.deepEqual(
        after.run.revisions?.map(({ revision }) => revision),
        [1, 2],
    );
    assert.equal(after.run.revisions?.[1]?.trials[0]?.fileAssertions[0]?.passed, null);
    assert.equal(model.mock.callCount(), 0);
    assert.equal(luna.getPendingResponseCount(), pending);
});

const MEDIA_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVQI12P8zwAFTDAGAwATKQEDO7FpHgAAAABJRU5ErkJggg==",
    "base64",
);
const BOOL_Q = { a: { type: "bool", instructions: "ok?", criteria: { true: "y", false: "n" } } };

async function mediaEvalProvider(
    chatFn: (input: Context, id: string) => AssistantMessage,
    onClassify: (id: string, images: number) => void,
) {
    const stream = (m: Model<Api>, input: Context) => {
        const events = createAssistantMessageEventStream();

        events.end({ ...chatFn(input, m.id), model: m.id, provider: m.provider, api: m.api });

        return events;
    };

    const base = {
        provider: "eval-media",
        input: ["text", "image"] as ("text" | "image")[],
        baseUrl: "http://127.0.0.1:0",
        contextWindow: 128_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const chat = { ...base, api: "openai-responses" as const, reasoning: false, maxTokens: 4096 };
    const cls = { ...base, type: "classifier" as const, api: "typesafe-system-one" as const };
    const ok = { type: "bool" as const, probability: 0.9 };
    const usage = { ...fauxAssistantMessage("").usage, input: 90, output: 30, totalTokens: 120 };
    const meta = { usage, stopReason: "stop" as const, timestamp: 1 };

    app.models.registerNativeProvider(
        createProvider({
            id: "eval-media",
            auth: { apiKey: { name: "Eval media", resolve: async () => ({ auth: {} }) } },
            models: [
                ...["chat", "vis-a", "vis-b"].map((id) => ({ ...chat, id, name: id })),
                ...["cls-a", "cls-b"].map((id) => ({ ...cls, id, name: id })),
            ],
            api: { stream, streamSimple: stream },
            classifiers: {
                "typesafe-system-one": {
                    classify: async ({ api, provider, id: model }, ctx) => {
                        onClassify(model, ctx.images?.length ?? 0);
                        const keys = Object.keys(ctx.questions);

                        if (keys.length > 1) {
                            return {
                                ...meta,
                                api,
                                provider,
                                model,
                                answers: {},
                                stopReason: "error" as const,
                                errorMessage: "refused to answer",
                            };
                        }

                        const answers = Object.fromEntries(keys.map((k) => [k, ok]));

                        return { ...meta, api, provider, model, answers };
                    },
                },
            },
        }),
    );
    await app.models.refresh({ allowNetwork: false });
}

function mediaTrialResponder(outsidePng: string) {
    const seen = {
        vision: [] as string[],
        classify: [] as string[],
        offered: [] as string[][],
        extraTurns: 0,
    };
    const priced = (msg: AssistantMessage, input: number, output: number): AssistantMessage => ({
        ...msg,
        usage: { ...msg.usage, input, output, totalTokens: input + output },
    });
    const [out, qJson] = [JSON.stringify(outsidePng), JSON.stringify(BOOL_Q)];
    const okCode = `const v = await tools.vision_analyze({ path: "uploads/frame.png", question: "q" });
const c = await tools.classify({ state: { ok: 1 }, questions: ${qJson}, images: ["uploads/frame.png"] });
const err = async (f) => { try { await f(); return "ok"; } catch (e) { return String(e); } };
text(JSON.stringify({ v, c, dry: "skill_sort_dry_run" in tools,
  outV: await err(() => tools.vision_analyze({ path: ${out}, question: "q" })),
  outC: await err(() => tools.classify({ state: {}, questions: ${qJson}, images: [${out}] })) }));`;
    const roundCode = `const v = await tools.vision_analyze({ path: "uploads/frame.png", question: "q" });
const err = async (f) => { try { await f(); return "ok"; } catch (e) { return String(e); } };
const v2 = await err(() => tools.vision_analyze({ path: "pic.png", question: "q" }));
const c = await tools.classify({ state: { ok: 1 }, questions: ${qJson}, images: ["pic.png"] });
text(JSON.stringify({ v, v2, c }));`;
    const twoRoundCode = `const v = await tools.vision_analyze({ path: "uploads/frame.png", question: "q" });
const c = await tools.classify({ state: { ok: 1 }, questions: ${qJson}, images: ["pic.png"] });
text(JSON.stringify({ tag: "TWO_ROUND", v, c }));`;
    const denyCode = `text(JSON.stringify({ v: "vision_analyze" in tools, c: "classify" in tools }));`;
    const calls: Record<string, [string, Parameters<typeof fauxToolCall>[1], number]> = {
        ok: ["codemode", { code: okCode }, 20],
        round: ["codemode", { code: roundCode }, 20],
        "two-round": ["codemode", { code: twoRoundCode }, 20],
        denied: ["codemode", { code: denyCode }, 20],
        "cls-cap": ["classify", { state: { k: 1 }, questions: BOOL_Q }, 1_950],
        "cls-retry": ["classify", { state: { k: 1 }, questions: { ...BOOL_Q, b: BOOL_Q.a } }, 30],
        fail: ["vision_analyze", { path: "pic.png", question: "fail" }, 30],
        vis: ["vision_analyze", { path: "pic.png", question: "q" }, 30],
    };

    return {
        seen,
        chat: (input: Context, modelId: string) => {
            const { role, text } = lastText(input);

            if (text.startsWith("Fully describe")) {
                seen.vision.push(modelId);

                return text.includes("Question: fail")
                    ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "boom" })
                    : priced(fauxAssistantMessage(`seen by ${modelId}`), 100, 20);
            }

            if (role === "toolResult") {
                if (text.includes("TWO_ROUND")) {
                    seen.extraTurns++;

                    return priced(askTool("read", { path: "pic.png" }), 10, 5);
                }

                return priced(fauxAssistantMessage(`RESULT:${text}`), 10, 5);
            }

            seen.offered.push(getCurrentTools(input.messages).map((x) => x.name));
            const [name, args, tokens] = calls[/MODE:(\S+)/.exec(text)?.[1] ?? "vis"]!;

            return priced(askTool(name, args), tokens, 10);
        },
        onClassify: (id: string, images: number) => seen.classify.push(`${id}:${images}`),
    };
}

async function runMediaToolsTrial(t: TestContext) {
    injectDocker(t);
    await call("settings", { evalsRoot: evalStorage, repoRoots: [], concurrency: 1 });
    const suite = "media-tools-trial";
    const outsidePng = join(root, `outside-${crypto.randomUUID()}.png`);
    const fixtureDir = join(evalStorage, suite, "input");

    const setSlots = async (vis: string | null, cls: string | null) => {
        await app.setFunctionModel(owner(app), "visionModel", vis);
        await app.setFunctionModel(owner(app), "classifyModel", cls);
        await app.setFunctionModel(owner(app), "visionFallback", "own");
    };

    mkdirSync(join(fixtureDir, "uploads"), { recursive: true });
    writeFileSync(join(fixtureDir, "pic.png"), MEDIA_PNG);
    writeFileSync(join(fixtureDir, "uploads", "frame.png"), MEDIA_PNG);
    writeFileSync(outsidePng, MEDIA_PNG);
    t.after(() => (rmSync(outsidePng, { force: true }), setSlots(null, null)));

    const { seen, chat, onClassify } = mediaTrialResponder(outsidePng);
    const [r, v, c] = ["read", "vision_analyze", "classify"];

    await mediaEvalProvider(chat, onClassify);
    await setSlots(null, null);

    for (const [id, tool, err] of [
        ["reject-no-vis", v, /Configure a vision model/],
        ["reject-no-cls", c, /Configure a classifier model/],
        ["reject-dry-run", "skill_sort_dry_run", /supports only/],
    ] as const) {
        await draftSmoke(id, { base: { model: "eval-media/chat", tools: { agent: [tool] } } });
        const res = await call<{ error: string }>("preview", { templateId: id }, { status: 400 });

        assert.match(res.error, err);
    }

    await setSlots("eval-media/vis-a", "eval-media/cls-a");
    const cap = { limits: { maxTokens: 2000, maxRounds: 4, maxSeconds: 60 } };
    const twoRounds = { limits: { maxTokens: 5000, maxRounds: 2, maxSeconds: 60 } };
    const threeRounds = { limits: { maxTokens: 5000, maxRounds: 3, maxSeconds: 60 } };
    const cm = { settings: { codemode: true } };
    const p = (m: string) => ({ instructions: { prompt: `MODE:${m}` } });
    const rows: [string, string[], object?][] = [
        ["allowed", [r, v, c], { ...cm, ...p("ok") }],
        ["vision-cap", [r, v], cap],
        ["cls-cap", [c], { ...cap, ...p("cls-cap") }],
        ["no-fallback", [r, v], p("fail")],
        ["no-read", [v]],
        ["denied", [r], { ...cm, ...p("denied") }],
        ["round-cap", [r, v, c], { ...cm, ...twoRounds, ...p("round") }],
        ["round-boundary", [r, v, c], { ...cm, ...threeRounds, ...p("two-round") }],
        ["cls-retry-cap", [c], { ...twoRounds, ...p("cls-retry") }],
        ["cls-one-retry", [c], { ...threeRounds, ...p("cls-retry") }],
    ];
    const limits = { maxTokens: 5000, maxRounds: 4, maxSeconds: 60 };
    const arms = rows.map(([name, agent, x]) => ({ name, overrides: { tools: { agent }, ...x } }));

    await draftSmoke(suite, {
        base: { model: "eval-media/chat", limits },
        baseline: "allowed",
        arms,
        cases: [{ name: "img", task: "Inspect pic.png", start: { fixture: "input" } }],
    });
    const first = await makePreview(suite);

    await setSlots("eval-media/vis-b", "eval-media/cls-b");
    const second = await makePreview(suite);
    const slots = (x: Run) => [x.trials[0]!.ev1b!.visionModel, x.trials[0]!.ev1b!.classifyModel];

    assert.notEqual(first.manifestHash, second.manifestHash);
    assert.notEqual(first.trials[0]!.configHash, second.trials[0]!.configHash);
    assert.deepEqual(slots(first), ["eval-media/vis-a", "eval-media/cls-a"]);
    assert.deepEqual(slots(second), ["eval-media/vis-b", "eval-media/cls-b"]);

    const { run } = await runPreview(first);

    assertMediaTrialResults(run, seen);
}

function assertMediaTrialResults(run: Run, seen: ReturnType<typeof mediaTrialResponder>["seen"]) {
    const [
        allowed,
        visCap,
        clsCap,
        noFb,
        noRead,
        denied,
        roundCap,
        roundBoundary,
        clsRetryCap,
        clsOneRetry,
    ] = run.trials;

    assert.ok(!seen.offered[0]!.includes("skill_sort_dry_run"));
    assert.deepEqual(seen.vision, ["vis-a", "vis-a", "vis-a", "vis-a"]);
    assert.deepEqual(seen.classify, ["cls-a:1", "cls-a:1", "cls-a:0", "cls-a:0", "cls-a:0"]);
    assert.equal(seen.extraTurns, 0);
    assert.equal(allowed!.outcome, "not_judged");
    assert.match(
        allowed!.answer!,
        /seen by vis-a.*"dry":false.*outside this session's workspace.*outside this session's workspace/,
    );
    assert.deepEqual(allowed!.usage, { input: 220, output: 65, cacheRead: 0, cacheWrite: 0 });
    assert.deepEqual(
        [visCap!.outcome, visCap!.usage!.input, clsCap!.outcome, clsCap!.usage!.input],
        ["limit", 30, "limit", 1950],
    );
    assert.deepEqual(
        [
            roundCap!.outcome,
            roundCap!.usage!.input,
            roundBoundary!.outcome,
            roundBoundary!.usage!.input,
            roundBoundary!.rounds,
            clsRetryCap!.outcome,
            clsRetryCap!.usage!.input,
        ],
        ["limit", 120, "limit", 210, 1, "limit", 120],
    );
    assert.match(visCap!.detail!, /token/);
    assert.match(clsCap!.detail!, /token/);
    assert.deepEqual([clsOneRetry!.outcome, clsOneRetry!.usage!.input], ["limit", 210]);
    assert.match(clsOneRetry!.detail!, /maxRounds/);
    assert.match(roundCap!.detail!, /maxRounds/);
    assert.match(roundBoundary!.detail!, /maxRounds/);
    assert.match(noFb!.answer!, /Vision failed:/);
    assert.match(noRead!.answer!, /needs this bot's read permission/);
    assert.match(denied!.answer!, /"v":false,"c":false/);
}

test("EV1b vision_analyze & classify: images, caps, guards, frozen slots", runMediaToolsTrial);

async function botFixture(t: TestContext) {
    const fake = injectDocker(t);

    await call("settings", { evalsRoot: evalStorage, repoRoots: [], concurrency: 1 });
    const config = app.config;
    const prior = config.functionModels;
    const cache = config.sharedPromptCache;
    const matches = config.limit("toolSearchMatches");

    t.after(() => {
        config.setSharedPromptCache(cache);
        config.setFunctionModel("visionMode", prior.visionMode);
        config.setFunctionModel("visionModel", prior.visionModel);
        config.setFunctionModel("compactionModel", prior.compactionModel);
        config.setLimits({ toolSearchMatches: matches });
    });

    return fake;
}

const botSpec = (options: object = {}) => ({ model: LUNA, harness: "bot", ...options });

async function botPreview(name: string, options: object = {}, patch: object = {}) {
    await draftSmoke(name, { base: botSpec(options), ...patch });

    return makePreview(name);
}

const sealedPath = (run: Run) => join(run.runDir!, "frozen/1-1/configuration.json");

function sealed(run: Run) {
    const bytes = readFileSync(sealedPath(run), "utf8");

    assert.equal(sha256(bytes), run.trials[0]!.configHash);

    return JSON.parse(bytes) as FrozenConfig;
}

test("minimal Docker Codemode leases the preview limits after settings change", async (t) => {
    injectDocker(t);
    const leases = t.mock.method(hostSlot.evalFixtureHost, "registerConversationEnv");
    const suite = "minimal-codemode";
    const limits = { codemodeTimeoutSeconds: 37, codemodeInlineTokens: 321 };

    await call("settings", { evalsRoot: evalStorage });
    await draftSmoke(suite, { base: { model: LUNA, settings: { codemode: true } } });
    const before = await makePreview(suite);

    await app.setLimits(owner(app), limits);
    t.after(() =>
        app.setLimits(owner(app), { codemodeTimeoutSeconds: null, codemodeInlineTokens: null }),
    );
    const preview = await makePreview(suite);

    assert.notEqual(before.trials[0]?.configHash, preview.trials[0]?.configHash);
    assert.partialDeepStrictEqual(sealed(preview).minimalRuntime, limits);
    await app.setLimits(owner(app), { codemodeTimeoutSeconds: 45, codemodeInlineTokens: 0 });
    await runPreview(preview);
    assert.partialDeepStrictEqual(leases.mock.calls[0]?.arguments[2]?.runtime, limits);
});

test("bot dimensions: reject unsupported executors, inert settings and unavailable slots", async (t) => {
    await botFixture(t);

    for (const settings of [
        { toolSearch: false },
        { visionMode: "native" },
        { codemodeInlineTokens: 0 },
        { classifyModel: "eval-media/cls-b" },
    ]) {
        assert.throws(
            () => parseEval(evalMarkdown({ ...smokeSpec, base: { model: LUNA, settings } })),
            /bot harness/,
        );
    }

    for (const settings of [
        { visionMode: "auto" },
        { toolSearch: 0 },
        { codemodeInlineTokens: -1 },
        { codemodeInlineTokens: 20001 },
    ]) {
        assert.throws(
            () => parseEval(evalMarkdown({ ...smokeSpec, base: botSpec({ settings }) })),
            /invalid/i,
        );
    }

    const invalid = [
        { settings: { codemodeInlineTokens: 0 } },
        { settings: { codemode: true, codemodeInlineTokens: 15 }, tools: { agent: ["read"] } },
        { settings: { classifyModel: "eval-media/cls-b" }, tools: { agent: ["read"] } },
        { settings: { classifyModel: "eval-media/chat" }, tools: { agent: ["classify"] } },
    ];

    for (const [i, options] of invalid.entries()) {
        const templateId = "bad-settings-" + i;

        await draftSmoke(templateId, { base: botSpec(options) });
        const { error } = await call<{ error: string }>("preview", { templateId }, { status: 400 });

        assert.match(error, /codemode|classify/i);
    }
});

test("bot dimensions: approved settings control search, hidden declarations and both classifier routes", async (t) => {
    await botFixture(t);
    const prior = app.config.functionModels.classifyModel;

    t.after(() => app.config.setFunctionModel("classifyModel", prior));
    const classifiers: string[] = [];
    const prompts: string[] = [];
    const offered: string[][] = [];
    const args = { state: {}, questions: BOOL_Q };
    const code = "return tools.classify(" + JSON.stringify(args) + ")";

    await mediaEvalProvider(
        ({ messages }) => {
            if (messages.some((m) => m.role === "toolResult")) {
                return fauxAssistantMessage("Done");
            }

            prompts.push(getCurrentSystemPrompt(messages));
            offered.push(getCurrentTools(messages).map((t) => t.name));

            return offered.at(-1)!.includes("classify")
                ? askTool("classify", args)
                : askTool("codemode", { code });
        },
        (id) => classifiers.push(id),
    );
    app.config.setFunctionModel("classifyModel", "eval-media/cls-a");
    writeFixture(
        join(home, ".agents/agents/Inline.md"),
        "---\nname: Inline\ntools: [read, classify, tool_search]\ncodemodeTools: [read]\nsystem: {chatSearch: false}\n---\nCompare.",
    );
    const settings = { codemode: true };
    const options = {
        model: "eval-media/chat",
        profile: "Inline",
        settings,
        tools: { descriptions: { read: "HiddenReader" } },
    };
    const overrides = [
        {},
        { toolSearch: false },
        { codemodeInlineTokens: 0 },
        { classifyModel: "eval-media/cls-b" },
        { visionMode: "on-demand" },
        { toolSearch: true, codemodeInlineTokens: 20000 },
    ];
    const arms = overrides.map((settings, i) => ({
        name: "arm" + i,
        baseline: i === 0,
        overrides: { settings },
    }));
    const direct = {
        settings: { toolSearch: false, codemode: false, classifyModel: "eval-media/cls-b" },
    };
    const enabled = await botPreview("explicit-search", {
        tools: { agent: ["read"] },
        settings: { toolSearch: true },
    });

    assert.deepEqual(sealed(enabled).effective.modelTools, ["read", "tool_search"]);
    const preview = await botPreview("bot-settings", options, {
        arms: [...arms, { name: "direct", overrides: direct }],
    });

    assert.equal(new Set(preview.trials.map((t) => t.configHash)).size, arms.length + 1);
    assert.equal(sealed(preview).effective.settings, undefined);
    app.config.setFunctionModel("classifyModel", undefined);
    const { run, markdown } = await runPreview(preview);

    assert.deepEqual(classifiers, ["cls-a", "cls-a", "cls-a", "cls-b", "cls-a", "cls-a", "cls-b"]);
    assert.deepEqual(offered.pop(), ["read", "classify"]);
    assert.equal(app.config.functionModels.classifyModel, undefined);
    assert.deepEqual(
        offered.map((names) => names.includes("tool_search")),
        [true, false, true, true, true, true],
    );
    assert.ok(offered.every((names) => names.includes("codemode") && !names.includes("read")));
    assert.match(prompts[5]!, /HiddenReader/);
    assert.doesNotMatch(prompts[2]!, /HiddenReader/);
    assert.match(markdown, /cls-b/);

    for (const trial of run.trials.slice(1, -1)) {
        assert.deepEqual(trial.ev1b?.settings, overrides[trial.arm]);
        const report = JSON.stringify(formatSingleTrial(run, trial.id, undefined));

        assert.ok(report.includes(JSON.stringify(overrides[trial.arm])));
        assert.doesNotMatch(report, /sharedPromptCache/);
    }
});

test("bot attachment: admit one frozen fixture, reject untrusted input before dispatch", async (t) => {
    const engine = await botFixture(t);
    const templateId = "guard-image";
    const input = join(evalStorage, templateId, "input");
    const pic = join(input, "pic.png");

    mkdirSync(input, { recursive: true });
    const start = { fixture: "input" };
    const cases = [{ ...smokeSpec.cases[0], start, image: "pic.png" }];
    const tools = { agent: ["read"] };

    for (const [image, fixture] of [
        ["../pic.png", start],
        ["pic.png", { files: {} }],
    ]) {
        const invalid = [{ ...cases[0], image, start: fixture }];

        assert.throws(
            () =>
                parseEval(evalMarkdown({ ...smokeSpec, base: botSpec({ tools }), cases: invalid })),
            /relative path|start.fixture/,
        );
    }

    assert.throws(() => parseEval(evalMarkdown({ ...smokeSpec, cases })), /bot harness/);
    await draftSmoke(templateId, { base: botSpec({ tools }), cases });

    const reject = async (reason: RegExp) => {
        const { error } = await call<{ error: string }>("preview", { templateId }, { status: 400 });

        assert.match(error, reason);
    };

    await reject(/image/i);
    writeFileSync(pic, "invalid");
    await reject(/image/i);
    writeFileSync(pic, Buffer.alloc(5 * 1024 ** 2 + 1));
    await reject(/byte limit/);
    writeFileSync(pic, MEDIA_PNG);

    for (const [suite, agent, evaluatorOnly, reason] of [
        ["no-read-image", [], [], /requires read/],
        ["excluded-image", ["read"], ["pic.png"], /admitted|excluded/i],
    ] as const) {
        const folder = join(evalStorage, suite, "input");

        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, "pic.png"), MEDIA_PNG);
        await draftSmoke(suite, { base: botSpec({ tools: { agent } }), cases, evaluatorOnly });
        const { error } = await call<{ error: string }>(
            "preview",
            { templateId: suite },
            { status: 400 },
        );

        assert.match(error, reason);
    }

    const pending = await makePreview(templateId);

    writeFileSync(join(dirname(sealedPath(pending)), "input/pic.png"), "tampered");
    assert.match((await runPreview(pending)).run.trials[0]!.detail ?? "", /changed after preview/);
    assert.equal(engine.trace.length, 0);
});

test("bot attachment: native pixels, billed description and on-demand inspection", async (t) => {
    await botFixture(t);
    const name = "vision-modes";
    const image = "scene.png";
    const path = join(evalStorage, name, "input", image);

    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, MEDIA_PNG);
    const seen: string[] = [];
    const ids: string[] = [];

    await mediaEvalProvider(
        ({ messages }, id) => {
            ids.push(id);

            if (id !== "chat") {
                return billed(fauxAssistantMessage("RedPixel"), 60, 50);
            }

            seen.push(JSON.stringify(messages.at(-1)));

            return seen.length === 3
                ? askTool("vision_analyze", { path: image, question: "Color?" })
                : billed(fauxAssistantMessage("Done"), 10, 1);
        },
        () => assert.fail("classifier"),
    );
    app.config.setFunctionModel("visionModel", "eval-media/vis-a");
    const tools = { agent: ["read", "vision_analyze"] };
    const cases = [{ ...smokeSpec.cases[0], start: { fixture: "input" }, image }];
    const arms = ["native", "describe", "on-demand"].map((visionMode) => ({
        name: visionMode,
        baseline: visionMode === "native",
        overrides: { settings: { visionMode } },
    }));
    const pending = await botPreview(name, { model: "eval-media/chat", tools }, { cases, arms });

    assert.match(approvalSubject(pending), /scene[.]png/);
    assert.equal(sealed(pending).effective.image, image);
    assert.ok(!JSON.stringify(pending).includes(MEDIA_PNG.toString("base64")));
    writeFileSync(path, "changed");
    app.config.setFunctionModel("visionMode", "native");
    const { run } = await runPreview(pending);

    assert.deepEqual(ids, ["chat", "vis-a", "chat", "chat", "vis-a", "chat"]);
    assert.ok(seen[0]!.includes(MEDIA_PNG.toString("base64")));
    assert.match(seen[1]!, /RedPixel/);
    assert.equal(run.trials[1]!.usage?.output, 51);
    assert.match(seen[2]!, /vision_analyze.*scene[.]png/);
    assert.doesNotMatch(seen[2]!, /RedPixel/);
    assert.doesNotMatch(seen.slice(1, 3).join(""), /image\/png/);
    assert.match(seen[3]!, /RedPixel/);
});

test("bot harness rejects inconsistent requests before dispatch", async (t) => {
    const engine = await botFixture(t);
    const before = luna.state.callCount;

    assert.throws(
        () => parseEval(evalMarkdown({ ...smokeSpec, base: botSpec({ harness: "live" }) })),
        /invalid/i,
    );
    const { arms: _, ...matrix } = smokeSpec;

    assert.throws(
        () => parseEval(evalMarkdown({ ...matrix, vary: { harness: ["bot", "minimal"] } })),
        /dimension|harness/i,
    );
    const rows: [object, RegExp][] = [
        [{ tools: { agent: ["bot_intercom"] } }, /bot_intercom/],
        [{ tools: { agent: ["subagent"] } }, /subagent/],
        [{ network: "allow", tools: { agent: ["eval_mcp"] } }, /eval_mcp/],
        [{ network: "allow", mcp: ["all"] }, /MCP/],
        [{ settings: { approvals: { mode: "manual" } } }, /approval/],
        [{ tools: { agent: [], descriptions: { read: "extra" } } }, /read/],
        [{ tools: { agent: [] } }, /pocket-prompt/],
    ];
    const host = hostSlot.evalFixtureHost;

    t.mock.method(host.mcpEval, "list", () => assert.fail("MCP discovery"));
    const has = host.hasExtension;

    for (const [i, [options, reason]] of rows.entries()) {
        if (i === rows.length - 1) {
            t.mock.method(
                host,
                "hasExtension",
                (key: string) => key !== "pocket-prompt" && has(key),
            );
        }

        const name = "reject-bot-" + i;

        await draftSmoke(name, { base: botSpec(options) });
        const { error } = await call<{ error: string }>(
            "preview",
            { templateId: name },
            { status: 400 },
        );

        assert.match(error, reason);
    }

    assert.equal(engine.trace.length, 0);
    assert.equal(luna.state.callCount, before);
});

test("bot harness seals effective inputs, detects same-run tampering and honors spend holds", async (t) => {
    await botFixture(t);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const path = join(home, ".agents/agents/Seal.md");
    const profile = (role: string) =>
        writeFixture(
            path,
            "---\nname: Seal\ndescription: " +
                role +
                "\ntools: [read, ask, browser]\n---\nConstant",
        );

    profile("Original");
    const suite = "seal-bot";

    await draftSmoke(suite, { base: botSpec({ profile: "Seal", memory: { cards: ["seed"] } }) });
    const preview = () => makePreview(suite);
    const pending = await preview();
    const first = sealed(pending);
    const copy = await preview();

    assert.equal(copy.trials[0]!.configHash, pending.trials[0]!.configHash);
    assert.deepEqual(readFileSync(sealedPath(copy)), readFileSync(sealedPath(pending)));

    const changed = async (sameProfile = true) => {
        const run = await preview();

        assert.notEqual(run.trials[0]!.configHash, pending.trials[0]!.configHash);
        const frozen = sealed(run);

        if (sameProfile) {
            assert.deepEqual(frozen.profileRef, first.profileRef);
        }

        return frozen;
    };

    profile("Another");
    assert.equal((await changed(false)).botTrial?.bot.role, "Another");
    profile("Original");
    app.config.setFunctionModel("visionMode", "native");
    assert.equal((await changed()).botTrial?.functionModels.visionMode, "native");
    app.config.setFunctionModel("visionMode", first.botTrial?.functionModels.visionMode);
    app.config.setLimits({ toolSearchMatches: 3 });
    assert.equal((await changed()).botTrial?.runtime.toolSearchMatches, 3);
    app.config.setLimits({ toolSearchMatches: first.botTrial!.runtime.toolSearchMatches });
    let expectedRevision = pending.templateRevision;

    const vary = async (patch: object) => {
        const { template } = await call<{ template: Template }>("templates", {
            name: suite,
            expectedRevision,
            markdown: evalMarkdown({
                ...smokeSpec,
                base: botSpec({ profile: "Seal", memory: { cards: ["seed"] }, ...patch }),
            }),
        });

        expectedRevision = template.revision;

        return changed();
    };

    assert.deepEqual((await vary({ memory: { cards: ["other"] } })).botTrial?.memoryCards, [
        "other",
    ]);
    const alternate = (await vary({ tools: { agent: ["tool_search", "ask"] } })).effective;

    assert.deepEqual(alternate.stubbed, ["ask"]);
    assert.deepEqual(alternate.omitted, []);
    assert.deepEqual(first.effective.modelTools, ["read", "ask", "chat_search"]);
    assert.ok(first.effective.omitted?.includes("browser"));
    const minimal = await vary({ harness: "minimal" });

    assert.equal(minimal.botTrial, undefined);
    t.mock.timers.reset();
    await verifyBotApproval(t, pending, copy, first);
});

async function verifyBotApproval(t: TestContext, pending: Run, copy: Run, first: FrozenConfig) {
    const calls = luna.state.callCount;

    writeFileSync(
        sealedPath(pending),
        JSON.stringify({ ...first, botTrial: { ...first.botTrial, memoryCards: ["tampered"] } }),
    );
    const { run } = await runPreview(pending);

    assert.match(run.trials[0]!.detail ?? "", /configuration changed/);
    const source = Number(copy.conversationId) as ConversationId;

    await recordCost(app, source, 1);
    await app.spend.setSessionBudget(owner(app), source, 0.5);
    t.after(() => app.spend.setSessionBudget(owner(app), source, null));
    assert.match(app.spend.heldBack(source) ?? "", /spend limit/);
    assert.equal((await runPreview(copy)).run.trials[0]!.phase, "pending");
    assert.equal(luna.state.callCount, calls);
}

function forbidTrialEffects(t: TestContext) {
    const host = hostSlot.evalFixtureHost as Required<NadiHost>;
    const forbidden = () => assert.fail("live service reached");
    const spies = [
        ...(
            [
                "botOf",
                "promptWorkspace",
                "promptHome",
                "computerSharedFolder",
                "computerResources",
                "helperOrigin",
                "helperRoute",
                "notice",
                "authorizeFeedbackTurn",
            ] as const
        ).map((key) => t.mock.method(host, key, forbidden)),
        t.mock.method(app.bots, "agentFiles", forbidden),
        t.mock.method(app.bots, "toolOrigin", forbidden),
        t.mock.method(app, "turnFacts", forbidden),
        t.mock.method(host.titles, "name", forbidden),
        t.mock.method(host.approvals, "request", forbidden),
        t.mock.method(host.memory, "project", forbidden),
        t.mock.method(host.memory, "add", forbidden),
        t.mock.method(host.memory, "inForce", forbidden),
        ...(["target", "ownerEnv", "toolAccess", "saveSnapshot", "parentSnapshot"] as const).map(
            (key) => t.mock.method(host.samskara as Required<NadiHost["samskara"]>, key, forbidden),
        ),
        ...(["isEnabled", "list", "call"] as const).map((key) =>
            t.mock.method(host.mcpEval, key, forbidden),
        ),
    ];

    return () => {
        for (const spy of spies) {
            assert.equal(spy.mock.callCount(), 0, spy.name);
            spy.mock.restore();
        }
    };
}

async function deferTool(t: TestContext, name: string) {
    const host = hostSlot.evalFixtureHost;
    const waiting = host.deferredTools as string[];

    const reload = async () => {
        await app.setExtensionEnabled(owner(app), "tool-search.ts", false);
        await app.setExtensionEnabled(owner(app), "tool-search.ts", true);
    };

    waiting.push(name);
    await reload();
    assert.ok(host.installedDeferredTools().includes(name));

    const reset = async () => {
        if (waiting.at(-1) === name) {
            waiting.pop();
            await reload();
        }
    };

    t.after(reset);

    return reset;
}

function scriptedBotTrial() {
    const requests: { system: string; tools: string[]; cache: unknown; results: string }[] = [];
    const calls = [
        askTool("tool_search", { query: "ask" }),
        askTool("codemode", {
            code: 'return await tools.ask({questions:[{header:"A",question:"Yes?",options:[{label:"Yes"},{label:"No"}]}]})',
        }),
        askTool("memory", { action: "add", text: "Amber trial lesson", scope: "project" }),
        askTool("memory", { action: "list" }),
        askTool("report_feedback", { tool: "read", error: "test", context: "fixture" }),
        askTool("session_title", { status: "open" }),
        askTool("request_capability", { kind: "tool", name: "write", reason: "test" }),
        askTool("codemode", {
            code: 'const denied=[]; for (const n of ["write","bot_delegate","eval_mcp"]) { try { await tools[n]({}); } catch (e) { denied.push(n+":"+String(e)); } } return [await describeTool("read"), denied]',
        }),
        askTool("write", { path: "blocked", content: "bad" }),
    ];

    const respond = (payload: Record<string, unknown>, { messages }: Context) => {
        requests.push({
            system: getCurrentSystemPrompt(messages),
            tools: getCurrentTools(messages).map((t) => t.name),
            cache: payload.prompt_cache_key,
            results: JSON.stringify(messages.filter((m) => m.role === "toolResult")),
        });

        return calls.shift() ?? fauxAssistantMessage("Done");
    };

    return { requests, respond };
}

test("bot harness uses the approved profile, approved exposure and real stub calls after source drift", async (t) => {
    await botFixture(t);
    await app.setExtensionEnabled(owner(app), "memory.ts", true);
    assert.ok(app.hasInstalledExtension("pocket-memory"));
    const { requests, respond } = scriptedBotTrial();

    await recordingEvalProvider(respond);
    app.config.setSharedPromptCache(true);
    const path = writeFixture(
        join(home, ".agents/agents/Amber.md"),
        "---\nname: Amber\ndescription: Report writer\ntools: [read, ask, memory, report_feedback, session_title, request_capability, tool_search, browser]\ncodemodeTools: [read]\nmcp: [fixture]\n---\nFrozen author",
    );
    const reset = await deferTool(t, "ask");
    const pending = await botPreview("approved-bot", {
        profile: "Amber",
        model: supportedEvalModel,
        network: "allow",
        settings: { codemode: true },
        tools: { descriptions: { read: "Approved reader", ask: "Approved question" } },
        instructions: {
            files: { "AGENTS.md": "UniqueRootMarker", "sub/AGENTS.md": "UniqueNestedMarker" },
        },
        memory: { cards: ["Amber seed"] },
        skills: { add: { trial: "Trial skill" }, preload: ["trial"] },
    });
    const frozen = sealed(pending);

    assert.deepEqual(frozen.mcpTools, []);
    assert.deepEqual(frozen.effective.mcp, []);
    assert.deepEqual(frozen.effective.deferredTools, ["ask"]);
    assert.doesNotMatch(JSON.stringify(frozen.effective), /Amber seed/);
    writeFileSync(path, "---\nname: Amber\ndescription: Drifted\ntools: [write]\n---\nLost");
    app.config.setSharedPromptCache(false);
    await reset();
    assert.ok(!hostSlot.evalFixtureHost.installedDeferredTools().includes("ask"));
    const verify = forbidTrialEffects(t);
    const { run, markdown } = await runPreview(pending);

    verify();
    const trial = run.trials[0]!;

    assert.equal(trial.outcome, "not_judged", trial.detail ?? "");
    assert.match(markdown, /Bot: Amber.*stubbed: .*ask.*omitted: .*browser/i);
    const report = JSON.stringify(formatSingleTrial(run, trial.id, undefined));

    assert.match(report, /Amber/);
    assert.match(report, /stubbed.*ask/);
    assert.match(report, /omitted.*browser/);
    assert.ok(trial.trace?.some((call) => call.tool === "memory"));
    assertBotRequests(requests);
});

function assertBotRequests(requests: ReturnType<typeof scriptedBotTrial>["requests"]) {
    const first = requests[0]!;

    assert.match(String(first.cache), /^nw3:/);
    assert.match(first.system, /You are Amber.*Report writer/);
    assert.match(first.system, /<guidelines>.*Show file paths clearly/s);
    assert.doesNotMatch(first.system, /Use read to look at files/);
    assert.match(first.system, /ask: Approved question/);
    assert.equal(first.system.split("UniqueRootMarker").length, 2);

    for (const expected of ["Frozen author", "UniqueNestedMarker", "Amber seed", "Trial skill"]) {
        assert.ok(first.system.includes(expected), expected);
    }

    assert.doesNotMatch(first.system, /Drifted/);
    assert.deepEqual(first.tools, [
        "memory",
        "report_feedback",
        "session_title",
        "request_capability",
        "tool_search",
        "chat_search",
        "codemode",
    ]);
    assert.ok(!requests[1]!.tools.includes("ask"));
    assert.match(requests[1]!.results, /Use these through codemode:.*Approved question/);
    const { results } = requests.at(-1)!;

    for (const marker of [
        "Nobody answered",
        "Saved [t1]",
        "Amber trial lesson",
        "trial-fb-1",
        "Set title marker: open (eval trial)",
        "owner declined",
        "Approved reader",
    ]) {
        assert.ok(results.includes(marker), marker);
    }

    assert.match(results, /write:.*bot_delegate:.*eval_mcp:/);
    assert.match(results, /write.*not (available|offered|enabled)|Unknown tool.*write/i);
    const live = app.registeredTools().find(({ tool }) => tool.name === "read")!;

    assert.notEqual(live.tool.description, "Approved reader");
}

test("bot harness validates Radar changes and lists only trial cards without touching RadarDoc", async (t) => {
    await botFixture(t);
    const before = structuredClone(await app.harness.snapshot(RadarDoc, context));
    const tool = "radar_card";
    const pending = await botPreview(
        "bot-radar",
        { tools: { agent: [tool] } },
        { traceChecks: [{ tool, resultKind: "error", min: 1, max: 1 }] },
    );
    const blocks = [{ type: "header", title: "Billing" }];
    const sourceKey = "bill";
    const replies: string[] = [];

    luna.setResponses([
        askTool(tool, {
            op: "upsert",
            sourceKey,
            title: "Bill",
            topic: "billing.check",
            pin: false,
            blocks,
        }),
        askTool(tool, { op: "list" }),
        askTool(tool, { op: "pin", sourceKey }),
        askTool(tool, { op: "dismiss", sourceKey }),
        askTool(tool, { op: "list" }),
        askTool(tool, { op: "upsert" }),
        (input) => {
            assert.match(
                getCurrentSystemPrompt(input.messages),
                /radar_card \(private owner turns\)/,
            );

            for (const message of input.messages) {
                if (message.role === "toolResult" && !message.isError) {
                    replies.push(lastText({ messages: [message] }).text.split("\n")[0]!);
                }
            }

            return fauxAssistantMessage(lastText(input).text);
        },
    ]);
    const { run } = await runPreview(pending);
    const trial = run.trials[0]!;

    assert.equal(trial.outcome, "passed", trial.detail ?? "");
    assert.match(trial.answer ?? "", /A new card needs a title/);
    const [created, listed, pinned, dismissed, empty] = replies.map((text) => JSON.parse(text));

    assert.partialDeepStrictEqual(created, {
        cardId: "rc-eval-1",
        action: "created",
        pinned: false,
    });
    assert.partialDeepStrictEqual(listed.cards, [{ id: created.cardId, title: "Bill" }]);
    assert.partialDeepStrictEqual(pinned, { action: "pinned", pinned: true });
    assert.partialDeepStrictEqual(dismissed, { status: "dismissed", pinned: false });
    assert.deepEqual(empty.cards, []);
    assert.deepEqual(before?.cards ?? {}, {});
    assert.deepEqual(await app.harness.snapshot(RadarDoc, context), before);
});

test("bot harness with exclusive Samskara uses only the approved memory seeds", async (t) => {
    await botFixture(t);
    await app.setExtensionEnabled(owner(app), "nadi-samskara.ts", true);
    t.after(() => app.setExtensionEnabled(owner(app), "memory.ts", true));
    assert.ok(app.hasInstalledExtension("nadi-samskara"));
    assert.ok(!app.hasInstalledExtension("pocket-memory"));
    const pending = await botPreview("seeded-bot", {
        tools: { agent: ["samsk_search"] },
        memory: { cards: ["seed matching"] },
    });
    const verify = forbidTrialEffects(t);

    luna.setResponses([
        askTool("samsk_search", { query: "matching" }),
        ({ messages }) => fauxAssistantMessage(JSON.stringify(messages.at(-1))),
    ]);
    const { run } = await runPreview(pending);

    verify();
    assert.match(run.trials[0]!.answer ?? "", /eval-seed-1.*seed matching/);
});

test("bot harness child runs with the minimal grant and spends the shared round cap", async (t) => {
    await botFixture(t);
    writeFixture(
        join(home, ".agents/agents/SubHelper.md"),
        "---\nname: SubHelper\ntools: [read, write]\n---\nChild only",
    );
    const pending = await botPreview("bot-child", {
        tools: { agent: ["read", "ask"] },
        subagents: { profiles: ["SubHelper"] },
        limits: { maxRounds: 3 },
    });
    const seen: string[][] = [];
    const respond = subagentReply(() => fauxAssistantMessage("Child answer"), 1);

    luna.setResponses(
        Array.from({ length: 5 }, () => (input: Context) => {
            if (getCurrentSystemPrompt(input.messages).includes("You work for another agent")) {
                seen.push(getCurrentTools(input.messages).map((tool) => tool.name));
            }

            return respond(input);
        }),
    );
    const verify = forbidTrialEffects(t);
    const start = luna.state.callCount;
    const { run } = await runPreview(pending);

    verify();
    assert.deepEqual(seen, [["read"]]);
    assert.equal(run.trials[0]!.outcome, "limit");
    assert.equal(luna.state.callCount - start, 3);
});

function billed(message: AssistantMessage, input: number, output: number) {
    return { ...message, usage: { ...message.usage, input, output, totalTokens: input + output } };
}

function auxiliaryPrimary(vision: boolean, { messages }: Context) {
    if (JSON.stringify(messages).includes("Auxiliary receipt")) {
        return billed(fauxAssistantMessage("Received"), 10, 1);
    }

    const step = messages.filter((message) => message.role === "toolResult").length;

    if (!step) {
        return vision
            ? billed(askTool("read", { path: "pic.png" }), 20, 5)
            : billed(askTool("ls", {}), 5000, 5);
    }

    if (!vision && step === 1) {
        const large = fauxAssistantMessage(
            [{ type: "text", text: "round ".repeat(3000) }, fauxToolCall("ls", {})],
            { stopReason: "toolUse" },
        );

        return billed(large, 31000, 5);
    }

    return billed(fauxAssistantMessage("Missing"), 10, 1);
}

for (const kind of ["vision", "compaction"] as const) {
    test(
        "bot harness charges actual " + kind + " once and stops at the shared output limit",
        async (t) => {
            await botFixture(t);
            const vision = kind === "vision";

            // A fresh provider may not yet be in the compaction reader's model cache.
            app.config.setLimits({ compactionKeepRecentTokens: 2000 });
            t.after(() => app.config.setLimits({ compactionKeepRecentTokens: null }));
            const calls: string[] = [];
            const systems: string[] = [];

            await mediaEvalProvider(
                ({ messages }, id) => {
                    calls.push(id);
                    systems.push(JSON.stringify(messages));

                    return billed(fauxAssistantMessage("Auxiliary receipt"), 60, 50);
                },
                () => assert.fail("unexpected classifier"),
            );
            await recordingEvalProvider((_, input) => {
                calls.push("primary");

                return auxiliaryPrimary(vision, input);
            }, 32768);
            const name = "aux-bot-" + kind;
            const key = vision ? "visionModel" : "compactionModel";
            const input = join(evalStorage, name, "input");

            mkdirSync(input, { recursive: true });
            writeFileSync(join(input, "pic.png"), MEDIA_PNG);
            app.config.setFunctionModel(key, "eval-media/vis-a");
            const base = botSpec({
                model: supportedEvalModel,
                settings: { compaction: !vision },
                tools: { agent: [vision ? "read" : "ls"] },
            });

            await draftSmoke(name, {
                base,
                arms: [
                    { name: "normal", overrides: {}, baseline: true },
                    { name: "tight", overrides: { limits: { maxOutputTokens: vision ? 55 : 60 } } },
                ],
                cases: [{ name: "one", task: "Inspect the input", start: { fixture: "input" } }],
            });
            const pending = await makePreview(name);

            app.config.setFunctionModel(key, "eval-media/vis-b");
            const { run } = await runPreview(pending);
            const [ok, tight] = run.trials;
            const cycle = vision ? ["primary", "vis-a"] : ["primary", "primary", "vis-a"];

            assert.deepEqual(
                calls,
                [...cycle, "primary", ...cycle],
                JSON.stringify(run.trials.map((t) => [t.answer, t.detail, t.usage])),
            );
            assert.match(
                systems[0]!,
                vision ? /image\/png/ : /You write the notes Bot.*Bot called ls/,
            );
            assert.ok(ok && tight);
            assert.equal(ok.answer, "Received");
            assert.equal(ok.usage?.output, vision ? 56 : 61);
            assert.equal(tight.outcome, "limit");
            assert.deepEqual(tight.usage, {
                input: vision ? 80 : 36060,
                output: vision ? 55 : 60,
                cacheRead: 0,
                cacheWrite: 0,
            });
        },
    );
}

test("bot harness never substitutes default tools or a missing owner at submission", async (t) => {
    await botFixture(t);
    const calls: string[][] = [];

    await recordingEvalProvider((_, { messages }) => {
        calls.push(getCurrentTools(messages).map((t) => t.name));

        return fauxAssistantMessage("Done");
    });
    const empty = await botPreview("bot-empty", {
        model: supportedEvalModel,
        tools: { agent: [] },
    });
    const unavailable = await botPreview("bot-missing", {
        model: supportedEvalModel,
        tools: { agent: ["ask"] },
    });

    await app.setExtensionEnabled(owner(app), "ask.ts", false);
    t.after(async () => {
        await app.setExtensionEnabled(owner(app), "ask.ts", true);
    });
    assert.equal((await runPreview(empty)).run.trials[0]!.answer, "Done");
    assert.match((await runPreview(unavailable)).run.trials[0]!.detail ?? "", /pocket-ask/);
    assert.deepEqual(calls, [[]]);
});

for (const deferred of [false, true]) {
    test(
        "bot trial discovery of team ignores live quick-worker model changes: " +
            (deferred ? "deferred" : "hidden"),
        async (t) => {
            await botFixture(t);
            const saved = [...app.config.subagentModels];

            t.after(() => app.setSubagentModels(owner(app), saved));

            if (deferred) {
                await deferTool(t, "team");
            }

            const instructions =
                "---\nname: ScoutView\ntools: [codemode, team, tool_search]\ncodemodeTools: [team]\nsystem: {chatSearch: false}\n---\nCheck discovery.";

            writeFixture(join(home, ".agents/agents/ScoutView.md"), instructions);
            const responses: string[] = [];
            const prompts: string[] = [];
            const script =
                'return [await describeTool("team"),await tools.team({action:"status"})]';
            const calls: AssistantMessage[] = [];

            await recordingEvalProvider((_, { messages }) => {
                prompts.push(getCurrentSystemPrompt(messages));
                responses.push(JSON.stringify(messages.at(-1)));

                return calls.shift() ?? fauxAssistantMessage("Done");
            });

            for (const allow of [false, true]) {
                await app.setSubagentModels(owner(app), allow ? [LUNA] : []);
                const pending = await botPreview("chooser-" + Number(deferred) + Number(allow), {
                    model: supportedEvalModel,
                    profile: "ScoutView",
                    settings: { codemode: true },
                    subagents: {},
                    tools: deferred ? { descriptions: { team: "Frozen scout" } } : undefined,
                });

                await app.setSubagentModels(owner(app), allow ? [] : [LUNA]);
                assert.deepEqual(sealed(pending).effective.modelTools, ["codemode", "tool_search"]);

                if (deferred) {
                    calls.push(askTool("tool_search", { query: "team" }));
                }

                calls.push(askTool("codemode", { code: script }));
                const start = prompts.length;
                const { run } = await runPreview(pending);

                assert.equal(run.trials[0]!.answer, "Done");
                const declared = deferred ? responses[start + 1]! : prompts[start]!;

                assert.match(
                    declared,
                    deferred
                        ? /Use these through codemode:.*Frozen scout/
                        : /### .team.*Coordinate team workers/s,
                );
                assert.match(
                    responses.at(-1)!,
                    deferred
                        ? /Frozen scout.*No team workers/
                        : /Coordinate team workers.*No team workers/,
                );
                assert.doesNotMatch(
                    declared + responses.at(-1),
                    /allows team workers on these models/,
                );
            }
        },
    );
}

test("bot trial keeps Computer chat search callable only via Codemode", async (t) => {
    await botFixture(t);
    const path = writeFixture(
        join(home, ".agents/agents/ChatView.md"),
        "---\nname: ChatView\ntools: [codemode]\nsystem: {chatSearch: true}\ncodemodeTools: [chat_search]\n---\nChat.",
    );

    await app.bots.syncAgentFiles();
    const { bot, conversationId: id } = app.bots.list().find((row) => row.bot.file === path)!;

    assert.equal(bot.kind, "computer");
    const live = await (await app.conversation(id)).agent(context);

    assert.ok(live.callable.some((tool) => tool.name === "chat_search"));
    assert.ok(live.tools.some((tool) => tool.name === "chat_search"));
    const pending = await botPreview("chat-visibility", {
        profile: "ChatView",
        settings: { codemode: true },
    });

    assert.deepEqual(sealed(pending).effective.tools, ["codemode", "chat_search"]);
    const seen: string[][] = [];

    luna.setResponses([
        ({ messages }) => {
            seen.push(getCurrentTools(messages).map((t) => t.name));

            return askTool("codemode", { code: 'return await tools.chat_search({query:"trial"})' });
        },
        ({ messages }) => fauxAssistantMessage(JSON.stringify(messages.at(-1))),
    ]);
    const { run } = await runPreview(pending);

    assert.match(run.trials[0]!.answer ?? "", /No matching messages in this chat/);
    assert.deepEqual(seen, [["codemode"]]);
});

test("bot trial ignores a stale summarizer only with compaction off", async (t) => {
    await botFixture(t);
    app.config.setFunctionModel("compactionModel", "unavailable/summary");
    const pending = await botPreview("unused-summary", { settings: { compaction: false } });

    assert.equal(sealed(pending).effective.compaction, false);
    await draftSmoke("required-summary", { base: botSpec({ settings: { compaction: true } }) });
    const { error } = await call<{ error: string }>(
        "preview",
        { templateId: "required-summary" },
        { status: 400 },
    );

    assert.match(error, /compaction model unavailable/);
});

test("bot trial retains explicit root instructions beside a frozen workspace override", async (t) => {
    await botFixture(t);
    const suite = "root-instructions";
    const repo = join(root, "root-override");
    const path = writeFixture(join(repo, "AGENTS.override.md"), "PinnedMarker");

    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "Seed");
    writeFileSync(path, "DriftMarker");
    await call("settings", { repoRoots: [repo] });
    const fixture = writeFixture(
        join(evalStorage, suite, "input/AGENTS.override.md"),
        "FixtureMarker",
    );
    const seen: string[] = [];

    await recordingEvalProvider((_, { messages }) => {
        seen.push(getCurrentSystemPrompt(messages));

        return fauxAssistantMessage("Done");
    });
    const pending = await botPreview(
        suite,
        { model: supportedEvalModel, instructions: { files: { "AGENTS.md": "InlineMarker" } } },
        {
            cases: [
                { name: "fixture", task: "Check", start: { fixture: "input" } },
                { name: "repo", task: "Check", start: { repo, ref: "HEAD" } },
                { name: "plain", task: "Check" },
            ],
        },
    );

    writeFileSync(fixture, "DriftMarker");
    await runPreview(pending);
    assert.equal(seen.length, 3);
    assert.deepEqual(
        seen.map((prompt) => prompt.split("InlineMarker").length),
        [2, 2, 2],
    );
    assert.equal(seen.join("").split("FixtureMarker").length, 2);
    assert.equal(seen.join("").split("PinnedMarker").length, 2);
    assert.doesNotMatch(seen.join(""), /DriftMarker/);
});

test("bot trial checks configured classifier availability only for a selected classifier", async (t) => {
    await botFixture(t);
    await mediaEvalProvider(
        () => assert.fail("chat dispatch"),
        () => assert.fail("classifier dispatch"),
    );
    const prior = app.config.functionModels.classifyModel;

    t.after(() => app.config.setFunctionModel("classifyModel", prior));
    app.config.setFunctionModel("classifyModel", "eval-media/cls-a");
    const options = { tools: { agent: ["classify"] } };
    const allowed = await botPreview("allow-classifier", options);

    assert.deepEqual(sealed(allowed).effective.tools, ["classify"]);
    const lookup = t.mock.method(app.models, "getAvailableOfType");
    const original = app.providers.needsSignIn.bind(app.providers);

    t.mock.method(app.providers, "needsSignIn", (id: string) =>
        id === "eval-media" ? "Sign in" : original(id),
    );
    await botPreview("no-classifier", { tools: { agent: ["read"] } });
    assert.equal(lookup.mock.callCount(), 0);
    writeFixture(
        join(home, ".agents/agents/Choice.md"),
        "---\nname: Choice\ntools: [read, classify]\n---\nClassify.",
    );
    const inherited = sealed(await botPreview("skip-classifier", { profile: "Choice" }));

    assert.ok(inherited.effective.omitted?.includes("classify"));
    assert.ok(!inherited.effective.tools.includes("classify"));
    const { error } = await call<{ error: string }>(
        "preview",
        { templateId: "allow-classifier" },
        { status: 400 },
    );

    assert.match(error, /classify/);
});
