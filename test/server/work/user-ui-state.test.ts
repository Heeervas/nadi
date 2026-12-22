import { type App, cleanUp, fakeTab, openApp, owner, root, scriptedModel } from "../../helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createHandler } from "../../../src/server/http.ts";
import {
    type DiffMark,
    type DraftEntry,
    lwwWins,
} from "../../../src/server/work/files/user-ui-state.ts";

let app: App;
let dataDir: string;
let base: string;
let server = createServer();

type UiStatePayload = {
    drafts: Record<string, DraftEntry>;
    diffViewed: Record<string, Record<string, DiffMark>>;
};

async function startServer(dir: string) {
    app = await openApp(scriptedModel(), dir);
    const listen = { host: "127.0.0.1", port: 0 };

    server = createServer(createHandler({ app, listen, localOwner: true, restart() {} }));
    await new Promise<void>((done) => server.listen(0, listen.host, done));
    base = `http://${listen.host}:${(server.address() as { port: number }).port}/api`;
}

async function stopServer() {
    server.closeAllConnections();
    server.close();
    await app?.close();
}

before(async () => {
    dataDir = mkdtempSync(join(root, "ui-state-"));
    await startServer(dataDir);
});

after(async () => {
    await stopServer();
    cleanUp();
});

const get = (token?: string) =>
    fetch(`${base}/ui-state`, {
        headers: token ? { cookie: `pocket_auth=${encodeURIComponent(token)}` } : {},
    });

