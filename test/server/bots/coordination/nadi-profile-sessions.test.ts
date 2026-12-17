import {
    type App,
    cleanUp,
    context,
    fakeTab,
    lastText,
    modelTexts,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId, LiveDoc } from "@earendil-works/pi-durable";
import { Browsers } from "../../../../src/server/browser.ts";
import { findBrowser } from "../../../../src/server/browser/discovery.ts";
import type { BrowserPage } from "../../../../src/server/browser/page.ts";
import { VIEWPORTS } from "../../../../src/server/browser/viewport.ts";
import { RequestSpeedDoc, SessionsDoc } from "../../../../src/server/storage/docs.ts";
import { createHandler } from "../../../../src/server/http.ts";
import {
    startProfileSession,
    submitProfileSession,
} from "../../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import { TITLE_PROMPT } from "../../../../src/server/sessions/lifecycle/titles.ts";
import { home } from "../../../env.ts";

const blockedFile = join(work, "blocked");
const liveWrite = join(work, "live-write");
const longInstructions = `${"é".repeat(10_000)}\nFinal instruction.`;
const readOnly = {
    tools: ["read"],
    system: { mail: false, botSettings: false, sessionTools: false, chatSearch: false },
};

function fixtureCall(text: string) {
    if (text === "read my file") {
        return fauxToolCall("bot_settings", {});
    }

    if (text.startsWith("edit my file ")) {
        return fauxToolCall("bot_settings", {
            action: "update",
            fileRevision: text.slice(13),
            instructions: "Edited through settings.",
        });
    }

    if (text === "try write") {
        return fauxToolCall("write", { path: blockedFile, content: "written by the write tool" });
    }

    if (text === "try live write") {
        return fauxToolCall("write", { path: liveWrite, content: "live tool result" });
    }

    if (text === "list pending") {
        return fauxToolCall("approvals", { action: "list" });
    }

    const deny = "deny pending ";

    return text.startsWith(deny)
        ? fauxToolCall("approvals", { action: "deny", id: text.slice(deny.length) })
        : undefined;
}

const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);

    if (text.startsWith(TITLE_PROMPT)) {
        return fauxAssistantMessage([fauxText("🟢 Verify The Fresh Session")]);
    }

    const call = role === "user" ? fixtureCall(text) : undefined;

    return call === undefined
        ? fauxAssistantMessage([fauxText(text)])
        : fauxAssistantMessage([call], { stopReason: "toolUse" });
});

Object.assign(model.getModel("faux-2")!, { reasoning: true });

const fixtureApp = async (data: string) => {
    const app = await openApp(model, data, undefined, { mainBot: true });

    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };

    return app;
};

after(cleanUp);

test("profile draft previews the fresh choice, not the live anchor, without starting a chat", async (t) => {
    const app = await fixtureApp(join(root, "profile-draft-preview"));

    t.after(() => app.close());
    const actor = owner(app);
    const { id } = await app.bots.create(actor, {
        name: "Preview Bot",
        kind: "host",
        folder: work,
    });

    await withHttp(app, async (call) => {
        const changed = await call(`c/${id}/configure`, {
            model: { provider: "faux", modelId: "faux-2" },
            thinkingLevel: "high",
        });

        assert.equal(changed.status, 200);
        app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
        const before = app.sessionCatalogue();
        const guest = app.config.addUser("Preview Guest", "guest");
        const route = `profile-sessions/${id}/preview`;

        assert.equal((await call(route, undefined, guest.token)).status, 403);
        const response = await call(route);

        assert.equal(response.status, 200);
        const preview = await response.json();

        assert.deepEqual(preview.model, { provider: "faux", modelId: "faux-1" });
        assert.equal(preview.thinkingLevel, "off");
        assert.equal(preview.fastSupported, false);
        assert.deepEqual(app.sessionCatalogue(), before);
        const target = await start(call, id, "preview-start");
        const actual = await app.agentState(target);

        assert.deepEqual(actual?.model, preview.model);
        assert.equal(actual?.thinkingLevel, preview.thinkingLevel);
    });
});

test("an attachment start binds its choice once, without replaying it over newer edits", async (t) => {
    const app = await fixtureApp(join(root, "profile-draft-start"));

    t.after(() => app.close());
    const actor = owner(app);
    const { id } = await app.bots.create(actor, {
        name: "Attachment Bot",
        kind: "host",
        folder: work,
    });
    const route = `profile-sessions/${id}`;
    const ask = { requestId: "attachment-attempt", speed: "fast" };

    await withHttp(app, async (call) => {
        const before = Object.keys(app.sessionCatalogue()).length;

        assert.equal((await call(route, { ...ask, speed: "invalid" })).status, 400);
        assert.equal(Object.keys(app.sessionCatalogue()).length, before);
        const started = await call(route, ask);

        assert.equal(started.status, 200);
        const target = (await started.json()).id as ConversationId;
        const doc = () => app.harness.snapshot(RequestSpeedDoc, target, context);

        assert.equal((await doc())?.speed, "fast");
        assert.equal(app.sessionMeta(target)?.modelSource, undefined);
        await app.commands.configure(target, actor, { speed: "normal" });
        const retried = await call(route, ask);

        assert.equal(retried.status, 200);
        assert.equal((await retried.json()).id, target);
        assert.equal((await call(route, { ...ask, speed: "normal" })).status, 409);
        assert.notEqual((await doc())?.speed, "fast");
        assert.equal(Object.keys(app.sessionCatalogue()).length, before + 1);
    });
});

