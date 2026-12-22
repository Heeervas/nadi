// End-to-end tests of the server core with a scripted model: no network, no API keys, no Pi config.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    lastText,
    openApp,
    owner as ownerOf,
    root,
    say as sayTo,
    scriptedModel,
    newSession as startSession,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { createServer, get, request as rawRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { after, before, mock, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import {
    fauxAssistantMessage,
    fauxText,
    fauxThinking,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, Storage } from "@earendil-works/pi-durable";
import type { Attachment } from "../../../src/server/sessions/submissions/commands.ts";
import { Auth } from "../../../src/server/access/auth.ts";
import { ConfigStore } from "../../../src/server/runtime/config.ts";
import { ChatDoc, HeldDoc } from "../../../src/server/storage/docs.ts";
import { createHandler } from "../../../src/server/http.ts";
import createArtifacts from "../../../src/server/extensions/artifacts.ts";
import type { NadiHost } from "../../../src/server/extension-runtime/host.ts";

/** The provider session id each request carried, with the message it answered. */
const requests: { sessionId: string | undefined; text: string }[] = [];

/** One scripted model for every conversation, answering by the last message, like a tiny real model. */
const route: FauxResponseStep = (context, options) => {
    const { role, text } = lastText(context as never);

    requests.push({ sessionId: (options as { sessionId?: string } | undefined)?.sessionId, text });
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
        fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool said: ${text}`)]);
    }

    if (text.includes("make an artifact")) {
        return call("artifact", { id: "Demo Page", title: "Demo", content: "<h1>one</h1>" });
    }

    if (text.includes("write a markdown artifact")) {
        return call("artifact", {
            id: "notes",
            title: "Notes",
            type: "markdown",
            content: "# Notes\n\nSome **text**.",
        });
    }

    if (text.includes("fix the artifact")) {
        return call("artifact", {
            id: "demo-page",
            title: "Demo",
            edits: [{ oldText: "one", newText: "two" }],
        });
    }

    if (text.includes("start a helper")) {
        return call("team", {
            action: "start",
            mode: "quick",
            name: "helper",
            message: "say hi please",
        });
    }

    if (text.includes("run a script")) {
        return call("codemode", {
            code: 'for (const body of ["<p>one</p>", "<p>two</p>"]) await tools.artifact({ id: "notes", title: "Notes", content: body });\nreturn await tools.read({ path: "hello.txt" });',
        });
    }

    if (text.startsWith("read the image ")) {
        return call("read", { path: text.slice("read the image ".length) });
    }

    if (text.includes("say hi please")) {
        return fauxAssistantMessage([fauxText("hi from helper")]);
    }

    // A long thought and a large file: what a view's first part leaves out.
    if (text.includes("think and write a big file")) {
        return fauxAssistantMessage(
            [
                fauxThinking("pondering ".repeat(200)),
                fauxToolCall("write", { path: "big.txt", content: "line\n".repeat(400) }),
            ],
            { stopReason: "toolUse" },
        );
    }

    // About 5 s of streaming at the scripted model's 2000 tokens a second.
    if (text.includes("stream a long answer")) {
        return fauxAssistantMessage([fauxText("word ".repeat(8000))]);
    }

    if (text.startsWith("[subagent helper answered")) {
        return fauxAssistantMessage([fauxText("noted")]);
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

const faux = scriptedModel(route);

let app: App;

/** The app's HTTP handler on a free port of its own: `base` is its address, `close` stops it. */
async function serve(options: { localOwner?: boolean } = {}) {
    const server = createServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
            ...options,
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const base = `http://127.0.0.1:${port}`;

    return {
        port,
        base,
        /** A request to the API as the person with `token`: a POST with `body` when there is one. */
        call: (token: string, path: string, body?: unknown) =>
            fetch(`${base}/api/${path}`, {
                method: body === undefined ? "GET" : "POST",
                headers: {
                    authorization: `Bearer ${token}`,
                    "x-pocket": "1",
                    "content-type": "application/json",
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            }),
        close: () => {
            server.closeAllConnections();
            server.close();
        },
    };
}

const open = () => openApp(faux);
const owner = () => ownerOf(app);
const newSession = () => startSession(app);
const say = (id: ConversationId, text: string, attachments?: Attachment[]) =>
    sayTo(app, id, text, attachments);

before(async () => {
    app = await open();
});

after(async () => {
    await app?.close();
    cleanUp();
});

test("the artifact tool publishes versions, edits the latest, and serves the body", async () => {
    const id = await newSession();

    await say(id, "please make an artifact");
    const first = await app.artifactBody(id, "demo-page", undefined);

    assert.equal(first.version, 1);
    assert.equal(first.content, "<h1>one</h1>");
    await say(id, "now fix the artifact");
    const second = await app.artifactBody(id, "demo-page", undefined);

    assert.equal(second.version, 2);
    assert.equal(second.content, "<h1>two</h1>");
    assert.equal((await app.artifactBody(id, "demo-page", 1)).content, "<h1>one</h1>");
});

/** Real document commits, with a fixed tool-call identity so the test can replay the same call. */
async function artifactCall() {
    const id = await newSession();
    const tool = createArtifacts({} as NadiHost).tools![0]!;
    const api = {
        conversationId: id,
        taskId: 987_654,
        callId: "publish-file",
        agent: async () => ({ cwd: work }),
        // the file is read through the call's environment, as on the shared computer.
        env: new NodeExecutionEnv({ cwd: work }),
        snapshot: app.harness.snapshot.bind(app.harness),
        commit: app.harness.commit.bind(app.harness),
    };
    const publish = (args: Record<string, unknown>) =>
        tool.execute(
            { id: "from-file", title: "From file", ...args } as never,
            api as never,
            context,
        );

    return { id, api, publish };
}

test("artifact paths snapshot UTF-8 bytes and replay without rereading the source", async (t) => {
    const { id, api, publish } = await artifactCall();
    const path = join(work, "artifact-source.md");
    const content = "# Café\n";

    writeFileSync(path, content);
    const published = await publish({ path: "artifact-source.md" });
    const firstUrl = `/a/${id}/from-file/1`;

    const identity = { id: "from-file", title: "From file" };

    assert.deepEqual(published.details, { ...identity, version: 1, url: firstUrl });
    assert.ok(
        published.output?.some((part) => part.type === "text" && part.text.includes(firstUrl)),
    );
    writeFileSync(path, "changed");
    await publish({ path: "artifact-source.md" });
    unlinkSync(path);
    await publish({ path: "artifact-source.md" });
    const first = await app.artifactBody(id, "from-file", 1);

    assert.equal(first.content, content);
    assert.equal(first.meta.type, "markdown");
    assert.equal(first.meta.versions.length, 1);
    assert.equal(first.meta.versions[0]!.size, Buffer.byteLength(content));
    api.callId = "publish-next";
    const next = join(work, "artifact-next.html");

    writeFileSync(next, "# Next");
    await assert.rejects(publish({ path: next, type: "html" }), /cannot change/);
    const nextVersion = await publish({ path: next });
    const latest = await app.artifactBody(id, "from-file", undefined);

    assert.deepEqual(nextVersion.details, { ...identity, version: 2, url: `/a/${id}/from-file/2` });
    assert.equal(latest.version, 2);
    assert.equal(latest.meta.type, "markdown");
    const { base, close } = await serve({ localOwner: false });

    t.after(close);
    assert.equal((await fetch(`${base}${firstUrl}`)).status, 401);
    const response = await fetch(`${base}${firstUrl}`, {
        headers: { authorization: `Bearer ${app.config.ownerToken}` },
    });

    assert.equal(response.status, 200);
    assert.match(await response.text(), /<h1>Café<\/h1>/);
});

test("artifact paths reject oversized and nonregular files instead of publishing a partial body", async () => {
    const { id, publish } = await artifactCall();
    const path = join(work, "artifact-large.html");

    writeFileSync(path, Buffer.alloc(2_000_001, 120));
    await assert.rejects(publish({ path }), /limited to 2000000 bytes/);
    writeFileSync(path, Buffer.from([0xc3, 0x28]));
    await assert.rejects(publish({ path }), /UTF-8 text/);
    await assert.rejects(publish({ path: work, type: "html" }), /regular file/);
    await assert.rejects(app.artifactBody(id, "from-file", undefined), /No such artifact/);
});

test("the page that runs a reply's HTML is for people signed in, sandboxed, and runs only what the app sends it", async () => {
    const { base, close } = await serve();
    const url = `${base}/a/frame`;

    try {
        assert.equal((await fetch(url)).status, 401);
        const response = await fetch(url, {
            headers: { authorization: `Bearer ${app.config.ownerToken}` },
        });
        const body = await response.text();

        assert.equal(response.status, 200);
        assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
        // An opaque origin even when opened in a tab of its own: no cookies, no app.
        assert.match(
            response.headers.get("content-security-policy") ?? "",
            /^sandbox allow-scripts /,
        );
        assert.doesNotMatch(
            response.headers.get("content-security-policy") ?? "",
            /allow-same-origin/,
        );
        assert.ok(body.includes('self.origin !== "null"'), "it runs nothing outside a sandbox");
        assert.ok(
            body.includes("event.source !== window.parent"),
            "it takes HTML from its parent only",
        );
        assert.ok(
            body.includes("event.origin !== location.origin"),
            "a parent at the app's address",
        );
    } finally {
        close();
    }
});

test("a Markdown artifact's viewer colors cannot inject anything into its page", async () => {
    const id = await newSession();

    await say(id, "please write a markdown artifact");
    const { base, close } = await serve();

    const page = async (artifact: string, query = "") => {
        const response = await fetch(`${base}/a/${id}/${artifact}/latest${query}`, {
            headers: { authorization: `Bearer ${app.config.ownerToken}` },
        });

        assert.equal(response.status, 200);

        return response.text();
    };

    const style = (body: string) => /<style>(.*)<\/style>/s.exec(body)?.[1] ?? "";

    try {
        const plain = style(await page("notes"));

        // Only hex colors get in; without a good background and foreground, the page keeps the browser's look.
        const tricked = await page(
            "notes",
            `?mode=light&bg=${encodeURIComponent("fff}body{display:none")}&fg=${encodeURIComponent("</style><script>alert(1)</script>")}`,
        );

        assert.equal(style(tricked), plain);
        assert.doesNotMatch(tricked, /display:none|alert\(1\)/);
    } finally {
        close();
    }
});

test("each conversation sends its own provider session id, the same on every request and after a reopen", async () => {
    const first = await newSession();
    const second = await newSession();
    const sent = (text: string) => requests.findLast((request) => request.text === text)?.sessionId;

    await say(first, "session id one");
    await say(first, "session id two");
    await say(second, "session id three");
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

    assert.match(sent("session id one") ?? "", uuid, "OpenCode refuses requests without one");
    assert.equal(sent("session id two"), sent("session id one"));
    assert.notEqual(sent("session id three"), sent("session id one"));
    await app.close();
    app = await open();
    await say(first, "session id four");
    assert.equal(sent("session id four"), sent("session id one"));
});

test("a sign-in that needs this installation's id gets Pi's, the same every time", async () => {
    const calls: unknown[][] = [];
    const login = app.models.login;

    app.models.login = (async (...args: unknown[]) => {
        calls.push(args);

        return {} as never;
    }) as typeof login;

    try {
        app.providers.startLogin(owner(), "openai-chatgpt", "oauth");
        app.providers.startLogin(owner(), "openai-chatgpt", "oauth");
        await until(() => calls.length === 2, "both sign-ins to start");
        const ids = calls.map((args) =>
            (args[3] as { getDeviceId?: () => string } | undefined)?.getDeviceId?.(),
        );

        assert.match(
            ids[0] ?? "",
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        assert.equal(ids[1], ids[0]);

        const settings = join(process.env.PI_CODING_AGENT_DIR!, "settings.json");

        // Pi writes its settings a moment after the id is made.
        await until(() => existsSync(settings), "Pi's settings to be written");
        assert.equal(
            JSON.parse(readFileSync(settings, "utf8")).deviceId,
            ids[0],
            "kept in Pi's settings",
        );
    } finally {
        app.models.login = login;
    }
});

test("a script's nested calls each do their own work", async () => {
    writeFileSync(join(work, "hello.txt"), "hello from a file\n");
    const id = await newSession();

    await say(id, "please run a script");
    assert.equal((await app.artifactBody(id, "notes", 1)).content, "<p>one</p>");
    assert.equal(
        (await app.artifactBody(id, "notes", undefined)).version,
        2,
        "the second nested artifact call made its own version",
    );
});

test("a pasted image is stored with its message and read back", async () => {
    const id = await newSession();

    await app.commands.configure(id, owner(), {
        model: { provider: "faux", modelId: "faux-vision" },
    });
    const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
    );
    const path = join(app.workspace.uploadDirectory(id), "dot.png");

    writeFileSync(path, png);
    await say(id, "look at this", [{ path, name: "dot.png", mime: "image/png", size: png.length }]);
    const conversation = (await app.harness.conversation(id, context))!;
    const entries = await conversation.entries({}, 256, undefined, context);
    const user = entries.items.find((entry) => entry.kind === "pi.user")!;
    const image = await app.transcripts.entryImage(id, user.id as unknown as number, 0);

    assert.equal(image?.mimeType, "image/png");
    assert.deepEqual(image?.data, png);
    assert.equal(
        await app.transcripts.entryImage(
            (Number(id) + 1000) as unknown as ConversationId,
            user.id as unknown as number,
            0,
        ),
        undefined,
    );
});

/** A grey PNG, `width` by `height`. */
function greyPng(width: number, height: number): Buffer {
    const chunk = (type: string, data: Buffer) => {
        const body = Buffer.concat([Buffer.from(type), data]);
        const frame = Buffer.alloc(8);

        frame.writeUInt32BE(data.length, 0);
        frame.writeUInt32BE(crc32(body), 4);

        return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
    };

    const header = Buffer.alloc(13);

    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header.set([8, 2], 8);
    const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x80)]);

    return Buffer.concat([
        Buffer.from("89504e470d0a1a0a", "hex"),
        chunk("IHDR", header),
        chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
        chunk("IEND", Buffer.alloc(0)),
    ]);
}

