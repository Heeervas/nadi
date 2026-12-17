// Who a live turn works for, what that lets it do, and that grants are read again where a tool takes effect.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { awaitWithContext } from "@earendil-works/chord/context";
import { AgentDoc, type ConversationId, type SubmissionId } from "@earendil-works/pi-durable";
import { agyCommand } from "../../../src/server/extensions/antigravity.ts";
import { DelegationsDoc } from "../../../src/server/nadi/bots/coordination/delegations.ts";
import { decideCapability, type TurnFacts } from "../../../src/server/nadi/tools/turn-origin.ts";
import { NOTE_ENTRY } from "../../../src/server/sessions/records/entry-format.ts";
import { ownRequest, requestFor } from "../../../src/server/sessions/submissions/requests.ts";
import { BackgroundDoc, SessionsDoc, SubagentsDoc } from "../../../src/server/storage/docs.ts";
import { findSamskaraCli } from "../../samskara-cli.ts";
import {
    type App,
    cleanUp,
    context,
    home,
    lastText,
    loadTools,
    modelTexts,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";

/** "call TOOL {json}" makes that call; anything else is answered. */
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const call = role === "toolResult" ? null : /call (\w+) (\{.*\})/s.exec(text);

    return call === null
        ? fauxAssistantMessage([fauxText("ok")])
        : fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!))], {
              stopReason: "toolUse",
          });
});
const pick = { provider: "faux", modelId: "faux-1" };
const data = join(root, "turn-origin");
let app: App;
let main: ConversationId;
let builder: ConversationId;
const rootInputs = new Map<ConversationId, SubmissionId>();
let serial = 0;

async function bot(name: string, kind: "host" | "computer" = "host") {
    const { id } = await app.bots.create(
        owner(app),
        kind === "host" ? { name, kind, folder: work } : { name, kind },
    );

    await app.commands.configure(id, owner(app), { model: pick, thinkingLevel: "off" });

    return id;
}

const botId = (id: ConversationId) => app.sessionMeta(id)!.bot!.id;

async function settled(id: ConversationId, submission: SubmissionId) {
    await (await app.harness.submission(submission, context))!.wait(context);

    return (await modelTexts(app, id)).at(-2) ?? "";
}

async function admit(id: ConversationId, content: string, requestId: string) {
    const conversation = await app.conversation(id);

    return settled(
        id,
        await app.harness.commit(
            (tx) =>
                conversation.admit(tx, { type: "input", content, whenBusy: "followUp", requestId }),
            context,
        ),
    );
}

/** A tracked hand-off into `id`, `hops` bots from the owner's message in `source`, as the service stores it. */
async function delegate(
    id: ConversationId,
    content: string,
    {
        hops = 1,
        source = main,
        run,
        relay = false,
    }: { hops?: number; source?: ConversationId; run?: string; relay?: boolean } = {},
) {
    const conversation = await app.conversation(id);
    const submission = await app.harness.commit(async (tx) => {
        const names = Array.from({ length: hops }, () => `delegation-${String(90_000 + ++serial)}`);
        const last = await conversation.admit(tx, {
            type: "input",
            content,
            entry: {
                kind: NOTE_ENTRY,
                data: { by: "bot", name: "Om", text: content, delegation: true },
            },
            whenBusy: "followUp",
            requestId: requestFor(owner(app).id, `${relay ? "hook-relay-" : ""}${names.at(-1)!}`),
        });
        const { items } = await tx.doc(DelegationsDoc);

        for (const [index, name] of names.entries()) {
            items[name] = {
                source,
                owner: owner(app).id,
                input: rootInputs.get(source)!,
                tool: 1 as never,
                route: { target: id, bot: botId(id), name: "T", cwd: work, place: "" },
                brief: content,
                sender: { id: botId(source), name: "Sender" },
                lineage: names.slice(0, index + 1),
                ...(index === 0 ? {} : { parent: names[index - 1]! }),
                watch: 1 as never,
                deadline: 0,
                ...(index === hops - 1 ? { submission: last } : {}),
                ...(relay ? { externalRelay: true as const } : {}),
                outcome: "Completed",
                delivery: "placed",
            };
        }

        if (run !== undefined) {
            (await tx.doc(BackgroundDoc, id)).items[run]!.delegation = names.at(-1)!;
        }

        return last;
    }, context);

    return settled(id, submission);
}

