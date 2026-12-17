import type { Context } from "@earendil-works/chord/context";
import type { ClassifierQuestion } from "@earendil-works/pi-ai";
import type { ConversationId, JsonObject, Tx } from "@earendil-works/pi-durable";
import { compile, lit, obj } from "@earendil-works/pi-schema";
import type { NadiApp } from "../app.ts";
import type {
    ClassifierDispatch,
    ClassifyPending,
    ClassifyResult,
} from "../nadi/function-models/classify.ts";
import { recordUsage } from "../sessions/lifecycle/titles.ts";
import { ProgramGrantDoc, ScheduleDoc, type Schedule, type ScheduleRun } from "../storage/docs.ts";
import { activeProgram, hashProgram } from "./program-access.ts";
import {
    checkProgramSize,
    MAX_PROGRAM_STATE_BYTES,
    type OrdinaryDecision,
    type ProgramDecision,
} from "./routine-program.ts";

const open = obj({}, { open: true });
const ambiguity = compile(
    obj({ kind: lit("classify"), state: open, questions: open, yes: open, no: open }),
);

const criteria = { true: "Yes", false: "No" };

export function parseAmbiguity(value: unknown, ordinary: (value: unknown) => OrdinaryDecision) {
    if (!ambiguity.check(value)) {
        return;
    }

    checkProgramSize("state", value.state, MAX_PROGRAM_STATE_BYTES);

    // Never let an inferred branch choose an effect, even when the grant also allows actions.
    if ([value.yes, value.no].some((branch) => "actions" in branch || "operation" in branch)) {
        throw new Error();
    }

    const entries = Object.entries(value.questions);

    if (!entries.length || entries.length > 8) {
        throw new Error();
    }

    const questions = Object.fromEntries(
        entries.map(([name, instructions]) => {
            if (
                !/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(name) ||
                typeof instructions !== "string" ||
                !instructions.trim() ||
                instructions.length > 512
            ) {
                throw new Error();
            }

            return [name, { type: "bool", instructions, criteria } satisfies ClassifierQuestion];
        }),
    );

    return {
        kind: value.kind,
        state: value.state as JsonObject,
        questions,
        yes: ordinary(value.yes),
        no: ordinary(value.no),
    };
}

export type Ambiguity = NonNullable<ReturnType<typeof parseAmbiguity>>;

export type ClassifierReceipt = { dispatches: number; tokens: number; cost: number } & (
    | { status: "uncertain" }
    | { status: "pending"; reason: ClassifyPending }
    | { status: "answered" | "cache"; yes: boolean }
);

function classifierDecision(ambiguity: Ambiguity, receipt: ClassifierReceipt): ProgramDecision {
    if (receipt.status === "answered" || receipt.status === "cache") {
        return receipt.yes ? ambiguity.yes : ambiguity.no;
    }

    const reason = receipt.status === "pending" ? receipt.reason : "uncertain";

    return { kind: "error", reason: `Classification ${reason}; no branch selected` };
}

function answer(ambiguity: Ambiguity, lookup: (key: string) => unknown) {
    const values = Object.keys(ambiguity.questions).map(lookup);

    if (!values.every((v): v is number => typeof v === "number" && v >= 0 && v <= 1)) {
        return;
    }

    return values.every((v) => v >= 0.5);
}

export function simulateClassifier(input: Ambiguity, fixture: unknown) {
    if (typeof fixture !== "string" || !fixture || fixture.length > 1024) {
        return;
    }

    try {
        const values = JSON.parse(fixture) as Record<string, unknown>;
        const yes = answer(input, (key) => values[key]);

        if (yes !== undefined) {
            return yes ? input.yes : input.no;
        }
    } catch {
        // Bad fixtures never fall through to inference.
    }
}

function verdict(
    input: Ambiguity,
    result: ClassifyResult,
    { dispatches, tokens, cost }: ClassifierReceipt,
): ClassifierReceipt {
    const total = { dispatches, tokens, cost };

    if (result.status === "pending") {
        return { ...total, ...result };
    }

    if (result.refused.length) {
        return { ...total, status: "pending", reason: "refused" };
    }

    const yes = answer(input, (key) => {
        const value = result.answers[key];

        return value?.type === "bool" ? value.probability : undefined;
    });

    if (yes === undefined) {
        return { ...total, status: "pending", reason: "error" };
    }

    return { ...total, status: total.dispatches ? "answered" : "cache", yes };
}