test("a big pasted image goes to the model at most 2000 pixels a side", async () => {
    const id = await newSession();

    await app.commands.configure(id, owner(), {
        model: { provider: "faux", modelId: "faux-vision" },
    });
    const png = greyPng(10, 3000);
    const path = join(app.workspace.uploadDirectory(id), "tall.png");

    writeFileSync(path, png);
    await say(id, "how tall?", [{ path, name: "tall.png", mime: "image/png", size: png.length }]);
    const conversation = (await app.harness.conversation(id, context))!;
    const entries = await conversation.entries({}, 256, undefined, context);
    const user = entries.items.find((entry) => entry.kind === "pi.user")!;
    const image = (await app.transcripts.entryImage(id, user.id as unknown as number, 0))!;

    // Pi 1.5 sends the smaller of PNG and JPEG (pi-pocket 297d0242).
    assert.ok(["image/png", "image/jpeg"].includes(image.mimeType));
    assert.equal(heightOf(image.data), 2000, "its height, from the image's header");
});

test("long polling delivers the stream's events, resends until acknowledged, and waits for new ones", async () => {
    const { base, close } = await serve();

    type Poll = {
        session: string;
        hold: number;
        events: { seq: number; event: string; data: Record<string, unknown> }[];
    };
    const poll = async (query: string): Promise<Poll> =>
        (
            await fetch(`${base}/api/poll?${query}`, {
                headers: { authorization: `Bearer ${app.config.ownerToken}` },
            })
        ).json() as Promise<Poll>;

    try {
        const id = await newSession();
        const first = await poll(`tab=t1&c=${id}`);

        assert.deepEqual(
            first.events.slice(0, 2).map((each) => each.event),
            ["hello", "view"],
        );
        assert.equal(first.events[1]!.data.full, true);
        assert.ok(first.events.some((each) => each.event === "sessions"));
        // Each answer says how long the server holds a poll, so the tab knows when one has hung.
        assert.equal(first.hold, 25_000);
        // Without an acknowledgement, the same events come again (a debounced update may follow them).
        const again = await poll(`tab=t1&c=${id}&session=${first.session}&ack=0`);

        assert.deepEqual(
            again.events.slice(0, first.events.length).map((each) => each.seq),
            first.events.map((each) => each.seq),
        );
        let ack = first.events.at(-1)!.seq;
        const sent = say(id, "hello by polling");
        let seen = false;

        for (let round = 0; round < 20 && !seen; round++) {
            const next = await poll(`tab=t1&c=${id}&session=${first.session}&ack=${ack}`);

            assert.equal(next.session, first.session);
            assert.equal(next.hold, 25_000);
            assert.ok(next.events.every((each) => each.seq > ack));

            for (const each of next.events) {
                ack = each.seq;
                const entries = (each.data.entries ?? []) as { kind: string; text?: string }[];

                if (
                    each.event === "view" &&
                    entries.some(
                        (entry) => entry.kind === "user" && entry.text === "hello by polling",
                    )
                ) {
                    seen = true;
                }
            }
        }

        await sent;
        assert.ok(seen, "the new message arrived by polling");
        await poll(`session=${first.session}&close=1`);
        const fresh = await poll(`tab=t1&c=${id}&session=${first.session}&ack=${ack}`);

        assert.notEqual(fresh.session, first.session, "a closed session starts over");
        await poll(`session=${fresh.session}&close=1`);
    } finally {
        close();
    }
});

test("the owner turns extensions off and on, the guard follows its switch, and the choice survives a restart", async () => {
    const module = (file: string) => app.loader.list().find((each) => each.file === file)!;

    // Lancet Guard is off until the owner turns it on.
    assert.equal(module("guard.ts").enabled, false);
    assert.ok(!app.loader.extensionNames().includes("pocket-guard"));
    await app.setExtensionEnabled(owner(), "guard.ts", true);
    assert.ok(app.loader.extensionNames().includes("pocket-guard"));

    await app.setExtensionEnabled(owner(), "subagents.ts", false);
    assert.equal(module("subagents.ts").enabled, false);
    assert.deepEqual(module("subagents.ts").extensions, []);
    assert.ok(!app.loader.extensionNames().includes("pocket-subagents"));

    await app.setExtensionEnabled(owner(), "guard.ts", false);
    assert.equal((await app.guardStatus()).enabled, false);

    await app.close();
    app = await open();
    assert.equal(module("subagents.ts").enabled, false);
    assert.ok(!app.loader.extensionNames().includes("pocket-subagents"));
    assert.equal(module("guard.ts").enabled, false);

    await app.setExtensionEnabled(owner(), "subagents.ts", true);
    await app.setExtensionEnabled(owner(), "guard.ts", true);
    // The quick-worker engine `team` runs: tasks and its guide, no tool of its own.
    assert.deepEqual(module("subagents.ts").extensions[0]?.tools ?? [], []);
    assert.ok(app.loader.extensionNames().includes("pocket-guard"));

    // Turned on, it stays on after a restart.
    await app.close();
    app = await open();
    assert.equal(module("guard.ts").enabled, true);
    assert.ok(app.loader.extensionNames().includes("pocket-guard"));
});

test("everyone signed in gets the desktop's theme colors; only the owner gets its wallpaper", async () => {
    const home = mkdtempSync(join(tmpdir(), "nadi-desktop-"));
    const current = join(home, ".local/state/omarchy/current");

    mkdirSync(join(current, "theme"), { recursive: true });
    writeFileSync(
        join(current, "theme", "colors.toml"),
        'background = "#111111"\nforeground = "#eeeeee"\n',
    );
    writeFileSync(join(current, "theme.name"), "gruvbox\n");
    // A real PNG header, so the image check accepts it.
    writeFileSync(
        join(current, "theme", "wall.png"),
        Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"),
    );
    let hasWallpaper = true;

    try {
        symlinkSync(join(current, "theme", "wall.png"), join(current, "background"), "file");
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;

        if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) {
            throw error;
        }

        hasWallpaper = false;
    }

    const { base, close } = await serve();
    const guest = app.config.addUser("Guest", "guest");
    const call = (token: string, path: string) =>
        fetch(`${base}/api/${path}`, {
            headers: { authorization: `Bearer ${token}` },
        });
    const realHome = process.env.HOME;
    const realUserProfile = process.env.USERPROFILE;

    process.env.HOME = home;
    process.env.USERPROFILE = home;

    try {
        type Theme = { theme: { name: string; wallpaper: boolean; stamp: string } };
        const owner = (await (await call(app.config.ownerToken, "theme")).json()) as Theme;

        assert.equal(owner.theme.name, "gruvbox");
        assert.equal(owner.theme.wallpaper, hasWallpaper);
        assert.ok(!owner.theme.stamp.includes(home), "the stamp names no paths");
        const theirs = (await (await call(guest.token, "theme")).json()) as Theme;

        assert.equal(theirs.theme.name, "gruvbox");
        assert.equal(theirs.theme.wallpaper, false);
        assert.equal((await call(guest.token, "theme/wallpaper")).status, 403);
        assert.equal(
            (await call(app.config.ownerToken, "theme/wallpaper")).status,
            hasWallpaper ? 200 : 404,
        );
    } finally {
        if (realHome === undefined) {
            delete process.env.HOME;
        } else {
            process.env.HOME = realHome;
        }

        if (realUserProfile === undefined) {
            delete process.env.USERPROFILE;
        } else {
            process.env.USERPROFILE = realUserProfile;
        }

        app.config.removeUser(guest.user.id);
        close();
    }
});

test("a folder the server may not read is a 403, not a 500 with its stack (pi-pocket cd013d55)", async () => {
    const closed = join(root, "closed-folder");

    mkdirSync(closed, { recursive: true });
    chmodSync(closed, 0o000);
    const { base, close } = await serve();

    try {
        const response = await fetch(`${base}/api/fs?path=${encodeURIComponent(closed)}`, {
            headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
        });

        assert.equal(response.status, 403);
        assert.match(((await response.json()) as { error: string }).error, /cannot read/);
    } finally {
        chmodSync(closed, 0o755);
        close();
    }
});

test("anyone signed in can list extensions; only the owner can change them", async () => {
    const { close, call } = await serve();
    const guest = app.config.addUser("Guest", "guest");

    try {
        assert.equal((await call(guest.token, "extensions")).status, 200);
        assert.equal(
            (await call(guest.token, "extensions/guard.ts", { enabled: false })).status,
            403,
        );
        assert.equal((await call(guest.token, "extensions/guard.ts/reload", {})).status, 403);
        assert.equal(
            (await call(app.config.ownerToken, "extensions/guard.ts", { enabled: true })).status,
            200,
        );
        assert.equal(
            (await call(app.config.ownerToken, "extensions/guard.ts/reload", {})).status,
            200,
        );
    } finally {
        app.config.removeUser(guest.user.id);
        close();
    }
});

