// Paired trial summaries for Nadi's trial receipts and unknown usage.
import {
    queueFields,
    type RunView,
    executionErrors,
    type Outcome,
    type Run,
    type Trial,
} from "./run-record.ts";
import { configurationHash } from "./config.ts";
import { caseConfiguration, dimensionValue } from "./template.ts";
import { limitRow } from "../../runtime/limits.ts";

const failures = ["failed", "expected", ...executionErrors] as const;
const tokens = (usage: NonNullable<Trial["usage"]>) =>
    usage.input + usage.output + usage.cacheWrite;

function hasChecks({ spec }: Run, trial: Trial) {
    // Use both frozen configuration and recorded checks for legacy receipts.
    return [
        trial.materialized.answerChecks,
        spec.answerChecks,
        spec.cases[trial.caseIndex]?.answerChecks,
        spec.checks,
        spec.assertions,
        trial.checks,
        trial.traceChecks,
        trial.fileAssertions,
        trial.commandChecks,
    ].some((checks) => checks?.length);
}

/** Detect provable historical zero-check receipts without rewriting stored records. */
export function effectiveOutcome(run: Run, trial: Trial): Outcome | undefined {
    if (trial.phase !== "done") {
        return undefined;
    }

    return trial.outcome === "passed" && !hasChecks(run, trial) ? "not_judged" : trial.outcome;
}

const count = <T>(items: readonly T[], value: T) => items.filter((item) => item === value).length;

function observed(run: Run, trials: Trial[]) {
    const finished = trials.filter(({ phase }) => phase === "done");
    const outcomes = finished.map((trial) => effectiveOutcome(run, trial));
    const passCount = count(outcomes, "passed");
    const judgedCount = passCount + count(outcomes, "failed") + count(outcomes, "expected");

    return {
        finished,
        outcomes,
        passCount,
        judgedCount,
        notJudgedCount: count(outcomes, "not_judged"),
        passRate: judgedCount ? passCount / judgedCount : null,
    };
}

function caseCell(run: Run, index: number, trials: Trial[]) {
    const { finished, outcomes: _outcomes, ...stats } = observed(run, trials);
    const { passCount, judgedCount, notJudgedCount } = stats;
    const k = finished.length;
    const incomplete = k < trials.length || k > judgedCount + notJudgedCount;
    const fullyJudged = judgedCount > 0 && judgedCount === k;
    const passAll = passCount < judgedCount ? false : fullyJudged || null;
    const passAny = passCount > 0 || (fullyJudged ? false : null);
    let status: "passed" | "failed" | "flaky" | "not_judged" | "incomplete" = passAny
        ? "flaky"
        : "failed";

    if (incomplete) {
        status = "incomplete";
    } else if (notJudgedCount || !judgedCount) {
        status = "not_judged";
    } else if (passAll) {
        status = "passed";
    }

    return {
        arm: run.spec.arms[index]!.name,
        status,
        k,
        totalCount: trials.length,
        ...stats,
        passAll,
        passAny,
    };
}

type Cell = ReturnType<typeof caseCell>["status"];

function classifyDelta(base: Cell, challenger: Cell) {
    const statuses = [base, challenger];

    for (const status of ["incomplete", "not_judged", "flaky"] as const) {
        if (statuses.includes(status)) {
            return status;
        }
    }

    if (base === challenger) {
        return "same";
    }

    return challenger === "passed" ? "fixed" : "broke";
}

function summarizeCases(run: Run) {
    const baseline = run.spec.arms.findIndex(({ name }) => name === run.spec.baseline);

    return run.spec.cases.map(({ name }, caseIndex) => {
        const trials = run.trials.filter((trial) => trial.caseIndex === caseIndex);
        const arms = run.spec.arms.map((_, index) => {
            const repeats = trials.filter(({ arm }) => arm === index);

            return caseCell(run, index, repeats);
        });
        const base = arms[baseline]!;
        const ratings = run.caseRatings?.filter((item) => item.caseIndex === caseIndex);
        const rating = (arm?: string) =>
            ratings?.find((item) => item.challengerArm === arm) ?? null;

        if (arms.length === 1) {
            return { caseIndex, name, arms, status: base.status, humanRating: rating() };
        }

        const comparisons = arms
            .filter((_, index) => index !== baseline)
            .map((cell) => ({
                challengerArm: cell.arm,
                baselineArm: base.arm,
                status: classifyDelta(base.status, cell.status),
                humanRating: rating(cell.arm),
            }));
        const status = ["incomplete", "broke", "flaky", "fixed", "not_judged", "same"].find(
            (candidate) => comparisons.some((item) => item.status === candidate),
        );

        return { caseIndex, name, arms, status, comparisons };
    });
}

