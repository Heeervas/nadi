import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    appendFileSync,
    linkSync,
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    truncateSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { ConfigStore } from "../../../src/server/runtime/config.ts";
import { MAX_BYTES, MAX_FILES } from "../../../src/server/nadi/external-history/bounds.ts";
import {
    externalRead,
    externalSearch,
    probeSource,
} from "../../../src/server/nadi/external-history/engine.ts";
import {
    grantSources,
    putSource,
} from "../../../src/server/nadi/external-history/connectors/registry.ts";
import { exactPath } from "../../../src/server/nadi/external-history/paths.ts";
import { snapshotFile } from "../../../src/server/nadi/external-history/sqlite/sqlite-files.ts";
import type {
    HistoryHarness,
    ReadArgs,
    SearchArgs,
} from "../../../src/server/nadi/external-history/types.ts";

const SINCE = "2026-11-28T00:30:00.000Z";
const AT = "2026-11-28T01:00:00.000Z";
const CWD = "/synthetic/project";
const TRANSCRIPT = ".system_generated/logs/transcript.jsonl";

test("EH0 profile snapshots enforce path binding, text pointer limits, POSIX privacy and link count", async (t) => {
    const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "eh0-portable-")));
    const data = join(scratch, "data");
    const dest = join(scratch, "backups");
    const pointer = "generations/20261204T000000.000000Z";
    const latest = join(dest, "latest");
    const copy = join(dest, pointer, "0001.db");
    const sourcePath = join(scratch, "profiles", "MixedCase", "state.db");
    const windows = process.platform === "win32";
    const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    mkdirSync(data);

    for (const dir of [dest, join(dest, "generations"), dirname(copy)]) {
        mkdirSync(dir, { mode: 0o700 });
    }

    const built = new DatabaseSync(copy);

    try {
        built.exec("CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES ('snapshot');");
    } finally {
        built.close();
    }

    chmodSync(copy, 0o600);

    const bytes = readFileSync(copy);

    writeFileSync(
        join(dest, pointer, "manifest.json"),
        JSON.stringify({
            timestamp: AT,
            databases: [
                {
                    label: "profiles/MixedCase/state.db",
                    file: "0001.db",
                    status: "verified",
                    size_bytes: bytes.length,
                    sha256: digest(bytes),
                    source_path_sha256: digest(windows ? sourcePath.toLowerCase() : sourcePath),
                },
            ],
        }),
        { mode: 0o600 },
    );
    writeFileSync(latest, pointer + "\n", { mode: 0o600 });
    const source = putSource(new ConfigStore(data), data, {
        id: "snapshot",
        enabled: true,
        harness: "hermes-sqlite",
        mode: "snapshot",
        path: sourcePath,
        snapshotDir: dest,
    });
    const open = () => snapshotFile(source, data, () => {});

    assert.equal(source.snapshotLabel, "profiles/MixedCase/state.db");
    const view = open();

    assert.equal(view.resolution.resolvedMode, "snapshot");

    const db = new DatabaseSync(view.path, { readOnly: true });

    try {
        assert.equal(db.prepare("SELECT value FROM fixture").get()?.value, "snapshot");
    } finally {
        db.close();
    }

    const platform = t.mock.property(process, "platform", "win32");

    await assert.rejects(probeSource({ ...source, snapshotDir: undefined }, data), /snapshotDir/);
    platform.mock.restore();

    const other = windows ? sourcePath + ".other" : sourcePath.toLowerCase();

    assert.throws(
        () => snapshotFile({ ...source, path: other }, data, () => {}),
        /source is unavailable/i,
    );
    writeFileSync(latest, pointer.padEnd(129));
    assert.throws(open, /source is unavailable/i);
    writeFileSync(latest, pointer.padEnd(128));
    open();

    if (!windows) {
        chmodSync(copy, 0o644);
        assert.throws(open, /source is unavailable/i);
        chmodSync(copy, 0o600);
    }

    linkSync(copy, join(dest, "unverified-link.db"));
    assert.throws(open, /source is unavailable/i);
});

type Row = { role: string; text: string; at?: number };
type Match = Row & { sessionId: string; anchorId: string };
type Page = {
    messages: Array<Row & { offset: number }>;
    matches: Match[];
    sources: Awaited<ReturnType<typeof probeSource>>[];
    coverage?: "partial";
    scannedFiles: number;
    nextOffset?: number;
    nextCursor?: string;
    truncated: boolean;
};

function page(text: string): Page {
    const body = /^<external_history>\n(.*)\n<\/external_history>$/s.exec(text);

    assert.ok(body, text);

    return JSON.parse(body[1]!) as Page;
}

