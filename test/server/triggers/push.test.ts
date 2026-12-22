import assert from "node:assert/strict";
import {
    createDecipheriv,
    createECDH,
    createHmac,
    createPublicKey,
    randomBytes,
    verify,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
    encryptPayload,
    generateVapidKeys,
    PushStore,
    sendPush,
    vapidAuthorization,
    type PushKeys,
} from "../../../src/server/triggers/push.ts";

import { Alerts } from "../../../src/server/triggers/alerts.ts";
import { HttpError } from "../../../src/server/runtime/errors.ts";
import { json, type ApiRequest } from "../../../src/server/http/io.ts";
import { pushRoutes } from "../../../src/server/http/push-routes.ts";

// RFC 8291 Section 5 and Appendix A.
const RFC = {
    plaintext: "When I grow up, I want to be a watermelon",
    asPublic:
        "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
    uaPublic:
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
    salt: "DGv6ra1nlYgDCS1FRnbzlw",
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
    output:
        "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
        "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
        "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

const b64 = (value: string) => Buffer.from(value, "base64url");

const hmac = (key: Buffer, ...data: Buffer[]) => {
    const mac = createHmac("sha256", key);

    for (const part of data) {
        mac.update(part);
    }

    return mac.digest();
};

/** The receiving (browser) side of RFC 8291 for a single record. */
function decrypt(body: Buffer, uaPrivate: Buffer, auth: Buffer): Buffer {
    const salt = body.subarray(0, 16);
    const idlen = body.readUInt8(20);
    const asPublic = body.subarray(21, 21 + idlen);
    const record = body.subarray(21 + idlen);
    const ecdh = createECDH("prime256v1");

    ecdh.setPrivateKey(uaPrivate);
    const uaPublic = ecdh.getPublicKey();
    const prkKey = hmac(auth, ecdh.computeSecret(asPublic));
    const ikm = hmac(prkKey, Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1]));
    const prk = hmac(salt, ikm);
    const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
    const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
    const decipher = createDecipheriv("aes-128-gcm", cek, nonce);

    decipher.setAuthTag(record.subarray(record.length - 16));
    const padded = Buffer.concat([
        decipher.update(record.subarray(0, record.length - 16)),
        decipher.final(),
    ]);
    let end = padded.length - 1;

    while (end >= 0 && padded[end] === 0) {
        end--;
    }

    assert.equal(padded[end], 2, "last record ends with the 0x02 delimiter");

    return padded.subarray(0, end);
}

function browser(): { keys: PushKeys; privateKey: Buffer } {
    const ecdh = createECDH("prime256v1");

    ecdh.generateKeys();

    return {
        keys: {
            p256dh: ecdh.getPublicKey().toString("base64url"),
            auth: randomBytes(16).toString("base64url"),
        },
        privateKey: ecdh.getPrivateKey(),
    };
}

/** A fake app's view: nobody watching. */
const unwatched = { watching: () => false };

test("encryptPayload matches the RFC 8291 example byte for byte", () => {
    const body = encryptPayload(
        RFC.plaintext,
        { p256dh: RFC.uaPublic, auth: RFC.auth },
        {
            salt: b64(RFC.salt),
            serverKeys: { publicKey: b64(RFC.asPublic), privateKey: b64(RFC.asPrivate) },
            recordSize: 4096,
        },
    );

    assert.equal(body.toString("base64url"), RFC.output);
    // 86-byte header + 41 + 1 + 16 (the RFC's "Content-Length: 145" is off by one; its bytes are 144).
    assert.equal(body.length, 144);
    // The receiver side in this test decrypts the RFC example too.
    assert.equal(
        decrypt(b64(RFC.output), b64(RFC.uaPrivate), b64(RFC.auth)).toString(),
        RFC.plaintext,
    );
});

