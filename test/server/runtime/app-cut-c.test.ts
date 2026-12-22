import {
    cleanUp,
    context,
    fakeTab,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import type { TaskId } from "@earendil-works/pi-durable";

after(cleanUp);

test("a scoped tab sees the shared row but neither the owner's other chat nor owner settings", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "scope"));

    t.after(() => app.close());
    const me = owner(app);
    const shared = await newSession(app);
    const hidden = await newSession(app);
    const guest = app.config.addUser("Guest", "guest", [String(shared)]).user;

    assert.deepEqual(app.openVisibility(shared), {});
    assert.equal(app.canSee(guest, shared), true);
    assert.equal(app.canSee(guest, hidden, app.openVisibility(hidden)), false);
    app.requireSee(me, hidden);
    assert.throws(() => app.requireSee(guest, hidden), { status: 404 });
    assert.equal(app.isOwnerPrivateSession(me, shared), false);
    assert.equal(app.isOwnerPrivateSession(me, hidden), true);

    const mine = fakeTab(undefined, me);
    const theirs = fakeTab(undefined, guest);

    await app.attach(mine.client);
    await app.attach(theirs.client);
    const server = (tab: typeof mine) => tab.last("hello")!.server as Record<string, unknown>;

    assert.ok("subagentModels" in server(mine));
    assert.ok(!("subagentModels" in server(theirs)));
    assert.deepEqual(theirs.last("hello")!.user, {
        id: guest.id,
        name: guest.name,
        role: "guest",
        sessions: [Number(shared)],
    });
    const rows = mine.last("sessions") as unknown as { id: number }[];

    assert.ok(rows.some((row) => row.id === Number(hidden)));
    const row = rows.find((row) => row.id === Number(shared));

    assert.ok(row);
    assert.deepEqual(theirs.last("sessions"), [row]);
    assert.deepEqual(app.lineageSessions(guest), [row]);
});

test("draining one chat aborts all its uploads and waits for cleanup without cancelling a sibling", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "uploads"));

    t.after(() => app.close());
    const id = await newSession(app);
    const first = app.registerUpload(id);
    const second = app.registerUpload(id);
    const sibling = app.registerUpload(await newSession(app));
    let drained = false;
    const done = app.drainUploads([Number(id)]).then(() => {
        drained = true;
    });

    first.finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(drained, false);
    assert.equal(first.controller.signal.reason.status, 409);
    assert.equal(second.controller.signal.aborted, true);
    second.finish();
    await done;
    assert.equal(sibling.controller.signal.aborted, false);
    sibling.finish();
});

test("a scoped guest cannot widen access or answer an owner Secret box; only the vault receives the value", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "cards"));

    t.after(() => app.close());
    const me = owner(app);
    const id = await newSession(app);
    const guest = app.config.addUser("Guest", "guest", [String(id)]).user;

    assert.throws(() => app.setAccess(guest, guest.id, { sessions: null }), { status: 403 });
    assert.deepEqual(app.config.userById(guest.id)?.sessions, [String(id)]);
    const tab = fakeTab(id, guest);

    await app.attach(tab.client);
    const card = {
        id: "box",
        conversationId: id,
        taskId: 1 as TaskId,
        tool: "request_secret",
        subject: "Key",
        reason: "fixture",
        createdAt: Date.now(),
        ownerOnly: true as const,
        secret: { name: "CUT_KEY", nonce: "current", bot: "pi", bots: [{ id: "pi", name: "Pi" }] },
    };
    const pending = app.approvals.request(card, context);

    assert.equal(app.cannotAllow(me, card), undefined);
    assert.match(app.cannotAllow(guest, card)!, /Only the owner/);
    await assert.rejects(app.answerApproval(card.id, true, guest), { status: 403 });
    const body = { nonce: card.secret.nonce, value: "synthetic-cut-value", bots: ["pi"] };

    assert.throws(() => app.answerSecret(card.id, body, guest), { status: 403 });
    assert.throws(
        () => app.answerSecret(card.id, { ...body, bots: ["removed"] }, me),
        /retired or removed/,
    );
    assert.deepEqual(app.secretVault.list("pi"), []);
    await app.answerSecret(card.id, body, me);
    assert.deepEqual(await pending, { allow: true, by: me.name });
    assert.equal(app.secretVault.read().CUT_KEY?.value, body.value);
    assert.ok(!JSON.stringify(tab.events).includes(body.value));

    app.config.updateUser(guest.id, { tunnel: "old.trycloudflare.com" });
    app.setReach({ mode: "cloudflare", label: "Tunnel", url: "https://new.trycloudflare.com" });
    assert.equal(app.config.userById(guest.id), undefined);
    assert.equal(app.clients.has(tab.client), false);
    assert.equal(owner(app).id, me.id);
});
