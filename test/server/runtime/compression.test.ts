// Compressed answers: web files (and "not modified"), and an event stream that stays live while compressed.
import { type App, cleanUp, newSession, openApp, scriptedModel, until } from "../../helpers.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { after, before, test } from "node:test";
import { brotliDecompressSync, createBrotliDecompress, gunzipSync } from "node:zlib";
import { createHandler } from "../../../src/server/http.ts";
import { json, send } from "../../../src/server/http/io.ts";

let app: App;
let server: Server;
let port = 0;

before(async () => {
    app = await openApp(scriptedModel());
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
});

after(async () => {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

const get = (path: string, headers: Record<string, string>, at = port) =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }>((resolve) => {
        request(
            {
                port: at,
                path,
                headers: { authorization: `Bearer ${app.config.ownerToken}`, ...headers },
            },
            (res) => {
                const chunks: Buffer[] = [];

                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () =>
                    resolve({
                        status: res.statusCode!,
                        headers: res.headers,
                        body: Buffer.concat(chunks),
                    }),
                );
            },
        ).end();
    });

test("a web file goes compressed, and not again to a browser that has it", async () => {
    const file = readFileSync(new URL("../../../web/style.css", import.meta.url));
    const first = await get("/style.css", { "accept-encoding": "br, gzip" });

    assert.equal(first.headers["content-encoding"], "br");
    assert.ok(first.body.length < file.length / 3);

    const again = await get("/style.css", {
        "accept-encoding": "gzip",
        "if-none-match": String(first.headers.etag),
    });

    assert.equal(again.status, 304, "the same bytes in another encoding are still the same file");
    assert.equal(
        (await get("/style.css", { "accept-encoding": "identity" })).body.length,
        file.length,
    );
});

test("a compressed event stream delivers each event as it happens", async () => {
    const seen: string[] = [];

    await new Promise<void>((resolve, reject) => {
        const open = request(
            {
                port,
                path: "/api/events?tab=z&p=2",
                headers: {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "accept-encoding": "br",
                },
            },
            (res) => {
                assert.equal(res.headers["content-encoding"], "br");
                const inflate = res.pipe(createBrotliDecompress());

                inflate.setEncoding("utf8");
                inflate.on("data", (text: string) => {
                    seen.push(...[...text.matchAll(/^event: (.*)$/gm)].map((match) => match[1]!));
                });
                inflate.on("error", reject);
                until(() => seen.includes("hello"), "the first event")
                    // The tab's stream watch starts at once: a ping comes before the first view (#334).
                    .then(() => assert.equal(seen[0], "ping"))
                    // A new session reaches the open stream, though the stream has not ended.
                    .then(() => newSession(app))
                    .then(() =>
                        until(
                            () => seen.filter((e) => e === "sessions").length > 1,
                            "a flushed event",
                        ),
                    )
                    .then(() => (open.destroy(), resolve()), reject);
            },
        );

        open.on("error", () => {});
        open.end();
    });
});

test("the shell preloads the versioned eager graph but only maps lazy modules", async () => {
    const page = (await get("/", { "accept-encoding": "identity" })).body.toString("utf8");
    const { imports } = JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(page)![1]!);
    const listed = [...page.matchAll(/rel="modulepreload" href="([^"]+)"/g)].map((m) => m[1]);

    for (const address of [
        "/app.js",
        "/sessions/stream/store.js",
        "/vendor/preact-hooks.mjs",
        "/sessions/transcript/transcript.js",
        "/faces/robot/renderer.js",
    ]) {
        assert.match(imports[address], /\?v=[a-f0-9]{24}$/);
        assert.ok(listed.includes(imports[address]), address);
    }

    assert.equal(imports.preact, imports["/vendor/preact.mjs"]);
    assert.equal(imports["preact/hooks"], imports["/vendor/preact-hooks.mjs"]);
    assert.ok(page.includes('type="module" src="' + imports["/app.js"] + '"'));
    const css = /rel="preload" href="(\/style\.css\?v=[a-f0-9]{24})" as="style"/.exec(page)?.[1];

    assert.ok(css);
    assert.ok(page.includes('@import url("' + css + '") layer(nadi)'));

    for (const path of [
        "/sessions/settings/session.js",
        "/bots/settings/bot.js",
        "/shell/sheets/settings.js",
        "/sessions/list/running-board.js",
        "/vendor/xterm.mjs",
    ]) {
        assert.match(imports[path], /\?v=[a-f0-9]{24}$/);
        assert.ok(!listed.includes(imports[path]), path);
    }
});

test("only an exact current public asset version is immutable, even on a 304", async () => {
    const headers = { "accept-encoding": "br" };
    const immutable = "public, max-age=31536000, immutable";

    for (const path of [
        "/app.js",
        "/style.css",
        "/vendor/preact.mjs",
        "/sw.js",
        "/fonts/Geist.woff2",
    ]) {
        const bare = await get(path, headers);
        const etag = String(bare.headers.etag);
        const version = /^"([a-f0-9]{24})(?:-br)?"$/.exec(etag)![1];
        const mayCache = !path.startsWith("/fonts/") && path !== "/sw.js";

        for (const suffix of ["", "?v=stale", "?v=" + version]) {
            const expected = mayCache && suffix === "?v=" + version ? immutable : "no-cache";
            const fresh = await get(path + suffix, headers);
            const unchanged = await get(path + suffix, { ...headers, "if-none-match": etag });

            assert.equal(fresh.status, 200);
            assert.equal(fresh.headers["cache-control"], expected, path + suffix);
            assert.equal(fresh.headers.etag, etag);
            assert.equal(fresh.headers.vary, bare.headers.vary);
            assert.equal(fresh.headers["content-encoding"], bare.headers["content-encoding"]);
            assert.equal(unchanged.status, 304);
            assert.equal(unchanged.headers["cache-control"], expected, path + suffix);
        }
    }
});

test("a large answer goes out compressed off the main thread, and an error sent first wins", async (t) => {
    const value = { rows: Array.from({ length: 4_000 }, (_, n) => `row ${n} ü`) };
    const large = createServer((req, res) => {
        json(res, 200, value);
        assert.equal(res.headersSent, false, "nothing is written while it is compressed");

        if (req.url === "/fails") {
            send(res, 500, "failed");
        }
    });

    await new Promise<void>((resolve) => large.listen(0, "127.0.0.1", resolve));
    t.after(() => large.close());
    const at = (large.address() as { port: number }).port;

    for (const encoding of ["br", "gzip"]) {
        const { headers, body } = await get("/", { "accept-encoding": encoding }, at);
        const text = encoding === "br" ? brotliDecompressSync(body) : gunzipSync(body);

        assert.equal(headers["content-encoding"], encoding);
        assert.deepEqual(JSON.parse(text.toString("utf8")), value);
    }

    const failed = await get("/fails", { "accept-encoding": "br" }, at);

    assert.deepEqual([failed.status, failed.body.toString()], [500, "failed"]);
});