async function withHttp<T>(app: App, run: (call: Call, base: string) => Promise<T>): Promise<T> {
    const server = createServer(
        createHandler({
            app,
            localOwner: false,
            listen: { host: "127.0.0.1", port: 0 },
            restart() {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
        return await run(
            (path, body, token = app.config.ownerToken) =>
                fetch(`${base}/api/${path}`, {
                    headers: {
                        authorization: `Bearer ${token}`,
                        "X-Pocket": "1",
                        "Content-Type": "application/json",
                    },
                    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
                }),
            base,
        );
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
}

type Call = (path: string, body?: unknown, token?: string) => Promise<Response>;

async function rejectFirst(response: Response, status: number, why?: RegExp) {
    const body = await response.json();

    assert.equal(response.status, status, JSON.stringify(body));
    assert.equal(body.disposition, "not-admitted");

    if (why !== undefined) {
        assert.match(body.error, why);
    }
}

const start = async (call: Call, anchor: ConversationId, requestId: string) => {
    const response = await call(`profile-sessions/${anchor}`, { requestId });
    const body = await response.json();

    assert.equal(response.status, 200, JSON.stringify(body));

    return body.id as ConversationId;
};

function modelFile(name: string, fields: string, instructions = "Fixture instructions.") {
    const folder = join(home, ".agents", "agents");
    const path = join(folder, `${name}.md`);

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        path,
        `---\nname: ${name}\nnoidFolder: ${work}\n${fields}\n---\n${instructions}\n`,
    );

    return path;
}

test("file bot preview uses its file and keeps an unavailable pin visible", async (t) => {
    const name = "selector-file-preview";
    const file = modelFile(name, "model: faux/faux-2\nthinking: high");
    const app = await fixtureApp(join(root, name));

    t.after(async () => {
        await app.close();
        rmSync(file);
    });
    await app.bots.syncAgentFiles();
    const { conversationId: id } = app.bots.list().find(({ bot }) => bot.file === file)!;

    await withHttp(app, async (call) => {
        const route = `profile-sessions/${id}/preview`;
        const response = await call(route);

        assert.equal(response.status, 200);
        assert.deepEqual((await response.json()).model, { provider: "faux", modelId: "faux-2" });
        modelFile(name, "model: faux/missing");
        const unavailable = await call(route);

        assert.equal(unavailable.status, 200);
        const preview = await unavailable.json();

        assert.deepEqual(preview.model, { provider: "faux", modelId: "missing" });
        assert.equal(preview.available, false);
    });
});

async function checkLegacyModelWarning(app: App, call: Call, id: ConversationId) {
    const before = (await app.agentState(id))?.tools;
    const tab = fakeTab(undefined, owner(app));

    await app.attach(tab.client);

    try {
        modelFile("p6-model", "model: sonnet");
        await app.bots.syncAgentFiles();
        const refused = await call(`profile-sessions/${id}`, { requestId: "legacy-alias" });

        assert.equal(refused.status, 409);
        assert.match((await refused.json()).error, /model must be provider\/modelId/);
        assert.notEqual(app.sessionMeta(id)?.archived, true);
        assert.deepEqual((await app.agentState(id))?.tools, before);
        assert.ok(
            tab.events.some(
                ({ event, data }) =>
                    event === "notice" && /p6-model\.md: model must be/.test(String(data.message)),
            ),
        );
    } finally {
        app.detach(tab.client);
    }
}

test("reload commits one fresh chat's snapshot only and refuses bad files, runs and stranded input", async (t) => {
    const busy = Promise.withResolvers<void>();
    const faux = scriptedModel(async () => {
        await busy.promise;

        return fauxAssistantMessage([fauxText("Done")]);
    });
    const app = await openApp(faux, join(root, "reload-data"), undefined, { mainBot: true });
    const name = "reload-fixture";
    const path = modelFile(
        name,
        "model: faux/faux-1\ntools: [read]\nskills: [old]\npreloadSkills: [old]",
    );

    t.after(async () => {
        busy.resolve();
        rmSync(path);
        await app.close();
    });
    await app.bots.syncAgentFiles();
    const original = app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;
    const settings = async (id: ConversationId) => ({
        agent: await app.agentState(id),
        skills: await app.toolPolicies.selectedSkills(id, context),
        preload: await app.toolPolicies.selectedSkills(id, context, "preload"),
    });

    await withHttp(app, async (call) => {
        const fresh = await start(call, original, "reload-target");
        const sibling = await start(call, original, "reload-sibling");
        const old = await settings(original);
        const siblingBefore = await settings(sibling);
        const toolsBefore = await toolNames(app, fresh);
        const url = `c/${fresh}/reload`;

        modelFile(
            name,
            "model: faux/faux-2\ntools: [bash]\nskills: [new]\npreloadSkills: [new]",
            "New instructions.",
        );
        assert.equal((await call(url, {})).status, 200);
        const updated = await settings(fresh);

        assert.equal(updated.agent?.instructions, "New instructions.");
        assert.equal(updated.agent?.model?.modelId, "faux-2");
        assert.deepEqual(
            await toolNames(app, fresh),
            toolsBefore
                .filter((tool) => tool !== "read")
                .concat("bash")
                .sort(),
        );
        assert.deepEqual(updated.agent?.extensions, siblingBefore.agent?.extensions);
        assert.deepEqual(updated.skills, ["new"]);
        assert.deepEqual(updated.preload, ["new"]);
        assert.deepEqual(await settings(sibling), siblingBefore);
        assert.deepEqual(await settings(original), old);

        modelFile(name, "model: bad-alias\ntools: []", "Do not adopt.");
        assert.equal((await call(url, {})).status, 409);
        assert.deepEqual(await settings(fresh), updated);

        modelFile(name, "model: faux/faux-1\ntools: []", "Wait for idle.");
        const chat = await app.conversation(fresh);

        await chat.submit({ type: "input", content: "Hold" }, context);
        const refusal = await call(url, {});

        assert.equal(refusal.status, 409);
        assert.match((await refusal.json()).error, /no running or queued work/);
        const queued = await chat.submit(
            { type: "input", content: "Wait", onAbort: "keep" },
            context,
        );
        const stopping = chat.abort(context);

        busy.resolve();
        await stopping;
        assert.equal((await app.harness.snapshot(LiveDoc, fresh, context))?.run, undefined);
        assert.equal((await queued.status(context)).status, "queued");
        assert.equal((await call(url, {})).status, 409);
        assert.deepEqual(await settings(fresh), updated);
    });
});

async function seedLegacyTools(
    app: App,
    id: ConversationId,
    tools: string[],
    override?: (typeof readOnly)["system"],
) {
    const bot = app.sessionMeta(id)!.bot!;

    await app.harness.commit(
        (tx) =>
            app.toolPolicies.apply(tx, id, bot, {
                local: { tools },
                override: override === undefined ? undefined : { system: override },
            }),
        context,
    );
}

test("reloading the original stays chat-local; saving bot grants revokes private fork tools", async (t) => {
    const app = await fixtureApp(join(root, "reload-original-isolation"));
    const name = "reload-original-fixture";
    const path = modelFile(name, "model: faux/faux-1\ntools: [read, bash]\nmcp: [alpha]");

    t.after(async () => {
        rmSync(path);
        await app.close();
    });
    await app.bots.syncAgentFiles();
    const original = app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;

    await seedLegacyTools(app, original, ["read", "bash"]);

    await withHttp(app, async (call) => {
        assert.equal(
            (
                await call(`bots/${original}/tools`, {
                    tools: ["read", "bash"],
                    replaceLocal: true,
                    system: { mail: true },
                    mcp: ["alpha"],
                })
            ).status,
            200,
        );
        await say(app, original, "before fork");
        const entryId = (await app.transcripts.allEntries(original, false)).find(
            ({ kind }) => kind === "assistant",
        )!.id;
        const forked = await call(`c/${original}/fork`, { entryId });

        assert.equal(forked.status, 200);
        const { id: fork } = await forked.json();

        assert.equal((await app.toolPolicies.allows(fork, context))("bash"), true);
        modelFile(name, "model: faux/faux-1\ntools: [read]");
        assert.equal((await call(`c/${original}/reload`, {})).status, 200);
        assert.equal((await app.toolPolicies.allows(original, context))("bash"), false);
        assert.equal((await app.toolPolicies.allows(fork, context))("bash"), true);

        const localOnly = await call(`bots/${original}/tools`, {
            tools: ["read"],
            replaceLocal: true,
            system: { mail: true },
        });

        assert.equal(localOnly.status, 200);
        assert.deepEqual((await localOnly.json()).mcp.grants, []);
        assert.equal((await app.toolPolicies.allows(fork, context))("bash"), false);
        const diagnosis = await app.toolPolicies.diagnose(owner(app), original, {
            tool: "bash",
            q: null,
            chat: fork,
        });

        assert.equal("code" in diagnosis && diagnosis.code, "not_granted");

        modelFile(name, "model: faux/faux-1\ntools: [write]");
        assert.equal((await call(`c/${original}/reload`, {})).status, 200);
        const mcpOnly = await call(`bots/${original}/tools`, { mcp: ["beta"] });

        assert.equal(mcpOnly.status, 200);
        assert.deepEqual((await mcpOnly.json()).mcp.grants, ["beta"]);
        assert.equal((await app.toolPolicies.allows(original, context))("write"), true);

        const nextFresh = await start(call, original, "after-mcp-save");

        assert.equal((await app.toolPolicies.allows(nextFresh, context))("write"), false);
        assert.equal((await app.toolPolicies.allows(nextFresh, context))("read"), true);
    });
});

test("reload switches the original chat to the file; a fresh chat keeps following the bot's live list", async (t) => {
    const app = await fixtureApp(join(root, "reload-empty-override"));
    const path = modelFile(
        "reload-empty-override",
        "toolGroups: [core-coding]\nexcludeTools: [bash, edit, write]",
    );

    t.after(async () => {
        rmSync(path);
        await app.close();
    });
    await app.bots.syncAgentFiles();
    const original = app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;
    const readAllowed = async (id: ConversationId) =>
        (await app.toolPolicies.allows(id, context))("read");

    await withHttp(app, async (call) => {
        const path = `bots/${original}/tools`;

        await seedLegacyTools(app, original, []);
        const fresh = await start(call, original, "empty-target");
        const sibling = await start(call, original, "empty-sibling");

        assert.equal(await readAllowed(original), false);
        assert.equal(await readAllowed(fresh), false);
        await call(`c/${original}/reload`, {});
        assert.equal(await readAllowed(original), true);
        assert.equal(await readAllowed(fresh), false);
        const receipt = await call(`c/${fresh}/reload`, {});

        assert.equal(receipt.status, 200);
        assert.deepEqual(
            await receipt.json().then(({ conversationId, toolSource, reason }) => ({
                conversationId,
                toolSource,
                reason,
            })),
            { conversationId: fresh, toolSource: "bot", reason: undefined },
        );
        const view = await (await call(`${path}?conversationId=${fresh}`)).json();

        assert.equal(view.profileDefaults.source, "nadi");
        assert.deepEqual(view.profileDefaults.tools, []);
        assert.equal(view.thisChat.source, "nadi");
        assert.equal(view.thisChat.reason, undefined);
        assert.equal(await readAllowed(fresh), false);
        assert.equal(await readAllowed(sibling), false);
        assert.equal(await readAllowed(await start(call, original, "empty-next")), false);
    });
});

test("file picks apply to new chats, not old ones until Follow file", async (t) => {
    const app = await fixtureApp(join(root, "p6-model"));

    t.after(() => app.close());
    const path = modelFile("p6-model", "model: faux/faux-2\nthinking: high");
    // A pre-P6 file bot has no stored modelSource and already has the owner's ordinary pick.
    const { id } = await app.bots.create(
        owner(app),
        { name: "p6-model", kind: "host", folder: work },
        path,
    );
    const pinned = modelFile("p6-pinned", "model: faux/faux-2\nthinking: high");

    t.after(() => {
        rmSync(path);
        rmSync(pinned);
    });
    await app.bots.syncAgentFiles();
    const newBot = app.bots.list().find(({ bot }) => bot.file === pinned)!.conversationId;

    const pick = async (chat: ConversationId) => {
        const state = await app.agentState(chat);

        return [state?.model?.modelId, state?.thinkingLevel];
    };

    assert.deepEqual(await pick(newBot), ["faux-2", "high"]);
    await withHttp(app, async (call) => {
        // Corrupt model metadata must not initialize a legacy chat's unset tool policy.
        await checkLegacyModelWarning(app, call, id);
        modelFile("p6-model", "model: faux/faux-2\nthinking: high");
        const fresh = await start(call, id, "profile-pin");

        assert.deepEqual(await pick(fresh), ["faux-2", "high"]);
        assert.equal(app.sessionMeta(fresh)?.modelSource, "file");
        assert.deepEqual(await pick(id), ["faux-1", "off"]);
        assert.equal((await (await call(`bots/${id}/model`)).json()).source, "override");
        await seedLegacyTools(app, id, readOnly.tools, readOnly.system);
        assert.equal((await call(`bots/${id}/model/follow-file`, {})).status, 200);
        assert.deepEqual(await pick(id), ["faux-2", "high"]);
        assert.equal(app.sessionMeta(id)?.modelSource, "file");
        assert.deepEqual(await toolNames(app, id), ["chat_search", "read"]);
        assert.equal((await (await call(`bots/${id}/tools`)).json()).source, "nadi");

        modelFile("p6-model", "model: inherit\nthinking: high");
        await app.bots.syncAgentFiles();
        assert.deepEqual(await pick(await start(call, id, "profile-clamp")), ["faux-1", "off"]);
        assert.deepEqual(await pick(id), ["faux-2", "high"]);
        assert.deepEqual(await pick(fresh), ["faux-2", "high"]);
        writeFileSync(path, `---\nname: p6-model\nmodel: inherit\nnoidFolder: ${root}\n---\n`);
        assert.equal((await call(`bots/${id}/tools`, { followFile: true })).status, 409);
        assert.deepEqual(await toolNames(app, id), ["chat_search", "read"]);

        modelFile("p6-model", "model: faux/not-available");
        await app.bots.syncAgentFiles();
        const refused = await call(`profile-sessions/${id}`, { requestId: "not-available" });

        assert.equal(refused.status, 409);
        assert.match((await refused.json()).error, /faux\/not-available/);
        assert.equal((await call(`bots/${id}/model/follow-file`, {})).status, 409);
        assert.equal((await call(`bots/${id}/tools`, { followFile: true })).status, 200);
        assert.deepEqual(await pick(id), ["faux-2", "high"]);
        const base = model.provider;

        app.models.registerNativeProvider({
            ...base,
            id: "signed-out-fixture",
            name: "Signed-out fixture",
            getModels: () => [{ ...model.getModel("faux-2")!, provider: "signed-out-fixture" }],
            auth: { apiKey: { name: "Fixture", resolve: async () => undefined } },
        });
        await app.models.getAvailable();
        modelFile("p6-model", "model: signed-out-fixture/faux-2");
        const signedOut = await call(`profile-sessions/${id}`, { requestId: "signed-out" });

        assert.equal(signedOut.status, 409);
        assert.match((await signedOut.json()).error, /signed-out-fixture\/faux-2.*not signed in/);
        assert.deepEqual(await pick(id), ["faux-2", "high"]);
        assert.equal(
            Object.values(app.sessionCatalogue()).filter(
                ({ profileSession }) => profileSession?.anchor === Number(id),
            ).length,
            2,
        );
    });

    writeFileSync(path, "---\nmodel: [\n---\nIncomplete.\n");
    await app.bots.syncAgentFiles();
    assert.notEqual(app.sessionMeta(id)?.archived, true);
    assert.deepEqual(await pick(id), ["faux-2", "high"]);
});

const hasPermissionTool = (tool: string) => spawnSync(tool, ["--version"]).status === 0;
const pickerSave = { skip: !hasPermissionTool("getfattr") && "picker save requires getfattr" };

test("owner model edits validate the file pair and leave sessions alone", pickerSave, async (t) => {
    const app = await fixtureApp(join(root, "file-model-picker"));

    t.after(() => app.close());
    const path = modelFile(
        "file-model-picker",
        "model: faux/faux-1\nthinking: off # keep when picking the model\ntools: 'read, read'",
    );

    t.after(() => rmSync(path));
    await app.bots.syncAgentFiles();
    const id = app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-2" },
        thinkingLevel: "high",
    });
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const original = readFileSync(path, "utf8");
    const { token: guest } = app.config.addUser("Guest", "guest");

    await withHttp(app, async (call) => {
        const route = `bots/${id}/model`;
        const initial = await (await call(route)).json();
        const revision = initial.file.revision;

        assert.equal(initial.model.modelId, "faux-2");
        assert.equal(initial.file.model, "faux/faux-1");
        assert.equal(initial.file.thinking, "off");
        assert.equal((await call(route, undefined, guest)).status, 403);
        assert.equal(
            (await call(`${route}/file`, { revision, model: "faux/faux-2" }, guest)).status,
            403,
        );
        assert.equal((await call(`${route}/file`, { revision, model: "faux-2" })).status, 400);
        assert.equal(
            (await call(`${route}/file`, { revision, model: "faux/missing" })).status,
            409,
        );
        assert.equal((await call(`${route}/file`, { revision, thinking: "high" })).status, 400);
        assert.equal(readFileSync(path, "utf8"), original);
        const pinned = await call(`${route}/file`, { revision, model: "faux/faux-2" });

        assert.equal(pinned.status, 200);
        const { file: newFile } = await pinned.json();

        // Nadi's pick goes under nadi:; the shared model line keeps its bytes.
        assert.equal(
            readFileSync(path, "utf8"),
            original.replace("'read, read'\n", "'read, read'\nnadi: { model: faux/faux-2 }\n"),
        );
        assert.equal((await call(`${route}/file`, { revision, thinking: "medium" })).status, 409);
        const tuned = await call(`${route}/file`, {
            revision: newFile.revision,
            thinking: "medium",
        });

        assert.equal(tuned.status, 200);
        const { file: tunedFile } = await tuned.json();
        const fresh = await start(call, id, "fresh-file-picker");

        assert.equal((await app.agentState(fresh))?.thinkingLevel, "medium");
        assert.equal((await app.agentState(fresh))?.model?.modelId, "faux-2");
        assert.equal((await app.agentState(id))?.thinkingLevel, "high");
        assert.equal(app.sessionMeta(id)?.modelSource, "override");
        const cleared = await call(`${route}/file`, {
            revision: tunedFile.revision,
            model: null,
            thinking: null,
        });

        assert.equal(cleared.status, 200);
        // A clear is final (null), so the shared faux-1 pin below it is not used either.
        assert.match(
            readFileSync(path, "utf8"),
            /^model: faux\/faux-1\n[\s\S]*^nadi: \{ model: null, thinking: null \}$/m,
        );
        assert.equal(
            (await app.agentState(await start(call, id, "fresh-inherit")))?.model?.modelId,
            "faux-1",
        );
        assert.equal((await app.agentState(fresh))?.thinkingLevel, "medium");
        // A clear of a linked key is refused even when its shared target is missing.
        modelFile("file-model-picker", "model: faux/faux-1\nnoid: {thinking: '@thinking'}");
        const linked = readFileSync(path, "utf8");
        const { file: linkedFile } = await (await call(route)).json();

        assert.equal(linkedFile.fileKeys.thinking, "linked");
        assert.equal(
            (await call(`${route}/file`, { revision: linkedFile.revision, thinking: null })).status,
            409,
        );
        assert.equal(readFileSync(path, "utf8"), linked);
    });
});

test(
    "model-only Save refuses aliased namespaces without changing agent-file bytes",
    pickerSave,
    async (t) => {
        const app = await fixtureApp(join(root, "file-model-aliases"));

        t.after(() => app.close());
        const layouts = [
            [
                "nadi",
                "defaults: &policy {model: faux/faux-2}\nnadi: *policy\nnoid: {model: '@model'}",
                "faux/faux-2",
                "nadi",
                "faux/faux-1",
            ],
            [
                "noid",
                "defaults: &policy {model: '@model'}\nnoid: *policy",
                "faux/faux-1",
                "linked",
                "faux/faux-2",
            ],
        ] as const;

        for (const [namespace, fields, model, keySource, nextModel] of layouts) {
            const path = modelFile(
                `aliased-${namespace}`,
                `model: faux/faux-1 # shared\ntools: 'read, read' # keep\n${fields}`,
            );
            const original = readFileSync(path);

            t.after(() => rmSync(path));
            await app.bots.syncAgentFiles();
            const id = app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;

            await withHttp(app, async (call) => {
                const route = `bots/${id}/model`;
                const { file } = await (await call(route)).json();

                assert.equal(file.model, model);
                assert.equal(file.fileKeys.model, keySource);
                const result = await call(`${route}/file`, {
                    revision: file.revision,
                    model: nextModel,
                });

                assert.equal(result.status, 409);
                assert.match(await result.text(), new RegExp(`${namespace}: is a YAML alias`));
                assert.deepEqual(readFileSync(path), original);
            });
        }
    },
);

test(
    "file model save refuses named ACLs without changing file bytes or access",
    {
        skip:
            !["getfattr", "getfacl", "setfacl"].every(hasPermissionTool) &&
            "requires Linux attribute and ACL tools",
    },
    async (t) => {
        const app = await fixtureApp(join(root, "model-picker-acl"));

        t.after(() => app.close());
        const path = modelFile("picker-acl", "model: faux/faux-1");

        t.after(() => rmSync(path));
        await app.bots.syncAgentFiles();
        const id = app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;
        const named = process.getuid?.() === 65534 ? 65533 : 65534;
        const readAcl = () =>
            execFileSync("getfacl", ["-c", "-p", "-n", "--", path], { encoding: "utf8" });

        execFileSync("setfacl", ["-m", `u:${named}:r--,g::---`, "--", path]);
        const acl = readAcl();
        const bytes = readFileSync(path);

        assert.ok(acl.includes(`user:${named}:r--`));
        assert.ok(acl.includes("group::---"));
        await withHttp(app, async (call) => {
            const route = `bots/${id}/model`;
            const { file } = await (await call(route)).json();
            const denied = await call(`${route}/file`, {
                revision: file.revision,
                model: "faux/faux-2",
            });

            assert.equal(denied.status, 409);
            assert.match((await denied.json()).error, /unsupported access ACL/i);
            assert.deepEqual(readFileSync(path), bytes);
            assert.equal(readAcl(), acl);
        });
    },
);

test(
    "a broken inherited default blocks only file edits that need an inherited model",
    pickerSave,
    async (t) => {
        const app = await fixtureApp(join(root, "model-picker-inherited"));

        t.after(() => app.close());
        const project = mkdtempSync(join(root, "bad-picker-default-"));
        const path = modelFile("picker-inherited", "model: faux/faux-1\nthinking: off");

        t.after(() => rmSync(path));
        writeFileSync(
            path,
            readFileSync(path, "utf8").replace(`noidFolder: ${work}`, `noidFolder: ${project}`),
        );
        mkdirSync(join(project, ".git"));
        mkdirSync(join(project, ".pi"));
        await app.bots.syncAgentFiles();
        const id = app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;

        app.setProjectTrust(id, owner(app), "trust");
        writeFileSync(join(project, ".pi", "settings.json"), "{ broken fixture");
        assert.throws(() => app.commands.defaultModel(project), /Invalid JSON/);
        await withHttp(app, async (call) => {
            const route = `bots/${id}/model`;
            const { file } = await (await call(route)).json();

            assert.equal(file.model, "faux/faux-1");
            assert.equal(file.inheritedModel, undefined);
            const picked = await call(`${route}/file`, {
                revision: file.revision,
                model: "faux/faux-2",
            });

            assert.equal(picked.status, 200);
            const { file: updated } = await picked.json();
            const saved = readFileSync(path, "utf8");
            const dependent = await call(`${route}/file`, {
                revision: updated.revision,
                model: null,
            });

            assert.equal(dependent.status, 400);
            assert.match((await dependent.json()).error, /choose a model/i);
            assert.equal(readFileSync(path, "utf8"), saved);
            const fresh = await start(call, id, "pin-skips-broken-default");

            assert.equal((await app.agentState(fresh))?.model?.modelId, "faux-2");
            assert.equal(
                (
                    await call(`${route}/file`, {
                        revision: updated.revision,
                        model: null,
                        thinking: null,
                    })
                ).status,
                200,
            );
        });
    },
);

test("signing out refuses bot mail and keeps a due one-shot routine for Run now", async (t) => {
    let offset = 0;
    let signedIn = true;
    const app = await openApp(model, join(root, "p6-routine"), () => Date.now() + offset, {
        mainBot: true,
    });
    const user = owner(app);
    const provider = "routine-fixture";
    const path = modelFile("p6-routine", `model: ${provider}/faux-2`);

    t.after(async () => {
        await app.close();
        rmSync(path);
    });
    app.models.registerNativeProvider({
        ...model.provider,
        id: provider,
        name: "Routine fixture",
        getModels: () => [{ ...model.getModel("faux-2")!, provider }],
        auth: {
            apiKey: { name: "Fixture", resolve: async () => (signedIn ? { auth: {} } : undefined) },
        },
    });
    await until(async () => {
        await app.models.getAvailable();

        return app.models.hasConfiguredAuth(provider);
    }, "the fixture provider to be signed in");
    await app.bots.syncAgentFiles();
    const id = app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;
    const main = app.bots.list().find(({ bot }) => bot.main)!.conversationId;

    signedIn = false;
    await app.providers.logout(provider);
    await app.models.getAvailable();
    const expected = /p6-routine's model routine-fixture\/faux-2 is unavailable/;

    await app.toolPolicies.save(owner(app), main, { system: { intercomDirect: true } });
    await assert.rejects(app.botMail.send(main, "p6-routine", "mail body", "signed-out"), expected);
    offset = Date.UTC(2027, 0, 1, 11, 59, 58) - Date.now();
    const routine = await app.commands.schedule(id, user, {
        when: "today 12:00 routine body",
        zone: "UTC",
    });
    const remaining = async () =>
        (await app.schedules.list(id)).find(({ id }) => id === routine.id);

    await until(
        async () => (await remaining())?.admissionError !== undefined,
        "the refused routine to stay visible",
    );
    assert.match((await remaining())!.admissionError!, expected);
    await assert.rejects(app.commands.runSchedule(id, user, routine.id), expected);
    assert.deepEqual(await modelTexts(app, id), []);
    await app.commands.configure(id, user, { model: { provider: "faux", modelId: "faux-1" } });
    await app.commands.runSchedule(id, user, routine.id);
    await until(
        async () => (await modelTexts(app, id)).some((text) => text.includes("routine body")),
        "the retained routine to run",
    );
    assert.equal(await remaining(), undefined);
});

test("long file instructions reach the model and bot_settings reads them", async (t) => {
    const app = await fixtureApp(join(root, "p6-full-instructions"));

    t.after(() => app.close());
    const path = modelFile("p6-long", "model: faux/faux-2", longInstructions);
    const oversized = modelFile("p6-oversized", "model: inherit", "é".repeat(17_000));

    t.after(() => {
        rmSync(path);
        rmSync(oversized);
    });
    await app.bots.syncAgentFiles();
    const id = app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;

    assert.ok(!app.bots.list().some(({ bot }) => bot.file === oversized));
    await say(app, id, "read my file");
    const state = await app.agentState(id);
    const messages = (await (await app.conversation(id)).context(context)).messages;

    assert.equal(state?.model?.modelId, "faux-2");
    assert.match((await modelTexts(app, id)).join(" "), /Final instruction\./);
    assert.equal(state?.instructions, longInstructions);
    assert.ok(
        messages.some(
            (message) =>
                message.role === "system" &&
                message.sections?.instructions?.includes(longInstructions),
        ),
    );
});

async function legacyFixture(data: string) {
    const app = await fixtureApp(data);

    try {
        const { id, bot } = await app.bots.create(owner(app), {
            name: "Legacy",
            kind: "host",
            folder: work,
            instructions: "Legacy instructions.",
        });
        const peer = await app.bots.create(owner(app), {
            name: "Legacy peer",
            kind: "host",
            folder: work,
        });
        const group = await app.groups.create(owner(app), {
            name: "Legacy group",
            members: [bot.id, peer.bot.id],
        });

        await say(app, id, "before S1");
        // Pre-S2b used the anchor's archived flag for retirement.
        await app.harness.commit(async (tx) => {
            (await tx.doc(SessionsDoc)).items[String(peer.id)]!.archived = true;
        }, context);

        return { id, profile: bot.id, archived: peer.id, group: group.id };
    } finally {
        await app.close();
    }
}

async function previousStore() {
    // Optional proof against exact pre-S1 bytes. The gate uses a disposable fixture, never a user DB.
    const old = process.env.NOID_S1_PREVIOUS_STORE;

    if (old === undefined) {
        const data = join(root, "legacy-data");

        return { data, expected: await legacyFixture(data) };
    }

    assert.match(old, /^\/tmp\/s1\.[\w]+$/);
    assert.equal(realpathSync(old), old);

    return {
        data: join(old, "data"),
        expected: JSON.parse(readFileSync(join(old, "expected.json"), "utf8")) as Awaited<
            ReturnType<typeof legacyFixture>
        >,
    };
}

test("reopen the original store and create two independent chats without changing the old addresses", async (t) => {
    const { data, expected } = await previousStore();
    const { id, profile, archived, group } = expected;
    let app = await fixtureApp(data);

    t.after(async () => app.close());
    assert.equal(app.sessionMeta(id)?.bot?.id, profile);
    assert.equal(app.sessionMeta(archived)?.archived, true);
    assert.ok(!app.bots.list().some(({ conversationId }) => conversationId === archived));
    assert.equal((await app.groups.get(owner(app), group)).members[0], profile);
    assert.match((await modelTexts(app, id)).join(" "), /before S1/);

    const [first, second] = await withHttp(app, async (call) => {
        const [one, retry] = await Promise.all([
            start(call, id, "first"),
            start(call, id, "first"),
        ]);
        const two = await start(call, id, "second");

        assert.equal(retry, one);
        assert.notEqual(two, one);
        assert.notEqual(one, id);
        assert.equal(
            (await call(`profile-sessions/${archived}`, { requestId: "first" })).status,
            409,
        );

        assert.equal((await call(`sessions/${id}`, { archived: true })).status, 200);

        return [one, two];
    });

    for (const chat of [first, second]) {
        assert.equal((await app.agentState(chat))?.instructions, "Legacy instructions.");
        assert.equal(app.cwdOf(chat), app.cwdOf(id));
        assert.doesNotMatch((await modelTexts(app, chat)).join(" "), /before S1/);
    }

    await say(app, first, "only the first");
    await say(app, second, "only the second");
    await app.close();
    app = await fixtureApp(data);

    await withHttp(app, async (call) => {
        assert.equal(await start(call, id, "first"), first);
        const list = await (await call("sessions")).json();

        assert.deepEqual(
            list
                .filter((row: { profileId?: string }) => row.profileId === profile)
                .map((row: { id: number }) => row.id)
                .sort(),
            [Number(first), Number(second)].sort(),
        );
        assert.equal((await call(`sessions/${first}`, { archived: true })).status, 200);
        assert.notEqual(await start(call, id, "after-archive"), id);
        assert.equal((await call(`c/${id}/context?before=999999`)).status, 200);
        assert.equal((await call(`c/${first}/context?before=999999`)).status, 200);
    });
    assert.match((await modelTexts(app, second)).join(" "), /only the second/);
    assert.doesNotMatch((await modelTexts(app, second)).join(" "), /only the first/);
    assert.match((await modelTexts(app, id)).join(" "), /before S1/);
    assert.notEqual(app.sessionMeta(second)?.archived, true);
    await checkArchivedAnchor(app, id, group, profile);
});

async function checkArchivedAnchor(app: App, id: ConversationId, group: string, profile: string) {
    const user = owner(app);
    const anchor = app.sessions(user).find((row) => row.id === Number(id));
    const main = app.bots.list().find(({ bot }) => bot.main)!.conversationId;

    assert.equal(anchor?.archived, true);
    assert.equal(anchor?.botRetired, undefined);
    assert.equal(app.sessionMeta(id)?.chatArchived, true);
    await app.toolPolicies.save(owner(app), main, { system: { intercomDirect: true } });
    await app.botMail.send(main, "Legacy", "mail to the archived original", "archived-anchor");
    await until(
        async () => (await modelTexts(app, id)).join(" ").includes("mail to the archived original"),
        "mail on the original ID",
    );
    const round = await app.groups.send(user, group, { text: "round with the archived original" });

    await until(
        async () =>
            (await app.groups.get(user, group)).messages.some(
                ({ from, replyTo, failed }) =>
                    from === profile && replyTo === round.id && failed !== true,
            ),
        "successful group answer from the same bot in this round",
    );
    assert.equal(app.sessionMeta(id)?.chatArchived, true, "delivery does not unarchive the chat");
}

test("only the owner can retire or restore a bot, without changing its chats", async (t) => {
    const app = await fixtureApp(join(root, "retirement"));

    t.after(() => app.close());
    const { id } = await app.bots.create(owner(app), {
        name: "Retire me",
        kind: "host",
        folder: work,
    });
    const main = app.bots.list().find(({ bot }) => bot.main)!.conversationId;
    const guest = app.config.addUser("Guest", "guest");

    await withHttp(app, async (call) => {
        const fresh = await start(call, id, "before-retire");
        const retire = `bot-retirement/${id}`;

        assert.equal((await call(retire, { retired: true }, guest.token)).status, 403);
        assert.equal((await call(`bot-retirement/${main}`, { retired: true })).status, 404);
        assert.equal((await call(`sessions/${id}`, { archived: true })).status, 200);
        assert.equal((await call(retire, { retired: true })).status, 200);
        assert.equal(
            app.sessions(owner(app)).find((row) => row.id === Number(id))?.botRetired,
            true,
        );
        assert.equal((await call(`sessions/${id}`, { archived: false })).status, 409);
        assert.equal((await call(`profile-sessions/${id}`, { requestId: "retired" })).status, 404);
        assert.equal(
            await start(call, id, "before-retire"),
            fresh,
            "retry only returns the existing chat",
        );
        assert.equal((await call(retire, { retired: false }, guest.token)).status, 403);
        assert.equal((await call(retire, { retired: false })).status, 200);
        assert.ok(app.bots.list().some(({ conversationId }) => conversationId === id));
        assert.equal(app.sessionMeta(id)?.chatArchived, true);
        assert.notEqual(app.sessionMeta(fresh)?.archived, true);
        assert.equal((await call(`sessions/${id}`, { archived: false })).status, 200);
        assert.equal(app.sessionMeta(id)?.chatArchived, undefined);
    });
});

async function fileBot(app: App) {
    const agents = join(home, ".agents", "agents");
    const path = join(agents, "work-fixture.md");
    const edit = (tools: string, instructions: string) =>
        writeFileSync(path, `---\nnoidFolder: ${work}\ntools: ${tools}\n---\n${instructions}\n`);

    mkdirSync(agents, { recursive: true });
    edit("[read, bash]", "Original file instructions.");
    await app.bots.syncAgentFiles();
    const anchor = app.bots.list().find(({ bot }) => bot.file === path)!;

    return { ...anchor, path, edit };
}

const toolNames = async (app: App, id: ConversationId) =>
    (await (await app.conversation(id)).agent(context)).tools.map(({ name }) => name).sort();

async function checkToolPolicy(
    app: App,
    anchor: ConversationId,
    fresh: ConversationId,
    latest: ConversationId,
) {
    // A stale tool declaration reaches the real dispatch guard; it must not borrow the old chat's grant.
    await app.harness.commit(async (tx) => {
        const state = await tx.doc(AgentDoc, fresh);

        state.tools = [...(state.tools as string[]), "write"];
    }, context);
    await say(app, fresh, "try write");
    assert.match((await modelTexts(app, fresh)).join(" "), /off in this bot's tool list/);
    assert.equal(existsSync(blockedFile), false);
    // An old record /reload pinned: the next Save reaches it, and so does taking the tool away again.
    assert.equal(app.sessionMeta(fresh)?.profileSession?.tools?.reloadedFromFile, true);
    await app.toolPolicies.save(owner(app), anchor, { tools: ["read", "bash", "write"] });
    assert.ok((await toolNames(app, fresh)).includes("write"));
    assert.equal((await app.toolPolicies.allows(fresh, context))("write"), true);
    const { session } = await app.linkedSessions.start(
        fresh,
        { message: "A linked fixture" },
        "s1-link",
    );

    assert.ok((await toolNames(app, session)).includes("write"));
    await say(app, latest, "try write");
    assert.equal(readFileSync(blockedFile, "utf8"), "written by the write tool");
    assert.equal(app.approvals.forConversation(latest).length, 0);
}

test("fresh chats follow file grants after restart, and /reload does not pin them", async (t) => {
    const data = join(root, "file-data");
    let app = await fixtureApp(data);

    t.after(async () => app.close());
    const { conversationId: anchor, path, edit } = await fileBot(app);
    const fresh = await withHttp(app, (call) => start(call, anchor, "fresh-file"));
    const initial = await toolNames(app, fresh);

    assert.ok(initial.includes("bot_settings"));
    assert.ok(!initial.includes("write"));
    await say(app, fresh, "read my file");
    const revision = /fileRevision[^:]*:\\?"([\da-f]{64})/.exec(
        (await modelTexts(app, fresh)).join(" "),
    )?.[1];

    assert.ok(revision);
    await say(app, fresh, `edit my file ${revision}`);
    assert.equal(
        readFileSync(path, "utf8"),
        `---\nnoidFolder: ${work}\ntools: [read, bash]\n---\n\nEdited through settings.\n`,
    );
    edit("[read, write]", "Latest file instructions.");
    const saved = readFileSync(path, "utf8");

    await say(app, fresh, `edit my file ${revision}`);
    assert.match((await modelTexts(app, fresh)).join(" "), /agent file changed/);
    assert.equal(readFileSync(path, "utf8"), saved);
    await app.close();
    app = await fixtureApp(data);
    const latest = await withHttp(app, (call) => start(call, anchor, "latest-file"));

    assert.deepEqual(await toolNames(app, anchor), initial);
    assert.equal((await app.agentState(anchor))?.instructions, "Original file instructions.");
    assert.equal((await app.agentState(fresh))?.instructions, "Original file instructions.");
    assert.equal((await app.agentState(latest))?.instructions, "Latest file instructions.");
    const updated = initial
        .filter((name) => name !== "bash")
        .concat("write")
        .sort();

    assert.deepEqual(await toolNames(app, latest), updated);
    assert.deepEqual(await toolNames(app, fresh), updated);

    edit("[read, bash]", "This chat explicitly reloaded.");
    await app.bots.reload(owner(app), fresh);
    await checkToolPolicy(app, anchor, fresh, latest);
});

test("only proven owner chats get grants and revocations from a bot Tools Save", async (t) => {
    const app = await fixtureApp(join(root, "live-tools"));

    t.after(() => app.close());
    const me = owner(app);
    const { id } = await app.bots.create(me, {
        name: "Live tools fixture",
        kind: "host",
        folder: work,
    });

    await app.toolPolicies.save(me, id, readOnly);
    const plain = (await startProfileSession(app, me, id, "owner-start")).id;
    const first = (
        await submitProfileSession(app, me, id, { attempt: "first-send", text: "hello" })
    ).id;
    const delegated = (
        await startProfileSession(app, me, id, "delegate-start", { origin: "delegation" })
    ).id;
    const unknown = (await startProfileSession(app, me, id, "unknown-start")).id;

    await (await app.conversation(first)).waitForIdle(context);
    await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(SessionsDoc);

        items[String(unknown)]!.profileSession!.requestKey = `old:${me.id}:unknown-start`;
    }, context);
    const snapshot = app.sessionMeta(first)?.profileSession?.tools;

    await app.toolPolicies.save(me, id, { tools: ["write"], system: { chatSearch: true } });

    for (const chat of [plain, first, delegated, unknown]) {
        const live = chat === plain || chat === first;
        const offered = await toolNames(app, chat);
        const allowed = await app.toolPolicies.allows(chat, context);

        assert.equal(offered.includes("write"), live, `declarations in ${chat}`);
        assert.equal(offered.includes("read"), !live);
        assert.equal(allowed("write"), live);
        assert.equal(allowed("read"), false, "a revocation reaches chats that keep their list too");
        assert.ok(allowed("chat_search"));
        assert.ok(offered.includes("chat_search"));
    }

    assert.deepEqual(app.sessionMeta(first)?.profileSession?.tools, snapshot);
    await say(app, first, "try live write");
    assert.equal(readFileSync(liveWrite, "utf8"), "live tool result");
    rmSync(liveWrite);
    await app.toolPolicies.save(me, id, readOnly);
    // A provider can still answer an earlier request that offered write. Issue the call against stale declarations.
    await app.harness.commit(async (tx) => {
        (await tx.doc(AgentDoc, first)).tools = ["read", "write"];
    }, context);
    await say(app, first, "try live write");
    assert.match((await modelTexts(app, first)).join(" "), /write is off in this bot's tool list/);
    assert.equal(existsSync(liveWrite), false);
});

