import {
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { awaitWithContext, type Context } from "@earendil-works/chord/context";
import { normalizeContext, type FauxResponseStep } from "@earendil-works/pi-ai";
import { stream as anthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { stream as responses } from "@earendil-works/pi-ai/api/openai-responses";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import {
    createRegistry,
    defineExtension,
    defineTool,
    Harness,
    hook,
    LiveDoc,
    NestedCallDoc,
    ToolTask,
    wrapTool,
    type Conversation,
    type Extension,
    type LiveState,
    type ToolRegistration,
    type ToolTaskCheckpoint,
} from "@earendil-works/pi-durable";
import { CodemodeStoreDoc as NativeStoreDoc } from "@earendil-works/pi-durable/codemode";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";
import { Browsers } from "../../../src/server/browser.ts";
import { findBrowser } from "../../../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { editFacts } from "../../../src/server/work/code/changes.ts";
import { CodemodeBudgetDoc, CodemodeStoreDoc } from "../../../src/server/storage/docs.ts";
import createArtifacts from "../../../src/server/extensions/artifacts.ts";
import createCodemode from "../../../src/server/extensions/codemode.ts";
import createToolSearch from "../../../src/server/extensions/tool-search.ts";
import { defang } from "../../../src/server/sessions/runs/fence.ts";
import type { NadiHost } from "../../../src/server/extension-runtime/host.ts";
import { createHandler } from "../../../src/server/http.ts";
import {
    createCodemodeBudgetExtension,
    SCRIPT_CONCURRENCY,
} from "../../../src/server/nadi/tools/codemode-budget.ts";
import { Computer } from "../../../src/server/nadi/computer/computer.ts";
import { Desktop } from "../../../src/server/nadi/computer/access/desktop.ts";
import { sanitizeToolSchema } from "../../../src/server/nadi/mcp/grants.ts";
import { projectEntry, projectLive } from "../../../src/server/sessions/records/projection.ts";

const route = ((request) => {
    const { role, text } = lastText(request as never);

    return role === "user" && text !== "prompt only"
        ? fauxAssistantMessage([fauxToolCall("codemode", { code: text })], {
              stopReason: "toolUse",
          })
        : fauxAssistantMessage([fauxText("done")]);
}) satisfies FauxResponseStep;

const echo = defineTool({
    name: "echo",
    description: "Echo text",
    parameters: obj({ text: str() }),
    async execute(args, api) {
        api.output(`echo:${args.text}`);
        api.output(new TextEncoder().encode(" ✓"));

        return {};
    },
});
const echoExtension = defineExtension({ name: "test-echo", tools: [echo] });

after(cleanUp);

async function fixture(
    t: TestContext,
    options: {
        beforeBudget?: Extension;
        extensions?: Extension[];
        allowed?: (name: string) => boolean;
        now?: () => number;
        computer?: Computer;
        response?: FauxResponseStep;
    } = {},
) {
    const model = scriptedModel(options.response ?? route);
    const models = createModels();
    const file = join(root, `${crypto.randomUUID()}.sqlite`);
    let harness!: Harness;
    let sandbox: CodemodeSandbox;

    models.setProvider(model.provider);

    async function open() {
        sandbox = new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 });
        const registry = createRegistry();

        if (options.beforeBudget !== undefined) {
            registry.install(options.beforeBudget);
        }

        registry.install(createCodemodeBudgetExtension(() => harness));
        registry.install(
            createCodemode({
                codemodeSandbox: sandbox,
                toolsAllowed: async () => options.allowed ?? (() => true),
                useComputerTool: <T>(work: () => Promise<T>) =>
                    options.computer!.use("a Codemode tool call", work),
            }),
        );
        registry.install(echoExtension);

        for (const extension of options.extensions ?? []) {
            registry.install(extension);
        }

        harness = await Harness.open(
            await openNodeSqliteStorage(file),
            {
                models,
                registry,
                now: options.now ?? Date.now,
                env: () => options.computer?.env("/home/noid"),
            },
            context,
        );
    }

    async function close() {
        await harness.close(context);
        await sandbox.close();
    }

    await open();
    t.after(close);
    let conversation = await harness.root(context, {
        agent: { model: { provider: "faux", modelId: "faux-1" } },
    });

    return {
        get harness() {
            return harness;
        },
        get conversation() {
            return conversation;
        },
        async reopen() {
            await close();
            await open();
            conversation = (await harness.conversation(conversation.id, context))!;
            harness.resume();
        },
        submit: (code: string) =>
            conversation.submit(
                { type: "input", content: [{ type: "text", text: code }] },
                context,
            ),
        live: () => harness.snapshot(LiveDoc, conversation.id, context),
    };
}

async function resultOf(conversation: Conversation) {
    const { entries } = await conversation.context(context);
    const raw = entries.findLast(({ kind }) => kind === "pi.tool-result");
    const result = raw === undefined ? undefined : projectEntry(raw, true);

    assert.ok(result?.kind === "toolResult");

    return result;
}

const wait = (promise: Promise<void>, ctx: Context) => awaitWithContext(promise, ctx);

