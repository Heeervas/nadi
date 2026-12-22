import {
    cleanUp,
    context,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    configure,
    createRegistry,
    defineExtension,
    defineTool,
    type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { arr, bool, map, num, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-schema";
import { withNormalizedArguments } from "../../../src/server/extension-runtime/output-limits.ts";
import { RunsDoc } from "../../../src/server/extensions/nadi-evals/queue.ts";
import { saveTemplate } from "../../../src/server/extensions/nadi-evals/runner.ts";
import {
    evalMarkdown,
    exampleMarkdown,
    parseEval,
    prepareTemplate,
} from "../../../src/server/extensions/nadi-evals/template.ts";
import { commandFor } from "../../../src/server/nadi/computer/access/desktop.ts";
import { McpExecConnection } from "../../../src/server/nadi/mcp/connections.ts";
import {
    normalizeEmptyOptionalArgs,
    preserveEmpty,
} from "../../../src/server/runtime/optional-args.ts";
import {
    BotPoliciesDoc,
    McpCatalogDoc,
    McpServersDoc,
    SubagentsDoc,
} from "../../../src/server/storage/docs.ts";

after(cleanUp);

test("normalizeEmptyOptionalArgs prunes optional empties, keeps required and opt-out fields", () => {
    const schema = obj({
        id: str(),
        state: map(unknown()),
        templateId: opt(str()),
        kind: opt(oneOf(["a", "b"])),
        tags: opt(arr(str())),
        count: opt(num()),
        flag: opt(bool()),
        spec: opt(obj({ name: opt(str()), markdown: str() })),
        edits: opt(arr(obj({ oldText: str(), newText: str() }))),
        clearable: opt(preserveEmpty(str())),
        wrappedOpt: preserveEmpty(opt(str())),
    });

    assert.deepEqual(
        normalizeEmptyOptionalArgs(
            {
                id: "",
                state: { empty: "" },
                templateId: "tpl-1",
                kind: "   ",
                tags: [],
                count: 0,
                flag: false,
                spec: { name: "", markdown: "" },
                edits: [{ oldText: "x", newText: "" }],
                clearable: "",
                wrappedOpt: "",
            },
            schema,
        ),
        {
            id: "",
            state: { empty: "" },
            templateId: "tpl-1",
            count: 0,
            flag: false,
            edits: [{ oldText: "x", newText: "" }],
            clearable: "",
            wrappedOpt: "",
        },
    );
    // Required child stays untouched when its optional parent has another non-empty field.
    assert.deepEqual(
        normalizeEmptyOptionalArgs(
            { id: "ok", state: {}, spec: { name: "real", markdown: "" }, clearable: null },
            schema,
        ),
        { id: "ok", state: {}, spec: { name: "real", markdown: "" } },
    );
});

test("normalizeEmptyOptionalArgs honours union branch requirements and open-object data", () => {
    const s = { type: "string" };
    const norm = normalizeEmptyOptionalArgs;
    const composed = {
        type: "object",
        properties: {
            action: { enum: ["get", "set"] },
            value: s,
            metadata: { type: "object", properties: { tag: s }, additionalProperties: true },
        },
        required: ["action"],
        oneOf: [
            { properties: { action: { const: "get" } } },
            { properties: { action: { const: "set" } }, required: ["value"] },
        ],
    };
    const union = {
        oneOf: [
            {
                type: "object",
                properties: { op: { const: "set" }, value: s, note: s },
                required: ["op", "value"],
            },
            { type: "object", properties: { op: { const: "del" }, reason: s }, required: ["op"] },
        ],
    };

    assert.deepEqual(
        norm({ action: "set", value: "", metadata: { custom: "", tag: "" } }, composed),
        { action: "set", value: "", metadata: { custom: "" } },
    );
    assert.deepEqual(norm({ action: "get", value: "", metadata: { tag: "" } }, composed), {
        action: "get",
    });
    assert.deepEqual(norm({ op: "set", value: "", note: "  " }, union), { op: "set", value: "" });
    const opts = { type: "object", properties: { label: s, value: s } };
    const nested = {
        properties: { action: { enum: ["get", "set"] }, options: opts },
        required: ["action"],
        oneOf: [
            { properties: { action: { const: "get" } } },
            { properties: { action: { const: "set" }, options: { required: ["value"] } } },
        ],
    };
    const setOpts = { action: "set", options: { label: "x", value: "" } };
    const getOpts = { action: "get", options: { label: "x", value: "" } };

    assert.deepEqual(norm(setOpts, nested), setOpts);
    assert.deepEqual(norm(getOpts, nested), { action: "get", options: { label: "x" } });
});

test("withNormalizedArguments runs tool prepareArguments first, then normalizes schema optionals", () => {
    const registry = createRegistry();
    const tool = defineTool({
        name: "combo",
        description: "Test composition",
        parameters: obj({
            requiredText: str(),
            budgetUnit: opt(oneOf(["cost", "tokens"])),
            budgetLimit: opt(num()),
            note: opt(str()),
        }),
        prepareArguments: (input) => {
            const { budgetUnit, budgetLimit, ...rest } = input as Record<string, unknown>;

            return (budgetUnit === "" && budgetLimit === 0 ? rest : input) as never;
        },
        execute: async () => ({}),
    });

    registry.install(defineExtension({ name: "combo-ext", tools: [tool] }));
    const wrapped = withNormalizedArguments(registry).snapshot().tools()[0]!.tool;

    assert.deepEqual(
        wrapped.prepareArguments?.({ requiredText: "", budgetUnit: "", budgetLimit: 0, note: " " }),
        { requiredText: "" },
    );
});

async function openBoundaryFixture(t: TestContext) {
    let nextCall: ReturnType<typeof fauxToolCall> | undefined;
    const model = scriptedModel((request) => {
        const call = lastText(request as never).role === "user" ? nextCall : undefined;

        return call
            ? fauxAssistantMessage([call], { stopReason: "toolUse" })
            : fauxAssistantMessage([fauxText("done")]);
    });
    const app = await openApp(model, join(root, "optional-args"), undefined, { mainBot: true });

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "nadi-evals.ts", true);
    await app.setExtensionEnabled(owner(app), "codemode.ts", true);
    await app.setExtensionEnabled(owner(app), "nadi-samskara.ts", true);
    const id = app.bots.list().find(({ bot }) => bot.main)!.conversationId;

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    const { arms, ...parsed } = parseEval(exampleMarkdown);
    const markdown = evalMarkdown({
        ...parsed,
        base: { ...parsed.base, model: "faux/faux-1" },
        arms: arms.map(({ name, overrides }) => ({ name, overrides })),
    });
    const { template } = prepareTemplate("om-empty-spec", markdown);

    await app.harness.commit((tx) => saveTemplate(tx, template), context);

    const runCall = async (name: string, args: Parameters<typeof fauxToolCall>[1], sid = id) => {
        nextCall = fauxToolCall(name, args);
        await say(app, sid, name);
        const view = await (await app.harness.conversation(sid, context))!.context(context);
        const msg = view.messages.findLast((item) => item.role === "toolResult");
        const text =
            msg?.role === "toolResult"
                ? msg.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("")
                : "";

        return { isError: msg?.role === "toolResult" ? msg.isError : undefined, text };
    };

    const setNext = (c: ReturnType<typeof fauxToolCall>) => (nextCall = c);

    return { app, id, template, markdown, runCall, setNext };
}

async function verifyBoundaryToolsAndEvalMcp(
    t: TestContext,
    app: Awaited<ReturnType<typeof openApp>>,
    id: Parameters<typeof say>[1],
) {
    const agent = await (await app.harness.conversation(id, context))!.agent(context);
    const reg = createRegistry();

    reg.install(app.desktop.extension);
    const desk = withNormalizedArguments(reg).snapshot().tools()[0]!.tool;
    const tools = new Map(
        [...agent.tools, ...agent.callable, ...agent.deferred, desk].map((x) => [x.name, x]),
    );
    const check = (name: string, drop: Record<string, unknown>, keep: Record<string, unknown>) =>
        assert.deepEqual(tools.get(name)?.prepareArguments?.({ ...keep, ...drop }), keep, name);

    check("browser", { selector: "", paths: [] }, { action: "type", text: "", value: "" });
    check("browser", { text: "" }, { action: "wait", timeoutMs: 500 });
    check("bot_create", { tools: [], mcp: [] }, { role: "helper", skills: [] });
    check("samsk_update", { rule: "" }, { id: "card-1", links: [], source: "" });
    check("gate", { eventKind: "", state: null }, { action: "test", name: "g", payload: null });
    check("gate", { eventKind: "" }, { action: "test", name: "g", payload: {}, state: {} });
    check("desktop", {}, { action: "type", text: " " });
    check("desktop", { text: "" }, { action: "type" });
    assert.equal(commandFor({ action: "type", text: " " })?.at(-1), " ");

    await app.setExtensionEnabled(owner(app), "nadi-mcp.ts", true);
    const inputSchema = {
        properties: { q: { type: "string" }, mode: { enum: ["a", "b"] } },
        required: ["q"],
    };
    const row = { name: "search", description: "Search", digest: "sha-1", inputSchema };
    const discovery = { state: "discovered" as const, checkedAt: 0, toolCount: 1 };

    await app.harness.commit(async (tx) => {
        (await tx.doc(McpServersDoc)).servers = [
            { name: "fix", url: "https://x.invalid", enabled: true, generation: 1, timeout: 1 },
        ];
        (await tx.doc(McpCatalogDoc)).entries = [{ generation: 1, discovery, tools: [row] }];
    }, context);
    const trialId = await newSession(app);

    await app.harness.commit((tx) => configure(tx, trialId, { cwd: "eval://trial/1" }), context);
    t.mock.method(app, "hasConversationEnv", (cid: typeof trialId) => cid === trialId);
    let forwarded: Record<string, unknown> | undefined;

    const mockCall: McpExecConnection["call"] = async (_n, a, _s, auth) => {
        await auth(new AbortController().signal);
        forwarded = a;

        return { result: { content: [{ type: "text", text: "ok" }] }, secrets: [] };
    };

    t.mock.method(McpExecConnection.prototype, "call", mockCall);
    const { name: mcpName, generation, digest } = (await app.mcp.eval.list(["fix"])).tools[0]!;
    const evalApi = { conversationId: trialId } as ToolExecutionApi;
    const pin = { generation, digest };

    await app.mcp.eval.call(["fix"], mcpName, { q: "hi", mode: "" }, evalApi, context, pin);
    assert.deepEqual(forwarded, { q: "hi" });
    const denied = app.mcp.eval.call(["fix:x"], mcpName, { q: "hi" }, evalApi, context, pin);

    await assert.rejects(denied, /no longer granted/);
}

async function verifyExtras(
    app: Awaited<ReturnType<typeof openApp>>,
    id: Parameters<typeof say>[1],
    run: Awaited<ReturnType<typeof openBoundaryFixture>>["runCall"],
) {
    const ok = async (t: string, a: Parameters<typeof run>[1], s = id) => {
        const r = await run(t, a, s);

        assert.equal(r.isError, false, r.text);

        return r.text;
    };

    const h = await newSession(app);
    const scr =
        '#!/usr/bin/env node\nconst d=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(JSON.stringify({wake:true,context:JSON.stringify([Object.hasOwn(d.event,"payload"),d.event.payload===null])}));\n';
    const d = join(app.home, ".agents", "skills", "demo-skill");
    const m = "Read-only helper that checks inputs and replies concisely.";
    const b = {
        kind: "host",
        folder: app.defaultCwd,
        profile: { mission: m, method: m, delivery: m, authority: m },
    };

    writeFileSync(join(app.defaultCwd, "demo.html"), "<p>hi</p>");
    await ok("artifact", { id: "ws", title: "W", content: " " }, h);
    assert.equal((await app.artifactBody(h, "ws", undefined)).content, " ");
    await ok("artifact", { id: "w", title: "D", path: "demo.html", content: " " }, h);
    await ok(
        "artifact",
        { id: "w", title: "D", edits: [{ oldText: "hi", newText: "yo" }], content: " " },
        h,
    );
    assert.equal((await app.artifactBody(h, "w", undefined)).content, "<p>yo</p>");
    assert.equal(
        (await run("artifact", { id: "w", title: "D", path: "demo.html", content: "<p>x</p>" }, h))
            .isError,
        true,
    );
    await loadTools(app, id, "gate", "bot_create");
    await ok("gate", { action: "write", name: "np", content: scr });
    assert.equal(
        JSON.parse(
            await ok("gate", { action: "test", name: "np", eventKind: "webhook", payload: null }),
        ).context,
        "[true,true]",
    );
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "SKILL.md"), "---\nname: demo-skill\ndescription: Demo.\n---\n");
    await ok("bot_create", { ...b, name: "Skillful", role: "Has", skills: ["demo-skill"] });
    await ok("bot_create", { ...b, name: "Bare", role: "No", cloneFrom: "Skillful", skills: [] });
    const bare = app.bots.list().find(({ bot }) => bot.name === "Bare")!;

    assert.deepEqual(
        (await app.harness.snapshot(BotPoliciesDoc, context))!.bots[bare.bot.id]?.file?.skills,
        [],
    );
}

