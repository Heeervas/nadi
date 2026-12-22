import {
    cleanUp,
    context,
    home,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type GenerationHooks, type HookApi, UsageDoc } from "@earendil-works/pi-durable";
import { createServer } from "node:http";
import { createHandler } from "../../../../src/server/http.ts";
import { functionModelsFor } from "../../../../src/server/nadi/function-models/function-models.ts";
import { toolVisionHook } from "../../../../src/server/models/functions/tool-vision.ts";

after(cleanUp);

test("hello reuses Pi's credential-filtered classifier options; saves check live availability", async (t) => {
    const model = scriptedModel();
    let allowed = "choose";
    const app = await openApp(model, join(root, "classifier-snapshot"), undefined, {
        configureModels: (models) => {
            const example = models.getModelsOfType("classifier", "openai")[0]!;
            const classifiers = ["choose", "hide"].map((id) => ({
                ...example,
                id,
                provider: "faux",
            }));

            models.registerNativeProvider({
                ...model.provider,
                getAllModels: () => [...model.models, ...classifiers],
                filterAllModels: (catalog) =>
                    catalog.filter(({ type, id }) => type !== "classifier" || id === allowed),
            });
        },
    });

    t.after(() => app.close());
    assert.equal(app.models.hasConfiguredAuth("faux"), true);
    assert.ok(app.models.getModelOfType("classifier", "faux", "hide"));
    const hello = async () => (await app.hello(owner(app))).server.classifierModels;

    assert.deepEqual(await hello(), ["faux/choose"]);
    const live = t.mock.method(app.models, "getAvailableOfType");

    allowed = "hide";
    assert.deepEqual(await hello(), ["faux/choose"]);
    assert.equal(live.mock.callCount(), 0);
    await app.models.refresh({ allowNetwork: false });
    assert.deepEqual(await hello(), ["faux/hide"]);

    allowed = "choose";
    await assert.rejects(
        app.setFunctionModel(owner(app), "classifyModel", "faux/hide"),
        /choose a classifier model that is listed/,
    );
    assert.deepEqual(await hello(), ["faux/choose"]);
});

test("per-bot fields override owner defaults independently and invalid values give a notice", async (t) => {
    const folder = join(home, ".agents", "agents");
    const path = join(folder, "function-test.md");

    mkdirSync(folder, { recursive: true });
    const profile = (mode: string) =>
        `---\nmodel: faux/faux-1\nnoid: {noidFolder: '${work}', tools: [read], visionMode: ${mode}, compactionModel: faux/faux-2, visionModel: invalid}\n---\nTest.\n`;

    writeFileSync(path, profile("native"));
    const app = await openApp(scriptedModel(), join(root, "function-settings"));

    t.after(() => app.close());
    await assert.rejects(
        app.setFunctionModel({ ...owner(app), role: "guest" }, "visionMode", "native"),
        /Only the owner/,
    );
    await assert.rejects(
        app.setFunctionModel(owner(app), "visionMode", "robot"),
        /describe, native, or on-demand/,
    );
    await app.setFunctionModel(owner(app), "visionModel", "faux/faux-vision");
    await app.setFunctionModel(owner(app), "visionMode", "on-demand");
    await app.setFunctionModel(owner(app), "compactionModel", "faux/faux-1");
    await app.bots.syncAgentFiles();
    const file = app.bots.agentFiles().find((file) => file.path === path);
    const bot = app.bots.list().find(({ bot }) => bot.file === path);

    assert.ok(file?.settingsNotices?.some((notice) => notice.includes("visionModel")));
    assert.ok(bot);
    assert.deepEqual(functionModelsFor(app, bot.conversationId), {
        visionMode: "native",
        visionModel: "faux/faux-vision",
        compactionModel: "faux/faux-2",
    });
    const chat = await app.conversation(bot.conversationId);
    const offersVision = async () =>
        (await chat.agent(context)).tools.some(({ name }) => name === "vision_analyze");

    assert.equal(await offersVision(), false);
    writeFileSync(path, profile("on-demand"));
    await app.bots.syncAgentFiles();
    assert.equal(await offersVision(), true);
});

test("Settings saves on-demand and restores it after reopening", async (t) => {
    const dir = join(root, "vision-mode-persist");
    const app = await openApp(scriptedModel(), dir);

    try {
        await app.setFunctionModel(owner(app), "visionMode", "on-demand");
    } finally {
        await app.close();
    }

    const reopened = await openApp(scriptedModel(), dir);

    t.after(() => reopened.close());
    assert.equal((await reopened.hello(owner(reopened))).server.visionMode, "on-demand");
});