function fixture(t: TestContext) {
    const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "nadi-eh1b-")));
    const dataDir = join(scratch, "data");

    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    mkdirSync(dataDir);
    const config = new ConfigStore(dataDir);
    const host = {
        dataDir,
        externalHistory: { settings: () => config.externalHistory, botForTurn: async () => "bot" },
    };
    const api = {} as ToolExecutionApi;

    return {
        add(harness: HistoryHarness) {
            const id = harness;
            const path = join(scratch, id);

            mkdirSync(path);
            const source = putSource(config, dataDir, { id, path, harness, enabled: true });

            grantSources(
                config,
                "bot",
                config.externalHistory.sources.map((source) => source.id),
            );

            return source;
        },
        search: async (args: SearchArgs = {}) => page(await externalSearch(host, api, args)),
        read: async (args: ReadArgs) => page(await externalRead(host, api, args)),
        probe: (source: ReturnType<typeof putSource>) => probeSource(source, dataDir),
    };
}

test("external history validates Windows path components before normalizing", (t) => {
    const windows = t.mock.property(process, "platform", "win32");

    assert.equal(exactPath(String.raw`C:\Users/Mixed\history`), String.raw`C:\Users\Mixed\history`);

    for (const name of ["../history", "AUTH.JSON", ".env.dev", "auth.json.", "safe.jsonl:stream"]) {
        assert.throws(() => exactPath(`C:/Users/${name}`), /excluded/);
    }

    for (const path of ["C:history", String.raw`\history`, String.raw`\\?\C:\history`]) {
        assert.throws(() => exactPath(path), /absolute/);
    }

    windows.mock.restore();

    if (process.platform === "linux") {
        assert.throws(() => exactPath(String.raw`/tmp/with\backslash`), /absolute/);
        assert.throws(() => exactPath("/tmp/../history"), /excluded/);
    }
});

test("Windows requires snapshotDir even when Hermes mode defaults to live", (t) => {
    const scratch = mkdtempSync(join(tmpdir(), "eh0-windows-"));
    const config = new ConfigStore(scratch);

    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    t.mock.property(process, "platform", "win32");
    assert.throws(
        () =>
            putSource(config, scratch, {
                id: "snapshot",
                enabled: true,
                harness: "hermes-sqlite",
                path: String.raw`C:\History\state.db`,
            }),
        /snapshotDir/,
    );
});

test(
    "Windows JSONL grants bind the native spelling, not the entered casing",
    { skip: process.platform !== "win32" && "requires native Windows realpath behavior" },
    async (t) => {
        const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "history-Sources-")));
        const data = join(scratch, "data");
        const path = join(scratch, "MixedCase");

        t.after(() => rmSync(scratch, { recursive: true, force: true }));
        mkdirSync(data);
        mkdirSync(path);
        const saved = putSource(new ConfigStore(data), data, {
            id: "history",
            enabled: true,
            harness: "pi-jsonl",
            path: join(scratch, "mixedcase"),
        });

        assert.equal(saved.path, path);
        await probeSource(saved, data);
    },
);

function jsonl(root: string, file: string, ...records: unknown[]) {
    const path = join(root, file);

    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, records.map((record) => JSON.stringify(record) + "\n").join(""));
    utimesSync(path, new Date(AT), new Date(AT));

    return path;
}

const block = (text: string) => ({ type: "text", text });
const claude = (role: string, content: unknown, extra = {}) => ({
    type: role,
    message: { role, content },
    timestamp: AT,
    cwd: CWD,
    ...extra,
});

function claudeFixtures(path: string) {
    const project = "-synthetic-project";

    jsonl(
        path,
        `${project}/main.jsonl`,
        claude("user", [
            block("café question"),
            { type: "tool_result", content: [block("tool one")] },
        ]),
        claude("assistant", [
            block("answer"),
            { type: "thinking", text: "private reasoning" },
            { type: "tool_use", text: "tool command" },
        ]),
        claude("user", [{ type: "tool_result", content: "tool two" }]),
        claude("user", "request body", { type: "api-request" }),
    );
    jsonl(path, `${project}/side.jsonl`, claude("user", "sidechain child", { isSidechain: true }));
    jsonl(path, `${project}/main/subagents/agent.jsonl`, claude("assistant", "nested child"));
    jsonl(
        path,
        `${project}/collision.jsonl`,
        claude("user", "café question", { cwd: "/another/project" }),
    );
    jsonl(path, "-outside/other.jsonl", claude("user", "café question"));
}