export const checkResults = ({ checks, traceChecks, fileAssertions, commandChecks }: Trial) => [
    ...[checks, traceChecks, fileAssertions].flatMap((set) => set?.map((row) => row.passed) ?? []),
    ...(commandChecks ?? []).map(({ exitCode }) => exitCode === 0),
];

function traceMetrics(trials: Trial[]) {
    const calls = new Map<string, number>();
    let tracedTrials = 0;
    let multiCallTurns = 0;
    let imageResults = 0;

    for (const { trace } of trials) {
        if (!trace) {
            continue;
        }

        tracedTrials++;

        for (const [i, { tool, turn, resultKind }] of trace.entries()) {
            calls.set(tool, (calls.get(tool) ?? 0) + 1);
            imageResults += Number(resultKind === "image");
            multiCallTurns += Number(trace[i + 1]?.turn === turn && trace[i - 1]?.turn !== turn);
        }
    }

    return tracedTrials
        ? {
              tracedTrials,
              callsByTool: Object.fromEntries(calls),
              multiCallTurns,
              codemodeCalls: calls.get("codemode") ?? 0,
              imageResults,
          }
        : undefined;
}

function armSummary(run: Run, index: number, cases: ReturnType<typeof summarizeCases>) {
    const name = run.spec.arms[index]!.name;
    const trials = run.trials.filter((trial) => trial.arm === index);
    const { finished, outcomes, ...stats } = observed(run, trials);
    const total = (field: keyof NonNullable<Trial["usage"]>) =>
        finished.reduce((sum, trial) => sum + (trial.usage?.[field] ?? 0), 0);
    const checks = finished.flatMap(checkResults);
    const cells = cases.map((item) => item.arms[index]!);

    return {
        name,
        index,
        totalCount: trials.length,
        completedCount: finished.length,
        ...stats,
        traceMetrics: traceMetrics(finished),
        passAllCount: cells.filter((cell) => cell.passAll === true).length,
        passAnyCount: cells.filter((cell) => cell.passAny === true).length,
        casesJudged: cells.filter((cell) => cell.judgedCount > 0).length,
        checksPassed: checks.filter(Boolean).length,
        checksTotal: checks.length,
        totalInputTokens: total("input"),
        totalOutputTokens: total("output"),
        cacheRead: total("cacheRead"),
        cacheWrite: total("cacheWrite"),
        unknownUsageCount: finished.filter((trial) => trial.usage === null).length,
        seconds: finished.reduce((sum, trial) => sum + (trial.seconds ?? 0), 0),
        failures: Object.fromEntries(
            failures.map((failure) => [failure, count(outcomes, failure)]),
        ),
    };
}

function armTokens(arm: ReturnType<typeof armSummary>) {
    return arm.totalInputTokens + arm.totalOutputTokens + arm.cacheWrite;
}

export function evalSummary(run: Run) {
    const cases = summarizeCases(run);
    const arms = run.spec.arms.map((_, index) => armSummary(run, index, cases));
    const baseline = arms.find((arm) => arm.name === run.spec.baseline)!;

    return {
        baseline: baseline.name,
        totalTrials: run.trials.length,
        completedTrials: arms.reduce((sum, arm) => sum + arm.completedCount, 0),
        judgedTrials: arms.reduce((sum, arm) => sum + arm.judgedCount, 0),
        notJudgedTrials: arms.reduce((sum, arm) => sum + arm.notJudgedCount, 0),
        canResume: run.state === "paused" && run.trials.some(({ phase }) => phase === "pending"),
        arms: arms.map((arm) => ({
            ...arm,
            isBaseline: arm === baseline,
            ...(arms.length > 1 ? comparison(arm, baseline) : {}),
        })),
        cases,
    };
}