test("a saved host workspace applies only to later fresh chats", async (t) => {
    const app = await fixtureApp(join(root, "profile-workspace"));
    const file = modelFile("workspace-fixture", "tools: [read]");
    const firstRoot = mkdtempSync(join(root, "workspace first-"));
    const nextRoot = mkdtempSync(join(root, "workspace-next-"));
    const trailingSpaceRoot = `${work} `;

    mkdirSync(trailingSpaceRoot);

    t.after(async () => {
        await app.close();
        rmSync(file);
    });
    await app.bots.syncAgentFiles();
    const { conversationId: anchor } = app.bots.list().find(({ bot }) => bot.file === file)!;

    await withHttp(app, async (call) => {
        const choose = (workspacePath: string) => call(`bots/${anchor}`, { workspacePath });
        const later = (requestId: string) => call(`profile-sessions/${anchor}`, { requestId });

        assert.equal((await choose(firstRoot)).status, 200);
        const first = await start(call, anchor, "first-workspace");
        const profile = app.sessionMeta(anchor)?.bot;
        const ambiguousPaths = [`${trailingSpaceRoot}/`, trailingSpaceRoot];

        for (const [index, path] of ambiguousPaths.entries()) {
            const response = await choose(path);
            const saved = app.sessionMeta(anchor)?.bot;
            const afterEdit = await start(call, anchor, `after-ambiguous-edit-${index}`);

            assert.deepEqual(
                { status: response.status, saved: saved?.workspacePath, cwd: app.cwdOf(afterEdit) },
                { status: 400, saved: firstRoot, cwd: firstRoot },
                JSON.stringify(path),
            );
            assert.deepEqual(saved, profile);
            assert.match((await response.json()).error, /end in whitespace/);
        }

        assert.equal((await choose(nextRoot)).status, 200);
        const next = await start(call, anchor, "next-workspace");

        assert.equal(app.sessionMeta(anchor)?.cwd, work);
        assert.equal(app.cwdOf(anchor), work);
        assert.equal(app.cwdOf(first), firstRoot);
        assert.equal(app.cwdOf(next), nextRoot);
        rmSync(nextRoot, { recursive: true });
        assert.equal((await later("missing-workspace")).status, 404);
        assert.equal(await start(call, anchor, "next-workspace"), next);

        writeFileSync(file, `---\nnoidFolder: ${firstRoot}\n---\nChanged folder.`);
        assert.equal((await later("mismatched-markdown")).status, 409);
        assert.equal(
            Object.values(app.sessionCatalogue()).filter((row) => row.profileSession).length,
            4,
        );
    });
});

