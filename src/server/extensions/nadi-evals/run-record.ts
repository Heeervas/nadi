import { recallEvidence } from "./trial-recall.ts";
import { copyJson } from "@earendil-works/chord/json";
import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { IsolatedCompletionResult } from "../../extension-runtime/host.ts";
import type { Artifact } from "./artifacts.ts";
import type { answerChecks, MaterializedTrial, TrialConfigSummary } from "./config.ts";
import type { CommandCheck, FileAssertion, traceChecks } from "./checks.ts";
import type { RegradeRevision } from "./regrade.ts";
import type { costCard, EvalSpec } from "./template.ts";
import type { SettingsSnapshot } from "./workspace.ts";

export const EXECUTOR_VERSION = "ev1a-v1";
export const DOCKER_EXECUTOR = "ev1b-v1";

export type Template = {
    id: string;
    name: string;
    revision: string;
    markdown: string;
    updatedAt: number;
    archived?: boolean;
};

export const executionErrors = ["model error", "tool call", "limit", "interrupted"] as const;
export type Outcome =
    "passed" | "failed" | "expected" | "not_judged" | (typeof executionErrors)[number];
export type ToolTrace = {
    turn: number;
    tool: string;
    args: string;
    resultKind?: "text" | "image" | "error";
    mimeType?: string;
    recall?: ReturnType<typeof recallEvidence>;
};

export function traceCall({ name, arguments: args }: ToolCall, turn: number): ToolTrace {
    if (!args || typeof args !== "object" || Array.isArray(args)) {
        throw new Error("Malformed tool call arguments.");
    }

    const value = name === "bash" ? args.command : args.path;
    const summary = typeof value === "string" ? value : Object.keys(args).join(", ");

    return { turn, tool: name, args: summary.length > 200 ? summary.slice(0, 199) + "…" : summary };
}

export function traceResult(call: ToolTrace | undefined, result: ToolResultMessage) {
    if (!call) {
        return;
    }

    if (result.isError) {
        call.resultKind = "error";

        return;
    }

    const image = result.content.find((block) => block.type === "image");
    const recall = recallEvidence(call.tool, result);

    if (recall) {
        call.recall = recall;
    }

    call.resultKind = image ? "image" : "text";

    if (image) {
        if (typeof image.mimeType !== "string") {
            throw new Error("Malformed image result MIME type.");
        }

        call.mimeType = image.mimeType.slice(0, 80);
    }
}

export type Trial = {
    id: string;
    arm: number;
    caseIndex: number;
    repetition: number;
    materialized: MaterializedTrial;
    expected?: string;
    phase: "pending" | "dispatching" | "done";
    startedAt?: number;
    outcome?: Outcome;
    answer?: string;
    checks?: ReturnType<typeof answerChecks>;
    usage: IsolatedCompletionResult["usage"];
    seconds?: number;
    detail?: string;
    ev1b?: TrialConfigSummary;
    configHash?: string;
    commandChecks?: CommandCheck[];
    fileAssertions?: FileAssertion[];
    diffSummary?: { filesChanged: number; preview: string; truncated: boolean };
    artifacts?: Artifact[];
    rounds?: number;
    trace?: ToolTrace[];
    traceChecks?: ReturnType<typeof traceChecks>;
};

export type Receipt = Pick<
    Trial,
    | "answer"
    | "checks"
    | "detail"
    | "outcome"
    | "seconds"
    | "usage"
    | "commandChecks"
    | "fileAssertions"
    | "diffSummary"
    | "artifacts"
    | "rounds"
    | "trace"
    | "traceChecks"
>;

export const verdicts = ["better", "same", "worse", "inconclusive"] as const;
export type Rating = { verdict: (typeof verdicts)[number]; note: string };
export const caseRatingLabels = ["a_better", "b_better", "same", "both_bad", "cant_tell"] as const;
type CaseRatingLabel = (typeof caseRatingLabels)[number];
export type CaseRating = {
    caseIndex: number;
    challengerArm?: string;
    label: CaseRatingLabel;
    note: string;
    ratedAt: number;
};
export type RunState = "preview" | "queued" | "running" | "paused" | "done" | "cancelled";
export type RunView = Run & { queuePosition?: number };
export type Run = {
    id: string;
    name: string;
    executorVersion: typeof EXECUTOR_VERSION | typeof DOCKER_EXECUTOR;
    concurrency?: number;
    settingsSnapshot?: SettingsSnapshot;
    runDir?: string;
    templateId: string;
    templateRevision: string;
    conversationId: string;
    ownerId: string;
    spec: EvalSpec;
    manifestHash: string;
    createdAt: number;
    state: RunState;
    queuedAt?: number;
    queuedFrom?: "preview" | "paused";
    taskId?: string;
    archived?: boolean;
    cleanupPending?: boolean;
    cost: ReturnType<typeof costCard>;
    requiresEV1b: string[];
    trials: Trial[];
    rating?: Rating;
    caseRatings?: CaseRating[];
    revisions?: RegradeRevision[];
};

export function queueFields(run: RunView) {
    return run.state === "queued" ? { queuePosition: run.queuePosition } : {};
}

export function runSnapshot(run: Run): Run {
    return copyJson({ caseRatings: [], revisions: [], ...run }) as Run;
}