function comparison(arm: ReturnType<typeof armSummary>, baseline: ReturnType<typeof armSummary>) {
    return {
        deltaVsBaseline:
            arm.passRate !== null && baseline.passRate !== null
                ? arm.passRate - baseline.passRate
                : null,
        deltaPassed: arm.passCount - baseline.passCount,
        deltaTokens:
            arm.unknownUsageCount || baseline.unknownUsageCount
                ? null
                : armTokens(arm) - armTokens(baseline),
        deltaSeconds: arm.seconds - baseline.seconds,
    };
}

export function dimensionEffects(run: Run) {
    const paths = Object.keys(run.spec.vary ?? {});

    if (!paths.length || run.spec.arms.length === 1) {
        return [];
    }

    const trials = run.trials
        .filter((t) => t.phase === "done")
        .map((trial) => ({
            trial,
            config: caseConfiguration(
                run.spec,
                run.spec.arms[trial.arm]!,
                run.spec.cases[trial.caseIndex]!,
            ).config,
        }));

    return paths.flatMap((path) => {
        const values = new Map<string, Trial[]>();

        for (const { trial, config } of trials) {
            const value = JSON.stringify(dimensionValue(config, path));
            const group = values.get(value) ?? [];

            group.push(trial);
            values.set(value, group);
        }

        return [...values].map(([value, group]) => {
            const known = group.flatMap((trial) => (trial.usage === null ? [] : [trial.usage]));
            const { passRate } = observed(run, group);

            return {
                dimension: path,
                value,
                trials: group.length,
                passRate,
                meanTokens: known.length
                    ? known.reduce((sum, usage) => sum + tokens(usage), 0) / known.length
                    : null,
                unavailable: group.length - known.length,
            };
        });
    });
}

export function runSummary(run: RunView) {
    const { id, name, state, createdAt, templateId, templateRevision, rating, cost } = run;

    return {
        id,
        name,
        state,
        ...queueFields(run),
        createdAt,
        templateId,
        templateRevision,
        rating,
        cost,
        archived: Boolean(run.archived),
        subject: run.spec.subject,
        armCount: run.spec.arms.length,
        errorCount: run.trials.filter(({ outcome }) =>
            executionErrors.some((error) => error === outcome),
        ).length,
        fixedCases:
            state === "done"
                ? summarizeCases(run).filter(({ status }) => status === "fixed").length
                : 0,
        executorVersion: run.executorVersion,
        concurrency: run.concurrency ?? 1,
        networkAllow: run.trials.some(({ ev1b }) => ev1b?.network === "allow"),
        totalTrials: run.trials.length,
        finishedTrials: run.trials.filter(({ phase }) => phase === "done").length,
    };
}

function botReport({ ev1b }: Trial) {
    if (ev1b?.harness !== "bot") {
        return [];
    }

    const labels = (names?: string[]) => names?.join(", ") || "none";

    return [
        `Bot: ${ev1b.botName}; stubbed: ${labels(ev1b.stubbed)}; omitted: ${labels(ev1b.omitted)}`,
        ...(ev1b.image ? ["User image: " + ev1b.image] : []),
        ...(ev1b.settings ? ["Bot settings: " + JSON.stringify(ev1b.settings)] : []),
    ];
}