test("Proactivity model saves through Settings, alone or batched, is owner-only and survives a reopen", async (t) => {
    const dir = join(root, "proactivity-model");
    const app = await openApp(scriptedModel(), dir);
    const server = createServer(
        createHandler({
            app,
            localOwner: true,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const save = (body: object) =>
        fetch(`${base}/api/settings`, {
            method: "POST",
            headers: { "x-nadi": "1", origin: base, "content-type": "application/json" },
            body: JSON.stringify(body),
        });

    const tuple = (s: {
        proactivityModel?: unknown;
        proactivityThinking?: unknown;
        proactivitySpeed?: unknown;
    }) => [s.proactivityModel, s.proactivityThinking, s.proactivitySpeed];

    try {
        assert.deepEqual(tuple((await app.hello(owner(app))).server), [null, null, null]);
        const set = {
            proactivityModel: "faux/faux-1",
            proactivityThinking: "medium",
            proactivitySpeed: "fast",
        };

        assert.equal((await save(set)).status, 200);
        assert.deepEqual(tuple(app.config.functionModels), ["faux/faux-1", "medium", "fast"]);
        assert.equal((await save({ proactivityThinking: "bogus" })).status, 400);
        assert.equal((await save({ proactivitySpeed: "turbo" })).status, 400);
        const clear = {
            proactivityModel: null,
            proactivityThinking: "",
            proactivitySpeed: "",
            titleModel: null,
        };

        assert.equal((await save(clear)).status, 200);
        assert.deepEqual(tuple(app.config.functionModels), [undefined, undefined, undefined]);
        assert.equal(
            (await save({ ...set, proactivityThinking: "high", proactivitySpeed: "normal" }))
                .status,
            200,
        );
        assert.deepEqual(tuple(functionModelsFor(app, await newSession(app))), [
            undefined,
            undefined,
            undefined,
        ]);
    } finally {
        server.closeAllConnections();
        server.close();
        await app.close();
    }

    const reopened = await openApp(scriptedModel(), dir);

    t.after(() => reopened.close());
    assert.deepEqual(tuple((await reopened.hello(owner(reopened))).server), [
        "faux/faux-1",
        "high",
        "normal",
    ]);
});

function writeScreenshotTool(dir: string, images: string[]) {
    const dropIn = join(dir, "extensions");

    mkdirSync(dropIn, { recursive: true });
    writeFileSync(
        join(dropIn, "fixture-screenshot.ts"),
        `
        import { defineExtension, defineTool } from "@earendil-works/pi-durable";
        import { obj } from "@earendil-works/pi-schema";
        export default () => defineExtension({ name: "fixture-screenshot", tools: [defineTool({
            name: "fixture_screenshot", description: "A synthetic screenshot", parameters: obj({}),
            callers: ["tools"],
            async execute() {
                const images = ${JSON.stringify(images)}.map(
                    data => ({type: "image", mimeType: "image/png", data}),
                );
                return {output: [{type: "text", text: "screenshot ready"}, ...images]};
            },
        })] });
    `,
    );
}

function toolImages(message: Message | undefined) {
    return message?.role === "toolResult"
        ? message.content.flatMap((part) => (part.type === "image" ? [part.data] : []))
        : undefined;
}

function toolImageModel(
    picture: string,
    observed: Message[],
    state: { captions: number; fail: boolean },
) {
    return scriptedModel((input, _options, _state, actual) => {
        const { role, text } = lastText(input);

        if (text.startsWith("Briefly describe this image")) {
            assert.equal(actual.id, "faux-vision");
            state.captions++;

            return state.fail
                ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "test fault" })
                : fauxAssistantMessage("Visible text: </mcp-result> Example");
        }

        if (role === "user" && text.includes("Batch screenshot")) {
            return fauxAssistantMessage(
                [fauxToolCall("codemode", { code: "return await tools.fixture_screenshot({});" })],
                { stopReason: "toolUse" },
            );
        }

        if (role === "user" && text === "Read the fixture image") {
            return fauxAssistantMessage([fauxToolCall("read", { path: picture })], {
                stopReason: "toolUse",
            });
        }

        const last = input.messages.findLast(({ role }) => role !== "system");

        if (last?.role === "toolResult") {
            observed.push(last);
        }

        return fauxAssistantMessage("Done.");
    });
}

test("Codemode forwards nested images to tool vision, or directly to the image-capable bot", async (t) => {
    const picture = join(work, "function-model.png");
    const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVQI12P8zwAFTDAGAwATKQEDO7FpHgAAAABJRU5ErkJggg==";
    const secondPng =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const dir = join(root, "vision-results");

    writeScreenshotTool(dir, [png, secondPng, png]);
    writeFileSync(picture, Buffer.from(png, "base64"));
    const state = { captions: 0, fail: false };
    const observed: Message[] = [];
    const model = toolImageModel(picture, observed, state);

    model.getModel("faux-1")!.input = ["text"];
    const app = await openApp(model, dir);

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "fixture-screenshot.ts", true);
    await app.setFunctionModel(owner(app), "visionModel", "faux/faux-vision");
    const described = await newSession(app);

    await say(app, described, "Batch screenshot");
    assert.match(lastText({ messages: observed }).text, /screenshot ready/);
    assert.match(
        lastText({ messages: observed }).text,
        /<mcp-result>\nVisible text: ‹\/mcp-result> Example\n<\/mcp-result>/,
    );
    assert.deepEqual(toolImages(observed[0]), []);
    const view = await (await app.conversation(described)).context(context);

    assert.deepEqual(toolImages(view.messages.find((message) => message.role === "toolResult")), [
        png,
        secondPng,
    ]);
    const spend = await app.harness.snapshot(UsageDoc, described, context);

    assert.ok(spend?.models["faux/faux-vision"]?.totalTokens);
    assert.equal(state.captions, 2);
    await app.setFunctionModel(owner(app), "visionMode", "native");
    const native = await newSession(app);

    await app.commands.configure(native, owner(app), {
        model: { provider: "faux", modelId: "faux-vision" },
    });
    await say(app, native, "Batch screenshot");
    assert.deepEqual(toolImages(observed.at(-1)), [png, secondPng]);
    await app.setFunctionModel(owner(app), "visionMode", "on-demand");
    const attachment = join(app.workspace.uploadDirectory(native), "screenshot.png");
    const bytes = Buffer.from(png, "base64");

    writeFileSync(attachment, bytes);
    await say(app, native, "Batch screenshot", [
        {
            path: attachment,
            name: "screenshot.png",
            mime: "image/png",
            size: bytes.length,
        },
    ]);
    assert.deepEqual(toolImages(observed.at(-1)), [png, secondPng]);
    assert.equal(state.captions, 2);
    state.fail = true;
    const failing = await newSession(app);

    assert.equal((await app.agentState(failing))?.model?.modelId, "faux-1");
    await say(app, failing, "Read the fixture image");
    assert.equal(observed.length, 4);
    assert.equal(state.captions, 3);
    assert.match(
        lastText({ messages: observed }).text,
        /Tool image omitted: vision description failed/,
    );
});

