// JIT capability requests (`request_capability`): owner-only approval card, same-turn activation,
// crash-safe 1-turn auto-revert, 3rd-use Pin promotion, MCP read/write warnings, privileged caps,
// skills, and delegation bubbling to the parent conversation.
import {
    type App,
    cleanUp,
    context,
    home,
    lastText,
    modelTexts,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PromptInput } from "@earendil-works/pi-durable";

import { AgentDoc } from "@earendil-works/pi-durable";
import {
    BotPoliciesDoc,
    CapTempCountsDoc,
    WorkGrantsDoc,
    McpCatalogDoc,
    McpServersDoc,
} from "../../../src/server/storage/docs.ts";
import {
    agentFilePolicy,
    agentFrontmatter,
} from "../../../src/server/nadi/agent-files/agent-files.ts";
import { agentFileRevision } from "../../../src/server/nadi/agent-files/agent-file-edit.ts";
import { DelegationsDoc } from "../../../src/server/nadi/bots/coordination/delegations.ts";
import { createMcpToolName } from "@earendil-works/pi-mcp";
import type { ResolvedCapabilityGrant } from "../../../src/server/nadi/tools/capability-request.ts";

process.env.NOID_DOCKER = "false";

/**
 * Supports:
 * - "call TOOL {json}" -> calls TOOL, then replies "tool: <result>"
 * - "chain TOOL1 {json1} THEN TOOL2 {json2}" -> calls TOOL1, then on its toolResult calls TOOL2 in the SAME turn!
 */
const pendingChain = new Map<string, { tool: string; args: Parameters<typeof fauxToolCall>[1] }>();

/** Runs inside the turn a task grant was just given in, while that task is live. */
let probe: (() => Promise<string>) | undefined;
/** What the nested-result wake searches for with its task grant. */
let nestSearch: { pattern: string; path: string } | undefined;

/** The steps of the task-grant probes, nested hand-offs and Group hand-offs. */
async function nestedStep(role: string, text: string) {
    if (role === "toolResult") {
        return resultStep(text);
    }

    return role === "user" ? userStep(text) : undefined;
}

async function resultStep(text: string) {
    if (text.startsWith("Granted for this task") && probe) {
        const run = probe;

        probe = undefined;

        return fauxAssistantMessage([fauxText(await run())]);
    }

    // The nested child: asks once, and answers with a marker once declined.
    return text.startsWith("Owner declined capability request for tool find")
        ? fauxAssistantMessage([fauxText("child-done NEST_RESULT")])
        : undefined;
}

function userStep(text: string) {
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
        fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
    const group = /GROUP_DELEGATE (\{[^{}]*\})/.exec(text);

    if (text.includes("NEST_RESULT") && nestSearch !== undefined) {
        return call("grep", nestSearch);
    }

    if (group !== null) {
        return call("bot_delegate", JSON.parse(group[1]!));
    }

    if (text.includes("GROUP_ONWARD")) {
        return call("bot_delegate", {
            profile: "Group Child",
            chat: "new",
            brief: "CHILD_ASK",
            reason: "Nested",
        });
    }

    return text.includes("CHILD_ASK") && !text.includes("DELEGATE_CHAIN")
        ? call("request_capability", { kind: "tool", name: "find", reason: "Child step" })
        : undefined;
}

const route: FauxResponseStep = async (request) => {
    const { role, text } = lastText(request as never);

    const nested = await nestedStep(role, text);

    if (nested !== undefined) {
        return nested;
    }

    if (role === "toolResult") {
        // A task grant's chain is its own: other chats' results never take it.
        const key = text.startsWith("Granted for this task") ? "task" : "next";
        const follow = pendingChain.get(key);

        if (follow !== undefined) {
            pendingChain.delete(key);

            return fauxAssistantMessage([fauxToolCall(follow.tool, follow.args)], {
                stopReason: "toolUse",
            });
        }

        return fauxAssistantMessage([fauxText(`tool: ${text}`)]);
    }

    const chainMatch = /^chain (\w+) (\{.*\}) THEN (\w+) (\{.*\})$/s.exec(text);

    if (chainMatch !== null) {
        pendingChain.set("next", { tool: chainMatch[3]!, args: JSON.parse(chainMatch[4]!) });

        return fauxAssistantMessage([fauxToolCall(chainMatch[1]!, JSON.parse(chainMatch[2]!))], {
            stopReason: "toolUse",
        });
    }

    const callMatch = /^call (\w+) (.*)$/s.exec(text);

    if (callMatch !== null) {
        return fauxAssistantMessage([fauxToolCall(callMatch[1]!, JSON.parse(callMatch[2]!))], {
            stopReason: "toolUse",
        });
    }

    // Delegated brief "DELEGATE_CHAIN tool1 {json1} THEN tool2 {json2}": the second call follows the first's result.
    const delegChain = /DELEGATE_CHAIN (\w+) (\{.*?\}) THEN (\w+) (\{.*\})/s.exec(text);

    if (delegChain !== null) {
        pendingChain.set("task", { tool: delegChain[3]!, args: JSON.parse(delegChain[4]!) });

        return fauxAssistantMessage([fauxToolCall(delegChain[1]!, JSON.parse(delegChain[2]!))], {
            stopReason: "toolUse",
        });
    }

    // Delegated brief containing "DELEGATE_CALL tool {json}"
    const delegMatch = /DELEGATE_CALL (\w+) (\{.*\})/s.exec(text);

    if (delegMatch !== null) {
        return fauxAssistantMessage([fauxToolCall(delegMatch[1]!, JSON.parse(delegMatch[2]!))], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText("ok")]);
};

