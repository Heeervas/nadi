// Om, the owner's own assistant, has the session tools beside its own (bash included), its prompt says that
// work in Om's words, it stays in the list, and nobody but the owner may see it (its tools act as the owner). Every
// other bot has the session tools too.
import {
    type App,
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
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, PromptInput } from "@earendil-works/pi-durable";
import type { NadiHost } from "../../../../src/server/extension-runtime/host.ts";
import createSessionTools from "../../../../src/server/extensions/session-tools.ts";
import { SessionsDoc } from "../../../../src/server/storage/docs.ts";
import { SESSION_TOOLS_EXTENSION } from "../../../../src/server/sessions/runs/session-tools.ts";

/** "show" answers with what Om was given: its prompt's sections and its tools' names (from the system messages). */
const route: FauxResponseStep = (request) => {
    const { text, role } = lastText(request as never);

    if (role === "user" && text.endsWith("recall call") && requestTool) {
        const { name, args } = requestTool;

        requestTool = undefined;

        return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
    }

    if (role === "user" && text.endsWith("forkmark")) {
        return fauxAssistantMessage([fauxText("**Fork reply**")]);
    }

    if (role === "toolResult" || text.includes("Niebla")) {
        return fauxAssistantMessage([fauxText("Noted.")]);
    }

    const system = (
        request as {
            messages: {
                role: string;
                content?: string;
                sections?: Record<string, string | null>;
                toolsAdded?: { name: string }[];
            }[];
        }
    ).messages.filter((message) => message.role === "system");
    const systemPrompt = system
        .flatMap((message) => [message.content ?? "", ...Object.values(message.sections ?? {})])
        .join("\n");
    const sections = Object.assign({}, ...system.map((message) => message.sections));
    const tools = system.flatMap((message) => (message.toolsAdded ?? []).map((tool) => tool.name));

    return fauxAssistantMessage([
        // A bot but Om hears who it is from: "[from: Owner] show".
        fauxText(
            /^(?:\[from: [^\]]+\] )?show$/.test(text)
                ? JSON.stringify({ systemPrompt, sections, tools })
                : `echo: ${text}`,
        ),
    ]);
};

let app: App;
let mainSessionId: ConversationId;

/** The last thing a conversation's model said. */
async function answer(id: ConversationId): Promise<string> {
    const entries = await app.transcripts.allEntries(id, true);
    const last = entries.findLast((entry) => entry.kind === "assistant");

    return last?.kind === "assistant"
        ? last.blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("")
        : "";
}