test("the desktop contract rejects unknown actions before computer use, and preserves action checks and release", async (t) => {
    let uses = 0;
    let commands = 0;
    const desktop = new Desktop({
        bots: { of: () => ({ name: "Fixture" }) },
        rootOf: () => 42,
        onHost: () => false,
        computer: {
            onStop: () => {},
            use: (_label: string, work: () => Promise<unknown>) => {
                uses++;

                return work();
            },
            env: () => ({
                exec: async () => {
                    commands++;

                    return { ok: true, value: { exitCode: 0 } };
                },
            }),
        },
    } as never);
    const runtime = await fixture(t, { extensions: [desktop.extension] });
    const holder = () => desktop.lease.holder?.id;

    const run = async (args: Record<string, unknown>) => {
        await (
            await runtime.submit(`return await tools.desktop(${JSON.stringify(args)})`)
        ).wait(context);

        return resultOf(runtime.conversation);
    };

    const invalid = await run({ action: "fly" });

    assert.equal(invalid.isError, true);
    assert.match(invalid.text, /Validation failed for tool "desktop"/);
    assert.equal(uses, 0);
    assert.equal(commands, 0);
    assert.equal(holder(), undefined);

    assert.match((await run({ action: "type", text: "" })).text, /type needs text/);
    assert.equal(commands, 0);
    assert.equal(holder(), undefined);
    const moved = await run({ action: "move", x: 0, y: 0, text: "" });

    assert.equal(moved.isError, false, moved.text);
    assert.match(moved.text, /Did move/);
    assert.equal(holder(), "42");
    const released = await run({ action: "release" });

    assert.equal(released.isError, false, released.text);
    assert.match(released.text, /Released the desktop/);
    assert.equal(holder(), undefined);
});

type MatrixSchema = { properties: { mode: { enum: string[] } }; oneOf?: unknown };
type WireTool = { name: string; parameters?: MatrixSchema; input_schema?: MatrixSchema };

type MatrixMessages = Parameters<typeof normalizeContext>[0]["messages"];

