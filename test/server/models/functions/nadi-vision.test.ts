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
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { captureTrialRuntime } from "../../../../src/server/extensions/nadi-evals/trial-runtime.ts";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join, win32 } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { configure, type ConversationId } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { NOTE_ENTRY } from "../../../../src/server/sessions/records/entry-format.ts";
import {
    attachmentImage,
    imageAnalyzer,
    toolVisionHook,
} from "../../../../src/server/models/functions/tool-vision.ts";
import { functionModelsFor } from "../../../../src/server/nadi/function-models/function-models.ts";
import type { GenerationHooks, HookApi, Tx } from "@earendil-works/pi-durable";
import type { ConversationEnvOptions } from "../../../../src/server/extension-runtime/host.ts";

import type { NadiHost } from "../../../../src/server/extension-runtime/host.ts";
import { workspaceFile } from "../../../../src/server/work/files/workspace-file.ts";
import { TrialWorker } from "../../../../src/server/extensions/nadi-evals/trial-worker.ts";
import { frozenFolder, runFolder } from "../../../../src/server/extensions/nadi-evals/workspace.ts";
import { assertTrialInputs } from "../../../../src/server/extensions/nadi-evals/inputs.ts";
import { sha256 } from "../../../../src/server/extensions/nadi-evals/shared.ts";
import type { EvalSandbox } from "../../../../src/server/extensions/nadi-evals/sandbox.ts";
import type { Runtime } from "../../../../src/server/extensions/nadi-evals/runner.ts";
import type { Run, Trial } from "../../../../src/server/extensions/nadi-evals/run-record.ts";

after(cleanUp);

const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVQI12P8zwAFTDAGAwATKQEDO7FpHgAAAABJRU5ErkJggg==",
    "base64",
);
const otherPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
);

async function openHostOm(model: ReturnType<typeof scriptedModel>, data: string) {
    const folder = join(root, "om-workspace");
    const agents = join(home, ".agents", "agents");

    mkdirSync(folder);
    mkdirSync(agents, { recursive: true });
    writeFileSync(
        join(agents, "om.md"),
        `---\nname: Om\nmain: true\nnoidFolder: ${folder}\nhostDevelopment: true\n---\nMain bot fixture.\n`,
    );
    const computerApp = await openApp(model, data, undefined, { mainBot: true });

    await computerApp.close();

    return openApp(model, data, undefined, {
        mainBot: true,
        hostCutoverUntil: new Date(Date.now() + 60_000).toISOString(),
    });
}

/** An app whose `computer` folder runs in its own environment, as a Computer session's does. */
async function visionApp(t: TestContext, imageCapable = true, hostOm = false) {
    const state = {
        fail: false,
        failure: "secret detail",
        questions: [] as string[],
        captions: 0,
        attachmentRequest: [] as Message[],
        results: [] as string[],
        said: "",
    };
    const model = scriptedModel((request, _options, _state, actual) => {
        const { role, text } = lastText(request);

        if (text.startsWith("Fully describe")) {
            state.questions.push(`${actual.id}: ${text.split("Question: ")[1]}`);

            return state.fail && actual.id === "faux-vision"
                ? fauxAssistantMessage([], { stopReason: "error", errorMessage: state.failure })
                : fauxAssistantMessage(`A small picture, seen by ${actual.id}.`);
        }

        if (text.startsWith("Briefly describe")) {
            state.captions++;

            return state.fail
                ? fauxAssistantMessage([], { stopReason: "error", errorMessage: state.failure })
                : fauxAssistantMessage("A small picture.");
        }

        if (role === "user" && text.includes("Attached files (saved on the server):")) {
            state.attachmentRequest = [...request.messages];
            const path = text.match(
                /^\[The user attached an image\.[^\n]+?\] \[File: ([^\]]+)\]/,
            )?.[1];

            if (path !== undefined) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("vision_analyze", {
                            path,
                            question: "What colour is the label?",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }
        }

        const ask = role === "user" ? /^(?:\[from: [^\]]+\] )?ASK (.+)$/.exec(text) : null;

        if (ask !== null) {
            return fauxAssistantMessage([fauxToolCall("vision_analyze", JSON.parse(ask[1]!))], {
                stopReason: "toolUse",
            });
        }

        if (role === "toolResult") {
            state.results.push(text);
        } else {
            state.said = text;
        }

        return fauxAssistantMessage("Done.");
    });

    model.getModel("faux-1")!.input = imageCapable ? ["text", "image"] : ["text"];
    const data = join(root, crypto.randomUUID());
    const app = hostOm ? await openHostOm(model, data) : await openApp(model, data);
    const computer = join(root, `computer-${crypto.randomUUID()}`);

    mkdirSync(computer, { recursive: true });
    const stop = app.provideEnvironment({
        claims: (cwd) => cwd.startsWith(computer),
        env: (cwd) => new NodeExecutionEnv({ cwd }),
    });

    t.after(async () => {
        stop();
        await app.close();
    });
    await app.setFunctionModel(owner(app), "visionModel", "faux/faux-vision");

    const ask = async (id: ConversationId, path: string, question = "What is it?") => {
        await say(app, id, `ASK ${JSON.stringify({ path, question })}`);

        return state.results.at(-1)!;
    };

    return { app, computer, state, ask };
}

