import {
    type App,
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
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
    linkSync,
    mkdirSync,
    mkdtempSync,
    readlinkSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import type { JsonObject, ToolCall } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, ToolExecutionApi } from "@earendil-works/pi-durable";
import { ConfigStore } from "../../../src/server/runtime/config.ts";
import { createHandler } from "../../../src/server/http.ts";
import { SessionsDoc, SubagentsDoc } from "../../../src/server/storage/docs.ts";
import { startProfileSession } from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import {
    DEADLINE_MS,
    HistoryBudget,
    MAX_LINE,
    PROBE_DEADLINE_MS,
} from "../../../src/server/nadi/external-history/bounds.ts";
import { externalRead, externalSearch } from "../../../src/server/nadi/external-history/engine.ts";
import {
    grantSources,
    putSource,
} from "../../../src/server/nadi/external-history/connectors/registry.ts";

const EXTENSION = "nadi-external-history.ts";
const SEARCH = "external_history_search";
const READ = "external_history_read";
const NOW = new Date();
const record = (role: string, content: unknown) => ({
    type: "message",
    timestamp: NOW.toISOString(),
    message: { role, content },
});
const header = {
    type: "session",
    cwd: "/synthetic/project",
    id: "fixture",
    timestamp: NOW.toISOString(),
};
const source = (path: string, id = "pi") => ({ id, path, enabled: true, harness: "pi-jsonl" });
const search = (args = {}) => fauxToolCall(SEARCH, args);

after(cleanUp);

function folder() {
    return mkdtempSync(join(root, "external-history-"));
}

function transcript(path: string, entries: unknown[]) {
    writeFileSync(
        path,
        [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    );
}

async function fixture(t: TestContext, data = folder()) {
    const outputs = new Map<string, ToolCall[]>();
    const app = await openApp(
        scriptedModel((request) => {
            const { role, text } = lastText(request);
            const calls =
                role === "user" ? outputs.get(text.replace(/^\[from: [^\]]+\] /, "")) : undefined;

            return calls
                ? fauxAssistantMessage(calls, { stopReason: "toolUse" })
                : fauxAssistantMessage("done");
        }),
        data,
    );

    t.after(() => app.close());

    return { app, outputs };
}

async function latest(app: App, id: ConversationId, tool: string) {
    const { entries } = await (await app.conversation(id)).context(context);
    const entry = entries.findLast(
        (row) =>
            row.conversationId === id &&
            row.model?.[0]?.role === "toolResult" &&
            row.model[0].toolName === tool,
    );
    const message = entry?.model?.[0];

    assert.equal(message?.role, "toolResult", `Missing ${tool} result`);

    return {
        error: message.isError,
        text: message.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n"),
    };
}

type RecallHit = {
    source: string;
    sessionId: string;
    matchId: string;
    role: string;
    text: string;
    project?: string;
    at?: number;
    focus: { start: number; end: number; literal: boolean };
};
type RecallPage = {
    chunk: { start: number; end: number; length: number; text: string; breaks: number[] };
    focus: RecallHit["focus"];
    at?: number;
    previousChunkEnd?: number;
    nextChunkStart?: number;
    reply?: { text: string };
    replyStatus?: string;
    snapshotAgeSeconds?: number;
    resolvedMode: string;
    coverage?: string;
};
type Page = {
    matches: (RecallHit & { anchorId: string; readArgs: JsonObject })[];
    messages: { role: string; text: string; offset: number }[];
    sources: { enumerationLimited?: boolean; omitted?: boolean; coverage?: string }[];
    truncated: boolean;
    scannedFiles: number;
    nextCursor?: string;
    nextOffset?: number;
};

function page<T = Page>(text: string): T {
    const match = /^<external_history>\n(.+)\n<\/external_history>$/s.exec(text);

    assert.ok(match, text);
    assert.ok(Buffer.byteLength(text) <= 24 * 1024);

    return JSON.parse(match[1]!) as T;
}

async function hostBot(app: App, name = "History witness") {
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const bot = await app.bots.create(owner(app), {
        name,
        kind: "host",
        folder: work,
    });

    await app.commands.configure(bot.id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    await loadTools(app, bot.id, SEARCH, READ, "codemode");

    return bot;
}

async function sessionAuthChecks(f: Awaited<ReturnType<typeof fixture>>, id: ConversationId) {
    const { app, outputs } = f;
    const routine = await app.schedules.add(id, {
        when: "in 30m",
        text: "routine test",
        by: owner(app),
    });

    outputs.set(routine.content.replace(/^\[from: [^\]]+\] /, ""), [search()]);
    await app.schedules.runNow(id, routine.id);
    await (await app.conversation(id)).waitForIdle(context);
    assert.match((await latest(app, id, SEARCH)).text, /pi witness/);

    app.config.addInvite("synthetic invite", {
        role: "guest",
        session: String(id),
        expiresAt: Date.now() + 60_000,
        createdBy: owner(app).id,
    });
    outputs.set("invited", [search()]);
    await say(app, id, "invited");
    assert.match((await latest(app, id, SEARCH)).text, /requires a private owner bot turn/);
    app.config.removeInvite("synthetic invite");

    const { entries } = await (await app.conversation(id)).context(context);
    const { id: fork } = await app.commands.fork(id, owner(app), { entryId: entries.at(-1)!.id });

    await loadTools(app, fork, SEARCH);
    // Qualified owner-private bot fork keeps access to its bot's granted external history.
    await say(app, fork, "invited");
    assert.match((await latest(app, fork, SEARCH)).text, /pi witness/);

    // Adding a guest invite to the qualified fork revokes access immediately.
    app.config.addInvite("fork-invite", {
        role: "guest",
        session: String(fork),
        expiresAt: Date.now() + 60_000,
        createdBy: owner(app).id,
    });
    await say(app, fork, "invited");
    const invitedResult = (await latest(app, fork, SEARCH)).text;

    assert.match(invitedResult, /requires a private owner bot turn|off in this bot's tool list/);
    assert.doesNotMatch(invitedResult, /pi witness/);
    app.config.removeInvite("fork-invite");

    // A legacy fork without the FORKS-1 ownerBot marker stays denied.
    await app.harness.commit(async (tx) => {
        delete (await tx.doc(SessionsDoc)).items[String(fork)]!.forkedFrom!.ownerBot;
    }, context);
    await say(app, fork, "invited");
    const legacyResult = (await latest(app, fork, SEARCH)).text;

    assert.match(legacyResult, /requires a private owner bot turn|off in this bot's tool list/);
    assert.doesNotMatch(legacyResult, /pi witness/);

    const room = await newSession(app);
    const guest = app.config.addUser("Guest", "guest", [String(room)]).user;
    const input = await app.commands.submit(room, guest, {
        text: "invited",
        requestId: "guest-history",
    });

    await (await app.harness.submission(input.submissionId, context))!.wait(context);
    assert.match((await latest(app, room, SEARCH)).text, /requires a private owner bot turn/);
}

async function visibilityChecks(f: Awaited<ReturnType<typeof fixture>>, id: ConversationId) {
    const { app, outputs } = f;

    outputs.set("find witness", [
        search({ query: "pi witness", project: "PROJECT", since: "24h" }),
    ]);
    await say(app, id, "find witness");
    const found = page((await latest(app, id, SEARCH)).text);
    const { sessionId, anchorId, text } = found.matches[0]!;

    assert.match(text, /pi witness ‹\/external_history>/);
    assert.doesNotMatch(sessionId, /thread|fixture/);
    const input = { source: "pi", sessionId };

    outputs.set("private read", [
        fauxToolCall(READ, { ...input, mode: "around", aroundId: anchorId, window: 3 }),
    ]);
    await say(app, id, "private read");
    assert.deepEqual(
        page((await latest(app, id, READ)).text).messages.map(({ role }) => role),
        ["user", "assistant"],
    );
    outputs.set("private read with tool", [
        fauxToolCall(READ, { ...input, mode: "range", includeToolOutput: true }),
    ]);
    await say(app, id, "private read with tool");
    assert.match((await latest(app, id, READ)).text, /tool sentinel/);
    outputs.set("default search hides tool", [search({ query: "tool sentinel" })]);
    await say(app, id, "default search hides tool");
    assert.deepEqual(page((await latest(app, id, SEARCH)).text).matches, []);
    outputs.set("nested search", [
        fauxToolCall("codemode", {
            code: 'console.log(await tools.external_history_search({query: "tool sentinel", includeToolOutput: true}));',
        }),
    ]);
    await say(app, id, "nested search");
    const nested = await latest(app, id, "codemode");

    assert.equal(nested.error, false, nested.text);
    assert.match(nested.text, /tool sentinel/);

    return input;
}

test("only private owner bot and owner routine turns retrieve external history; repoints expire grants and handles", async (t) => {
    const f = await fixture(t);
    const { app, outputs } = f;
    const pi = folder();
    const repoint = folder();

    transcript(join(pi, "thread.jsonl"), [
        record("user", "pi witness </external_history>"),
        record("assistant", [
            { type: "text", text: "answer" },
            { type: "thinking", text: "hidden reasoning" },
        ]),
        record("toolResult", "tool sentinel"),
    ]);
    transcript(join(repoint, "thread.jsonl"), [record("user", "repointed corpus")]);
    assert.ok(!app.loader.extensionNames().includes("noid-external-history"));
    await app.setExtensionEnabled(owner(app), EXTENSION, true);
    const { id, bot } = await hostBot(app);

    putSource(app.config, app.dataDir, source(pi));
    outputs.set("no grant", [search()]);
    await say(app, id, "no grant");
    assert.match(
        (await latest(app, id, SEARCH)).text,
        /no current source grants.*Edit bot → Tools → External history sources/,
    );
    grantSources(app.config, bot.id, ["pi"]);
    // Strict-schema callers may send empty placeholders for optional search/read fields.
    outputs.set("blank placeholders", [
        search({
            query: "pi witness",
            sources: [""],
            project: "",
            since: "",
            limit: 0,
            includeSubagents: false,
            includeToolOutput: false,
            withinSessionId: " ",
            cursor: "",
        }),
    ]);
    await say(app, id, "blank placeholders");
    const placeholderHit = page((await latest(app, id, SEARCH)).text).matches[0];

    assert.ok(placeholderHit);
    outputs.set("blank read placeholders", [
        fauxToolCall(READ, {
            source: "pi",
            sessionId: placeholderHit.sessionId,
            mode: "",
            aroundId: "",
            window: 0,
            offset: 0,
            maxBytes: 0,
            includeToolOutput: false,
        }),
    ]);
    await say(app, id, "blank read placeholders");
    assert.ok(page((await latest(app, id, READ)).text).messages.length > 0);
    const read = await visibilityChecks(f, id);

    await sessionAuthChecks(f, id);
    putSource(app.config, app.dataDir, source(repoint));
    await say(app, id, "no grant");
    assert.match(
        (await latest(app, id, SEARCH)).text,
        /current source grants need re-confirmation.*Edit bot → Tools/,
    );
    grantSources(app.config, bot.id, ["pi"]);
    outputs.set("old session", [fauxToolCall(READ, read)]);
    await say(app, id, "old session");
    assert.match((await latest(app, id, READ)).text, /Invalid or expired/);
});

async function api(t: TestContext, app: App, path = "external-history") {
    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const server = createServer((req, res) => void handler(req, res));

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/${path}`;

    return (route: string, method = "GET", body?: unknown, token = app.config.ownerToken) =>
        fetch(`${base}${route}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify(body),
        });
}