test("people chat beside Pi: presence, one post per request, and the chat survives a reopen", async () => {
    const id = await newSession();
    const guest = app.config.addUser("Alex", "guest");

    type Event = { event: string; data: Record<string, unknown> };
    const tab = (name: string, user: (typeof guest)["user"], events: Event[]) => ({
        id: name,
        connection: name,
        user,
        conversationId: id,
        sentEntries: new Set<number>(),
        orderKey: "",
        send: (event: string, data: unknown) =>
            events.push({ event, data: data as Record<string, unknown> }),
    });
    const mine: Event[] = [];
    const ownerTab = tab("tab-owner", owner(), mine);
    const guestTab = tab("tab-guest", guest.user, []);

    type People = { name: string }[];
    const people = () =>
        (mine.findLast((each) => each.event === "presence")?.data.people ?? []) as People;

    try {
        await app.attach(ownerTab);
        assert.deepEqual(mine.find((each) => each.event === "chat")?.data, {
            conversationId: id,
            full: true,
            messages: [],
        });
        await app.attach(guestTab);
        assert.deepEqual(
            people()
                .map((each) => each.name)
                .sort(),
            ["Alex", owner().name].sort(),
        );

        const posted = await app.collab.postChat(id, guest.user, {
            text: "  hi team  ",
            requestId: "r1",
        });

        assert.equal(
            (await app.collab.postChat(id, guest.user, { text: "hi team", requestId: "r1" })).id,
            posted.id,
            "a retry does not post twice",
        );
        await until(
            () =>
                mine.some(
                    (each) =>
                        each.event === "chat" &&
                        (each.data.messages as { id: string }[]).some(
                            (message) => message.id === posted.id,
                        ),
                ),
            "the message to reach the other tab",
        );

        app.detach(guestTab);
        await until(() => people().length === 1, "Alex to leave");
    } finally {
        app.detach(ownerTab);
        app.detach(guestTab);
        app.config.removeUser(guest.user.id);
    }

    await app.close();
    app = await open();
    const stored = await app.harness.snapshot(ChatDoc, id, context);

    assert.deepEqual(
        stored?.messages.map((message) => [message.name, message.text]),
        [["Alex", "hi team"]],
    );
});

/** A fake browser tab attached to a conversation, recording what the server sends it. */
test("viewers read and chat but never steer; people invited to one session see only that session", async () => {
    const id = await newSession();
    const other = await newSession();
    const viewer = app.config.addUser("Vee", "viewer").user;
    const scoped = app.config.addUser("Sam", "guest", [String(id)]).user;

    try {
        await assert.rejects(
            app.commands.submit(id, viewer, { text: "hi", requestId: "v1" }),
            /not steer/,
        );
        await assert.rejects(app.commands.abort(id, viewer), /not steer/);
        await assert.rejects(app.commands.createSession(viewer, { cwd: work }), /not steer/);
        await assert.rejects(app.answerApproval("nope", true, viewer), /not steer/);
        assert.equal(
            (await app.collab.postChat(id, viewer, { text: "just watching", requestId: "v2" }))
                .text,
            "just watching",
        );

        assert.deepEqual(
            app.sessions(scoped).map((each) => each.id),
            [Number(id)],
        );
        assert.ok(app.sessions(owner()).length >= 2);
        await assert.rejects(
            app.commands.submit(other, scoped, { text: "hi", requestId: "s1" }),
            /not shared/,
        );
        await assert.rejects(app.commands.createSession(scoped, { cwd: work }), /one session/);
        // Nor move it elsewhere: what they may read is its folder.
        await assert.rejects(
            app.commands.configure(id, scoped, { cwd: "/etc" }),
            /cannot move it to another folder/,
        );
        assert.equal(app.cwdOf(id), work);
        const tab = fakeTab(other, scoped);

        await app.attach(tab.client);
        assert.match(String(tab.last("missing")?.message), /not shared/);
        app.detach(tab.client);

        // The owner widens Sam's access and makes Vee a guest.
        app.setAccess(owner(), scoped.id, { sessions: null });
        assert.equal(app.config.userById(scoped.id)?.sessions, undefined);
        app.setAccess(owner(), viewer.id, { role: "guest" });
        assert.equal(app.config.userById(viewer.id)?.role, "guest");
        assert.throws(() => app.setAccess(viewer, scoped.id, { role: "viewer" }), /owner/);
        assert.throws(
            () => app.setAccess(owner(), owner().id, { role: "viewer" }),
            /owner can do everything/,
        );
    } finally {
        app.config.removeUser(viewer.id);
        app.config.removeUser(scoped.id);
    }
});

test("take turns: only the driver steers, others ask, the driver hands over", async () => {
    const id = await newSession();
    const alex = app.config.addUser("Alex", "guest").user;
    const ownerTab = fakeTab(id, owner());
    const alexTab = fakeTab(id, alex);

    try {
        await app.attach(ownerTab.client);
        await app.attach(alexTab.client);
        await app.collab.turns(id, owner(), { action: "on" });
        await assert.rejects(
            app.commands.submit(id, alex, { text: "my turn?", requestId: "t1" }),
            /is driving/,
        );
        await assert.rejects(app.collab.turns(id, alex, { action: "claim" }), /is driving/);
        await app.collab.turns(id, alex, { action: "ask" });
        await until(
            () =>
                (alexTab.field("turns") as { asks?: string[] } | undefined)?.asks?.includes(
                    alex.id,
                ) === true,
            "the ask to show",
        );
        await app.collab.turns(id, owner(), { action: "handover", to: alex.id });
        await until(
            () => (ownerTab.field("turns") as { driver?: string } | undefined)?.driver === alex.id,
            "Alex to drive",
        );
        await assert.rejects(
            app.commands.submit(id, owner(), { text: "me again", requestId: "t2" }),
            /Alex is driving/,
        );
        await app.commands.submit(id, alex, { text: "hello from the driver", requestId: "t3" });
    } finally {
        app.detach(ownerTab.client);
        app.detach(alexTab.client);
        app.config.removeUser(alex.id);
    }
});

test("a tab gets the queue when it changes, not with each update of a turn, and only the start of each message", async () => {
    const id = await newSession();
    const tab = fakeTab(id, owner());
    const late = fakeTab(id, owner());

    type Row = { text?: string };
    const queue = (of = tab) => (of.field("inbox") ?? []) as Row[];
    const views = () => tab.events.flatMap((each) => (each.event === "view" ? [each.data] : []));
    const streaming = () =>
        (tab.last("view")?.live as { generation?: unknown } | undefined)?.generation !== undefined;

    await app.attach(tab.client);

    try {
        const conversation = (await app.harness.conversation(id, context))!;

        await app.commands.submit(id, owner(), {
            text: "stream a long answer",
            requestId: crypto.randomUUID(),
        });
        await until(streaming, "the answer to stream");
        // While it streams: a long paste and a picture.
        await app.commands.submit(id, owner(), {
            text: `paste: ${"x".repeat(200_000)}`,
            requestId: crypto.randomUUID(),
        });
        await conversation.submit(
            {
                type: "input",
                content: [
                    { type: "text", text: "look at this" },
                    { type: "image", mimeType: "image/png", data: "A".repeat(300_000) },
                ],
                whenBusy: "followUp",
                requestId: "queue-picture",
            },
            context,
        );
        await until(() => queue().length === 2, "both to wait");
        const from = views().length;

        // The answer streams on, updating the view every 90 ms.
        await until(() => views().length >= from + 5, "five updates as it streamed");
        assert.ok(streaming(), "it still streams");
        const later = views().slice(from);

        assert.ok(later.length >= 5, `${later.length} updates as it streamed`);
        assert.equal(
            later.filter((view) => "inbox" in view).length,
            0,
            "no update repeated the queue",
        );

        const [paste, picture] = queue();

        assert.equal(paste!.text!.length, 501);
        assert.equal(picture!.text, "look at this", "its text, not the picture");
        assert.ok(JSON.stringify(queue()).length < 2000);

        // A tab that comes now gets the queue with its first view.
        await app.attach(late.client);
        assert.deepEqual(queue(late), queue());

        // A change is sent: stopping withdraws them.
        await app.commands.abort(id, owner());
        await until(() => queue().length === 0 && queue(late).length === 0, "the queue to empty");
    } finally {
        app.detach(tab.client);
        app.detach(late.client);
    }
});

test("a tab of protocol 3 gets the answer being written as what changed, an older tab whole", async () => {
    const { liveMessage } = (await import(
        new URL("../../../web/sessions/stream/live.js", import.meta.url).href
    )) as {
        liveMessage: (current: unknown, update: unknown) => unknown;
    };
    const id = await newSession();
    const tab = fakeTab(id, owner(), 3);
    const old = fakeTab(id, owner(), 2);

    type Live = { generation?: { message?: { keep?: number } } };
    const lives = (of: typeof tab) =>
        of.events.flatMap((each) => (each.event === "view" ? [each.data.live as Live] : []));
    const size = (of: typeof tab) => JSON.stringify(lives(of)).length;

    await app.attach(tab.client);
    await app.attach(old.client);

    try {
        await app.commands.submit(id, owner(), {
            text: "stream a long answer",
            requestId: crypto.randomUUID(),
        });
        await until(() => size(old) > 200_000, "the answer to stream a while");
        // Both tabs get each update at once: the new one's changes add up to the old one's whole message.
        let shown: unknown = undefined;

        for (const live of lives(tab)) {
            shown = liveMessage(shown, live.generation?.message);
        }

        assert.deepEqual(shown, lives(old).at(-1)!.generation?.message);
        assert.ok(lives(tab).some((live) => live.generation?.message?.keep !== undefined));
        assert.ok(lives(old).every((live) => live.generation?.message?.keep === undefined));
        assert.ok(size(tab) * 5 < size(old), `${size(tab)} bytes, against ${size(old)}`);
        await app.commands.abort(id, owner());
    } finally {
        app.detach(tab.client);
        app.detach(old.client);
    }
});