async function upload(app: Awaited<ReturnType<typeof visionApp>>["app"], id: ConversationId) {
    const path = join(app.workspace.uploadDirectory(id), `${crypto.randomUUID()}-shot.png`);

    writeFileSync(path, png);
    await say(app, id, "Look", [{ path, name: "shot.png", mime: "image/png", size: png.length }]);

    return path;
}

async function notes(app: Awaited<ReturnType<typeof visionApp>>["app"], id: ConversationId) {
    const page = await (await app.conversation(id)).entries({}, 100, undefined, context);

    return page.items.flatMap((entry) =>
        entry.kind === NOTE_ENTRY ? [(entry.data as { name: string; text: string }).text] : [],
    );
}

test("vision_analyze answers with the model that answered, eight calls per image", async (t) => {
    const { app, computer, state, ask } = await visionApp(t);
    const id = await newSession(app, computer);

    writeFileSync(join(computer, "pic.png"), png);
    writeFileSync(join(computer, "other.png"), otherPng);

    const questions = [
        "Colour?",
        "Shape?",
        "Size?",
        "Text?",
        "Count?",
        "Layout?",
        "Contrast?",
        "Caption?",
    ];

    for (const [index, question] of questions.entries()) {
        const path = index === 2 ? join(computer, "pic.png") : "pic.png";
        const answer = await ask(id, path, question);

        if (index === 0) {
            assert.match(answer, /^Described by faux\/faux-vision:/);
        } else {
            assert.match(answer, /seen by faux-vision/);
        }
    }

    assert.match(await ask(id, "pic.png", "Again?"), /limit reached \(8 per image\)/);
    // Different questions are separate dispatches, never the caption cache; the ninth never dispatched.
    assert.deepEqual(
        state.questions,
        questions.map((question) => `faux-vision: ${question}`),
    );

    // One normal dispatch plus three `own` fallbacks (2 slots each) uses 7 slots on `other.png`.
    assert.match(await ask(id, "other.png", "First?"), /^Described by faux\/faux-vision:/);
    // `own` (the default): one retry on the bot's own image-capable model, named in the answer.
    state.fail = true;
    const fallback = await ask(id, "other.png", "Colour?");

    assert.match(fallback, /^Described by faux\/faux-1 \(the vision model failed\):/);
    assert.doesNotMatch(fallback, /secret detail/);
    assert.deepEqual(state.questions.slice(8), [
        "faux-vision: First?",
        "faux-vision: Colour?",
        "faux-1: Colour?",
    ]);
    await ask(id, "other.png", "Second?");
    await ask(id, "other.png", "Third?");
    // The fallback takes a slot too: slot 8 fails on `faux-vision`, so the retry hits the 8-call limit.
    assert.match(await ask(id, "other.png", "Shape?"), /limit reached \(8 per image\)/);
    assert.deepEqual(state.questions.slice(15), ["faux-vision: Shape?"]);

    // An access denial is not retried on another model, and its text stays out.
    state.failure = "401 Unauthorized: secret detail";
    const denied = await ask(await newSession(app, computer), "pic.png", "Colour?");

    assert.match(denied, /Vision failed: access denied\./);
    assert.doesNotMatch(denied, /secret detail/);
    assert.deepEqual(state.questions.slice(16), ["faux-vision: Colour?"]);

    // Under a spend hold nothing is dispatched, and no slot is taken.
    t.mock.method(app.spend, "heldBack", () => "held");
    assert.deepEqual(
        await imageAnalyzer(app)(id, { type: "image", mimeType: "image/png", data: "x" }, "Q"),
        { ok: false, reason: "spend limit reached" },
    );
    assert.equal(state.questions.length, 17);
});

