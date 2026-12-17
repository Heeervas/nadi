// Pi's `ask` tool (`extensions/ask.ts`): questions with answers to pick, on a card that `Approvals` shows and the answer
// route checks (`asks.ts`); in a bot's session, a question nobody answers in time lets the bot go on.
import {
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { checkValues } from "../../../src/server/sessions/submissions/asks.ts";
import type { User } from "../../../src/server/runtime/config.ts";
import { waitMs } from "../../../src/server/nadi/tools/approvals.ts";
import createAsk from "../../../src/server/extensions/ask.ts";
import type { ApprovalRequest, NadiHost } from "../../../src/server/extension-runtime/host.ts";
import type { EscalationRoute } from "../../../src/server/nadi/tools/origin-escalation.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

const options = [
    { label: "Postgres", description: "One server" },
    { label: "SQLite", description: "A file" },
];
const questions = [
    { header: "Database", question: "Which database?", options, multiSelect: false },
    { header: "Parts", question: "Which parts?", options, multiSelect: true },
];

type Ask = {
    header: string;
    question: string;
    options: { label: string; description?: string }[];
    multiSelect: boolean;
};
const filler = {
    header: "Q",
    question: "placeholder",
    options: [{ label: "x" }, { label: "y" }],
    multiSelect: false,
};
const short = {
    header: "Go",
    question: "Proceed?",
    options: [{ label: "Yes" }, { label: "No" }],
    multiSelect: false,
};
const app = await openApp(
    scriptedModel((request) => {
        const { role, text } = lastText(request as never);

        const asking = (asked: Ask[]) =>
            fauxAssistantMessage([fauxToolCall("ask", { questions: asked })], {
                stopReason: "toolUse",
            });

        if (role === "toolResult") {
            return fauxAssistantMessage([fauxText(`ok: ${text}`)]);
        }

        if (text.endsWith("ask filler")) {
            return asking([filler]);
        }

        if (text.endsWith("ask half filler")) {
            return asking([...questions, filler]);
        }

        if (text.endsWith("ask short")) {
            return asking([short]);
        }

        return text.endsWith("ask me")
            ? asking(questions)
            : fauxAssistantMessage([fauxText(`ok: ${text}`)]);
    }),
);
const stored = async (id: number) =>
    JSON.stringify(await app.transcripts.allEntries(id as never, true));

after(async () => {
    await app.close();
    cleanUp();
});

test("a question takes one of its labels, several with multiple, or any text with other", () => {
    const field = { name: "q1", label: "Which database?", choices: options };
    const check = (more: object, q1: string) => checkValues([{ ...field, ...more }], { q1 });

    assert.deepEqual(check({}, "SQLite"), { q1: "SQLite" });
    assert.throws(() => check({}, "MySQL"), /^Error: Choose an answer to Which database\?$/);
    assert.throws(() => check({ multiple: true }, "SQLite\nSQLite"), /Choose/);
    assert.throws(() => checkValues([field], { q1: "SQLite", q9: "x" }), /not a question/);
    assert.ok(check({ multiple: true }, "SQLite\nPostgres") && check({ other: true }, "MySQL"));
});

test("Pi's questions show on a card, and the answer comes back as one line for each", async () => {
    const id = await newSession(app);

    await app.commands.submit(id, owner(app), { text: "please ask me", requestId: "ask-1" });
    await until(() => app.approvals.forConversation(id).length === 1, "the card");
    const [card] = app.approvals.forConversation(id);

    assert.equal(card!.form?.title, "Pi asks");
    assert.equal(card!.reason, "Which database? · Which parts?");
    // An Allow with no answers (a notification's, say) is not an answer.
    await assert.rejects(app.answerApproval(card!.id, true, owner(app)), /Answer the questions/);

    const guest: User = { id: "guest-1", name: "Guest", role: "guest" } as User;

    assert.match(String(app.cannotAllow(guest, card!)), /Only the person Pi works for/);
    await app.answerApproval(card!.id, true, owner(app), false, {
        q1: "SQLite",
        q2: "SQLite\nnew",
    });
    await until(async () => (await stored(id)).includes("ok: Database"), "the answer");
    assert.match(await stored(id), /ok: Database: SQLite\\nParts: Other: \\"SQLite new\\"/);
});

test("a bot asks without an approval of its own, and goes on when nobody answers in time", async (t) => {
    const bot = await app.bots.create(owner(app), {
        name: "Asker",
        role: "Asks",
        kind: "host",
        folder: work,
    });

    await app.commands.configure(bot.id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    t.mock.property(process, "env", { ...process.env, NOID_APPROVAL_MINUTES: "2" });
    assert.equal(waitMs(), 120_000, "legacy-only duration");
    process.env.NADI_APPROVAL_MINUTES = "malformed";
    assert.equal(waitMs(), 3_600_000, "invalid Nadi value uses the default, not the legacy value");
    process.env.NADI_APPROVAL_MINUTES = "0.005";
    await app.commands.submit(bot.id, owner(app), { text: "ask me", requestId: "ask-bot" });
    await until(async () => (await stored(bot.id)).includes("ok: Nobody answered"), "go on");

    assert.deepEqual(app.approvals.forConversation(bot.id), []);
    assert.doesNotMatch(await stored(bot.id), /denied this ask call/);
});

test("a filler question is refused with a tool error, and a real short one is not", async () => {
    for (const [text, refused] of [
        ["ask filler", true],
        ["ask half filler", true],
        ["ask short", false],
    ] as const) {
        const id = await newSession(app);

        await app.commands.submit(id, owner(app), { text, requestId: `ask-${text}` });

        if (refused) {
            await until(async () => (await stored(id)).includes("ok: <harness>"), text);
            assert.match(await stored(id), /\[error\] ask needs the actual question/);
            assert.deepEqual(app.approvals.forConversation(id), [], `${text}: no card`);
        } else {
            await until(() => app.approvals.forConversation(id).length === 1, "the card");
            assert.equal(app.approvals.forConversation(id)[0]!.reason, "Proceed?");
            await app.answerApproval(
                app.approvals.forConversation(id)[0]!.id,
                true,
                owner(app),
                false,
                { q1: "Yes" },
            );
        }
    }
});

test("a hand-off's answered question is not asked again after a restart, and binds to its route", async () => {
    const memo = new Map<string, unknown>();
    const asked: ApprovalRequest[] = [];
    let route: EscalationRoute = {
        execution: 7 as never,
        provenance: "delegated",
        work: { kind: "delegation", receipt: "r1" },
        display: 3 as never,
    };
    const host = {
        escalationRoute: async () => route,
        botOf: () => undefined,
        approvals: {
            request: async (request: ApprovalRequest) => {
                asked.push(request);

                return { allow: true, values: { q1: "SQLite" } };
            },
            answer: () => {},
        },
    } as unknown as NadiHost;
    const api = {
        conversationId: 7,
        taskId: "t1",
        callId: "c1",
        memo: async (key: string, value: unknown, context?: unknown) => {
            if (context !== undefined && !memo.has(key)) {
                memo.set(key, value);
            }

            return memo.get(key);
        },
    };
    const tool = createAsk(host).tools![0]!;
    const run = async () =>
        JSON.stringify(
            await tool.execute(
                { questions: [questions[0]!] } as never,
                api as never,
                BACKGROUND_CONTEXT,
            ),
        );

    assert.match(await run(), /Database: SQLite/);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.bubbleTo, 3);

    // A restart after the answer but before the reply was kept: the decision is reused, no second card.
    const [reply] = [...memo.keys()].filter((key) => !key.endsWith(".decision"));

    assert.ok(reply?.startsWith("pocket.ask.") && memo.has(`${reply}.decision`));
    memo.delete(reply!);
    assert.match(await run(), /Database: SQLite/);
    assert.equal(asked.length, 1);

    // Another route (here, another hand-off) never takes it: asked again.
    route = { ...route, work: { kind: "delegation", receipt: "r2" } };
    await run();
    assert.equal(asked.length, 2);

    // The owner's own chat keeps its earlier memo key.
    route = { execution: 7 as never, provenance: "owner" };
    memo.set("pocket.ask", { text: "Database: Postgres" });
    assert.match(await run(), /Database: Postgres/);
    assert.equal(asked.length, 2);
});