/** The owner's own message in `id`, which hand-offs from it start at. */
async function ownerRoot(id: ConversationId) {
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "Hand this over",
        requestId: `root-${String(id)}`,
    });

    await settled(id, submissionId);
    rootInputs.set(id, submissionId);
}

before(async () => {
    app = await openApp(model, data, undefined, { mainBot: true });
    app.config.lastModel = { ...pick, thinkingLevel: "off" };
    main = app.sessionTools.mainBotSession()!;
    await app.commands.configure(main, owner(app), { model: pick, thinkingLevel: "off" });
    builder = await bot("Builder");
    await ownerRoot(main);
});

after(async () => {
    await app.close();
    cleanUp();
});

/** Facts of the last tool call, as its effect saw them; `during` runs once, inside the next call. */
function watchFacts(t: TestContext) {
    const seen: (TurnFacts | undefined)[] = [];
    const check = app.toolPolicies.atEffect.bind(app.toolPolicies);
    const watch = {
        during: undefined as (() => Promise<unknown>) | undefined,
        inputs: () => seen.at(-1)?.requestIds.length,
        receipts: () => seen.at(-1)?.receipts,
        roots: () => [seen.at(-1)?.ownerRoot, seen.at(-1)?.mainRoot],
        last: () => {
            const facts = seen.pop();

            return [facts?.origin, facts?.automation];
        },
    };

    t.mock.method(app.toolPolicies, "atEffect", async (...args: Parameters<typeof check>) => {
        const during = watch.during;

        watch.during = undefined;
        await during?.();
        seen.push(await app.turnFacts(args[1].conversationId, args[1].taskId));
        await check(...args);
    });

    return watch;
}

test("one target chat, every origin: only proven owner work gets owner authority", async (t) => {
    const { last } = watchFacts(t);
    const me = owner(app).id;
    const call = "call bots {}";

    for (const [requestId, expected] of [
        [ownRequest(me, "direct"), ["direct-owner", true]],
        [requestFor(me, "owner-background-batch-7"), ["direct-owner", true]],
        [requestFor(me, "owner-subagent-reports:7:1"), ["direct-owner", true]],
        [ownRequest(me, "schedule-42-run"), ["routine", true]],
        [requestFor(me, "schedule-42-run"), ["routine", true]],
        [requestFor(me, "background-batch-7"), ["external-or-guest", true]],
        [requestFor(me, "delegation-1"), ["external-or-guest", true]],
        [requestFor(me, "hook-7"), ["external-or-guest", false]],
        [ownRequest("guest-id", "hi"), ["external-or-guest", false]],
    ] as const) {
        await admit(builder, call, requestId);
        assert.deepEqual(last(), expected, requestId);
    }

    for (const hops of [1, 2, 3, 4]) {
        await delegate(builder, call, { hops });
        assert.deepEqual(
            last(),
            hops > 3 ? ["external-or-guest", false] : ["owner-delegated", true],
            `${String(hops)} hops`,
        );
    }

    await delegate(builder, call, { relay: true });
    assert.deepEqual(last(), ["external-or-guest", false], "relay");

    // The root chat must still be private, not only the target.
    app.config.addInvite("root-invite", {
        role: "guest",
        session: String(main),
        expiresAt: app.now() + 60_000,
        createdBy: me,
    });
    await delegate(builder, call);
    assert.deepEqual(last(), ["external-or-guest", true]);
    app.config.removeInvite("root-invite");

    const room = await bot("Roomie");

    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(room)]!.groupRoom = {
            groupId: "g",
            botId: botId(builder),
        } as never;
    }, context);
    await admit(room, call, requestFor(me, "group-g-1-0-b"));
    assert.deepEqual(last(), ["owner-group", true]);
});