test("a tab of protocol 4 opens a long session with its newest rows, and asks for earlier ones", async () => {
    const id = await newSession();

    // 90 messages and 90 answers: more rows than a view brings.
    for (let n = 1; n <= 90; n++) {
        await say(id, `message ${n}`);
    }

    const tab = fakeTab(id, owner(), 4);
    const old = fakeTab(id, owner(), 3);

    type Entry = { id: number; kind: string; text?: string };
    const view = (of: typeof tab) =>
        of.events.find((each) => each.event === "view")!.data as {
            entries: Entry[];
            order: number[];
        };
    const isRow = (entry: Entry) => entry.kind === "user" || entry.kind === "assistant";

    await app.attach(tab.client);
    await app.attach(old.client);

    try {
        await until(
            () => tab.last("view") !== undefined && old.last("view") !== undefined,
            "the views",
        );
        const all = view(old).entries;
        const first = view(tab).entries;

        // Older code gets every entry; the new, the order of all of them and the entries of the newest 80 rows, with the
        // turn before the oldest, which says what was open there (`turnStart`).
        assert.equal(all.filter(isRow).length, 180);
        assert.deepEqual(view(tab).order, view(old).order);
        assert.equal(first.filter(isRow).length, 82);
        assert.deepEqual(first, all.slice(-first.length));
        assert.equal(first[0]!.kind, "user");

        // Earlier ones as asked: some rows (from a message on), up to an entry, or all of them.
        const room = await app.room(id);

        try {
            const rows = room.entriesBefore(first[0]!.id, { rows: 20 });

            assert.equal(rows.filter(isRow).length, 22);
            assert.deepEqual(rows, all.slice(-first.length - rows.length, -first.length));
            assert.deepEqual(
                room.entriesBefore(first[0]!.id, { from: all[3]!.id }),
                all.slice(2, -first.length),
            );
            assert.deepEqual(room.entriesBefore(first[0]!.id), all.slice(0, -first.length));
            assert.deepEqual(room.entriesBefore(-1), []);
        } finally {
            app.releaseRoom(room);
        }

        // An update brings only what is new, not the entries the first view left out.
        await say(id, "one more");
        const sent = () =>
            tab.events
                .filter((each) => each.event === "view")
                .slice(1)
                .flatMap((each) => each.data.entries as Entry[])
                .filter(isRow)
                .map((entry) => entry.text ?? entry.kind);

        await until(() => sent().length >= 2, "the update with the answer");
        assert.deepEqual(sent(), ["one more", "assistant"]);
    } finally {
        app.detach(tab.client);
        app.detach(old.client);
    }
});

test("a tab of protocol 5 gets a session's newest entries light first, and whole right after", async () => {
    const id = await newSession();

    await say(id, "think and write a big file");
    const tab = fakeTab(id, owner(), 5);
    const old = fakeTab(id, owner(), 4);

    type Block = { type: string; text?: string; args?: { content?: string }; partial?: boolean };
    type Entry = {
        id: number;
        kind: string;
        text?: string;
        blocks?: Block[];
        partial?: boolean;
    };
    const views = (of: typeof tab) =>
        of.events
            .filter((each) => each.event === "view")
            .map((each) => each.data as { full: boolean; entries: Entry[] });

    await app.attach(tab.client);
    await app.attach(old.client);

    try {
        await until(() => views(tab).length >= 2 && views(old).length >= 1, "the views");
        const whole = views(old)[0]!.entries;
        const [first, next] = views(tab);
        const call = whole.find((entry) =>
            entry.blocks?.some((block) => block.type === "thinking"),
        )!;
        const result = whole.find((entry) => entry.kind === "toolResult")!;
        const light = first!.entries.find((entry) => entry.id === call.id)!;

        // The first view has the same entries, the thought without its words and the file cut short, marked partial.
        assert.equal(first!.full, true);
        assert.deepEqual(
            first!.entries.map((entry) => entry.id),
            whole.map((entry) => entry.id),
        );
        assert.equal(light.partial, true);
        assert.deepEqual(
            light.blocks!.map((block) => [block.type, block.partial]),
            [
                ["thinking", true],
                ["toolCall", true],
            ],
        );
        assert.equal(light.blocks![0]!.text, "");
        assert.equal(light.blocks![1]!.args!.content!.length, 300);
        // A short result is whole already, and words are never cut.
        assert.equal(first!.entries.find((entry) => entry.id === result.id)!.partial, undefined);
        assert.ok(first!.entries.every((entry) => entry.kind !== "user" || !entry.partial));

        // The next update brings the light ones whole, and nothing else.
        assert.equal(next!.full, false);
        assert.deepEqual(next!.entries, [call]);

        // And later updates do not bring them again.
        await say(id, "one more");
        await until(
            () =>
                views(tab).some((each) => each.entries.some((entry) => entry.text === "one more")),
            "the update with the message",
        );
        assert.ok(
            views(tab)
                .slice(2)
                .every((each) => each.entries.every((entry) => entry.id !== call.id)),
        );
    } finally {
        app.detach(tab.client);
        app.detach(old.client);
    }
});

test("a tab does not get the session list again when it did not change", async () => {
    const id = await newSession();
    const tab = fakeTab(id, owner());
    const again = fakeTab(id, owner());
    const lists = () => tab.events.filter((each) => each.event === "sessions").length;
    const pause = () => new Promise((resolve) => setTimeout(resolve, 600));

    await app.attach(tab.client);

    try {
        await pause();
        const before = lists();

        // The same person in the same session again: the list says the same, though it is worked out again.
        await app.attach(again.client);
        await pause();
        assert.equal(lists(), before);
    } finally {
        app.detach(tab.client);
        app.detach(again.client);
    }
});

test("requests with the wrong types are refused, and nothing odd is stored", async () => {
    const id = await newSession();

    await assert.rejects(
        app.commands.updateSession(id, owner(), { archived: "yes" as never }),
        /archived must be true or false/,
    );
    await assert.rejects(
        app.commands.configure(id, owner(), { thinkingLevel: "banana" }),
        /thinkingLevel must be one of/,
    );
    assert.equal(app.sessions().find((each) => each.id === Number(id))?.archived, undefined);
});

test("the harness disables the crash-loop guard for long task phases", async () => {
    const { Harness } = await import("@earendil-works/pi-durable");
    const opened = mock.method(Harness, "open");
    let isolated: App | undefined;

    try {
        isolated = await openApp(faux, join(root, "restart-settings"));
        const settings = opened.mock.calls[0]!.arguments[1].settings;

        assert.equal(
            (typeof settings === "function" ? settings() : settings)?.restartLimit,
            Infinity,
        );
    } finally {
        opened.mock.restore();
        await isolated?.close();
    }
});

test("failed harness initialization closes its opened storage before releasing the lock", async () => {
    const { Harness } = await import("@earendil-works/pi-durable");
    const dataDir = join(root, "failed-harness-initialization");
    let storageClosed = false;
    const failed = mock.method(Harness, "open", async (storage: Storage) => {
        const close = storage.close.bind(storage);

        mock.method(storage, "close", async (closeContext: Parameters<Storage["close"]>[0]) => {
            assert.equal(existsSync(join(dataDir, "harness.lock")), true);
            assert.equal(existsSync(join(dataDir, "harness.lock.identity")), true);
            await close(closeContext);
            storageClosed = true;
        });

        throw new Error("scripted harness failure");
    });

    try {
        await assert.rejects(openApp(faux, dataDir), /scripted harness failure/);
    } finally {
        failed.mock.restore();
    }

    assert.equal(storageClosed, true);
    assert.equal(existsSync(join(dataDir, "harness.lock")), false);
    assert.equal(existsSync(join(dataDir, "harness.lock.identity")), false);
    await (await openApp(faux, dataDir)).close();
});

test("a dead holder's lock is taken over; live legacy holders with normal or renamed commands are respected", async () => {
    const dataDir = join(root, "locks");

    mkdirSync(dataDir, { recursive: true });
    const lock = join(dataDir, "harness.lock");
    const openHere = () => openApp(faux, dataDir);
    // A changed command name is not proof that the old holder stopped.
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
        argv0: "not-node",
    });
    const node = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);

    try {
        writeFileSync(lock, "999999999\n");
        await (await openHere()).close();

        writeFileSync(lock, `${other.pid}\n`);
        await assert.rejects(
            openHere(),
            new RegExp(`already running on this data directory \\(pid ${other.pid}\\)`),
        );

        writeFileSync(lock, `${node.pid}\n`);
        await assert.rejects(
            openHere(),
            new RegExp(`already running on this data directory \\(pid ${node.pid}\\)`),
        );
    } finally {
        other.kill();
        node.kill();
        await Promise.all([once(other, "exit"), once(node, "exit")]);
    }
});

test("notes refuse a stale edit, and a mention reaches the person in another session", async () => {
    const id = await newSession();
    const other = await newSession();
    const alex = app.config.addUser("Alex", "guest").user;
    const elsewhere = fakeTab(other, alex);

    try {
        await app.attach(elsewhere.client);
        const saved = await app.collab.saveNotes(id, alex, "plan: ship it", 0);

        assert.equal(saved.rev, 1);
        await assert.rejects(
            app.collab.saveNotes(id, owner(), "stale edit", 0),
            /Alex changed the notes/,
        );

        const posted = await app.collab.postChat(id, owner(), {
            text: "@alex look at this, cc @Alexander",
            requestId: "m1",
        });

        assert.deepEqual(posted.mentions, [alex.id]);
        await until(
            () =>
                elsewhere.events.some(
                    (each) =>
                        each.event === "notice" &&
                        String(each.data.message).includes("mentioned you"),
                ),
            "Alex to hear about the mention elsewhere",
        );
    } finally {
        app.detach(elsewhere.client);
        app.config.removeUser(alex.id);
    }
});

test("invites carry a role and a session over HTTP, and viewers get 403 on steering routes", async () => {
    const { base, close, call } = await serve();
    const id = await newSession();
    const joined: string[] = [];

    try {
        const invite = (await (
            await call(app.config.ownerToken, "invite", { role: "viewer", session: Number(id) })
        ).json()) as { code: string; grant: unknown };

        assert.deepEqual(invite.grant, { role: "viewer", session: String(id) });
        const redeemed = await fetch(`${base}/join/${invite.code}`, {
            method: "POST",
            body: "name=Watcher",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            redirect: "manual",
        });
        const token = decodeURIComponent(
            /pocket_auth=([^;]+)/.exec(redeemed.headers.get("set-cookie") ?? "")![1]!,
        );
        const watcher = app.config.users.find((each) => each.name === "Watcher")!;

        joined.push(watcher.id);
        assert.equal(watcher.role, "viewer");
        assert.deepEqual(watcher.sessions, [String(id)]);
        assert.equal(
            (await call(token, `c/${id}/submit`, { text: "hi", requestId: "x" })).status,
            403,
        );
        assert.equal((await call(token, `c/${id}/abort`, {})).status, 403);
        assert.equal((await call(token, "invite", {})).status, 403);
        assert.equal((await call(token, "fs?path=/")).status, 403);
        assert.equal(
            (await call(token, "fs", { path: join(root, "made-by-watcher") })).status,
            403,
        );
        assert.equal((await call(token, `c/${id}/files`)).status, 403);
        assert.equal((await call(token, `c/${id}/view?path=README.md`)).status, 403);
        assert.equal((await call(token, `c/${id}/download?path=README.md`)).status, 403);
        assert.equal((await call(token, `c/${id}/shell`, { command: "echo hi" })).status, 403);
        assert.equal((await call(token, `c/${id}/changes/revert`, { path: "a.txt" })).status, 403);
        assert.equal(
            (await call(token, `c/${id}/chat`, { text: "hello", requestId: "y" })).status,
            200,
        );
        assert.equal(
            (await call(token, `c/${Number(id) + 999}/chat`, { text: "hello", requestId: "z" }))
                .status,
            404,
        );
        const sessions = (await (await call(token, "sessions")).json()) as { id: number }[];

        assert.deepEqual(
            sessions.map((each) => each.id),
            [Number(id)],
        );
    } finally {
        for (const userId of joined) {
            app.config.removeUser(userId);
        }

        close();
    }
});

