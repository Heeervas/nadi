/**
 * Ask: Pi asks you up to 4 questions on a card in the session, each with 2 to 4 answers to tap or one of your own, and
 * waits for your answer. It goes on with what you chose.
 */

import { createHash } from "node:crypto";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { pickedLabels } from "../sessions/submissions/asks.ts";
import { arr, bool, obj, opt, type Static, str } from "@earendil-works/pi-schema";
import type { AskField, NadiHost } from "../extension-runtime/host.ts";
import { toolSection } from "../extension-runtime/host.ts";
import type { Context } from "@earendil-works/chord/context";
import { NOBODY_IN_TIME } from "../nadi/tools/approvals.ts";
import { escalate, type EscalationRoute, routeKey } from "../nadi/tools/origin-escalation.ts";

const DESCRIPTION =
    "Ask the person 1 to 4 questions on a card, each with 2 to 4 answers to tap (or their own). " +
    "Waits for the answer; returns one line per question: `header: answer`.";

const GUIDE = `Use the ask tool only when a decision changes the work and only the person can make it (scope, behavior, a trade-off). One call for all questions; put the option you recommend first, ending its label with "(Recommended)". Not for permission to run tools, and never twice for the same thing.`;

const DECLINED =
    "The person declined to answer. Do not ask again at once; go on with your best judgment, or ask in plain text.";
const UNANSWERED =
    "Nobody answered in time. Go on with your best judgment, and say in your reply what you chose and why.";

/**
 * What the call gives back, kept in its memo: a restart after the answer does not ask again. A worker's or a hand-off's
 * memo, and its decision's, are bound to its questions and route: after a restart only the same route reuses them.
 */
type Reply = { text: string; answers?: { header: string; question: string; answer: string }[] };

/** One line: what a model writes can hold line breaks, which a card's words do not. */
const flat = (text: string) => text.replace(/\s+/g, " ").trim();

const Choice = obj(
    {
        label: str({ minLength: 1, maxLength: 60, description: "The answer, 1 to 5 words" }),
        description: opt(
            str({ maxLength: 160, description: "What it means or costs, in one line" }),
        ),
    },
    { open: true },
);

const Question = obj(
    {
        question: str({
            minLength: 1,
            maxLength: 300,
            description: "The whole question, ending with a question mark",
        }),
        header: str({ minLength: 1, maxLength: 12, description: "A short tag, such as Scope" }),
        options: arr(Choice, { minItems: 2, maxItems: 4 }),
        multiSelect: opt(bool({ description: "More than one can be chosen" })),
    },
    { open: true },
);

function askQuestions(fields: Static<typeof Question>[]) {
    const questions = fields.map((each) => ({
        question: flat(each.question),
        header: flat(each.header),
        options: each.options.map((option) => ({
            label: flat(option.label),
            ...(option.description === undefined || flat(option.description) === ""
                ? {}
                : { description: flat(option.description) }),
        })),
        multiple: each.multiSelect === true,
    }));

    // A model sometimes fills the schema with "placeholder" and "x"/"y": a card that asks nothing would hold the
    // run until someone answers or the time is out. A real short question, such as "Proceed?" with Yes/No, passes.
    if (
        questions.some(
            (each) =>
                !/\s/.test(each.question) &&
                each.options.every((option) => [...option.label].length === 1),
        )
    ) {
        throw new Error(
            "ask needs the actual question and answers for the person. If you do not need to ask, continue without it.",
        );
    }

    return questions;
}

type Questions = ReturnType<typeof askQuestions>;

/** Where an ask's card shows besides its chat: never in a Group's room, whose audience is not only the owner. */
async function askRoute(host: NadiHost, id: ToolExecutionApi["conversationId"]) {
    const route = await host.escalationRoute?.(id);

    return route?.audience === undefined ? route : { ...route, display: undefined };
}

/** The reply memo: the chat's own as before (`pocket.ask`), else one per questions and route. */
function askKey(questions: Questions, route: EscalationRoute | undefined) {
    if (route?.work === undefined) {
        return "pocket.ask";
    }

    const bound = JSON.stringify({ questions, route: routeKey(route) });

    return `pocket.ask.${createHash("sha256").update(bound).digest("hex").slice(0, 16)}`;
}

/**
 * Show the card and wait. A worker's or a hand-off's card also shows in the chat its work comes from
 * (`origin-escalation.ts`), never in a Group room; that changes where it shows, not what the work may do.
 */
async function askOwner(
    host: NadiHost,
    asked: { questions: Questions; route: EscalationRoute | undefined; key: string },
    api: ToolExecutionApi,
    context: Context,
): Promise<Reply> {
    const { questions, route, key } = asked;
    const fields: AskField[] = questions.map((each, at) => ({
        name: `q${at + 1}`,
        label: each.question,
        header: each.header,
        choices: each.options,
        ...(each.multiple ? { multiple: true } : {}),
        other: true,
        placeholder: "Or type your own answer",
    }));
    // A bot often runs with nobody watching (mail, a schedule, a group round), and nobody reads a worker's chat: its
    // question waits as long as its approvals do, then it goes on without the answer. Pi's own sessions wait.
    const bot = host.botOf(api.conversationId);
    const name = bot?.name ?? "Pi";
    const routed = route?.work !== undefined;
    const answer = await escalate(host, api, context, {
        id: routed ? `${api.taskId}:${api.callId}:${key}` : `${api.taskId}:${api.callId}`,
        ...(routed ? { memoKey: `${key}.decision` } : {}),
        route,
        card: {
            tool: "ask",
            subject: `${name} asks`,
            // The questions: what a tile, a row in Needs you, and a notification show.
            reason: questions.map((each) => each.question).join(" · "),
            // Each question has its header as a chip: the title names who asks.
            form: { title: `${name} asks`, fields, submit: "Send" },
        },
        expires: bot !== undefined || route?.provenance === "worker",
        ...(routed ? { recheck: () => askRoute(host, api.conversationId) } : {}),
    });
    const values = answer.allow ? answer.values : undefined;

    if (values === undefined) {
        return { text: answer.by === NOBODY_IN_TIME ? UNANSWERED : DECLINED };
    }

    const answers = questions.map((each, at) => {
        const field = fields[at]!;
        const value = values[field.name] ?? "";

        return {
            header: each.header,
            question: each.question,
            answer: pickedLabels(field, value)?.join("; ") ?? `Other: "${flat(value)}"`,
        };
    });

    return { text: answers.map((each) => `${each.header}: ${each.answer}`).join("\n"), answers };
}

export default function createAsk(host: NadiHost) {
    const ask = defineTool({
        name: "ask",
        description: DESCRIPTION,
        parameters: obj(
            {
                questions: arr(Question, { minItems: 1, maxItems: 4 }),
            },
            { open: true },
        ),
        // The card's id comes from the call: after a restart, the same card asks again, unless the answer is in the memo.
        replay: "safe",
        execute: async (args, api, context) => {
            const questions = askQuestions(args.questions);
            const route = await askRoute(host, api.conversationId);
            const key = askKey(questions, route);
            const reply =
                (await api.memo<Reply>(key, context)) ??
                (await api.memo<Reply>(
                    key,
                    await askOwner(host, { questions, route, key }, api, context),
                    context,
                ))!;

            return {
                output: [{ type: "text" as const, text: reply.text }],
                ...(reply.answers === undefined ? {} : { details: { answers: reply.answers } }),
            };
        },
    });

    return defineExtension({
        name: "pocket-ask",
        tools: [Object.assign(ask, { annotations: { readOnlyHint: true } })],
        sections: [toolSection("ask", "ask", () => GUIDE)],
    });
}