test("fresh sessions fork and resend without widening tools, and return into a private origin only", async (t) => {
    const app = await fixtureApp(join(root, "b3-fresh"));

    t.after(async () => app.close());
    await app.setTitleModel(owner(app), "faux/faux-2");
    const { conversationId: anchor } = await fileBot(app);

    await withHttp(app, async (call) => {
        const fresh = await start(call, anchor, "b3-fresh");

        await say(app, fresh, "Origin-only dialogue");
        await until(
            () => app.sessionMeta(fresh)?.title === "🟢 Verify The Fresh Session",
            "fresh bot's seeded title replaced",
        );
        const dialogue = await app.transcripts.allEntries(fresh, false);
        const entryId = dialogue.find(({ kind }) => kind === "assistant")!.id;
        const forked = await call(`c/${fresh}/fork`, { entryId });

        assert.equal(forked.status, 200);
        const { id: fork } = await forked.json();

        assert.ok(!(await toolNames(app, fork)).includes("write"));
        await say(app, fork, "Only the fork found this");
        const resent = await call(`c/${fresh}/resend`, {
            entryId: dialogue.find(({ kind }) => kind === "user")!.id,
        });

        assert.equal(resent.status, 200);
        const { id: retry } = await resent.json();

        await until(
            async () => (await modelTexts(app, retry)).join(" ").includes("Origin-only dialogue"),
            "the resend",
        );
        const guest = app.config.addUser("Guest", "guest", [String(fresh)]);

        await until(() => !app.isBusy(fork) && !app.isBusy(fresh), "fork and origin idle");
        assert.equal((await call(`c/${fork}/return`, {}, guest.token)).status, 404);
        assert.equal((await call(`c/${fork}/return`, {})).status, 409);
        app.config.removeUser(guest.user.id);
        assert.deepEqual(await (await call(`c/${fork}/return`, {})).json(), { id: fresh });
        assert.deepEqual(await (await call(`c/${fork}/return`, {})).json(), { id: fresh });
        const notes = (await app.transcripts.allEntries(fresh, true)).filter(
            ({ kind }) => kind === "note",
        );

        assert.equal(notes.length, 1);
        assert.match(JSON.stringify(notes[0]), /Only the fork found this/);
        assert.doesNotMatch(JSON.stringify(notes[0]), /Origin-only dialogue/);
        assert.equal(
            (await app.transcripts.allEntries(fresh, false)).filter(
                ({ kind }) => kind === "assistant",
            ).length,
            1,
        );
        const automatic = await app.commands.submit(
            fresh,
            owner(app),
            { text: "Automatic fixture", requestId: "b3-auto" },
            "fixture",
        );

        await (await app.harness.submission(automatic.submissionId, context))!.wait(context);
        const input = (await app.transcripts.allEntries(fresh, false)).find(
            (entry) => entry.kind === "user" && entry.text.includes("Automatic fixture"),
        );

        assert.ok(input);
        assert.equal((await call(`c/${fresh}/resend`, { entryId: input.id })).status, 403);
    });
});

