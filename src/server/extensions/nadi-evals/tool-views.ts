import { clipMiddle } from "../../nadi/tools/approvals.ts";
import { CODEMODE_HINT } from "./config.ts";
import type { Artifact } from "./artifacts.ts";
import type { CommandCheck } from "./checks.ts";
import {
    checkResults,
    effectiveOutcome,
    dimensionEffects,
    evalSummary,
    runSummary,
} from "./report.ts";
import { queueFields, type RunView } from "./run-record.ts";
import { dockerApprovalBudget, type Run, type Template, type Trial } from "./runner.ts";
import {
    detectEV1bRequirements,
    parseEval,
    type EvalSpec,
    type TrialConfiguration,
} from "./template.ts";
import { defaultLimit, type LimitReader } from "../../runtime/limits.ts";

export const EVAL_GUIDE = [
    "Evals tools run isolated prompt/model (EV1a) or ephemeral Docker (EV1b) comparisons with explicit owner approval.",
    "Granted tools only, in private owner chats or eligible owner-tracked delegations, never Groups. Saved results: eval_list then eval_report only.",
    "Workflow: eval_list -> eval_get (inspect a template or seeded example `skill-text-ab` / `docker-skill-deliverable`) -> eval_draft (validate & save; pass expectedRevision on edits) -> eval_run (takes templateId OR inline spec { name?, markdown }; freezes preview and raises an owner-only approval card in chat to launch, or set previewOnly: true) -> eval_report (starts compact; drill down with view: `trials` or `trial` + trialId).",
    "Template format: Markdown with exactly one ```nadi-eval JSON block.",
    "Top-level keys: subject, base, arms ([{name, overrides, baseline?}]) OR vary ({path: [values]}) + optional exclude, baseline?, runs (1..20), cases ([{name, task, history?, start?, requirements?, expectedFailure?, answerChecks?}]), checks? ([{command, seconds?}]), assertions? ([{path, exists?, contains?}]), answerChecks? ([{contains}|{regex,flags?}|{schema}]), artifacts? ({paths?, includeChanged?, bundle?}), evaluatorOnly?.",
    "Defer new cases until you inspect authorized real traces of the behavior; otherwise give only the failure hypothesis, intended comparison and evidence needed. Pair action with a near miss. Same natural task across arms, no rule hints. EV1b prepends instructions.prompt to user input; instructions.profilePrompt replaces profile text. Keep grading keys private.",
    "Grade final state. Test a valid alternative and a plausible wrong output. EV1b: use frozen evaluator/ checks (e.g. python3 /home/nadi/evaluator/check.py), not editable tests alone. frozenEntry doesn't cover dependencies. No checks: not_judged, not success.",
    "EV1b `traceChecks`: [{tool, min?, max?, resultKind?: text|image|error} | {order: [{tool, args?: {contains}|{regex}, resultKind?}, ...]}]. Inclusive counts; no bounds means at least one. Require order only by contract: 2–10 steps, intervening calls allowed. Args are clipped summaries; call order isn't completion order. See eval_report trial verdicts and calls. Gaps can't prove absence.",
    "Trial config (base/overrides/requirements): model (`provider/modelId`), thinking, profile, instructions.{prompt,profilePrompt,files}, skills.{add,replace,remove,include,preload}, tools.agent, mcp, settings.{codemode,compaction}, fast (boolean, supported models only), network (`deny`|`allow`), sandbox.{memoryMax,cpuQuota,timeoutSeconds}, limits.{preset,maxTokens,maxOutputTokens,maxRounds,maxSeconds}, memory (`none`|{cards}).",
    "EV1b defaults to minimal. Set harness: 'bot' for isolated profile prompts and tools; live effects are stubbed or omitted, no MCP or live delegation. Auxiliary calls share the trial limits.",
    "Bot-only settings: toolSearch (boolean) adds/removes tool_search independently of Codemode. codemodeInlineTokens (0–20000) requires codemode: true and a non-deferred Codemode-only tool. visionMode: native, describe or on-demand. classifyModel: available provider/modelId with classify selected.",
    "Optional cases[].image attaches one relative image from that case’s start.fixture to the user message (bot harness with read; PNG, JPEG, GIF or WebP up to 5 MiB).",
    "Bot-only cases[].recall: seed synthetic originals, not live history. Select only chat_search (sessionId + chat), session_read (sessions) or bot_delegate (receipts). Require answerChecks and traceChecks [{source:{tool,sessionId,entryId,end}}] for an earlier search then reads through end (exclusive UTF-16). Reports also require receipt id; for missing reports use {tool,id,unavailable:true}.",
    "Optional cases[].history requires harness: 'bot' on every arm: 1–100 synthetic messages {role: 'user'|'assistant', text}, oldest first, up to 300 UTF-16 units per text. This seeds chat_search (query and optional limit only), not real Recall.",
    "Use one arm for a smoke run. EV1b accepts local tools read, write, edit, bash, find, grep, ls, vision_analyze, classify; `tools.agent: []` clears inherited local tools.",
    CODEMODE_HINT + " Only bot arms with Codemode enabled may list it explicitly.",
    "Use `tools.descriptions: {toolName: wording}` to override descriptions only for tools that arm loads.",
    "EV1b `limits.preset` is `quick`, `standard` (when limits are omitted), or `deep`, with explicit values overriding the preset. `maxTokens` counts total tokens including cache; `maxOutputTokens` counts output only. Both are cumulative across a trial. In EV1a they are aliases for one per-call output cap. Opt-in compaction counts towards EV1b time and token limits.",
    'Use `skills.include` to freeze host packages for on-demand reading; it does not preload them by itself. Pass `tools.agent: ["read"]` if read is not inherited, and `skills.preload: []` to clear inherited profile preloads.',
    "EV1b inline skills.add/replace don't bundle supports. Forced loads don't test discovery. Chat eval_report omits the frozen system prompt. If accessible, compare prompts and preloads in Eval Lab preview → Inspect frozen inputs. Support contents aren't proved; mark gaps unverified.",
    "One run per arm is smoke only. Compare repeated matched cases against a baseline within approved limits (at most 256 trials). Inspect per-case losses before declaring a gain.",
    "Limits: only harness: 'bot' can simulate bot_delegate (start, status, read, list). Select it explicitly in tools.agent; it is never inherited. No live delegations, live session_* tools or real delegation reports; `judge` is reserved for EV2.",
    "For authorized handoff return templateId + revision. A caller with eval_run can pin it with templateRevision when requesting owner approval.",
].join("\n");

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