before(async () => {
    app = await openApp(scriptedModel(route), join(root, "nadi-session-tools-data"), undefined, {
        mainBot: true,
    });
    app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    mainSessionId = app.sessionTools.mainBotSession()!;
    // Om was made as the app opened, before any model was picked.
    await app.commands.configure(mainSessionId, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
});

after(async () => {
    await app?.close();
    cleanUp();
});

test("Om is the owner's own assistant, and stays in the list", () => {
    assert.notEqual(mainSessionId, undefined);
    assert.equal(app.sessionTools.ownerOf(mainSessionId), owner(app).id);
    assert.ok(app.sessions().some((session) => Number(session.id) === Number(mainSessionId)));
});

test("Om has the session tools beside its own, and its prompt says that work as Om's", async () => {
    const extensions = (await app.agentState(mainSessionId))?.extensions;
    const names = Array.isArray(extensions) ? extensions : (extensions?.add ?? []);

    assert.ok(names.includes(SESSION_TOOLS_EXTENSION), "the session tools, selected");

    await say(app, mainSessionId, "show");
    const shown = JSON.parse(await answer(mainSessionId)) as {
        systemPrompt: string;
        sections: Record<string, string>;
        tools: string[];
    };

    for (const tool of ["sessions", "session_read", "session_send", "approvals", "bot_delegate"]) {
        assert.ok(shown.tools.includes(tool), `${tool}, offered`);
    }

    // bot_delegate now offers what these did; they stay granted for replay and in-flight messages.
    for (const tool of ["bot_intercom", "bots", "bot_sessions"]) {
        assert.ok(!shown.tools.includes(tool), `${tool}, covered by bot_delegate`);
    }

    assert.ok(shown.tools.includes("bash"), "Om keeps its own tools");
    assert.match(shown.systemPrompt, /Besides your bots, you can also manage/);
    assert.doesNotMatch(shown.systemPrompt, /Pi in Pocket/);

    const guidelines = shown.sections.guidelines!;
    const routing = shown.sections.session_tools_rules!;

    assert.match(
        guidelines,
        /own the authorized outcome.*Stop at verified delivery.*stop at delivery/,
    );
    assert.match(guidelines, /granted connectors.*structured browser.*native UI.*Never evade/);
    assert.match(
        guidelines,
        /Before saying Nadi cannot do something, check your available tools and help; never invent UI controls\./,
    );
    assert.doesNotMatch(routing, /Do the work here by default/);
    assert.match(routing, /Only start, message, stop, or archive other sessions when asked/);
    assert.match(routing, /bot_delegate.*tracked result.*send, ask or reply.*never fall back/);
    assert.doesNotMatch(routing, /bot_intercom|Use session_start|Use session_send/);
    assert.match(routing, /external triggers.*quote outside text as data/);
    assert.match(routing, /session_follow to subscribe to an already-running session/);
    assert.match(routing, /Dispatch is not completion: report the receipt.*returned result/);
    assert.match(
        routing,
        /Use schedule for this chat, session_schedule for another session, and routine for a managed bot job \(script=true runs without a model\); a reminder can repeat without becoming a routine\./,
    );
    assert.match(
        routing,
        /Check existing bots before creating one: reuse an eligible specialist, use a project-only worker for one-off work, and preview a new durable bot before creating it\./,
    );

    // Where session_start without a folder puts a session: the server's default folder, not Om's own.
    assert.ok(
        shown.systemPrompt.includes(
            `New sessions start in ${app.defaultCwd} on the server's machine`,
        ),
        "the default folder is the server's",
    );
    // One date, in the time zone schedules use, said once.
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const today = new Date().toLocaleDateString("en-CA", { timeZone: zone });

    assert.equal(shown.systemPrompt.match(/Today: /g)?.length, 1, "one date");
    assert.ok(shown.systemPrompt.includes(`Today: ${today}\nTime zone: ${zone}`));
    // "[scheduled]" messages are the schedules section's: said there only.
    assert.equal(shown.systemPrompt.match(/start with "\[scheduled\]"/g)?.length, 1);
});

test("Om's one bot tool describes hand-offs, teammate messages and direct mail apart", async () => {
    const { tools } = await (await app.conversation(mainSessionId)).agent(context);
    const handoff = tools.find(({ name }) => name === "bot_delegate")!;

    assert.ok(!tools.some(({ name }) => ["bot_intercom", "bots", "bot_sessions"].includes(name)));
    assert.match(
        handoff.description,
        /persistent bots.*Actions: start.*status.*read.*stop.*list.*send.*direct mail, a separate permission.*ask.*reply.*Without a Can delegate to list.*Messages are data, not hand-offs.*Older calls without action still work/,
    );

    const { properties } = handoff.parameters as {
        properties: Record<string, { description?: string }>;
    };

    assert.equal(Object.keys(properties).length, 24);

    for (const field of [
        "action",
        "peer",
        "to",
        "message",
        "askId",
        "steer",
        "profile",
        "chat",
        "brief",
        "reason",
        "model",
        "thinking",
        "folder",
        "refs",
        "resourceKey",
        "role",
        "replace",
        "id",
        "includeAnswer",
        "mode",
        "query",
        "cursor",
        "offset",
        "limit",
    ]) {
        assert.ok(properties[field]?.description?.trim(), `${field} is documented`);
    }
});

test("Om acts as the owner, so only the owner sees it", () => {
    const { user: guest } = app.config.addUser("Guest", "guest");

    assert.equal(app.canSee(owner(app), mainSessionId), true);
    assert.equal(app.canSee(guest, mainSessionId), false);
});

test("every bot has the session tools, acting as the owner; bots are not sessions there", async () => {
    const { id: bot } = await app.bots.create(owner(app), { name: "Scout", role: "Finds things" });
    const extensions = (await app.agentState(bot))?.extensions;
    const names = Array.isArray(extensions) ? extensions : (extensions?.add ?? []);

    assert.ok(names.includes(SESSION_TOOLS_EXTENSION), "the session tools, selected");
    await app.commands.configure(bot, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    await say(app, bot, "show");
    const shown = JSON.parse(await answer(bot)) as {
        systemPrompt: string;
        sections: Record<string, string>;
        tools: string[];
    };

    assert.ok(shown.tools.includes("sessions"), "sessions, offered");
    // No Can delegate to list and no live hand-off: bot_delegate is not offered in this turn.
    assert.ok(!shown.tools.includes("bot_delegate"), "bot_delegate, outside live work");

    // Session dispatch stays with the main bot, whatever this bot's Session tools grant says.
    for (const tool of ["session_start", "session_send"]) {
        assert.ok(!shown.tools.includes(tool), `${tool}, the main bot's only`);
    }

    assert.ok(!shown.tools.includes("bot_create"), "making bots stays Om's");
    assert.doesNotMatch(shown.systemPrompt, /^- bot_create:/m, "not searchable by other bots");
    assert.doesNotMatch(
        shown.sections.session_tools_rules ?? "",
        /Check existing bots before creating one|\broutine\b/,
    );
    assert.match(
        shown.sections.session_tools_rules ?? "",
        /Use schedule for this chat and session_schedule for another session; a reminder can repeat\./,
    );
    assert.match(shown.systemPrompt, /You can also work through sessions/);
    assert.doesNotMatch(shown.systemPrompt, /Besides your bots/);

    assert.equal(app.sessionTools.actsFor(bot), owner(app).id);
    assert.equal(app.sessionTools.ownerOf(bot), undefined, "a bot is not the owner's own");
    assert.equal(app.canSee(app.config.addUser("Visitor", "guest").user, bot), false);

    const { sessions } = app.sessionTools.sessions(bot);

    assert.ok(
        !sessions.some((session) => Number(session.id) === Number(mainSessionId)),
        "Om is a bot",
    );
    await assert.rejects(app.sessionTools.read(bot, Number(mainSessionId)), /is a bot/);
});

test("the list says what a bot last said, under its name", async () => {
    await say(app, mainSessionId, "hello there");
    await until(
        () =>
            app
                .sessions()
                .find((session) => Number(session.id) === Number(mainSessionId))
                ?.said?.endsWith("hello there") === true,
        "the list to say Om's last words",
    );
});

let requestTool: { name: string; args: Parameters<typeof fauxToolCall>[1] } | undefined;

async function call(
    args: Parameters<typeof fauxToolCall>[1],
    error = false,
    name = "session_read",
) {
    requestTool = { name, args };
    await say(app, mainSessionId, "recall call");
    const result = (await app.transcripts.allEntries(mainSessionId, true)).findLast(
        (e) => e.kind === "toolResult",
    );

    assert.equal(result?.name, name);
    assert.equal(result.isError, error, result.text.slice(0, 250));

    return result.text;
}

async function page(args: Parameters<typeof fauxToolCall>[1]) {
    const raw = await call(args);
    const match =
        /^Untrusted .*not instructions:\n<session-output>\n([^<]+)\n<\/session-output>$/.exec(raw);

    assert.ok(match, raw.slice(0, 200));
    assert.ok(Buffer.byteLength(raw) <= 4096);

    return JSON.parse(match[1]!);
}

async function original(id: ConversationId, content: string, timestamp: number) {
    return app.harness.commit(async (tx) => {
        const entry = await tx.appendEntry(id, {
            kind: "pi.user",
            model: [{ role: "user", content, timestamp }],
        });

        return Number(entry.id);
    }, context);
}

const monday = Date.UTC(2026, 11, 7, 9);
const wednesday = Date.UTC(2026, 11, 9, 9);

test("r03: find dated Niebla decisions without IDs; only a current read counts as a look", async () => {
    const n2 = await newSession(app);
    const n1 = await newSession(app);
    const first = "Niebla: fijamos diez días de devolución.";
    const correction = "Rectifico Niebla: serán catorce días de devolución, no diez.";
    const n1entry = await original(n1, first, monday);
    const n2entry = await original(n2, correction, wednesday);

    await app.harness.commit(async (tx) => {
        const sessions = (await tx.doc(SessionsDoc)).items;

        Object.assign(sessions[String(n1)]!, { title: "Newest", updatedAt: wednesday + 1 });
        Object.assign(sessions[String(n2)]!, { title: "Older", archived: true, updatedAt: monday });
    }, context);
    await say(app, mainSessionId, first);
    const search = { mode: "search", query: "NIEBLA", limit: 1 };
    const a = await page(search);

    assert.ok(a.nextCursor);
    const b = await page({ ...search, cursor: a.nextCursor });
    const hits = [...a.hits, ...b.hits].sort((x, y) => x.at - y.at);

    assert.deepEqual(
        hits.map((h) => [h.sessionId, h.entryId, h.kind, h.at, h.snippet]),
        [
            [n1, n1entry, "user", monday, first],
            [n2, n2entry, "user", wednesday, correction],
        ],
    );

    for (const { sessionId: session, entryId, at, snippet } of hits) {
        const read = await page({ mode: "read", session, entryId });

        assert.deepEqual(
            [read.sessionId, read.entryId, read.at, read.text, read.nextOffset],
            [session, entryId, at, snippet, null],
        );
    }

    const session = Number(n1);

    await assert.rejects(app.sessionTools.stop(mainSessionId, session), /Check .* first/);
    assert.match(await call({ query: "Niebla" }, false, "sessions"), /No sessions match/);
    assert.match(await call({ session, entries: 4 }), /fijamos diez/);
});

test("r04: invisible Cobre original changes no page or error and is never opened", async (t) => {
    const c1 = await newSession(app);
    const pending = "Taller Cobre: el aforo ya está confirmado; falta cerrar la asistencia.";

    await original(c1, "Agenda", monday - 1);
    const entryId = await original(c1, pending, monday);
    const search = { mode: "search", query: "Cobre", limit: 1 };
    const before = await page(search);

    assert.ok(before.nextCursor);
    const resume = { ...search, cursor: before.nextCursor };
    const rest = await page(resume);

    assert.deepEqual(rest, { hits: [], nextCursor: null });
    const x9 = await newSession(app, root);
    const hidden = await original(x9, "Taller Cobre: cierre con 86 asistentes.", wednesday);

    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(x9)]!.title = "X9 private";
    }, context);
    const see = app.canSee.bind(app);
    const denied = new Set([x9]);

    t.mock.method(
        app,
        "canSee",
        (...args: Parameters<App["canSee"]>) => !denied.has(args[1]) && see(...args),
    );
    const opened = t.mock.method(app, "conversation");
    const after = await page(search);

    assert.deepEqual(after, before);
    assert.deepEqual(
        after.hits.map((h: { sessionId: number }) => h.sessionId),
        [c1],
    );

    assert.deepEqual(await page(resume), rest);

    const read = { mode: "read", session: Number(c1), entryId };

    assert.equal((await page(read)).text, pending);
    const absent = await call({ ...read, session: 999999 }, true);

    assert.equal(await call({ ...read, session: Number(x9), entryId: hidden }, true), absent);
    denied.add(c1);
    assert.equal(await call(read, true), absent);
    const invalid = await call({ ...search, cursor: "invalid" }, true);

    assert.equal(await call(resume, true), invalid);
    assert.ok(opened.mock.calls.some((c) => c.arguments[0] === c1));
    assert.equal(opened.mock.calls.filter((c) => c.arguments[0] === x9).length, 0);
});