test("a session's file downloads as bytes to save, under its own name; a folder does not", async () => {
    const { base, close } = await serve();
    const download = (path: string) =>
        fetch(`${base}/api/c/${id}/download?path=${encodeURIComponent(path)}`, {
            headers: { authorization: `Bearer ${app.config.ownerToken}` },
        });
    const id = await newSession();
    const bytes = Buffer.from([0, 1, 2, 255, 10, 60, 104, 49, 62]);

    mkdirSync(join(app.cwdOf(id), "out"), { recursive: true });
    writeFileSync(join(app.cwdOf(id), "out", "página (1).html"), bytes);

    try {
        const saved = await download("out/página (1).html");

        assert.equal(saved.status, 200);
        assert.equal(saved.headers.get("content-type"), "application/octet-stream");
        assert.equal(
            saved.headers.get("content-disposition"),
            `attachment; filename="p_gina (1).html"; filename*=UTF-8''p%C3%A1gina%20%281%29.html`,
        );
        assert.deepEqual(Buffer.from(await saved.arrayBuffer()), bytes);
        assert.equal((await download("out")).status, 409);
        assert.equal((await download("out/missing.txt")).status, 404);
    } finally {
        close();
    }
});

test("the owner signs another device in as the owner: owner only, once, no one new, and a new owner token signs it out", async () => {
    const { base, close, call } = await serve();
    const signIn = (code: string, site: string) =>
        fetch(`${base}/join/${code}`, {
            method: "POST",
            redirect: "manual",
            body: "",
            headers: {
                "content-type": "application/x-www-form-urlencoded",
                "sec-fetch-site": site,
            },
        });
    const id = await newSession();
    const guest = app.config.addUser("Gwen", "guest");
    const viewer = app.config.addUser("Vic", "viewer");

    try {
        // Only the owner makes one, and it is never for one session.
        const invite = (await (
            await call(app.config.ownerToken, "invite", { role: "owner" })
        ).json()) as { code: string; grant: unknown };

        assert.deepEqual(invite.grant, { role: "owner" });
        assert.equal((await call(guest.token, "invite", { role: "owner" })).status, 403);
        assert.equal((await call(viewer.token, "invite", { role: "owner" })).status, 403);
        assert.deepEqual(
            (
                (await (
                    await call(app.config.ownerToken, "invite", {
                        role: "owner",
                        session: Number(id),
                    })
                ).json()) as { grant: unknown }
            ).grant,
            { role: "owner" },
        );

        // Another site cannot spend it.
        assert.equal((await signIn(invite.code, "cross-site")).status, 403);
        assert.equal(
            (await fetch(`${base}/join/${invite.code}`)).status,
            200,
            "the invite still works",
        );

        // The device gets the owner's token, and no one new is made.
        const people = app.config.users.length;
        const signed = await signIn(invite.code, "same-origin");

        assert.equal(signed.status, 303);
        const cookie = decodeURIComponent(
            /pocket_auth=([^;]+)/.exec(signed.headers.get("set-cookie") ?? "")![1]!,
        );

        assert.equal(cookie, app.config.ownerToken);
        assert.equal(app.config.users.length, people);
        const me = await fetch(`${base}/api/me`, { headers: { cookie: `pocket_auth=${cookie}` } });

        assert.equal(
            ((await me.json()) as { user: { id: string; role: string } }).user.id,
            owner().id,
        );

        // It works once.
        assert.equal((await signIn(invite.code, "same-origin")).status, 410);

        // An owner invite made by anyone else (past the API's check) signs no one in.
        const auth = new Auth(app.config);
        const forged = auth.createInvite(guest.user, { role: "owner" });

        assert.equal(auth.redeem(forged.code, ""), undefined);
        assert.equal(auth.invite(forged.code), undefined, "and it is spent");

        // A new owner token signs the device out.
        app.config.rotateOwnerToken();
        assert.equal(
            (await fetch(`${base}/api/me`, { headers: { cookie: `pocket_auth=${cookie}` } }))
                .status,
            401,
        );
    } finally {
        app.config.removeUser(guest.user.id);
        app.config.removeUser(viewer.user.id);
        close();
    }
});

test("people pick a face as bots do: checked, sent to everyone, and cleared back to the one from their id", async () => {
    const { base, close } = await serve();
    const guest = app.config.addUser("Faced", "guest");
    const call = (body?: unknown) =>
        fetch(`${base}/api/me`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                authorization: `Bearer ${guest.token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

    type Hello = {
        user: { name: string; face?: unknown };
        users: { id: string; face?: unknown }[];
    };

    const expectFace = async (name: string, face: unknown) => {
        const hello = (await (await call()).json()) as Hello;

        assert.equal(hello.user.name, name);
        assert.deepEqual(hello.user.face, face);
        assert.deepEqual(hello.users.find((each) => each.id === guest.user.id)?.face, face);
    };

    try {
        // A face alone keeps the name.
        assert.equal(
            (await call({ face: { skin: "clay", shape: "cat", color: "#AABBCC" } })).status,
            200,
        );
        await expectFace("Faced", { skin: "clay", shape: "cat", color: "#aabbcc" });

        // Nothing odd is kept.
        assert.equal((await call({ face: { skin: "fur" } })).status, 400);
        assert.equal((await call({ face: { color: "red" } })).status, 400);
        assert.equal((await call({ face: "clay" })).status, 400);
        assert.equal((await call({})).status, 400, "a name or a face");

        // Every pick from the id: no face stored.
        assert.equal(
            (await call({ name: "Faced", face: { skin: "", eyes: "", shape: "", color: "" } }))
                .status,
            200,
        );
        await expectFace("Faced", undefined);

        // AV-2: stored avatar round-trip, legacy omission preservation, null reset, and om rejection.
        const chosenAvatar = {
            style: "buddy",
            shell: "white",
            accessory: "glasses",
            eyes: "dots",
            animated: false,
        };

        assert.equal(
            (await call({ face: { color: "#7aa2f7", avatar: chosenAvatar } })).status,
            200,
        );
        await expectFace("Faced", { color: "#7aa2f7", avatar: chosenAvatar });

        // Legacy face save without `avatar` key preserves the stored avatar while replacing other fields.
        assert.equal((await call({ face: { skin: "clay" } })).status, 200);
        const kept = { skin: "clay", avatar: chosenAvatar };

        await expectFace("Faced", kept);

        // Rename-only save preserves stored face and avatar.
        assert.equal((await call({ name: "Faced Two" })).status, 200);
        await expectFace("Faced Two", kept);

        // Exclusive `om`, excluded `hero`/`cape`, and invalid animated get 400 and change neither name nor face.
        for (const badAvatar of [
            { style: "terminal", accessory: "om" },
            { style: "hero" },
            { style: "classic", accessory: "cape" },
            { style: "classic", animated: "false" },
            { style: "classic", eyes: "" },
            "buddy",
        ]) {
            assert.equal(
                (await call({ name: "Blocked", face: { skin: "holo", avatar: badAvatar } })).status,
                400,
            );
            await expectFace("Faced Two", kept);
        }

        // Explicit `avatar: null` clears the stored avatar (and when other picks are empty, clears `face`).
        assert.equal((await call({ face: { avatar: null } })).status, 200);
        await expectFace("Faced Two", undefined);
    } finally {
        app.config.removeUser(guest.user.id);
        close();
    }
});

test("invalid or revoked credentials never sign in as the local owner", async (t) => {
    const { base, call, close } = await serve({ localOwner: true });
    const guest = app.config.addUser("Former guest", "guest");
    const me = (cookie: string) => fetch(`${base}/api/me`, { headers: { cookie } });

    t.after(close);
    assert.equal((await me("pocket_auth=")).status, 200);
    assert.equal((await call(guest.token, "me")).status, 200);
    app.config.removeUser(guest.user.id);
    assert.equal((await me(`pocket_auth=${guest.token}`)).status, 401);
    assert.equal((await call(guest.token, "me")).status, 401);
    assert.equal((await call("invalid", "me")).status, 401);
});

test("a browser on this machine is the owner with no sign-in; other sites, names, and tunnels are not", async () => {
    const [{ port: local, close: closeLocal }, { port: plain, close: closePlain }] =
        await Promise.all([serve({ localOwner: true }), serve({ localOwner: false })]);
    // node:http, not fetch, which never sends a Host of its own.
    const me = (port: number, headers: Record<string, string> = {}) =>
        new Promise<{ status: number; json: () => Promise<unknown> }>((resolve, reject) =>
            get({ host: "127.0.0.1", port, path: "/api/me", headers }, (response) => {
                let body = "";

                response.on("data", (chunk) => (body += chunk));
                response.on("end", () =>
                    resolve({ status: response.statusCode!, json: async () => JSON.parse(body) }),
                );
            }).on("error", reject),
        );
    const guest = app.config.addUser("Gil", "guest");

    try {
        const owned = await me(local!);

        assert.equal(owned.status, 200);
        assert.equal(((await owned.json()) as { user: { id: string } }).user.id, ownerOf(app).id);
        // Typed in the address bar, or from the app's own page, by any loopback name.
        assert.equal((await me(local!, { "sec-fetch-site": "none" })).status, 200);
        assert.equal(
            (
                await me(local!, {
                    host: `localhost:${local}`,
                    origin: `http://localhost:${local}`,
                    "sec-fetch-site": "same-origin",
                })
            ).status,
            200,
        );
        // A guest's cookie on this machine stays the guest's.
        const guestMe = await me(local!, { cookie: `pocket_auth=${guest.token}` });

        assert.equal(((await guestMe.json()) as { user: { id: string } }).user.id, guest.user.id);

        // Not from another site's page, a name pointed here, a tunnel, or a server that does not let it in.
        for (const headers of [
            { "sec-fetch-site": "cross-site" },
            { "sec-fetch-site": "same-site" },
            { origin: "http://evil.example" },
            { origin: `http://localhost:${Number(local) + 1}` },
            { host: `evil.example:${local}` },
            { "x-forwarded-for": "203.0.113.9" },
            { "x-forwarded-host": "box.tail1234.ts.net" },
        ] as Record<string, string>[]) {
            assert.equal((await me(local!, headers)).status, 401, JSON.stringify(headers));
        }

        assert.equal((await me(plain!)).status, 401);
    } finally {
        app.config.removeUser(guest.user.id);

        closeLocal();
        closePlain();
    }
});