async function captureContracts(messages: MatrixMessages) {
    const seed = {
        name: "Synthetic contract fixture",
        baseUrl: "http://127.0.0.1:1",
        reasoning: false,
        input: ["text"] as ["text"],
        contextWindow: 10_000,
        maxTokens: 256,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const context = normalizeContext({ messages });
    const openai: WireTool[] = [];
    const claudeWire: WireTool[] = [];
    let transports = 0;
    const options = (tools: WireTool[]) => ({
        apiKey: "synthetic-not-a-key",
        onPayload(payload: unknown) {
            tools.push(...(payload as { tools: WireTool[] }).tools);

            throw new Error("synthetic capture before transport");
        },
        async fetch(): Promise<never> {
            transports++;

            throw new Error("Provider transport is forbidden in a contract check");
        },
    });

    await responses(
        { ...seed, id: "gpt-5.4", provider: "openai", api: "openai-responses" },
        context,
        options(openai),
    ).result();
    await anthropic(
        { ...seed, id: "claude-sonnet-4-6", provider: "anthropic", api: "anthropic-messages" },
        context,
        options(claudeWire),
    ).result();
    assert.equal(transports, 0);

    return { openai, anthropic: claudeWire };
}

const matrixModes = ["confirm", "preview"];
const matrixChoices = [{ required: ["query"] }, { required: ["token"] }];

async function contractFixture(t: TestContext) {
    const parameters = sanitizeToolSchema(
        {
            type: "object",
            properties: {
                mode: { $ref: "#/$defs/Mode" },
                query: { type: "string" },
                token: { type: "string" },
            },
            $defs: { Mode: { type: "string", enum: matrixModes } },
            required: ["mode"],
            oneOf: matrixChoices,
            additionalProperties: false,
        },
        defang,
        [],
    );

    assert.ok(parameters);
    const effects: unknown[] = [];
    const direct = defineTool({
        name: "fixture_direct",
        parameters,
        description: "Confirm a synthetic note.",
        async execute(args) {
            effects.push(args);

            return { output: [{ type: "text", text: "note confirmed" }] };
        },
    });
    const allowed = (name: string) => name !== "fixture_denied";
    const runtime = await fixture(t, {
        allowed,
        extensions: [
            createToolSearch({
                deferredTools: [],
                text: { defang },
                toolsAllowed: async () => allowed,
            } as unknown as NadiHost),
            defineExtension({
                name: "contract-fixture",
                tools: [
                    direct,
                    { ...direct, name: "fixture_deferred", deferred: true },
                    { ...direct, name: "fixture_denied", callers: ["tools"] },
                ],
            }),
        ],
        response: (request) => {
            const { role, text } = lastText(request);

            if (role === "user" && (text === "invalid" || text === "find")) {
                const call =
                    text === "invalid"
                        ? fauxToolCall(direct.name, { mode: "confirm" })
                        : fauxToolCall("tool_search", { query: "fixture_deferred" });

                return fauxAssistantMessage([call], { stopReason: "toolUse" });
            }

            return route(request);
        },
    });

    const run = async (input: string) => {
        await (await runtime.submit(input)).wait(context);

        return resultOf(runtime.conversation);
    };

    return { runtime, run, effects };
}

test("contract matrix: retained schema, direct wire, deferred JSON, Codemode description and one repaired effect", async (t) => {
    const { runtime, run, effects } = await contractFixture(t);
    const invalid = await run("invalid");

    assert.equal(invalid.isError, true);
    assert.match(invalid.text, /Validation failed for tool "fixture_direct"/);
    const { messages } = await runtime.conversation.context(context);
    const wire = await captureContracts(
        messages.slice(
            0,
            messages.findIndex(({ role }) => role === "assistant"),
        ),
    );
    const openai = wire.openai.find(({ name }) => name === "fixture_direct")?.parameters;
    const claude = wire.anthropic.find(({ name }) => name === "fixture_direct")?.input_schema;

    assert.ok(openai && claude);
    assert.deepEqual(openai.properties.mode.enum, matrixModes);
    assert.deepEqual(claude.properties.mode.enum, matrixModes);
    assert.deepEqual(openai.oneOf, matrixChoices);
    assert.ok(
        [...wire.openai, ...wire.anthropic].every(
            ({ name }) => !/^fixture_(?:deferred|denied)$/.test(name),
        ),
    );
    const found = await run("find");

    assert.match(found.text, /tools\.fixture_deferred\(/);
    assert.doesNotMatch(found.text, /fixture_denied/);
    const shown: MatrixSchema = JSON.parse(
        found.text.split("Parameters (JSON Schema): ")[1]!.split("\n")[0]!,
    );

    assert.deepEqual(shown.properties.mode.enum, matrixModes);
    assert.deepEqual(shown.oneOf, matrixChoices);
    const description = await run('return await describeTool("fixture_deferred")');

    assert.match(description.text, /declare const tools:.*fixture_deferred\(/);
    // Record the projection, without requiring any adapter to keep losing schema information.
    t.diagnostic(
        `Root oneOf: Responses=${"oneOf" in openai}, Anthropic=${"oneOf" in claude}; ${description.text.split("Output:\n")[1]?.trim()}`,
    );
    const denied = await run('return await tools.fixture_denied({mode:"confirm", query:"note"})');

    assert.equal(denied.isError, true);
    assert.deepEqual(effects, [], "invalid and denied calls cannot reach the handler");
    const repaired = { mode: "confirm", query: "note" };
    const result = await run(`return await tools.fixture_deferred(${JSON.stringify(repaired)})`);

    assert.equal(result.isError, false);
    assert.match(result.text, /note confirmed/);
    assert.deepEqual(effects, [repaired]);
});

test("discovery and prompt catalogs exclude denied tools and empty namespaces, without repeating direct declarations", async (t) => {
    const hidden = defineTool({ ...echo, name: "hidden", callers: ["tools"] });
    const makeNamespace = (name: string, tools: Extension["tools"]) =>
        defineExtension({ name, namespace: { name, description: `${name} tools` }, tools });
    const runtime = await fixture(t, {
        allowed: (name) => name !== "denied" && name !== "secret",
        extensions: [
            makeNamespace("examples", [hidden, { ...hidden, name: "denied" }]),
            makeNamespace("private", [{ ...hidden, name: "secret" }]),
        ],
    });
    const code = `return {
        visible: (await searchTools("hidden", {namespace:"examples"})).map(t => t.name),
        described: (await describeTool("hidden")).includes("Echo text"),
        namespace: (await describeNamespace("examples")).tools,
        denied: !!(await describeTool("denied")), secret: !!(await describeNamespace("private")),
        deniedSearch: (await searchTools("denied", {namespace:"examples"})).length,
        listed: ALL_TOOLS.map(t => t.name).sort(), called: await tools.hidden({text:"hi"})
    };`;

    await (await runtime.submit(code)).wait(context);
    const result = await resultOf(runtime.conversation);

    assert.equal(result.isError, false, result.text);
    assert.deepEqual(JSON.parse(result.text.split("Output:\n")[1]!), {
        visible: ["hidden"],
        described: true,
        namespace: ["hidden"],
        denied: false,
        secret: false,
        deniedSearch: 0,
        listed: ["echo", "hidden"],
        called: "echo:hi ✓",
    });
    const messages = (await runtime.conversation.context(context)).messages;
    const catalog =
        messages.filter((msg) => msg.role === "system").find((msg) => msg.sections?.codemode)
            ?.sections?.codemode ?? "";

    const { tools } = await runtime.conversation.agent(context);
    const codemode = tools.find(({ name }) => name === "codemode")!;

    assert.ok(codemode.description.includes(`at most ${SCRIPT_CONCURRENCY} concurrent calls`));
    assert.match(catalog, /batch independent tool calls/);
    assert.match(catalog, /^- examples: examples tools$/m);
    assert.match(catalog, /^### `hidden`$/m);
    assert.doesNotMatch(catalog, /### `echo`|denied|private|secret/);

    const readOnly = await runtime.harness.createConversation(
        {
            ownership: { kind: "ownerless" },
            agent: { model: { provider: "faux", modelId: "faux-1" }, tools: [echo, hidden] },
        },
        context,
    );

    await (
        await readOnly.submit(
            { type: "input", content: [{ type: "text", text: "prompt only" }] },
            context,
        )
    ).wait(context);
    const prompt = (await readOnly.context(context)).messages.filter(
        (each) => each.role === "system",
    );

    assert.ok(prompt.length > 0);
    assert.ok(prompt.every((each) => each.sections?.codemode === undefined));
});

test("the 201st nested call is blocked, even when earlier calls have finished", async (t) => {
    const runtime = await fixture(t);
    const code = `let count = 0; try {
        for (; count < 201; count++) await tools.echo({text: String(count)});
    } catch (err) { return [count, err.message]; } return count;`;

    await (await runtime.submit(code)).wait(context);
    const result = await resultOf(runtime.conversation);

    assert.match(result.text, /\[200,".*Codemode call limit: at most 200 nested calls per script/);
});

function liveCalls(live: LiveState | undefined) {
    const details = projectLive(live).tools?.[0]?.details as
        | {
              calls?: { status: string; durationMs?: number; error?: string }[];
          }
        | undefined;

    return details?.calls ?? [];
}

async function assertUnsettledReservation(runtime: Awaited<ReturnType<typeof fixture>>) {
    const live = (await runtime.live())!;
    const parent = live.tools![0]!.taskId!;
    const child = live.nestedTools!.find((slot) => slot.arguments.text === "0")!;
    const budget = await runtime.harness.snapshot(CodemodeBudgetDoc, parent, context);

    assert.equal(budget?.calls[String(child.taskId)], false);
    assert.equal(budget?.active.length, 8);
    assert.equal((await runtime.harness.getTask(child.taskId, context))?.state.status, "running");
    assert.deepEqual(
        liveCalls(live).map(({ status }) => status),
        Array(9).fill("running"),
    );
}

test("eight reservations survive restart after afterTool; the ninth is rejected until a slot is terminal", async (t) => {
    const allEntered = Promise.withResolvers<void>();
    const afterFirst = Promise.withResolvers<void>();
    const admitNinth = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const entered = new Set<string>();
    let reopened = false;
    const beforeBudget = defineExtension({
        name: "gate-ninth",
        hooks: [
            hook(ToolTask, {
                async beforeTool(call, _api, ctx) {
                    if (call.arguments.text === "8") {
                        await wait(admitNinth.promise, ctx);
                    }
                },
            }),
        ],
    });
    const gate = defineTool({
        ...echo,
        name: "gate",
        replay: "safe",
        async execute({ text }, _api, ctx) {
            entered.add(text);

            if (entered.size === 8) {
                allEntered.resolve();
            }

            await wait(!reopened && text === "0" ? allEntered.promise : finish.promise, ctx);

            return { output: [{ type: "text", text }] };
        },
    });
    const tools = defineExtension({
        name: "gated-tools",
        tools: [gate],
        hooks: [
            hook(ToolTask, {
                async afterTool(call, _result, _api, ctx) {
                    if (!reopened && call.name === "gate" && call.arguments.text === "0") {
                        afterFirst.resolve();
                        await wait(finish.promise, ctx);
                    }
                },
            }),
        ],
    });
    const runtime = await fixture(t, { beforeBudget, extensions: [tools] });
    const script = `const results = await Promise.allSettled(Array.from({length:9}, (_, i) => tools.gate({text:String(i)})));
        return [results[8].reason?.message, await tools.echo({text:"slot reclaimed"})];`;
    const { id } = await runtime.submit(script);

    await afterFirst.promise;
    await until(
        async () => (await runtime.live())?.nestedTools?.length === 9,
        "nine tasks to be visible",
    );
    await assertUnsettledReservation(runtime);
    entered.clear();
    reopened = true;
    await runtime.reopen();
    await until(() => entered.size === 8, "eight child tasks to replay");
    admitNinth.resolve();
    await until(
        async () =>
            liveCalls(await runtime.live()).some(
                ({ status, error }) =>
                    status === "error" && error?.includes("Codemode concurrency limit"),
            ),
        "the ninth call to be rejected",
    );
    assert.ok(!entered.has("8"));
    finish.resolve();
    await (await runtime.harness.submission(id, context))!.wait(context);
    assert.match(
        (await resultOf(runtime.conversation)).text,
        /Codemode concurrency limit.*echo:slot reclaimed/,
    );
});

test("replay preserves a finished write and its path without rerunning either unsafe call", async (t) => {
    const entered = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    const invoked: string[] = [];
    const write = defineTool({
        name: "write",
        description: "Record a synthetic write",
        parameters: obj({ content: str(), path: str() }),
        replay: "unsafe",
        async execute({ path }, _api, ctx) {
            invoked.push(path);

            if (path === "interrupted.txt") {
                entered.resolve();
                await wait(hold.promise, ctx);
            }

            return { output: [{ type: "text", text: path }] };
        },
    });
    const runtime = await fixture(t, {
        extensions: [defineExtension({ name: "effects", tools: [write] })],
    });
    const { id } =
        await runtime.submit(`const first = await tools.write({content:"x".repeat(250), path:"finished.txt"});
        try { await tools.write({content:"y", path:"interrupted.txt"}); } catch (e) { return [first, e.message, await tools.echo({text:"resumed"})]; }`);

    await entered.promise;
    const calls = liveCalls(await runtime.live());

    assert.deepEqual(
        calls.map(({ status }) => status),
        ["ok", "running"],
    );
    assert.equal(typeof calls[0]?.durationMs, "number");
    await runtime.reopen();
    await (await runtime.harness.submission(id, context))!.wait(context);
    const result = await resultOf(runtime.conversation);
    const rows = (result.details as { calls: { args: string; path?: string }[] }).calls;

    assert.match(result.text, /finished\.txt.*interrupt.*echo:resumed/i);
    assert.deepEqual(invoked, ["finished.txt", "interrupted.txt"]);
    assert.match(rows[0]!.args, /\.\.\.$/);
    assert.equal(rows[0]!.path, "finished.txt");
});

function deadlineTools(expired: () => boolean) {
    const queued = Promise.withResolvers<void>();
    const keepQueued = Promise.withResolvers<void>();
    const resumeParent = Promise.withResolvers<void>();
    const writes: string[] = [];
    const beforeBudget = defineExtension({
        name: "queue-write-before-intent",
        hooks: [
            hook(ToolTask, {
                async beforeTool(call, _api, ctx) {
                    if (
                        call.name === "write" &&
                        call.arguments.path === "queued.txt" &&
                        !expired()
                    ) {
                        queued.resolve();
                        await wait(keepQueued.promise, ctx);
                    }
                },
            }),
        ],
    });
    const write = defineTool({
        name: "write",
        description: "Record a synthetic write",
        parameters: obj({ content: str(), path: str() }),
        replay: "unsafe",
        async execute({ path }) {
            if (path === "failed.txt") {
                return { isError: true };
            }

            writes.push(path);

            return {};
        },
    });
    const extension = defineExtension({
        name: "deadline-tools",
        tools: [write],
        wraps: [
            wrapTool({ name: "codemode" } as ToolRegistration, (tool) => ({
                ...tool,
                async execute(args, api, ctx) {
                    if (expired()) {
                        // Let the queued child reach the budget hook before the parent can cancel it.
                        await wait(resumeParent.promise, ctx);
                    }

                    return tool.execute(args, api, ctx);
                },
            })),
        ],
    });

    return { queued, resumeParent, writes, beforeBudget, extension };
}

async function assertDeadline(t: TestContext, requested: number, applied: number) {
    let now = Date.now();
    const deadline = now + applied;
    const finishedPath = `nested/${"x".repeat(220)}.txt`;
    const tools = deadlineTools(() => now >= deadline);
    const runtime = await fixture(t, {
        now: () => now,
        beforeBudget: tools.beforeBudget,
        extensions: [tools.extension],
    });
    const { id } = await runtime.submit(
        `// @options: {"timeout_ms": ${requested}, "max_output_tokens": 57}
        await tools.write({content:"x".repeat(250), path:${JSON.stringify(finishedPath)}});
        try { await tools.write({content:"y", path:"failed.txt"}); } catch {}
        await tools.write({content:"z", path:"queued.txt"});`,
    );

    await tools.queued.promise;
    const live = (await runtime.live())!;
    const taskId = live.tools![0]!.taskId!;
    const child = live.nestedTools!.find((slot) => slot.arguments.path === "queued.txt")!;
    const childTask = await runtime.harness.getTask(child.taskId, context);
    const record = await runtime.harness.getTask(taskId, context);

    assert.deepEqual(childTask?.state.checkpoint, { phase: "call" }, "no execution intent yet");
    assert.equal(record?.state.status, "running");
    const intent = record.state.checkpoint as ToolTaskCheckpoint;

    assert.equal(intent.phase, "execute");
    assert.deepEqual(parseCodemodeSource(String(intent.arguments.code)).options, {
        timeoutMs: applied,
        maxOutputTokens: 57,
    });
    const budget = await runtime.harness.snapshot(CodemodeBudgetDoc, taskId, context);

    assert.equal(budget?.deadline, deadline);
    now = deadline + 1;
    await runtime.reopen();
    await runtime.harness.waitForTask(child.taskId, context);
    const receipt = await runtime.harness.snapshot(NestedCallDoc, taskId, "c3", context);

    assert.equal(receipt?.result?.isError, true);
    assert.match(receipt.result.diagnostics[0]?.message ?? "", /Codemode.*deadline/);
    assert.deepEqual(tools.writes, [finishedPath]);
    tools.resumeParent.resolve();
    await (await runtime.harness.submission(id, context))!.wait(context);
    const result = await resultOf(runtime.conversation);
    const facts = editFacts(result);

    assert.match(result.text, /Script timed out: its deadline passed while it was interrupted/);
    assert.equal(
        result.text.includes(`requested ${requested} ms, capped to effective ${applied} ms`),
        requested > applied,
    );
    assert.equal(facts?.kind, "toolResult");
    assert.deepEqual(facts.details, {
        calls: [{ name: "write", status: "ok", path: finishedPath }],
    });
}

test("the capped deadline is durable and expires across reopen; shorter options remain intact", async (t) => {
    await t.test("cap four minutes to the default three", (sub) =>
        assertDeadline(sub, 240_000, 180_000),
    );
    await t.test("honor a shorter timeout", (sub) => assertDeadline(sub, 10_000, 10_000));
    await t.test(
        "recover a published artifact after a global call shifts nested IDs",
        async (sub) => {
            let now = Date.now();
            const deadline = now + 10_000;
            const tools = deadlineTools(() => now >= deadline);
            const runtime = await fixture(sub, {
                now: () => now,
                beforeBudget: tools.beforeBudget,
                extensions: [tools.extension, createArtifacts({} as NadiHost)],
            });
            const { id } = await runtime.submit(
                `// @options: {"timeout_ms": 10000}
            await describeTool("artifact");
            await tools.artifact({ id: "rec", title: "Recovered", type: "html", content: "<p>ok</p>" });
            await tools.write({ content: "z", path: "queued.txt" });`,
            );

            await tools.queued.promise;
            const child = (await runtime.live())!.nestedTools!.find(
                (slot) => slot.arguments.path === "queued.txt",
            )!;

            now = deadline + 1;
            await runtime.reopen();
            await runtime.harness.waitForTask(child.taskId, context);
            tools.resumeParent.resolve();
            await (await runtime.harness.submission(id, context))!.wait(context);
            const result = await resultOf(runtime.conversation);
            const calls = (
                result.details as {
                    calls: { name: string; status: string; artifact?: unknown }[];
                }
            ).calls;

            assert.equal(calls.length, 1);
            assert.equal(calls[0]?.name, "artifact");
            assert.equal(calls[0]?.status, "ok");
            assert.deepEqual(calls[0]?.artifact, { id: "rec", title: "Recovered", version: 1 });
        },
    );
});

test("native store values survive successful scripts and a failing script does not commit its writes", async (t) => {
    const runtime = await fixture(t);

    await runtime.harness.commit(async (tx) => {
        (await tx.doc(CodemodeStoreDoc, runtime.conversation.id)).values.count = 100;
    }, context);
    await (await runtime.submit('store("count", (load("count") ?? 0) + 2);')).wait(context);
    await (
        await runtime.submit(
            'store("count", 99); text("partial"); await tools.echo({text:"ok"}); throw new Error("oops");',
        )
    ).wait(context);
    const failed = await resultOf(runtime.conversation);

    assert.equal(failed.isError, true);
    assert.match(failed.text, /partial[\s\S]*Error: oops[\s\S]*echo \(ok\)/);
    await runtime.reopen();
    await (await runtime.submit('return load("count");')).wait(context);
    assert.match((await resultOf(runtime.conversation)).text, /Output:\s+2$/);
    assert.deepEqual(
        await runtime.harness.snapshot(CodemodeStoreDoc, runtime.conversation.id, context),
        { values: { count: 100 } },
    );
});

test("storeStats counts the committed store as store() does, and a nearly full store names its largest keys", async (t) => {
    const runtime = await fixture(t);
    const big = "x".repeat(900_000);

    await runtime.harness.commit(async (tx) => {
        Object.assign((await tx.doc(NativeStoreDoc, runtime.conversation.id)).values, {
            count: 100,
            big,
        });
    }, context);
    await (await runtime.submit('store("later", 1); return await storeStats();')).wait(context);
    const result = await resultOf(runtime.conversation);
    const [json, note] = result.text.split("Output:\n")[1]!.trim().split("\n");
    const bigChars = 3 + JSON.stringify(big).length;

    assert.deepEqual(JSON.parse(json!), {
        totalChars: bigChars + 8,
        limitChars: 1_048_576,
        keyCount: 2,
        keys: [
            { key: "big", chars: bigChars },
            { key: "count", chars: 8 },
        ],
    });
    assert.match(
        note!,
        /\d+ of 1048576 characters used\. Largest keys: "big" \d+, "count" 8, "later" 6\. Prune with store\(key, undefined\)/,
    );
});

test("approval waits pause the script clock and move its deadline, so a later nested call runs", async (t) => {
    const app = await openApp(scriptedModel(route));

    t.after(() => app.close());
    app.guard.judge = async (name, args) =>
        name === "bash" && args.command === "echo gated"
            ? {
                  subject: "echo gated",
                  decision: { action: "ask", source: "test", reason: "test approval" },
              }
            : undefined;
    await app.setExtensionEnabled(owner(app), "guard.ts", true);
    const id = await newSession(app);
    const run = say(
        app,
        id,
        `// @options: {"timeout_ms": 1500}
        text(await tools.bash({command:"echo gated"})); text(await tools.bash({command:"echo after"}));`,
    );

    await until(() => app.approvals.forConversation(id).length === 1, "the nested call to ask");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.ok(await app.answerApproval(app.approvals.forConversation(id)[0]!.id, true, owner(app)));
    await run;
    const result = await resultOf(await app.conversation(id));

    // Admitted although its unmoved deadline passed a second before.
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /gated[\s\S]*after/);
});

test("the script clock still times out a nested call that never returns", async (t) => {
    const hangs = defineTool({
        name: "hangs",
        description: "Never returns",
        parameters: obj({}),
        execute: (_args, _api, ctx) => wait(new Promise<void>(() => {}), ctx).then(() => ({})),
    });
    const runtime = await fixture(t, {
        extensions: [defineExtension({ name: "test-hangs", tools: [hangs] })],
    });

    await (
        await runtime.submit('// @options: {"timeout_ms": 300}\nawait tools.hangs({});')
    ).wait(context);
    const result = await resultOf(runtime.conversation);

    assert.equal(result.isError, true);
    assert.match(
        result.text,
        /Script timed out: Execution timed out after \d+ ms \(approval waits not counted\)/,
    );
});

test("in-flight calls finish across reload and disable, with distinct Lancet Guard approvals", async (t) => {
    const app = await openApp(scriptedModel(route));

    t.after(() => app.close());
    app.guard.judge = async (name, args) =>
        name === "bash"
            ? {
                  subject: String(args.command),
                  decision: { action: "ask", source: "test", reason: "test approval" },
              }
            : undefined;
    await app.setExtensionEnabled(owner(app), "guard.ts", true);
    const id = await newSession(app);
    const run = say(
        app,
        id,
        `const results = await Promise.allSettled([
        tools.bash({command:"echo approved"}), tools.bash({command:"echo denied"})]);
        return results.map(r => r.status === "fulfilled" ? r.value : r.reason.message);`,
    );

    await until(() => app.approvals.forConversation(id).length === 2, "both scripts' calls ask");
    const requests = app.approvals.forConversation(id);

    await app.loader.reload("codemode.ts");
    await app.setExtensionEnabled(owner(app), "codemode.ts", false);
    assert.notEqual(requests[0]?.taskId, requests[1]?.taskId);

    for (const request of requests) {
        assert.ok(
            await app.answerApproval(request.id, request.subject === "echo approved", owner(app)),
        );
    }

    await run;
    const result = await resultOf(await app.conversation(id));

    assert.equal(result.isError, false, result.text);
    const [allowed, denied] = JSON.parse(result.text.split("Output:\n")[1]!);

    assert.partialDeepStrictEqual(allowed, { output: "approved\n", exitCode: 0 });
    assert.match(denied, /denied this bash call/);
});

test("Codemode holds the computer guard while nested hooks run with a parent and can rewrite or block", async (t) => {
    const computer = new Computer({ container: "codemode-test" }, async () =>
        assert.fail("Docker called"),
    );
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const hooks = defineExtension({
        name: "test-hook",
        hooks: [
            hook(ToolTask, {
                async beforeTool(call, _api, ctx) {
                    if (call.name !== "echo") {
                        return;
                    }

                    assert.ok(call.parent);

                    if (call.arguments.text === "blocked") {
                        return { block: "not that" };
                    }

                    entered.resolve();
                    await wait(resume.promise, ctx);

                    return { arguments: { text: "rewritten" } };
                },
            }),
        ],
    });
    const runtime = await fixture(t, { computer, extensions: [hooks] });

    t.after(() => computer.close());
    const code = `const value = await tools.echo({text:"before"}); try { await tools.echo({text:"blocked"}); } catch (e) { return [value, e.message]; }`;
    const submission = await runtime.submit(code);

    await entered.promise;
    assert.throws(() => computer.recreate(), /busy with a Codemode tool call/);
    resume.resolve();
    await submission.wait(context);
    assert.match(
        (await resultOf(runtime.conversation)).text,
        /\["echo:rewritten ✓","Tool call blocked: not that"\]/,
    );
});

test("an artifact published inside Codemode attaches its details and opens from chat on desktop and phone", async (t) => {
    const app = await openApp(scriptedModel(route, { pace: false }));

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "codemode.ts", true);
    const id = await newSession(app);

    await say(
        app,
        id,
        `await tools.artifact({ id: "sales-chart", title: "Sales Chart", type: "html", content: "<h1>Sales</h1>" });
        try { await tools.artifact({ id: "broken", title: "Broken" }); } catch {}
        await tools.artifact({ id: "badge-svg", title: "Badge", type: "svg", content: "<svg xmlns='http://www.w3.org/2000/svg' width='20' height='20'><circle cx='10' cy='10' r='8'/></svg>" });`,
    );

    const result = await resultOf(await app.conversation(id));

    assert.equal(result.isError, false, result.text);
    assert.ok(result.details, result.text);
    const rows = (
        result.details as {
            calls: {
                name: string;
                status: string;
                artifact?: { id: string; title: string; version: number };
            }[];
        }
    ).calls;

    assert.equal(rows.length, 3);
    assert.deepEqual(rows[0]?.artifact, { id: "sales-chart", title: "Sales Chart", version: 1 });
    assert.equal(rows[1]?.status, "error");
    assert.equal(rows[1]?.artifact, undefined);
    assert.deepEqual(rows[2]?.artifact, { id: "badge-svg", title: "Badge", version: 1 });

    await t.test(
        "opens from the chat on desktop and phone",
        { skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false },
        async (browserTest) => {
            const server = createServer(
                createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
            );

            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            const browsers = new Browsers({
                dataDir: mkdtempSync(join(root, "codemode-artifact-ui-")),
                load: async () => undefined,
                save: () => {},
            });

            browserTest.after(async () => {
                await browsers.closeAll({ final: true });
                server.closeAllConnections();
                server.close();
            });

            const page = await browsers.open(1);
            const inPage = async <T>(script: string): Promise<T> =>
                JSON.parse(await page.evaluate(script)) as T;

            await page.setViewport(VIEWPORTS.desktop);
            await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
            await page.navigate(`${base}/s/${id}`);
            await until(
                async () =>
                    (await inPage<number>(
                        `return JSON.stringify(document.querySelectorAll(".step-extras .artifact-link").length)`,
                    )) === 2,
                "codemode artifact Open buttons",
                20_000,
            );

            const desktop = await inPage<{ links: string[]; previews: number }>(`
                return JSON.stringify({
                    links: [...document.querySelectorAll(".step-extras .artifact-link")].map((n) => n.textContent.trim()),
                    previews: document.querySelectorAll(".step-extras > .artifact-preview img").length,
                });
            `);

            assert.deepEqual(desktop.links, [
                "Open Sales Chart · version 1 →",
                "Open Badge · version 1 →",
            ]);
            assert.equal(desktop.previews, 1);

            const opensSales = (viewport: string) =>
                until(
                    () =>
                        inPage<boolean>(`
                const { store } = await import("/sessions/stream/store.js");
                const { type, target } = store.state.sheet ?? {};
                const frame = document.querySelector(".artifact-panel .viewer iframe");
                return JSON.stringify(type === "viewer" && target?.conversationId === ${id} &&
                    target.id === "sales-chart" && target.version === 1 &&
                    document.querySelector(".viewer-head strong")?.textContent === "Sales Chart" &&
                    frame?.checkVisibility() === true && frame.getBoundingClientRect().height > 0 &&
                    new URL(frame.src).pathname === "/a/${id}/sales-chart/1");
            `),
                    `visible exact sales artifact on ${viewport}`,
                );

            await page.evaluate(`document.querySelector(".step-extras .artifact-link").click()`);
            await opensSales("desktop");

            await page.evaluate(
                `document.querySelector(".viewer-head [aria-label='Close']").click()`,
            );

            // Verify v2 Unified Icon+Dot Bar on ActivityGroup and c4 Codemode header with independent Code pill.
            const v2c4 = await inPage<{
                activityIcons: number;
                activityDots: number;
                activityPadLeft: string;
                cmIcons: number;
                cmDots: number;
                cmCount: string;
                cmFail: string;
                hasCodeBtn: boolean;
                codeBtnNestedInHead: boolean;
                codePanelInitiallyClosed: boolean;
            }>(`
                const act = document.querySelector('[data-part="activity-head"]');
                const step = document.querySelector('.step.is-codemode');
                const codeBtn = step?.querySelector('[data-part="codemode-code-toggle"]');
                return JSON.stringify({
                    activityIcons: act ? act.querySelectorAll('.activity-icon-badge svg').length : 0,
                    activityDots: act ? act.querySelectorAll('.activity-sdot').length : 0,
                    activityPadLeft: act ? getComputedStyle(act).paddingLeft : '',
                    cmIcons: step ? step.querySelectorAll('.cm-icon-badge svg').length : 0,
                    cmDots: step ? step.querySelectorAll('.cm-sdot').length : 0,
                    cmCount: step?.querySelector('.cm-count')?.textContent?.trim() ?? '',
                    cmFail: step?.querySelector('.cm-fail-tag')?.textContent?.trim() ?? '',
                    hasCodeBtn: codeBtn !== null,
                    codeBtnNestedInHead: Boolean(codeBtn?.closest('.step-head')),
                    codePanelInitiallyClosed: document.querySelector('[data-part="codemode-code"]') === null,
                });
            `);

            assert.ok(v2c4.activityIcons >= 1, "ActivityGroup shows stacked icon badges");
            assert.ok(v2c4.activityDots >= 1, "ActivityGroup shows micro status dots");
            assert.equal(v2c4.activityPadLeft, "6px");
            assert.ok(v2c4.cmIcons >= 1, "Codemode c4 shows stacked inner-tool icon badges");
            assert.equal(v2c4.cmDots, 3, "Codemode c4 shows micro status dots per nested call");
            assert.equal(v2c4.cmCount, "3 calls");
            assert.equal(v2c4.cmFail, "1 failed");
            assert.equal(v2c4.hasCodeBtn, true);
            assert.equal(
                v2c4.codeBtnNestedInHead,
                false,
                "Code button must never nest inside step-head button",
            );
            assert.equal(v2c4.codePanelInitiallyClosed, true);

            await page.evaluate(`document.querySelector(".step .step-head").click()`);
            await until(
                async () =>
                    (await inPage<boolean>(
                        `return JSON.stringify((document.querySelector(".nested-calls")?.textContent ?? "").includes("Sales Chart · v1"))`,
                    )) === true,
                "expanded nested call labels",
            );
            assert.equal(
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="codemode-code"]') === null)`,
                ),
                true,
                "expanding nested calls keeps raw script folded until Code pill is toggled",
            );
            await page.evaluate(
                `document.querySelector('[data-part="codemode-code-toggle"]').click()`,
            );
            await until(
                async () =>
                    (await inPage<boolean>(
                        `return JSON.stringify(document.querySelector('[data-part="codemode-code"] pre.cmd') !== null)`,
                    )) === true,
                "Code pill toggles raw script panel independently",
            );

            await page.setViewport(VIEWPORTS.mobile);
            const phone = await inPage<{ right: number; width: number }>(`
                const rect = document.querySelector(".step-extras .artifact-link").getBoundingClientRect();

                return JSON.stringify({ right: Math.ceil(rect.right), width: window.innerWidth });
            `);

            assert.ok(phone.right <= phone.width, `overflow on phone: ${JSON.stringify(phone)}`);
            await page.evaluate(`document.querySelector(".step-extras .artifact-link").click()`);
            await opensSales("phone");
            await page.evaluate(
                `document.querySelector('.artifact-panel button[aria-label="Back"]').click()`,
            );
            await until(
                () =>
                    inPage<boolean>(`return JSON.stringify(location.pathname === "/s/${id}" &&
                    !document.querySelector(".artifact-panel") &&
                    document.querySelector(".step-extras .artifact-link")?.checkVisibility() === true);`),
                "phone Back returns to the chat",
            );
        },
    );
});

test("aborting Codemode cancels its parked nested call with the saved checkpoint", async (t) => {
    const cancelled: unknown[] = [];
    const waits = defineTool({
        name: "waits",
        description: "Waits for a wake",
        parameters: obj({}),
        execute: async (_args, api) => ({
            kind: "sleep" as const,
            checkpoint: { step: 1 },
            until: api.now() + 60_000,
        }),
        cancel: async (_args, api) => void cancelled.push(api.checkpoint),
    });
    const runtime = await fixture(t, {
        extensions: [defineExtension({ name: "test-waits", tools: [waits] })],
    });
    const submission = await runtime.submit("await tools.waits({});");

    await until(
        async () => (await runtime.live())?.nestedTools?.[0]?.status === "sleeping",
        "the nested call to park",
    );
    await runtime.conversation.abort(context);
    await submission.wait(context);

    assert.deepEqual(cancelled, [{ step: 1 }]);
});
