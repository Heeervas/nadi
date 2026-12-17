// Named workers' live tool policy (`nadi/tools/worker-policy.ts`): the target profile's own list while the caller may
// delegate to it, the caller's MCP, the target's explicitly read-only MCP, and live revalidation.
import {
    cleanUp,
    context,
    home,
    lastText,
    openApp,
    owner,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createMcpToolName } from "@earendil-works/pi-mcp";
import {
    BotPoliciesDoc,
    McpCatalogDoc,
    McpServersDoc,
    SubagentsDoc,
} from "../../../src/server/storage/docs.ts";
import { DelegationsDoc } from "../../../src/server/nadi/bots/coordination/delegations.ts";
import {
    inheritedSelection,
    parseTemplatesSource,
    STARTER_TEMPLATES_YAML,
} from "../../../src/server/nadi/tools/tool-templates.ts";

process.env.NOID_DOCKER = "false";

let then: Parameters<typeof fauxToolCall> | undefined;

/** A worker's question for the owner. */
function askStep() {
    const question = {
        header: "Store",
        question: "Which database should the worker use?",
        options: [{ label: "Postgres" }, { label: "SQLite" }],
        multiSelect: false,
    };

    return fauxAssistantMessage([fauxToolCall("ask", { questions: [question] })], {
        stopReason: "toolUse",
    });
}

/** A worker's question ("WORKER_ASK"), "call TOOL {json}", or "send NAME text" (a follow-up queued behind the worker's running message). */
function callStep(text: string) {
    if (text.includes("WORKER_ASK") && !/^(spawn|call) /.test(text)) {
        return askStep();
    }

    const call = /^call (\w+) (\{.*\})$/s.exec(text);
    const send = /^send (\S+) (.*)$/s.exec(text);

    if (call === null && send === null) {
        return undefined;
    }

    const [name, args] =
        call === null
            ? ["team", { action: "send", to: send![1]!, message: send![2]!, steer: false }]
            : [call[1]!, JSON.parse(call[2]!)];

    return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
}