test("an unproven input in the batch never upgrades the turn", async (t) => {
    const watch = watchFacts(t);
    const me = owner(app).id;
    const id = await bot("Batch");
    const conversation = await app.conversation(id);

    for (const [requestId, expected] of [
        [requestFor(me, "botmail-1"), ["external-or-guest", true]],
        [requestFor(me, "hook-1"), ["external-or-guest", false]],
        [ownRequest(me, "also-mine"), ["direct-owner", true]],
    ] as const) {
        for (const start of [
            () => admit(id, "call bots {}", ownRequest(me, `first-${requestId}`)),
            () => delegate(id, "call bots {}"),
        ]) {
            const alone = start.toString().includes("delegate(");

            watch.during = () =>
                app.harness.commit(
                    (tx) =>
                        conversation.admit(tx, {
                            type: "input",
                            content: "call bots {}",
                            whenBusy: "steer",
                            requestId: alone ? `${requestId}-2` : requestId,
                        }),
                    context,
                );
            await start();
            assert.equal(watch.inputs(), 2, "both inputs are in the turn");
            const ownerSteeredDelegation = alone && expected[0] === "direct-owner";

            assert.deepEqual(watch.roots(), [ownerSteeredDelegation ? main : undefined, undefined]);
            assert.deepEqual(
                watch.last(),
                ownerSteeredDelegation ? ["owner-delegated", true] : expected,
                requestId,
            );
        }
    }
});

test("a decision without a live turn claims nothing about it", () => {
    const { availability, turnChecked } = decideCapability({}, "antigravity", "list");

    assert.deepEqual([availability, turnChecked], ["unknown", false]);
    assert.equal(decideCapability({ granted: () => false }, "read").availability, "denied");
});

test("delegated Antigravity work sees and stops only its own run, never the owner's", async (t) => {
    const path = process.env.PATH;
    const agy = join(root, "agy");

    // Legacy exited runs discover a binary before rejecting steer. They must never execute it.
    writeFileSync(agy, '#!/bin/sh\n: > "$0.invoked"\nexit 90\n', { mode: 0o700 });
    process.env.PATH = path ? `${root}:${path}` : root;
    t.after(() => {
        if (path === undefined) {
            delete process.env.PATH;
        } else {
            process.env.PATH = path;
        }

        assert.equal(existsSync(`${agy}.invoked`), false, "no Antigravity process launched");
    });

    await app.setExtensionEnabled(owner(app), "background.ts", true);
    await app.setExtensionEnabled(owner(app), "antigravity.ts", true);
    await app.toolPolicies.save(owner(app), builder, { tools: ["antigravity", "background"] });
    await loadTools(app, builder, "antigravity");
    const run = (id: string) => ({
        id,
        command: agyCommand({
            binary: "/opt/agy",
            taskFile: "/data/antigravity/1/task.md",
            folder: work,
            mode: "plan",
            model: "",
            effort: "",
            sandbox: true,
            timeLimitMinutes: 30,
        }),
        cwd: work,
        pid: 0,
        startedAt: 1,
        endedAt: 2,
        status: "exited" as const,
        code: 0,
        notify: false,
        requestedBy: owner(app).id,
        taskId: 1 as never,
        read: 0,
        key: `antigravity:${id}`,
    });

    await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(BackgroundDoc, builder);

        items["1000001"] = { ...run("1000001"), ownerDirect: true };
        items["1000002"] = run("1000002");
    }, context);
    const ask = (args: object) => `call antigravity ${JSON.stringify(args)}`;
    // Work whose receipt run 1000002 carries; later work from this same requester can continue it.
    const again = (args: object) => delegate(builder, ask(args), { run: "1000002" });
    const listed = await again({ action: "list" });

    assert.match(listed, /1000002/);
    assert.doesNotMatch(listed, /1000001/);
    assert.match(await again({ action: "stop", id: "1000002" }), /had already ended/);
    assert.doesNotMatch(await again({ action: "output", id: "1000002" }), /There is no|Only a/);

    for (const action of ["output", "stop", "steer"]) {
        assert.match(await again({ action, id: "1000001" }), /no Antigravity run 1000001/);
    }

    assert.match(await delegate(builder, ask({ action: "list" })), /1000002/);
    const other = await bot("Other requester");

    await ownerRoot(other);
    await app.toolPolicies.save(owner(app), other, { delegates: ["builder"] });
    assert.match(
        await delegate(builder, ask({ action: "list" }), { source: other }),
        /No Antigravity runs/,
    );

    const uuid = "00000000-0000-4000-8000-000000000001";
    const sidecar = join(data, "antigravity", String(builder), "1000001.conversation");

    mkdirSync(dirname(sidecar), { recursive: true });
    writeFileSync(sidecar, uuid);
    assert.match(
        await again({ action: "start", resume: uuid, task: "not own" }),
        /does not belong/,
    );
    assert.match(
        await again({ action: "steer", id: "1000002", message: "too late" }),
        /has exited/,
    );
});