test("fork and resend from fresh session history use its current folder", async (t) => {
    const app = await fixtureApp(join(root, "b3-moved"));
    const original = mkdtempSync(join(root, "before-"));
    const moved = mkdtempSync(join(root, "after-"));
    const user = owner(app);

    t.after(() => app.close());
    const { id: anchor } = await app.bots.create(user, {
        name: "Moving bot",
        kind: "host",
        folder: original,
    });
    const fresh = await withHttp(app, (call) => start(call, anchor, "b3-moved"));

    await say(app, fresh, "First question in the original folder");
    await say(app, fresh, "Second question in the original folder");
    const history = await app.transcripts.allEntries(fresh, false);
    const reply = history.find(({ kind }) => kind === "assistant")!;
    const message = history.findLast(({ kind }) => kind === "user")!;

    await app.commands.configure(fresh, user, { cwd: moved });
    const fork = await app.commands.fork(fresh, user, { entryId: reply.id });
    const resend = await app.commands.resend(fresh, user, { entryId: message.id });

    assert.equal(app.cwdOf(fork.id), moved, "the historical reply must not restore the old folder");
    assert.equal(app.cwdOf(resend.id), moved, "the resend must run in the current folder");
});

async function assertHiddenReservation(app: App, call: Call, id: ConversationId, guest: string) {
    assert.equal(app.canSee(owner(app), id), false);
    await assert.rejects(app.conversation(id), /not shared/);
    assert.equal(app.sessionCatalogue()[String(id)], undefined);
    assert.ok(!app.sessions().some((row) => row.id === Number(id)));

    for (const token of [app.config.ownerToken, guest]) {
        assert.equal((await call(`c/${id}/context?before=999999`, undefined, token)).status, 404);
        assert.equal(
            (await call(`c/${id}/submit`, { text: "Not yet", requestId: "ordinary" }, token))
                .status,
            404,
        );
    }
}