test("vapidAuthorization signs a valid ES256 JWT for the endpoint origin", () => {
    const vapid = generateVapidKeys();

    assert.equal(b64(vapid.publicKey).length, 65);
    assert.equal(b64(vapid.privateKey).length, 32);
    const now = Date.now();
    const header = vapidAuthorization(
        "https://push.example.net/push/abc?x=1",
        vapid,
        "mailto:me@example.com",
        now,
    );
    const match = /^vapid t=([^,]+), k=(.+)$/.exec(header);

    assert.ok(match);
    const [, jwt = "", k] = match;

    assert.equal(k, vapid.publicKey);
    const [h = "", p = "", s = ""] = jwt.split(".");

    assert.deepEqual(JSON.parse(b64(h).toString()), { typ: "JWT", alg: "ES256" });
    const claims = JSON.parse(b64(p).toString()) as { aud: string; exp: number; sub: string };

    assert.equal(claims.aud, "https://push.example.net");
    assert.equal(claims.sub, "mailto:me@example.com");
    assert.ok(claims.exp > now / 1000);
    assert.ok(claims.exp <= now / 1000 + 24 * 60 * 60);
    const point = b64(vapid.publicKey);
    const key = createPublicKey({
        key: {
            kty: "EC",
            crv: "P-256",
            x: point.subarray(1, 33).toString("base64url"),
            y: point.subarray(33).toString("base64url"),
        },
        format: "jwk",
    });
    const signature = b64(s);

    assert.equal(signature.length, 64);
    assert.ok(
        verify("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" }, signature),
    );
});

test("sendPush posts an encrypted body with the right headers", async () => {
    const ua = browser();
    const vapid = generateVapidKeys();
    let seen: { url: string; init: RequestInit } | undefined;
    const stub = (async (url: string, init: RequestInit) => {
        seen = { url, init };

        return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    const message = {
        title: "Hi",
        body: "x".repeat(5000),
        url: "/c/2",
        tag: "conversation:2/done",
    };
    const status = await sendPush(
        { endpoint: "https://push.example.net/p/1", keys: ua.keys },
        message,
        vapid,
        {
            fetch: stub,
            urgency: "high",
            ttl: 60,
        },
    );

    assert.equal(status, 201);
    assert.ok(seen);
    assert.equal(seen.url, "https://push.example.net/p/1");
    const headers = seen.init.headers as Record<string, string>;

    assert.equal(headers["Content-Encoding"], "aes128gcm");
    assert.match(headers.Authorization ?? "", /^vapid t=.+, k=/);
    const plain = decrypt(
        Buffer.from(seen.init.body as Uint8Array),
        ua.privateKey,
        b64(ua.keys.auth),
    );
    const payload = JSON.parse(plain.toString()) as {
        body: string;
        tag: string;
    };

    assert.ok(payload.body.length <= 1000);
    assert.equal(payload.tag, "conversation:2/done");
});

test("PushStore persists, validates, and notify drops gone subscriptions", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "nadi-push-"));

    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const store = new PushStore(directory);
    const file = join(directory, "push.json");
    // Windows has no Unix permission bits.
    const private600 = () =>
        process.platform === "win32" || (statSync(file).mode & 0o777) === 0o600;

    assert.ok(private600());

    const a = browser();
    const b = browser();

    store.subscribe(
        "u1",
        { endpoint: "https://fcm.googleapis.com/fcm/send/a", keys: a.keys },
        "Firefox",
    );
    store.subscribe("u1", { endpoint: "https://fcm.googleapis.com/fcm/send/b", keys: b.keys });
    assert.ok(private600());

    const reopened = new PushStore(directory);

    assert.deepEqual(reopened.vapid, store.vapid);
    assert.equal(reopened.publicKey, store.publicKey);
    assert.deepEqual(reopened.subscriptions("u1"), store.subscriptions("u1"));
    assert.equal(reopened.subscriptions("u1").length, 2);
    // Validation.
    const bad = (endpoint: string, keys: PushKeys) => () =>
        reopened.subscribe("u1", { endpoint, keys });

    assert.throws(bad("http://fcm.googleapis.com/fcm/send/x", a.keys), /https/);

    // Only browser push services: the endpoint must not aim the server at its own network.
    for (const endpoint of [
        "https://127.0.0.1/internal",
        "https://169.254.169.254/latest",
        "https://push.example.net/x",
        "https://evilfcm.googleapis.com.example/x",
    ]) {
        assert.throws(bad(endpoint, a.keys), /not a browser push service/, endpoint);
    }

    // Same endpoint moves to another user; unsubscribe respects ownership.
    reopened.subscribe("u2", { endpoint: "https://fcm.googleapis.com/fcm/send/b", keys: b.keys });
    assert.equal(reopened.subscriptions("u1").length, 1);
    assert.equal(reopened.subscriptions("u2").length, 1);
    assert.equal(reopened.unsubscribe("https://fcm.googleapis.com/fcm/send/b", "u1"), false);
    assert.equal(reopened.unsubscribe("https://fcm.googleapis.com/fcm/send/b", "u2"), true);
    reopened.subscribe("u1", { endpoint: "https://fcm.googleapis.com/fcm/send/b", keys: b.keys });

    // notify: /a is gone (410), /b accepts (201), and a throwing fetch never escapes.
    const calls: string[] = [];
    const stub = (async (url: string) => {
        calls.push(url);

        return new Response(null, { status: url.endsWith("/a") ? 410 : 201 });
    }) as unknown as typeof fetch;
    const accepted = await reopened.notify(
        "u1",
        { title: "Done", body: "Finished", url: "/c/1", tag: "c1" },
        { fetch: stub },
    );

    assert.equal(accepted, 1);
    assert.deepEqual(calls.sort(), [
        "https://fcm.googleapis.com/fcm/send/a",
        "https://fcm.googleapis.com/fcm/send/b",
    ]);
    assert.deepEqual(
        new PushStore(directory).subscriptions("u1").map((sub) => sub.endpoint),
        ["https://fcm.googleapis.com/fcm/send/b"],
    );
    // removeUser drops subscriptions.
    reopened.removeUser("u1");
    assert.equal(reopened.subscriptions("u1").length, 0);
});