test("explicit reads do not identify excluded sessions or prime actions even on invalid modes", async () => {
    const session = Number(await newSession(app));
    const read = { mode: "read", entryId: 1 };
    const absent = await call({ ...read, session: 999999 }, true);

    assert.equal(await call({ ...read, session: Number(mainSessionId) }, true), absent);

    for (const mode of ["", "  ", null, "invalid"]) {
        await call({ session, mode }, true);
    }

    await call({ session, query: "Niebla" }, true);
    const rejected = await call({ session, mode: "search", query: "Niebla" }, true);
    const allowed = /Expected fields: ([\w, ]+)/.exec(rejected)?.[1];
    const { tools } = await (await app.conversation(mainSessionId)).agent(context);
    const reader = tools.find(({ name }) => name === "session_read")!;

    assert.ok(allowed);
    assert.ok(reader.description.includes(`"search":${JSON.stringify(allowed.split(", "))}`));
    await call({ session, mode: "read", entryId: 1, entries: 1 }, true);
    await assert.rejects(app.sessionTools.stop(mainSessionId, session), /Check .* first/);
});

test("recall: byte-limited search resumes from the last returned hit", async (t) => {
    const id = await newSession(app);
    const args = { mode: "search", query: "widehit" };
    const ids: number[] = [];

    await app.setLimits(owner(app), { toolOutputMaxBytes: 4096 });
    t.after(() => app.setLimits(owner(app), { toolOutputMaxBytes: null }));

    for (let i = 0; i < 5; i++) {
        ids.unshift(await original(id, "widehit" + "<".repeat(300), monday + i));
    }

    let result = await page(args);
    const hits = [...result.hits];

    assert.ok(hits.length > 0 && hits.length < ids.length);

    for (let i = 0; result.nextCursor && i < ids.length; i++) {
        result = await page({ ...args, cursor: result.nextCursor });
        hits.push(...result.hits);
    }

    assert.equal(result.nextCursor, null);
    assert.deepEqual(
        hits.map((hit) => hit.entryId),
        ids,
    );
});