test("an invite lasts as long as asked (an owner's always 15 minutes), outlives a restart, and ends when its maker moves on", async () => {
    const { base, close, call } = await serve();
    const make = async (body: unknown) =>
        (await (await call(app.config.ownerToken, "invite", body)).json()) as {
            code: string;
            expiresAt: number;
            minutes: number;
        };
    const live = async (code: string) => (await fetch(`${base}/join/${code}`)).status === 200;
    const guest = app.config.addUser("Gil", "guest");
    const MINUTE = 60_000;

    try {
        // As long as asked, 15 minutes when not said; an owner invite, 15 whatever is asked.
        for (const [body, minutes] of [
            [{}, 15],
            [{ minutes: 7 * 24 * 60, role: "owner" }, 15],
        ] as const) {
            const before = Date.now();
            const invite = await make(body);

            assert.equal(invite.minutes, minutes, JSON.stringify(body));
            assert.ok(
                invite.expiresAt >= before + minutes * MINUTE &&
                    invite.expiresAt <= Date.now() + minutes * MINUTE,
                JSON.stringify(body),
            );
        }

        // Kept in the data folder, by the code's hash: another start of the server (on a copy, which writes nothing back
        // here) finds it.
        const week = await make({ minutes: 7 * 24 * 60 });
        const copy = mkdtempSync(join(root, "config-"));

        copyFileSync(app.config.file, join(copy, "config.json"));
        const again = new Auth(new ConfigStore(copy));

        assert.deepEqual(again.invite(week.code), { role: "guest" });
        assert.ok(!readFileSync(app.config.file, "utf8").includes(week.code));

        // Only whoever made it ends it.
        assert.equal((await call(guest.token, "invite/cancel", { code: week.code })).status, 200);
        assert.ok(await live(week.code), "someone else cannot end it");
        assert.equal(
            (await call(app.config.ownerToken, "invite/cancel", { code: week.code })).status,
            200,
        );
        assert.ok(!(await live(week.code)), "its maker can");
        const guests = (await (await call(guest.token, "invite", { minutes: 60 })).json()) as {
            code: string;
        };

        await call(app.config.ownerToken, "invite/cancel", { code: guests.code });
        assert.ok(await live(guests.code), "not even the owner ends someone else's");

        // Two devices spending one at once: one gets in.
        const once = await make({ minutes: 60 });
        const both = await Promise.all(
            ["One", "Two"].map((name) =>
                fetch(`${base}/join/${once.code}`, {
                    method: "POST",
                    redirect: "manual",
                    body: `name=${name}`,
                    headers: { "content-type": "application/x-www-form-urlencoded" },
                }),
            ),
        );

        assert.deepEqual(both.map((each) => each.status).sort(), [303, 410]);

        for (const name of ["One", "Two"]) {
            const joined = app.config.users.find((each) => each.name === name);

            if (joined !== undefined) {
                app.config.removeUser(joined.id);
            }
        }

        // It works until its time is up, and not after.
        const auth = new Auth(app.config);

        mock.timers.enable({ apis: ["Date"], now: Date.now() });

        try {
            const hour = auth.createInvite(owner(), { role: "guest" }, 60);
            const late = auth.createInvite(owner(), { role: "guest" }, 60);

            mock.timers.tick(59 * MINUTE);
            const inTime = auth.redeem(hour.code, "In Time");

            assert.equal(inTime?.user.role, "guest");
            app.config.removeUser(inTime!.user.id);
            mock.timers.tick(2 * MINUTE);
            assert.equal(auth.redeem(late.code, "Too Late"), undefined);
        } finally {
            mock.timers.reset();
        }

        // Someone removed takes the invites they made along.
        const leaving = app.config.addUser("Lee", "guest").user;
        const left = auth.createInvite(leaving, { role: "viewer" }, 24 * 60);

        app.config.removeUser(leaving.id);
        assert.equal(auth.invite(left.code), undefined);
        assert.ok(!(await live(left.code)));

        // A new owner token ends owner invites not yet used, which would hand it out; others stay.
        const mine = auth.createInvite(owner(), { role: "owner" });
        const theirs = auth.createInvite(owner(), { role: "guest" }, 24 * 60);

        app.config.rotateOwnerToken();
        assert.equal(auth.invite(mine.code), undefined);
        assert.deepEqual(auth.invite(theirs.code), { role: "guest" });
    } finally {
        app.config.removeUser(guest.user.id);
        close();
    }
});

test("people who signed in through a Cloudflare quick tunnel are removed once that tunnel is gone", async () => {
    const { base, close } = await serve();
    const owner = {
        authorization: `Bearer ${app.config.ownerToken}`,
        "x-pocket": "1",
        "content-type": "application/json",
    };

    const join = async (name: string, host?: string): Promise<string> => {
        const { code } = (await (
            await fetch(`${base}/api/invite`, { method: "POST", headers: owner, body: "{}" })
        ).json()) as { code: string };
        const headers: Record<string, string> = {
            "content-type": "application/x-www-form-urlencoded",
            ...(host === undefined ? {} : { "x-forwarded-host": host }),
        };
        const joined = await fetch(`${base}/join/${code}`, {
            method: "POST",
            body: `name=${name}`,
            headers,
            redirect: "manual",
        });

        return decodeURIComponent(
            /pocket_auth=([^;]+)/.exec(joined.headers.get("set-cookie") ?? "")![1]!,
        );
    };

    const named = (name: string) => app.config.users.find((each) => each.name === name);
    const before = app.access;

    try {
        await join("Tunnelled", "old-tunnel.trycloudflare.com");
        await join("Wifi");
        const legacy = await join("Legacy");

        assert.equal(named("Tunnelled")?.tunnel, "old-tunnel.trycloudflare.com");
        assert.equal(named("Wifi")?.tunnel, undefined);
        // Someone who joined before tunnels were recorded is tagged when their cookie comes back through one.
        await fetch(`${base}/api/me`, {
            headers: {
                cookie: `pocket_auth=${encodeURIComponent(legacy)}`,
                "x-forwarded-host": "old-tunnel.trycloudflare.com",
            },
        });
        assert.equal(named("Legacy")?.tunnel, "old-tunnel.trycloudflare.com");

        // A server restart keeps the tunnel: nobody is removed.
        app.setReach({
            mode: "cloudflare",
            label: "Cloudflare Tunnel",
            url: "https://old-tunnel.trycloudflare.com",
        });
        assert.ok(named("Tunnelled") && named("Legacy") && named("Wifi"));
        // A new tunnel: its address is new, so the old one's people go. Others and the owner stay.
        app.setReach({
            mode: "cloudflare",
            label: "Cloudflare Tunnel",
            url: "https://new-tunnel.trycloudflare.com",
        });
        assert.equal(named("Tunnelled"), undefined);
        assert.equal(named("Legacy"), undefined);
        assert.ok(named("Wifi"));
        assert.ok(app.config.users.some((each) => each.role === "owner"));
    } finally {
        app.access = before;

        for (const name of ["Tunnelled", "Wifi", "Legacy"]) {
            const user = named(name);

            if (user !== undefined) {
                app.config.removeUser(user.id);
            }
        }

        close();
    }
});

test("the web edge: page policy, local redirects, asked account switches, no cross-site sign-ins, clean uploads, scoped people", async () => {
    const { port, base, close } = await serve();
    const ownerToken = app.config.ownerToken;
    const id = await newSession();
    const other = await newSession();
    const guest = app.config.addUser("Gus", "guest");
    const scoped = app.config.addUser("Sam", "viewer", [String(id)]);
    const elsewhere = app.config.addUser("Eve", "guest", [String(other)]);
    const cookie = (response: Response) => response.headers.get("set-cookie") ?? "";

    try {
        for (const path of ["/", `/s/${id}`, "/index.html"]) {
            await servedImports(await fetch(base + path));
        }

        // After signing in, only paths on this server.
        const login = (query: string, headers: Record<string, string> = {}) =>
            fetch(`${base}/login?${query}`, { redirect: "manual", headers });

        for (const next of ["//evil.example/x", "/\\evil.example/x", "https://evil.example/"]) {
            assert.equal(
                (await login(`token=${ownerToken}&next=${encodeURIComponent(next)}`)).headers.get(
                    "location",
                ),
                "/",
                next,
            );
        }

        assert.equal(
            (await login(`token=${ownerToken}&next=${encodeURIComponent(`/s/${id}`)}`)).headers.get(
                "location",
            ),
            `/s/${id}`,
        );

        // A link for someone else asks before switching; only a same-site post switches.
        const asked = await login(`token=${guest.token}`, { cookie: `pocket_auth=${ownerToken}` });

        assert.equal(asked.status, 200);
        assert.equal(cookie(asked), "");
        const post = (path: string, body: string, site: string) =>
            fetch(base + path, {
                method: "POST",
                redirect: "manual",
                body,
                headers: {
                    "content-type": "application/x-www-form-urlencoded",
                    "sec-fetch-site": site,
                },
            });
        const forged = await post("/login", `token=${guest.token}`, "cross-site");

        assert.equal(forged.status, 403);
        assert.equal(cookie(forged), "");
        const switched = await post("/login", `token=${guest.token}`, "same-origin");

        assert.equal(switched.status, 303);
        assert.match(
            cookie(switched),
            new RegExp(`pocket_auth=${encodeURIComponent(guest.token)}`),
        );
        assert.equal(
            cookie(
                await login(`token=${ownerToken}`, { cookie: `pocket_auth=${ownerToken}` }),
            ).includes("pocket_auth="),
            true,
            "the same person signs in without asking",
        );

        // Another site cannot spend an invite on this browser.
        const invite = (await (
            await fetch(`${base}/api/invite`, {
                method: "POST",
                body: "{}",
                headers: { authorization: `Bearer ${ownerToken}`, "x-pocket": "1" },
            })
        ).json()) as { code: string };

        assert.equal(
            (await post(`/join/${invite.code}`, "name=Mallory", "cross-site")).status,
            403,
        );
        assert.equal(
            (await fetch(`${base}/join/${invite.code}`)).status,
            200,
            "the invite still works",
        );

        // Uploads: none for a conversation that does not exist, and nothing left of one cut off midway.
        const uploads = join(root, "data", "uploads");
        const missing = await fetch(`${base}/api/c/987654/upload?name=x.txt`, {
            method: "POST",
            body: "x",
            headers: { authorization: `Bearer ${ownerToken}`, "x-pocket": "1" },
        });

        assert.equal(missing.status, 404);
        assert.equal(existsSync(join(uploads, "987654")), false);
        const big = await fetch(`${base}/api/c/${id}/upload?name=big.bin`, {
            method: "POST",
            body: "x",
            headers: {
                authorization: `Bearer ${ownerToken}`,
                "x-pocket": "1",
                "content-length": "1",
            },
        });

        assert.equal(big.status, 200);
        const before = readdirSync(join(uploads, String(id))).length;

        await new Promise<void>((resolve) => {
            const cut = rawRequest({
                port,
                method: "POST",
                path: `/api/c/${id}/upload?name=cut.bin`,
                headers: {
                    authorization: `Bearer ${ownerToken}`,
                    "x-pocket": "1",
                    "content-length": "1000000",
                },
            });

            cut.on("error", () => resolve());
            cut.write(Buffer.alloc(1000));
            setTimeout(() => cut.destroy(), 200);
        });
        await until(
            () => readdirSync(join(uploads, String(id))).length === before,
            "the cut-off upload to be removed",
        );
        const declared = await new Promise<number>((resolve) => {
            const huge = rawRequest({
                port,
                method: "POST",
                path: `/api/c/${id}/upload?name=huge.bin`,
                headers: {
                    authorization: `Bearer ${ownerToken}`,
                    "x-pocket": "1",
                    "content-length": String(60 * 1024 * 1024),
                },
            });

            huge.on("response", (response) => resolve(response.statusCode ?? 0));
            huge.on("error", () => resolve(-1));
            huge.write("x");
        });

        assert.equal(declared, 413, "an upload declared too big is refused before it is read");
        // Two pasted images, both image.png, at the same moment: two files.
        const paste = () =>
            fetch(`${base}/api/c/${id}/upload?name=image.png`, {
                method: "POST",
                body: crypto.randomUUID(),
                headers: { authorization: `Bearer ${ownerToken}`, "x-pocket": "1" },
            }).then((response) => response.json() as Promise<{ path: string }>);
        const [first, second] = await Promise.all([paste(), paste()]);

        assert.notEqual(first.path, second.path);
        assert.notEqual(readFileSync(first.path, "utf8"), readFileSync(second.path, "utf8"));

        // People invited to one session see only the people who share it, without anyone's session limits.
        const seen = (await (
            await fetch(`${base}/api/users`, {
                headers: { authorization: `Bearer ${scoped.token}` },
            })
        ).json()) as { name: string; sessions?: number[] }[];

        assert.ok(
            seen.some((each) => each.name === "Gus") && seen.some((each) => each.name === "Sam"),
        );
        assert.ok(
            !seen.some((each) => each.name === "Eve"),
            "someone limited to another session stays hidden",
        );
        assert.ok(seen.every((each) => each.sessions === undefined));
        const all = (await (
            await fetch(`${base}/api/users`, { headers: { authorization: `Bearer ${ownerToken}` } })
        ).json()) as { name: string; sessions?: number[] }[];

        assert.deepEqual(all.find((each) => each.name === "Eve")?.sessions, [Number(other)]);
    } finally {
        for (const each of [guest, scoped, elsewhere]) {
            app.config.removeUser(each.user.id);
        }

        close();
    }
});