test("push delivery bounds stalled requests and logs only safe failure categories", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "nadi-push-errors-"));

    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const store = new PushStore(directory);
    const keys = browser().keys;
    const warning = t.mock.method(console, "warn", () => {});

    for (const suffix of ["http", "network", "timeout"]) {
        store.subscribe("u1", { endpoint: `https://fcm.googleapis.com/private/${suffix}`, keys });
    }

    const send: typeof fetch = async (input, init) => {
        const endpoint = String(input);

        if (endpoint.endsWith("/http")) {
            return new Response(null, { status: 503 });
        }

        if (endpoint.endsWith("/network")) {
            throw new TypeError(`${endpoint} ${keys.auth}`);
        }

        const signal = init?.signal;

        assert.ok(signal);

        return new Promise((_, reject) => {
            const guard = setTimeout(() => reject(new Error("request never aborted")), 1_000);

            signal.addEventListener(
                "abort",
                () => {
                    clearTimeout(guard);
                    reject(signal.reason);
                },
                { once: true },
            );
        });
    };

    const accepted = await store.notify(
        "u1",
        { title: "Test", body: "", url: "/" },
        { fetch: send, timeoutMs: 10 },
    );

    assert.equal(accepted, 0);
    assert.deepEqual(
        warning.mock.calls.map(({ arguments: args }) => args),
        [
            ["Push delivery failed: HTTP 503"],
            ["Push delivery failed: network error"],
            ["Push delivery failed: TimeoutError"],
        ],
    );
    assert.equal(store.subscriptions("u1").length, 3);
});