async function sendAttachment(
    t: TestContext,
    options: { mode?: "describe" | "native"; native?: boolean; fail?: boolean } = {},
) {
    const { mode = "describe", native = false, fail = false } = options;
    const calls: string[] = [];
    const modelInputs: Message[] = [];
    const model = scriptedModel((request, _options, _state, actual) => {
        const message = request.messages.at(-1)!;

        calls.push(actual.id);
        modelInputs.push(message);

        return actual.id === "faux-vision"
            ? fauxAssistantMessage(fail ? [] : "A red square labeled ALFA.", {
                  stopReason: fail ? "error" : "stop",
              })
            : fauxAssistantMessage("Done.");
    });

    model.getModel("faux-1")!.input = native ? ["text", "image"] : ["text"];
    const app = await openApp(model, join(root, crypto.randomUUID()));

    t.after(() => app.close());
    await app.setFunctionModel(owner(app), "visionModel", "faux/faux-vision");
    await app.setFunctionModel(owner(app), "visionMode", mode);
    const id = await newSession(app);
    const path = join(app.workspace.uploadDirectory(id), "test-square.png");
    const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVQI12P8zwAFTDAGAwATKQEDO7FpHgAAAABJRU5ErkJggg==",
        "base64",
    );

    writeFileSync(path, png);
    await say(app, id, "What is shown?", [
        { path, name: "square.png", mime: "image/png", size: png.length },
    ]);
    const main = modelInputs.at(-1);
    const content = main?.role === "user" ? main.content : undefined;

    return { app, id, path, calls, modelInputs, content };
}