test("access holds: a refused tab hears nothing, narrowed access evicts, removal closes tabs, files stay in the session", async () => {
    const id = await newSession();
    const other = await newSession();
    const sam = app.config.addUser("Sam", "guest", [String(id)]).user;
    const vee = app.config.addUser("Vee", "viewer").user;
    const sneaky = fakeTab(other, sam);
    const samTab = fakeTab(id, sam);
    const veeTab = fakeTab(id, vee);
    let closed = 0;

    (veeTab.client as { close?: () => void }).close = () => closed++;

    try {
        // A tab pointed at a session Sam may not see gets "missing", then nothing about that session.
        await app.attach(sneaky.client);
        assert.equal(sneaky.client.conversationId, undefined);
        await app.commands.updateSession(other, owner(), { title: "Secret plans" });
        app.notice("warning", "server-wide detail");
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.ok(
            !sneaky.events.some((each) => each.event === "notice"),
            "no notices from the other session or the server",
        );
        assert.ok(
            !(app.sessions(owner()).find((each) => each.id === Number(other))?.people ?? []).some(
                (each) => each.id === sam.id,
            ),
        );

        // Narrowing Sam's access takes his tab out of the session at once.
        await app.attach(samTab.client);
        app.setAccess(owner(), sam.id, { sessions: [String(other)] });
        assert.match(String(samTab.last("missing")?.message), /no longer shared/);
        await app.collab.postChat(id, owner(), { text: "after the change", requestId: "acc-1" });
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.ok(
            !samTab.events.some(
                (each) =>
                    each.event === "chat" && JSON.stringify(each.data).includes("after the change"),
            ),
        );

        // Viewers load images only from the session's folder.
        const png = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAAABJRU5ErkJggg==",
            "base64",
        );

        writeFileSync(join(work, "inside.png"), png);
        writeFileSync(join(root, "outside.png"), png);
        assert.equal(
            app.workspace.conversationFile(vee, id, "inside.png"),
            realpathSync(join(work, "inside.png")),
        );
        assert.throws(
            () => app.workspace.conversationFile(vee, id, join(root, "outside.png")),
            /not found/,
        );
        assert.throws(() => app.workspace.conversationFile(vee, id, "../outside.png"), /not found/);
        assert.equal(
            app.workspace.conversationFile(owner(), id, join(root, "outside.png")),
            join(root, "outside.png"),
        );

        // Removing Vee closes her tab.
        await app.attach(veeTab.client);
        app.removeUser(owner(), vee.id);
        assert.equal(closed, 1);
        assert.ok(veeTab.events.some((each) => each.event === "closing"));
    } finally {
        for (const tab of [sneaky, samTab, veeTab]) {
            app.detach(tab.client);
        }

        app.config.removeUser(sam.id);
        app.config.removeUser(vee.id);
    }
});

test("an invite stops working when its creator loses the right to invite", async () => {
    const auth = new Auth(app.config);
    const guest = app.config.addUser("Gil", "guest").user;

    try {
        const { code } = auth.createInvite(guest, { role: "guest" });

        app.setAccess(owner(), guest.id, { role: "viewer" });
        assert.equal(auth.redeem(code, "Mallory"), undefined);
        assert.ok(!app.config.users.some((each) => each.name === "Mallory"));
        const fine = auth.createInvite(owner(), { role: "viewer" });
        const joined = auth.redeem(fine.code, "Okay");

        assert.equal(joined?.user.role, "viewer");
        app.config.removeUser(joined!.user.id);
    } finally {
        app.config.removeUser(guest.id);
    }
});

test("sessions and artifacts survive closing and reopening the storage", async () => {
    const id = await newSession();

    await say(id, "make an artifact for the restart test");
    await app.close();
    app = await open();
    assert.ok(app.sessions().some((each) => each.id === Number(id)));
    assert.equal((await app.artifactBody(id, "demo-page", undefined)).content, "<h1>one</h1>");
});

test("read shrinks an image larger than 2000 pixels a side, not refuses it", async () => {
    const id = await newSession();

    await app.commands.configure(id, owner(), {
        model: { provider: "faux", modelId: "faux-vision" },
    });
    const path = join(work, "wide-screenshot.png");

    writeFileSync(path, greyPng(1198, 2626));
    await say(id, `read the image ${path}`);
    const conversation = (await app.harness.conversation(id, context))!;
    const { messages } = await conversation.context(context);
    const result = messages.findLast((message) => message.role === "toolResult")!;
    const parts = result.content as { type: string; text?: string; data?: string }[];
    const image = parts.find((part) => part.type === "image");

    assert.ok(image, `an image, not ${JSON.stringify(parts.map((part) => part.text))}`);
    assert.equal(heightOf(Buffer.from(image.data!, "base64")), 2000);
});

/** An image's height in pixels: from a PNG's header, or a JPEG's first frame header. */
function heightOf(bytes: Buffer): number {
    if (bytes.readUInt32BE(0) === 0x89504e47) {
        return bytes.readUInt32BE(20);
    }

    for (let at = 2; at + 9 < bytes.length; at += 2 + bytes.readUInt16BE(at + 2)) {
        const marker = bytes[at + 1]!;

        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            return bytes.readUInt16BE(at + 5);
        }
    }

    throw new Error("no image header");
}

test("Stop → Edit restores a Computer attachment and the skill invocation", async (t) => {
    const cwd = "/nadi/bots/held";
    const id = await startSession(app, cwd);
    const env = new NodeExecutionEnv({ cwd: work });

    t.mock.method(app, "envFor", () => env);
    t.mock.method(env, "createDir", async () => ({ ok: true, value: undefined }));
    const copy = t.mock.method(env, "writeFile", async () => ({ ok: true, value: undefined }));
    const uploads = app.workspace.uploadDirectory(id);

    const file = (name: string): Attachment => {
        const path = join(uploads, `id-${name}`);

        writeFileSync(path, "data");

        return { name, path, mime: "text/plain", size: 4 };
    };

    const kept = file("draft.txt");
    const replaced = file("replaced.txt");

    assert.equal(app.onHost(id), false);
    await app.commands.submit(id, owner(), { text: "stream a long answer", requestId: "held-run" });
    await until(() => app.isBusy(id), "the run to start");
    await app.commands.submit(id, owner(), {
        text: `<skill name="review" location="${cwd}/SKILL.md">
References are relative to ${cwd}.

Review the draft.
</skill>

check this`,
        attachments: [kept, replaced],
        requestId: "held-with-files",
    });
    assert.equal(copy.mock.calls[0]?.arguments[0], `${cwd}/.cache/uploads/id-draft.txt`);
    await app.commands.abort(id, owner());
    const [held] = (await app.harness.snapshot(HeldDoc, id, context))!.items;

    unlinkSync(replaced.path);
    symlinkSync(kept.path, replaced.path);
    assert.deepEqual(await app.commands.editHeld(id, owner(), held!.key), {
        text: "/skill:review\n\ncheck this",
        attachments: [kept],
    });
});

test("settings limits use the owner HTTP route, with atomic updates and per-model readback", async () => {
    const http = await serve();
    const ownerToken = app.config.ownerToken;
    const { token: guest } = app.config.addUser("Limits guest", "guest");
    const path = "settings/limits";

    try {
        assert.equal((await http.call(guest, path)).status, 403);
        assert.equal(
            (await http.call(guest, "settings", { limits: { toolSearchMatches: 10 } })).status,
            403,
        );
        const bad = await http.call(ownerToken, "settings", {
            limits: { mainBotCompactAt: 1_234, toolSearchMatches: 21 },
        });

        assert.equal(bad.status, 400);
        const before = await http.call(ownerToken, path);

        assert.equal(before.status, 200);
        const saved = await http.call(ownerToken, "settings", {
            limits: {
                mainBotCompactAt: 1_234,
                toolSearchMatches: 3,
                compactionReserveTokens: 1_000_000,
                toolOutputMaxBytes: 1024 * 1024,
            },
        });

        assert.equal(saved.status, 200);
        const { ok, ...page } = (await saved.json()) as { ok: boolean } & ReturnType<App["limits"]>;

        assert.equal(ok, true);
        assert.deepEqual(await (await http.call(ownerToken, path)).json(), page);
        const model = page.compaction.find(({ model }) => model === "faux/faux-1");

        assert.ok(model && model.enabled);
        assert.ok(model.reserveTokens < 1_000_000 && model.compactsAt !== null);
        assert.equal(model.compactsAt, model.blocksAt! - model.backgroundTokens);
        assert.equal(model.toolResultCeilingBytes, 192_000);
        const stored = JSON.parse(readFileSync(app.config.file, "utf8"));

        assert.equal(stored.noidCompactAt, 1_234);
        assert.equal(stored.limits.toolSearchMatches, 3);
        const ownerMe = await (await http.call(ownerToken, "me")).json();
        const guestMe = await (await http.call(guest, "me")).json();

        assert.equal(ownerMe.server.noidCompactAt, 1_234);
        assert.equal(Object.hasOwn(guestMe.server, "noidCompactAt"), false);
    } finally {
        await http.call(ownerToken, "settings", {
            limits: {
                mainBotCompactAt: null,
                toolSearchMatches: null,
                compactionReserveTokens: null,
                toolOutputMaxBytes: null,
            },
        });
        http.close();
    }

    assert.equal(app.config.limitSet("toolSearchMatches"), false);
});