async function proveFirstReceipt(
    app: App,
    id: ConversationId,
    requestId: string,
    submissionId: number,
) {
    const native = await app.harness.commit((tx) => tx.submissionByRequest(id, requestId), context);

    assert.equal(native?.id, submissionId);
    assert.equal(native?.type, "input");
    await until(() => !app.isBusy(id), "first reply to settle");
    const page = await (await app.conversation(id)).entries({}, 100, undefined, context);

    assert.equal(page.items.filter(({ kind }) => kind === "pi.user").length, 1);
}

function afterReservation(app: App, changeFile: () => void) {
    // The first catalogue write from the request is the actual reservation commit.
    return app.harness.observeCommits({
        advance(publication) {
            if (
                publication.changes.some(
                    (change) =>
                        change.type === "document" &&
                        change.record.kind === SessionsDoc.definition.kind,
                )
            ) {
                changeFile();
            }
        },
        end() {},
    });
}

test("first-submit hides a reservation, reapplies corrected settings and recovers the native receipt", async (t) => {
    const inputs: string[] = [];
    const faux = scriptedModel((request) => {
        const { text } = lastText(request as never);

        inputs.push(text);

        return fauxAssistantMessage([fauxText("first answer")]);
    });
    const app = await openApp(faux, join(root, "profile-first"), undefined, { mainBot: true });
    const actor = owner(app);
    const label = "first-send-fixture";
    const good = "model: faux/faux-2\ntools: [read]";
    const corrupt = "model: faux/no-such-model";
    const file = modelFile(label, good);

    t.after(async () => {
        await app.close();
        rmSync(file);
    });
    await app.bots.syncAgentFiles();
    const { conversationId: anchor } = app.bots.list().find(({ bot }) => bot.file === file)!;
    const { id: other } = await app.bots.create(actor, {
        name: "Other",
        kind: "host",
        folder: work,
    });
    const guest = app.config.addUser("Guest", "guest");
    const body = { attempt: "first-fixture", text: "First exact input" };
    const submit = `profile-sessions/${anchor}/submit`;
    const docs = () => app.harness.snapshot(SessionsDoc, context);

    await withHttp(app, async (call) => {
        const hello = await call("me");

        assert.equal(hello.status, 200);
        assert.equal((await hello.json()).server.profileFirstSubmit, true);
        await rejectFirst(await call(submit, { ...body, text: "  " }), 400);
        await rejectFirst(await call(submit, body, guest.token), 403);
        modelFile(label, corrupt);
        await rejectFirst(await call(submit, body), 409, /no-such-model/);
        assert.deepEqual((await docs())?.pendingProfileSessions, undefined);
        modelFile(label, good);

        const observer = afterReservation(app, () => modelFile(label, corrupt));

        try {
            await rejectFirst(await call(submit, body), 409, /no-such-model/);
        } finally {
            observer.detach();
        }

        const [held] = Object.values((await docs())!.pendingProfileSessions!);
        const reserved = held!.id as unknown as ConversationId;

        assert.ok(await app.harness.conversation(reserved, context));
        const requestId = `u:${actor.id}:first:${body.attempt}`;

        assert.equal(
            await app.harness.commit((tx) => tx.submissionByRequest(reserved, requestId), context),
            undefined,
        );
        await assertHiddenReservation(app, call, reserved, guest.token);
        await rejectFirst(await call(`profile-sessions/${other}/submit`, body), 409);
        modelFile(label, "model: faux/faux-1\ntools: [read, write]", "Corrected setup.");
        const admitted = await call(submit, body);
        const receipt = await admitted.json();

        assert.equal(admitted.status, 200, JSON.stringify(receipt));
        assert.equal(receipt.id, Number(reserved));
        assert.equal(receipt.requestId, requestId);
        assert.equal(app.sessionMeta(reserved)?.profileSession?.anchor, Number(anchor));
        const agent = await app.agentState(reserved);

        assert.equal(agent?.instructions, "Corrected setup.");
        assert.equal(app.modelIdOf(reserved), "faux-1");
        assert.ok(Array.isArray(agent?.tools) && agent.tools.includes("write"));
        assert.deepEqual((await docs())?.pendingProfileSessions, {});

        modelFile(label, corrupt);
        const retry = await call(submit, body);

        assert.equal(retry.status, 200);
        assert.deepEqual(await retry.json(), receipt);
        await rejectFirst(await call(`profile-sessions/${other}/submit`, body), 409);
        await rejectFirst(await call(submit, { ...body, text: "Different input" }), 409);
        await rejectFirst(await call(submit, body, guest.token), 403);
        await proveFirstReceipt(app, reserved, receipt.requestId, receipt.submissionId);
        assert.deepEqual(inputs, [`[from: ${actor.name}] ${body.text}`]);

        await app.bots.setRetired(actor, anchor, true);
        await rejectFirst(await call(submit, { ...body, attempt: "after-retirement" }), 404);
    });
});