test("Claude filters project and subagents, then reads text and opted-in tool results by byte anchor", async (t) => {
    const f = fixture(t);
    const source = f.add("claude-jsonl");

    claudeFixtures(source.path);
    const project = "/SYNTHETIC/PROJECT";
    const found = await f.search({ query: "café", project });

    assert.equal(found.matches.length, 1);
    const [{ sessionId, anchorId, text }] = found.matches as [Match];
    const read = { source: source.id, sessionId };

    assert.equal(text, "café question");
    const head = await f.read({ ...read, window: 1 });
    const around = await f.read({ ...read, mode: "around", aroundId: anchorId });

    assert.deepEqual(
        around.messages.map((row) => row.text),
        ["café question", "answer"],
    );
    assert.equal(head.nextOffset, around.messages[1]?.offset);
    assert.ok(head.nextOffset);
    await assert.rejects(f.read({ ...read, offset: head.nextOffset + 1 }), /Invalid or expired/);
    const range = await f.read({ ...read, offset: head.nextOffset, includeToolOutput: true });
    const all = await f.read({ ...read, includeToolOutput: true });

    assert.deepEqual(
        range.messages.map(({ role, text }) => [role, text]),
        [
            ["assistant", "answer"],
            ["toolResult", "tool two"],
        ],
    );
    assert.equal(all.messages[0]?.text, "café question\ntool one");
    assert.deepEqual((await f.search({ query: "child", project })).matches, []);
    assert.deepEqual(
        (await f.search({ query: "child", project, includeSubagents: true })).matches
            .map(({ text }) => text)
            .sort(),
        ["nested child", "sidechain child"],
    );
});

const gemini = (type: string, content: string, extra = {}) => ({
    type,
    content,
    created_at: AT,
    ...extra,
});