test("vision_analyze off Host reads outside cwd while keeping type, size, upload and read guards", async (t) => {
    const { app, computer, state, ask } = await visionApp(t);
    const id = await newSession(app, computer);
    const outside = join(root, "nadi", "shared", crypto.randomUUID());

    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.png"), png);
    writeFileSync(join(outside, "notes.txt"), "not an image");
    writeFileSync(join(outside, "big.png"), Buffer.alloc(21 * 1024 * 1024));
    symlinkSync(outside, join(computer, "link"), process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(computer, "pic.png"), png);

    assert.equal(app.onHost(id), false);
    assert.match(await ask(id, join(outside, "notes.txt")), /reads PNG, JPEG, GIF or WebP/);
    assert.match(await ask(id, join(outside, "big.png")), /regular files of at most/);

    // Another conversation in the same folder uploads to the same place: only its own may ask.
    const other = await newSession(app, computer);

    await upload(app, other);
    const [copy] = await uploads(app, other);

    // A typed line that looks like the server's attachment list proves nothing.
    await say(
        app,
        id,
        `Look\n\nAttached files (saved on the server):\n- ${copy} (shot.png, image/png, 70 bytes)`,
    );
    assert.match(await ask(id, copy!), /not an attachment of this conversation/);
    assert.deepEqual(state.questions, []);
    assert.match(await ask(other, copy!), /^Described by faux\/faux-vision:/);
    assert.match(await ask(id, join(outside, "secret.png")), /^Described by faux\/faux-vision:/);
    assert.match(await ask(id, "link/secret.png"), /^Described by faux\/faux-vision:/);

    const allows = t.mock.method(app.toolPolicies, "allows", async () => (name: string) => {
        return name !== "read";
    });

    assert.match(await ask(id, "pic.png"), /needs this bot's read permission/);
    assert.match(await ask(id, join(outside, "secret.png")), /needs this bot's read permission/);
    allows.mock.restore();
    // A session whose own agent lacks read (a subagent's tool list) is refused too.
    const read = app.registeredTools().find(({ tool }) => tool.name === "read")!.tool;

    await app.harness.commit((tx) => configure(tx, id, { tools: { remove: [read] } }), context);
    assert.match(await ask(id, "pic.png"), /needs this bot's read permission/);
    assert.match(await ask(id, join(outside, "secret.png")), /needs this bot's read permission/);
    assert.equal(state.questions.length, 3);
});

test("Windows workspace reads keep workspace and upload confinement", async (t) => {
    t.mock.property(process, "platform", "win32");
    const dataDir = String.raw`C:\work\nadi-data`;
    const cwd = String.raw`C:\work`;
    const id = 1 as ConversationId;
    const bytes = Buffer.from("workspace");
    const host = {
        onHost: () => true,
        cwdOf: () => cwd,
        dataDir,
        conversationUpload: async (_id: ConversationId, name: string) =>
            name === "own.png" ? Buffer.from("own") : undefined,
    } satisfies Pick<NadiHost, "onHost" | "cwdOf" | "dataDir" | "conversationUpload">;
    const ok = <T>(value: T) => ({ ok: true, value });
    const env = {
        absolutePath: async (path: string) => ok(win32.resolve(cwd, path)),
        canonicalPath: async (path: string) =>
            ok(path.endsWith("link.png") ? String.raw`C:\elsewhere\image.png` : path),
        fileInfo: async () => ok({ kind: "file", size: bytes.length }),
        openBinaryReader: async () =>
            ok({
                info: async () => ok({ kind: "file", size: bytes.length }),
                read: async () => ok(bytes),
                close: async () => {},
            }),
    } as unknown as ExecutionEnv;
    const read = (path: string) =>
        workspaceFile(host, env, id, path, { accept() {}, tooLarge: "too large" }, context);

    assert.deepEqual((await read("pic.png")).bytes, bytes);
    assert.deepEqual(
        (await read(win32.join(dataDir, "uploads/1/own.png"))).bytes,
        Buffer.from("own"),
    );
    await assert.rejects(read(win32.join(dataDir, "uploads/2/own.png")), /not an attachment/);
    await assert.rejects(read("Uploads/foreign.png"), /not an attachment/);
    await assert.rejects(read(String.raw`C:\Work\pic.png`), /outside this session/);
    await assert.rejects(read("../work-neighbor/pic.png"), /outside this session/);
    await assert.rejects(read("link.png"), /outside this session/);
});

test("workspaceFile stays confined by default and skips only containment on opt-in", async (t) => {
    const workspace = join(root, `wf-ws-${crypto.randomUUID()}`);
    const outside = join(root, `wf-out-${crypto.randomUUID()}`);
    const subdir = join(outside, "dir");

    mkdirSync(workspace, { recursive: true });
    mkdirSync(subdir, { recursive: true });
    writeFileSync(join(outside, "pic.png"), png);
    const env = new NodeExecutionEnv({ cwd: workspace });
    const opened = t.mock.method(env, "openBinaryReader");
    const host = {
        onHost: () => false,
        cwdOf: () => workspace,
        dataDir: join(root, "data"),
        conversationUpload: async () => undefined,
    } satisfies Pick<NadiHost, "onHost" | "cwdOf" | "dataDir" | "conversationUpload">;
    const id = 1 as ConversationId;
    const base = { accept() {}, tooLarge: "too large" };

    await assert.rejects(
        workspaceFile(host, env, id, join(outside, "pic.png"), base, context),
        /outside this session's workspace/,
    );
    const loaded = await workspaceFile(
        host,
        env,
        id,
        join(outside, "pic.png"),
        { ...base, allowOutsideWorkspace: true },
        context,
    );

    assert.deepEqual(Buffer.from(loaded.bytes), png);
    assert.deepEqual(opened.mock.calls.at(-1)?.arguments[1], { noFollow: true });
    await assert.rejects(
        workspaceFile(host, env, id, subdir, { ...base, allowOutsideWorkspace: true }, context),
        /EISDIR|too large/,
    );
});

test("workspaceFile resolves eval:// logical cwd against env.cwd while keeping guards", async () => {
    const workspace = join(root, `eval-ws-${crypto.randomUUID()}`);
    const outside = join(root, `eval-out-${crypto.randomUUID()}`);
    const audio = Buffer.from("not really audio");

    mkdirSync(join(workspace, "uploads"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(workspace, "pic.png"), png);
    writeFileSync(join(workspace, "memo.m4a"), audio);
    writeFileSync(join(workspace, "uploads", "foreign.png"), png);
    writeFileSync(join(outside, "pic.png"), png);
    writeFileSync(join(outside, "memo.m4a"), audio);
    const env = new NodeExecutionEnv({ cwd: workspace });
    let uploadLookups = 0;
    const host = {
        onHost: () => false,
        cwdOf: () => "eval://run-1/trial-1",
        dataDir: join(root, "data"),
        conversationUpload: async () => {
            uploadLookups++;

            return undefined;
        },
    } satisfies Pick<NadiHost, "onHost" | "cwdOf" | "dataDir" | "conversationUpload">;
    const read = (path: string, allowOutsideWorkspace?: boolean) =>
        workspaceFile(
            host,
            env,
            1 as ConversationId,
            path,
            { accept() {}, tooLarge: "too large", allowOutsideWorkspace },
            context,
        );

    assert.deepEqual(Buffer.from((await read("pic.png")).bytes), png);
    assert.deepEqual(Buffer.from((await read("memo.m4a")).bytes), audio);
    await assert.rejects(read(join(outside, "pic.png")), /outside this session's workspace/);
    await assert.rejects(read(join(outside, "memo.m4a")), /outside this session's workspace/);
    assert.deepEqual(Buffer.from((await read(join(outside, "pic.png"), true)).bytes), png);
    assert.deepEqual(Buffer.from((await read(join(outside, "memo.m4a"), true)).bytes), audio);
    assert.deepEqual(Buffer.from((await read("uploads/foreign.png")).bytes), png);
    assert.equal(uploadLookups, 0);
});

test("Host vision reads outside its workspace only in the owner's private turns, never Nadi's data or credentials", async (t) => {
    const { app, computer, state, ask } = await visionApp(t);
    const folder = join(root, `host-${crypto.randomUUID()}`);
    const secrets = [
        join(app.dataDir, "pic.png"),
        join(computer, ".env.d", "pic.png"),
        join(computer, "auth.json"),
    ];

    mkdirSync(folder);
    mkdirSync(join(computer, ".env.d"));
    writeFileSync(join(folder, "pic.png"), png);
    writeFileSync(join(computer, "outside.png"), png);

    for (const secret of secrets) {
        writeFileSync(secret, png);
    }

    symlinkSync(computer, join(folder, "link"), process.platform === "win32" ? "junction" : "dir");
    const id = await newSession(app, folder);
    const other = await newSession(app, folder);
    const path = await upload(app, id);
    const foreign = await upload(app, other);

    assert.equal(app.onHost(id), true);
    assert.match(await ask(id, path), /^Described by faux\/faux-vision:/);
    assert.match(await ask(id, "pic.png"), /^Described by faux\/faux-vision:/);
    assert.match(await ask(id, foreign), /not an attachment of this conversation/);
    assert.match(await ask(id, join(computer, "outside.png")), /^Described by faux\/faux-vision:/);
    assert.match(await ask(id, "link/outside.png"), /^Described by faux\/faux-vision:/);

    for (const secret of secrets) {
        assert.match(await ask(id, secret), /private to Nadi/, secret);
    }

    // A Group's hand-off, or any turn that is not the owner's own automation, keeps to the workspace.
    t.mock.method(app, "isPrivateOwnerAutomationTurn", async () => false);
    assert.match(await ask(id, join(computer, "outside.png")), /outside this session's workspace/);
    assert.match(await ask(id, "pic.png"), /^Described by faux\/faux-vision:/);
    assert.equal(state.questions.length, 5);
});

test("vision stays with the chat's provider family: its own image model, or a clear refusal", async (t) => {
    const { app, computer, state } = await visionApp(t);
    const id = await newSession(app, computer);
    const image = { type: "image" as const, mimeType: "image/png", data: png.toString("base64") };
    const getModel = app.models.getModel.bind(app.models);
    // The same faux backend under a routed id: another provider family than `faux/faux-vision`.
    let routed = { ...getModel("faux", "faux-1")!, id: "route/faux-1", input: ["text"] };

    t.mock.method(app, "agentState", async () => ({
        model: { provider: "faux", modelId: routed.id },
    }));
    t.mock.method(app.models, "getModel", (provider: string, model: string) =>
        model === routed.id ? routed : getModel(provider, model),
    );
    const analyze = imageAnalyzer(app);

    assert.match(
        JSON.stringify(await analyze(id, image, "Text only?")),
        /served by another provider than this chat's model, which cannot read images/,
    );
    assert.deepEqual(state.questions, [], "nothing crossed providers");
    routed = { ...routed, input: ["text", "image"] };
    assert.deepEqual(await analyze(id, image, "Own?"), {
        ok: true,
        text: "A small picture, seen by route/faux-1.",
        model: "faux/route/faux-1",
        fellBack: false,
    });

    // Describe mode says why an attachment went undescribed, and sends nothing to the other provider.
    routed = { ...routed, input: ["text"] };
    await app.setFunctionModel(owner(app), "visionMode", "describe");
    const described = await newSession(app, computer);

    await upload(app, described);
    assert.deepEqual(await notes(app, described), [
        "failed (the vision model is served by another provider than this chat's model, which cannot read images: give this bot its own vision model, or use an image-capable model); description unavailable",
    ]);
    assert.equal(state.captions, 0);
});

for (const place of ["Host", "Computer"]) {
    test(`${place} vision reads a resent upload through a deleted fork`, async (t) => {
        const { app, ask, state, computer } = await visionApp(t);
        const me = owner(app);
        const parent = await newSession(app, place === "Computer" ? computer : undefined);
        const original = await upload(app, parent);
        const path = place === "Host" ? original : (await uploads(app, parent))[0]!;
        const entries = await app.transcripts.allEntries(parent, false);
        const { id: child } = await app.commands.resend(parent, me, {
            entryId: entries.findLast((entry) => entry.kind === "user")!.id,
        });

        await (await app.conversation(child)).waitForIdle(context);
        assert.match(await ask(child, path, "First?"), /^Described by faux\/faux-vision:/);

        const childUpload = await upload(app, child);
        const childPath = place === "Host" ? childUpload : (await uploads(app, child)).at(-1)!;

        assert.match(await ask(parent, childPath), /not an attachment/);

        const replies = await app.transcripts.allEntries(child, false);
        const { id: grandchild } = await app.commands.fork(child, me, {
            entryId: replies.findLast((entry) => entry.kind === "assistant")!.id,
        });

        await app.commands.updateSession(child, me, { archived: true });
        const [removed] = await app.sessionCleanup.remove(me.id, [Number(child)]);

        assert.equal(removed?.done, true);
        assert.match(await ask(grandchild, path, "Second?"), /^Described by faux\/faux-vision:/);
        assert.equal(state.questions.at(-1), "faux-vision: Second?");
        assert.match(
            await ask(grandchild, childPath, "Child?"),
            /^Described by faux\/faux-vision:/,
        );
        assert.equal(state.questions.at(-1), "faux-vision: Child?");

        if (place === "Host") {
            const sub = join(app.workspace.uploadDirectory(parent), "sub");
            const nested = join(sub, basename(path));

            mkdirSync(sub);
            writeFileSync(nested, png);
            assert.match(await ask(grandchild, nested), /not an attachment/);
        }
    });
}

test("Computer uploads use the nearest recorded copy; Host paths select the exact ancestor", async () => {
    const cwd = join(root, crypto.randomUUID());
    const env = new NodeExecutionEnv({ cwd });
    const parent = 1 as ConversationId;
    const child = 2 as ConversationId;
    const id = 3 as ConversationId;
    const read = (file: string, onHost: boolean) =>
        workspaceFile(
            {
                cwdOf: () => cwd,
                dataDir: cwd,
                onHost: () => onHost,
                uploadLineage: () => [id, child, parent],
                conversationUpload: async (ownerId, name) => {
                    if (ownerId === child) {
                        return otherPng;
                    }

                    return ownerId === parent && name === "pic.png" ? png : undefined;
                },
            },
            env,
            id,
            file,
            { accept() {}, tooLarge: "too large" },
            context,
        );
    const folder = join(cwd, "uploads", String(parent));

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(cwd, "uploads", "pic.png"), png);
    writeFileSync(join(folder, "pic.png"), otherPng);
    writeFileSync(join(folder, "missing.png"), png);
    assert.deepEqual((await read("uploads/pic.png", false)).bytes, otherPng);
    assert.deepEqual((await read(join(folder, "pic.png"), true)).bytes, png);
    await assert.rejects(read(join(folder, "missing.png"), true), /not an attachment/);
});

test("Host Om gets an on-demand stub and can ask the vision tool about its upload", async (t) => {
    const { app, state } = await visionApp(t, true, true);
    const id = app.sessionTools.mainBotSession()!;

    assert.equal(app.hasLiveHostDevelopment(id), true);
    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await app.setFunctionModel(owner(app), "visionMode", "on-demand");
    const path = await upload(app, id);
    const request = state.attachmentRequest.findLast(({ role }) => role === "user");

    assert.match(lastText({ messages: state.attachmentRequest }).text, /Call vision_analyze/);
    assert.ok(lastText({ messages: state.attachmentRequest }).text.includes(`[File: ${path}]`));
    assert.ok(
        Array.isArray(request?.content) && request.content.every(({ type }) => type === "text"),
    );
    assert.equal(state.captions, 0);
    assert.deepEqual(state.questions, ["faux-vision: What colour is the label?"]);
    assert.match(state.results.at(-1)!, /^Described by faux\/faux-vision:/);
});

test("Host vision refuses shared guest turns before opening the workspace image", async (t) => {
    const { app, state, ask } = await visionApp(t);
    const id = await newSession(app);
    const file = join(app.cwdOf(id), "host-vision.png");

    writeFileSync(file, png);
    const opened = t.mock.method(app.envAt(app.cwdOf(id)), "openBinaryReader");

    assert.match(await ask(id, file), /^Described by faux\/faux-vision:/);
    assert.equal(opened.mock.callCount(), 1);
    const guest = app.config.addUser("Guest", "guest", [String(id)]).user;
    const { submissionId } = await app.commands.submit(id, guest, {
        text: `ASK ${JSON.stringify({ path: file, question: "Can you see it?" })}`,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    assert.match(state.results.at(-1)!, /private owner turn on Host/i);
    assert.equal(opened.mock.callCount(), 1);
    assert.equal(state.questions.length, 1);
});

test("on-demand auto-offers vision to text-only Host and Computer bots without a group grant", async (t) => {
    const { app, computer, state } = await visionApp(t, false);
    const host = await visionBot(app, root, ["read"]);

    assert.equal((await app.toolPolicies.allows(host, context))("vision_analyze"), false);
    await app.setFunctionModel(owner(app), "visionMode", "on-demand");
    const remote = await visionBot(app, computer, ["read"]);

    for (const id of [host, remote]) {
        const path = await upload(app, id);
        const sendPath = app.onHost(id) ? path : (await uploads(app, id))[0]!;
        const outgoing = lastText({ messages: state.attachmentRequest }).text;

        assert.ok(
            outgoing.includes(
                `Call vision_analyze with this path and a specific question to inspect it.] [File: ${sendPath}]`,
            ),
        );
        assert.ok(
            getCurrentTools(state.attachmentRequest).some(({ name }) => name === "vision_analyze"),
        );
        const request = state.attachmentRequest.findLast(({ role }) => role === "user");

        assert.ok(
            Array.isArray(request?.content) && request.content.every(({ type }) => type === "text"),
        );
        assert.match(state.results.at(-1)!, /^Described by faux\/faux-vision:/);
        const history = (await (await app.conversation(id)).context(context)).messages;
        const original = history.find(({ role }) => role === "user");

        assert.ok(Array.isArray(original?.content));
        assert.deepEqual(
            original.content.find(({ type }) => type === "image"),
            {
                type: "image",
                mimeType: "image/png",
                data: png.toString("base64"),
                nadiAttachmentPath: sendPath,
            },
        );
    }

    assert.equal(state.captions, 0);
    assert.deepEqual(state.questions, Array(2).fill("faux-vision: What colour is the label?"));
    await app.setFunctionModel(owner(app), "visionMode", "native");
    await say(app, host, "Look again");
    const chat = await app.conversation(host);

    assert.ok(!(await chat.agent(context)).tools.some(({ name }) => name === "vision_analyze"));
    assert.equal((await app.toolPolicies.allows(host, context))("vision_analyze"), false);
});

async function visionBot(
    app: Awaited<ReturnType<typeof visionApp>>["app"],
    cwd: string,
    tools: string[],
    excludeTools?: string[],
) {
    const kind = app.claims(cwd) ? "computer" : "host";
    const { id } = await app.commands.createSession(
        owner(app),
        { cwd },
        {
            bot: { id: crypto.randomUUID(), name: "Vision bot", role: "", color: "blue", kind },
            toolSelection: { tools, ...(excludeTools === undefined ? {} : { excludeTools }) },
            profileModel: { model: { provider: "faux", modelId: "faux-1" } },
        },
    );

    return id;
}

test("on-demand does not advertise an excluded, disabled or unusable vision tool", async (t) => {
    const { app, state } = await visionApp(t, false);

    await app.setFunctionModel(owner(app), "visionMode", "on-demand");
    const ordinary = await visionBot(app, root, ["read"]);
    const excluded = await visionBot(app, root, ["read"], ["vision_analyze"]);
    const noRead = await visionBot(app, root, []);

    const check = async (id: ConversationId, fallback: RegExp) => {
        await upload(app, id);
        assert.match(state.said, fallback);
        assert.doesNotMatch(state.said, /Call vision_analyze/);
    };

    await app.setExtensionEnabled(owner(app), "nadi-vision.ts", false);
    await check(ordinary, /Description:.*faux-vision/s);
    assert.equal((await app.toolPolicies.allows(ordinary, context))("vision_analyze"), false);
    await app.setExtensionEnabled(owner(app), "nadi-vision.ts", true);

    for (const id of [excluded, noRead]) {
        await check(id, /Description:.*faux-vision/s);
        assert.ok(
            !getCurrentTools(state.attachmentRequest).some(({ name }) => name === "vision_analyze"),
        );
    }

    await app.setFunctionModel(owner(app), "visionModel", null);
    await check(ordinary, /Vision inspection is unavailable/);
    assert.equal(state.captions, 3);
    assert.deepEqual(state.questions, []);
});

test("failed on-demand caption fallback is reused for later requests", async (t) => {
    const { app, state } = await visionApp(t, false);
    const id = await visionBot(app, root, ["read"], ["vision_analyze"]);

    await app.setFunctionModel(owner(app), "visionMode", "on-demand");
    state.fail = true;
    await upload(app, id);
    assert.match(state.said, /Description unavailable/);
    await say(app, id, "Look again");
    assert.equal(state.captions, 1);
});

/** The Computer copies of a conversation's uploads, as its messages list them. */
async function uploads(app: Awaited<ReturnType<typeof visionApp>>["app"], id: ConversationId) {
    const view = await (await app.conversation(id)).context(context);

    return view.messages.flatMap((message) => {
        if (message.role !== "user") {
            return [];
        }

        const { text } = lastText({ messages: [message] });

        return [...text.matchAll(/^- (.+[\\/]uploads[\\/].+) \(/gm)].map((match) => match[1]!);
    });
}

test("legacy attachment markers replay untouched and new uploads write canonical metadata", async (t) => {
    const { app, computer, state } = await visionApp(t);
    const id = await newSession(app, computer);
    const chat = await app.conversation(id);
    const old = {
        type: "image" as const,
        mimeType: "image/png",
        data: png.toString("base64"),
        noidAttachmentPath: "old.png",
    };
    const submission = await chat.submit(
        { type: "input", content: [{ type: "text", text: "Old upload" }, old] },
        context,
    );

    await submission.wait(context);
    assert.equal(state.captions, 0);
    await app.setFunctionModel(owner(app), "visionMode", "describe");
    await say(app, id, "Describe it now");
    assert.equal(state.captions, 1);
    assert.deepEqual(await notes(app, id), ["described by faux/faux-vision"]);
    await upload(app, id);
    const messages = (await chat.context(context)).messages;
    const images = messages.flatMap((message) =>
        message.role === "user" && Array.isArray(message.content)
            ? message.content.filter(({ type }) => type === "image")
            : [],
    );

    assert.deepEqual(images[0], old);
    assert.ok(
        Object.hasOwn(images[1]!, "nadiAttachmentPath") &&
            !Object.hasOwn(images[1]!, "noidAttachmentPath"),
    );
    const page = await chat.entries({}, 100, undefined, context);

    const note = page.items.find((entry) => entry.kind === NOTE_ENTRY)?.data as
        { by?: string } | undefined;

    assert.equal(note?.by, "nadi");
});

test("attachment notes name the model once per attachment; none says it failed", async (t) => {
    const { app, computer, state } = await visionApp(t);

    await app.setFunctionModel(owner(app), "visionMode", "describe");
    const id = await newSession(app, computer);

    await upload(app, id);
    await say(app, id, "And again");
    assert.deepEqual(await notes(app, id), ["described by faux/faux-vision"]);
    assert.equal(state.captions, 1);

    // Under `own`, neither an access denial nor a spend hold sends the pixels to the bot's model.
    state.fail = true;
    state.failure = "403 Forbidden: secret detail";
    const denied = await newSession(app, computer);

    await upload(app, denied);
    assert.deepEqual(await notes(app, denied), ["failed (access denied); description unavailable"]);
    assert.match(state.said, /Description unavailable/);
    const held = await newSession(app, computer);
    const hold = t.mock.method(app.spend, "heldBack", () => "held");

    await upload(app, held);
    hold.mock.restore();
    assert.deepEqual(await notes(app, held), [
        "failed (spend limit reached); description unavailable",
    ]);
    assert.match(state.said, /Description unavailable/);
    // The denied attachment dispatched once; the held one never did.
    assert.equal(state.captions, 2);

    state.failure = "secret detail";
    await app.setFunctionModel(owner(app), "visionFallback", "none");
    const failing = await newSession(app, computer);

    await upload(app, failing);
    assert.deepEqual(await notes(app, failing), [
        "failed (incomplete answer); description unavailable",
    ]);
    // The bot accepts images, but `none` keeps them from it.
    assert.match(state.said, /Description unavailable/);
});

test("vision timeout and fallback are owner-global settings with checked ranges", async (t) => {
    const { app } = await visionApp(t);

    const settings = async () => {
        const server = (await app.hello(owner(app))).server as Record<string, unknown>;

        return [server.visionTimeoutSec, server.visionFallback];
    };

    assert.deepEqual(await settings(), [30, "own"]);
    await app.setFunctionModel(owner(app), "visionTimeoutSec", 45);
    await app.setFunctionModel(owner(app), "visionFallback", "none");
    await assert.rejects(app.setFunctionModel(owner(app), "visionTimeoutSec", 4), /5 to 120/);
    await assert.rejects(app.setFunctionModel(owner(app), "visionFallback", "x"), /own or none/);
    assert.deepEqual(await settings(), [45, "none"]);
});

const trialBot = { id: "trial", name: "Trial Bot", role: "Worker", kind: "computer" } as const;
const trialImage: Message = {
    role: "user",
    timestamp: 0,
    content: [
        attachmentImage(
            { type: "image", mimeType: "image/png", data: png.toString("base64") },
            "shot.png",
        ),
    ],
};

test("eval tool vision uses frozen settings and withholds pixels on an auxiliary failure", async (t) => {
    const { app, state } = await visionApp(t);
    const id = await newSession(app);

    await app.harness.commit((tx) => configure(tx, id, { cwd: "eval://vision/1" }), context);
    const beforeRequest = (toolVisionHook(app).handlers as GenerationHooks).beforeRequest;
    const api = { conversationId: id } as HookApi;

    await app.setFunctionModel(owner(app), "visionMode", "describe");
    assert.equal(await beforeRequest({ messages: [trialImage] }, api, context), undefined);
    assert.equal(state.captions, 0);

    const functionModels = { visionModel: "faux/faux-vision", visionMode: "describe" } as const;

    t.mock.method(app, "trialEnvOptions", (): ConversationEnvOptions => ({
        bot: trialBot,
        functionModels,
    }));
    await app.setFunctionModel(owner(app), "visionMode", "native");
    await app.setFunctionModel(owner(app), "visionModel", null);
    await app.setFunctionModel(owner(app), "visionFallback", "own");
    assert.deepEqual(functionModelsFor(app, id), functionModels);
    state.fail = true;
    const result = await beforeRequest({ messages: [trialImage] }, api, context);

    assert.equal(state.captions, 1);
    assert.match(JSON.stringify(result), /Description unavailable/);
    assert.doesNotMatch(JSON.stringify(result), /"type":"image"/);
});

test("bot runtime bounds both cached descriptions and explicit vision on a text primary", async (t) => {
    const { app } = await visionApp(t, false);
    const id = await newSession(app);

    await app.harness.commit((tx) => configure(tx, id, { cwd: "eval://bounds" }), context);
    const functionModels = { visionModel: "faux/faux-vision", visionMode: "describe" } as const;

    await app.setFunctionModel(owner(app), "visionTimeoutSec", 17);
    app.config.setLimits({ visionDescriptionChars: 501, visionAnswerChars: 609 });
    const runtime = captureTrialRuntime(app, "faux/faux-1", functionModels);

    t.mock.method(app, "trialEnvOptions", () => ({
        bot: trialBot,
        functionModels,
        visionModel: functionModels.visionModel,
        runtime,
    }));
    t.mock.getter(app.config, "functionModels", () => assert.fail("live timeout"));
    t.mock.method(app.config, "limit", () => assert.fail("live bounds"));
    const timers = t.mock.method(AbortSignal, "timeout");
    const dispatch = t.mock.method(app.models, "completeSimple", async () =>
        fauxAssistantMessage("V".repeat(800)),
    );
    const before = (toolVisionHook(app).handlers as GenerationHooks).beforeRequest;

    const api = { conversationId: id } as HookApi;

    for (let i = 0; i < 2; i++) {
        const result = await before({ messages: [trialImage] }, api, context);

        assert.match(JSON.stringify(result), /V{500}…/);
    }

    const image = { type: "image", mimeType: "image/png", data: "x" } as const;
    const answer = await imageAnalyzer(app)(id, image, "Q");

    assert.ok(answer.ok && answer.text.length === 609 && !answer.fellBack);
    assert.deepEqual(
        dispatch.mock.calls.map((call) => call.arguments[0]?.id),
        ["faux-vision", "faux-vision"],
    );
    assert.equal(timers.mock.calls.filter((call) => call.arguments[0] === 17000).length, 4);
});

const maxOutputTokens = 5;

type Auxiliary = "vision" | "compaction";

async function freezeBudgetTrial(auxiliary: Auxiliary) {
    const settingsSnapshot = { evalsRoot: root, repoRoots: [] };
    const runDir = runFolder(settingsSnapshot, `aux-${auxiliary}`, "run");
    const run = {
        settingsSnapshot,
        runDir,
        templateId: `aux-${auxiliary}`,
        id: "run",
        spec: {},
    } as unknown as Run;
    const folder = frozenFolder(runDir, "1-1");

    mkdirSync(join(folder, "input"), { recursive: true });
    const exclusions = {
        version: 2 as const,
        paths: [],
        hashes: [],
        identities: [],
        sources: [],
    };
    const frozen = {
        effective: {
            tools: [],
            limits: { maxTokens: 4096, maxOutputTokens, maxRounds: 4, maxSeconds: 30 },
        },
        model: "faux/faux-1",
        start: { kind: "empty" },
        exclusions,
        inputHash: await assertTrialInputs(join(folder, "input"), exclusions),
        checks: [],
        assertions: [],
        answerChecks: [],
        artifacts: { paths: [] },
    };
    const body = JSON.stringify(frozen);

    writeFileSync(join(folder, "configuration.json"), body);
    const trial = {
        id: "trial",
        arm: 0,
        caseIndex: 0,
        startedAt: Date.now(),
        configHash: sha256(body),
    } as Trial;

    return { run, trial };
}

function localTrialWorker() {
    return new TrialWorker(
        {
            registerConversationEnv: () => () => {},
            requestFor: () => "test",
        } as unknown as NadiHost,
        {
            open: async (_run: string, _trial: string, _config: unknown, cwd: string) => {
                const env = new NodeExecutionEnv({ cwd });

                const close = async () => {};

                return { env, baseRef: "HEAD", close, verify: async () => ({ env, close }) };
            },
        } as unknown as EvalSandbox,
    );
}

// The real worker registers a budget by provider session. Replace the submission with one auxiliary call.
function auxiliaryRuntime(app: Awaited<ReturnType<typeof openApp>>, auxiliary: Auxiliary) {
    return {
        now: Date.now,
        snapshot: app.harness.snapshot.bind(app.harness),
        registry: { extension: (name: string) => ({ name }) },
        context: async () => ({ messages: [] }),
        commit: (
            fn: (tx: Pick<Tx, "createConversation" | "doc" | "scanEntries">) => Promise<unknown>,
            ctx: typeof context,
        ) =>
            app.harness.commit(
                (tx) =>
                    fn({
                        createConversation: () =>
                            tx.createConversation({ ownership: { kind: "ownerless" } }),
                        doc: tx.doc.bind(tx),
                        scanEntries: tx.scanEntries.bind(tx),
                    }),
                ctx,
            ),
        conversation: (id: ConversationId) => ({
            id,
            abort: async () => {},
            async submit() {
                const api = {
                    conversationId: id,
                    taskId: 123,
                    models: app.models,
                    snapshot: app.harness.snapshot.bind(app.harness),
                    memo: async (_key: string, value: unknown, ctx?: unknown) =>
                        ctx === undefined ? undefined : value,
                } as unknown as HookApi;

                if (auxiliary === "vision") {
                    const { beforeRequest } = toolVisionHook(app).handlers as GenerationHooks;

                    await beforeRequest({ messages: [trialImage] }, api, context);
                } else {
                    await app.nadiCompaction.summarize({ messages: [trialImage] }, api, context);
                }

                return { wait: async () => ({}) };
            },
        }),
    } as unknown as Runtime;
}

for (const auxiliary of ["vision", "compaction"] as const) {
    test(`a bot trial's ${auxiliary} call consumes its real output budget`, async (t) => {
        const calls: string[] = [];
        const model = scriptedModel(
            (_input, _options, _state, actual) => {
                calls.push(actual.id);

                return fauxAssistantMessage(
                    "A long enough auxiliary answer to fill the tiny output budget.",
                );
            },
            { pace: false },
        );
        const app = await openApp(model, join(root, `budget-${auxiliary}`));

        t.after(() => app.close());
        const slots = {
            visionMode: "describe",
            visionModel: "faux/faux-vision",
            compactionModel: "faux/faux-2",
        } as const;

        t.mock.method(app, "trialEnvOptions", () => ({ bot: trialBot, functionModels: slots }));

        const { run, trial } = await freezeBudgetTrial(auxiliary);
        const receipt = await localTrialWorker().execute(
            run,
            trial,
            auxiliaryRuntime(app, auxiliary),
            new AbortController().signal,
        );

        assert.deepEqual(calls, [auxiliary === "vision" ? "faux-vision" : "faux-2"]);
        assert.equal(receipt.outcome, "limit");
        assert.match(receipt.detail!, /token or provider output limit/);
        assert.ok(receipt.usage && receipt.usage.output >= maxOutputTokens);
    });
}
