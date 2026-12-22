import { compile, map, obj, opt, str } from "@earendil-works/pi-schema";
import { readVerifiedArtifact } from "./artifacts.ts";
import { ASSERTION_BYTES } from "./checks.ts";
import { answerChecks, validateAnswerChecks } from "./config.ts";
import {
    EXECUTOR_VERSION,
    executionErrors,
    runSnapshot,
    type Run,
    type Trial,
} from "./run-record.ts";
import { RunsDoc, RunConflict, selectRun, rejectQueued } from "./queue.ts";
import { evalError, evalPath } from "./shared.ts";
import { deterministicCheckFields, type EvalSpec } from "./template.ts";
import type { Tx } from "@earendil-works/pi-durable";

type Bundle = Pick<EvalSpec, "answerChecks" | "assertions" | "checks">;
type RegradeSpec = Bundle & { caseChecks?: Record<string, Bundle>; note?: string };
const schema = compile(
    obj({
        ...deterministicCheckFields,
        caseChecks: opt(map(obj(deterministicCheckFields))),
        note: opt(str()),
    }),
);
const canGrade = (trial: Trial) =>
    trial.phase === "done" && !executionErrors.some((outcome) => outcome === trial.outcome);
const unavailable = (reason: string) => ({ passed: null, unavailable: true as const, reason });

function parseRegrade(run: Run, raw: unknown): RegradeSpec {
    if (!schema.check(raw)) {
        return evalError("Invalid regrade check set.");
    }

    const { caseChecks, note, ...bundle } = raw;

    if (
        (!Object.keys(bundle).length && !Object.keys(caseChecks ?? {}).length) ||
        Buffer.byteLength(note ?? "") > 4096
    ) {
        evalError("Provide updated checks and a note of at most 4 KiB.");
    }

    for (const [name, checks] of Object.entries(caseChecks ?? {})) {
        if (!run.spec.cases.some((item) => item.name === name)) {
            evalError(`Unknown original case: ${name}.`);
        }

        validateBundle(checks);
    }

    validateBundle(bundle);

    return raw;
}

function validateBundle(bundle: Bundle) {
    validateAnswerChecks(bundle.answerChecks ?? []);

    for (const { path } of bundle.assertions ?? []) {
        evalPath(path);
    }
}

async function completeAnswer(run: Run, trial: Trial) {
    if (!canGrade(trial)) {
        return undefined;
    }

    return run.executorVersion === EXECUTOR_VERSION
        ? trial.answer
        : (await readVerifiedArtifact(run, trial, "answer.txt"))?.body.toString("utf8");
}

async function evaluateFile(
    run: Run,
    trial: Trial,
    assertion: NonNullable<Bundle["assertions"]>[number],
) {
    const artifact = await readVerifiedArtifact(
        run,
        trial,
        `deliverables/${assertion.path}`,
        assertion.contains === undefined ? undefined : ASSERTION_BYTES,
    );

    const verdict = artifact
        ? {
              passed:
                  assertion.exists !== false &&
                  (assertion.contains === undefined ||
                      artifact.body.toString("utf8").includes(assertion.contains)),
          }
        : unavailable("No complete SHA-256-verified deliverable; absence cannot be inferred.");

    return { ...assertion, ...verdict };
}

const combine = <T>(base?: T[], perCase?: T[]) => [...(base ?? []), ...(perCase ?? [])];

async function regradeTrial(run: Run, trial: Trial, spec: RegradeSpec) {
    const { id: trialId, arm, caseIndex, repetition, phase } = trial;
    const perCase = spec.caseChecks?.[run.spec.cases[caseIndex]!.name];
    const rules = combine(spec.answerChecks, perCase?.answerChecks);
    const full = rules.length ? await completeAnswer(run, trial) : undefined;
    const checks =
        full === undefined
            ? rules.map((check) => ({
                  check,
                  ...unavailable("Complete saved answer unavailable."),
              }))
            : answerChecks(rules, full);
    const fileAssertions = [];

    for (const assertion of combine(spec.assertions, perCase?.assertions)) {
        fileAssertions.push(await evaluateFile(run, trial, assertion));
    }

    const commandChecks = combine(spec.checks, perCase?.checks).map(({ command }) => ({
        command,
        exitCode: null,
        ...unavailable("The full execution workspace is not retained offline."),
    }));
    const outcome = gradeOutcome(trial, [...checks, ...fileAssertions, ...commandChecks]);

    return {
        trialId,
        arm,
        caseIndex,
        repetition,
        phase,
        checks,
        fileAssertions,
        commandChecks,
        ...(outcome === undefined ? {} : { outcome }),
    };
}

function gradeOutcome(trial: Trial, results: { passed?: boolean | null }[]) {
    if (!canGrade(trial)) {
        return trial.outcome;
    }

    if (results.some(({ passed }) => passed === false)) {
        return trial.expected ? "expected" : "failed";
    }

    return results.length && results.every(({ passed }) => passed === true)
        ? "passed"
        : "not_judged";
}

type DraftRevision = Awaited<ReturnType<typeof regradeRun>>;
export type RegradeRevision = DraftRevision & { revision: number };

function checkState(run: Run) {
    rejectQueued(run);

    if (run.state === "preview" || run.state === "running") {
        throw new RunConflict("Regrade an eval after it finishes, pauses or is stopped.");
    }
}

export async function regradeRun(run: Run, raw: unknown) {
    checkState(run);
    const spec = parseRegrade(run, raw);
    const trials = [];

    // Read retained evidence serially, never buffer an entire run's deliverables.
    for (const trial of run.trials) {
        trials.push(await regradeTrial(run, trial, spec));
    }

    return { gradedAt: Date.now(), spec, trials };
}

export async function appendRevision(tx: Tx, original: Run, draft: DraftRevision) {
    const run = selectRun((await tx.doc(RunsDoc)).runs, original.id, original.ownerId);

    checkState(run);

    if (run.manifestHash !== original.manifestHash || run.taskId !== original.taskId) {
        throw new RunConflict("The eval changed during regrade. Try again on the current run.");
    }

    run.revisions ??= [];
    run.revisions.push({ revision: run.revisions.length + 1, ...draft });

    const saved = runSnapshot(run);

    return { run: saved, revision: saved.revisions!.at(-1)! };
}