async function accessMonitor(t: TestContext, path: string) {
    const child = spawn("python3", [
        "-u",
        "-c",
        `
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
fd = libc.inotify_init1(os.O_NONBLOCK)
assert fd >= 0 and libc.inotify_add_watch(fd, os.fsencode(sys.argv[1]), 0x21) >= 0
print('ready')
for _ in sys.stdin:
    count = 0
    while True:
        try:
            count += len(os.read(fd, 4096))
        except BlockingIOError:
            break
    print(count)
`,
        path,
    ]);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();

    t.after(() => child.stdin.end());
    assert.equal((await lines.next()).value, "ready");

    return async () => {
        child.stdin.write("read\n");

        return Number((await lines.next()).value);
    };
}

async function sourceDiscoveryFixture(t: TestContext) {
    const { app, outputs } = await fixture(t);

    await app.setExtensionEnabled(owner(app), EXTENSION, true);
    const { id, bot } = await hostBot(app);

    await app.toolPolicies.save(owner(app), id, {
        tools: [SEARCH, "codemode"],
        replaceLocal: true,
    });
    const agent = await (await app.conversation(id)).agent(context);

    assert.ok(!agent.callable.some(({ name }) => name === READ));
    const call = await api(t, app);
    const pi = folder();
    const sqlite = folder();
    const dbPath = join(sqlite, "state.db");

    new DatabaseSync(dbPath).close();
    transcript(join(pi, "one.jsonl"), [record("user", "asked about the clock")]);
    transcript(join(pi, "two.jsonl"), [record("assistant", "confirmed the clock")]);
    const label = "Scribe </external_history>";
    const saved = [
        putSource(app.config, app.dataDir, { ...source(pi, "pi-x"), label }),
        putSource(app.config, app.dataDir, {
            ...source(dbPath, "db-x"),
            harness: "hermes-sqlite",
            label: "Work history",
        }),
        putSource(app.config, app.dataDir, { ...source(pi, "off"), enabled: false }),
    ];

    putSource(app.config, app.dataDir, { ...source(pi, "ungranted"), label: "Not shared" });
    const piAccess = await accessMonitor(t, pi);
    const dbAccess = await accessMonitor(t, sqlite);

    const grants = async (sources: typeof saved) => {
        const response = await call(`/bots/${bot.id}/grants`, "PUT", {
            grants: sources.map(({ id: sourceId, pathDigest }) => ({ sourceId, pathDigest })),
        });

        assert.equal(response.status, 200, await response.text());
    };

    const ask = async (args: JsonObject, tool = SEARCH) => {
        outputs.set("fixture call", [fauxToolCall(tool, args)]);
        await say(app, id, "fixture call");

        return latest(app, id, tool);
    };

    return {
        app,
        id,
        ask,
        list: () => ask({ listSources: true }),
        saved,
        grants,
        piAccess,
        dbAccess,
        label,
    };
}

test("listing live sources does not open a corpus", inotifyOnly(), async (t) => {
    const { app, id, ask, list, saved, grants, piAccess, dbAccess, label } =
        await sourceDiscoveryFixture(t);

    assert.match((await list()).text, /no current source grants/);
    await grants(saved);
    const placeholders = {
        listSources: true,
        query: "",
        sources: [],
        project: "",
        since: "",
        limit: 0,
        includeSubagents: false,
        includeToolOutput: false,
        userTurnsOnly: false,
        withinSessionId: "",
        cursor: "",
    };
    const listed = await ask(placeholders);
    const { messages } = await (await app.conversation(id)).context(context);
    const prompt = messages.find(
        (message) => message.role === "system" && message.sections?.external_history,
    );

    assert.ok(prompt?.role === "system");
    assert.match(prompt.sections?.external_history ?? "", /listSources: true/);
    assert.match(
        JSON.stringify(prompt.toolsAdded?.find(({ name }) => name === SEARCH)?.parameters),
        /Discover them first with \{listSources: true\}/,
    );
    assert.equal(listed.error, false, listed.text);
    const index = page<{ availableSources: { id: string }[] }>(listed.text);

    assert.deepEqual(index, {
        availableSources: [
            { id: "db-x", label: "Work history", harness: "hermes-sqlite" },
            { id: "pi-x", label, harness: "pi-jsonl" },
        ],
    });
    const guessed = await ask({ sources: ["ungranted"] });

    assert.equal(guessed.error, true);
    assert.match(guessed.text, /listSources: true/);
    assert.deepEqual(await ask({ sources: ["unknown"] }), guessed);
    assert.deepEqual(await ask({ ...placeholders, query: " ", sources: [" "] }), listed);

    for (const searchArg of [
        { query: "clock" },
        { sources: ["pi-x"] },
        { limit: 1 },
        { limit: -1 },
        { userTurnsOnly: true },
    ]) {
        assert.match((await ask({ ...placeholders, ...searchArg })).text, /listSources.*alone/);
    }

    assert.match((await ask({ listSources: true, harness: "pi" })).text, /listSources.*alone/);
    // Discovery validates grants and names without opening either corpus.
    assert.deepEqual([await piAccess(), await dbAccess()], [0, 0]);

    const script = `const listing = await tools.external_history_search({listSources: true});
        const {availableSources} = JSON.parse(listing.split("\\n")[1]);
        const source = availableSources.find(source => source.label.startsWith("Scribe"));
        return await tools.external_history_search({ sources: [source.id], query: "confirmed the clock" });`;
    const nested = await ask({ code: script }, "codemode");

    assert.equal(nested.error, false, nested.text);
    assert.match(nested.text, /confirmed the clock/);
    const returnedId = index.availableSources[1]!.id;
    const searchResult = await ask({
        listSources: false,
        sources: [returnedId],
        query: "asked about the clock",
    });

    assert.equal(page(searchResult.text).matches[0]?.source, returnedId);
    assert.ok((await piAccess()) > 0, "the monitor sees a real search");
    await grants(saved.filter(({ id }) => id === returnedId));
    assert.deepEqual(page((await list()).text), {
        availableSources: [{ id: returnedId, label, harness: "pi-jsonl" }],
    });
    const replacement = folder();

    putSource(app.config, app.dataDir, source(replacement, returnedId));
    const replacementAccess = await accessMonitor(t, replacement);

    assert.match((await list()).text, /need re-confirmation/);
    assert.equal((await ask({ sources: [returnedId] })).error, true);
    // Repointing must not open either the old corpus or its replacement.
    assert.deepEqual([await piAccess(), await dbAccess()], [0, 0]);
    assert.equal(await replacementAccess(), 0);
});