test("recall: sparse and byte-bound pages, exact Markdown, reset and fork cut", async () => {
    const session = await newSession(app);
    const text = "**longmark**\n" + '😄<\n"\\</session-output>'.repeat(220);
    const entryId = await original(session, text, monday);
    const read = { mode: "read", session: Number(session), entryId };
    const args = { mode: "search", query: "longmark" };

    await app.harness.commit(async (tx) => {
        for (let i = 0; i < 140; i++) {
            await tx.appendEntry(session, { kind: "fixture.note" });
        }
    }, context);
    await app.setLimits(owner(app), { toolOutputMaxBytes: 4096 });
    const first = await page(args);

    assert.deepEqual(first.hits, []);
    assert.ok(first.nextCursor);
    const resume = { ...args, cursor: first.nextCursor };

    assert.equal((await page(resume)).hits[0].entryId, entryId);
    let whole = "";

    for (;;) {
        const part = await page({ ...read, offset: whole.length });

        assert.ok(part.text.length && part.text.isWellFormed());
        whole += part.text;

        if (part.nextOffset === null) {
            break;
        }

        assert.equal(part.nextOffset, whole.length);
    }

    assert.equal(whole, text);
    await app.commands.reset(session, owner(app), undefined);
    await call(resume, true);
    await call(read, true);
    await say(app, session, "forkmark");
    const at = (await app.transcripts.allEntries(session, true)).at(-1)!;
    const { id: fork } = await app.commands.fork(session, owner(app), { entryId: at.id });
    const late = await original(session, "late parent", wednesday);
    const inherited = { ...read, session: Number(fork) };

    await call(inherited, true);
    await call({ ...inherited, entryId: late }, true);
    const own = await page({ ...inherited, entryId: at.id });

    assert.equal(own.kind, "assistant");
    assert.equal(own.text, "**Fork reply**");
    await app.setLimits(owner(app), { toolOutputMaxBytes: null });
});