let app: App;

before(async () => {
    const skillDir = join(home, ".agents", "skills", "jit-test-skill");

    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
        join(skillDir, "SKILL.md"),
        "---\nname: jit-test-skill\ndescription: JIT test skill\n---\nInstructions.\n",
    );
    app = await openApp(scriptedModel(route), join(root, "jit-cap"), undefined, { mainBot: true });
    const main = app.bots.list().find((each) => each.bot.main)!.conversationId;

    await app.commands.configure(main, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
});

after(async () => {
    await app.close();
    cleanUp();
});

async function configureFaux(id: ConversationId) {
    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
}

async function send(id: ConversationId, text: string) {
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
}

async function lastReply(id: ConversationId) {
    return (await modelTexts(app, id)).at(-1) ?? "";
}

test("request_capability: This turn only activates same-turn tool, enforces unscoped owner, and auto-reverts after turn", async () => {
    const me = owner(app);
    const { id } = await app.bots.create(
        me,
        { name: "Reader Bot", role: "Reads files", kind: "host", folder: work },
        undefined,
        { tools: ["read", "request_capability"] },
    );

    await configureFaux(id);
    await app.toolPolicies.save(me, id, {
        skills: { mode: "allow", skills: [], preloadSkills: [] },
    });

    assert.equal((await app.toolPolicies.allows(id, context))("write"), false);

    const outFile = join(work, "jit-written.txt");
    const prompt = `chain request_capability ${JSON.stringify({
        kind: "tool",
        name: "write",
        reason: "Need to save summary file",
    })} THEN write ${JSON.stringify({ path: outFile, content: "hello-jit" })}`;

    const turn = send(id, prompt);

    await until(
        () => app.approvals.forConversation(id).some((a) => a.tool === "request_capability"),
        "JIT card shown",
    );
    const card = app.approvals.forConversation(id).find((a) => a.tool === "request_capability")!;

    assert.equal(card.ownerOnly, true);
    // Scoped owner must be rejected on ownerOnly JIT cards.
    await assert.rejects(
        () =>
            app.answerApproval(card.id, true, { ...me, sessions: [String(id)] }, false, {
                decision: "This turn only",
            }),
        { status: 403 },
    );
    assert.equal(
        await app.answerApproval(card.id, true, me, false, { decision: "This turn only" }),
        true,
    );
    await turn;

    // File was written in the SAME turn!
    const replyText = await lastReply(id);

    assert.equal(
        existsSync(outFile),
        true,
        `expected file written in same turn; reply=${replyText}`,
    );
    assert.equal(readFileSync(outFile, "utf8"), "hello-jit");

    // Ephemeral grant auto-reverts once the turn ends.
    await until(
        async () => !(await app.toolPolicies.allows(id, context))("write"),
        "auto-reverted",
    );
    assert.equal((await app.toolPolicies.allows(id, context))("write"), false);
});

