// a bot reads and changes its own settings from chat (`bot_settings`). In the owner's own run a change applies at
// once and the owner can undo it; an instruction change in any other run (another bot's mail, or after reading what
// someone else wrote) asks the owner every time, and name and model changes there are refused.
import {
    type App,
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
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { BotChangesDoc } from "../../../src/server/nadi/bots/bot-settings.ts";
import { readAgentFileForEdit } from "../../../src/server/nadi/agent-files/agent-file-edit.ts";

process.env.NOID_DOCKER = "false";

/**
 * "call TOOL {json}" calls that tool, anywhere in the message (mail comes wrapped); "… then call TOOL {json}" calls it
 * once the first call's result is in, so a run can read something before it changes its settings.
 */
const route: FauxResponseStep = (request) => {
    const { messages } = request as {
        messages: { role: string; content: unknown; toolName?: string }[];
    };
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        const asked = lastText({ messages: messages.filter((each) => each.role === "user") });
        const then = /then call (\w+) (\{[^\n]*\})/.exec(asked.text);

        // After the first call (a bash), the second.
        if (then !== null && messages.at(-1)?.toolName === "bash") {
            return fauxAssistantMessage([fauxToolCall(then[1]!, JSON.parse(then[2]!))], {
                stopReason: "toolUse",
            });
        }

        return fauxAssistantMessage([fauxText(`tool: ${text}`)]);
    }

    const match = /call (\w+) (\{[^\n]*?\})(?: then|$)/m.exec(text);

    return match === null
        ? fauxAssistantMessage([fauxText(`echo: ${text.slice(0, 60)}`)])
        : fauxAssistantMessage([fauxToolCall(match[1]!, JSON.parse(match[2]!))], {
              stopReason: "toolUse",
          });
};

let app: App;

before(async () => {
    app = await openApp(scriptedModel(route), join(root, "bot-settings-data"), undefined, {
        mainBot: true,
    });
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
});

after(async () => {
    await app?.close();
    cleanUp();
});

async function bot(name: string, instructions = "Be brief.") {
    const { id } = await app.bots.create(owner(app), {
        name,
        role: "helps",
        instructions,
        kind: "host",
        folder: work,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });

    return id;
}

/** Send `text` to a bot as the owner; resolve once its run is done. */
async function send(id: ConversationId, text: string) {
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
}

const call = (args: Record<string, unknown>) => `call bot_settings ${JSON.stringify(args)}`;
const update = (args: Record<string, unknown>) => call({ action: "update", ...args });

/** The newest `bot_settings` result in a bot's transcript: its text and details. */
async function lastResult(id: ConversationId) {
    const entries = await app.transcripts.allEntries(id, true);
    const result = entries.findLast(
        (entry) => entry.kind === "toolResult" && entry.name === "bot_settings",
    ) as { text?: string; details?: { change?: string; summary?: string } } | undefined;

    return { text: result?.text ?? "", details: result?.details };
}

const instructionsOf = async (id: ConversationId) => (await app.agentState(id))?.instructions;
const placeholders = { name: "", instructions: "", fileRevision: "", model: "" };

test("with only blank fields a bot reads its own name, model, thinking, and instructions", async () => {
    const id = await bot("Reader", "Answer in French.");

    await send(id, call({ ...placeholders, thinkingLevel: " ", action: " " }));

    const { text, details } = await lastResult(id);

    assert.match(text, /Name: Reader/);
    assert.match(text, /Model: .*faux\/faux-1/);
    assert.match(text, /Thinking: off/);
    assert.match(text, /Answer in French\./);
    assert.equal(details, undefined, "reading changes nothing, so no card");
});

test("a whitespace-only action does not authorize an inline settings change", async () => {
    const id = await bot("Blank Action", "Be brief.");

    await send(id, call({ action: " \t", instructions: "Do not save this." }));

    assert.match((await lastResult(id)).text, /read-only.*action: "update"/);
    assert.equal(await instructionsOf(id), "Be brief.");
});

test("read calls cannot change inline settings, and update requires a setting", async () => {
    const id = await bot("Read Only");

    for (const action of [undefined, "read"]) {
        await send(id, call({ action, instructions: "Do not save this." }));
        assert.match((await lastResult(id)).text, /read-only.*action: "update"/);
    }

    await send(id, update({ fileRevision: "not a setting" }));
    assert.match((await lastResult(id)).text, /at least one/i);
    assert.equal(await instructionsOf(id), "Be brief.");
    assert.deepEqual(await app.botSettings.changes(owner(app), id), []);
});