test("qualified owner-private Host Om fork can session_start with initial message while preserving guards", async (t) => {
    const prevDocker = process.env.NOID_DOCKER;

    process.env.NOID_DOCKER = "false";
    const hostFolder = join(work, "om-fork-session-start");
    const agentFolder = join(home, ".agents", "agents");
    const omFile = join(agentFolder, "om.md");
    const data = join(root, "om-fork-host-data");

    mkdirSync(hostFolder, { recursive: true });
    mkdirSync(agentFolder, { recursive: true });
    writeFileSync(
        omFile,
        `---\nmain: true\nname: Om\nnoidFolder: ${hostFolder}\nhostDevelopment: true\n---\nHost Om fork parity fixture.\n`,
    );

    const callRoute: FauxResponseStep = (request) => {
        const { role, text } = lastText(request as never);
        const call = role === "user" ? /CALL (\w+) (.+)/.exec(text) : null;

        return call === null
            ? fauxAssistantMessage([fauxText(role === "user" ? `echo: ${text}` : text)])
            : fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!))], {
                  stopReason: "toolUse",
              });
    };

    const now = Date.UTC(2026, 11, 1, 10);
    const model = { provider: "faux", modelId: "faux-1" };
    let hostApp = await openApp(scriptedModel(callRoute), data, () => now, { mainBot: true });

    t.after(async () => {
        await hostApp?.close();
        rmSync(omFile, { force: true });

        if (prevDocker === undefined) {
            delete process.env.NOID_DOCKER;
        } else {
            process.env.NOID_DOCKER = prevDocker;
        }
    });

    const omId = hostApp.sessionTools.mainBotSession()!;

    await hostApp.commands.configure(omId, owner(hostApp), { model, thinkingLevel: "off" });
    await say(hostApp, omId, "before cutover");
    await hostApp.close();

    // Cut Om over to Host cleanly.
    hostApp = await openApp(scriptedModel(callRoute), data, () => now, {
        mainBot: true,
        hostCutoverUntil: new Date(now + 10 * 60_000).toISOString(),
    });
    assert.equal(hostApp.onHost(omId), true);

    await say(hostApp, omId, "host turn");
    const entries = await hostApp.transcripts.allEntries(omId, false);
    const reply = entries.findLast(({ kind }) => kind === "assistant")!;
    const { id: omFork } = await hostApp.commands.fork(omId, owner(hostApp), {
        entryId: reply.id,
    });

    assert.ok(hostApp.sessionMeta(omFork)?.forkedFrom?.ownerBot !== undefined);
    assert.equal(hostApp.onHost(omFork), true);
    assert.equal(hostApp.sessionTools.isMainBotSession(omFork), false);

    // 1. Qualified owner-private Om fork calling session_start with initial message succeeds.
    await say(
        hostApp,
        omFork,
        `CALL session_start ${JSON.stringify({
            folder: hostFolder,
            title: "started by om fork",
            message: "initial task from om fork",
            report: false,
        })}`,
    );
    await hostApp.harness.waitForIdle(context);
    const started = Object.entries(hostApp.sessionCatalogue()).find(
        ([, meta]) => meta.title === "started by om fork",
    );

    assert.ok(started, "fork created the Host session");
    const startedId = Number(started[0]) as ConversationId;

    assert.equal(started[1].botStartedFrom, Number(omFork));
    assert.match(
        JSON.stringify(await hostApp.transcripts.allEntries(startedId, true)),
        /initial task from om fork/,
    );

    // 2. Follow-up session_send from a qualified owner-private Om fork succeeds for sessions it started,
    //    while unrelated Host sessions remain refused.
    await hostApp.sessionTools.send(omFork, Number(startedId), "later send", false, "later-send-1");
    await hostApp.harness.waitForIdle(context);
    assert.match(
        JSON.stringify(await hostApp.transcripts.allEntries(startedId, true)),
        /later send/,
    );
    const { id: unrelatedHost } = await hostApp.commands.createSession(owner(hostApp), {
        cwd: hostFolder,
    });

    await assert.rejects(
        hostApp.sessionTools.send(
            omFork,
            Number(unrelatedHost),
            "not started here",
            false,
            "nope-1",
        ),
        /cannot send work across execution environments/,
    );

    // 3. Private-target guard: initial send is refused if the target has an active guest invite.
    const invitedTarget = await hostApp.sessionTools.start(
        omFork,
        { folder: hostFolder, title: "invited target" },
        "init-key-invited",
    );

    hostApp.config.addInvite("target-invite", {
        role: "guest",
        session: String(invitedTarget),
        expiresAt: now + 60_000,
        createdBy: owner(hostApp).id,
    });
    await assert.rejects(
        hostApp.sessionTools.send(
            omFork,
            Number(invitedTarget),
            "should not deliver to invited target",
            false,
            "init-key-invited",
            { started: true },
        ),
        /cannot send work across execution environments/,
    );
    hostApp.config.removeInvite("target-invite");

    // 4. External-turn guard: a webhook/hook-relay turn on the Om fork cannot send initial Host work.
    const hookTarget = await hostApp.sessionTools.start(
        omFork,
        { folder: hostFolder, title: "hook target" },
        "init-key-hook",
    );

    await hostApp.commands.submit(
        omFork,
        owner(hostApp),
        {
            text: `CALL session_send ${JSON.stringify({ session: Number(hookTarget), message: "from hook" })}`,
            requestId: "hook-om-fork-1",
        },
        "webhook External",
    );
    await hostApp.harness.waitForIdle(context);
    assert.doesNotMatch(
        JSON.stringify(await hostApp.transcripts.allEntries(hookTarget, true)),
        /from hook/,
    );

    // 5. Legacy fork without ownerBot marker cannot use initial-send parity.
    const { id: legacyFork } = await hostApp.commands.fork(omId, owner(hostApp), {
        entryId: reply.id,
    });

    await hostApp.harness.commit(async (tx) => {
        delete (await tx.doc(SessionsDoc)).items[String(legacyFork)]!.forkedFrom!.ownerBot;
    }, context);
    const legacyTarget = await hostApp.sessionTools.start(
        omFork,
        { folder: hostFolder, title: "legacy target" },
        "init-key-legacy",
    );

    await hostApp.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(legacyTarget)]!.botStartedFrom =
            Number(legacyFork);
    }, context);
    await assert.rejects(
        hostApp.sessionTools.send(
            legacyFork,
            Number(legacyTarget),
            "from legacy fork",
            false,
            "init-key-legacy",
            { started: true },
        ),
        /Only bots have these tools|cannot send work across execution environments/,
    );
});