test("the this-device test cannot be rescued by another device or send to an unowned endpoint", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "nadi-push-route-"));
    const store = new PushStore(directory);
    const phone = "https://web.push.apple.com/fake-phone";
    const desktop = "https://fcm.googleapis.com/fake-desktop";
    const foreign = "https://web.push.apple.com/fake-other-owner";

    for (const [userId, endpoint] of [
        ["u1", phone],
        ["u1", desktop],
        ["u2", foreign],
    ]) {
        store.subscribe(userId!, { endpoint: endpoint!, keys: browser().keys });
    }

    const calls: string[] = [];
    const subjects: string[] = [];
    let phoneStatus = 403;
    const request = globalThis.fetch;

    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        calls.push(url);
        const authorization = (init.headers as Record<string, string>).Authorization!;
        const claims = authorization.split(".")[1]!;

        subjects.push(JSON.parse(b64(claims).toString()).sub);

        return new Response(null, { status: url === phone ? phoneStatus : 201 });
    });
    const app = {
        pushStore: store,
        access: { url: "https://noid.example.test" },
        config: { userById: () => ({ id: "u1" }) },
        canSee: () => true,
        ...unwatched,
    };
    const server = createServer((request, response) => {
        void pushRoutes(
            {
                app,
                request,
                response,
                url: new URL("http://127.0.0.2/api/push/test"),
                user: { id: "u1", name: "Owner" },
            } as unknown as ApiRequest,
            "test",
        ).catch((error: unknown) => {
            json(response, error instanceof HttpError ? error.status : 500, {});
        });
    });

    t.after(() => {
        server.closeAllConnections();
        server.close();
        rmSync(directory, { recursive: true, force: true });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.2", resolve));
    const base = `http://127.0.0.2:${(server.address() as { port: number }).port}`;
    const send = (body: object) => request(base, { method: "POST", body: JSON.stringify(body) });

    assert.equal((await send({ endpoint: phone })).status, 409, "phone rejection is not success");
    assert.equal(calls.length, 1, "no fan-out from this-device test");
    assert.equal(subjects[0], app.access.url, "same subject selection as real alerts");
    calls.length = 0;

    for (const body of [{}, { endpoint: foreign }, { endpoint: "https://127.0.0.1/private" }]) {
        assert.ok((await send(body)).status >= 400);
    }

    assert.equal(calls.length, 0, "missing, foreign and unregistered endpoints never send");
    phoneStatus = 201;
    const accepted = await send({ endpoint: phone });

    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { sent: 1 });
    assert.equal(calls.length, 1);
    await new Alerts(app as never).push("u1", 1 as never, "done", {
        title: "Done",
        body: "Finished",
        url: "/s/1",
    });
    assert.equal(calls.length, 3, "production still sends to both owned devices");
    assert.ok(
        subjects.every((subject) => subject === app.access.url),
        "test and alert subject parity",
    );
    phoneStatus = 410;
    assert.equal((await send({ endpoint: phone })).status, 409);
    assert.equal(store.subscriptions("u1").length, 1, "gone phone removed, desktop preserved");
});