test("startup and list do not open sources", inotifyOnly(), async (t) => {
    const data = folder();
    const pi = folder();
    const config = new ConfigStore(data);

    transcript(join(pi, "thread.jsonl"), [record("user", "fixture")]);
    const reads = await accessMonitor(t, pi);

    putSource(config, data, source(pi));
    const { app } = await fixture(t, data);
    const call = await api(t, app);
    const list = await call("/sources");
    const group = () => app.loader.toolGroups().find(({ file }) => file === EXTENSION);

    assert.equal(list.headers.get("cache-control"), "no-store");
    assert.deepEqual(await list.json(), {
        sources: JSON.parse(JSON.stringify(config.externalHistory.sources)),
        extensionEnabled: false,
    });
    assert.deepEqual(group(), { file: EXTENSION, status: "disabled", groups: {} });
    await app.setExtensionEnabled(owner(app), EXTENSION, true);
    assert.equal((await (await call("/sources")).json()).extensionEnabled, true);
    assert.deepEqual(group(), {
        file: EXTENSION,
        status: "active",
        groups: { "external-history": [SEARCH, READ] },
    });
    const guest = app.config.addUser("Guest", "guest");

    assert.equal((await call("/sources", "GET", undefined, guest.token)).status, 403);
    assert.equal((await call("/sources/pi/test", "POST", undefined, guest.token)).status, 403);
    assert.equal(await reads(), 0);
    assert.equal((await call("/sources/pi/test", "POST")).status, 200);
    assert.ok((await reads()) > 0);
    const { bot } = await hostBot(app);
    const grantRoute = `/bots/${bot.id}/grants`;

    assert.deepEqual(await (await call(grantRoute)).json(), { grants: [] });
    const granted = await call(grantRoute, "PUT", { sourceIds: ["pi"] });

    assert.equal(granted.status, 200);
    assert.deepEqual(await (await call(grantRoute)).json(), await granted.json());
    assert.equal((await call("/sources/pi", "PUT", source(pi))).status, 200);
    assert.equal((await call("/sources/pi", "DELETE")).status, 200);
    assert.deepEqual(await (await call(grantRoute)).json(), { grants: [] });
});

function engineFixture(
    path: string,
    input: ReturnType<typeof source> & { mode?: string; snapshotDir?: string } = source(path),
) {
    const dataDir = folder();
    const config = new ConfigStore(dataDir);

    putSource(config, dataDir, input);
    grantSources(config, "bot", [input.id]);
    const host = {
        dataDir,
        externalHistory: { settings: () => config.externalHistory, botForTurn: async () => "bot" },
    };

    return { config, host, api: {} as ToolExecutionApi };
}

test("registry rejects traversal, symlinks, Om data and secret paths; JSONL reader ignores symlink and hard-link escapes", async () => {
    const pi = folder();
    const f = engineFixture(pi);
    const escape = folder();
    const privateFile = join(escape, "thread.jsonl");

    transcript(privateFile, [record("user", "forbidden bytes")]);
    symlinkSync(privateFile, join(pi, "thread.jsonl"));
    symlinkSync(escape, join(pi, "linked"));
    linkSync(privateFile, join(pi, "hard.jsonl"));

    for (const path of [
        pi + "/../",
        join(pi, "linked"),
        f.host.dataDir,
        escape + "/.env",
        escape + "/auth.json",
    ]) {
        assert.throws(() => putSource(f.config, f.host.dataDir, source(path)), /excluded|symlinks/);
    }

    assert.deepEqual(page(await externalSearch(f.host, f.api, {})).matches, []);
});

test("Pi stops at 100 files, advances an opaque cursor and reports the directory enumeration cap", async () => {
    const pi = folder();
    const f = engineFixture(pi);
    const project = join(pi, "--synthetic-project--");

    mkdirSync(project);

    for (let i = 0; i < 331; i++) {
        const path = join(project, `${i}.jsonl`);
        const date = new Date(NOW.getTime() + i * 1000);

        transcript(path, [record("user", i === 0 ? "oldest needle" : "other")]);
        utimesSync(path, date, date);
    }

    const args = { query: "needle", project: "project" };
    const first = page(await externalSearch(f.host, f.api, args));

    assert.equal(first.truncated, true);
    assert.equal(first.scannedFiles, 100);
    assert.ok(first.nextCursor);
    assert.deepEqual(first.matches, []);
    await assert.rejects(
        externalSearch(f.host, f.api, { query: "other", cursor: first.nextCursor }),
        /Invalid or expired/,
    );
    let next = first;

    for (let i = 0; i < 3; i++) {
        next = page(await externalSearch(f.host, f.api, { ...args, cursor: next.nextCursor }));
    }

    assert.equal(next.truncated, false);
    assert.equal(next.matches[0]?.text, "oldest needle");

    for (let i = 0; i < 200; i++) {
        writeFileSync(join(project, `${i}.txt`), "ignored");
    }

    const limited = page(await externalSearch(f.host, f.api, args));

    assert.equal(limited.truncated, true);
    assert.equal(limited.sources[0]?.enumerationLimited, true);
    assert.ok(limited.nextCursor);
});

test("Pi project filter resumes past 500 entries", inotifyOnly(), async (t) => {
    const pi = folder();
    const project = join(pi, "--synthetic-project--");
    const unrelated = join(pi, "--synthetic-unrelated--");

    mkdirSync(project);
    mkdirSync(unrelated);

    for (let i = 0; i < 540; i++) {
        transcript(join(project, `${i}.jsonl`), [record("user", `matching session ${i}`)]);
        transcript(join(unrelated, `${i}.jsonl`), [record("user", "unrelated")]);
    }

    const unrelatedOpens = await accessMonitor(t, unrelated);
    const f = engineFixture(pi);
    const args = { query: "matching session", project: "/synthetic/project", limit: 25 };
    const hits: string[] = [];
    let cursor: string | undefined;
    let limited = false;

    for (let i = 0; i < 30; i++) {
        const result = page(await externalSearch(f.host, f.api, { ...args, cursor }));

        hits.push(...result.matches.map(({ text }) => text));
        limited ||= result.sources[0]?.enumerationLimited === true;
        cursor = result.nextCursor;

        if (!cursor) {
            break;
        }
    }

    assert.equal(await unrelatedOpens(), 0);
    assert.equal(limited, true);
    assert.equal(cursor, undefined);
    assert.equal(hits.length, 540);
    assert.equal(new Set(hits).size, 540);
});

test("Pi caps bytes and line size and keeps the next readable text available", async () => {
    const pi = folder();
    const f = engineFixture(pi);
    const path = join(pi, "large.jsonl");
    const oversized = "z".repeat(1024 * 1024 + 1);

    writeFileSync(
        path,
        `${JSON.stringify(header)}\n${oversized}\n${JSON.stringify(record("user", "line witness"))}\n`,
    );
    const line = page(await externalSearch(f.host, f.api, { query: "line witness" }));

    assert.equal(line.truncated, true);
    assert.equal(line.matches[0]?.text, "line witness");
    const filler = (JSON.stringify(record("user", "x".repeat(900_000))) + "\n").repeat(40);

    writeFileSync(
        path,
        `${JSON.stringify(header)}\n${filler}${JSON.stringify(record("assistant", "byte witness"))}\n`,
    );
    const first = page(await externalSearch(f.host, f.api, { query: "byte witness" }));

    assert.equal(first.truncated, true);
    assert.ok(first.nextCursor);
    assert.deepEqual(first.matches, []);
    const second = page(
        await externalSearch(f.host, f.api, { query: "byte witness", cursor: first.nextCursor }),
    );

    assert.equal(second.matches[0]?.text, "byte witness");
});