const post = (path: string, body: unknown, token?: string) =>
    fetch(`${base}/${path}`, {
        method: "POST",
        headers: {
            "X-Nadi": "1",
            "Content-Type": "application/json",
            ...(token ? { cookie: `pocket_auth=${encodeURIComponent(token)}` } : {}),
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
    });

test("drafts: LWW merge, clock clamping, tie-break, tombstone clear, live SSE fan-out", async () => {
    const me = owner(app);
    const guest = app.config.addUser("Other", "guest");
    const phone = fakeTab(undefined, me);
    const desktop = fakeTab(undefined, me);
    const other = fakeTab(undefined, guest.user);
    const t0 = Date.now() - 5000;

    for (const tab of [phone, desktop, other]) {
        await app.attach(tab.client);
    }

    try {
        const r1 = await post("ui-state/drafts", {
            user: me.id,
            drafts: { home: { text: "hello", updatedAt: t0 }, 1: { text: "first", updatedAt: t0 } },
        });

        assert.equal(r1.status, 200);
        assert.deepEqual(phone.last("ui-state"), {
            drafts: { home: { text: "hello", updatedAt: t0 }, 1: { text: "first", updatedAt: t0 } },
        });
        assert.deepEqual(desktop.last("ui-state"), phone.last("ui-state"));
        assert.equal(other.last("ui-state"), undefined);

        // Stale write is ignored.
        const stale = await post("ui-state/drafts", {
            drafts: { 1: { text: "stale", updatedAt: t0 - 100 } },
        });

        assert.deepEqual(await stale.json(), { ok: true, drafts: {} });

        // Equal-timestamp clear wins over non-empty draft, and non-empty cannot overwrite clear at same ms.
        const tieClear = await post("ui-state/drafts", {
            drafts: { 1: { text: "", updatedAt: t0 } },
        });

        assert.deepEqual(await tieClear.json(), {
            ok: true,
            drafts: { 1: { text: "", updatedAt: t0 } },
        });
        const tieResurrect = await post("ui-state/drafts", {
            drafts: { 1: { text: "zzz", updatedAt: t0 } },
        });

        assert.deepEqual(await tieResurrect.json(), { ok: true, drafts: {} });
    } finally {
        for (const tab of [phone, desktop, other]) {
            app.detach(tab.client);
        }
    }
});

test("drafts: future clock skew clamping and equal-timestamp clear consistency (B3)", async () => {
    const skewed = Date.now() + 5 * 60_000;
    const skewRes = (await (
        await post("ui-state/drafts", {
            drafts: { 2: { text: "skewed", updatedAt: skewed } },
        })
    ).json()) as { ok: boolean; drafts: Record<string, DraftEntry> };
    const clampedAt = skewRes.drafts["2"]!.updatedAt;

    assert.ok(clampedAt < skewed && clampedAt <= Date.now() + 61_000);
    const skewClear = await post("ui-state/drafts", {
        drafts: { 2: { text: "", updatedAt: clampedAt } },
    });

    assert.deepEqual(await skewClear.json(), {
        ok: true,
        drafts: { 2: { text: "", updatedAt: clampedAt } },
    });
    assert.equal(lwwWins("", clampedAt, "skewed", clampedAt), true);
    assert.equal(lwwWins("skewed", clampedAt, "", clampedAt), false);
});

test("diffViewed: concurrent per-path merge keeps both marks; clearing last mark prevents resurrection", async () => {
    const t0 = Date.now() - 2000;

    // Concurrent marks from PC (a.ts) and Phone (b.ts) both survive.
    const rA = await post("ui-state/diff-viewed", {
        conversationId: "900",
        marks: { "a.ts": { print: "pa", updatedAt: t0 } },
    });
    const rB = await post("ui-state/diff-viewed", {
        conversationId: "900",
        marks: { "b.ts": { print: "pb", updatedAt: t0 } },
    });

    assert.equal(rA.status, 200);
    assert.equal(rB.status, 200);
    const merged = ((await (await get()).json()) as UiStatePayload).diffViewed["900"];

    assert.deepEqual(merged, {
        "a.ts": { print: "pa", updatedAt: t0 },
        "b.ts": { print: "pb", updatedAt: t0 },
    });

    // Clearing BOTH marks (including the last mark) stores tombstones; older offline writes cannot resurrect them.
    const clearAll = await post("ui-state/diff-viewed", {
        conversationId: "900",
        marks: {
            "a.ts": { print: "", updatedAt: t0 + 100 },
            "b.ts": { print: "", updatedAt: t0 + 100 },
        },
    });

    assert.equal(clearAll.status, 200);
    const staleResurrect = await post("ui-state/diff-viewed", {
        conversationId: "900",
        marks: { "a.ts": { print: "pa", updatedAt: t0 + 50 } },
    });

    assert.deepEqual(await staleResurrect.json(), { ok: true, marks: {} });
    const afterClear = ((await (await get()).json()) as UiStatePayload).diffViewed["900"];

    assert.equal(afterClear?.["a.ts"]?.print, "");
    assert.equal(afterClear?.["b.ts"]?.print, "");
});

test("validation rejects __proto__, oversized payloads, and enforces LRU caps", async () => {
    const at = Date.now() - 1000;

    for (const raw of [
        `{"drafts":{"__proto__":{"text":"x","updatedAt":${at}}}}`,
        JSON.stringify({ drafts: { constructor: { text: "x", updatedAt: at } } }),
        JSON.stringify({ drafts: { badKey: { text: "x", updatedAt: at } } }),
        JSON.stringify({ drafts: { 1: { text: "a".repeat(16 * 1024 + 1), updatedAt: at } } }),
        JSON.stringify({ drafts: { 1: { text: "x", updatedAt: -1 } } }),
    ]) {
        assert.equal((await post("ui-state/drafts", raw)).status, 400);
    }

    for (const raw of [
        `{"conversationId":"1","marks":{"__proto__":{"print":"p","updatedAt":${at}}}}`,
        JSON.stringify({
            conversationId: "1",
            marks: { prototype: { print: "p", updatedAt: at } },
        }),
        JSON.stringify({ conversationId: "bad", marks: { "a.ts": { print: "p", updatedAt: at } } }),
        JSON.stringify({
            conversationId: "1",
            marks: { ["a".repeat(513)]: { print: "p", updatedAt: at } },
        }),
        JSON.stringify({
            conversationId: "1",
            marks: Object.fromEntries(
                Array.from({ length: 501 }, (_, i) => [`f${i}.ts`, { print: "p", updatedAt: at }]),
            ),
        }),
    ]) {
        assert.equal((await post("ui-state/diff-viewed", raw)).status, 400);
    }

    const batch1 = Object.fromEntries(
        Array.from({ length: 100 }, (_, i) => [
            String(i + 1),
            { text: `d${i}`, updatedAt: at + i },
        ]),
    );
    const batch2 = Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [
            String(i + 101),
            { text: `d${i + 100}`, updatedAt: at + 100 + i },
        ]),
    );

    assert.equal((await post("ui-state/drafts", { drafts: batch1 })).status, 200);
    assert.equal((await post("ui-state/drafts", { drafts: batch2 })).status, 200);

    for (let i = 1; i <= 66; i++) {
        const res = await post("ui-state/diff-viewed", {
            conversationId: String(i),
            marks: { [`file-${i}.ts`]: { print: `hash-${i}`, updatedAt: at + i } },
        });

        assert.equal(res.status, 200);
    }

    const state = (await (await get()).json()) as UiStatePayload;

    assert.equal(Object.keys(state.drafts).length, 128);
    assert.equal(state.drafts["1"], undefined);
    assert.equal(state.drafts["130"]?.text, "d129");
    assert.equal(Object.keys(state.diffViewed).length, 64);
    assert.equal(state.diffViewed["1"], undefined);
    assert.equal(state.diffViewed["2"], undefined);
    assert.deepEqual(state.diffViewed["66"]?.["file-66.ts"], {
        print: "hash-66",
        updatedAt: at + 66,
    });
});