const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const spawn =
        /^spawn (\S+) (\S+)(?: (.*))?$/s.exec(role === "user" ? text : "") ??
        /WP_SPAWN (\S+) (\S+)/.exec(role === "user" ? text : "");
    const chain = /WORKER_CHAIN (\w+) (\{.*?\}) THEN (\w+) (\{.*\})/s.exec(text);
    const next = role === "toolResult" && text.startsWith("Granted for this task") && then;

    if (next) {
        then = undefined;

        return fauxAssistantMessage([fauxToolCall(...next)], { stopReason: "toolUse" });
    }

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool: ${text}`)]);
    }

    const direct = callStep(role === "user" ? text : "");

    if (direct !== undefined) {
        return direct;
    }

    if (chain !== null && spawn === null) {
        then = [chain[3]!, JSON.parse(chain[4]!)];

        return fauxAssistantMessage([fauxToolCall(chain[1]!, JSON.parse(chain[2]!))], {
            stopReason: "toolUse",
        });
    }

    return spawn === null
        ? fauxAssistantMessage([fauxText("ok")])
        : fauxAssistantMessage(
              [
                  fauxToolCall("team", {
                      action: "start",
                      mode: "quick",
                      name: spawn[1]!,
                      agent: spawn[2]!,
                      message: spawn[3] ?? "hello",
                  }),
              ],
              { stopReason: "toolUse" },
          );
});
let app = await openApp(model, undefined, undefined, { mainBot: true });
const agents = join(home, ".agents", "agents");
const mcp = (tool: string) => createMcpToolName("hub", tool);

app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
mkdirSync(agents, { recursive: true });

after(async () => {
    await app.close();
    cleanUp();
});

async function sync(name: string, frontmatter: string): Promise<ConversationId> {
    const path = join(agents, `${name}.md`);

    writeFileSync(path, `---\nname: ${name}\nnoidFolder: ${work}\n${frontmatter}\n---\nFixture.\n`);
    await app.bots.syncAgentFiles();

    return app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;
}

async function spawn(parent: ConversationId, name: string, agent: string, message = "") {
    const { submissionId } = await app.commands.submit(parent, owner(app), {
        text: `spawn ${name} ${agent} ${message}`.trim(),
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);

    const child = (await app.harness.snapshot(SubagentsDoc, parent, context))?.agents[name];

    assert.ok(child, `${name} spawned`);

    return child.conversationId;
}

async function catalog(noteReadHint: boolean, digest: string) {
    await app.harness.commit(async (tx) => {
        const tool = (name: string, extra: object = {}) => ({
            name,
            description: name,
            inputSchema: { type: "object" },
            digest: `${name}-${digest}`,
            ...extra,
        });

        (await tx.doc(McpServersDoc)).servers = [
            {
                name: "hub",
                url: "https://hub.example/mcp",
                enabled: true,
                timeout: 30,
                generation: 1,
                exposure: "direct",
                toolAccess: { vault_list: "read" },
            },
        ];
        (await tx.doc(McpCatalogDoc)).entries = [
            {
                generation: 1,
                discovery: { state: "discovered", checkedAt: Date.now(), toolCount: 5 },
                tools: [
                    tool("caller_read", { readOnlyHint: true }),
                    tool("note_read", { readOnlyHint: noteReadHint }),
                    tool("search_text"),
                    tool("note_create"),
                    tool("vault_list"),
                ],
            },
        ];
    }, context);
    await app.mcp.syncExtensions();
}

test("a named worker composes the target's own tools with the caller's MCP, revalidated live", async (t) => {
    t.mock.method(app.mcp, "isEnabled", () => true);
    await catalog(true, "a");
    await sync("wp-builder", "tools: [read, write, edit, bash]\nmcp: [hub]");
    await sync("wp-reviewer", 'tools: [read, grep]\nmcp: [hub, "!hub:vault_list"]');
    await sync("wp-scout", "tools: [read, grep]");

    const coordinator = (delegates: string) =>
        sync(
            "wp-coordinator",
            `tools: [read, bash, team, antigravity, memory]\ndelegates: [${delegates}]\nmcp: [hub:caller_read]`,
        );
    const coord = await coordinator("wp-builder, wp-reviewer");
    const builder = await spawn(coord, "b", "wp-builder");
    const reviewer = await spawn(coord, "r", "wp-reviewer");
    const scout = await spawn(coord, "s", "wp-scout");
    const allows = async (id: ConversationId) => app.toolPolicies.allows(id, context);

    // Builder: its own write and edit, not capped by a coordinator that has neither.
    for (const name of ["read", "write", "edit", "bash"]) {
        assert.equal((await allows(builder))(name), true, `builder ${name}`);
    }

    // Reviewer and Scout: nothing from the caller (shell, Antigravity, memory).
    for (const child of [reviewer, scout]) {
        for (const name of ["bash", "antigravity", "memory", "write", "edit"]) {
            assert.equal((await allows(child))(name), false, `${name} via composition`);
        }
    }

    // Scout is not a delegate: the caller still caps it (no grep), and it borrows no MCP.
    assert.equal((await allows(scout))("grep"), false);
    assert.equal((await allows(scout))(mcp("note_read")), false);
    assert.equal((await allows(scout))(mcp("caller_read")), true, "inherited from the caller");

    const b = await allows(builder);
    const declared = (await (await app.conversation(builder)).agent(context)).tools.map(
        ({ name }) => name,
    );

    // Declared as it is allowed: its own tools, its MCP, and a way to ask for the rest.
    for (const name of ["write", "edit", mcp("note_read"), "request_capability"]) {
        assert.ok(declared.includes(name), `${name} declared`);
    }

    assert.ok(!declared.includes(mcp("note_create")), "a write MCP tool is not declared");

    assert.equal(b(mcp("caller_read")), true, "inherited from the caller");
    assert.equal(b(mcp("note_read")), true, "readOnlyHint the classifier agrees with");
    assert.equal(b(mcp("vault_list")), true, "owner toolAccess: read");
    assert.equal(b(mcp("search_text")), false, "a read-sounding name alone is not evidence");
    assert.equal(b(mcp("note_create")), false, "write tools are asked for");
    assert.equal((await allows(reviewer))(mcp("vault_list")), false, "the target's deny wins");

    // Changed MCP metadata revokes the borrowed grant at once.
    await catalog(false, "b");
    assert.equal((await allows(builder))(mcp("note_read")), false);
    await catalog(true, "c");
    assert.equal((await allows(builder))(mcp("note_read")), true);

    // Removing the delegate: the caller caps the worker again and it borrows nothing, without a restart.
    await coordinator("wp-reviewer");
    const capped = await allows(builder);

    assert.equal(capped("write"), false);
    assert.equal(capped("read"), true);
    assert.equal(capped(mcp("note_read")), false);
    assert.equal(capped(mcp("caller_read")), true);
    assert.ok(await app.toolPolicies.check(builder, "write", context));

    // A worker bound before this keeps the old rule: intersect everything, no MCP.
    await coordinator("wp-builder, wp-reviewer");
    await app.harness.commit(async (tx) => {
        delete (await tx.doc(BotPoliciesDoc)).namedChildren![String(builder)]!.composition;
    }, context);
    assert.equal((await allows(builder))("write"), false);
    assert.equal((await allows(builder))(mcp("caller_read")), false);
});

test("a worker asks for what it lacks: the card shows in its root chat and grants this task only", async () => {
    const coord = await sync(
        "wp-coordinator",
        "tools: [read, team]\ndelegates: [wp-builder]\nmcp: [hub:caller_read]",
    );
    const ask = { kind: "tool", name: "grep", reason: "Search for this task" };
    const search = { pattern: "needle-worker-scope", path: work };

    writeFileSync(join(work, "worker-scope.txt"), "needle-worker-scope\n");

    const message = `WORKER_CHAIN request_capability ${JSON.stringify(ask)} THEN grep ${JSON.stringify(search)}`;
    const worker = await spawn(coord, "asker", "wp-builder", message);
    const pending = () =>
        app.approvals.forConversation(coord).find((each) => each.conversationId === worker);

    await until(() => pending() !== undefined, "worker card shown in its root chat");
    const card = pending()!;

    assert.equal(card.bubbleTo, coord);
    assert.match(card.subject, /A worker of wp-coordinator/);
    assert.deepEqual(
        card.form!.fields[0]!.choices.map((each) => each.label),
        ["For this task", "Reject"],
        "no permanent grant: a worker has no bot to save it to",
    );
    assert.equal(
        await app.answerApproval(card.id, true, owner(app), false, { decision: "For this task" }),
        true,
    );

    // Used within its task; once it answered, the grant is gone, and its caller never had it.
    await until(async () => {
        const agents = (await app.harness.snapshot(SubagentsDoc, coord, context))?.agents;

        return agents?.asker?.answeredAt !== undefined;
    }, "worker answered");
    const texts = JSON.stringify(await (await app.conversation(worker)).context(context));

    assert.match(texts, /worker-scope\.txt/, "grep ran with the task's grant");
    assert.equal((await app.toolPolicies.allows(worker, context))("grep"), false);
    assert.equal((await app.toolPolicies.allows(coord, context))("grep"), false);
});

test("a worker's task grant stays under its profile's ceiling: template exclusions are forbidden, missing tools are asked for", async () => {
    const recipes = parseTemplatesSource(STARTER_TEMPLATES_YAML);

    const expand = (id: string) => {
        const {
            toolGroups = [],
            tools = [],
            excludeTools = [],
        } = inheritedSelection(recipes.get(id)!, () => []).selection as {
            toolGroups?: string[];
            tools?: string[];
            excludeTools?: string[];
        };

        return `toolGroups: [${toolGroups.join(", ")}]\ntools: [${tools.join(", ")}]\nexcludeTools: [${excludeTools.join(", ")}]`;
    };

    await sync("wp-review-tpl", expand("dev-review"));
    await sync("wp-scout-tpl", expand("research"));

    const coord = await sync(
        "wp-coordinator",
        "tools: [read, write, edit, bash, team]\ndelegates: [wp-review-tpl, wp-scout-tpl]",
    );
    const reviewer = await spawn(coord, "rv", "wp-review-tpl");
    const scout = await spawn(coord, "sc", "wp-scout-tpl");
    const forbidden = (id: ConversationId, names: string[]) =>
        app.toolPolicies.excludedFromGrants(id, names);

    // The Review template excludes edits; a system tool is never a worker's; Scout's missing shell may be asked for.
    assert.deepEqual(await forbidden(reviewer, ["write", "edit", "bot_delegate", "grep"]), [
        "write",
        "edit",
        "bot_delegate",
    ]);
    assert.deepEqual(await forbidden(scout, ["bash", "write"]), []);
    assert.equal((await app.toolPolicies.allows(scout, context))("bash"), false, "missing");

    // Asked for anyway: refused before any card, and the caller's own write does not leak in.
    const ask = { kind: "tool", name: "write", reason: "Fix it myself" };
    const asker = await spawn(
        coord,
        "rv2",
        "wp-review-tpl",
        `WORKER_CHAIN request_capability ${JSON.stringify(ask)} THEN read {}`,
    );

    await until(async () => {
        const agents = (await app.harness.snapshot(SubagentsDoc, coord, context))?.agents;

        return agents?.rv2?.answeredAt !== undefined;
    }, "worker answered");
    then = undefined;
    assert.match(
        JSON.stringify(await (await app.conversation(asker)).context(context)),
        /Your profile excludes write/,
    );
    assert.equal(app.approvals.forConversation(coord).length, 0, "no card for a forbidden tool");
    assert.equal((await app.toolPolicies.allows(asker, context))("write"), false);
});

test("a worker of a chat that keeps its creation list loses MCP the moment its bot does", async (t) => {
    t.mock.method(app.mcp, "isEnabled", () => true);
    await catalog(true, "frozen");

    const { id: coord } = await app.bots.create(
        owner(app),
        { name: "wp-frozen-coord", role: "Coordinates", kind: "host", folder: work },
        undefined,
        { tools: ["read", "team"], mcp: ["hub:search_text"], delegates: ["wp-builder"] },
    );
    const om = app.bots.list().find(({ bot }) => bot.main === true)!.conversationId;

    await app.commands.configure(om, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    const handOff = {
        profile: "wp-frozen-coord",
        chat: "new",
        brief: "WP_SPAWN fz wp-builder",
        reason: "Coordinate",
    };

    await app.commands.submit(om, owner(app), {
        text: `call bot_delegate ${JSON.stringify(handOff)}`,
        requestId: crypto.randomUUID(),
    });

    let chat: ConversationId | undefined;

    const worker = async () => {
        const items = (await app.harness.snapshot(DelegationsDoc, context))?.items ?? {};
        const route = Object.values(items).find((each) => each.route.anchor === coord)?.route;

        chat = route?.target;

        return chat === undefined
            ? undefined
            : (await app.harness.snapshot(SubagentsDoc, chat, context))?.agents.fz?.conversationId;
    };

    await until(async () => (await worker()) !== undefined, "worker spawned in the new chat");
    const fz = (await worker())!;

    assert.ok(app.bots.toolOrigin(chat!)?.fresh, "the new chat keeps its creation list");
    assert.equal((await app.toolPolicies.allows(fz, context))(mcp("search_text")), true);

    // Inherited, not borrowed: the builder has no read-only evidence for it.
    // The live bot loses the grant: its frozen chat does at once, and so does that chat's worker.
    await app.toolPolicies.save(owner(app), coord, { mcp: ["hub:vault_list"] });
    assert.equal((await app.toolPolicies.allows(coord, context))(mcp("search_text")), false);
    assert.equal((await app.toolPolicies.allows(chat!, context))(mcp("search_text")), false);
    assert.equal((await app.toolPolicies.allows(fz, context))(mcp("search_text")), false);
});

test("a follow-up queued behind a worker's running message neither takes nor drops that message's grant", async () => {
    const coord = await sync(
        "wp-coordinator",
        "tools: [read, team]\ndelegates: [wp-builder]\nmcp: [hub:caller_read]",
    );
    const ask = { kind: "tool", name: "grep", reason: "Search for this task" };
    const search = { pattern: "needle-follow-up", path: work };

    writeFileSync(join(work, "follow-up-scope.txt"), "needle-follow-up\n");

    const worker = await spawn(
        coord,
        "fu",
        "wp-builder",
        `WORKER_CHAIN request_capability ${JSON.stringify(ask)} THEN grep ${JSON.stringify(search)}`,
    );
    const pending = () =>
        app.approvals.forConversation(coord).find((each) => each.conversationId === worker);

    await until(() => pending() !== undefined, "worker card shown");
    const asked = async () =>
        (await app.harness.snapshot(SubagentsDoc, coord, context))?.agents.fu?.askedAt;
    const before = await asked();
    const { submissionId } = await app.commands.submit(coord, owner(app), {
        text: "send fu later work",
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    assert.notEqual(await asked(), before, "the queued message is now the one asked");
    assert.equal(
        await app.answerApproval(pending()!.id, true, owner(app), false, {
            decision: "For this task",
        }),
        true,
    );
    await until(
        async () =>
            /follow-up-scope\.txt/.test(
                JSON.stringify(await (await app.conversation(worker)).context(context)),
            ),
        "the running message used its grant",
    );
    await until(
        async () => !(await app.toolPolicies.allows(worker, context))("grep"),
        "the queued message runs without it",
    );
});

test("a worker asks the owner: the card shows in its origin chat, and the reply resumes the worker", async () => {
    await sync("wp-asker", "tools: [read, ask]");
    const { id: coord } = await app.bots.create(
        owner(app),
        { name: "wp-ask-coord", role: "Coordinates", kind: "host", folder: work },
        undefined,
        { tools: ["read", "ask", "team", "request_capability"], delegates: ["wp-asker"] },
    );
    const worker = await spawn(coord, "qa", "wp-asker", "WORKER_ASK");
    const card = () =>
        app.approvals
            .forConversation(coord)
            .find((each) => each.conversationId === worker && each.tool === "ask");

    await until(() => card() !== undefined, "the worker's question in its origin chat");
    assert.equal(card()!.bubbleTo, coord);
    assert.equal(
        await app.answerApproval(card()!.id, true, owner(app), false, { q1: "SQLite" }),
        true,
    );
    await until(async () => {
        const agents = (await app.harness.snapshot(SubagentsDoc, coord, context))?.agents;

        return agents?.qa?.answeredAt !== undefined;
    }, "the worker resumed and answered");
    assert.match(
        JSON.stringify(await (await app.conversation(worker)).context(context)),
        /tool: Store: SQLite/,
    );

    // A worker with no profile of its own (self) may ask for what it lacks too, never beyond its caller.
    const declared = async (id: ConversationId) =>
        (await (await app.conversation(id)).agent(context)).tools.map(({ name }) => name);
    const self = await spawn(coord, "me", "self");

    assert.ok((await declared(self)).includes("request_capability"), "self worker keeps it");
    assert.equal((await app.toolPolicies.allows(self, context))("request_capability"), true);
    await app.toolPolicies.save(owner(app), coord, { tools: ["read", "ask", "team"] });

    const narrow = await spawn(coord, "me2", "self");

    assert.ok(!(await declared(narrow)).includes("request_capability"), "not widened");
    assert.equal((await app.toolPolicies.allows(narrow, context))("request_capability"), false);
});

/** A linked worker's question shows on its lead and resumes it; the main bot's approvals list it where it runs. */
async function assertLinkedQuestion(lead: ConversationId, start: object) {
    await teamCall(lead, start);
    const question = () => app.approvals.all().find((each) => each.tool === "ask");

    await until(() => question() !== undefined, "the linked worker's question");
    const asker = question()!.conversationId;
    const listed = app.sessionTools
        .approvals(app.sessionTools.mainBotSession()!)
        .filter((each) => each.id === question()!.id);

    assert.equal(question()!.bubbleTo, lead);
    assert.deepEqual(
        listed.map((each) => each.session),
        [Number(asker)],
    );
    assert.equal(
        await app.answerApproval(question()!.id, true, owner(app), false, { q1: "SQLite" }),
        true,
    );
    await until(
        async () =>
            /Store: SQLite/.test(
                JSON.stringify(await (await app.conversation(asker)).context(context)),
            ),
        "the worker resumed with the answer",
    );
}

test("a linked team worker asks as its lead's worker: one Needs you row on the lead, this task only, never the lead's bot", async () => {
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    await sync("wp-linked", "tools: [read, ask]");
    const lead = await sync("wp-team-lead", "tools: [read, team]\ndelegates: [wp-linked]");
    const ask = { kind: "tool", name: "grep", reason: "Search for this task" };
    const search = { pattern: "needle-linked-scope", path: work };
    const start = {
        action: "start",
        mode: "session",
        agent: "wp-linked",
        title: "Linked asker",
        message: `WORKER_CHAIN request_capability ${JSON.stringify(ask)} THEN grep ${JSON.stringify(search)}`,
    };

    writeFileSync(join(work, "linked-scope.txt"), "needle-linked-scope\n");
    await app.commands.submit(lead, owner(app), {
        text: `call team ${JSON.stringify(start)}`,
        requestId: crypto.randomUUID(),
    });
    const card = () => app.approvals.all().find((each) => each.tool === "request_capability");

    await until(() => card() !== undefined, "the linked worker's card");
    const worker = card()!.conversationId;
    const row = (id: ConversationId) => app.sessions(owner(app)).find((s) => s.id === Number(id));

    assert.equal(app.sessionMeta(worker)?.linkedFrom?.id, Number(lead));
    assert.equal(card()!.bubbleTo, lead);
    assert.match(card()!.subject, /A worker of wp-team-lead/);
    assert.deepEqual(
        card()!.form!.fields[0]!.choices.map((each) => each.label),
        ["For this task", "Reject"],
        "no permanent or turn grant on the lead's bot",
    );
    assert.equal(row(lead)?.approval?.count, 1, "the owner sees it once, on the lead");
    assert.equal(
        row(lead)?.approval?.conversationId,
        Number(worker),
        "it still runs in the worker",
    );
    assert.equal(row(worker)?.waiting, false);
    assert.equal(
        await app.answerApproval(card()!.id, true, owner(app), false, {
            decision: "For this task",
        }),
        true,
    );
    await until(
        async () =>
            /linked-scope\.txt/.test(
                JSON.stringify(await (await app.conversation(worker)).context(context)),
            ),
        "grep ran with the task's grant",
    );
    await until(() => !app.isBusy(worker), "the worker's task ended");
    assert.equal((await app.toolPolicies.allows(lead, context))("grep"), false);
    assert.equal((await app.toolPolicies.allows(worker, context))("grep"), false);

    await assertLinkedQuestion(lead, { ...start, title: "Linked question", message: "WORKER_ASK" });

    // A message its lead did not send (here the owner's own) gets no grant at all.
    const { submissionId } = await app.commands.submit(worker, owner(app), {
        text: `call request_capability ${JSON.stringify(ask)}`,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    assert.equal(card(), undefined);
    assert.match(
        JSON.stringify(await (await app.conversation(worker)).context(context)),
        /Only work your lead sent through team can get a grant/,
    );
});

test("a linked worker's task grant stays its own: a quick helper it starts never inherits it", async () => {
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    await sync("wp-grant-worker", "tools: [read, team]");
    const lead = await sync(
        "wp-grant-lead",
        "tools: [read, bash, team]\ndelegates: [wp-grant-worker]",
    );
    const ask = { kind: "tool", name: "bash", reason: "Build for this task" };
    const helper = { action: "start", message: "Check one file" };

    await app.commands.submit(lead, owner(app), {
        text: `call team ${JSON.stringify({
            action: "start",
            mode: "session",
            agent: "wp-grant-worker",
            title: "Granted worker",
            message: `WORKER_CHAIN request_capability ${JSON.stringify(ask)} THEN team ${JSON.stringify(helper)}`,
        })}`,
        requestId: crypto.randomUUID(),
    });
    const card = () => app.approvals.all().find((each) => each.tool === "request_capability");

    await until(() => card() !== undefined, "the linked worker's card");
    const worker = card()!.conversationId;

    await app.answerApproval(card()!.id, true, owner(app), false, { decision: "For this task" });
    const quick = async () =>
        Object.values((await app.harness.snapshot(SubagentsDoc, worker, context))?.agents ?? {})[0];

    await until(async () => (await quick()) !== undefined, "the worker's quick helper");
    const child = (await quick())!.conversationId;

    assert.equal((await app.toolPolicies.allows(child, context))("bash"), false);
    await until(() => !app.isBusy(worker) && !app.isBusy(child), "the task ended");
    assert.equal((await app.toolPolicies.allows(child, context))("bash"), false);
    assert.equal((await app.toolPolicies.allows(worker, context))("bash"), false);
});

test("a self team session keeps its lead's request_capability, asks as its worker, and a fork still does not", async () => {
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    const lead = await sync("wp-self-lead", "tools: [read, team, request_capability]");
    const narrow = await sync("wp-self-narrow", "tools: [read, team]");
    const ask = { kind: "tool", name: "grep", reason: "Search for this task" };
    const search = { pattern: "needle-self-scope", path: work };
    const start = { action: "start", mode: "session", agent: "self", title: "Self asker" };
    const workerOf = (id: ConversationId) =>
        Number(
            Object.entries(app.sessionCatalogue()).find(
                ([, meta]) => meta.linkedFrom?.id === Number(id),
            )![0],
        ) as unknown as ConversationId;

    writeFileSync(join(work, "self-scope.txt"), "needle-self-scope\n");
    await teamCall(narrow, { ...start, message: "hi" });
    const plain = workerOf(narrow);

    assert.equal((await app.toolPolicies.allows(plain, context))("request_capability"), false);

    await app.commands.submit(lead, owner(app), {
        text: `call team ${JSON.stringify({
            ...start,
            message: `WORKER_CHAIN request_capability ${JSON.stringify(ask)} THEN grep ${JSON.stringify(search)}`,
        })}`,
        requestId: crypto.randomUUID(),
    });
    const card = () => app.approvals.all().find((each) => each.tool === "request_capability");

    await until(() => card() !== undefined, "the self worker's card");
    const worker = card()!.conversationId;

    assert.equal(worker, workerOf(lead));
    assert.equal(card()!.bubbleTo, lead);
    assert.deepEqual(
        card()!.form!.fields[0]!.choices.map((each) => each.label),
        ["For this task", "Reject"],
        "no permanent or turn grant on the lead's bot",
    );
    await app.answerApproval(card()!.id, true, owner(app), false, { decision: "For this task" });
    await until(
        async () =>
            /self-scope\.txt/.test(
                JSON.stringify(await (await app.conversation(worker)).context(context)),
            ),
        "grep ran with the task's grant",
    );
    await until(() => !app.isBusy(worker), "the worker's task ended");
    assert.equal((await app.toolPolicies.allows(lead, context))("grep"), false);
    assert.equal((await app.toolPolicies.allows(worker, context))("grep"), false);

    // A manual fork of the worker is no team worker: it still loses request_capability.
    const reply = (await app.transcripts.allEntries(worker, true)).findLast(
        (entry) => entry.kind === "assistant",
    )!;
    const { id: fork } = await app.commands.fork(worker, owner(app), { entryId: reply.id });

    assert.equal((await app.toolPolicies.allows(fork, context))("request_capability"), false);
});

/** The owner's message in `id`, run to its end; the last `team` result there. */
async function teamCall(id: ConversationId, args: object) {
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: `call team ${JSON.stringify(args)}`,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);

    return (await app.transcripts.allEntries(id, true)).findLast(
        (entry) => entry.kind === "toolResult" && entry.name === "team",
    ) as { text: string; isError: boolean };
}

/** Two siblings' question and answer, through their own `team` tools. */
async function askAndReply(research: ConversationId, build: ConversationId, buildHere: string) {
    const asked = await teamCall(research, {
        action: "ask",
        to: buildHere,
        message: "Which port?",
    });

    assert.equal(asked.isError, false, asked.text);
    const askId = /ask-[\w-]+/.exec(asked.text)![0];

    await until(
        async () =>
            JSON.stringify(await (await app.conversation(build)).context(context)).includes(askId),
        "the question reached the sibling",
    );
    const replied = await teamCall(build, {
        action: "reply",
        id: askId,
        to: await app.linkedSessions.addressOf(build, research),
        message: "Port 8080.",
    });

    assert.equal(replied.isError, false, replied.text);
    await until(
        async () =>
            JSON.stringify(await (await app.conversation(research)).context(context)).includes(
                "Port 8080.",
            ),
        "the reply reached the asker",
    );
}

/**
 * Peer-only workers message their team only: they never start work, quick or session. A worker whose own profile
 * grants team (here an old `subagent` grant, upgraded as it is read) starts quick workers, never sessions.
 */
async function assertPeerOnly(research: ConversationId, build: ConversationId, buildHere: string) {
    for (const verb of [
        { action: "start", mode: "quick", message: "spawn" },
        { action: "start", message: "spawn" },
        { action: "start", mode: "session", message: "spawn" },
        { action: "stop", to: buildHere },
        { action: "accept", to: buildHere },
        { action: "status", to: buildHere },
    ] as const) {
        const refused = await teamCall(research, verb);

        assert.equal(refused.isError, true, `${verb.action} refused`);
        assert.match(refused.text, /only to message its team/, refused.text);
    }

    const session = await teamCall(build, { action: "start", mode: "session", message: "spawn" });

    assert.equal(session.isError, true, session.text);
    assert.match(session.text, /cannot start sessions/, session.text);
    const quick = await teamCall(build, { action: "start", message: "Check one file" });

    assert.equal(quick.isError, false, quick.text);
}

test("named session siblings without team message each other through team, and only that", async () => {
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    // Its profile lists team, but its start asked for read only: team is still for messaging only.
    await sync("wp-sib-research", "tools: [read, team]");
    // A profile from before team ran quick workers: its subagent grant now reads as team.
    await sync("wp-sib-build", "tools: [read, subagent]");
    const lead = await sync(
        "wp-sib-lead",
        "tools: [read, team]\ndelegates: [wp-sib-research, wp-sib-build]",
    );

    for (const agent of ["wp-sib-research", "wp-sib-build"]) {
        await teamCall(lead, {
            action: "start",
            mode: "session",
            agent,
            title: agent,
            message: "hi",
            ...(agent === "wp-sib-research" ? { tools: ["read"] } : {}),
        });
    }

    const [research, build] = Object.entries(app.sessionCatalogue())
        .filter(([, meta]) => meta.linkedFrom?.id === Number(lead))
        .map(([id]) => Number(id) as unknown as ConversationId);

    await until(() => !app.isBusy(research!) && !app.isBusy(build!), "both siblings idle");
    const buildHere = await app.linkedSessions.addressOf(research!, build!);

    await askAndReply(research!, build!, buildHere);

    // The lead's own address for a sibling, copied into a brief, still reaches it.
    const leadsAddress = await app.linkedSessions.addressOf(lead, build!);
    const copied = await teamCall(research!, { action: "send", to: leadsAddress, message: "FYI" });

    assert.equal(copied.isError, false, copied.text);
    const byTitle = await teamCall(research!, {
        action: "send",
        to: "WP-SIB-BUILD",
        message: "Hi",
    });

    assert.equal(byTitle.isError, false, byTitle.text);
    const unknown = await teamCall(research!, { action: "send", to: "session-nope", message: "x" });

    assert.equal(unknown.isError, true);
    assert.ok(unknown.text.includes(buildHere), unknown.text);

    await assertPeerOnly(research!, build!, buildHere);
});

test("a named worker started with no tools gets no MCP either, before and after a restart", async (t) => {
    const enable = () => t.mock.method(app.mcp, "isEnabled", () => true);

    enable();
    await catalog(true, "none");
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    await sync("wp-none-target", "tools: [read, grep]\nmcp: [hub]");
    const lead = await sync(
        "wp-none-lead",
        "tools: [read, team]\ndelegates: [wp-none-target]\nmcp: [hub:caller_read]",
    );

    const start = async (extra: object) => {
        const result = await teamCall(lead, {
            action: "start",
            agent: "wp-none-target",
            message: "hello",
            ...extra,
        });

        assert.equal(result.isError, false, result.text);
    };

    const quick = async (name: string, extra: object = {}) => {
        await start({ mode: "quick", name, ...extra });

        return (await app.harness.snapshot(SubagentsDoc, lead, context))!.agents[name]!
            .conversationId;
    };

    const none = await quick("none", { tools: [] });
    const full = await quick("full");

    await start({ mode: "session", title: "wp-none-session", tools: [] });
    const session = Object.entries(app.sessionCatalogue())
        .filter(([, meta]) => meta.linkedFrom?.id === Number(lead))
        .map(([id]) => Number(id) as unknown as ConversationId)[0]!;
    const names = ["caller_read", "note_read", "vault_list"].map(mcp);
    const declared = async (id: ConversationId) =>
        (await (await app.conversation(id)).agent(context)).tools.map(({ name }) => name);

    const assertNoMcp = async (id: ConversationId) => {
        const allows = await app.toolPolicies.allows(id, context);

        assert.deepEqual(
            (await declared(id)).filter((name) => name.startsWith("mcp__")),
            [],
        );

        for (const name of names) {
            assert.equal(allows(name), false, `${name} allowed`);
        }

        assert.ok(await app.toolPolicies.check(id, mcp("caller_read"), context), "refused");
    };

    await until(() => !app.isBusy(session), "the session worker idle");

    for (const id of [none, session]) {
        await assertNoMcp(id);
    }

    // Asked for no tools, a session worker still messages its team.
    assert.equal((await app.toolPolicies.allows(session, context))("team"), true);
    // The same target without `tools: []` inherits the caller's MCP and borrows its read-only grants.
    assert.equal((await app.toolPolicies.allows(full, context))(mcp("caller_read")), true);
    assert.ok((await declared(full)).includes(mcp("note_read")));

    await app.close();
    app = await openApp(model, undefined, undefined, { mainBot: true });
    enable();
    await app.mcp.syncExtensions();

    for (const id of [none, session]) {
        await assertNoMcp(id);
    }

    assert.equal((await app.toolPolicies.allows(full, context))(mcp("caller_read")), true);
});