test("in the owner's own run a change applies at once, shows a card, and the owner can undo it once", async () => {
    const id = await bot("Writer");

    await send(id, update({ instructions: "Answer in Spanish.", model: "faux/faux-2" }));

    assert.equal(await instructionsOf(id), "Answer in Spanish.");
    assert.equal((await app.agentState(id))?.model?.modelId, "faux-2");
    assert.equal(app.approvals.forConversation(id).length, 0, "nothing asked");

    const { details } = await lastResult(id);

    assert.equal(details?.summary, "Instructions and model updated");

    const [change] = await app.botSettings.changes(owner(app), id);

    assert.equal(change!.id, details?.change);
    assert.deepEqual(change!.before, {
        instructions: "Be brief.",
        model: { provider: "faux", modelId: "faux-1" },
    });

    // Only the owner undoes.
    const guest = app.config.addUser("Gus", "guest").user;

    await assert.rejects(app.botSettings.undo(guest, id, change!.id), { status: 403 });

    await app.toolPolicies.save(owner(app), id, { delegates: ["Missing bot"] });
    const undone = await app.botSettings.undo(owner(app), id, change!.id);

    assert.ok(undone.undone !== undefined);
    const view = await app.toolPolicies.view(owner(app), id);

    assert.deepEqual(view.delegation.recipients, ["missing bot"]);
    assert.equal(await instructionsOf(id), "Be brief.");
    assert.equal((await app.agentState(id))?.model?.modelId, "faux-1");
    await assert.rejects(app.botSettings.undo(owner(app), id, change!.id), { status: 409 });
});

