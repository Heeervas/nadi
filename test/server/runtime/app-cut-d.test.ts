import {
    cleanUp,
    context,
    home,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type TaskId, UsageDoc } from "@earendil-works/pi-durable";
import type { NadiHost } from "../../../src/server/extension-runtime/host.ts";
import { DelegationsDoc } from "../../../src/server/nadi/bots/coordination/delegations.ts";
import { GroupsDoc } from "../../../src/server/nadi/bots/coordination/groups.ts";
import type { TurnFacts } from "../../../src/server/nadi/tools/turn-origin.ts";
import { SessionsDoc, SpendDoc } from "../../../src/server/storage/docs.ts";

after(cleanUp);

test("one mixed commit accounts for usage before changing the catalogue, then publishes delegation and Group hints", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "publication"));

    t.after(() => app.close());
    const source = await newSession(app);
    const child = await newSession(app);
    const events: string[] = [];
    const counted = app.spend.countedChanged.bind(app.spend);
    const usage = app.spend.usageChanged.bind(app.spend);
    const notify = app.groups.notifyChanged.bind(app.groups);
    const delegations = app.bots.delegations;
    const committed = delegations.committed.bind(delegations);

    t.mock.method(app.spend, "countedChanged", (...args: Parameters<typeof counted>) => {
        events.push("paid");
        counted(...args);
    });
    t.mock.method(app.spend, "usageChanged", (...args: Parameters<typeof usage>) => {
        events.push(`usage:${String(args[2])}:${app.sessionMeta(child)?.title}`);
        usage(...args);
    });
    t.mock.method(app.groups, "notifyChanged", () => {
        events.push(
            `group:${app.sessionMeta(child)?.title}:${delegations.sourceOf(child) ?? "none"}`,
        );
        notify();
    });
    t.mock.method(delegations, "committed", (...args: Parameters<typeof committed>) => {
        events.push("delegations");
        committed(...args);
    });
    const before = app.sessionMeta(child)?.title;

    await app.harness.commit(async (tx) => {
        (await tx.doc(DelegationsDoc)).chats = { [child]: { source: Number(source) } };
        (await tx.doc(SessionsDoc)).items[child]!.title = "After";
        (await tx.doc(GroupsDoc)).groups.team = {
            id: "team",
            name: "Team",
            members: ["a", "b"],
            messages: [],
            createdAt: app.now(),
        };
        (await tx.doc(UsageDoc, child)).models["faux/faux-1"] = {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0.25, cacheRead: 0, cacheWrite: 0, total: 0.25 },
        };
        (await tx.doc(SpendDoc)).people[owner(app).id] = 0.25;
    }, context);
    assert.deepEqual(events, [
        "paid",
        `usage:true:${before}`,
        "group:After:none",
        "delegations",
        `group:After:${source}`,
    ]);
    assert.equal(app.spend.personSpent(owner(app).id), 0.25);
});

test("the loaded drop-in host resolves both notice hooks at call time and refuses an inactive tool task", async (t) => {
    const data = join(root, "host");
    const probe = globalThis as typeof globalThis & { cutHost?: NadiHost };

    mkdirSync(join(data, "extensions"), { recursive: true });
    writeFileSync(
        join(data, "extensions", "probe.ts"),
        `export default host => { globalThis.cutHost = host; return { name: "probe" }; };`,
    );
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request as never);

        return role === "user" && text.includes("probe.txt")
            ? fauxAssistantMessage([fauxToolCall("read", { path: "probe.txt" })], {
                  stopReason: "toolUse",
              })
            : fauxAssistantMessage([fauxText("ok")]);
    });
    const app = await openApp(model, data);

    t.after(() => {
        delete probe.cutHost;

        return app.close();
    });
    const id = await newSession(app);

    await app.setExtensionEnabled(owner(app), "probe.ts", true);
    const host = probe.cutHost!;
    const general = t.mock.method(app, "notice");
    const privateNotice = t.mock.method(app, "ownerNotice");

    host.notice("info", "chat", id);
    host.notice("warning", "private", "owner");
    assert.deepEqual(
        general.mock.calls.map((call) => call.arguments),
        [["info", "chat", id]],
    );
    assert.deepEqual(
        privateNotice.mock.calls.map((call) => call.arguments),
        [["warning", "private"]],
    );
    assert.equal(host.cwdOf(id), work);
    assert.equal("classify" in host, false);
    const check = app.toolPolicies.atEffect.bind(app.toolPolicies);
    const live: TaskId[] = [];

    t.mock.method(app.toolPolicies, "atEffect", async (...args: Parameters<typeof check>) => {
        await check(...args);
        const { taskId } = args[1];

        if ((await host.turnCapability(id, taskId, "antigravity", "run")).allowed) {
            live.push(taskId);
        }
    });
    writeFileSync(join(work, "probe.txt"), "fixture");
    await say(app, id, "Read probe.txt");
    assert.equal(live.length, 1);
    assert.equal((await host.turnCapability(id, live[0]!, "antigravity", "run")).allowed, false);
});

test("private delegated work is not direct owner input and a live Host grant cannot survive revocation", async (t) => {
    const data = join(root, "grants");
    const agents = join(home, ".agents", "agents");

    mkdirSync(agents, { recursive: true });
    const grant = (enabled: boolean) =>
        writeFileSync(
            join(agents, "om.md"),
            `---\nname: Om\nmain: true\nnoidFolder: ${work}\nhostDevelopment: ${enabled}\n---\nMain bot fixture.\n`,
        );

    grant(true);
    const model = scriptedModel();

    await (await openApp(model, data, undefined, { mainBot: true })).close();
    const app = await openApp(model, data, undefined, {
        mainBot: true,
        hostCutoverUntil: new Date(Date.now() + 60000).toISOString(),
    });

    t.after(() => app.close());
    const id = app.sessionTools.mainBotSession()!;
    const task = 1 as TaskId;
    const facts: TurnFacts = {
        origin: "direct-owner",
        call: "model",
        automation: true,
        written: true,
        unshared: true,
        groupWork: false,
        requestIds: [`u:${owner(app).id}:host-owner:test`],
        receipts: [],
        tooDeep: false,
    };

    t.mock.method(app, "turnFacts", async () => facts);
    assert.equal(app.hasHostDevelopmentGrant(id), true);
    assert.equal(await app.isDirectOwnerModelTurn(id, task), true);
    assert.equal(await app.canRunComputerMaintenance(id, task), true);
    facts.origin = "owner-delegated";
    facts.written = false;
    facts.receipts = ["delegation-1"];
    assert.equal(await app.isDirectOwnerModelTurn(id, task), false);
    assert.equal(await app.canRunComputerMaintenance(id, task), false);
    assert.equal(await app.isPrivateWorkTurn(id, task), true);
    assert.equal(await app.canDevelopOnHost(id, task), true);
    grant(false);
    assert.equal(app.hasHostDevelopmentGrant(id), false);
    assert.equal(await app.canDevelopOnHost(id, task), false);
});