function fitRows<T>(rows: Iterable<T>, available: number): T[] {
    const fitted: T[] = [];

    for (const row of rows) {
        // The envelope already includes the empty array; reserve one byte for the comma.
        available -= jsonBytes(row) + 1;

        if (available < 0) {
            break;
        }

        fitted.push(row);
    }

    return fitted;
}

function clip(text: string | undefined, max: number) {
    if (text === undefined) {
        return { text: undefined, totalChars: 0, truncated: false };
    }

    return {
        text: text.length > max ? text.slice(0, max) : text,
        totalChars: text.length,
        truncated: text.length > max,
    };
}

export function clampInt(
    value: number | undefined,
    min: number,
    max: number,
    fallback: number,
): number {
    if (value === undefined) {
        return fallback;
    }

    return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function formatList(
    allTemplates: readonly Template[],
    allRuns: readonly RunView[],
    kind: "all" | "templates" | "runs",
    limit: number,
) {
    const out: Record<string, unknown> = {};

    if (kind !== "runs") {
        out.templates = allTemplates.map(({ id, name, revision, updatedAt }) => ({
            id,
            name,
            revision,
            updatedAt,
        }));
    }

    if (kind !== "templates") {
        const latest = [...allRuns].reverse();

        out.totalRuns = latest.length;
        out.runs = latest.slice(0, limit).map((run) => {
            const base = runSummary(run);

            return {
                id: base.id,
                name: base.name,
                templateId: base.templateId,
                state: base.state,
                ...queueFields(run),
                executorVersion: base.executorVersion,
                totalTrials: base.totalTrials,
                finishedTrials: base.finishedTrials,
                createdAt: base.createdAt,
                ...(base.rating === undefined
                    ? {}
                    : {
                          rating: {
                              verdict: base.rating.verdict,
                              hasNote: base.rating.note !== "",
                          },
                      }),
            };
        });
    }

    return out;
}

export function formatTemplate(
    template: Template,
    offset: number,
    maxChars: number | undefined,
    limit: LimitReader = defaultLimit,
) {
    const most = limit("evalTemplateChars");
    const cap = clampInt(maxChars ?? most, 200, most, most);
    const start = clampInt(offset, 0, template.markdown.length, 0);
    const slice = template.markdown.slice(start, start + cap);
    let requiresEV1b: string[] = [];

    try {
        requiresEV1b = detectEV1bRequirements(parseEval(template.markdown));
    } catch {
        requiresEV1b = [];
    }

    return {
        id: template.id,
        name: template.name,
        revision: template.revision,
        updatedAt: template.updatedAt,
        requiresEV1b,
        offset: start,
        totalChars: template.markdown.length,
        truncated: start + slice.length < template.markdown.length,
        markdown: slice,
    };
}

function trialIndexRow(run: Run, trial: Trial) {
    const checks = checkResults(trial);
    const outcome = effectiveOutcome(run, trial);

    return {
        id: trial.id,
        case: run.spec.cases[trial.caseIndex]?.name ?? String(trial.caseIndex),
        arm: run.spec.arms[trial.arm]?.name ?? String(trial.arm),
        rep: trial.repetition,
        phase: trial.phase,
        ...(outcome === undefined ? {} : { outcome }),
        checksPassed: checks.filter(Boolean).length,
        checksTotal: checks.length,
        ...(trial.artifacts?.length ? { artifacts: trial.artifacts.length } : {}),
        ...(trial.diffSummary ? { filesChanged: trial.diffSummary.filesChanged } : {}),
    };
}

function compactArtifact({ name, relPath, kind, mime, bytes }: Artifact) {
    return { name, relPath, kind, mime, bytes };
}

function compactCommandCheck(check: CommandCheck, max: number) {
    const clipped = clip(check.log, max);

    return { ...check, log: clipped.text ?? "", truncated: check.truncated || clipped.truncated };
}

function trialSummaryRow(run: Run, trial: Trial, limit: LimitReader) {
    const preview = clip(trial.answer, limit("evalPreviewChars"));
    const detail = limit("evalDetailChars");

    return {
        ...trialIndexRow(run, trial),
        detail: trial.detail?.slice(0, detail),
        expected: trial.expected?.slice(0, detail),
        toolDescriptions: trial.ev1b?.toolDescriptions,
        seconds: trial.seconds === undefined ? undefined : Number(trial.seconds.toFixed(2)),
        rounds: trial.rounds,
        usage: trial.usage,
        commandChecks: trial.commandChecks?.map(({ log: _log, command, error, ...check }) => ({
            ...check,
            command: command.slice(0, detail),
            error: error?.slice(0, detail),
        })),
        fileAssertions: trial.fileAssertions?.map(({ contains, detail: found, ...assertion }) => ({
            ...assertion,
            contains: contains?.slice(0, detail),
            detail: found?.slice(0, detail),
        })),
        artifacts: trial.artifacts?.map(compactArtifact),
        answerPreview: preview.text,
        answerTruncated: preview.text === undefined ? undefined : preview.truncated,
    };
}

export function formatRunSummary(run: RunView, limit: LimitReader = defaultLimit) {
    const detail = limit("evalDetailChars");
    const most = limit("evalViewBytes");
    const effects = dimensionEffects(run).map((effect) => ({
        ...effect,
        value: effect.value?.slice(0, detail),
    }));
    const summary = evalSummary(run);
    const { arms, cases, ...totals } = summary;
    const header = {
        run: {
            id: run.id,
            name: run.name,
            subject: run.spec.subject,
            ...queueFields(run),
            state: run.state,
            executorVersion: run.executorVersion,
            templateId: run.templateId,
            templateRevision: run.templateRevision,
            manifestHash: run.manifestHash,
            concurrency: run.concurrency ?? 1,
            createdAt: run.createdAt,
            cost: run.cost,
            rating: run.rating ?? null,
        },
        summary,
        ...(effects.length ? { dimensionEffects: effects } : {}),
        trialsIndex: [] as ReturnType<typeof trialIndexRow>[],
    };
    const index = run.trials.map((trial) => trialIndexRow(run, trial));
    const complete = { ...header, trialsIndex: index };

    if (jsonBytes(complete) <= most) {
        return complete;
    }

    if (jsonBytes(header.run) > 10_000) {
        header.run.subject = header.run.subject.slice(0, detail);

        if (header.run.rating) {
            header.run.rating = {
                ...header.run.rating,
                note: header.run.rating.note.slice(0, detail),
            };
        }
    }

    const bounded = {
        ...header,
        summary: { ...totals, arms: [] as typeof arms, cases: [] as typeof cases },
        dimensionEffects: [] as typeof effects,
        summaryTruncated: false,
        trialsIndexTruncated: false,
        totalTrials: run.trials.length,
    };

    // Preserve the baseline even if the arm metrics alone would fill the report.
    bounded.summary.arms = fitRows(
        [
            arms.find(({ isBaseline }) => isBaseline)!,
            ...arms.filter(({ isBaseline }) => !isBaseline),
        ],
        most - jsonBytes(bounded),
    );
    bounded.summary.cases = fitRows(cases, most - jsonBytes(bounded));
    bounded.dimensionEffects = fitRows(effects, most - jsonBytes(bounded));
    bounded.trialsIndex = fitRows(index, most - jsonBytes(bounded));
    bounded.trialsIndexTruncated = bounded.trialsIndex.length < index.length;
    bounded.summaryTruncated =
        bounded.summary.arms.length < arms.length ||
        bounded.summary.cases.length < cases.length ||
        bounded.dimensionEffects.length < effects.length ||
        header.run.subject !== run.spec.subject ||
        header.run.rating?.note !== run.rating?.note;

    return bounded;
}

export function formatRunTrials(
    run: Run,
    offset: number,
    limit: number,
    limits: LimitReader = defaultLimit,
) {
    const start = clampInt(offset, 0, run.trials.length, 0);
    const count = clampInt(limit, 1, 50, 10);
    const page = run.trials.slice(start, start + count);
    const envelope = {
        runId: run.id,
        state: run.state,
        totalTrials: run.trials.length,
        offset: start,
        limit: count,
        trials: [] as ReturnType<typeof trialIndexRow>[],
        nextOffset: run.trials.length,
        truncated: false,
    };
    const trials = fitRows(
        page.map((trial) => trialSummaryRow(run, trial, limits)),
        limits("evalViewBytes") - jsonBytes(envelope) - 1,
    );

    if (!trials.length && page[0]) {
        const next = start + 1;

        // One oversized row must not stall pagination. Dig into it by id.
        return {
            ...envelope,
            trials: [{ ...trialIndexRow(run, page[0]), detailsTruncated: true }],
            nextOffset: next < run.trials.length ? next : null,
            truncated: true,
        };
    }

    const next = start + trials.length;

    return {
        ...envelope,
        trials,
        nextOffset: next < run.trials.length ? next : null,
        truncated: trials.length < page.length,
    };
}

function fitTrialDetails(
    out: { rating: Run["rating"] | null; trial: Record<string, unknown> },
    details: Record<string, unknown>,
    limit: LimitReader,
) {
    const { trial } = out;

    if (out.rating && jsonBytes(out) > 10_000) {
        out.rating = { ...out.rating, note: out.rating.note.slice(0, limit("evalDetailChars")) };
        trial.detailsTruncated = true;

        if (jsonBytes(out) > limit("evalViewBytes")) {
            out.rating.note = "";
        }
    }

    for (const [key, value] of Object.entries(details)) {
        if (value === undefined) {
            continue;
        }

        trial[key] = value;

        if (jsonBytes(out) <= limit("evalViewBytes")) {
            continue;
        }

        delete trial[key];
        trial.detailsTruncated = true;

        if (key === "answer" && typeof value === "string") {
            trial.answer = value.slice(0, limit("evalDetailChars"));
            trial.answerTruncated = true;

            if (jsonBytes(out) > limit("evalViewBytes")) {
                delete trial.answer;
            }
        }
    }
}

function fitTrace(out: { trial: Record<string, unknown> }, trace: Trial["trace"], max: number) {
    if (!trace) {
        return;
    }

    const fitted = fitRows(trace, max - jsonBytes(out));

    out.trial.trace = fitted;
    out.trial.traceTruncated = fitted.length < trace.length;
}

function botDetails({ ev1b }: Trial) {
    if (!ev1b?.harness) {
        return {};
    }

    const { harness, botName, stubbed, omitted } = ev1b;

    return { harness, bot: botName, stubbed, omitted, settings: ev1b.settings, image: ev1b.image };
}

export function formatSingleTrial(
    run: Run,
    trialId: string,
    maxAnswerChars: number | undefined,
    limit: LimitReader = defaultLimit,
) {
    const trial = run.trials.find(({ id }) => id === trialId);

    if (trial === undefined) {
        throw new Error(`No trial ${trialId} in run ${run.id}.`);
    }

    const most = limit("evalAnswerChars");
    const cap = clampInt(maxAnswerChars, 0, most, most);
    const answer = clip(trial.answer, cap);
    const diff = clip(trial.diffSummary?.preview, limit("evalDiffChars"));
    const envelope = {
        runId: run.id,
        runState: run.state,
        rating: run.rating ?? null,
    };
    const details = {
        detail: trial.detail,
        expected: trial.expected,
        seconds: trial.seconds === undefined ? undefined : Number(trial.seconds.toFixed(2)),
        rounds: trial.rounds,
        traceChecks: trial.traceChecks,
        checks: trial.checks,
        ...botDetails(trial),
        toolDescriptions: trial.ev1b?.toolDescriptions,
        answer: answer.text,
        commandChecks: trial.commandChecks?.map((check) =>
            compactCommandCheck(check, limit("evalCheckLogChars")),
        ),
        fileAssertions: trial.fileAssertions,
        diffSummary: trial.diffSummary && {
            ...trial.diffSummary,
            preview: diff.text,
            truncated: trial.diffSummary.truncated || diff.truncated,
        },
        artifacts: trial.artifacts?.map(compactArtifact),
    };
    const row: Record<string, unknown> = {
        ...trialIndexRow(run, trial),
        configHash: trial.configHash,
        usage: trial.usage,
        answerTotalChars: answer.text === undefined ? undefined : answer.totalChars,
        answerTruncated: answer.text === undefined ? undefined : answer.truncated,
        // Reserve the empty trace envelope so only its rows compete for leftover space.
        ...(trial.trace && { trace: [], traceTruncated: false }),
        detailsTruncated: false,
    };
    const out = { ...envelope, trial: row };

    fitTrialDetails(out, details, limit);
    fitTrace(out, trial.trace, limit("evalViewBytes"));

    return out;
}

function reviewConfiguration(config: TrialConfiguration) {
    const { instructions, ...overrides } = config;

    return {
        ...overrides,
        instructions: instructions && {
            prompt: instructions.prompt,
            profilePrompt: instructions.profilePrompt,
            files: instructions.files && Object.keys(instructions.files),
        },
    };
}

function reviewStart(start: EvalSpec["cases"][number]["start"], pinnedRef?: string) {
    if (!start) {
        return "empty";
    }

    return "files" in start ? { files: Object.keys(start.files) } : { ...start, pinnedRef };
}

/** The frozen local tools each arm × case will run with, inherited ones included; EV1a trials have none. */
function frozenLocalTools({ spec, trials }: Run) {
    type Selection = Pick<NonNullable<Trial["ev1b"]>, "tools" | "settings" | "image">;
    const cells = new Map<string, Selection & { arm: string; case: string }>();

    for (const { arm, caseIndex, ev1b } of trials) {
        const key = `${arm}:${caseIndex}`;

        if (ev1b !== undefined && !cells.has(key)) {
            cells.set(key, {
                arm: spec.arms[arm]?.name ?? String(arm),
                case: spec.cases[caseIndex]?.name ?? String(caseIndex),
                tools: ev1b.tools,
                image: ev1b.image,
                settings: ev1b.settings,
            });
        }
    }

    return cells.size ? [...cells.values()] : undefined;
}

export type EvalCard = {
    runId: string;
    manifestHash: string;
    name: string;
    subject: string;
    arms: string[];
    caseCount: number;
    repeats: number;
    trials: number;
    mode: "computer" | "prompt";
    network: "allow" | "deny";
    queuePosition?: number;
    state: Run["state"] | "denied" | "timed_out";
    previewOnly: boolean;
};

export function evalCardOf(run: RunView): EvalCard {
    return {
        runId: run.id,
        manifestHash: run.manifestHash,
        name: run.name.slice(0, 64),
        subject: run.spec.subject.slice(0, 140),
        arms: run.spec.arms.slice(0, 8).map(({ name }) => name.slice(0, 48)),
        caseCount: run.spec.cases.length,
        repeats: run.spec.runs,
        trials: run.trials.length,
        mode: run.executorVersion === "ev1b-v1" ? "computer" : "prompt",
        network: run.trials.some(({ ev1b }) => ev1b?.network === "allow") ? "allow" : "deny",
        ...queueFields(run),
        state: run.state,
        previewOnly: false,
    };
}

function trialCardResult(run: Run, trial: Trial) {
    const outcome = effectiveOutcome(run, trial) ?? "not_judged";

    if (outcome === "failed" || outcome === "expected") {
        return "fail";
    }

    if (outcome === "passed") {
        return "pass";
    }

    return outcome === "not_judged" ? "unjudged" : "error";
}

export function evalCardProgress(run: RunView) {
    const finished = run.state === "done";

    return {
        ...queueFields(run),
        state: run.state,
        startedAt: run.trials.find(({ startedAt }) => startedAt !== undefined)?.startedAt,
        total: run.trials.length,
        settled: run.trials.filter(({ phase }) => phase === "done").length,
        summary: finished ? evalSummary(run) : undefined,
        cases: finished ? run.spec.cases.map(({ name }) => name) : [],
        trials: finished
            ? run.trials.map((trial) => ({
                  arm: trial.arm,
                  caseIndex: trial.caseIndex,
                  result: trialCardResult(run, trial),
              }))
            : [],
    };
}

export function approvalSubject(run: Run): string {
    const { spec } = run;
    const inputs = {
        runId: run.id,
        name: run.name,
        subject: spec.subject,
        executor: run.executorVersion,
        trials: run.trials.length,
        ...(dockerApprovalBudget(run) ?? { maxCalls: run.cost.maxCalls }),
        concurrency: run.concurrency ?? 1,
        models: [...new Set(run.trials.map(({ materialized }) => materialized.model))],
        network: run.trials.some(({ ev1b }) => ev1b?.network === "allow") ? "allow" : "deny",
        manifestHash: run.manifestHash,
        localTools: frozenLocalTools(run),
        base: reviewConfiguration(spec.base),
        arms: spec.arms.map(({ name, overrides }) => ({
            name,
            baseline: name === spec.baseline,
            overrides: reviewConfiguration(overrides),
        })),
        cases: spec.cases.map(
            ({ name, task, start, requirements, expectedFailure, answerChecks }, index) => ({
                name,
                task,
                start: reviewStart(
                    start,
                    run.trials.find(({ caseIndex }) => caseIndex === index)?.ev1b?.pinnedRef,
                ),
                requirements: requirements && reviewConfiguration(requirements),
                expectedFailure,
                answerChecks,
            }),
        ),
        checks: spec.checks?.map(({ command, seconds }) => ({ command, seconds: seconds ?? 30 })),
        assertions: spec.assertions,
        answerChecks: spec.answerChecks,
        traceChecks: spec.traceChecks,
        artifacts: spec.artifacts,
    };

    return clipMiddle(`Run eval "${run.name}"\n${JSON.stringify(inputs, null, 2)}`, 60_000);
}

export function approvalReason(run: Run): string {
    return `Approve & run eval preview ${run.id}. If the card cannot show the whole suite, deny it and inspect the saved preview on the Evals page. ${run.cost.caveat}`;
}
