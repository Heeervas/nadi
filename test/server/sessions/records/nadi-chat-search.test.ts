// A bot searches the calling conversation, never another transcript or the group document.
import {
    cleanUp,
    context,
    lastText,
    modelTexts,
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
import { writeFileSync } from "node:fs";
import {
    fauxAssistantMessage,
    fauxText,
    fauxThinking,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { join } from "node:path";
import { after, test } from "node:test";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { SubagentsDoc } from "../../../../src/server/storage/docs.ts";
import {
    COLD_RESUME_ENTRY,
    NOTE_ENTRY,
} from "../../../../src/server/sessions/records/entry-format.ts";
import { GroupsDoc } from "../../../../src/server/nadi/bots/coordination/groups.ts";

const file = join(work, "args-only.md");
const answer = "**Kept**\n\n# Notes";
let pending: Parameters<typeof fauxToolCall>[1] = {};
let offered: string[] = [];
let now = Date.now();
let coldPrompt = "";
const model = scriptedModel(
    (request) => {
        const { role, text } = lastText(request as never);

        if (role === "user" && (text === "make call" || text.includes("group recall now"))) {
            offered = getCurrentTools(request.messages).map(({ name }) => name);
            coldPrompt = String(request.messages.find(({ role }) => role === "user")?.content);

            return fauxAssistantMessage([fauxToolCall("chat_search", pending)], {
                stopReason: "toolUse",
            });
        }

        if (role === "user" && (text === "start helper" || text === "resume helper")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("team", {
                        ...(text === "start helper"
                            ? { action: "start", mode: "quick", name: "helper" }
                            : { action: "send", to: "helper", steer: false }),
                        message:
                            text === "start helper" ? "child recall marker" : "resume assignment",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        if (role === "user" && text === "load fixture") {
            return fauxAssistantMessage(
                [fauxThinking("private-thought"), fauxToolCall("read", { path: file })],
                { stopReason: "toolUse" },
            );
        }

        if (role === "user" && text.startsWith("Correction:")) {
            return fauxAssistantMessage([fauxText(answer)]);
        }

        // Only the original legacy test expects an echo.
        return fauxAssistantMessage([
            fauxText(text.includes("zebra-quartz") ? "echo: " + text : "Noted."),
        ]);
    },
    { pace: false },
);
const dataDir = join(root, "chat-search-data");
let app = await fixture();

async function fixture() {
    const opened = await openApp(model, dataDir, () => now);

    opened.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 50 } });

    return opened;
}

after(async () => {
    await app.close();
    cleanUp();
});

async function bot(name: string): Promise<{ id: ConversationId; botId: string }> {
    const { id } = await app.bots.create(owner(app), { name, kind: "host", folder: work });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });

    return { id, botId: app.bots.list().find((each) => each.conversationId === id)!.bot.id };
}

test("a bot finds its own chat but not legacy group documents or other conversations", async () => {
    const ada = await bot("Ada");
    const bea = await bot("Bea");
    const cy = await bot("Cy");
    const session = await newSession(app);

    await say(app, ada.id, "Keep the zebra-quartz plan for Friday.");
    await say(app, session, "zebra-quartz in a plain session");
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(GroupsDoc);
        const message = (id: string, from: string, name: string, text: string, at: number) => ({
            id,
            from,
            name,
            text,
            at,
        });

        doc.groups.ours = {
            id: "ours",
            name: "Ours",
            members: [ada.botId, bea.botId],
            messages: [message("m1", bea.botId, "Bea", "The zebra-quartz plan moved.", 2)],
            createdAt: 1,
        };
        doc.groups.theirs = {
            id: "theirs",
            name: "Theirs",
            members: [bea.botId, cy.botId],
            messages: [message("m2", cy.botId, "Cy", "A secret zebra-quartz note.", 3)],
            createdAt: 1,
        };
    }, context);

    const found = await app.chatSearch.search(ada.id, "Zebra-Quartz plan");

    assert.deepEqual(
        found.map((match) => [match.where, match.who]).sort(),
        [
            ["your chat", "the owner"],
            // The scripted model echoes what it is told.
            ["your chat", "you"],
        ].sort(),
    );
    assert.ok(found.every((match) => !match.text.includes("secret")));
    assert.equal((await app.chatSearch.search(ada.id, "zebra-quartz nothing-like-it")).length, 0);

    // The schema still explains how to retrieve the original.
    const agentTools = async (id: ConversationId) =>
        (await (await app.conversation(id)).agent(context)).tools;
    const adaTools = await agentTools(ada.id);
    const chatSearchTool = adaTools.find((tool) => tool.name === "chat_search");

    assert.ok(chatSearchTool !== undefined);
    assert.match(chatSearchTool.description, /before compaction.*rather than guessing/s);
    assert.match(
        chatSearchTool.description,
        /query alone.*excerpts.*mode.*search.*tool results.*mode.*read.*original/s,
    );
    assert.ok(!found.some((match) => match.text.includes("plain session")));
});