test("only the owner can see or start a profile chat; generic bot tools cannot address it", async (t) => {
    const app = await fixtureApp(join(root, "visibility-data"));

    t.after(async () => app.close());
    const main = app.bots.list().find(({ bot }) => bot.main)!.conversationId;

    await withHttp(app, async (call) => {
        const fresh = await start(call, main, "visible-only-to-owner");
        const guest = app.config.addUser("Guest", "guest");
        const scoped = app.config.addUser("Scoped", "guest", [String(fresh)]);

        const delegated = startProfileSession(app, owner(app), main, "no-delegation", {
            origin: "delegation",
        });

        await assert.rejects(delegated, { status: 404 });
        const body = { attempt: "first-om", text: "One fresh Om message" };
        const send = () => submitProfileSession(app, owner(app), main, body);
        const first = await send();

        assert.deepEqual(await send(), first);
        await proveFirstReceipt(app, first.id, first.requestId, first.submissionId);
        await app.toolPolicies.save(owner(app), main, readOnly);

        for (const chat of [fresh, first.id]) {
            const allowed = await app.toolPolicies.allows(chat, context);

            assert.equal(app.bots.of(chat)?.id, app.bots.of(main)?.id);
            assert.ok(allowed("read"));
            assert.equal(allowed("write"), false);
        }

        assert.equal((await call(`c/${fresh}/context?before=999999`)).status, 200);
        assert.equal((await call(`bots/${fresh}/rules`)).status, 404);

        for (const { token } of [guest, scoped]) {
            assert.equal(
                (
                    await call(
                        `profile-sessions/${main}`,
                        { requestId: "visible-only-to-owner" },
                        token,
                    )
                ).status,
                403,
            );
            assert.equal(
                (await call(`c/${fresh}/context?before=999999`, undefined, token)).status,
                404,
            );
            const list = await (await call("sessions", undefined, token)).json();

            assert.ok(!list.some((row: { id: number }) => row.id === Number(fresh)));
        }

        await assert.rejects(app.sessionTools.read(main, Number(fresh)), /use bot_delegate send/);
        await assert.rejects(
            app.sessionTools.send(main, Number(fresh), "not here", false, "none"),
            /use bot_delegate send/,
        );

        await say(app, fresh, "start here");
        const { session: child } = await app.linkedSessions.start(
            fresh,
            { message: "linked" },
            "policy-shape",
        );

        await app.harness.commit(async (tx) => {
            (await tx.doc(SessionsDoc)).items[String(fresh)]!.profileSession!.tools = {};
        }, context);

        for (const chat of [fresh, child]) {
            assert.equal(
                (await call(`c/${chat}/context?before=999999`)).status,
                404,
                `incomplete policy for ${chat}`,
            );
            assert.ok((await app.toolPolicies.check(chat, "write", context))?.block);
        }
    });
});