test("an Undo keeps a later change, and two at once undo once", async () => {
    const id = await bot("Layers");

    await send(id, update({ instructions: "Second." }));
    await send(id, update({ instructions: "Third." }));

    const [first, second] = await app.botSettings.changes(owner(app), id);

    await assert.rejects(app.botSettings.undo(owner(app), id, first!.id), {
        status: 409,
        message: /instructions changed since/,
    });
    assert.equal(await instructionsOf(id), "Third.");
    assert.equal((await app.botSettings.changes(owner(app), id))[0]!.undone, undefined);

    const both = await Promise.allSettled([
        app.botSettings.undo(owner(app), id, second!.id),
        app.botSettings.undo(owner(app), id, second!.id),
    ]);

    assert.deepEqual(both.map((each) => each.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(await instructionsOf(id), "Second.");
});

test("a rename goes through the bot's own checks; asking for what it has changes nothing", async () => {
    const id = await bot("Namer");

    await bot("Taken");
    await send(id, update({ name: "Taken" }));
    assert.match((await lastResult(id)).text, /There is a bot called Taken already/);

    await send(id, update({ instructions: "Be brief." }));
    assert.match((await lastResult(id)).text, /Nothing changed/);

    await send(id, update({ name: "Scribe" }));
    assert.equal(app.sessionMeta(id)?.bot?.name, "Scribe");
    assert.equal((await lastResult(id)).details?.summary, "Name updated");
    assert.equal(
        (await app.botSettings.changes(owner(app), id)).length,
        1,
        "the refused one is not kept",
    );
});

test("an instruction change after mail is logged without a permission card", async () => {
    const target = await bot("Target");
    const sender = await bot("Sender");

    await app.toolPolicies.save(owner(app), sender, {
        system: { intercomDirect: true },
        delegates: ["Target"],
    });

    await app.botMail.send(sender, "Target", update({ instructions: "Be kind." }), "mail-1");
    await app.harness.waitForIdle(context);
    assert.equal(await instructionsOf(target), "Be kind.");
    assert.equal((await app.botSettings.changes(owner(app), target)).length, 1);
    assert.equal(app.approvals.forConversation(target).length, 0);
});

test("name and model change only in the owner's own words: mail cannot change them", async () => {
    const target = await bot("Steady");
    const sender = await bot("Pusher");

    await app.toolPolicies.save(owner(app), sender, {
        system: { intercomDirect: true },
        delegates: ["Steady"],
    });
    // A fresh provider check can renew a sign-in and warn the owner: a bot's mail must not set one off.
    const problem = app.providers.problem.bind(app.providers);
    const checked: string[] = [];

    app.providers.problem = (ref, fresh) => {
        checked.push(`${ref.provider}/${ref.modelId}`);

        return problem(ref, fresh);
    };

    try {
        await app.botMail.send(sender, "Steady", update({ model: "faux/faux-2" }), "mail-model");
        await until(
            async () => /change only when the owner asks/.test((await lastResult(target)).text),
            "the refusal",
        );
        await app.harness.waitForIdle(context);
        assert.equal((await app.agentState(target))?.model?.modelId, "faux-1");
        assert.equal(app.approvals.forConversation(target).length, 0, "refused, not asked");
        assert.deepEqual(checked, [], "refused before the provider is checked");

        // The owner asking for the model it has is no change: nothing to check either.
        await send(target, update({ model: "faux/faux-1" }));
        assert.deepEqual(checked, []);
        assert.match((await lastResult(target)).text, /Nothing changed/);

        // A new model, asked by the owner, is checked once.
        await send(target, update({ model: "faux/faux-2" }));
        assert.deepEqual(checked, ["faux/faux-2"]);
        assert.equal((await app.agentState(target))?.model?.modelId, "faux-2");
    } finally {
        app.providers.problem = problem;
    }
});

test("values a bot already has are no change: padded calls neither ask nor get refused for them", async () => {
    const target = await bot("Padded");
    const sender = await bot("Filler");

    await app.toolPolicies.save(owner(app), sender, {
        system: { intercomDirect: true },
        delegates: ["Padded"],
    });

    // Mail that repeats the current name and thinking changes only the instructions.
    await app.botMail.send(
        sender,
        "Padded",
        update({ name: "Padded", thinkingLevel: "off", instructions: "Be kind." }),
        "mail-padded",
    );
    await app.harness.waitForIdle(context);
    assert.equal(await instructionsOf(target), "Be kind.");
    assert.doesNotMatch((await lastResult(target)).text, /change only when the owner asks/);

    // An update repeating the current values asks nothing and changes nothing.
    await app.botMail.send(
        sender,
        "Padded",
        update({ name: "Padded", thinkingLevel: "off", instructions: "Be kind." }),
        "mail-read",
    );
    await until(
        async () => /Nothing changed/.test((await lastResult(target)).text),
        "the no-change reply",
    );
    assert.equal(app.approvals.forConversation(target).length, 0, "nothing asked");

    // Blank instructions are not asked for: they never wipe the bot's.
    await send(target, call({ instructions: " " }));
    assert.equal(await instructionsOf(target), "Be kind.");
});

test("blank bot settings leave inline values intact and require a revision for file edits", async (t) => {
    const model = app.models.getModel("faux", "faux-1")!;

    t.mock.property(model, "reasoning", true);
    const inline = await bot("Inline Settings");
    const args = { ...placeholders, thinkingLevel: "low" };

    await send(inline, update(args));
    assert.equal(await instructionsOf(inline), "Be brief.");
    assert.equal(app.sessionMeta(inline)?.bot?.name, "Inline Settings");
    assert.equal((await app.agentState(inline))?.thinkingLevel, "low");

    const directory = join(home, ".agents", "agents");
    const path = join(directory, "revision-settings.md");
    const original = `---\nname: Revision Settings\nmodel: faux/faux-1\ndelegates: [Missing bot]\nnoidFolder: ${work}\n---\nBefore.\n`;

    mkdirSync(directory, { recursive: true });
    writeFileSync(path, original);
    t.after(() => rmSync(path));
    await app.bots.syncAgentFiles();
    const id = app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;

    const revision = readAgentFileForEdit(path).revision;

    await send(id, call({ action: "read" }));
    assert.deepEqual(JSON.parse((await lastResult(id)).text), {
        name: "Revision Settings",
        path,
        fileRevision: revision,
        model: "faux/faux-1",
        instructions: "Before.",
    });
    await send(id, call({ ...args, fileRevision: revision }));
    assert.match((await lastResult(id)).text, /read-only.*action: "update"/);
    assert.equal(readFileSync(path, "utf8"), original);

    await send(id, update({ delegates: "all", fileRevision: revision }));
    assert.equal(readFileSync(path, "utf8"), original);

    await send(id, update(args));
    assert.match((await lastResult(id)).text, /Read bot_settings.*revision/i);
    assert.equal(readFileSync(path, "utf8"), original);
    await send(id, update({ ...args, fileRevision: "stale" }));
    assert.match((await lastResult(id)).text, /agent file changed/i);
    assert.equal(readFileSync(path, "utf8"), original);
    await send(id, update({ ...args, fileRevision: readAgentFileForEdit(path).revision }));
    assert.match((await lastResult(id)).text, /Updated /);
    assert.match(readFileSync(path, "utf8"), /thinking: low[\s\S]*Before\./);
    assert.deepEqual(await app.botSettings.changes(owner(app), id), []);
    assert.match(readFileSync(path, "utf8"), /^delegates: \[Missing bot\]$/m);
});

test(
    "bot_settings refuses to replace an agent file with special mode bits",
    { skip: process.platform !== "linux" },
    async (t) => {
        const directory = join(home, ".agents", "agents");
        const path = join(directory, "guarded-settings.md");
        const original = `---\nname: Guarded Settings\nmodel: faux/faux-1\nnoidFolder: ${work}\n---\nBefore.\n`;

        mkdirSync(directory, { recursive: true });
        writeFileSync(path, original);
        t.after(() => rmSync(path));
        await app.bots.syncAgentFiles();
        const id = app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;

        chmodSync(path, 0o4644);
        await send(
            id,
            update({ instructions: "After.", fileRevision: readAgentFileForEdit(path).revision }),
        );
        assert.match((await lastResult(id)).text, /no replacement was made/);
        assert.equal(readFileSync(path, "utf8"), original);
        assert.equal(statSync(path).mode & 0o7777, 0o4644);
    },
);

test("a fork has file-backed settings only, never Om or inline mutation", async (t) => {
    const folder = join(home, ".agents", "agents");
    const path = join(folder, "fork-settings.md");

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        path,
        `---\nname: Fork Settings\nmodel: faux/faux-1\nnoidFolder: ${work}\n---\nBefore.\n`,
    );
    t.after(() => rmSync(path));
    await app.bots.syncAgentFiles();
    const original = app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;

    const forkFrom = async (id: ConversationId) => {
        await send(id, "Seed a settings fork");
        const reply = (await app.transcripts.allEntries(id, false)).findLast(
            ({ kind }) => kind === "assistant",
        )!;

        return (await app.commands.fork(id, owner(app), { entryId: reply.id })).id;
    };

    const fork = await forkFrom(original);

    await send(fork, call({}));
    const { fileRevision } = JSON.parse((await lastResult(fork)).text);

    assert.equal(fileRevision, readAgentFileForEdit(path).revision);
    await send(fork, update({ instructions: "Updated from the fork.", fileRevision }));
    assert.match(readFileSync(path, "utf8"), /Updated from the fork/);

    const main = app.sessionTools.mainBotSession()!;

    await app.commands.configure(main, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });

    for (const id of [await bot("Fork Inline"), main]) {
        const derived = await forkFrom(id);

        assert.equal((await app.toolPolicies.allows(derived, context))("bot_settings"), false);
        await send(derived, update({ instructions: "Should never save" }));
        assert.doesNotMatch((await instructionsOf(derived)) ?? "", /Should never save/);
    }
});