test("request_capability: a Bot mail grant brings a working bot_delegate that reaches only the bot's list", async () => {
    const me = owner(app);
    const made = async (name: string, more: object = {}) =>
        (
            await app.bots.create(
                me,
                { name, role: "Mail", kind: "host", folder: work },
                undefined,
                {
                    tools: ["read", "request_capability"],
                    ...more,
                },
            )
        ).id;

    await made("Mail Listed");
    await made("Mail Unlisted");
    const id = await made("Mail Asker", { delegates: ["mail listed"], system: { mail: false } });

    await configureFaux(id);
    const ask = { kind: "system", name: "mail", reason: "Reach my team" };
    const turn = send(
        id,
        `chain request_capability ${JSON.stringify(ask)} THEN bot_delegate {"action":"list"}`,
    );

    await until(() => app.approvals.forConversation(id).length > 0, "mail card");
    const card = app.approvals.forConversation(id)[0]!;

    assert.match(card.form!.text ?? "", /bot_delegate/);
    await app.answerApproval(card.id, true, me, false, { decision: "This turn only" });
    await turn;
    const reply = await lastReply(id);

    assert.match(reply, /Bots:[\s\S]*Mail Listed/);
    assert.doesNotMatch(reply, /Mail Unlisted|is off in this bot's tool list/);
});

test("request_capability: 3rd temporary request highlights Pin to <Bot> (used 3×) and persists permanently", async () => {
    const me = owner(app);
    const { id, bot } = await app.bots.create(
        me,
        { name: "Pin Bot", role: "Tests 3x pin", kind: "host", folder: work },
        undefined,
        { tools: ["read", "request_capability"] },
    );

    await configureFaux(id);
    await app.toolPolicies.save(me, id, {
        skills: { mode: "allow", skills: [], preloadSkills: [] },
    });

    // 1st and 2nd temporary grants.
    for (let attempt = 1; attempt <= 2; attempt++) {
        const turn = send(
            id,
            `call request_capability ${JSON.stringify({
                kind: "tool",
                name: "edit",
                reason: `Temp edit #${attempt}`,
            })}`,
        );

        await until(
            () => app.approvals.forConversation(id).some((a) => a.tool === "request_capability"),
            `temp card ${attempt}`,
        );
        const card = app.approvals.forConversation(id)[0]!;
        const labels = card.form!.fields[0]!.choices.map((c) => c.label);

        assert.equal(labels[0], "Grant to Pin Bot");
        await app.answerApproval(card.id, true, me, false, { decision: "This turn only" });
        await turn;
    }

    // 3rd request highlights "Pin to Pin Bot (used 3×)".
    const third = send(
        id,
        `call request_capability ${JSON.stringify({
            kind: "tool",
            name: "edit",
            reason: "Third edit",
        })}`,
    );

    await until(
        () => app.approvals.forConversation(id).some((a) => a.tool === "request_capability"),
        "3rd card",
    );
    const thirdCard = app.approvals.forConversation(id)[0]!;
    const thirdLabels = thirdCard.form!.fields[0]!.choices.map((c) => c.label);

    assert.equal(thirdLabels[0], "Pin to Pin Bot (used 3×)");
    await app.answerApproval(thirdCard.id, true, me, false, {
        decision: "Pin to Pin Bot (used 3×)",
    });
    await third;

    // Now permanently granted and temp count cleared.
    assert.equal((await app.toolPolicies.allows(id, context))("edit"), true);
    const counts = (await app.harness.snapshot(CapTempCountsDoc, context))?.counts ?? {};

    assert.equal(counts[`${bot.id}::tool:edit`], undefined);
});

test("request_capability: MCP read vs write warning, privileged system cap warning, host desktop refusal & skill grant", async (t) => {
    const me = owner(app);

    t.mock.method(app.mcp, "isEnabled", () => true);
    await app.harness.commit(async (tx) => {
        const servers = await tx.doc(McpServersDoc);
        const catalog = await tx.doc(McpCatalogDoc);

        servers.servers = [
            {
                name: "acme-mcphub",
                url: "https://hub.example/mcp",
                enabled: true,
                timeout: 30,
                generation: 1,
                exposure: "direct",
            },
        ];
        catalog.entries = [
            {
                generation: 1,
                discovery: { state: "discovered", checkedAt: Date.now(), toolCount: 4 },
                tools: [
                    {
                        name: "brain-vault-note_read",
                        description: "Read",
                        inputSchema: { type: "object" },
                        digest: "r1",
                    },
                    {
                        name: "brain-vault-note_create",
                        description: "Create",
                        inputSchema: { type: "object" },
                        digest: "w1",
                    },
                    {
                        name: "samsk-samsk_search",
                        description: "Search",
                        inputSchema: { type: "object" },
                        digest: "r2",
                    },
                    {
                        name: "samsk-samsk_add",
                        description: "Add",
                        inputSchema: { type: "object" },
                        digest: "w2",
                    },
                ],
            },
        ];
    }, context);
    await app.mcp.syncExtensions();

    const { id, bot } = await app.bots.create(
        me,
        { name: "Scoped Specialist", role: "Specialist", kind: "host", folder: work },
        undefined,
        {
            tools: ["read", "request_capability"],
            skills: [],
            system: {
                mail: false,
                chatSearch: false,
                botSettings: false,
                sessionTools: false,
                desktop: false,
            },
        },
    );

    await configureFaux(id);
    await app.toolPolicies.save(me, id, {
        skills: { mode: "allow", skills: [], preloadSkills: [] },
    });

    // 1. Desktop refused cleanly on Host bot without popping a card.
    await send(
        id,
        `call request_capability ${JSON.stringify({
            kind: "system",
            name: "desktop",
            reason: "Want desktop",
        })}`,
    );
    assert.match(await lastReply(id), /Computer bots/);

    // 2. Privileged sessionTools shows warning and Reject leaves it off.
    const privTurn = send(
        id,
        `call request_capability ${JSON.stringify({
            kind: "system",
            name: "sessionTools",
            reason: "Inspect sessions",
        })}`,
    );

    await until(() => app.approvals.forConversation(id).length > 0, "priv card");
    const privCard = app.approvals.forConversation(id)[0]!;

    assert.match(privCard.form!.text ?? "", /PRIVILEGED CAPABILITY/);
    // A grant of Session tools never brings session dispatch to a bot other than the main one.
    assert.match(privCard.form!.text ?? "", /sessions, session_read, session_follow/);
    assert.doesNotMatch(privCard.form!.text ?? "", /session_start|session_send/);
    await app.answerApproval(privCard.id, true, me, false, { decision: "Reject" });
    await privTurn;
    assert.equal((await app.toolPolicies.allows(id, context))("sessions"), false);

    // 3. MCP full mode shows WRITE ACCESS warning; permanent grant persists to policy.
    const mcpTurn = send(
        id,
        `call request_capability ${JSON.stringify({
            kind: "mcp",
            name: "brain-vault",
            mode: "full",
            reason: "Create note",
        })}`,
    );

    await until(() => app.approvals.forConversation(id).length > 0, "mcp card");
    const mcpCard = app.approvals.forConversation(id)[0]!;

    assert.match(mcpCard.form!.text ?? "", /WRITE ACCESS/);
    await app.answerApproval(mcpCard.id, true, me, false, {
        decision: "Grant to Scoped Specialist",
    });
    await mcpTurn;
    const pol = (await app.harness.snapshot(BotPoliciesDoc, context))?.bots[bot.id];

    assert.deepEqual(pol?.override?.mcp, [
        "acme-mcphub:brain-vault-note_create",
        "acme-mcphub:brain-vault-note_read",
    ]);

    // 4. Skill permanent grant unlocks jit-test-skill.
    const skillTurn = send(
        id,
        `call request_capability ${JSON.stringify({
            kind: "skill",
            name: "jit-test-skill",
            reason: "Follow skill instructions",
        })}`,
    );

    await until(() => app.approvals.forConversation(id).length > 0, "skill card");
    const skillCard = app.approvals.forConversation(id)[0]!;

    await app.answerApproval(skillCard.id, true, me, false, {
        decision: "Grant to Scoped Specialist",
    });
    await skillTurn;
    assert.deepEqual(await app.toolPolicies.selectedSkills(id, context), ["jit-test-skill"]);
});

test("request_capability: a permanent Session tools grant reads sessions; dispatch stays the main bot's", async () => {
    const me = owner(app);
    const { id } = await app.bots.create(
        me,
        { name: "Session Reader", role: "Reader", kind: "host", folder: work },
        undefined,
        { tools: ["read", "request_capability"], system: { sessionTools: false } },
    );
    const reads = async () =>
        ["sessions", "session_read", "session_start", "session_send"].map(
            await app.toolPolicies.allows(id, context),
        );

    await configureFaux(id);
    const turn = send(
        id,
        `call request_capability ${JSON.stringify({ kind: "system", name: "sessionTools", reason: "Read" })}`,
    );

    await until(() => app.approvals.forConversation(id).length > 0, "session tools card");
    const card = app.approvals.forConversation(id)[0]!;

    assert.match(card.form!.text ?? "", /Starting and messaging sessions stay with the main bot/);
    await app.answerApproval(card.id, true, me, false, { decision: "Grant to Session Reader" });
    await turn;
    assert.deepEqual(await reads(), [true, true, false, false]);
    // A later turn, with the grant stored, still has no dispatch.
    await send(id, "call session_start {}");
    assert.deepEqual(await reads(), [true, true, false, false]);
    assert.doesNotMatch(await lastReply(id), /Started/);
});

test("request_capability: delegated bot bubbles approval card to parent conversation", async () => {
    const me = owner(app);
    const om = app.bots.list().find((each) => each.bot.main === true)!;
    const { id: workerId } = await app.bots.create(
        me,
        { name: "Worker Bot", role: "Delegated worker", kind: "host", folder: work },
        undefined,
        { tools: ["read", "request_capability"] },
    );

    await configureFaux(workerId);

    // Om (main bot) delegates to Worker Bot.
    const delegCall = send(
        om.conversationId,
        `call bot_delegate ${JSON.stringify({
            profile: "Worker Bot",
            chat: "new",
            brief: `DELEGATE_CALL request_capability ${JSON.stringify({
                kind: "tool",
                name: "grep",
                reason: "Search files for delegated report",
            })}`,
            reason: "Run delegated search",
        })}`,
    );

    // Wait for Worker's request_capability card to bubble up to Om's conversation!
    await until(
        () =>
            app.approvals
                .forConversation(om.conversationId)
                .some((a) => a.tool === "request_capability"),
        "bubbled JIT card visible on parent Om conversation",
    );
    const bubbled = app.approvals
        .forConversation(om.conversationId)
        .find((a) => a.tool === "request_capability")!;

    assert.equal(bubbled.bubbleTo, om.conversationId);
    assert.notEqual(bubbled.conversationId, om.conversationId);
    assert.match(bubbled.form!.text ?? "", /Worker Bot \(delegated by Om\)/);

    // Scoped owner seeing only parent cannot reject a bubbled worker card.
    assert.equal(
        await app.answerApproval(
            bubbled.id,
            false,
            { ...me, sessions: [String(om.conversationId)] },
            false,
        ),
        false,
    );

    // Unscoped owner permanently grants from parent on a delegated `chat: "new"` worker (verifies anchorId resolution!).
    assert.equal(
        await app.answerApproval(bubbled.id, true, me, false, {
            decision: "Grant to Worker Bot",
        }),
        true,
    );
    await delegCall;
    assert.equal((await app.toolPolicies.allows(workerId, context))("grep"), true);
});

test("request_capability: For this task serves its own hand-off from the owner's chat, then ends with it", async () => {
    const me = owner(app);
    const om = app.bots.list().find((each) => each.bot.main === true)!;
    const { id: botChat } = await app.bots.create(
        me,
        { name: "Task Bot", role: "Delegated task worker", kind: "host", folder: work },
        undefined,
        { tools: ["read", "request_capability"] },
    );

    await configureFaux(botChat);
    writeFileSync(join(work, "task-scope.txt"), "needle-task-scope\n");

    const request = { kind: "tool", name: "grep", reason: "Search for this task" };
    const search = { pattern: "needle-task-scope", path: work };
    const delegated = send(
        om.conversationId,
        `call bot_delegate ${JSON.stringify({
            profile: "Task Bot",
            chat: "new",
            brief: `DELEGATE_CHAIN request_capability ${JSON.stringify(request)} THEN grep ${JSON.stringify(search)}`,
            reason: "Run the task",
        })}`,
    );

    await until(
        () =>
            app.approvals
                .forConversation(om.conversationId)
                .some((a) => a.tool === "request_capability" && a.subject.includes("Task Bot")),
        "card shown in the owner's chat",
    );
    const card = app.approvals
        .forConversation(om.conversationId)
        .find((a) => a.tool === "request_capability" && a.subject.includes("Task Bot"))!;
    const chat = card.conversationId;

    assert.deepEqual(
        card.form!.fields[0]!.choices.map((each) => each.label),
        ["Grant to Task Bot", "This turn only", "For this task", "Reject"],
    );
    // Shown in the owner's chat, the work keeps the hand-off's authority.
    assert.notEqual((await app.turnFacts(chat, card.taskId))?.origin, "direct-owner");
    assert.equal(
        await app.answerApproval(card.id, true, me, false, { decision: "For this task" }),
        true,
    );
    await delegated;
    await until(
        async () => /task-scope\.txt/.test(await lastReply(chat)),
        "the granted tool ran in the same task",
    );

    const granted = await app.harness.snapshot(WorkGrantsDoc, chat, context);

    assert.equal(granted?.work?.kind, "delegation");
    assert.equal(granted?.beneficiary, (await app.bots.of(chat))?.id);

    // Its hand-off ended: the grant no longer counts in that chat, and is cleared with what it added.
    await until(
        async () => !(await app.toolPolicies.allows(chat, context))("grep"),
        "work grant ended with its task",
    );
    await app.toolPolicies.clearStaleWorkGrant(chat);
    assert.equal((await app.harness.snapshot(WorkGrantsDoc, chat, context))?.work, undefined);
    assert.ok(
        !JSON.stringify((await app.harness.snapshot(AgentDoc, chat, context))?.tools).includes(
            '"grep"',
        ),
    );
    assert.equal((await app.toolPolicies.allows(botChat, context))("grep"), false);
});

test("capability guidance is offered only to a bot trial with the tool exposed", async (t) => {
    const conversationId = 1001 as ConversationId;

    t.mock.method(app, "isEvalConversation", () => true);
    t.mock.method(app, "parentOf", () => assert.fail("live parent"));
    t.mock.method(app.bots, "toolOrigin", () => assert.fail("live origin"));
    const lease = t.mock.method(app, "trialEnvOptions", () => ({
        bot: { id: "trial", name: "Trial Bot", role: "Worker", kind: "computer" },
    }));
    const extension = app.capabilityRequest.extension;
    const input = {
        conversationId,
        agent: { tools: extension.tools, callable: [] },
    } as unknown as PromptInput;

    assert.match((await extension.sections![0]!.render(input, context))!, /request_capability/);
    lease.mock.mockImplementation(() => undefined);
    assert.equal(await extension.sections![0]!.render(input, context), undefined);
});

test("request_capability skill-source: batch assignment exceeding per-bot folder cap fails atomically without partial mutation", async () => {
    const me = owner(app);
    const bot = await app.bots.createWithFile(
        me,
        { name: "CappedBot", role: "Batch cap check", kind: "host", folder: work },
        { tools: ["read", "request_capability"], skills: ["jit-test-skill"] },
    );
    const id = bot.id as ConversationId;

    await configureFaux(id);

    const existingFolders = Array.from({ length: 7 }, (_, i) => {
        const dir = join(home, `cap-existing-${i + 1}`);

        mkdirSync(dir, { recursive: true });

        return `~/cap-existing-${i + 1}`;
    });

    await app.toolPolicies.save(me, id, {
        revision: agentFileRevision(readFileSync(bot.file, "utf8")),
        skillFolders: existingFolders,
    });

    const batchA = join(home, "cap-batch-a");
    const batchB = join(home, "cap-batch-b");

    mkdirSync(join(batchA, "batch-a"), { recursive: true });
    writeFileSync(
        join(batchA, "batch-a", "SKILL.md"),
        "---\nname: batch-a\ndescription: A\n---\nA\n",
    );
    mkdirSync(join(batchB, "batch-b"), { recursive: true });
    writeFileSync(
        join(batchB, "batch-b", "SKILL.md"),
        "---\nname: batch-b\ndescription: B\n---\nB\n",
    );

    const turn = send(
        id,
        `call request_capability ${JSON.stringify({
            kind: "skill-source",
            paths: [batchA, batchB],
            bots: ["CappedBot"],
            reason: "Exceed per-bot folder cap",
        })}`,
    );

    await until(() => app.approvals.forConversation(id).length > 0, "batch cap card");
    const card = app.approvals.forConversation(id)[0]!;

    await app.answerApproval(card.id, true, me, false, {
        decision: "Trust and give to CappedBot",
    });
    await turn;

    const reply = await lastReply(id);

    assert.match(reply, /Could not give them to CappedBot:.*at most 8 skill folders/);

    const policy = agentFilePolicy(agentFrontmatter(readFileSync(bot.file, "utf8")).frontmatter);

    assert.deepEqual(policy.skillFolders, existingFolders);
    assert.deepEqual(policy.toolSelection.skills, ["jit-test-skill"]);
});

test("request_capability: an unanswered task card asks again once after a restart, and its grant serves the resumed task", async () => {
    const me = owner(app);
    const om = app.bots.list().find((each) => each.bot.main === true)!;
    const { id: botChat } = await app.bots.create(
        me,
        { name: "Restart Bot", role: "Delegated task worker", kind: "host", folder: work },
        undefined,
        { tools: ["read", "request_capability"] },
    );

    await configureFaux(botChat);
    writeFileSync(join(work, "restart-scope.txt"), "needle-restart\n");

    const request = { kind: "tool", name: "grep", reason: "Search for this task" };
    const search = { pattern: "needle-restart", path: work };
    const delegated = send(
        om.conversationId,
        `call bot_delegate ${JSON.stringify({
            profile: "Restart Bot",
            chat: "new",
            brief: `DELEGATE_CHAIN request_capability ${JSON.stringify(request)} THEN grep ${JSON.stringify(search)}`,
            reason: "Run the task",
        })}`,
    ).catch(() => undefined);
    const cards = () =>
        app.approvals
            .all()
            .filter(
                (each) =>
                    each.tool === "request_capability" && each.subject.includes("Restart Bot"),
            );

    await until(() => cards().length === 1, "card shown");
    const before = cards()[0]!;

    await app.close();
    await delegated;
    app = await openApp(scriptedModel(route), join(root, "jit-cap"), undefined, { mainBot: true });
    await until(() => cards().length === 1, "the same card asked again after the restart");
    assert.equal(cards()[0]!.id, before.id, "one pending request per call and route");
    assert.equal(
        await app.answerApproval(before.id, true, me, false, { decision: "For this task" }),
        true,
    );
    await until(
        async () => /restart-scope\.txt/.test(await lastReply(before.conversationId)),
        "the resumed task used its grant",
    );
    assert.equal(cards().length, 0, "one effective answer");
});

test("request_capability: a task grant never serves a stopped task, another hand-off in its chat or a fork", async () => {
    const me = owner(app);
    const om = app.bots.list().find((each) => each.bot.main === true)!;
    const { id: botChat } = await app.bots.create(
        me,
        { name: "Scope Bot", role: "Delegated task worker", kind: "host", folder: work },
        undefined,
        { tools: ["read", "request_capability"] },
    );

    await configureFaux(botChat);
    writeFileSync(join(work, "scope-leak.txt"), "needle-leak\n");
    const request = { kind: "tool", name: "grep", reason: "Search for this task" };
    const search = { pattern: "needle-leak", path: work };
    const delegate = (chat: string, brief: string) =>
        send(
            om.conversationId,
            `call bot_delegate ${JSON.stringify({ profile: "Scope Bot", chat, brief, reason: "Run the task" })}`,
        ).catch(() => undefined);
    const cards = () =>
        app.approvals
            .all()
            .filter(
                (each) => each.tool === "request_capability" && each.subject.includes("Scope Bot"),
            );
    const leaked = async (id: ConversationId) =>
        (await app.toolPolicies.allows(id, context))("grep") ||
        /scope-leak\.txt/.test(await lastReply(id));

    // Stopped while its card waits: the answer cannot grant anything.
    const first = delegate(
        "new",
        `DELEGATE_CHAIN request_capability ${JSON.stringify(request)} THEN grep ${JSON.stringify(search)}`,
    );

    await until(() => cards().length === 1, "card shown");
    const card = cards()[0]!;
    const chat = card.conversationId;
    const [receipt] = Object.entries((await app.harness.snapshot(DelegationsDoc, context))!.items)
        .filter(([, item]) => item.route.target === chat)
        .map(([key]) => key);

    await app.bots.delegations.stopTask(me, receipt!);
    await app.answerApproval(card.id, true, me, false, { decision: "For this task" });
    await first;
    pendingChain.delete("task");
    assert.equal((await app.harness.snapshot(WorkGrantsDoc, chat, context))?.work, undefined);
    assert.equal(await leaked(chat), false);

    await staleGrantStaysUnused(
        chat,
        receipt!,
        delegate,
        leaked,
        `DELEGATE_CALL grep ${JSON.stringify(search)}`,
    );
});

/** A work grant whose task ended serves neither the next hand-off into its chat nor a fork. */
async function staleGrantStaysUnused(
    chat: ConversationId,
    receipt: string,
    delegate: (chat: string, brief: string) => Promise<unknown>,
    leaked: (id: ConversationId) => Promise<boolean>,
    brief: string,
) {
    const me = owner(app);
    const stale = { kind: "delegation" as const, receipt };
    const grep = {
        kind: "tool" as const,
        canonicalKey: "tool:grep",
        label: "grep",
        summary: "grep",
        toolName: "grep",
        agentToolNames: ["grep"],
        hasWrite: false as const,
    } satisfies ResolvedCapabilityGrant;
    // A grant left from that task (written while it still ran), as a restart would find it.
    const leave = () =>
        app.harness.commit(async (tx) => {
            const record = await tx.doc(WorkGrantsDoc, chat);

            record.work = stale;
            record.tools = ["grep"];
        }, context);

    // Admission: a task that is not what runs here gets nothing.
    assert.equal(await app.toolPolicies.applyWorkGrant(chat, stale, grep), false);
    await leave();
    assert.equal(
        (await app.toolPolicies.allows(chat, context))("grep"),
        false,
        "not its live task",
    );
    await delegate(String(chat), brief);
    await until(
        async () => (await app.harness.snapshot(WorkGrantsDoc, chat, context))?.work === undefined,
        "the next hand-off cleared the stale grant",
    );
    assert.equal(await leaked(chat), false);

    // A fork starts without it.
    await leave();
    const reply = (await app.transcripts.allEntries(chat, false)).findLast(
        ({ kind }) => kind === "assistant",
    )!;
    const { id: fork } = await app.commands.fork(chat, me, { entryId: reply.id });

    assert.equal((await app.harness.snapshot(WorkGrantsDoc, fork, context))?.work, undefined);
    assert.equal((await app.toolPolicies.allows(fork, context))("grep"), false);
}

test("request_capability: a delegated bot's explicit exclusion is forbidden, not asked for", async () => {
    const me = owner(app);
    const om = app.bots.list().find((each) => each.bot.main === true)!;
    const { id: botChat } = await app.bots.create(
        me,
        { name: "Fenced Bot", role: "Delegated task worker", kind: "host", folder: work },
        undefined,
        { tools: ["read", "request_capability"], excludeTools: ["grep"] },
    );

    await configureFaux(botChat);
    const request = { kind: "tool", name: "grep", reason: "Search for this task" };

    await send(
        om.conversationId,
        `call bot_delegate ${JSON.stringify({
            profile: "Fenced Bot",
            chat: "new",
            brief: `DELEGATE_CALL request_capability ${JSON.stringify(request)}`,
            reason: "Run the task",
        })}`,
    );

    const items = (await app.harness.snapshot(DelegationsDoc, context))!.items;
    const chat = Object.values(items).find((each) => each.route.anchor === botChat)!.route.target;

    await until(async () => /Your profile excludes grep/.test(await lastReply(chat)), "refused");
    assert.ok(!app.approvals.all().some((each) => each.subject.includes("Fenced Bot")));
    assert.deepEqual(await app.toolPolicies.excludedFromGrants(chat, ["grep", "find"]), ["grep"]);
});

/** One MCP server with one read tool, at `digest`. */
async function pinCatalog(digest: string) {
    await app.harness.commit(async (tx) => {
        (await tx.doc(McpServersDoc)).servers = [
            {
                name: "pinsrv",
                url: "https://pins.example/mcp",
                enabled: true,
                timeout: 30,
                generation: 1,
                exposure: "direct",
            },
        ];
        (await tx.doc(McpCatalogDoc)).entries = [
            {
                generation: 1,
                discovery: { state: "discovered", checkedAt: Date.now(), toolCount: 1 },
                tools: [
                    {
                        name: "pin_read",
                        description: "Read",
                        inputSchema: { type: "object" },
                        digest,
                        readOnlyHint: true,
                    },
                ],
            },
        ];
    }, context);
    await app.mcp.syncExtensions();
}

test("request_capability: a task's MCP grant holds only for the tools as the card showed them", async (t) => {
    const me = owner(app);
    const om = app.bots.list().find((each) => each.bot.main === true)!;
    const tool = createMcpToolName("pinsrv", "pin_read");

    t.mock.method(app.mcp, "isEnabled", () => true);
    await pinCatalog("p1");

    const { id: botChat } = await app.bots.create(
        me,
        { name: "Pinned Mcp Bot", role: "Delegated task worker", kind: "host", folder: work },
        undefined,
        { tools: ["read", "request_capability"] },
    );

    await configureFaux(botChat);
    const request = { kind: "mcp", name: "pinsrv", mode: "read", reason: "Read pins" };
    const handOff = () =>
        send(
            om.conversationId,
            `call bot_delegate ${JSON.stringify({
                profile: "Pinned Mcp Bot",
                chat: "new",
                brief: `DELEGATE_CALL request_capability ${JSON.stringify(request)}`,
                reason: "Run the task",
            })}`,
        ).catch(() => undefined);

    const card = async () => {
        await until(
            () => app.approvals.all().some((each) => each.subject.includes("Pinned Mcp Bot")),
            "card",
        );

        return app.approvals.all().find((each) => each.subject.includes("Pinned Mcp Bot"))!;
    };

    // Changed while the card waited: the approval does not reach the replacement.
    const first = handOff();
    const waiting = await card();

    await pinCatalog("p2");
    await app.answerApproval(waiting.id, true, me, false, { decision: "For this task" });
    await first;
    await until(
        async () =>
            /MCP tools changed while the card waited/.test(await lastReply(waiting.conversationId)),
        "refused after the change",
    );

    // Changed after the grant: the task keeps its grant for the tool it saw, never the replacement.
    let chat: ConversationId | undefined;

    probe = async () => {
        const before = (await app.toolPolicies.allows(chat!, context))(tool);

        await pinCatalog("p3");

        return `probe before=${before} after=${(await app.toolPolicies.allows(chat!, context))(tool)}`;
    };

    const second = handOff();
    const granted = await card();

    chat = granted.conversationId;
    await app.answerApproval(granted.id, true, me, false, { decision: "For this task" });
    await second;
    await until(
        async () => /probe before=true after=false/.test(await lastReply(chat!)),
        "pinned to the approved tool",
    );
});

test("request_capability: a task grant serves the result that comes back to it, across a restart", async () => {
    const me = owner(app);
    const om = app.bots.list().find((each) => each.bot.main === true)!;
    const { id: child } = await app.bots.create(
        me,
        { name: "Nest Child", role: "Nested worker", kind: "host", folder: work },
        undefined,
        { tools: ["read", "request_capability"] },
    );
    const { id: coord } = await app.bots.create(
        me,
        { name: "Nest Coord", role: "Coordinates", kind: "host", folder: work },
        undefined,
        {
            tools: ["read", "request_capability"],
            delegates: ["nest child"],
            system: { mail: true },
        },
    );

    for (const id of [child, coord]) {
        await configureFaux(id);
    }

    writeFileSync(join(work, "nest-scope.txt"), "needle-nest\n");
    nestSearch = { pattern: "needle-nest", path: work };

    const ask = { kind: "tool", name: "grep", reason: "Search the results" };
    const onward = { profile: "Nest Child", chat: "new", brief: "CHILD_ASK", reason: "Nested" };
    const delegated = send(
        om.conversationId,
        `call bot_delegate ${JSON.stringify({
            profile: "Nest Coord",
            chat: "new",
            brief: `DELEGATE_CHAIN request_capability ${JSON.stringify(ask)} THEN bot_delegate ${JSON.stringify(onward)}`,
            reason: "Coordinate",
        })}`,
    ).catch(() => undefined);
    const cardOf = (name: string) =>
        app.approvals
            .all()
            .find((each) => each.tool === "request_capability" && each.subject.includes(name));

    await until(() => cardOf("Nest Coord") !== undefined, "coordinator card");
    const coordCard = cardOf("Nest Coord")!;
    const chat = coordCard.conversationId;

    await app.answerApproval(coordCard.id, true, me, false, { decision: "For this task" });
    await until(
        () => cardOf("Nest Child") !== undefined,
        "the child's card, its work handed on",
        60_000,
    );
    assert.equal(
        (await app.harness.snapshot(WorkGrantsDoc, chat, context))?.work?.kind,
        "delegation",
        "the grant is active before the restart",
    );

    await app.close();
    await delegated;
    app = await openApp(scriptedModel(route), join(root, "jit-cap"), undefined, { mainBot: true });
    await until(() => cardOf("Nest Child") !== undefined, "the child's card again", 60_000);
    await app.answerApproval(cardOf("Nest Child")!.id, true, me, false, { decision: "Reject" });
    await until(
        async () => /nest-scope\.txt/.test(await lastReply(chat)),
        "the result's wake used the task grant",
        60_000,
    );
    nestSearch = undefined;
});

test("request_capability: a nested Group hand-off's card is void once the Group's audience changes", async () => {
    const me = owner(app);
    const om = app.bots.list().find((each) => each.bot.main === true)!;

    const made = async (name: string, more: object = {}) => {
        const { id } = await app.bots.create(
            me,
            { name, role: "Group work", kind: "host", folder: work },
            undefined,
            { tools: ["read", "request_capability"], ...more },
        );

        await configureFaux(id);

        return app.bots.of(id)!.id;
    };

    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    await made("Group Child");
    await made("Group Coord", { delegates: ["group child"], system: { mail: true } });
    const member = await made("Group Member");
    const extra = await made("Group Extra");
    const group = await app.groups.create(me, { name: "Audience", members: [om.bot.id, member] });
    const handOff = {
        profile: "Group Coord",
        chat: "new",
        brief: "GROUP_ONWARD",
        reason: "Nested",
    };

    await app.groups.send(me, group.id, {
        text: `@${om.bot.name} GROUP_DELEGATE ${JSON.stringify(handOff)}`,
    });

    const card = () =>
        app.approvals
            .all()
            .find(
                (each) =>
                    each.tool === "request_capability" && each.subject.includes("Group Child"),
            );

    await until(() => card() !== undefined, "the nested child's card", 60_000);
    const pending = card()!;

    // The Group's audience changes while the card waits: the answer cannot grant anything.
    await app.groups.addMember(me, group.id, { botId: extra, history: "from_here" });
    await app.answerApproval(pending.id, true, me, false, { decision: "For this task" });
    await until(
        async () => /route changed or it stopped/.test(await lastReply(pending.conversationId)),
        "the stale answer is not used",
        60_000,
    );
    assert.equal(
        (await app.harness.snapshot(WorkGrantsDoc, pending.conversationId, context))?.work,
        undefined,
    );
    assert.equal((await app.toolPolicies.allows(pending.conversationId, context))("find"), false);
});