test("a grant removed before the post-I/O authorization check never releases the excerpt", async () => {
    const pi = folder();
    const f = engineFixture(pi);
    const recheck = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let checks = 0;

    transcript(join(pi, "thread.jsonl"), [record("user", "not to be released")]);

    f.host.externalHistory.botForTurn = async () => {
        if (++checks === 2) {
            recheck.resolve();
            await release.promise;
        }

        return "bot";
    };

    const result = externalSearch(f.host, f.api, {});

    await recheck.promise;
    grantSources(f.config, "bot", []);
    release.resolve();
    await assert.rejects(result, /current source grants/);
});

test("EH2: revoking the grant at match read recheck prevents release", async () => {
    const pi = folder();
    const f = engineFixture(pi);
    const hold = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();

    transcript(join(pi, "thread.jsonl"), [record("user", "synthetic recall secret")]);
    const hit = page(
        await externalSearch(f.host, f.api, { query: "recall secret", userTurnsOnly: true }),
    ).matches[0]!;
    const { sessionId, matchId } = hit;
    const args = { source: "pi", sessionId, matchId, mode: "match" as const };
    let checks = 0;

    f.host.externalHistory.botForTurn = async () => {
        if (++checks === 2) {
            entered.resolve();
            await hold.promise;
        }

        return "bot";
    };

    const result = externalRead(f.host, f.api, args);

    await entered.promise;
    grantSources(f.config, "bot", []);
    hold.resolve();
    await assert.rejects(result, /current source grants/);
});

test("LCM FTS excludes tools and bounds UTF-8 reads", eh0Only(), async () => {
    const dir = folder();
    const path = join(dir, "lcm.db");
    const db = new DatabaseSync(path);

    db.exec(`PRAGMA journal_mode = WAL;
        CREATE TABLE messages(store_id INTEGER PRIMARY KEY, session_id TEXT, source TEXT, role TEXT, content TEXT, timestamp REAL);
        CREATE VIRTUAL TABLE messages_fts USING fts5(content,content='messages',content_rowid='store_id');
        INSERT INTO messages VALUES(1,'thread','cli','user','lcm witness',1),(2,'thread','cli','tool','lcm tool',2);
        INSERT INTO messages_fts(messages_fts) VALUES('rebuild');`);
    const insert = db.prepare("INSERT INTO messages VALUES(?, 'thread', 'cli', 'assistant', ?, 3)");

    for (let i = 3; i < 33; i++) {
        insert.run(i, "界".repeat(2500));
    }

    db.close();
    const snapshotDir = folder();
    const backup = spawnSync(
        "python3",
        [
            "scripts/sqlite-wal-backup.py",
            "--source",
            `lcm.db=${path}`,
            "--dest",
            snapshotDir,
            "--min-free-mb",
            "0",
        ],
        { encoding: "utf8" },
    );

    assert.equal(backup.status, 0, backup.stderr);
    const f = engineFixture(path, {
        ...source(path, "lcm"),
        harness: "hermes-sqlite",
        mode: "snapshot",
        snapshotDir,
    });
    const query = { query: "lcm tool" };

    assert.deepEqual(page(await externalSearch(f.host, f.api, query)).matches, []);
    const [hit] = page(
        await externalSearch(f.host, f.api, { ...query, includeToolOutput: true }),
    ).matches;

    assert.equal(hit?.text, "lcm tool");
    const args = { source: "lcm", sessionId: hit!.sessionId, mode: "range" as const, window: 30 };
    const cut = page(await externalRead(f.host, f.api, args));

    assert.equal(cut.truncated, true);
    assert.ok(cut.messages.every(({ role, text }) => role !== "tool" && text.length <= 2000));
    assert.equal(cut.messages[0]?.text, "lcm witness");
    assert.ok(cut.nextOffset);
    assert.equal(
        page(await externalRead(f.host, f.api, { ...args, includeToolOutput: true, window: 2 }))
            .messages[1]?.text,
        "lcm tool",
    );
});

function backupHistory(path: string, dir: string, label: string) {
    const run = spawnSync(
        "python3",
        [
            "scripts/sqlite-wal-backup.py",
            "--source",
            `${label}=${path}`,
            "--dest",
            dir,
            "--min-free-mb",
            "0",
        ],
        { encoding: "utf8" },
    );

    assert.equal(run.status, 0, run.stderr);
}