test("Main cannot list or deny a fresh chat’s pending approval", async (t) => {
    const app = await fixtureApp(join(root, "fresh-approval-visibility"));

    t.after(() => app.close());
    const { id } = await app.bots.create(owner(app), { name: "Work", kind: "host", folder: work });
    const main = app.bots.list().find(({ bot }) => bot.main)!.conversationId;

    await app.commands.configure(main, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    const fresh = await withHttp(app, (call) => start(call, id, "work-approval"));
    const ask = {
        id: "noid:every:payment-fixture",
        conversationId: fresh,
        taskId: 1 as never,
        tool: "browser",
        subject: "Fixture purchase",
        reason: "completes a payment",
        createdAt: Date.now(),
    };
    const pending = app.approvals.request(ask, context);

    try {
        await say(app, main, "list pending");
        await say(app, main, `deny pending ${ask!.id}`);
        const transcript = (await modelTexts(app, main)).join(" ");

        assert.match(transcript, /Nothing waits for approval/);
        assert.ok(!transcript.includes(ask!.subject));
        assert.match(transcript, /is not waiting anymore/);
        assert.equal(await app.answerApproval(ask!.id, false, owner(app)), true);
    } finally {
        await app.answerApproval(ask!.id, false, owner(app));
        await pending;
    }
});

test(
    "Bot sheet reloads the original; /reload reloads a separate chat at phone size",
    {
        skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
    },
    async () => {
        const app = await fixtureApp(join(root, "browser-data"));
        const chrome = new Browsers({
            dataDir: mkdtempSync(join(root, "browser-")),
            load: async () => undefined,
            save: () => {},
        });

        try {
            const path = modelFile("Browser bot", "model: faux/faux-2\nthinking: high");

            await app.bots.syncAgentFiles();
            const { conversationId: id, bot } = app.bots
                .list()
                .find(({ bot }) => bot.file === path)!;

            await app.commands.configure(id, owner(app), {
                model: { provider: "faux", modelId: "faux-1" },
            });
            await withHttp(app, async (call, base) => {
                const page = await chrome.open(1);

                await page.setViewport(VIEWPORTS.mobile);
                await page.navigate(
                    `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`,
                );
                await page.navigate(`${base}/s/${id}`);
                const tap = (find: string, what: string) =>
                    until(
                        async () =>
                            JSON.parse(
                                await page.evaluate(`
                const button = ${find};
                if (button) button.click();
                return JSON.stringify(Boolean(button));
            `),
                            ),
                        what,
                    );

                await tap(
                    `document.querySelector('button[aria-label="Edit Browser bot"]')`,
                    "the edit bot button",
                );

                if (!pickerSave.skip) {
                    await checkFileModelPicker(page, path);
                    assert.equal((await app.agentState(id))?.model?.modelId, "faux-1");
                    await tap(
                        `document.querySelector('button[aria-label="Edit Browser bot"]')`,
                        "reopen the edit bot sheet",
                    );
                }

                await tap(`document.querySelector('#bot-tab-manage')`, "the Manage tab");
                await tap(
                    `Array.from(document.querySelectorAll('.bot-sheet button')).find((button) => button.textContent.trim() === 'Apply file to this chat')`,
                    "the single reload button",
                );
                await until(
                    async () => (await app.agentState(id))?.model?.modelId === "faux-2",
                    "the original followed its file",
                );
                const created = await call(`profile-sessions/${Number(id)}`, {
                    requestId: "browser-fresh-1",
                });

                assert.equal(created.status, 200);
                const fresh = (await created.json()) as { id?: number; conversationId?: number };
                const freshId = fresh.id ?? fresh.conversationId;

                assert.equal(typeof freshId, "number");
                await page.navigate(`${base}/s/${freshId}`);
                await until(async () => {
                    const current = app
                        .sessions(owner(app))
                        .find((row) => row.profileId === bot.id);

                    return (
                        current !== undefined &&
                        JSON.parse(
                            await page.evaluate(`
                    const { store } = await import('/sessions/stream/store.js');
                    return JSON.stringify(location.pathname === '/s/${current.id}' && store.state.view.conversation?.id === ${current.id} && document.querySelector('.model-chip .model-name')?.textContent === 'faux-2');
                `),
                        )
                    );
                }, "the new chat loaded in its own route");

                await checkReloadCommand(page, tap);
                assert.equal((await app.agentState(id))?.model?.modelId, "faux-2");
                await checkRetirementConfirmation(app, id, page, base, tap);
            });
        } finally {
            rmSync(join(home, ".agents", "agents", "Browser bot.md"), { force: true });
            await chrome.closeAll({ final: true });
            await app.close();
        }
    },
);

async function checkFileModelPicker(page: BrowserPage, path: string) {
    const pill = '[data-part="bot-model"] .bot-thinking-pill';

    assert.ok(await page.waitFor({ selector: `${pill}:enabled` }));
    // The enabled pill can still be sliding up when Chromium measures the tap coordinates.
    await page.evaluate(`
        const sheet = document.querySelector('.bot-sheet');
        await Promise.all(sheet.getAnimations().map(animation => animation.finished));
    `);
    await page.click({ selector: pill });
    const selector = '[data-part="thinking-effort-panel"] button[aria-label="medium"]';

    assert.ok(await page.waitFor({ selector: `${selector}:enabled` }));
    await page.click({ selector });
    assert.ok(await page.waitFor({ selector: `${selector}[aria-checked="true"]` }));
    await page.click({ selector: ".bot-sheet-footer button.primary" });
    assert.ok(await page.waitFor({ text: "Saved." }));
    await until(
        async () =>
            (await page.evaluate(`document.querySelector('.bot-sheet') === null`)) === "true",
        "bot sheet closed after model Save",
    );
    assert.match(readFileSync(path, "utf8"), /^nadi: \{ thinking: medium \}$/m);
}

async function checkReloadCommand(
    page: BrowserPage,
    tap: (find: string, what: string) => Promise<void>,
) {
    modelFile("Browser bot", "model: faux/faux-1");
    await page.evaluate(`document.querySelector('.composer textarea').focus()`);
    await page.type(undefined, "/reload");
    await tap(
        `document.querySelector('.composer button[aria-label="Send"]:enabled')`,
        "send /reload",
    );
    await until(
        async () =>
            (await page.evaluate(
                `document.querySelector('.model-chip .model-name')?.textContent`,
            )) === "faux-1",
        "the fresh chat adopted the new model",
    );
}

async function checkRetirementConfirmation(
    app: App,
    id: ConversationId,
    page: BrowserPage,
    base: string,
    tap: (find: string, what: string) => Promise<void>,
) {
    await page.navigate(`${base}/s/${id}`);
    await tap(
        `document.querySelector('button[aria-label="Edit Browser bot"]')`,
        "edit the original bot",
    );
    await tap(`document.querySelector('#bot-tab-manage')`, "the Manage tab");
    await tap(
        `Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim() === 'Retire Browser bot')`,
        "Retire Browser bot",
    );
    assert.ok(await page.waitFor({ text: "Retire Browser bot?" }));
    const confirmation = `[...document.querySelectorAll('.bot-sheet fieldset')].find(
        (field) => field.querySelector('legend')?.textContent.trim() === 'Retire Browser bot?')`;

    assert.match(
        await page.evaluate(`${confirmation}?.textContent ?? ''`),
        /incoming bot mail.*group rounds.*new delegations/,
    );
    assert.notEqual(app.sessionMeta(id)?.archived, true, "the confirmation has not retired it yet");
    const screenshot = process.env.NADI_S2B_SCREENSHOT;

    if (screenshot) {
        await page.evaluate(`
            const sheet = document.querySelector('.bot-sheet');
            const animations = [...sheet.parentElement.getAnimations(), ...sheet.getAnimations()];
            await Promise.all(animations.map(animation => animation.finished));
            (${confirmation}).scrollIntoView({ block: 'end', behavior: 'instant' });
        `);
        const { data, width, height } = await page.screenshot();

        assert.deepEqual([width, height], [390, 844]);
        writeFileSync(screenshot, Buffer.from(data, "base64"));
    }

    await tap(
        `Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim() === 'Confirm retirement')`,
        "confirm retirement",
    );
    await until(() => app.sessionMeta(id)?.archived === true, "the original bot is retired");
}

test("submitProfileSession applies a draft model override and rejects malformed model input", async (t) => {
    const app = await fixtureApp(join(root, "draft-model-override"));

    t.after(() => app.close());
    const { id: anchor } = await app.bots.create(owner(app), {
        name: "DraftModelBot",
        kind: "host",
        folder: work,
    });

    await assert.rejects(
        submitProfileSession(app, owner(app), anchor, {
            attempt: "bad-model",
            text: "hello",
            model: { provider: "", modelId: "x" },
        }),
        /model provider and modelId/,
    );
    const { id } = await submitProfileSession(app, owner(app), anchor, {
        attempt: "good-model",
        text: "hello with picked model",
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });

    const state = await app.agentState(id);

    assert.equal(state?.model?.provider, "faux");
    assert.equal(state?.model?.modelId, "faux-1");
    assert.equal(app.sessionMeta(id)?.modelSource, "override");
});