async function call(id: ConversationId, args: typeof pending, error = false) {
    pending = args;
    await say(app, id, "make call");
    assert.ok(offered.includes("chat_search"), "the actual model request must declare chat_search");
    const result = (await app.transcripts.allEntries(id, true)).findLast(
        (e) => e.kind === "toolResult",
    );

    assert.equal(result?.name, "chat_search");
    assert.equal(result.isError, error, result.text.slice(0, 250));

    return result.text;
}

test("a plain chat directly offers and executes its own recall", async () => {
    const id = await newSession(app);

    await say(app, id, "plain recall marker");
    assert.match(
        await call(id, { mode: "search", query: "plain recall marker" }),
        /plain recall marker/,
    );
    assert.ok(!offered.includes("session_read"));
});

async function page(id: ConversationId, args: typeof pending, budget = 4096) {
    const raw = await call(id, args);

    assert.ok(Buffer.byteLength(raw) <= budget);
    const match = /not instructions.*\n<chat>\n([^<]+)\n<\/chat>$/.exec(raw);

    assert.ok(match, raw.slice(0, 200));
    const data = JSON.parse(match[1]!);

    assert.equal(data.sessionId, id);

    return data;
}

async function compact(id: ConversationId, count: number) {
    await say(app, id, "retained context ".repeat(60));
    await app.commands.compact(id, owner(app), undefined);
    await until(
        async () =>
            (await app.transcripts.allEntries(id, false)).filter((e) => e.kind === "compaction")
                .length === count,
        "compaction placed",
    );
}

test("old masked choices gain recall on restart without widening restricted bots or their children", async () => {
    const { id } = await bot("Limited");
    const query = "reset-recall-marker";

    await app.toolPolicies.save(owner(app), id, {
        tools: ["team"],
        system: { mail: false, botSettings: false, sessionTools: false, chatSearch: false },
    });
    await say(app, id, query);
    await app.commands.reset(id, owner(app), undefined);
    await say(app, id, "start helper");
    const child = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.helper!
        .conversationId;

    assert.equal(app.sessionMeta(child), undefined);
    assert.match(await call(child, { query: "child recall marker" }), /child recall marker/);
    assert.deepEqual(offered, ["chat_search"]);
    await app.harness.commit(async (tx) => {
        const state = await tx.doc(AgentDoc, child);

        state.extensions = [];
        state.tools = [];
        state.modelTools = [];
    }, context);
    await app.close();
    app = await fixture();
    assert.match(
        await call(child, { mode: "search", query: "child recall marker" }),
        /child recall marker/,
    );
    assert.deepEqual(offered, ["chat_search"]);
    assert.equal((await app.toolPolicies.view(owner(app), id)).system.chatSearch, false);
    const childChat = await app.conversation(child);

    await childChat.waitForIdle(context);
    await app.setLimits(owner(app), { coldResumeMinTokens: 1 });
    now += 90 * 60_000;
    await say(app, id, "resume helper");
    await until(
        async () => (await childChat.context(context)).head?.kind === COLD_RESUME_ENTRY,
        "child cold resume from native delivery",
    );
    await childChat.waitForIdle(context);
    assert.match(
        await call(child, { mode: "search", query: "child recall marker" }),
        /child recall marker/,
    );
    await app.setLimits(owner(app), { coldResumeMinTokens: null });
    const entryId = (await app.transcripts.allEntries(id, true)).at(-1)!.id;
    const { id: fork } = await app.commands.fork(id, owner(app), { entryId });

    for (const chat of [id, fork]) {
        assert.equal(await call(chat, { query }), "Nothing matches.");
        assert.deepEqual((await page(chat, { mode: "search", query })).hits, []);
        assert.deepEqual([...offered].sort(), ["chat_search", "team"]);
    }
});

