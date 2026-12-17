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
    if (text.includes("WORKER_ASK") && !text.startsWith("spawn ")) {
        return askStep();
    }

    const call = /^call (\w+) (\{.*\})$/s.exec(text);
    const send = /^send (\S+) (.*)$/s.exec(text);

    if (call === null && send === null) {
        return undefined;
    }

    const [name, args] =
        call === null
            ? ["subagent", { action: "send", name: send![1]!, message: send![2]!, followUp: true }]
            : [call[1]!, JSON.parse(call[2]!)];

    return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
}

const app = await openApp(
    scriptedModel((request) => {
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
                      fauxToolCall("subagent", {
                          action: "spawn",
                          name: spawn[1]!,
                          agent: spawn[2]!,
                          message: spawn[3] ?? "hello",
                      }),
                  ],
                  { stopReason: "toolUse" },
              );
    }),
    undefined,
    undefined,
    { mainBot: true },
);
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
            `tools: [read, bash, subagent, antigravity, memory]\ndelegates: [${delegates}]\nmcp: [hub:caller_read]`,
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
        "tools: [read, subagent]\ndelegates: [wp-builder]\nmcp: [hub:caller_read]",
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
        "tools: [read, write, edit, bash, subagent]\ndelegates: [wp-review-tpl, wp-scout-tpl]",
    );
    const reviewer = await spawn(coord, "rv", "wp-review-tpl");
    const scout = await spawn(coord, "sc", "wp-scout-tpl");
    const forbidden = (id: ConversationId, names: string[]) =>
        app.toolPolicies.excludedFromGrants(id, names);

    // The Review template excludes edits; a system tool is never a worker's; Scout's missing shell may be asked for.
    assert.deepEqual(await forbidden(reviewer, ["write", "edit", "bot_intercom", "grep"]), [
        "write",
        "edit",
        "bot_intercom",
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
        { tools: ["read", "subagent"], mcp: ["hub:search_text"], delegates: ["wp-builder"] },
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
        "tools: [read, subagent]\ndelegates: [wp-builder]\nmcp: [hub:caller_read]",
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
        { tools: ["read", "ask", "subagent", "request_capability"], delegates: ["wp-asker"] },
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
    await app.toolPolicies.save(owner(app), coord, { tools: ["read", "ask", "subagent"] });

    const narrow = await spawn(coord, "me2", "self");

    assert.ok(!(await declared(narrow)).includes("request_capability"), "not widened");
    assert.equal((await app.toolPolicies.allows(narrow, context))("request_capability"), false);
});
