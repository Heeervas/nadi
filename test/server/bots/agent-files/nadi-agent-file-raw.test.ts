import { context, home, openApp, owner, scriptedModel, work } from "../../../helpers.ts";
import assert from "node:assert/strict";
import fs, {
    chmodSync,
    mkdirSync,
    readFileSync,
    renameSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createHandler } from "../../../../src/server/http.ts";
import { publishAgentFile } from "../../../../src/server/nadi/agent-files/agent-file-create.ts";
import { readAgentMemorySetting } from "../../../../src/server/nadi/agent-files/agent-file-edit.ts";
import {
    readRawAgentFile,
    saveRawAgentFile,
} from "../../../../src/server/nadi/agent-files/agent-file-raw.ts";

const folder = join(home, ".agents", "agents");
const file = join(folder, "raw.md");
const source = "---\nname: Raw\n---\nOriginal instructions.\n";
const mainFile = join(folder, "noid.md");
const mainSource = `---\nname: Om\nmain: true\nnadiFolder: ${work}\n---\nMain instructions.\n`;
let app = await openApp(scriptedModel(), undefined, undefined, { mainBot: true });
let server: ReturnType<typeof createServer>;
let url: string;
let revision: string;

const request = (
    body?: string | Uint8Array<ArrayBuffer>,
    at = revision,
    key = app.config.ownerToken,
    target = url,
) =>
    fetch(target, {
        method: body === undefined ? "GET" : "PUT",
        headers: { authorization: `Bearer ${key}`, "X-Nadi": "1", "If-Match": `"${at}"` },
        body,
    });