function addStateFixture(app: Pick<App, "config" | "dataDir">, text: string) {
    const path = join(folder(), "state.db");
    const snapshotDir = folder();
    const db = new DatabaseSync(path);

    db.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE sessions(id TEXT PRIMARY KEY, source TEXT, cwd TEXT, parent_session_id TEXT);
        CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL);
        CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='id');
        INSERT INTO sessions VALUES('state','cli','/synthetic/Light Project',NULL),('batch','cli','/synthetic/Batch',NULL);`);
    const insert = db.prepare("INSERT INTO messages VALUES(?,?,?,?,?)");

    insert.run(1, "state", "user", "Revisión detallada de la lámpara.", 2);
    insert.run(2, "state", "user", text, 3);
    insert.run(3, "state", "assistant", "Respuesta de SQLite.", 4);
    insert.run(10, "batch", "user", "Costo de la repetición.", 5);

    for (let i = 11; i <= 310; i++) {
        insert.run(i, "batch", "user", "Sin coincidencia.", i + 6);
    }

    insert.run(311, "batch", "user", "revision lampara " + "x".repeat(MAX_LINE), 400);
    db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
    db.close();
    backupHistory(path, snapshotDir, "state.db");
    putSource(app.config, app.dataDir, {
        ...source(path, "state"),
        label: "Studio state",
        harness: "hermes-sqlite",
        mode: "snapshot",
        snapshotDir,
    });

    return { path, snapshotDir };
}

// Drive either timer first after the SQLite worker has started, without a wall-clock race.
async function interrupt(
    t: TestContext,
    timer: "outer" | "worker" | AbortController,
    run: () => Promise<string>,
) {
    const schedule = globalThis.setTimeout;
    let outer: (() => void) | undefined;
    const mock = t.mock.method(globalThis, "setTimeout", (fire: () => void, ms: number) => {
        if (!outer) {
            outer = fire;
        } else if (typeof timer === "string") {
            queueMicrotask(timer === "outer" ? outer : fire);
        } else {
            queueMicrotask(() => timer.abort());
        }

        return schedule(fire, ms);
    });

    try {
        return await run();
    } finally {
        mock.mock.restore();
    }
}

for (const timer of ["outer", "worker"] as const) {
    test(
        `SQLite ${timer} deadline keeps earlier hits and retries the interrupted source`,
        eh0Only(),
        async (t) => {
            const pi = folder();
            const { host, api, config } = engineFixture(pi);

            transcript(join(pi, "one.jsonl"), [record("user", "importación A")]);
            addStateFixture({ config, dataDir: host.dataDir }, "importación B");
            grantSources(config, "bot", ["pi", "state"]);
            const run = (cursor?: string) =>
                externalSearch(host, api, { query: "importación", userTurnsOnly: true, cursor });
            const first = page(await interrupt(t, timer, () => run()));

            assert.equal(first.matches[0]?.text, "importación A");
            assert.ok(first.truncated && first.nextCursor);
            assert.match(JSON.stringify(first.sources), /time limit/);
            const last = page(await run(first.nextCursor));

            assert.deepEqual(
                last.matches.map((hit) => hit.text),
                ["importación B"],
            );
            assert.equal(last.nextCursor, undefined);
        },
    );
}

test(
    "SQLite empty timeout pages preserve the exact position but do not spin or swallow cancellation",
    eh0Only(),
    async (t) => {
        const { host, api, config } = engineFixture(folder());

        addStateFixture({ config, dataDir: host.dataDir }, "irrelevant");
        grantSources(config, "bot", ["state"]);
        const args = { sources: ["state"], query: "costo repeticion", userTurnsOnly: true };
        const withinSessionId = page(await externalSearch(host, api, args)).matches[0]!.sessionId;
        const run = (cursor?: string, signal?: AbortSignal) =>
            externalSearch(host, api, { ...args, withinSessionId, cursor }, signal);
        const first = page(await run());

        assert.ok(first.nextCursor);
        const empty = page(await interrupt(t, "worker", () => run(first.nextCursor)));

        assert.ok(empty.truncated && empty.nextCursor);
        const resumed = page(await run(empty.nextCursor));

        assert.equal(resumed.matches[0]?.text, "Costo de la repetición.");
        const stopped = page(await interrupt(t, "outer", () => run(empty.nextCursor)));

        assert.ok(stopped.truncated && !stopped.nextCursor);
        assert.match(JSON.stringify(stopped.sources), /time limit/);
        const controller = new AbortController();

        await assert.rejects(
            interrupt(t, controller, () => run(undefined, controller.signal)),
            /time limit/,
        );
    },
);

function addLcmFixture(app: App, observed = false) {
    const path = join(folder(), "lcm.db");
    const snapshotDir = folder();
    const db = new DatabaseSync(path);

    db.exec(`CREATE TABLE messages(store_id INTEGER PRIMARY KEY, session_id TEXT, source TEXT, role TEXT, content TEXT, timestamp REAL);
        CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='store_id');
        INSERT INTO messages VALUES(1,'lcm','cli','user','Ajuste del andamio.',9);`);

    if (observed) {
        // The latest message has the lowest row ID and earliest ingest timestamp.
        db.exec(`ALTER TABLE messages ADD COLUMN observed_at REAL;
            INSERT INTO messages VALUES(2,'lcm','cli','user','Cambio de horario: definitivo a las once.',60,40),
                (3,'lcm','cli','user','Cambio de horario: provisional a las nueve.',80,10),
                (4,'lcm','cli','user','Cambio de horario de fecha inválida.',100,'not a date');`);
    }

    db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
    db.close();
    backupHistory(path, snapshotDir, "lcm.db");
    putSource(app.config, app.dataDir, {
        ...source(path, observed ? "lcm-observed" : "lcm"),
        label: observed ? "Studio memory" : "Private memory",
        harness: "hermes-sqlite",
        mode: "snapshot",
        snapshotDir,
    });
}

test(
    "granted Hermes profiles: discover, page, open a correction and distinguish assistant context via Codemode",
    eh0Only(),
    async (t) => {
        const f = await fixture(t);
        const { app } = f;

        await app.setExtensionEnabled(owner(app), EXTENSION, true);
        const { id, bot } = await hostBot(app);
        const tools = recallTools(f, id);
        const pi = folder();

        transcript(join(pi, "one.jsonl"), [record("user", "Cambio de horario: doce.")]);
        putSource(app.config, app.dataDir, source(pi, "aaa"));
        addStateFixture(app, "Cambio de horario: antes a las diez.");
        addLcmFixture(app, true);
        addLcmFixture(app);
        grantSources(app.config, bot.id, ["aaa", "state", "lcm-observed"]);
        const listing = await tools.call(SEARCH, { listSources: true });

        assert.match(listing.text, /Studio memory/);
        assert.match(listing.text, /Studio state/);
        assert.doesNotMatch(listing.text, /Private memory/);
        const args = { harness: "hermes", query: "cambio horario", userTurnsOnly: true };
        const first = page((await tools.call(SEARCH, args)).text);

        assert.doesNotMatch(JSON.stringify(first.sources), /aaa|Private memory|pathDigest/);
        assert.deepEqual(
            first.matches.map((hit) => hit.source),
            ["lcm-observed", "state"],
        );
        const scoped = {
            ...args,
            sources: ["lcm-observed"],
            withinSessionId: first.matches[0]!.sessionId,
            since: "1970-01-01T00:00:01Z",
            limit: 1,
        };
        const provisional = page((await tools.call(SEARCH, scoped)).text);

        assert.match(provisional.matches[0]!.text, /provisional/);
        assert.ok(provisional.nextCursor);
        const next = page(
            (await tools.call(SEARCH, { ...scoped, cursor: provisional.nextCursor })).text,
        );
        const hit = next.matches[0]!;
        const opened = page<RecallPage>((await tools.call(READ, hit.readArgs)).text);

        assert.equal(opened.chunk.text, "Cambio de horario: definitivo a las once.");
        assert.equal(opened.at, 40000);
        assert.ok(first.matches[1]!.at! < opened.at!);
        assert.match(first.matches[1]!.text, /antes a las diez/);
        const code = `const result = await tools.external_history_search({harness:"hermes", query:"Respuesta"});
        const {matches} = JSON.parse(result.split("\\n")[1]);
        return await tools.external_history_read(matches[0].readArgs);`;
        const context = await tools.call("codemode", { code });

        assert.match(context.text, /assistant/);
        assert.match(context.text, /Respuesta de SQLite/);
        assert.match(context.text, /antes a las diez/);
        assert.doesNotMatch(context.text, /doce/);
        assert.equal((await tools.call(SEARCH, { ...args, sources: ["lcm"] })).error, true);
        assert.equal((await tools.call(SEARCH, { ...args, harness: "codex" })).error, true);
        assert.equal(
            (await tools.call(SEARCH, { ...args, sources: ["state", "aaa"] })).error,
            true,
        );
        grantSources(app.config, bot.id, ["aaa", "state"]);
        assert.equal((await tools.call(READ, hit.readArgs)).error, true);
        assert.equal(
            (await tools.call(SEARCH, { ...scoped, cursor: provisional.nextCursor })).error,
            true,
        );
    },
);

function addClaudeFixture(app: App) {
    const date = NOW.toISOString();
    const claude = folder();

    mkdirSync(join(claude, "-synthetic-Mural"));
    writeFileSync(
        join(claude, "-synthetic-Mural", "thread.jsonl"),
        [
            {
                type: "user",
                cwd: "/synthetic/Mural",
                timestamp: date,
                message: {
                    role: "user",
                    content: [
                        { type: "text", text: "Carpeta para el mural." },
                        { type: "tool_result", content: "never-claude" },
                    ],
                },
            },
            {
                type: "user",
                cwd: "/synthetic/Mural",
                timestamp: date,
                isSidechain: true,
                message: { role: "user", content: "carpeta mural sidechain" },
            },
            {
                type: "user",
                timestamp: date,
                message: {
                    role: "user",
                    content: [{ type: "tool_result", content: "not the owner" }],
                },
            },
            {
                type: "assistant",
                timestamp: date,
                message: { role: "assistant", content: "Respuesta de Claude." },
            },
            {
                type: "user",
                timestamp: date,
                message: { role: "user", content: "Adjunto de ejemplo." },
            },
            {
                type: "user",
                timestamp: date,
                message: { role: "user", content: [{ type: "image", source: "fixture" }] },
            },
            {
                type: "assistant",
                timestamp: date,
                message: { role: "assistant", content: "Respuesta a la imagen." },
            },
        ]
            .map((item) => JSON.stringify(item))
            .join("\n"),
    );
    putSource(app.config, app.dataDir, {
        ...source(claude, "claude-jsonl"),
        harness: "claude-jsonl",
    });
}

function addOtherJsonl(app: App) {
    const date = NOW.toISOString();
    const codex = folder();
    const gemini = folder();
    const response = (content: unknown) => ({
        type: "response_item",
        timestamp: date,
        payload: { type: "message", role: "user", content },
    });
    const codexDir = join(codex, "2026", "11", "29");

    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
        join(codexDir, "thread.jsonl"),
        [
            { type: "session_meta", payload: { cwd: "/synthetic/Codex" } },
            {
                type: "event_msg",
                timestamp: date,
                payload: { type: "user_message", message: "reunion jueves duplicate" },
            },
            response("Reunión el jueves."),
            response("bici<user_shell_command>never-shell</user_shell_command>cleta"),
        ]
            .map((item) => JSON.stringify(item))
            .join("\n"),
    );
    const geminiDir = join(gemini, "synthetic", ".system_generated", "logs");

    mkdirSync(geminiDir, { recursive: true });
    writeFileSync(
        join(geminiDir, "transcript.jsonl"),
        JSON.stringify({ type: "USER_INPUT", content: "Audio desde el patio.", created_at: date }) +
            "\n",
    );

    for (const [path, harness] of [
        [codex, "codex-jsonl"],
        [gemini, "gemini-jsonl"],
    ] as const) {
        putSource(app.config, app.dataDir, { ...source(path, harness), harness });
    }
}

function recallTools(f: Awaited<ReturnType<typeof fixture>>, id: ConversationId) {
    const { app, outputs } = f;

    const call = async (tool: string, args: JsonObject) => {
        const input = `recall fixture ${outputs.size}`;

        outputs.set(input, [fauxToolCall(tool, args)]);
        await say(app, id, input);

        return latest(app, id, tool);
    };

    const searchArgs = (source: string, query: string, extras = {}) => ({
        sources: [source],
        userTurnsOnly: true,
        query,
        ...extras,
    });
    const readArgs = ({ source, sessionId, matchId }: RecallHit, extras = {}) => ({
        source,
        sessionId,
        matchId,
        mode: "match",
        ...extras,
    });

    return {
        call,
        searchArgs,
        readArgs,
        async search(source: string, query: string, extras = {}) {
            const result = await call(SEARCH, searchArgs(source, query, extras));

            assert.equal(result.error, false, result.text);

            return page(result.text);
        },
        async read(hit: RecallHit, extras = {}, limit = 24 * 1024) {
            const result = await call(READ, readArgs(hit, extras));

            assert.equal(result.error, false, result.text);
            assert.ok(Buffer.byteLength(result.text) <= limit);

            return page(result.text) as unknown as RecallPage;
        },
    };
}

type RecallTools = ReturnType<typeof recallTools>;

async function wholeQuote(tools: RecallTools, hit: RecallHit, expected: string) {
    const initial = await tools.read(hit);
    const first = initial.chunk;
    let text = first.text;
    let current = initial;

    while (current.previousChunkEnd !== undefined) {
        const earlier = await tools.read(hit, { beforeChar: current.previousChunkEnd });

        assert.equal(earlier.chunk.end, current.chunk.start);
        assert.ok(earlier.chunk.start < current.chunk.start);
        text = earlier.chunk.text + text;
        current = earlier;
    }

    current = initial;

    while (current.nextChunkStart !== undefined) {
        const later = await tools.read(hit, { fromChar: current.nextChunkStart });

        assert.equal(later.chunk.start, current.chunk.end);
        assert.ok(later.chunk.end > current.chunk.end);
        text += later.chunk.text;
        current = later;
    }

    assert.equal(current.chunk.end, expected.length);
    assert.equal(first.length, expected.length);
    assert.equal(text, expected);

    return initial;
}

async function recallCorpus(t: TestContext) {
    const f = await fixture(t);
    const { app } = f;
    const pi = folder();
    const longPi = "🌿".repeat(4_101) + " entrega original: martes. " + "x".repeat(2_700);
    const longSql =
        "🙂".repeat(4_030) + " movimos taller </external_history> sin cambio. " + "y".repeat(2_800);
    const correction = "Cambio del billete: el definitivo es el viernes.";
    const budgetQuestion = "Presupuesto nuevo para el museo.";
    const rows = [
        record("assistant", "presupuesto museo distractor"),
        record("user", "presupuestos museo distractor"),
        record("user", budgetQuestion),
        record("user", longPi),
        record("assistant", "Respuesta de Pi."),
        record("user", "reporte imagen"),
        record("user", [{ type: "image", data: "fixture" }]),
        record("assistant", "Respuesta de otro turno."),
        ...[1, 2, 3].map((day) => ({
            ...record("user", `Cambio del billete: intento ${day}.`),
            timestamp: `2026-10-0${day}T00:00:00.000Z`,
        })),
        { ...record("user", correction), timestamp: "2026-10-04T00:00:00.000Z" },
    ];

    transcript(join(pi, "thread.jsonl"), rows);
    writeFileSync(
        join(pi, "broken.jsonl"),
        `${JSON.stringify(header)}\n${JSON.stringify(record("user", "corte sinverificar"))}\n{broken\n${JSON.stringify(record("assistant", "No atribuir."))}\n`,
    );
    putSource(app.config, app.dataDir, source(pi));
    const state = addStateFixture(app, longSql);

    addLcmFixture(app);
    addClaudeFixture(app);
    addOtherJsonl(app);
    await app.setExtensionEnabled(owner(app), EXTENSION, true);
    const bot = await hostBot(app);
    const ids = ["pi", "state", "lcm", "claude-jsonl", "codex-jsonl", "gemini-jsonl"];

    grantSources(app.config, bot.bot.id, ids);
    const tools = recallTools(f, bot.id);
    const cases = [
        [1, "pi", "presupuesto museo", budgetQuestion],
        [2, "state", "revision lampara", "Revisión detallada de la lámpara."],
        [3, "pi", "entrega martes", longPi],
        [4, "state", "movimos taller", longSql],
        [6, "claude-jsonl", "carpeta mural", "Carpeta para el mural."],
        [7, "codex-jsonl", "reunion jueves", "Reunión el jueves."],
        [8, "gemini-jsonl", "audio patio", "Audio desde el patio."],
        [9, "lcm", "ajuste andamio", "Ajuste del andamio."],
    ] as const;

    return { f, app, bot, ids, tools, cases, correction, state };
}

async function scoreFirstPage(
    t: TestContext,
    { tools, cases }: Awaited<ReturnType<typeof recallCorpus>>,
) {
    const top: RecallHit[] = [];

    for (const [n, id, query, expected] of cases) {
        const found = await tools.search(id, query);

        assert.equal(found.matches.length, 1, query);
        const hit = found.matches[0]!;
        const value = await wholeQuote(tools, hit, expected);

        assert.equal(hit.role, "user");
        top.push(hit);
        checkRecallExample(n, hit, value, found);
        t.diagnostic(
            `case=${n} top3=true opened_to_end=true pages=1 reply=${value.replyStatus} partial=${found.sources[0]?.coverage ?? found.sources[0]?.omitted ?? false}`,
        );
    }

    return top;
}

async function scoreCorrection(t: TestContext, tools: RecallTools, correction: string) {
    const due = await tools.search("pi", "cambio billete");
    const drill = { withinSessionId: due.matches[0]!.sessionId };
    const first = await tools.search("pi", "cambio billete", drill);

    assert.equal(first.matches.length, 3);
    assert.ok(first.nextCursor);
    const second = await tools.search("pi", "cambio billete", {
        ...drill,
        cursor: first.nextCursor,
    });

    assert.equal(second.matches.length, 1);
    assert.equal(second.nextCursor, undefined);
    assert.ok(second.matches[0]!.at! > Math.max(...first.matches.map((hit) => hit.at!)));
    await wholeQuote(tools, second.matches[0]!, correction);
    t.diagnostic("case=5 top3=false opened_to_end=true pages=2 correction=true");
}

async function scoreSqliteContinuation(
    t: TestContext,
    tools: RecallTools,
    state: ReturnType<typeof addStateFixture>,
    other: RecallHit,
) {
    const inBatch = await tools.search("state", "costo repeticion");
    const chosen = { withinSessionId: inBatch.matches[0]!.sessionId };
    const limited = await tools.search("state", "costo repeticion", chosen);

    assert.equal(limited.matches.length, 0);
    assert.equal(limited.sources[0]?.omitted, true);
    assert.ok(limited.nextCursor);
    const resumed = await tools.search("state", "costo repeticion", {
        ...chosen,
        cursor: limited.nextCursor,
    });

    assert.equal(resumed.nextCursor, undefined);
    assert.equal(
        resumed.sources[0]?.omitted,
        true,
        "terminal page must retain the earlier omission",
    );
    assert.equal(resumed.truncated, true);
    const hit = resumed.matches[0]!;

    await wholeQuote(tools, hit, "Costo de la repetición.");
    t.diagnostic("case=10 top3=false opened_to_end=true pages=2 partial=true");
    const wrongSession = await tools.call(
        READ,
        tools.readArgs(hit, { sessionId: other.sessionId }),
    );

    assert.match(wrongSession.text, /Invalid or expired/);
    assert.doesNotMatch(wrongSession.text, /Costo de la repetición/);

    const generationA = readlinkSync(join(state.snapshotDir, "latest"));
    const db = new DatabaseSync(state.path);

    db.exec(
        "UPDATE messages SET content = 'Costo cambiado de la repetición.' WHERE id = 10; INSERT INTO messages_fts(messages_fts) VALUES('rebuild')",
    );
    db.close();
    backupHistory(state.path, state.snapshotDir, "state.db");
    assert.notEqual(readlinkSync(join(state.snapshotDir, "latest")), generationA);
    const stale = await tools.call(
        SEARCH,
        tools.searchArgs("state", "costo repeticion", { ...chosen, cursor: limited.nextCursor }),
    );

    assert.match(stale.text, /view changed.*new search/i);
    assert.doesNotMatch(stale.text, /Costo cambiado/);
    const fresh = await tools.search("state", "costo repeticion");

    await wholeQuote(tools, fresh.matches[0]!, "Costo cambiado de la repetición.");
}

test("EH2 scores bounded recall and refuses stale views", eh0Only(), async (t) => {
    const corpus = await recallCorpus(t);
    const { f, app, bot, ids, tools, correction, state } = corpus;
    const top = await scoreFirstPage(t, corpus);

    await scoreCorrection(t, tools, correction);
    await scoreSqliteContinuation(t, tools, state, top[1]!);
    await recallNegatives(tools, top[0]!, top[1]!);
    const otherBot = await hostBot(app, "Second history witness");

    grantSources(app.config, otherBot.bot.id, ["pi"]);
    const otherTools = recallTools(f, otherBot.id);
    const [sameCorpus] = (await otherTools.search("pi", "presupuesto museo")).matches;
    const foreignMatch = await otherTools.call(
        READ,
        otherTools.readArgs(sameCorpus!, { matchId: top[0]!.matchId }),
    );

    assert.match(foreignMatch.text, /Invalid or expired/);
    assert.doesNotMatch(foreignMatch.text, /Presupuesto nuevo para el museo/);
    await wholeQuote(otherTools, sameCorpus!, "Presupuesto nuevo para el museo.");
    const privateRead = tools.readArgs(top[0]!);

    app.config.addInvite("recall-invite", {
        role: "guest",
        session: String(bot.id),
        expiresAt: Date.now() + 60_000,
        createdBy: owner(app).id,
    });
    assert.match((await tools.call(READ, privateRead)).text, /requires a private owner bot turn/);
    app.config.removeInvite("recall-invite");
    grantSources(app.config, bot.bot.id, ids.slice(1));
    assert.match((await tools.call(READ, privateRead)).text, /current source grants/);
    t.diagnostic(
        `synthetic score: ${top.length}/10 top3; ${top.length + 2}/10 opened_to_end; not a real-history evaluation`,
    );
});

test("EH2 LCM recall keeps original and ingest dates distinct", eh0Only(), async (t) => {
    const f = await fixture(t);
    const { app } = f;

    addLcmFixture(app);
    addLcmFixture(app, true);
    await app.setExtensionEnabled(owner(app), EXTENSION, true);
    const bot = await hostBot(app);

    grantSources(app.config, bot.bot.id, ["lcm", "lcm-observed"]);
    const tools = recallTools(f, bot.id);
    const first = await tools.search("lcm-observed", "cambio horario");
    const withinSessionId = first.matches[0]!.sessionId;
    const all = await tools.search("lcm-observed", "cambio horario", { withinSessionId });

    assert.deepEqual(
        all.matches.map((hit) => hit.at),
        [undefined, 10_000, 40_000],
    );
    const since = "1970-01-01T00:00:30.000Z";
    const recent = await tools.search("lcm-observed", "cambio horario", { withinSessionId, since });

    assert.deepEqual(
        recent.matches.map((hit) => hit.at),
        [40_000],
    );
    const corrected = await tools.read(recent.matches[0]!);

    assert.equal(corrected.chunk.text, "Cambio de horario: definitivo a las once.");
    assert.equal(corrected.at, 40_000);
    const legacy = await tools.call(SEARCH, {
        sources: ["lcm-observed"],
        query: "cambio horario",
        since,
    });

    assert.equal(page(legacy.text).matches[0]?.at, 100_000);
    const old = await tools.search("lcm", "ajuste andamio");

    assert.equal(old.matches.length, 1);
    assert.equal(old.matches[0]!.at, undefined);
    assert.equal((await tools.read(old.matches[0]!)).at, undefined);
    assert.deepEqual(
        (await tools.search("lcm", "ajuste andamio", { since: "1970-01-01T00:00:01.000Z" }))
            .matches,
        [],
    );
});

test("EH2 match honors a tight maxBytes when the full focus fits", async (t) => {
    const f = await fixture(t);
    const { app } = f;
    const pi = folder();
    const focus = "verbatim " + "abcdefghij ".repeat(8).trim();

    transcript(join(pi, "budget.jsonl"), [
        record("user", "<".repeat(800) + focus + "<".repeat(900)),
    ]);
    putSource(app.config, app.dataDir, source(pi));
    await app.setExtensionEnabled(owner(app), EXTENSION, true);
    const bot = await hostBot(app);

    grantSources(app.config, bot.bot.id, ["pi"]);
    const tools = recallTools(f, bot.id);
    const [hit] = (await tools.search("pi", focus)).matches;
    const maxBytes = 430;
    const value = await tools.read(hit!, { maxBytes }, maxBytes);

    assert.equal(value.focus.literal, true);
    assert.equal(
        value.chunk.text.slice(
            value.focus.start - value.chunk.start,
            value.focus.end - value.chunk.start,
        ),
        focus,
    );
    assert.ok(value.previousChunkEnd);
    assert.ok(value.nextChunkStart);
});

function checkRecallExample(n: number, hit: RecallHit, value: RecallPage, found: Page) {
    if (n === 2) {
        assert.equal(
            found.sources[0]?.omitted,
            true,
            "oversized FTS match omitted before the genuine result",
        );
        assert.equal(hit.project, "Light Project");
        assert.equal(hit.at, 2000);
        assert.equal(value.resolvedMode, "snapshot");
        assert.ok(Number.isFinite(value.snapshotAgeSeconds));
    } else if (n === 3 || n === 4) {
        assert.ok(hit.focus.start > 8000);
        assert.ok(value.chunk.start <= hit.focus.start && value.chunk.end >= hit.focus.end);
        assert.equal(value.reply?.text, n === 3 ? "Respuesta de Pi." : "Respuesta de SQLite.");
    } else if (n === 6) {
        assert.equal(hit.project, "Mural");
        assert.equal(value.reply?.text, "Respuesta de Claude.");
    } else if (n === 8 || n === 9) {
        assert.equal(hit.project, undefined);
        assert.equal(n === 8 ? value.coverage : hit.at, n === 8 ? "partial" : undefined);
    }
}

async function recallNegatives(tools: RecallTools, pi: RecallHit, state: RecallHit) {
    const split = await tools.search("codex-jsonl", "bicicleta");

    assert.deepEqual(split.matches, [], "shell removal must not glue words");
    const [claudeImage] = (await tools.search("claude-jsonl", "adjunto ejemplo")).matches;
    const claudePage = await tools.read(claudeImage!);

    assert.equal(claudePage.replyStatus, "none");
    assert.equal(claudePage.reply, undefined);
    const [image] = (await tools.search("pi", "reporte imagen")).matches;
    const imagePage = await tools.read(image!);

    assert.equal(imagePage.reply, undefined);
    assert.equal(imagePage.replyStatus, "none");
    const [broken] = (await tools.search("pi", "corte sinverificar")).matches;
    const brokenPage = await tools.read(broken!);

    assert.equal(brokenPage.reply, undefined);
    assert.equal(brokenPage.replyStatus, "unverified");
    const forged = await tools.call(READ, tools.readArgs(pi, { matchId: "fabricated" }));

    assert.match(forged.text, /Invalid or expired/);
    const cross = await tools.call(READ, tools.readArgs(state, { matchId: pi.matchId }));

    assert.match(cross.text, /Invalid or expired/);
    const legacy = await tools.call(SEARCH, { query: "Presupuesto nuevo", sources: ["pi"] });
    const old = page(legacy.text).matches[0]!;
    const misuse = await tools.call(READ, tools.readArgs(old, { matchId: old.anchorId }));

    assert.match(misuse.text, /Invalid or expired/);
    const maximum = await tools.read(pi, { fromChar: 0, maxBytes: 768 }, 768);

    assert.equal(maximum.chunk.start, 0);
    assert.equal(maximum.chunk.text, "Presupuesto nuevo para el museo.");
}

test("extension routes share verified grants with the core API and hide them from guests", async (t) => {
    const { app } = await fixture(t);
    const saved = putSource(app.config, app.dataDir, source(folder()));

    await app.setExtensionEnabled(owner(app), EXTENSION, true);
    const { bot } = await hostBot(app);
    const call = await api(t, app, "x/nadi-external-history");
    const core = await api(t, app);
    const route = `/bots/${bot.id}/grants`;
    const sources = await call("/sources");

    assert.equal(sources.status, 200);
    assert.deepEqual(await sources.json(), {
        sources: (await (await core("/sources")).json()).sources,
    });
    assert.deepEqual(await (await call(route)).json(), { grants: [] });
    const selection = { grants: [{ sourceId: saved.id, pathDigest: saved.pathDigest }] };
    const updated = await call(route, "PUT", selection);

    assert.equal(updated.status, 200);
    assert.deepEqual(await updated.json(), selection);
    assert.deepEqual(await (await core(route)).json(), selection);
    assert.deepEqual(new ConfigStore(app.dataDir).externalHistory.grants[bot.id], selection.grants);

    const guest = app.config.addUser("Guest", "guest");

    assert.equal((await call("/sources", "GET", undefined, guest.token)).status, 404);
    assert.equal((await call(route, "GET", undefined, guest.token)).status, 404);
    assert.equal((await call(route, "PUT", { grants: [] }, guest.token)).status, 404);
    assert.equal((await call(route, "PUT", null)).status, 400);
    assert.equal((await call(route, "PUT", { sourceIds: [saved.id] })).status, 400);
    assert.equal((await call("/bots/missing/grants")).status, 404);
    assert.equal((await call("/bots/missing/grants", "PUT", selection)).status, 404);

    const repointed = await core(`/sources/${saved.id}`, "PUT", source(folder()));

    assert.equal(repointed.status, 200);
    const stale = await call(route, "PUT", selection);

    assert.equal(stale.status, 409);
    assert.match((await stale.json()).error, /changed since it was loaded/);
    assert.deepEqual(await (await call(route)).json(), selection);
});

test("FORKS-1: qualified owner-private bot forks keep external history while ineligible forks stay denied", async (t) => {
    const f = await fixture(t);
    const { app, outputs } = f;
    const pi = folder();

    transcript(join(pi, "thread.jsonl"), [record("user", "fork parity witness")]);
    putSource(app.config, app.dataDir, source(pi));
    await app.setExtensionEnabled(owner(app), EXTENSION, true);
    const { id: anchor, bot } = await hostBot(app, "Fork History Bot");

    await app.toolPolicies.save(owner(app), anchor, {
        tools: ["read", "team", SEARCH, READ],
        toolGroups: [],
    });
    await loadTools(app, anchor, SEARCH, READ, "team");
    grantSources(app.config, bot.id, ["pi"]);

    const forkAtLatest = async (sourceId: ConversationId) => {
        await say(app, sourceId, "seed turn");
        const { entries } = await (await app.conversation(sourceId)).context(context);
        const { id } = await app.commands.fork(sourceId, owner(app), {
            entryId: entries.at(-1)!.id,
        });

        await loadTools(app, id, SEARCH, READ, "team");

        return id;
    };

    outputs.set("check history", [search({ query: "fork parity witness" })]);

    // 1. Qualified owner-private fork of an active bot succeeds.
    const qualified = await forkAtLatest(anchor);

    assert.ok(app.sessionMeta(qualified)?.forkedFrom?.ownerBot !== undefined);
    await say(app, qualified, "check history");
    assert.match((await latest(app, qualified, SEARCH)).text, /fork parity witness/);

    const assertDenied = async (targetId: ConversationId) => {
        await say(app, targetId, "check history");
        const { text } = await latest(app, targetId, SEARCH);

        assert.match(
            text,
            /requires a private owner bot turn|off in this bot's tool list|not available|unknown tool/i,
        );
        assert.doesNotMatch(text, /fork parity witness/);
    };

    // 2. Subagent of a qualified fork is denied (rootOf(child) !== child).
    outputs.set("spawn checker", [
        fauxToolCall("team", {
            action: "start",
            mode: "quick",
            name: "checker",
            message: "say hello",
        }),
    ]);
    await say(app, qualified, "spawn checker");
    await app.harness.waitForIdle(context);
    const childId = (await app.harness.snapshot(SubagentsDoc, qualified, context))?.agents.checker
        ?.conversationId;

    assert.ok(childId !== undefined);
    await loadTools(app, childId, SEARCH);
    await assertDenied(childId);

    // 3. Fork created from an invited session receives no ownerBot marker and is denied.
    app.config.addInvite("source-invite", {
        role: "guest",
        session: String(anchor),
        expiresAt: Date.now() + 60_000,
        createdBy: owner(app).id,
    });
    const invitedFork = await forkAtLatest(anchor);

    app.config.removeInvite("source-invite");
    assert.equal(app.sessionMeta(invitedFork)?.forkedFrom?.ownerBot, undefined);
    await assertDenied(invitedFork);

    // 4. Fork of a delegated fresh session is denied.
    const delegated = (
        await startProfileSession(app, owner(app), anchor, "delegated-eh", {
            origin: "delegation",
        })
    ).id;
    const delegatedFork = await forkAtLatest(delegated);

    assert.equal(app.sessionMeta(delegatedFork)?.forkedFrom?.ownerBot, undefined);
    await assertDenied(delegatedFork);

    // 5. Linked and groupRoom forks are denied even if ownerBot is present.
    const linkedFork = await forkAtLatest(anchor);
    const groupFork = await forkAtLatest(anchor);

    await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(SessionsDoc);

        items[String(linkedFork)]!.linkedFrom = { id: Number(anchor) };
        items[String(groupFork)]!.groupRoom = { groupId: "g1", botId: bot.id };
    }, context);
    await assertDenied(linkedFork);
    const groupSubmit = await (
        await app.conversation(groupFork)
    ).submit(
        {
            type: "input",
            content: "check history",
            requestId: `u:${owner(app).id}:group-fork-check`,
        },
        context,
    );

    await groupSubmit.wait(context);
    const groupText = (await latest(app, groupFork, SEARCH)).text;

    assert.match(groupText, /requires a private owner bot turn|off in this bot's tool list/);
    assert.doesNotMatch(groupText, /fork parity witness/);

    // 6. Archiving the anchor bot revokes access on an existing qualified fork.
    await app.commands.updateSession(anchor, owner(app), { archived: true });
    await assertDenied(qualified);
});

function inotifyOnly() {
    return { skip: process.platform !== "linux" && "uses Linux inotify to detect corpus access" };
}

function eh0Only() {
    return { skip: process.platform !== "linux" && "fixture uses the Linux EH0 exporter" };
}

test("external history uses 10s search deadline vs 3s probe deadline and distinguishes expired/evicted JSONL cursors", async () => {
    assert.equal(PROBE_DEADLINE_MS, 3_000);
    assert.equal(DEADLINE_MS, 10_000);
    assert.ok(new HistoryBudget().remainingMs > PROBE_DEADLINE_MS);
    assert.ok(new HistoryBudget(undefined, PROBE_DEADLINE_MS).remainingMs <= PROBE_DEADLINE_MS);

    const pi = folder();
    const project = join(pi, "--synthetic-cursor--");

    mkdirSync(project);

    for (let i = 0; i < 105; i++) {
        transcript(join(project, `${i}.jsonl`), [
            record("user", i === 104 ? "tail needle" : "miss"),
        ]);
    }

    const f = engineFixture(pi);
    const args = { query: "tail needle", project: "/synthetic/cursor" };
    const first = page(await externalSearch(f.host, f.api, args));

    assert.ok(first.nextCursor);
    await externalSearch(f.host, f.api, { ...args, cursor: first.nextCursor });

    // Reusing a consumed/evicted cursor returns the distinct cursor-expired error, while malformed stays invalidHandle.
    const expiredPage = page(
        await externalSearch(f.host, f.api, { ...args, cursor: first.nextCursor }),
    );

    assert.equal(expiredPage.truncated, true);
    assert.match(
        JSON.stringify(expiredPage.sources),
        /External history cursor expired or was evicted; start a new search without cursor\./,
    );
    await assert.rejects(
        externalSearch(f.host, f.api, { ...args, cursor: "not-a-valid-cursor" }),
        /Invalid or expired external history handle\./,
    );
});
