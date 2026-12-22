import {
    cleanUp,
    fakeTab,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { NadiHost } from "../../../src/server/extension-runtime/host.ts";

after(cleanUp);

test("only focus takes a presence seat; replacing watches and detaching releases every view", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "tabs"));

    t.after(() => app.close());
    const me = owner(app);
    const guest = app.config.addUser("Guest", "guest").user;
    const a = await newSession(app);
    const b = await newSession(app);
    const c = await newSession(app);
    const observer = fakeTab(b, me);
    const { client, events } = fakeTab(a, guest);
    const { connection } = client;
    const presence = () => observer.last("presence")!.people as { id: string; away?: boolean }[];
    const discarded: number[] = [];

    client.discardWatchedViews = (id) => discarded.push(Number(id));
    await app.attach(observer.client);
    await app.attach(client);
    assert.equal(events[0]?.event, "hello");
    const alone = presence();
    const roomA = await app.room(a);
    const roomB = await app.room(b);

    app.setPeeks(guest, connection, [b]);
    await app.setWatch(guest, connection, [{ conversationId: b }]);
    assert.ok(roomB.peekers.has(client));
    assert.deepEqual([...client.watched!.keys()], [b]);
    assert.deepEqual(roomB.presence().people, alone);
    await app.setWatch(guest, connection, [{ conversationId: c }]);
    assert.deepEqual(discarded, [b]);
    await app.focus(guest, connection, b, undefined, 1);
    assert.ok(!roomA.clients.has(client));
    const seat = { id: guest.id, name: guest.name, role: guest.role, tabs: 1 };

    assert.deepEqual(presence(), [...alone, seat]);
    app.setVisible(guest, client.id, false);
    await until(() => presence()[1]?.away === true, "guest away");
    assert.equal(app.watching(guest.id, b), false);
    assert.deepEqual(presence(), [...alone, { ...seat, away: true }]);
    app.detach(client);
    await until(() => !roomB.clients.has(client) && !roomB.peekers.has(client), "room released");
    assert.deepEqual(discarded, [b, c]);
    assert.equal(client.watched?.size, 0);
    assert.equal(client.peeks, undefined);
    assert.ok(!app.clients.has(client));
    assert.deepEqual(presence(), alone);
    assert.equal(app.people(me).find(({ id }) => id === guest.id)?.online, false);
    app.detach(observer.client);
});

test("an isolated lease follows descendants without private trial inputs and releases only its own tree", async (t) => {
    const data = join(root, "leases");
    const extensions = join(data, "extensions");

    mkdirSync(extensions, { recursive: true });
    writeFileSync(
        join(extensions, "leases.ts"),
        'export default host => { globalThis.leaseHost = host; return { name: "leases" }; };',
    );
    const app = await openApp(scriptedModel(), data);

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "leases.ts", true);
    const fixture = globalThis as typeof globalThis & { leaseHost?: NadiHost };
    const host = fixture.leaseHost!;

    delete fixture.leaseHost;
    const source = await newSession(app);
    const child = await newSession(app);
    const fork = await newSession(app);
    const other = await newSession(app);
    const env = new NodeExecutionEnv({ cwd: work });
    const release = host.registerConversationEnv(source, env, {
        memoryCards: ["private"],
        subagentModels: ["faux/faux-1"],
    });

    assert.equal(host.inheritConversationEnv!(source, child), true);
    assert.equal(host.inheritConversationEnv!(child, fork), true);
    assert.equal(app.envFor(fork), env);
    assert.deepEqual(app.trialEnvOptions(child), { subagentModels: ["faux/faux-1"] });
    assert.notEqual(app.envFor(other), env);
    const independent = host.registerConversationEnv(other, env);

    release();

    for (const id of [source, child, fork]) {
        assert.equal(app.hasConversationEnv(id), false);
        assert.notEqual(app.envFor(id), env);
    }

    assert.equal(host.inheritConversationEnv!(source, child), false);
    assert.equal(app.envFor(other), env);
    independent();
});

test("subagent allowlist rejects guests and invalid batches without saving the valid prefix", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "models"));

    t.after(() => app.close());
    const me = owner(app);
    const guest = app.config.addUser("Guest", "guest").user;
    const stored = () => JSON.parse(readFileSync(app.config.file, "utf8")).subagentModels;
    const allowed = ["faux/faux-1"];

    await app.setSubagentModels(me, [...allowed, ...allowed]);
    assert.deepEqual(stored(), allowed);
    await assert.rejects(app.setSubagentModels(guest, []), { status: 403 });
    await assert.rejects(app.allowSubagentModel(guest, allowed[0], false), { status: 403 });
    await assert.rejects(app.setSubagentModels(me, ["faux/faux-native", "faux/unknown"]), {
        status: 400,
        message: /faux\/unknown/,
    });
    assert.deepEqual(app.config.subagentModels, allowed);
    assert.deepEqual(stored(), allowed);
    assert.deepEqual(await app.allowSubagentModel(me, allowed[0], false), []);
    assert.equal(stored(), undefined);
});