function describeTrial(run: Run, trial: Trial, answerChars: number): string {
    const arm = run.spec.arms[trial.arm]!.name;
    const testCase = run.spec.cases[trial.caseIndex]!.name;
    const answer = trial.answer?.slice(0, answerChars);
    const outcome = effectiveOutcome(run, trial) ?? trial.phase;
    const frozen = trial.commandChecks?.filter(({ frozenEntry }) => frozenEntry).length ?? 0;
    const lines = [
        `### ${testCase} / ${arm} #${trial.repetition}`,
        `Configuration SHA-256: ${trial.configHash ?? configurationHash(trial.materialized)}`,
        ...botReport(trial),
        `${outcome}${trial.detail ? ` — ${trial.detail}` : ""}`,
        ...(trial.commandChecks?.length
            ? [`Command checks: workspace-dependent (${frozen} frozen launchers).`]
            : []),
    ];

    if (trial.expected) {
        lines.push(`Expected failure: ${trial.expected}`);
    }

    if (trial.artifacts?.length) {
        lines.push(`Artifacts: ${trial.artifacts.map(({ relPath }) => relPath).join(", ")}`);
    }

    if (trial.diffSummary) {
        lines.push(`Changed files: ${trial.diffSummary.filesChanged}.`);
    }

    if (answer) {
        // Indent instead of using a fence model output could close.
        lines.push("", ...answer.split(/\r\n?|\n/).map((line) => `    ${line}`));

        if (trial.answer!.length > answer.length) {
            lines.push("", "[Answer excerpt; see run details for the retained answer.]");
        }
    }

    return lines.join("\n");
}

function toolDescriptionReport(run: Run, trials: Trial[]): string[] {
    const cells = new Map<string, string>();

    for (const { arm, caseIndex, ev1b } of trials) {
        const descriptions = ev1b?.toolDescriptions;

        if (descriptions && Object.keys(descriptions).length) {
            const heading = `${run.spec.arms[arm]!.name} / ${run.spec.cases[caseIndex]!.name}`;

            cells.set(heading, `### ${heading}\n\n    ${JSON.stringify(descriptions)}`);
        }
    }

    return cells.size ? ["## Tool description overrides", ...cells.values()] : [];
}

export function evalReport(
    run: RunView,
    summary: ReturnType<typeof evalSummary>,
    trials: Trial[],
    answerChars: number = limitRow("evalReportAnswerChars").default,
): string {
    const smoke = run.spec.arms.length === 1;
    const deltas = smoke ? "" : " Δ passed | Δ tokens | Δ seconds |";
    const deltaRules = smoke ? "" : "---|---|---|";
    const table = summary.arms.map((a) =>
        [
            a.name,
            `${a.passCount}/${a.judgedCount}${a.notJudgedCount ? ` (${a.notJudgedCount} unjudged)` : ""}`,
            `${a.checksPassed}/${a.checksTotal}`,
            `${a.totalInputTokens} / ${a.totalOutputTokens}`,
            `${a.cacheRead} / ${a.cacheWrite}`,
            a.unknownUsageCount,
            ...(smoke
                ? []
                : [a.deltaPassed, a.deltaTokens ?? "unknown", a.deltaSeconds?.toFixed(2)]),
            JSON.stringify(a.failures),
        ].join(" | "),
    );
    const effects = dimensionEffects(run);
    const human = run.rating ? `${run.rating.verdict} · ${run.rating.note}` : "not recorded";

    return (
        [
            `# Eval ${run.name} · ${run.id}`,
            `${run.state}${run.queuePosition ? ` #${run.queuePosition}` : ""}; ${run.spec.subject}`,
            `Executor ${run.executorVersion} · template ${run.templateRevision} · manifest ${run.manifestHash}`,
            smoke
                ? "Single-arm smoke run; no comparison."
                : "Descriptive comparison; no statistical significance claimed.",
            [
                `| Arm | Passed / judged | Checks | Input / output | Cache read / write | Unknown usage |${deltas} Failures |`,
                `|---|---|---|---|---|---|${deltaRules}---|`,
                ...table.map((row) => `| ${row} |`),
            ].join("\n"),
            `Baseline: ${run.spec.baseline}. Totals exclude unknown usage; that does not mean zero spend.`,
            ...(effects.length
                ? [
                      `## Dimension effects\nAverages over retained cells.\n\n${JSON.stringify(effects, null, 2)}`,
                  ]
                : []),
            ...toolDescriptionReport(run, trials),
            smoke ? "## Trials" : "## Paired trials",
            ...trials.map((trial) => describeTrial(run, trial, answerChars)),
            `Human verdict: ${human}`,
            "No profile, skill or setting has been promoted.",
        ].join("\n\n") + "\n"
    );
}