test("several settings save together, or none of them when one is refused", async () => {
    const http = await serve();
    const ownerToken = app.config.ownerToken;
    const { token: guest } = app.config.addUser("Batch guest", "guest");
    const stored = () => readFileSync(app.config.file, "utf8");
    const batch = {
        approvalRule: "others",
        uiPrefs: { botRecentCount: 8 },
        limits: { toolSearchMatches: 4 },
        visionFallback: "none",
        titleModel: "faux/faux-1",
        visionTimeoutSec: 45,
    };

    try {
        // Entries the batches below never name must survive them.
        await app.setLimits(owner(), { codemodeInlineTokens: 2_000 });
        await app.setUiPrefs(owner(), { showThinking: true });
        const before = stored();

        assert.equal((await http.call(guest, "settings", batch)).status, 403);
        // Two keys, one of them unknown: refused whole, the valid one not saved.
        const typo = await http.call(ownerToken, "settings", {
            approvalRule: "others",
            visionTimeotSec: 45,
        });

        assert.equal(typo.status, 400);
        assert.equal(((await typo.json()) as { field: string }).field, "visionTimeotSec");
        assert.equal(stored(), before);
        // Owner-role keys pass, but function models need the unrestricted owner: refused before any write.
        await assert.rejects(
            app.updateSettings(
                { ...owner(), sessions: [] },
                { uiPrefs: { botRecentCount: 3 }, visionFallback: "none" },
            ),
            { status: 403, field: "visionFallback" },
        );
        assert.equal(stored(), before);

        // The bad value comes last, after valid ones bound for every part of config.json.
        for (const [bad, field] of [
            [{ visionTimeoutSec: 999 }, "visionTimeoutSec"],
            [{ noSuchSetting: 1 }, "noSuchSetting"],
            [{ subagentModels: [] }, "subagentModels"],
        ] as const) {
            const refused = await http.call(ownerToken, "settings", { ...batch, ...bad });

            assert.equal(refused.status, 400);
            assert.equal(((await refused.json()) as { field: string }).field, field);
            assert.equal(stored(), before);
        }

        const saved = await http.call(ownerToken, "settings", batch);
        const reply = (await saved.json()) as {
            uiPrefs: { botRecentCount?: number };
            limits: unknown[];
        };

        assert.equal(saved.status, 200);
        assert.equal(reply.uiPrefs.botRecentCount, 8);
        assert.ok(reply.limits.length > 0);
        assert.deepEqual(JSON.parse(stored()), {
            ...JSON.parse(before),
            approvals: "others",
            uiPrefs: { ...JSON.parse(before).uiPrefs, botRecentCount: 8 },
            limits: { ...JSON.parse(before).limits, toolSearchMatches: 4 },
            visionFallback: "none",
            titleModel: "faux/faux-1",
            visionTimeoutSec: 45,
        });

        // null, a cleared value or the default drops the owner's value.
        const cleared = await http.call(ownerToken, "settings", {
            approvalRule: "anyone",
            limits: { toolSearchMatches: null },
            visionFallback: null,
            titleModel: null,
            visionTimeoutSec: null,
        });

        assert.equal(cleared.status, 200);
        const after = JSON.parse(stored());

        for (const key of ["approvals", "visionFallback", "titleModel", "visionTimeoutSec"]) {
            assert.equal(Object.hasOwn(after, key), false, key);
        }

        assert.equal(Object.hasOwn(after.limits, "toolSearchMatches"), false);
        assert.equal(after.limits.codemodeInlineTokens, 2_000);
        assert.equal(after.uiPrefs.showThinking, true);
    } finally {
        await app.setLimits(owner(), { codemodeInlineTokens: null });
        http.close();
    }
});

test("lowering global output lines does not skip a paginated read's file lines", async (t) => {
    const fixture = await openApp(scriptedModel(route, { pace: false }), join(root, "read-limits"));

    t.after(() => fixture.close());
    const id = await startSession(fixture);
    const path = join(work, "long-tool-output.txt");

    writeFileSync(path, Array.from({ length: 2500 }, (_, i) => `Line ${i + 1}\n`).join(""));
    await fixture.setLimits(ownerOf(fixture), { toolOutputMaxLines: 100 });
    await sayTo(fixture, id, `read the image ${path}`);
    const conversation = (await fixture.harness.conversation(id, context))!;
    const { messages } = await conversation.context(context);
    const result = messages.findLast((message) => message.role === "toolResult");
    const page =
        result?.content.flatMap((part) => (part.type === "text" ? part.text : [])).join("\n") ?? "";

    assert.match(page, /Line 1999\nLine 2000\n/);
    assert.match(page, /Use offset=2001 to continue/);
    assert.doesNotMatch(page, /Line 2001\n/);
});

test("five parallel 50 KiB reads fit on 128k and 200k models at the default limits", async (t) => {
    const path = join(work, "parallel-tool-output.txt");
    const body = "abcde".repeat(10_240);
    const script = scriptedModel(
        (request) => {
            if (lastText(request as never).role === "user") {
                return fauxAssistantMessage(
                    Array.from({ length: 5 }, () => fauxToolCall("read", { path })),
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage([fauxText("done")]);
        },
        { pace: false },
    );
    const fixture = await openApp(script, join(root, "parallel-read-limits"));

    t.after(() => fixture.close());
    writeFileSync(path, body);

    for (const window of [128_000, 200_000]) {
        fixture.models.getModel("faux", "faux-1")!.contextWindow = window;
        const id = await startSession(fixture);

        await sayTo(fixture, id, "Read five pages at once");
        const { messages } = await (await fixture.conversation(id)).context(context);
        const pages = messages.flatMap((message) =>
            message.role === "toolResult" && message.content[0]?.type === "text"
                ? [message.content[0].text]
                : [],
        );

        assert.deepEqual(
            pages.map((page) => page?.length),
            Array(5).fill(body.length),
            `${window}-token window`,
        );
        assert.ok(pages.every((page) => page === body));
    }
});

async function servedImports(response: Response) {
    const html = await response.text();
    const maps = [...html.matchAll(/<script type="importmap">([\s\S]*?)<\/script>/g)];

    assert.equal(maps.length, 1);
    const [map, json] = maps[0]!;
    const hash = createHash("sha256").update(json!.replace(/\r\n?/g, "\n")).digest("base64");
    const policy = response.headers.get("content-security-policy") ?? "";

    assert.ok(policy.includes("'sha256-" + hash + "'"), "CSP hashes the served import map");
    assert.match(policy, /img-src 'self' data: blob:;/);
    assert.match(policy, /connect-src 'self';/);
    assert.match(policy, /frame-ancestors 'self'/);
    assert.ok(html.indexOf(map!) < html.indexOf('<link rel="modulepreload"'));

    return JSON.parse(json!).imports as Record<string, string>;
}

test("the next navigation versions a child-only live edit without restarting", async (t) => {
    const { utimesSync } = await import("node:fs");
    const { serveStatic } = await import("../../../src/server/http/assets.ts");
    const webRoot = mkdtempSync(join(root, "web-"));
    const child = "/text-hash.js";
    const file = join(webRoot, child);

    writeFileSync(
        join(webRoot, "index.html"),
        '<head><script type="importmap">{"imports":{}}</script></head><script type="module" src="/app.js"></script>',
    );
    writeFileSync(join(webRoot, "app.js"), 'import "./text-hash.js";');
    writeFileSync(join(webRoot, "style.css"), "body {}");
    writeFileSync(file, "export const value = 1;");
    // Let the first navigation cache the child as it would an unchanged checkout file.
    utimesSync(file, 0, 0);

    const server = createServer((request, response) => {
        const { pathname } = new URL(request.url!, "http://nadi.local");

        serveStatic(request, response, pathname.split("/").filter(Boolean), webRoot);
    });

    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const before = await servedImports(await fetch(base + "/"));
    const edited = "export const value = 2;";

    writeFileSync(file, edited);
    const after = await servedImports(await fetch(base + "/"));
    const hash = createHash("sha256").update(edited).digest("hex").slice(0, 24);

    assert.notEqual(after[child], before[child]);
    assert.equal(after[child], child + "?v=" + hash);
    assert.equal(after["/app.js"], before["/app.js"]);
    const stale = await fetch(base + before[child]);

    assert.equal(stale.headers.get("cache-control"), "no-cache");
    assert.equal(await stale.text(), edited);
});

test("watch on a poll connection is atomic and never replays revoked room content", async (t) => {
    const http = await serve();

    t.after(http.close);
    const a = await newSession();
    const b = await newSession();
    const c = await newSession();
    const d = await newSession();
    const { user, token } = app.config.addUser("Watch guest", "guest", [a, b, c].map(String));

    t.after(() => app.removeUser(owner(), user.id));
    await say(b, "private B before revocation");
    const poll = async (query: string) =>
        (await (await http.call(token, `poll?${query}`)).json()) as {
            session: string;
            events: { seq: number; event: string; data: Record<string, unknown> }[];
        };
    const first = await poll(`c=${a}&p=6`);
    const connection = first.events.find(({ event }) => event === "hello")!.data.connection;
    const watch = (ids: ConversationId[], seq: number) =>
        http.call(token, "watch", {
            connection,
            rooms: ids.map((conversationId) => ({ conversationId })),
            seq,
        });
    const extra = await watch([a, b, c, d, b], 1);

    assert.equal(extra.status, 400);
    assert.match(await extra.text(), /4/);
    assert.equal((await watch([b, d], 2)).status, 403);
    const denied = await poll(`session=${first.session}`);

    assert.ok(
        !denied.events.some(
            ({ event, data }) => event === "view" && data.conversationId !== undefined,
        ),
    );
    app.setAccess(owner(), user.id, { sessions: [a, b, c, d] });
    assert.equal((await watch([b, c, d], 3)).status, 200);
    assert.deepEqual(await (await watch([], 2)).json(), { ok: true, stale: true });
    const watched = await poll(`session=${first.session}`);
    const views = watched.events.filter(({ event }) => event === "view");

    for (const id of [b, c, d]) {
        assert.ok(views.some(({ data }) => data.conversationId === id && data.full === true));
    }

    assert.match(JSON.stringify(views.find(({ data }) => data.conversationId === b)), /private B/);
    assert.deepEqual(await (await watch([b, c], 4)).json(), { ok: true }); // Close D before revoking it.
    app.setAccess(owner(), user.id, { sessions: [a, c] });
    await say(b, "private B after revocation");
    const retry = await poll(`session=${first.session}`); // No ack: even the queued full for B must be gone.

    assert.equal(retry.session, first.session);
    assert.deepEqual(
        retry.events.filter(({ event }) => event === "unwatched").map(({ data }) => data),
        [{ conversationId: b }],
    );
    assert.doesNotMatch(
        JSON.stringify(retry.events.filter(({ event }) => event === "view")),
        /private B/,
    );
    assert.ok(
        !retry.events.some(({ event, data }) => event === "view" && data.conversationId === b),
    );
    app.setAccess(owner(), user.id, { sessions: [a, c, d] });
    assert.deepEqual(await (await watch([c, d], 5)).json(), { ok: true });
    const reopened = await poll(`session=${first.session}`); // Still no ack.
    const dViews = reopened.events.filter(
        ({ event, data }) => event === "view" && data.conversationId === d,
    );

    assert.ok(dViews.some(({ data }) => data.full === true));
    assert.ok(dViews.every(({ seq }) => seq > watched.events.at(-1)!.seq));
    await http.call(token, `poll?session=${first.session}&close=1`);
});

test("watched live deltas match the same stream on a focused tab while A receives its own entries", async () => {
    const a = await newSession();
    const b = await newSession();
    const pane = fakeTab(a, owner(), 6);
    const reference = fakeTab(b, owner(), 6);

    await app.attach(reference.client);
    await app.attach(pane.client);

    try {
        await app.setWatch(owner(), pane.client.connection, [{ conversationId: b }]);
        await app.commands.submit(b, owner(), {
            text: "stream a long answer",
            requestId: crypto.randomUUID(),
        });
        await say(a, "message for A only");
        const deltas = (tab: typeof pane, id?: ConversationId) =>
            tab.events.flatMap(({ event, data }) => {
                if (event !== "view" || data.conversationId !== id) {
                    return [];
                }

                const message = (data.live as { generation?: { message?: { keep?: number } } })
                    .generation?.message;

                return message?.keep === undefined ? [] : [message];
            });

        await until(() => deltas(pane, b).length > 2, "watched stream deltas");
        assert.deepEqual(deltas(pane, b), deltas(reference));
        const aViews = pane.events.filter(
            ({ event, data }) => event === "view" && data.conversationId === undefined,
        );

        assert.match(JSON.stringify(aViews), /message for A only/);
        assert.ok(aViews.every(({ data }) => (data.conversation as { id: number }).id === a));
    } finally {
        await app.commands.abort(b, owner());
        app.detach(reference.client);
        app.detach(pane.client);
    }
});