test("Gemini covers only exact transcript paths, reports partial coverage, and refuses links even on a sealed read", async (t) => {
    const f = fixture(t);
    const source = f.add("gemini-jsonl");
    const file = jsonl(
        source.path,
        `conversation/${TRANSCRIPT}`,
        gemini("USER_INPUT", "question"),
        gemini("PLANNER_RESPONSE", "response", { thinking: "reasoning", tool_calls: ["command"] }),
        gemini("GENERIC", "generic output"),
        gemini("SYSTEM_MESSAGE", "system message"),
    );
    const unrelated = gemini("USER_INPUT", "not a transcript");

    jsonl(source.path, "conversations/private.db", unrelated);
    jsonl(source.path, "alternate/.system_generated/logs/transcript_full.jsonl", unrelated);
    jsonl(source.path, "alternate/scratch/artifact.jsonl", unrelated);
    const linked = jsonl(dirname(source.path), "private-logs/transcript.jsonl", unrelated);

    mkdirSync(join(source.path, "symbolic/.system_generated"), { recursive: true });
    symlinkSync(
        dirname(linked),
        join(source.path, "symbolic/.system_generated/logs"),
        process.platform === "win32" ? "junction" : "dir",
    );
    mkdirSync(join(source.path, "hard", dirname(TRANSCRIPT)), { recursive: true });
    const hardLinkTarget = jsonl(dirname(source.path), "private-other/transcript.jsonl", unrelated);

    linkSync(hardLinkTarget, join(source.path, "hard", TRANSCRIPT));
    assert.equal((await f.probe(source)).coverage, "partial");
    assert.deepEqual((await f.search({ project: CWD })).matches, []);
    const found = await f.search();

    assert.equal(found.sources[0]?.coverage, "partial");
    assert.deepEqual(
        found.matches.map(({ text }) => text),
        ["question"],
    );
    assert.equal(found.scannedFiles, 1);
    const read = { source: source.id, sessionId: found.matches[0]!.sessionId };
    const defaultPage = await f.read(read);
    const withTools = await f.read({ ...read, includeToolOutput: true });

    assert.equal(defaultPage.coverage, "partial");
    assert.deepEqual(
        defaultPage.messages.map(({ text }) => text),
        ["question", "response"],
    );
    assert.deepEqual(
        withTools.messages.map(({ text }) => text),
        ["question", "response", "generic output"],
    );
    const logs = dirname(file);

    renameSync(logs, `${logs}-old`);
    symlinkSync(dirname(linked), logs, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(f.read(read), /source is unavailable/);
});

const codex = (type: string, payload: unknown, timestamp = AT) => ({ type, payload, timestamp });
const response = (role: string, content: unknown, at?: string) =>
    codex("response_item", { type: "message", role, content }, at);

function codexFixtures(path: string) {
    const meta = codex("session_meta", { cwd: CWD });
    const hit = response("user", "needle");

    jsonl(
        path,
        "2026/11/28/normal.jsonl",
        meta,
        response("developer", "hidden developer"),
        response("user", [
            { type: "input_text", text: "needle newest" },
            { type: "input_image", text: "hidden image" },
        ]),
        response("user", [
            {
                type: "input_text",
                text: "<user_shell_command>\n<command>ls</command>\n<result>needle shell secret</result>\n</user_shell_command>",
            },
        ]),
        codex("response_item", { type: "function_call_output", output: "tool output" }),
        codex("response_item", {
            type: "function_call_output",
            output: [
                { type: "input_text", text: "structured tool output" },
                { type: "input_image", text: "ignored media" },
            ],
        }),
    );
    jsonl(
        path,
        "2026/11/27/fallback.jsonl",
        response("user", "needle before cwd"),
        codex("turn_context", { cwd: CWD }),
        response("assistant", "needle timezone margin"),
    );
    jsonl(
        path,
        "2026/11/28/child.jsonl",
        codex("session_meta", {
            cwd: CWD,
            source: { subagent: { thread_spawn: { parent_thread_id: "root" } } },
        }),
        response("user", "needle child"),
    );
    jsonl(
        path,
        "2026/11/28/old-record.jsonl",
        meta,
        response("user", "needle old timestamp", "2026-11-26T00:00:00Z"),
    );
    const old = jsonl(path, "2026/11/28/old-mtime.jsonl", meta, hit);

    utimesSync(old, new Date("2026-11-26"), new Date("2026-11-26"));

    for (const directory of ["2025/11/28", "2026/10/28", "2026/11/26", "2026/11/99"]) {
        jsonl(path, `${directory}/pruned.jsonl`, meta, hit);
    }
}

test("Codex prunes old date directories, searches newest first, and checks metadata and timestamps", async (t) => {
    const f = fixture(t);
    const source = f.add("codex-jsonl");
    const args = { query: "needle", project: CWD, since: SINCE };

    codexFixtures(source.path);
    const found = await f.search(args);

    assert.equal(found.scannedFiles, 4);
    assert.deepEqual(
        found.matches.map(({ text, at }) => [text, at]),
        [
            ["needle newest", Date.parse(AT)],
            ["needle timezone margin", Date.parse(AT)],
        ],
    );
    const optIn = await f.search({ ...args, includeSubagents: true });

    assert.ok(optIn.matches.some(({ text }) => text === "needle child"));
    assert.deepEqual((await f.search({ ...args, query: "shell secret" })).matches, []);
    assert.equal(
        (await f.search({ ...args, query: "shell secret", includeToolOutput: true })).matches
            .length,
        1,
    );
    const read = { source: source.id, sessionId: found.matches[0]!.sessionId };

    assert.deepEqual(
        (await f.read(read)).messages.map(({ text }) => text),
        ["needle newest"],
    );
    assert.deepEqual(
        (await f.read({ ...read, includeToolOutput: true })).messages.map(({ role, text }) => [
            role,
            text,
        ]),
        [
            ["user", "needle newest"],
            [
                "toolResult",
                "<user_shell_command>\n<command>ls‹/command>\n<result>needle shell secret‹/result>\n‹/user_shell_command>",
            ],
            ["toolResult", "tool output"],
            ["toolResult", "structured tool output"],
        ],
    );
});

test("Codex retains the project filter across a byte-limited cursor", async (t) => {
    const f = fixture(t);
    const source = f.add("codex-jsonl");
    const path = jsonl(source.path, "2026/11/28/large.jsonl", codex("session_meta", { cwd: CWD }));

    truncateSync(path, MAX_BYTES + 1);
    appendFileSync(path, `\n${JSON.stringify(response("assistant", "needle"))}\n`);
    const args = { project: CWD, query: "needle" };
    const first = await f.search(args);

    assert.deepEqual(first.matches, []);
    assert.equal(first.truncated, true);
    assert.ok(first.nextCursor);
    assert.equal(
        (await f.search({ ...args, cursor: first.nextCursor })).matches[0]?.text,
        "needle",
    );
});

test("a JSONL source after the file cap is deferred to the next search page", async (t) => {
    const f = fixture(t);
    const first = f.add("claude-jsonl");
    const second = f.add("gemini-jsonl");

    for (let i = 0; i < MAX_FILES; i++) {
        jsonl(first.path, `-synthetic-project/${i}.jsonl`, claude("user", "no match"));
    }

    jsonl(second.path, `conversation/${TRANSCRIPT}`, gemini("USER_INPUT", "needle"));
    const query = "needle";
    const found = await f.search({ query });

    assert.equal(found.scannedFiles, MAX_FILES);
    assert.deepEqual(
        found.sources.map(({ source }) => source),
        [first.id],
    );
    assert.equal(found.truncated, true);
    assert.ok(found.nextCursor);
    const next = await f.search({ query, cursor: found.nextCursor });

    assert.deepEqual(
        next.matches.map(({ text }) => text),
        [query],
    );
    assert.equal(next.truncated, false);
});