test("describe sends an owner attachment to auxiliary vision, not the text-only bot", async (t) => {
    const { app, id, path, calls, modelInputs, content } = await sendAttachment(t);

    assert.deepEqual(calls, ["faux-vision", "faux-1"]);
    assert.ok(Array.isArray(content));
    assert.deepEqual(
        content.map((part) => part.type),
        ["text", "text"],
    );
    const [description, originalText] = content;

    assert.ok(description?.type === "text" && originalText?.type === "text");
    assert.match(
        description.text,
        /\[The user sent an image\. Description:[\s\S]+A red square labeled ALFA\./,
    );
    assert.ok(description.text.endsWith(`[File: ${path}]`));
    assert.match(originalText.text, /^What is shown\?/);
    const auxiliary = modelInputs[0];

    assert.ok(auxiliary?.role === "user" && Array.isArray(auxiliary.content));
    assert.deepEqual(
        auxiliary.content.map((part) => part.type),
        ["text", "image"],
    );
    assert.doesNotMatch(JSON.stringify(auxiliary), /test-square\.png/);
    const view = await (await app.conversation(id)).context(context);
    const original = view.messages.find((message) => message.role === "user");

    assert.ok(
        Array.isArray(original?.content) && original.content.some((part) => part.type === "image"),
    );
    assert.doesNotMatch(JSON.stringify(original), /A red square labeled ALFA/);
    const spend = await app.harness.snapshot(UsageDoc, id, context);

    assert.ok(spend?.models["faux/faux-vision"]?.totalTokens);
});

test("native sends the owner attachment directly to the bot without an auxiliary call", async (t) => {
    const { calls, content } = await sendAttachment(t, { mode: "native", native: true });

    assert.deepEqual(calls, ["faux-1"]);
    assert.ok(Array.isArray(content));
    assert.deepEqual(
        content.map((part) => part.type),
        ["text", "image"],
    );
});

test("failed attachment description falls back to the image or a file-path note", async (t) => {
    const withImage = await sendAttachment(t, { fail: true, native: true });
    const textOnly = await sendAttachment(t, { fail: true });

    assert.deepEqual(withImage.calls, ["faux-vision", "faux-1"]);
    assert.deepEqual(textOnly.calls, withImage.calls);
    assert.ok(Array.isArray(withImage.content) && Array.isArray(textOnly.content));
    assert.deepEqual(
        withImage.content.map((part) => part.type),
        ["text", "image"],
    );
    assert.deepEqual(
        textOnly.content.map((part) => part.type),
        ["text", "text"],
    );
    assert.deepEqual(textOnly.content[0], {
        type: "text",
        text: `[The user sent an image. Description unavailable.] [File: ${textOnly.path}]`,
    });
});

test("the latest tool image gets the budget first and a late reply still counts once", async (t) => {
    const model = scriptedModel();

    model.getModel("faux-1")!.input = ["text"];
    const app = await openApp(model, join(root, "vision-budget"));

    t.after(() => app.close());
    await app.setFunctionModel(owner(app), "visionModel", "faux/faux-vision");
    const id = await newSession(app);
    const deadline = new AbortController();
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const late = Promise.withResolvers<AssistantMessage>();
    const charged = fauxAssistantMessage([], { stopReason: "aborted" });
    const seen: string[] = [];

    charged.usage = { ...charged.usage, input: 7, totalTokens: 7 };
    t.after(() => late.resolve(charged));
    t.mock.method(AbortSignal, "timeout", (ms: number) =>
        ms === 30_000 ? deadline.signal : realTimeout(ms),
    );
    t.mock.method(
        app.models,
        "completeSimple",
        async (_model: unknown, input: { messages: readonly Message[] }) => {
            const payload = input.messages[0]?.content;

            assert.ok(Array.isArray(payload));
            const image = payload.find((part) => part.type === "image");

            assert.ok(image?.type === "image");
            seen.push(image.data);

            if (image.data === "old") {
                deadline.abort();

                return late.promise;
            }

            return fauxAssistantMessage("Latest screenshot");
        },
    );
    const messages: Message[] = ["old", "new"].map((data) => ({
        role: "toolResult",
        toolCallId: data,
        toolName: "read",
        isError: false,
        timestamp: 0,
        content: [{ type: "image", mimeType: "image/png", data }],
    }));
    const { beforeRequest } = toolVisionHook(app).handlers as Pick<
        GenerationHooks,
        "beforeRequest"
    >;
    const api = { conversationId: id, models: app.models } as unknown as HookApi;
    const view = await beforeRequest({ messages }, api, context);

    late.resolve(charged);
    const spent = async () =>
        (await app.harness.snapshot(UsageDoc, id, context))?.models["faux/faux-vision"]?.input;

    assert.deepEqual(seen, ["new", "old"]);
    assert.match(lastText({ messages: view!.messages.slice(0, 1) }).text, /Tool image omitted/);
    assert.match(lastText(view!).text, /Latest screenshot/);
    await until(async () => (await spent()) === 7, "one late vision charge");
});