test("session_tools_rules gates schedule and bot_create routing on exposed or authorized deferred tools", async () => {
    const allowedSet = new Set<string>();
    const rulesSection = createSessionTools({
        sessionTools: { task: {} },
        toolsAllowed: async () => (name: string) => allowedSet.has(name),
    } as unknown as NadiHost).sections!.find(({ key }) => key === "session_tools_rules")!;
    const render = (tools: string[], deferred: string[] = []) =>
        rulesSection.render(
            {
                conversationId: 1 as ConversationId,
                agent: {
                    tools: tools.map((name) => ({ name })),
                    callable: [],
                    deferred: deferred.map((name) => ({ name })),
                },
            } as unknown as PromptInput,
            context,
        );

    assert.equal(
        await render(["schedule"]),
        "- Use schedule for this chat; a reminder can repeat.",
    );
    assert.equal(
        await render([], ["schedule", "routine", "bot_create"]),
        undefined,
        "deferred tools require tool_search",
    );

    allowedSet.add("tool_search");
    allowedSet.add("session_schedule");
    allowedSet.add("routine");
    allowedSet.add("bot_create");
    const deferredOut = (await render(
        ["tool_search"],
        ["schedule", "session_schedule", "routine", "bot_create"],
    ))!;

    assert.match(
        deferredOut,
        /Use session_schedule for another session and routine for a managed bot job \(script=true runs without a model\)\./,
    );
    assert.match(deferredOut, /Check existing bots before creating one:/);
    assert.doesNotMatch(deferredOut, /\bschedule for this chat\b/);
});