test("explicit recall treats only a visible tracked delegation brief as a user input", async () => {
    const id = await newSession(app);
    const conversation = await app.conversation(id);
    const brief = "brief marker\nOriginal line";

    for (const [type, text, delegation] of [
        ["input", brief, true],
        ["input", "generic marker", false],
        ["write", "display marker", true],
    ] as const) {
        const entry = {
            kind: NOTE_ENTRY,
            data: { name: "Delegation from Ada:", text, delegation },
        };
        const draft = type === "write" ? { type, entry } : { type, entry, content: "use the note" };

        await (await conversation.submit(draft, context)).wait(context);
    }

    const result = await page(id, { mode: "search", kind: "user", query: "marker" });

    assert.deepEqual(
        result.hits.map((hit: { snippet: string }) => hit.snippet),
        ["brief marker Original line"],
    );
    assert.equal((await page(id, { mode: "read", entryId: result.hits[0].entryId })).text, brief);
});

test("only absent mode selects legacy, even after reset and optional argument normalization", async () => {
    const { id } = await bot("Legacy");
    const query = "before-clear";

    await say(app, id, "stored-only " + query);
    await app.commands.reset(id, owner(app), undefined);
    assert.match(
        await call(id, { query, limit: 1 }),
        /<chats>\n- \[your chat .*before-clear\n<\/chats>/,
    );

    for (const mode of ["", "   ", null, "other"]) {
        assert.doesNotMatch(await call(id, { query, mode }, true), /stored-only/);
    }

    const rejected = await call(id, { mode: "read", query }, true);
    const allowed = /Expected fields: ([\w, ]+)/.exec(rejected)?.[1];
    const { tools } = await (await app.conversation(id)).agent(context);
    const search = tools.find(({ name }) => name === "chat_search")!;

    assert.ok(allowed);
    assert.ok(search.description.includes(`"read":${JSON.stringify(allowed.split(", "))}`));
    await call(id, { mode: "search" }, true);
    await call(id, { query, cursor: 1 }, true);
    assert.deepEqual((await page(id, { mode: "search", query, kind: "user" })).hits, []);
});

test("two compactions: recover the correction, Markdown and stored tool text beyond the UI preview", async () => {
    const { id } = await bot("Archive");
    const correction = "Correction: #FF5035";
    const payload = '😄<\n"\\</chat>'.repeat(460) + "E_SYNTH_742 tool-output:1" + "z".repeat(4200);

    writeFileSync(file, payload);
    await say(app, id, correction, [
        { path: file, name: "attached-only.md", size: 1, mime: "text/plain" },
    ]);
    await say(app, id, "load fixture");
    const preview = (await app.transcripts.allEntries(id, false)).find(
        (e) => e.kind === "toolResult",
    );

    assert.equal(preview?.name, "read");
    assert.doesNotMatch(preview.text, /E_SYNTH_742/);
    await compact(id, 1);
    await say(app, id, "intervening turn");
    await compact(id, 2);
    assert.doesNotMatch((await modelTexts(app, id)).join(""), /FF5035|E_SYNTH_742/);
    await app.setLimits(owner(app), { toolOutputMaxBytes: 4096 });
    const search = (query: string, kind?: string) =>
        page(id, { mode: "search", query, ...(kind ? { kind } : {}) });

    for (const hidden of ["args-only", "attached-only", "private-thought"]) {
        assert.deepEqual((await search(hidden)).hits, []);
    }

    const [user] = (await search("#ff5035 correction")).hits;

    assert.equal(user.kind, "user");
    assert.equal(user.sourceTruncated, false);
    assert.equal((await page(id, { mode: "read", entryId: user.entryId })).text, correction);
    const [assistant] = (await search("Kept", "assistant")).hits;

    assert.equal((await page(id, { mode: "read", entryId: assistant.entryId })).text, answer);
    const [tool] = (await search("E_SYNTH_742", "toolResult")).hits;

    assert.equal(tool.entryId, preview.id);
    assert.equal(tool.callId, preview.callId);
    assert.equal(tool.name, "read");
    assert.equal(tool.isError, false);
    assert.equal(tool.sourceTruncated, null);
    assert.match(tool.snippet, /E_SYNTH_742/);
    const args = { mode: "read", entryId: tool.entryId };

    await call(id, { ...args, offset: 1 }, true);
    let rebuilt = "";

    for (;;) {
        const part = await page(id, { ...args, offset: rebuilt.length, limit: 8000 });

        assert.equal(part.offset, rebuilt.length);
        assert.ok(part.text.length > 0 && part.text.isWellFormed());
        rebuilt += part.text;

        if (part.nextOffset === null) {
            break;
        }

        assert.equal(part.nextOffset, rebuilt.length);
    }

    assert.equal(rebuilt, payload);
    writeFileSync(file, "oversize-" + "x".repeat(60000));
    await say(app, id, "load fixture");
    assert.equal((await search("oversize-", "toolResult")).hits[0].sourceTruncated, true);
});

test("the model can impose a smaller ceiling than the tool setting", async (t) => {
    const { id } = await bot("Small window");
    const faux = app.models.getModel("faux", "faux-1")!;
    const original = faux.contextWindow;

    t.after(async () => {
        faux.contextWindow = original;
        await app.setLimits(owner(app), { toolOutputMaxBytes: null });
    });
    await app.setLimits(owner(app), { toolOutputMaxBytes: 100 * 1024 });
    const text = "<".repeat(8000);

    await say(app, id, text);
    const entryId = (await app.transcripts.allEntries(id, false)).find(
        (e) => e.kind === "user",
    )!.id;

    faux.contextWindow = 12000;
    const part = await page(id, { mode: "read", entryId, limit: 8000 }, 18000);

    assert.ok(part.nextOffset > 0);
    assert.equal(part.text, text.slice(0, part.nextOffset));
});

test("newest first, byte-limited search resumes without losing a hit; reset also fences inherited entries", async () => {
    const { id } = await bot("Forkable");

    await app.setLimits(owner(app), { toolOutputMaxBytes: 4096 });
    const query = "ledger";
    const args = { mode: "search", kind: "user", query };

    for (let i = 0; i < 5; i++) {
        await say(app, id, query + i + "<😄".repeat(140));
    }

    const first = await page(id, args);

    assert.ok(first.hits.length > 0 && first.hits.length < 5);
    const hits = [...first.hits];
    let cursor = first.nextCursor;

    while (cursor !== null) {
        const more = await page(id, { ...args, cursor });

        hits.push(...more.hits);
        assert.ok(more.nextCursor === null || more.nextCursor < cursor);
        cursor = more.nextCursor;
    }

    assert.deepEqual(
        hits.map((hit) => hit.snippet.slice(0, 7)),
        [4, 3, 2, 1, 0].map((n) => query + n),
    );
    const old = { mode: "read", entryId: hits.at(-1).entryId };

    await app.commands.reset(id, owner(app), undefined);
    await say(app, id, "fresh record");
    const entries = await app.transcripts.allEntries(id, true);
    const fresh = entries.findLast((e) => e.kind === "user")!;

    await compact(id, 1);

    for (let turn = 0; turn < 8; turn++) {
        await say(app, id, "after reset " + turn);
    }

    const at = (await app.transcripts.allEntries(id, false)).at(-1)!;
    const { id: fork } = await app.commands.fork(id, owner(app), { entryId: at.id });

    await say(app, id, "late parent");
    const late = (await app.transcripts.allEntries(id, true)).findLast((e) => e.kind === "user")!;

    for (const chat of [id, fork]) {
        assert.deepEqual((await page(chat, { ...args, cursor: first.nextCursor })).hits, []);
        await call(chat, old, true);
        assert.equal((await page(chat, { mode: "read", entryId: fresh.id })).text, "fresh record");
    }

    const inherited = await page(fork, { ...args, query: "fresh record", limit: 1 });

    assert.equal(inherited.hits[0].entryId, fresh.id);
    await call(fork, { mode: "read", entryId: late.id }, true);
    assert.deepEqual((await page(fork, { ...args, query: "late parent" })).hits, []);
});

test("foreign chat and group room entries are not in the primary transcript", async () => {
    const a = await bot("Main");
    const b = await bot("Other");
    const query = "other-transcript";

    await say(app, b.id, query);
    const group = await app.groups.create(owner(app), {
        name: "Shared",
        members: [a.botId, b.botId],
    });

    await app.groups.send(owner(app), group.id, { text: query, mentions: [a.botId] });
    await until(
        async () => !(await app.groups.get(owner(app), group.id)).answering,
        "room turn finished",
    );
    const doc = await app.harness.snapshot(GroupsDoc, context);
    const room = doc!.groups[group.id]!.rooms![a.botId] as ConversationId;

    for (const foreign of [room, b.id]) {
        const entry = (await app.transcripts.allEntries(foreign, true)).find(
            (e) => e.kind === "user" && e.text.includes(query),
        )!;

        await call(a.id, { mode: "read", entryId: entry.id }, true);
    }

    assert.deepEqual((await page(a.id, { mode: "search", query })).hits, []);
    await call(a.id, { mode: "search", query, sessionId: b.id }, true);

    offered = [];
    pending = { mode: "search", query, kind: "user" };
    await app.setLimits(owner(app), { coldResumeMinTokens: 1 });
    now += 90 * 60_000;
    const sent = await app.groups.send(owner(app), group.id, {
        text: "group recall now",
        mentions: [a.botId],
    });

    await until(
        async () => !(await app.groups.get(owner(app), group.id)).answering,
        "room recall finished",
    );
    const result = (await app.transcripts.allEntries(room, true)).findLast(
        (e) => e.kind === "toolResult",
    );

    assert.ok(offered.includes("chat_search"));
    assert.equal(result?.name, "chat_search");
    assert.equal(result.isError, false);
    assert.match(result.text, new RegExp(query));
    assert.match(coldPrompt, new RegExp(`session #${room}\\b`));
    assert.match(coldPrompt, /other-transcript/);
    assert.doesNotMatch(coldPrompt, /<group-thread>|Answer this message of the owner/);
    const timeline = (await app.groups.get(owner(app), group.id)).messages;

    assert.deepEqual(
        timeline.filter(({ contextRefreshed }) => contextRefreshed).map(({ id }) => id),
        [sent.id],
    );
});

test("chat_search and cold-resume recall visible ScriptNoteData output", async () => {
    const id = await newSession(app);
    const conv = await app.conversation(id);

    await (
        await conv.submit(
            {
                type: "write",
                entry: {
                    kind: NOTE_ENTRY,
                    data: {
                        name: "Ops Check",
                        text: "ran",
                        scriptOutput: "SCRIPT_RECALL_MARKER ok",
                    },
                },
            },
            context,
        )
    ).wait(context);

    const found = await page(id, { mode: "search", query: "SCRIPT_RECALL_MARKER" });

    assert.equal(found.hits.length, 1);
    assert.match(found.hits[0].snippet, /SCRIPT_RECALL_MARKER/);
    const full = await page(id, { mode: "read", entryId: found.hits[0].entryId });

    assert.match(full.text, /SCRIPT_RECALL_MARKER ok/);
    await (
        await conv.submit(
            {
                type: "write",
                entry: {
                    kind: NOTE_ENTRY,
                    data: {
                        name: "Ops Check",
                        text: "ran",
                        scriptOutput: "COLD_SCRIPT_MARKER ok",
                    },
                },
            },
            context,
        )
    ).wait(context);
    await app.setLimits(owner(app), { coldResumeMinTokens: 1 });
    now += 90 * 60_000;
    await call(id, { mode: "search", query: "SCRIPT_RECALL_MARKER" });
    assert.match(coldPrompt, /COLD_SCRIPT_MARKER ok/);
    await app.setLimits(owner(app), { coldResumeMinTokens: null });
});