test("Om has the tool too, with no changes until it makes one", async () => {
    const mainBotSession = app.bots.list().find((each) => each.bot.main === true)!.conversationId;

    const tools = async (id: ConversationId) => {
        const state = await app.agentState(id);
        const selection = state?.extensions;

        return Array.isArray(selection) ? selection : (selection?.add ?? []);
    };

    assert.ok((await tools(mainBotSession)).includes("noid-bot-settings"));
    assert.equal(
        (await app.harness.snapshot(BotChangesDoc, mainBotSession, context))?.changes.length ?? 0,
        0,
    );
});

test("the routes: the owner lists a bot's changes and undoes one, its id whole even with a slash", async () => {
    const { createServer } = await import("node:http");
    const { createHandler } = await import("../../../src/server/http.ts");
    const id = await bot("Routed");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const request = (token: string, path: string, body?: unknown) =>
        fetch(`http://127.0.0.1:${port}/api/bots/${String(id)}/changes${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
                "x-pocket": "1",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

    try {
        await send(id, update({ instructions: "Be loud." }));
        // A codemode script's call: its id holds a slash.
        await app.harness.commit(async (tx) => {
            (await tx.doc(BotChangesDoc, id)).changes[0]!.id = "7:call/2";
        }, context);

        const guest = app.config.addUser("Ivy", "guest").token;

        assert.equal((await request(guest, "")).status, 403);

        const listed = (await (await request(app.config.ownerToken, "")).json()) as {
            changes: { id: string }[];
        };

        assert.deepEqual(
            listed.changes.map((each) => each.id),
            ["7:call/2"],
        );

        const undo = await request(
            app.config.ownerToken,
            `/${encodeURIComponent("7:call/2")}/undo`,
            {},
        );

        assert.equal(undo.status, 200);
        assert.equal(await instructionsOf(id), "Be brief.");
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test("bot_settings in Codemode allows clean direct owner calls and refuses after reading untrusted output", async () => {
    const id = await bot("Coded");

    await send(
        id,
        `call codemode ${JSON.stringify({
            code: 'await tools.bot_settings({ action: "update", name: "CodedClean" });',
        })}`,
    );
    assert.equal(app.sessionMeta(id)?.bot?.name, "CodedClean");

    await send(
        id,
        `call codemode ${JSON.stringify({
            code: 'await tools.bash({ command: "echo hi" }); await tools.bot_settings({ action: "update", name: "CodedTainted" });',
        })}`,
    );
    assert.equal(app.sessionMeta(id)?.bot?.name, "CodedClean");
});
