// Stop all (`pause-all.ts`): only the owner may use it; it stops busy chats, skips due routines without deleting
// them, refuses webhook posts without a model turn, and Resume all lets them go again.
import {
    type App,
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../../src/server/http.ts";
import { PauseAll } from "../../../src/server/runtime/pause-all.ts";
import { ScheduleDoc } from "../../../src/server/storage/docs.ts";

const model = scriptedModel((ctx) => {
    const last = JSON.stringify(ctx.messages.at(-1));

    return fauxAssistantMessage([fauxText(last.includes("long") ? "word ".repeat(200_000) : "ok")]);
});
const dataDir = join(root, "pause-all-data");
let app: App;
let server: Server;
let base: string;
let ahead = 0;

async function open(): Promise<void> {
    const offset = ahead;

    app = await openApp(model, dataDir, () => Date.now() + offset);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function restartLater(minutes: number): Promise<void> {
    server.close();
    await app.close();
    ahead += minutes * 60_000;
    await open();
}

before(open);

after(async () => {
    server?.close();
    await app?.close();
    cleanUp();
});

const post = (path: string, token = app.config.ownerToken) =>
    fetch(`${base}/api/system/${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "x-nadi": "1" },
    });

async function userTexts(id: ConversationId): Promise<string[]> {
    const entries = await app.transcripts.allEntries(id, true);

    return entries.flatMap((entry) => (entry.kind === "user" ? [entry.text] : []));
}

test("only the unscoped owner can stop and resume everything", async () => {
    const guest = app.config.addUser("Gus", "guest").token;

    assert.equal((await post("stop-all", guest)).status, 403);
    assert.equal(app.pausedAll, undefined);
    assert.equal((await post("stop-all")).status, 200);
    assert.equal(app.pausedAll, "paused by Stop all");
    assert.equal((await post("resume-all", guest)).status, 403);
    assert.equal(app.pausedAll, "paused by Stop all");
    assert.deepEqual(await (await post("resume-all")).json(), { paused: false });
    assert.equal(app.pausedAll, undefined);
});

test("Stop all stops a busy chat and pauses; the owner's hello says so", async () => {
    const id = await newSession(app);

    await app.commands.submit(id, owner(app), { text: "a long answer", requestId: "long-run" });
    await until(() => app.isBusy(id), "the run to start");

    const answer = await (await post("stop-all")).json();

    assert.deepEqual(answer, { paused: true, stopped: 1 });
    await until(() => !app.isBusy(id), "the run to stop");
    assert.equal((await app.hello(owner(app))).server.pausedAll, true);
    await post("resume-all");
    assert.equal((await app.hello(owner(app))).server.pausedAll, false);
});

test("a webhook post is refused while paused, without a turn, and goes after Resume all", async () => {
    const id = await newSession(app);
    const hook = await app.commands.addHook(owner(app), { target: Number(id), name: "Deploys" });
    const send = () => fetch(`${base}${hook.path}`, { method: "POST", body: "shipped" });

    await post("stop-all");
    const refused = await send();

    assert.equal(refused.status, 503);
    assert.match(await refused.text(), /paused by Stop all/);
    assert.equal(app.isBusy(id), false);
    assert.deepEqual(await userTexts(id), []);
    await post("resume-all");
    assert.equal((await send()).status, 202);
    await until(async () => (await userTexts(id)).length === 1, "the post to arrive");
    await until(() => !app.isBusy(id), "its turn to end");
    await app.commands.removeHook(owner(app), hook.id);
});

test("a due routine is skipped, not deleted, while paused, and runs after Resume all", async (t) => {
    const id = await newSession(app);
    const repeat = await app.commands.schedule(id, owner(app), {
        when: "every 20m nightly check",
        zone: "UTC",
    });
    const once = await app.commands.schedule(id, owner(app), {
        when: "in 10m one-time",
        zone: "UTC",
    });
    const item = async (scheduleId = repeat.id) =>
        (await app.harness.snapshot(ScheduleDoc, id, context))?.items[scheduleId];
    const current = () => item();
    // The pause lives in memory: held across the restart that brings the routine's time.
    const paused = t.mock.getter(PauseAll.prototype, "paused", () => true);

    await restartLater(21);
    await until(async () => (await current())?.skipped === 1, "a counted skip");
    assert.equal((await current())?.skipReason, "paused by Stop all");
    assert.equal((await current())?.runs, 0);
    assert.ok(await item(once.id), "a one-time routine is kept");
    assert.equal((await item(once.id))?.skipped, undefined, "and waits instead of skipping");
    assert.deepEqual(await userTexts(id), []);

    paused.mock.restore();
    await restartLater(21);
    await until(async () => (await current())?.runs === 1, "the next time to run");
    await until(
        async () =>
            (await userTexts(id)).filter((text) => /nightly check|one-time/.test(text)).length ===
            2,
        "both messages to arrive",
    );
});