test("a verified hand-off changes an approved model, never instructions", async () => {
    const id = await bot("Tuned");
    const update = (change: object) =>
        `call bot_settings ${JSON.stringify({ action: "update", ...change })}`;
    const modelOf = async () => (await app.agentState(id))?.model?.modelId;

    assert.match(await delegate(id, update({ model: "faux/faux-2" })), /not a model the/);
    app.config.subagentModels = ["faux/faux-2"];
    assert.match(await delegate(id, update({ instructions: "x" })), /needs the owner's own/);
    await delegate(id, update({ model: "faux/faux-2" }), { hops: 4 });
    assert.equal(await modelOf(), "faux-1");
    await delegate(id, update({ model: "faux/faux-2" }), { hops: 3 });
    assert.equal(await modelOf(), "faux-2");
});

test("delegated work keeps its own ceiling in an existing chat, without changing the chat", async () => {
    const path = join(home, ".agents", "agents", "ceiling.md");
    const file = (tools: string) =>
        writeFileSync(path, `---\nname: ceiling\nnoidFolder: ${work}\ntools: ${tools}\n---\nHi.\n`);
    const write = (name: string) => `call write {"path":"${name}","content":"x"}`;

    mkdirSync(dirname(path), { recursive: true });
    file("[read, write]");
    await app.bots.syncAgentFiles();
    const id = app.bots.list().find(({ bot: each }) => each.file === path)!.conversationId;

    await app.commands.configure(id, owner(app), { model: pick, thinkingLevel: "off" });
    await delegate(id, write("delegated.txt"));
    assert.ok(existsSync(join(work, "delegated.txt")));

    // The original chat keeps its saved list until /reload; delegated work follows the bot's current one.
    file("[read]");
    assert.match(await delegate(id, write("late.txt")), /not in this bot's current tool/);
    assert.equal(existsSync(join(work, "late.txt")), false);
    await admit(id, write("direct.txt"), ownRequest(owner(app).id, "direct-write"));
    assert.ok(existsSync(join(work, "direct.txt")));
    file("[ls, write]");

    // A caller that may no longer hand over to this bot commissions nothing more, even work already under way.
    const caller = await bot("Caller");
    const pass = (name: string) => delegate(id, write(name), { source: caller });

    await ownerRoot(caller);
    assert.match(await pass("no-list.txt"), /may no longer delegate it/);
    await app.toolPolicies.save(owner(app), caller, { delegates: ["ceiling"] });
    await pass("listed.txt");
    assert.equal(existsSync(join(work, "no-list.txt")), false);
    assert.ok(existsSync(join(work, "listed.txt")));
});

test("a relayed hand-off keeps the same ceiling, and gains no owner authority", async (t) => {
    const { last } = watchFacts(t);
    const path = join(home, ".agents", "agents", "relayed.md");
    const file = (tools: string) =>
        writeFileSync(path, `---\nname: relayed\nnoidFolder: ${work}\ntools: ${tools}\n---\nHi.\n`);

    mkdirSync(dirname(path), { recursive: true });
    file("[read, ls]");
    await app.bots.syncAgentFiles();
    const id = app.bots.list().find(({ bot: each }) => each.file === path)!.conversationId;
    const caller = await bot("Relay caller");
    const allow = (delegates: string[]) => app.toolPolicies.save(owner(app), caller, { delegates });
    const relay = () => delegate(id, 'call ls {"path":"."}', { source: caller, relay: true });

    writeFileSync(join(work, "relayed.txt"), "x");
    await app.commands.configure(id, owner(app), { model: pick, thinkingLevel: "off" });
    await ownerRoot(caller);
    await allow(["relayed"]);
    assert.match(await relay(), /relayed\.txt/);
    assert.deepEqual(last(), ["external-or-guest", false]);
    await allow([]);
    assert.match(await relay(), /may no longer delegate it/);
    await allow(["relayed"]);
    file("[read]");
    assert.match(await relay(), /ls is not in this bot's current tool list/);
});

test("samsk_add works on a verified hand-off, not on a relay or a fourth hop", async (t) => {
    const cli = findSamskaraCli();

    if (cli === undefined) {
        t.skip("samskara CLI not installed");

        return;
    }

    const memory = join(home, ".agents", "memory");
    const path = join(home, ".agents", "agents", "keeper.md");
    const previous = { ...process.env };

    Object.assign(process.env, {
        PATH: `${dirname(cli)}:${process.env.PATH}`,
        AGENTS_HOME: join(home, ".agents"),
        SAMSK_GLOBAL_DIR: memory,
    });
    t.after(() => {
        process.env = previous;
    });
    mkdirSync(memory, { recursive: true });
    writeFileSync(path, "---\nname: keeper\ntools: [read]\ntoolGroups: [samskara]\n---\nKeep.\n");
    await app.setExtensionEnabled(owner(app), "nadi-samskara.ts", true);
    await app.bots.syncAgentFiles();
    const id = app.bots.list().find(({ bot: each }) => each.file === path)!.conversationId;
    const add = (rule: string) => `call samsk_add ${JSON.stringify({ kind: "fact", rule })}`;

    await app.commands.configure(id, owner(app), { model: pick, thinkingLevel: "off" });
    assert.match(await delegate(id, add("Relayed fact."), { relay: true }), /private owner/);
    assert.match(await delegate(id, add("Deep fact."), { hops: 4 }), /private owner/);
    assert.match(await delegate(id, add("Delegated fact.")), /created.{1,6}: true/);
});

test("Lancet's doubt is advice on verified owner work only; blocks and the database fence hold", async (t) => {
    const id = await bot("Guarded");
    const me = owner(app).id;
    const write = `call write {"path":"guarded.txt","content":"x"}`;
    let decision: object = { action: "ask", source: "classifier", reason: "doubt" };

    t.mock.method(app.guard, "judge", async () => ({ decision, subject: "write" }) as never);
    await app.setExtensionEnabled(owner(app), "guard.ts", true);
    t.after(() => app.setExtensionEnabled(owner(app), "guard.ts", false));

    assert.match(await admit(id, write, requestFor(me, "botmail-9")), /Lancet Guard refused/);
    assert.match(await admit(id, write, ownRequest(me, "schedule-9-a")), /Lancet Guard refused/);
    assert.equal(existsSync(join(work, "guarded.txt")), false);
    assert.match(await admit(id, write, ownRequest(me, "doubt")), /Successfully wrote/);
    assert.match(await delegate(id, write), /Successfully wrote/);

    // The real fence, while the verdict is still only advice.
    const database = write.replace("guarded.txt", "pocket.sqlite");

    assert.match(await admit(id, database, ownRequest(me, "fence")), /Live-database guard blocked/);
    assert.match(await delegate(id, database), /Live-database guard blocked/);
    assert.equal(existsSync(join(work, "pocket.sqlite")), false);

    for (const [next, refused] of [
        [{ action: "block", reason: "no" }, /Lancet Guard blocked/],
        [
            { action: "ask", source: "live-database", reason: "pocket.sqlite" },
            /Live-database guard blocked/,
        ],
    ] as const) {
        decision = next;
        assert.match(await admit(id, write, ownRequest(me, `hold-${next.action}`)), refused);
        assert.match(await delegate(id, write), refused);
    }
});

/** Crash `start`'s call past beforeTool and its checkpoint, before its effect; `change` the grants; what it then says. */
async function recovered(
    t: TestContext,
    chat: () => Promise<ConversationId>,
    start: () => Promise<unknown>,
    change: () => unknown,
    /** What the tool itself says when it runs, and what a revocation says instead. */
    [ran, denied]: readonly [RegExp, RegExp],
    /** `detached`: the call runs in a child's turn, which may reach its effect after `start`'s own turn ends. */
    { revoke, detached = false }: { revoke: boolean; detached?: boolean },
) {
    const check = app.toolPolicies.atEffect.bind(app.toolPolicies);
    const entered = Promise.withResolvers<void>();

    t.mock.method(app.toolPolicies, "atEffect", (...args: Parameters<typeof check>) => {
        if (args[0] === "subagent") {
            return check(...args);
        }

        entered.resolve();

        return awaitWithContext(new Promise<never>(() => undefined), args[2]);
    });
    const started = start();
    const early = detached ? started.then(() => entered.promise) : started;

    early.catch(() => undefined);
    assert.equal(await Promise.race([entered.promise, early]), undefined, "held at its effect");
    const id = await chat();

    const before = (await app.harness.snapshot(AgentDoc, id, context))!.tools;

    if (revoke) {
        await change();
    }

    // Pi Durable never replays a tool that left the chat's list. Keep that list stale, so only the live check denies.
    await app.harness.commit(async (tx) => {
        (await tx.doc(AgentDoc, id)).tools = before;
    }, context);
    await app.close();
    app = await openApp(model, data, undefined, { mainBot: true });
    let texts: string[] = [];

    await until(async () => {
        texts = await modelTexts(app, id);

        return texts.at(-1)?.includes('"ok"') === true;
    }, "the recovered turn ends");
    assert.doesNotMatch(texts.join("\n"), /was interrupted/);

    assert.deepEqual(
        [ran, denied].map((each) => each.test(texts.join("\n"))),
        [!revoke, revoke],
        texts.join("\n"),
    );
}

const said = async (id: ConversationId, text: string) =>
    settled(
        id,
        (await app.commands.submit(id, owner(app), { text, requestId: `say-${String(++serial)}` }))
            .submissionId,
    );

const OFF = /is off in this bot's tool list/;

for (const revoke of [false, true]) {
    const name = (text: string) =>
        `${text}: a recovered call ${revoke ? "stays denied after a revocation" : "runs while allowed"}`;
    const ls = 'call ls {"path":"."}';

    for (const [kind, call, off, ran] of [
        ["host", ls, { tools: ["write"] }, /guarded\.txt/],
        ["computer", "call bots {}", { system: { mail: false } }, /the main bot\):/],
    ] as const) {
        test(name(`${kind} bot`), async (t) => {
            const id = await bot(`Recover ${kind} ${String(revoke)}`, kind);

            await recovered(
                t,
                async () => id,
                () => said(id, call),
                () => app.toolPolicies.save(owner(app), id, off as never),
                [ran, OFF],
                { revoke },
            );
        });
    }

    test(name("hand-off into an existing chat"), async (t) => {
        const id = await bot(`Target ${String(revoke)}`);
        const caller = await bot(`Sender ${String(revoke)}`);
        const allow = (delegates: string[]) =>
            app.toolPolicies.save(owner(app), caller, { delegates });

        await allow([`target ${String(revoke)}`]);
        await ownerRoot(caller);
        await recovered(
            t,
            async () => id,
            () => delegate(id, ls, { source: caller }),
            () => allow([]),
            [/guarded\.txt/, /may no longer delegate it/],
            { revoke },
        );
        assert.match(
            await said(id, ls),
            /guarded\.txt/,
            "the owner's own turn there is unaffected",
        );
    });

    test(name("named Computer child"), async (t) => {
        const id = await bot(`Parent ${String(revoke)}`, "computer");
        const spawn = { action: "spawn", name: "kid", agent: "ceiling" };

        await recovered(
            t,
            async () =>
                (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.kid!.conversationId,
            () => said(id, `call subagent ${JSON.stringify({ ...spawn, message: ls })}`),
            () => app.toolPolicies.save(owner(app), id, { tools: ["subagent"] }),
            // There is no Docker here: past the check, the tool itself looks for the Computer.
            [/Could not make .* on the shared computer/, OFF],
            { revoke, detached: true },
        );
    });
}

test("same-receipt inputs and an earlier private wake use one current root, not a different requester", async (t) => {
    const id = await bot("Overlap");
    const other = await bot("Other sender");

    await ownerRoot(other);
    await app.toolPolicies.save(owner(app), other, { delegates: ["overlap"] });
    const chat = await app.conversation(id);
    const watch = watchFacts(t);

    for (const mode of ["same", "earlier", "unrelated", "closed"]) {
        let key = "";

        watch.during = () =>
            app.harness.commit(async (tx) => {
                const { items } = await tx.doc(DelegationsDoc);

                key = Object.keys(items).at(-1)!;
                const current = items[key]!;

                delete current.outcome;
                delete current.delivery;
                const input = await chat.admit(tx, {
                    type: "input",
                    requestId: requestFor(owner(app).id, "background-batch-" + mode),
                    whenBusy: "steer",
                    content: "call bots {}",
                });

                if (mode === "same") {
                    current.childWakes = [input];
                } else {
                    const source = mode === "unrelated" ? other : main;

                    items["old-" + mode] = {
                        ...current,
                        source,
                        sender: { id: botId(source), name: "Sender" },
                        input: rootInputs.get(source)!,
                        childWakes: [input],
                        ...(mode === "closed" ? { outcome: "Completed" as const } : {}),
                    };
                    delete items["old-" + mode]!.submission;
                }
            }, context);
        const last = await delegate(id, "call bots {}");

        assert.equal(watch.inputs(), 2, mode + last);

        if (mode === "same" || mode === "earlier") {
            assert.deepEqual(watch.receipts(), [key]);
            assert.deepEqual(watch.roots(), [main, { source: main, input: rootInputs.get(main) }]);
            assert.deepEqual(watch.last(), ["owner-delegated", true]);
        } else {
            assert.deepEqual(watch.last(), ["external-or-guest", true]);
        }
    }
});

test("Continúa with an accredited private report is direct; the late report alone is not", async (t) => {
    const id = await bot("Manual");
    const watch = watchFacts(t);
    const chat = await app.conversation(id);
    const me = owner(app).id;

    await delegate(id, "Initial work");
    const request = "subagent-reports:123:1";

    await app.harness.commit(async (tx) => {
        const delegation = Object.keys((await tx.doc(DelegationsDoc)).items).at(-1)!;

        (await tx.doc(SubagentsDoc, id)).wakes = {
            [request]: { names: ["scout"], origin: { delegation, cleanDelegationWake: true } },
        };
    }, context);
    watch.during = () =>
        app.harness.commit(
            (tx) =>
                chat.admit(tx, {
                    type: "input",
                    requestId: ownRequest(me, "continue"),
                    whenBusy: "steer",
                    content: "Continúa: call bots {}",
                }),
            context,
        );
    await admit(id, "call bots {}", request);
    assert.equal(watch.inputs(), 2);
    assert.deepEqual(watch.last(), ["direct-owner", true]);
    await app.harness.commit(async (tx) => {
        const state = await tx.doc(SubagentsDoc, id);

        state.wakes!["subagent-reports:123:2"] = state.wakes![request]!;
    }, context);
    await admit(id, "call bots {}", "subagent-reports:123:2");
    assert.deepEqual(watch.last(), ["external-or-guest", true]);
});

test("a closed certified wake and Continúa keep only the current delegated owner root", async (t) => {
    const id = await bot("Mixed");
    const chat = await app.conversation(id);
    const watch = watchFacts(t);
    const request = "subagent-reports:124:1";
    let key = "";

    await delegate(id, "Earlier work");

    watch.during = async () => {
        await app.harness.commit(async (tx) => {
            const { items } = await tx.doc(DelegationsDoc);
            const keys = Object.keys(items);

            key = keys.at(-1)!;
            delete items[key]!.outcome;
            delete items[key]!.delivery;
            (await tx.doc(SubagentsDoc, id)).wakes = {
                [request]: {
                    names: ["scout"],
                    origin: { delegation: keys.at(-2)!, cleanDelegationWake: true },
                },
            };
            await chat.admit(tx, {
                type: "input",
                requestId: request,
                whenBusy: "steer",
                content: "Earlier report",
            });
        }, context);
        await app.harness.commit(
            (tx) =>
                chat.admit(tx, {
                    type: "input",
                    requestId: ownRequest(owner(app).id, "continue"),
                    whenBusy: "steer",
                    content: "Continúa: call bots {}",
                }),
            context,
        );
    };

    await delegate(id, "call bots {}");
    assert.equal(watch.inputs(), 3);
    assert.deepEqual(watch.receipts(), [key]);
    assert.deepEqual(watch.roots(), [main, undefined]);
    assert.deepEqual(watch.last(), ["owner-delegated", true]);
});

test("owner wake followed by a human delegates from the human input", async (t) => {
    const chat = await app.conversation(main);
    const watch = watchFacts(t);
    const requestId = ownRequest(owner(app).id, "human-delegation");
    const call = {
        profile: "Builder",
        chat: String(builder),
        brief: "Probe",
        reason: "Check here",
    };

    await loadTools(app, main, "bot_delegate");
    watch.during = () =>
        app.harness.commit(
            (tx) =>
                chat.admit(tx, {
                    type: "input",
                    requestId,
                    whenBusy: "steer",
                    content: "call bot_delegate " + JSON.stringify(call),
                }),
            context,
        );
    await admit(main, "call bots {}", requestFor(owner(app).id, "owner-background-batch-human"));
    const human = await app.harness.commit(
        (tx) => tx.submissionByRequest(main, requestId),
        context,
    );

    assert.ok(human);
    const receipt = Object.values(
        (await app.harness.snapshot(DelegationsDoc, context))!.items,
    ).find((item) => item.brief === "Probe");

    assert.equal(receipt?.input, human.id);
    assert.equal(receipt.unverifiedBatch, undefined);
    await until(() => !app.isBusy(builder) && !app.isBusy(main), "delegation settles");
});

test("Computer owner chats mark their own and delegated wakes clean, so a wake in an owner turn keeps its origin", async (t) => {
    const id = await bot("Remote", "computer");
    const chat = await app.conversation(id);
    const watch = watchFacts(t);
    const me = owner(app).id;
    const producers: [boolean, unknown][] = [];
    const check = app.toolPolicies.atEffect;

    t.mock.method(app.toolPolicies, "atEffect", async (...args: Parameters<typeof check>) => {
        const { conversationId, taskId } = args[1];

        producers.push([
            await app.isDirectOwnerModelTurn(conversationId, taskId),
            await app.harness.commit(
                (tx) => app.bots.delegations.helperOrigin(tx, conversationId, taskId),
                context,
            ),
        ]);
        await check.apply(app.toolPolicies, args);
    });
    assert.equal(app.onHost(id), false);
    await admit(id, "call bots {}", ownRequest(me, "remote-direct"));
    assert.equal(
        producers.at(-1)?.[0],
        true,
        "an owner turn's background work wakes as the owner's",
    );
    await delegate(id, "call bots {}");
    assert.deepEqual(producers.at(-1), [
        false,
        { delegation: watch.receipts()![0], cleanDelegationWake: true },
    ]);

    // A clean wake in an owner turn keeps the owner's origin; an unproven one never upgrades it.
    for (const clean of [true, false]) {
        const request = `subagent-reports:remote-${String(clean)}:1`;

        await app.harness.commit(async (tx) => {
            const delegation = Object.keys((await tx.doc(DelegationsDoc)).items).at(-1)!;

            (await tx.doc(SubagentsDoc, id)).wakes = {
                [request]: {
                    names: ["scout"],
                    origin: clean ? { delegation, cleanDelegationWake: true } : { delegation },
                },
            };
        }, context);
        watch.during = () =>
            app.harness.commit(
                (tx) =>
                    chat.admit(tx, {
                        type: "input",
                        requestId: ownRequest(me, `remote-continue-${String(clean)}`),
                        whenBusy: "steer",
                        content: "Continúa: call bots {}",
                    }),
                context,
            );
        await admit(id, "call bots {}", request);
        assert.equal(watch.inputs(), 2, request);
        assert.deepEqual(
            watch.last(),
            clean ? ["direct-owner", true] : ["external-or-guest", true],
            request,
        );
        await until(() => !app.isBusy(id), "the turn settles");
    }
});

test("on Computer, a clean wake from an open hand-off's subagent keeps it owner-delegated", async (t) => {
    const id = await bot("Remote helper", "computer");
    const chat = await app.conversation(id);
    const watch = watchFacts(t);

    for (const clean of [true, false]) {
        const request = `subagent-reports:remote-delegated-${String(clean)}:1`;

        watch.during = () =>
            app.harness.commit(async (tx) => {
                const { items } = await tx.doc(DelegationsDoc);
                const delegation = Object.keys(items).at(-1)!;

                delete items[delegation]!.outcome;
                delete items[delegation]!.delivery;
                (await tx.doc(SubagentsDoc, id)).wakes = {
                    [request]: {
                        names: ["scout"],
                        origin: clean ? { delegation, cleanDelegationWake: true } : { delegation },
                    },
                };
                await chat.admit(tx, {
                    type: "input",
                    requestId: request,
                    whenBusy: "steer",
                    content: "call bots {}",
                });
            }, context);
        await delegate(id, "call bots {}");
        assert.equal(watch.inputs(), 2, request);
        assert.deepEqual(
            watch.last(),
            clean ? ["owner-delegated", true] : ["external-or-guest", true],
            request,
        );
        await until(() => !app.isBusy(id), "the turn settles");
    }
});