type Occurrence = { item: Schedule; run: ScheduleRun; observer: ConversationId };
type Limits = (item: Schedule) => ClassifyPending | undefined;
const empty = { dispatches: 0, tokens: 0, cost: 0 };

function classifierOccurrence(
    app: NadiApp,
    home: ConversationId,
    occurrence: Occurrence,
    ctx: Context,
) {
    const { item, run, observer } = occurrence;
    const spec = item.program!;
    const anchor = spec.anchor as ConversationId;

    const allowed = async () => {
        const tools = await app.toolPolicies.persistentTools(anchor, ctx);
        const grant = await activeProgram(app, observer, ctx).catch(() => undefined);

        return tools("classify") && grant?.classify === true && grant.revision === spec.revision;
    };

    const current = async (tx: Tx) => {
        const row = (await tx.doc(ScheduleDoc, home)).items[item.id];

        if (
            row?.program?.version === spec.version &&
            row.programAttempt?.requestId === run.requestId
        ) {
            return row;
        }
    };

    async function fence(limits: Limits): Promise<ClassifyPending | undefined> {
        if (!(await allowed())) {
            return "unavailable";
        }

        const receipt = { ...empty, ...run.classifier, status: "uncertain" } as const;
        const denied = await app.harness.commit(async (tx) => {
            const row = await current(tx);
            const { grant } = await tx.doc(ProgramGrantDoc, anchor, spec.id, null);

            if (!row || !grant || hashProgram(JSON.stringify(grant)) !== spec.grantHash) {
                return "unavailable";
            }

            const blocked = limits(row);

            if (!blocked) {
                row.programAttempt!.classifier = receipt;
            }

            return blocked;
        }, ctx);

        if (!denied) {
            run.classifier = receipt;
        }

        return denied;
    }

    async function checkpoint(receipt: ClassifierReceipt, charge?: (tx: Tx) => Promise<void>) {
        await app.harness.commit(async (tx) => {
            await charge?.(tx);
            const row = await current(tx);

            if (row) {
                row.programAttempt!.classifier = receipt;
            }
        }, ctx);
        run.classifier = receipt;
    }

    return { allowed, fence, checkpoint };
}

export async function resolveProgramClassifier(
    app: NadiApp,
    input: Ambiguity,
    occurrence: Occurrence,
    runtime: { conversationId: ConversationId; signal: AbortSignal },
    ctx: Context,
    limits: Limits,
): Promise<ProgramDecision> {
    const { run } = occurrence;
    const home = runtime.conversationId;
    const { allowed, fence, checkpoint } = classifierOccurrence(app, home, occurrence, ctx);
    const saved = run.classifier;

    // A durable fence with no final verdict is never retried, even when we cannot know if it incurred a charge.
    if (saved?.status === "uncertain") {
        return classifierDecision(input, saved);
    }

    const boundary: ClassifierDispatch = {
        admit: () => fence(limits),
        async settle(model, usage) {
            const { dispatches, tokens, cost } = run.classifier ?? empty;
            const receipt = {
                status: "uncertain",
                dispatches: dispatches + 1,
                tokens: tokens + (usage?.totalTokens ?? 0),
                cost: cost + (usage?.cost.total ?? 0),
            } as const;

            await checkpoint(receipt, usage && ((tx) => recordUsage(tx, home, model, usage)));
        },
    };
    const unavailable = { ...empty, status: "pending", reason: "unavailable" } as const;
    let receipt: ClassifierReceipt = saved ?? unavailable;

    if (!saved && (await allowed())) {
        const result = await app.classifier.classify(
            { purpose: "routine-program", state: input.state, questions: input.questions },
            runtime.signal,
            undefined,
            boundary,
        );

        receipt = verdict(input, result, run.classifier ?? receipt);
    }

    if (!(await allowed())) {
        const { dispatches, tokens, cost } = receipt;

        receipt = { status: "pending", reason: "unavailable", dispatches, tokens, cost };
    }

    await checkpoint(receipt);

    return classifierDecision(input, receipt);
}