test("Group push notifications route to /?group=<id>, stay open-only for cards, and honor watchingGroup", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "nadi-group-push-"));
    const store = new PushStore(directory);
    const client = browser();

    t.after(() => rmSync(directory, { recursive: true, force: true }));
    store.subscribe("owner-1", {
        endpoint: "https://fcm.googleapis.com/fcm/send/owner",
        keys: client.keys,
    });

    const delivered: { payload: Record<string, unknown>; urgency?: string }[] = [];

    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
        const headers = init.headers as Record<string, string>;
        const plain = decrypt(
            Buffer.from(init.body as Uint8Array),
            client.privateKey,
            b64(client.keys.auth),
        );

        delivered.push({
            payload: JSON.parse(plain.toString()) as Record<string, unknown>,
            urgency: headers.Urgency,
        });

        return new Response(null, { status: 201 });
    });

    let activeGroup: string | undefined;
    let pendingApprovals: Record<string, unknown>[] = [];
    const ownerUser = { id: "owner-1", name: "Alex", role: "owner" as const };
    const app = {
        pushStore: store,
        access: { url: "https://nadi.example.test" },
        config: {
            users: [ownerUser],
            userById: (id: string) => (id === ownerUser.id ? ownerUser : undefined),
        },
        canSee: (_user: typeof ownerUser, id: number) => id === 17,
        ...unwatched,
        watchingGroup: (userId: string, groupId: string) =>
            userId === ownerUser.id && activeGroup === groupId,
        rootOf: (id: number) => id,
        sessionMeta: (id: number) =>
            id === 42 ? { groupRoom: { groupId: "grp-1", botId: "builder" } } : {},
        groups: {
            cardGroupName: async (req: { id?: string; conversationId?: number }) =>
                req.conversationId === 42 && req.id !== "a-unbound" ? "Dev Room" : undefined,
        },
        approvals: { all: () => pendingApprovals },
        log: () => {},
    };
    const alerts = new Alerts(app as never);

    // Round finished when not watching -> normal push linking to /?group=grp-1.
    alerts.groupUpdate("grp-1", "Dev Room", { name: "Builder", text: "All tests pass." });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]!.urgency, "normal");
    assert.equal(delivered[0]!.payload.title, "Builder · Dev Room");
    assert.equal(delivered[0]!.payload.url, "/?group=grp-1");
    assert.equal(delivered[0]!.payload.tag, "group-grp-1");

    // Failed reply -> high urgency.
    alerts.groupUpdate("grp-1", "Dev Room", { name: "Builder", text: "timed out", failed: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(delivered.length, 2);
    assert.equal(delivered[1]!.urgency, "high");
    assert.equal(delivered[1]!.payload.title, "Builder failed · Dev Room");

    // Suppressed when actively watching the same Group, still sent for another Group.
    activeGroup = "grp-1";
    alerts.groupUpdate("grp-1", "Dev Room", { name: "Builder", text: "ignored while viewing" });
    alerts.groupUpdate("grp-2", "Other", { name: "Om", text: "other group still pushes" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(delivered.length, 3);
    assert.equal(delivered[2]!.payload.url, "/?group=grp-2");

    // Group approval cards (hostLaunch, secret, form) push open-only high-urgency to /?group=grp-1.
    activeGroup = undefined;
    pendingApprovals = [
        {
            id: "a-host",
            conversationId: 42,
            tool: "antigravity",
            hostLaunch: true,
            subject: "Folder: /secret/path\nrun private command",
            reason: "Lancet Guard: no objection",
        },
        {
            id: "a-secret",
            conversationId: 42,
            tool: "request_secret",
            secret: { name: "API_TOKEN", nonce: "n1", bot: "builder", bots: [] },
            subject: "API_TOKEN",
            reason: "Need token",
        },
        {
            id: "a-ask",
            conversationId: 42,
            tool: "ask",
            form: { fields: [] },
            subject: "Choose option",
            reason: "Deploy to staging?",
        },
        {
            id: "a-unbound",
            conversationId: 42,
            tool: "ask",
            form: { fields: [] },
            subject: "Orphaned ask",
            reason: "Should not push",
        },
    ];
    alerts.announceApprovals();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(delivered.length, 6);

    const cards = delivered.slice(3);

    for (const card of cards) {
        assert.equal(card.urgency, "high");
        assert.equal(card.payload.url, "/?group=grp-1");
        assert.equal(card.payload.approval, undefined, "group cards must be open-only");
    }

    assert.equal(cards[0]!.payload.title, "Antigravity needs approval · Dev Room");
    assert.equal(cards[0]!.payload.body, "Open Nadi to review the Host launch.");
    assert.equal(cards[1]!.payload.title, "Secret requested · Dev Room");
    assert.equal(cards[1]!.payload.body, "Open Nadi to answer in this group.");
    assert.equal(cards[2]!.payload.title, "Bot asks you · Dev Room");
    assert.equal(cards[2]!.payload.body, "Deploy to staging?");

    pendingApprovals = [
        { ...pendingApprovals[0], id: "a-delegated", conversationId: 99, bubbleTo: 17 },
    ];
    alerts.announceApprovals();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(delivered.length, 7);
    assert.equal(delivered[6]!.payload.url, "/s/17");
    assert.equal(
        delivered[6]!.payload.approval,
        undefined,
        "private Host approval is open-only too",
    );
});

test("push prefs: subagent pushes are off by default and old stored prefs keep their meaning", (t) => {
    const directory = mkdtempSync(join(tmpdir(), "nadi-push-prefs-"));
    const file = join(directory, "push.json");

    t.after(() => rmSync(directory, { recursive: true, force: true }));
    new PushStore(directory).subscriptions("u1");
    const saved = JSON.parse(readFileSync(file, "utf8"));

    // Prefs stored before the new switches: `done: false` also covered routine results and failures.
    saved.prefs = { old: { done: false }, fresh: {} };
    writeFileSync(file, JSON.stringify(saved));
    const store = new PushStore(directory);
    const off = { subagent: false, routine: false, failure: false };

    assert.deepEqual(store.prefs("old"), { ...store.prefs("fresh"), done: false, ...off });
    assert.equal(store.prefs("fresh").subagent, false);
    assert.equal(store.prefs("fresh").failure, true);
    // Turning only Replies off under the new switches leaves routines and failures on, also after a reopen.
    store.setPrefs("fresh", { done: false, bogus: true, subagent: "yes" });
    assert.deepEqual(new PushStore(directory).prefs("fresh"), {
        done: false,
        approval: true,
        chat: true,
        mention: true,
        subagent: false,
        routine: true,
        failure: true,
    });
});