before(async () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(file, source);
    writeFileSync(mainFile, mainSource);
    await app.close();
    app = await openApp(scriptedModel(), undefined, undefined, {
        mainBot: true,
        hostCutoverUntil: new Date(Date.now() + 60_000).toISOString(),
    });
    const bot = app.bots.list().find(({ bot }) => bot.file === file)!;

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/bots/${bot.conversationId}/agent-file`;
    const response = await request();

    assert.equal(response.status, 200);
    const loaded = await response.json();

    assert.equal(loaded.path, file);
    assert.equal(loaded.source, source);
    revision = loaded.revision;
});

after(async () => {
    server?.close();
    await app.close();
});

test("exclusive fallback publishes without links and cleans up a failed write", (t) => {
    const name = "without-links.md";
    const path = join(folder, name);
    const failed = join(folder, "failed-write.md");
    const write = fs.writeFileSync;
    const link = t.mock.method(fs, "linkSync", () => {
        throw Object.assign(new Error("Hard links unsupported"), { code: "ENOTSUP" });
    });
    const writing = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
        write(...args);

        if (typeof args[0] === "number" && args[1] === "failed") {
            throw Object.assign(new Error("Disk full after writing"), { code: "ENOSPC" });
        }
    });

    syncBuiltinESMExports();

    try {
        assert.equal(publishAgentFile(folder, name, source), true);
        assert.equal(publishAgentFile(folder, name, "replacement"), false);
        assert.equal(readFileSync(path, "utf8"), source);
        assert.throws(() => publishAgentFile(folder, "failed-write.md", "failed"), {
            code: "ENOSPC",
        });
        assert.throws(() => readFileSync(failed), { code: "ENOENT" });
    } finally {
        link.mock.restore();
        writing.mock.restore();
        syncBuiltinESMExports();
    }
});

test("bound agent metadata is reused but same-size edits and an unsafe replacement are live", (t) => {
    const path = join(folder, "cache.md");
    const bot = { ...app.bots.list().find(({ bot }) => bot.file === file)!.bot, file: path };
    const body = "---\nname: Cache\nnadi: {memoryInjection: false}\n---\n";
    const open = fs.openSync;
    const read = fs.readSync;
    let denied = false;
    let fd: number | undefined;
    let reads = 0;
    const opening = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
        if (denied && args[0] === path) {
            throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
        }

        const opened = open(...args);

        fd = args[0] === path ? opened : undefined;

        return opened;
    });
    const reading = t.mock.method(fs, "readSync", (...args: Parameters<typeof read>) => {
        if (args[0] === fd) {
            reads++;
        }

        return read(...args);
    });

    t.after(() => fs.rmSync(path, { force: true }));
    syncBuiltinESMExports();

    try {
        const stamp = new Date("2026-01-01T00:00:00Z");

        writeFileSync(path, body);
        utimesSync(path, stamp, stamp);
        assert.equal(app.bots.boundAgentFile(bot)?.memoryInjection, false);
        const before = readAgentMemorySetting(path);

        assert.equal(before?.memoryInjection, false);
        denied = true;
        assert.equal(app.bots.boundAgentFile(bot), undefined);
        assert.equal(readAgentMemorySetting(path), undefined);
        denied = false;
        assert.equal(app.bots.boundAgentFile(bot)?.memoryInjection, false);
        assert.deepEqual(readAgentMemorySetting(path), before);
        reads = 0;
        assert.equal(app.bots.boundAgentFile(bot)?.memoryInjection, false);
        assert.deepEqual(readAgentMemorySetting(path), before);
        assert.equal(reads, 0);

        const { atime, mtime } = statSync(path);
        const edited = body.replace("false", "true ");

        assert.equal(app.bots.boundAgentFile(bot, edited)?.memoryInjection, true);
        assert.equal(app.bots.boundAgentFile(bot)?.memoryInjection, false);
        writeFileSync(path, edited);
        utimesSync(path, atime, mtime);
        assert.equal(app.bots.boundAgentFile(bot)?.memoryInjection, true);
        assert.equal(readAgentMemorySetting(path)?.memoryInjection, true);
        assert.notEqual(readAgentMemorySetting(path)?.fileRevision, before?.fileRevision);

        const moved = join(folder, "cache-source");

        t.after(() => fs.rmSync(moved, { force: true }));
        renameSync(path, moved);
        symlinkSync(moved, path);
        assert.equal(readAgentMemorySetting(path), undefined);
    } finally {
        opening.mock.restore();
        reading.mock.restore();
        syncBuiltinESMExports();
    }
});

test("boundAgentFile cache hit checks only the target file and invalidates on folder changes", (t) => {
    const path = join(folder, "target-hit.md");
    const sibling = join(folder, "sibling-hit.md");
    const added = join(folder, "added-hit.md");
    const bot = { ...app.bots.list().find(({ bot }) => bot.file === file)!.bot, file: path };

    writeFileSync(path, "---\nname: TargetHit\n---\n");
    writeFileSync(sibling, "---\nname: SiblingHit\n---\n");
    t.after(() => {
        for (const p of [path, sibling, added]) {
            fs.rmSync(p, { force: true });
        }
    });
    assert.equal(app.bots.boundAgentFile(bot)?.name, "TargetHit");

    const opened: string[] = [];
    const open = fs.openSync;
    const spy = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
        opened.push(String(args[0]));

        return open(...args);
    });

    syncBuiltinESMExports();

    try {
        assert.equal(app.bots.boundAgentFile(bot)?.name, "TargetHit");
        assert.deepEqual(opened, [path], "cache hit must not open sibling agent files");

        opened.length = 0;
        writeFileSync(added, "---\nname: AddedHit\n---\n");
        assert.equal(app.bots.boundAgentFile(bot)?.name, "TargetHit");
        assert.ok(opened.includes(added), "adding a file in the folder invalidates the fast path");
    } finally {
        spy.mock.restore();
        syncBuiltinESMExports();
    }
});

test("only the owner can load and save the raw source", async () => {
    const guest = app.config.addUser("Guest", "guest");

    assert.equal((await request(undefined, revision, guest.token)).status, 403);
    assert.equal((await request(source + "Changed", revision, guest.token)).status, 403);
    assert.equal(readFileSync(file, "utf8"), source);
});

test("refuses invalid content and locked name/main presence and values before writing", async () => {
    for (const header of [
        "name: Raw\ntools: {invalid: true}",
        "name: Raw\nmodel: [not, a, model]",
        `name: Raw\nnadiFolder: ${work}`,
        "name: Other",
        "name: ' Raw '",
        "description: name absent",
        "name: Raw\nmain: false",
    ]) {
        const response = await request(`---\n${header}\n---\nChanged\n`);

        assert.equal(response.status, 400, header);
        assert.equal(readFileSync(file, "utf8"), source);
    }

    assert.equal((await request(new Uint8Array([0xff]))).status, 400);
    assert.equal((await request("é".repeat(16_385))).status, 413);
    assert.equal(readFileSync(file, "utf8"), source);
});

test("never opens or saves through a redirected or unwritable binding", async () => {
    const moved = join(work, "other.md");

    renameSync(file, moved);
    symlinkSync(moved, file);
    assert.equal((await request()).status, 409);
    assert.equal((await request(source + "Changed")).status, 409);
    assert.equal(readFileSync(moved, "utf8"), source);
    renameSync(moved, file);
    chmodSync(file, 0o400);
    assert.equal((await request()).status, 409);
    assert.equal((await request(source + "Changed")).status, 409);
    chmodSync(file, 0o600);
});

test("revisions prevent overwrites; the accepted source is saved byte for byte", async () => {
    const changed = source + "External edit.";

    writeFileSync(file, changed);
    assert.equal((await request(source + "My draft.")).status, 409);
    assert.equal(readFileSync(file, "utf8"), changed);
    const loaded = await (await request()).json();
    const next =
        "\uFEFF---\r\nname: Raw\r\ndescription: New role\r\nnadi: {unknown: true}\r\n---\r\nNew body.\r\n";

    assert.equal((await request(next, "")).status, 400);
    const response = await request(next, loaded.revision);

    assert.equal(response.status, 200);
    assert.match((await response.json()).notices.join(" "), /unknown Nadi field/);
    assert.equal(readFileSync(file, "utf8"), next);
    const { conversationId, bot } = app.bots.list().find(({ bot }) => bot.file === file)!;

    assert.equal(bot.role, "New role");
    assert.equal((await app.agentState(conversationId))?.instructions, "Original instructions.");
});

test("a filename-named bot cannot lose its frontmatter through a mistyped delimiter", async () => {
    const path = join(folder, "filename-only.md");
    const original = "\uFEFF---\ntools: [read]\n---\nOriginal instructions.\n";

    writeFileSync(path, original);
    await app.bots.resyncAgentFiles();
    const { conversationId } = app.bots.list().find(({ bot }) => bot.file === path)!;
    const target = url.replace(/\/bots\/\d+\//, `/bots/${conversationId}/`);
    const response = await request(undefined, undefined, undefined, target);

    assert.equal(response.status, 200);
    const loaded = await response.json();

    for (const next of [
        original.replace("---", "----"),
        `\n${original.slice(1)}`,
        `Title\n${original.slice(1)}`,
        `\uFEFF${original}`,
        original.replace("\n---\n", "\n"),
        "No delimiters.\n",
    ]) {
        assert.equal(
            (await request(next, loaded.revision, undefined, target)).status,
            400,
            JSON.stringify(next),
        );
        assert.deepEqual(readFileSync(path), Buffer.from(original));
    }

    const empty = "---\n---\nOriginal instructions.\n";

    assert.equal((await request(empty, loaded.revision, undefined, target)).status, 200);
    assert.equal(readFileSync(path, "utf8"), empty);
});

test("the bound legacy Om file can be edited without changing its main claim or placement", async () => {
    url = url.replace(/\/bots\/\d+\//, `/bots/${app.sessionTools.mainBotSession()!}/`);
    const response = await request();

    assert.equal(response.status, 200);
    const loaded = await response.json();

    assert.equal(loaded.path, mainFile);

    for (const next of [
        mainSource.replace("main: true\n", ""),
        mainSource.replace("main: true", "main: false"),
        mainSource.replace(`nadiFolder: ${work}`, `nadiFolder: ${home}`),
    ]) {
        assert.equal((await request(next, loaded.revision)).status, 400);
        assert.equal(readFileSync(mainFile, "utf8"), mainSource);
    }

    const next = mainSource.replace("Main instructions.", "Edited instructions.");

    assert.equal((await request(next, loaded.revision)).status, 200);
    assert.equal(readFileSync(mainFile, "utf8"), next);
});

test("only the unscoped HTTP owner can change recipients; a legacy Om save preserves all other bytes", async () => {
    const endpoint = url.replace(/agent-file$/, "tools");
    const scoped = app.config.addUser("Scoped owner", "owner", [
        String(app.sessionTools.mainBotSession()),
    ]);
    const post = (body: object, key = app.config.ownerToken) =>
        fetch(endpoint, {
            method: "POST",
            headers: {
                authorization: `Bearer ${key}`,
                "X-Nadi": "1",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
        });
    const original = mainSource
        .replace("main: true", "main: true # keep this\nnadi: {unknown: 'unchanged'}")
        .replaceAll("\n", "\r\n");

    writeFileSync(mainFile, original);
    const { delegation } = await (
        await fetch(endpoint, {
            headers: { authorization: `Bearer ${app.config.ownerToken}` },
        })
    ).json();
    const body = { delegates: ["Missing Robot"], revision: delegation.revision };

    assert.equal((await post(body, scoped.token)).status, 403);
    assert.equal((await post({ delegates: [] })).status, 409);
    assert.equal((await post(body)).status, 200);
    assert.equal((await post({ ...body, delegates: [] })).status, 409);
    const edited = readFileSync(mainFile, "utf8");

    assert.match(edited, /delegates:\r\n  - missing robot\r\n/);
    assert.equal(edited.replace(/delegates:\r\n  - missing robot\r\n/, ""), original);
    assert.equal((await post({ tools: ["read"] })).status, 200);
    assert.equal(readFileSync(mainFile, "utf8"), edited);
    const raw = await (await request()).json();

    assert.equal((await request(original, raw.revision)).status, 200);
    const restored = await (
        await fetch(endpoint, {
            headers: { authorization: `Bearer ${app.config.ownerToken}` },
        })
    ).json();

    assert.equal(restored.delegation.recipients, "all");
});

test("raw Nobody waits behind an in-flight admission commit", async () => {
    const id = app.sessionTools.mainBotSession()!;
    const anchor = { app, user: owner(app), id };
    const { source, revision } = readRawAgentFile(anchor);
    const nobody = source.replace("main: true", "main: true\ndelegates: []");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const earlier = app.harness.commit(async () => {
        entered.resolve();
        await release.promise;

        return readFileSync(mainFile, "utf8");
    }, context);

    await entered.promise;
    const saving = saveRawAgentFile(anchor, revision, nobody);

    release.resolve();
    const [seenDuringAdmission] = await Promise.all([earlier, saving]);

    assert.equal(seenDuringAdmission, source);
    assert.equal(readFileSync(mainFile, "utf8"), nobody);
    // Nobody: bot_delegate stays for live teammates, but starts nothing.
    assert.equal(await app.bots.delegations.canActFrom(id), false);
});