test("isolation: self-seeded positive controls prove owner and guest state never leak", async () => {
    const guest = app.config.addUser("GuestSync", "guest");
    const at = Date.now() - 500;

    assert.equal(
        (
            await post("ui-state/drafts", {
                drafts: { home: { text: "owner secret", updatedAt: at } },
            })
        ).status,
        200,
    );
    assert.equal(
        (
            await post("ui-state/diff-viewed", {
                conversationId: 77,
                marks: { "owner.ts": { print: "own-1", updatedAt: at } },
            })
        ).status,
        200,
    );

    assert.deepEqual(await (await get(guest.token)).json(), { drafts: {}, diffViewed: {} });
    assert.equal(
        (
            await post(
                "ui-state/drafts",
                { user: guest.user.id, drafts: { home: { text: "guest only", updatedAt: at } } },
                guest.token,
            )
        ).status,
        200,
    );
    assert.equal(
        (
            await post(
                "ui-state/diff-viewed",
                {
                    user: guest.user.id,
                    conversationId: 77,
                    marks: { "guest.ts": { print: "g1", updatedAt: at } },
                },
                guest.token,
            )
        ).status,
        200,
    );

    const guestState = (await (await get(guest.token)).json()) as UiStatePayload;
    const ownerState = (await (await get()).json()) as UiStatePayload;

    assert.equal(guestState.drafts.home?.text, "guest only");
    assert.deepEqual(guestState.diffViewed["77"], { "guest.ts": { print: "g1", updatedAt: at } });
    assert.equal(ownerState.drafts.home?.text, "owner secret");
    assert.deepEqual(ownerState.diffViewed["77"], {
        "owner.ts": { print: "own-1", updatedAt: at },
    });
});

test("permissions: 409 on user mismatch and 403 for viewer and scoped guest", async () => {
    const guest = app.config.addUser("GuestMismatch", "guest");
    const viewer = app.config.addUser("ViewerOnly", "viewer");
    const scoped = app.config.addUser("ScopedGuest", "guest", ["1"]);
    const at = Date.now() - 500;

    assert.equal(
        (
            await post("ui-state/drafts", {
                user: guest.user.id,
                drafts: { home: { text: "x", updatedAt: at + 1 } },
            })
        ).status,
        409,
    );
    assert.equal(
        (
            await post("ui-state/diff-viewed", {
                user: guest.user.id,
                conversationId: 77,
                marks: { "a.ts": { print: "p", updatedAt: at + 1 } },
            })
        ).status,
        409,
    );

    for (const denied of [viewer.token, scoped.token]) {
        assert.equal((await get(denied)).status, 403);
        assert.equal(
            (
                await post(
                    "ui-state/drafts",
                    { drafts: { home: { text: "nope", updatedAt: at } } },
                    denied,
                )
            ).status,
            403,
        );
        assert.equal(
            (
                await post(
                    "ui-state/diff-viewed",
                    { conversationId: 77, marks: { "a.ts": { print: "p", updatedAt: at } } },
                    denied,
                )
            ).status,
            403,
        );
    }
});

test("persistence across server restart preserves drafts and diffViewed marks", async () => {
    const at = Date.now();

    assert.equal(
        (
            await post("ui-state/drafts", {
                drafts: { home: { text: "survives restart", updatedAt: at } },
            })
        ).status,
        200,
    );
    assert.equal(
        (
            await post("ui-state/diff-viewed", {
                conversationId: 42,
                marks: { "README.md": { print: "fp-42", updatedAt: at } },
            })
        ).status,
        200,
    );

    await stopServer();
    await startServer(dataDir);

    const state = (await (await get()).json()) as UiStatePayload;

    assert.equal(state.drafts.home?.text, "survives restart");
    assert.deepEqual(state.diffViewed["42"]?.["README.md"], { print: "fp-42", updatedAt: at });
});