test("shared boundary handles Om eval_run approval, allowlists, meaningful empties, eval_mcp, and codemode", async (t) => {
    const { app, id, template, markdown, runCall, setNext } = await openBoundaryFixture(t);

    // Om's exact eval_run payload without previewOnly reaches the approval card for the saved revision.
    setNext(
        fauxToolCall("eval_run", {
            templateId: template.id,
            templateRevision: template.revision,
            spec: { name: "", markdown: "" },
        }),
    );
    const turn = say(app, id, "eval_run");

    await until(() => app.approvals.all().some(({ tool }) => tool === "eval_run"), "eval_run card");
    const card = app.approvals.all().find(({ tool }) => tool === "eval_run")!;
    const previewRun = ((await app.harness.snapshot(RunsDoc, context))?.runs ?? []).find((r) =>
        card.subject.includes(r.id),
    );

    assert.ok(
        previewRun && card.ownerOnly && card.subject.includes(previewRun.manifestHash),
        card.subject,
    );
    assert.deepEqual(
        [previewRun.templateId, previewRun.templateRevision],
        [template.id, template.revision],
    );
    await app.answerApproval(card.id, false, owner(app));
    await turn;

    const both = await runCall("eval_run", {
        templateId: template.id,
        spec: { name: "conflict", markdown },
        previewOnly: true,
    });

    assert.equal(both.isError, true);
    assert.match(both.text, /Provide exactly one of templateId or spec/);

    // An empty selection gives a live child only built-in recall.
    const spawn = await runCall("team", {
        action: "start",
        mode: "quick",
        name: "q",
        message: "Hi",
        tools: [],
    });

    assert.equal(spawn.isError, false, spawn.text);
    const childId = (await app.harness.snapshot(SubagentsDoc, id, context))?.agents.q
        ?.conversationId;

    assert.ok(childId);
    const child = await (await app.harness.conversation(childId, context))!.agent(context);

    assert.deepEqual(
        [child.tools, child.callable, child.deferred].map((tools) => tools.map(({ name }) => name)),
        [["chat_search"], ["chat_search"], []],
    );

    const req = await runCall("artifact", { id: "", title: "Demo", content: "<p>hi</p>" });
    const blankArt = await runCall("artifact", { id: "blank", title: "Blank", content: "" });
    const emptyArt = await runCall("artifact", { id: "demo", title: "Demo", path: "", edits: [] });

    assert.equal(req.isError, true);
    assert.match(req.text, /letters or digits/);
    assert.equal(blankArt.isError, false, blankArt.text);
    assert.equal(emptyArt.isError, true);
    assert.match(emptyArt.text, /Give exactly one of content, nonempty edits, or path\./);
    assert.doesNotMatch(emptyArt.text, /omit the unused fields/);

    await verifyBoundaryToolsAndEvalMcp(t, app, id);
    await verifyExtras(app, id, runCall);

    const cm = await runCall("codemode", {
        code: `text(await tools.eval_run({ templateId: ${JSON.stringify(template.id)}, templateRevision: ${JSON.stringify(template.revision)}, spec: { name: "", markdown: "" }, previewOnly: true }));`,
    });

    assert.equal(cm.isError, false, cm.text);
    assert.match(cm.text, /"runId"/);
});
