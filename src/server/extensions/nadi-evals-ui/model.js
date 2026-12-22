export const CONCURRENCY_OPTIONS = [1, 2, 3, 4];
export const RUN_VERDICTS = ["better", "same", "worse", "inconclusive"];
export const CASE_LABELS = [
    { code: "a_better", label: "A better" },
    { code: "b_better", label: "B better" },
    { code: "same", label: "Same" },
    { code: "both_bad", label: "Both bad" },
    { code: "cant_tell", label: "Can't tell" },
];
export const OUTCOME_ORDER = {
    broke: 0,
    error: 1,
    flaky: 2,
    fixed: 3,
    same: 4,
    not_judged: 5,
    pending: 6,
};
export const OUTCOME_LABEL = {
    broke: "Broke",
    error: "Error",
    flaky: "Flaky",
    fixed: "Fixed",
    same: "Same",
    not_judged: "Not judged",
    pending: "Pending",
};
const RUN_STATE_LABEL = {
    preview: "Draft",
    queued: "Queued",
    running: "Running",
    paused: "Paused",
    done: "Done",
    cancelled: "Cancelled",
};

export const STARTER_MARKDOWN = [
    "# Eval suite",
    "",
    "Describe what this experiment compares.",
    "",
    "```nadi-eval",
    JSON.stringify(
        {
            subject: "Compare baseline vs treatment prompt",
            base: { limits: { maxTokens: 512, maxSeconds: 60 } },
            arms: [
                { name: "baseline", baseline: true, overrides: {} },
                {
                    name: "treatment",
                    overrides: {
                        instructions: { prompt: "Be concise and return direct answers." },
                    },
                },
            ],
            runs: 1,
            cases: [
                {
                    name: "case-1",
                    task: "Summarize the primary objective in one clear sentence.",
                },
            ],
        },
        null,
        2,
    ),
    "```",
    "",
].join("\n");

const ERROR_OUTCOMES = new Set(["model error", "tool call", "limit", "interrupted"]);
const FENCE_RE = /```(?:nadi-eval|noid-eval)\s*\r?\n([\s\S]*?)```/i;

export const shortHash = (v) => (typeof v === "string" && v ? v.slice(0, 8) : "—");
export const clampConcurrency = (v) =>
    Number.isInteger(Number(v)) && Number(v) >= 1 ? Math.min(4, Number(v)) : 1;
export const parseRepoRoots = (text) =>
    String(text ?? "")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

export function formatWhen(value, short = false) {
    if (!value && value !== 0) {
        return "";
    }

    const d = new Date(value);

    if (Number.isNaN(d.getTime())) {
        return "";
    }

    return short
        ? d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
        : d.toLocaleString();
}

export function runsForSuite(runs, suiteId) {
    return runs.filter((run) => run.templateId === suiteId);
}

export const isLiveRun = (run) => run?.state === "running" || run?.state === "queued";

export function runStatusTone(run) {
    switch (run.state) {
        case "running":
            return "ev-pill--running";
        case "queued":
            return "ev-pill--queued";
        case "done":
            return (run.errorCount ?? 0) > 0 ? "ev-pill--error" : "ev-pill--done";
        case "paused":
        case "cancelled":
            return "ev-pill--warn";
        default:
            return "ev-pill--draft";
    }
}

export function readProgress(run, summary) {
    const trials = run.trials ?? [];
    const total = summary?.totalTrials ?? run.cost?.trials ?? trials.length;
    const done = summary?.completedTrials ?? trials.filter((t) => t.phase === "done").length;

    return { total, done };
}

export function runStatusLabel(run) {
    const state = RUN_STATE_LABEL[run.state] ?? run.state;

    if (run.state === "queued" && run.queuePosition) {
        return `${state} #${run.queuePosition}`;
    }

    if (run.state !== "done") {
        return state;
    }

    const outcome = run.fixedCases ? `Fixed ${run.fixedCases}` : state;

    return run.rating?.verdict ?? (run.errorCount ? "Errors" : outcome);
}

export function suiteRunSummary(runs) {
    const active = runs.filter((run) => !run.archived);
    const latest = active[0];

    if (!latest) {
        return runs.length ? `${runs.length} archived` : "Never run";
    }

    const hours = Math.max(0, Math.floor((Date.now() - latest.createdAt) / 3600000));
    const age = hours >= 24 ? `${Math.floor(hours / 24)}d` : `${hours || "<1"}h`;
    const count = active.length === 1 ? "1 run" : `${active.length} runs`;

    return `${count} · last ${age} ago · ${runStatusLabel(latest)}`;
}

export function groupRuns(runs, templates, suiteId, filter, search) {
    const names = new Map(templates.map(({ id, name }) => [id, name]));
    const groups = new Map();
    const query = search.trim().toLowerCase();

    for (const run of runs) {
        const id = run.templateId;
        const name = names.get(id) ?? run.name ?? id;

        if (suiteId && suiteId !== id) {
            continue;
        }

        if (
            Boolean(run.archived) !== (filter === "Archived") ||
            (filter === "Errors" && !run.errorCount)
        ) {
            continue;
        }

        if (
            query &&
            ![name, run.subject, run.id].some((value) => value?.toLowerCase().includes(query))
        ) {
            continue;
        }

        if (!groups.has(id)) {
            groups.set(id, { id, name, items: [] });
        }

        groups.get(id).items.push(run);
    }

    return [...groups.values()];
}

export function formatBytes(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
        return "—";
    }

    const units = ["B", "KB", "MB", "GB"];
    let size = bytes;
    let i = 0;

    while (size >= 1024 && i < units.length - 1) {
        size /= 1024;
        i += 1;
    }

    return i === 0 ? `${size} B` : `${size.toFixed(1)} ${units[i]}`;
}

export function formatTokens(n) {
    if (typeof n !== "number" || !Number.isFinite(n)) {
        return "unknown";
    }

    if (n >= 1_000_000) {
        return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
    }

    return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
}

export function formatUsageLine(u) {
    if (!u || (typeof u.input !== "number" && typeof u.output !== "number")) {
        return "usage unknown";
    }

    return `${formatTokens(u.input)} in / ${formatTokens(u.output)} out`;
}

export function normalizeSettings(raw) {
    return {
        evalsRoot: typeof raw?.evalsRoot === "string" ? raw.evalsRoot : "",
        repoRoots: Array.isArray(raw?.repoRoots) ? raw.repoRoots.map(String).filter(Boolean) : [],
        concurrency: clampConcurrency(raw?.concurrency ?? 1),
    };
}

export function formatSandboxLine(sb) {
    if (!sb) {
        return "default";
    }

    const ram = sb.memoryMax != null ? formatBytes(sb.memoryMax) : "—";
    const cpus =
        sb.cpuQuota != null ? (sb.cpuQuota / 100).toFixed(sb.cpuQuota % 100 === 0 ? 0 : 2) : "—";

    return `${ram} RAM · ${cpus} CPU · ${sb.timeoutSeconds != null ? `${sb.timeoutSeconds}s` : "—"}`;
}

export function formatLimitsLine(lim) {
    if (!lim) {
        return "default";
    }

    const parts = [
        lim.preset || "",
        lim.maxRounds != null ? `${lim.maxRounds} rounds` : "",
        lim.maxTokens != null ? `${formatTokens(lim.maxTokens)} tok` : "",
        lim.maxSeconds != null ? `${lim.maxSeconds}s` : "",
    ].filter(Boolean);

    return parts.join(" · ") || "default";
}

export function collectConfigValues(spec, trials) {
    const models = new Set();
    let network = "deny";

    const visit = (cfg) => {
        if (!cfg || typeof cfg !== "object") {
            return;
        }

        if (cfg.model) {
            models.add(cfg.model);
        }

        if (cfg.network === "allow") {
            network = "allow";
        }
    };

    for (const t of trials ?? []) {
        visit(t?.materialized);
        visit(t?.ev1b ?? t?.ev1bConfig);
    }

    visit(spec?.base);
    (spec?.arms ?? []).forEach((a) => visit(a?.overrides));
    (spec?.cases ?? []).forEach((c) => visit(c?.requirements));

    return { models: [...models], network };
}

export function uniqueFrozenTrials(spec, trials) {
    const arms = spec?.arms ?? [];
    const cases = spec?.cases ?? [];
    const seen = new Map();

    for (const trial of trials ?? []) {
        const key = `${trial.caseIndex}:${trial.arm}`;
        const hit = seen.get(key);

        if (hit) {
            hit.count += 1;
            continue;
        }

        seen.set(key, {
            key,
            armName: arms[trial.arm]?.name ?? `Arm ${trial.arm + 1}`,
            caseName: cases[trial.caseIndex]?.name ?? `Case ${trial.caseIndex + 1}`,
            materialized: trial.materialized ?? {},
            ev1b: trial.ev1b ?? trial.ev1bConfig ?? null,
            count: 1,
        });
    }

    return [...seen.values()];
}

function suiteCases(spec) {
    const hasGlobal = [spec.checks, spec.assertions, spec.answerChecks, spec.traceChecks].some(
        (checks) => checks?.length,
    );

    return (Array.isArray(spec.cases) ? spec.cases : []).map((c, i) => ({
        name: c?.name || `case-${i + 1}`,
        task: String(c?.task ?? ""),
        hasChecks: hasGlobal || Boolean(c?.answerChecks?.length),
        hasStart: Boolean(c?.start),
    }));
}

function requiresDocker(spec, cases) {
    return Boolean(
        spec.base?.sandbox ||
        spec.base?.network ||
        [spec.checks, spec.assertions, spec.traceChecks].some((checks) => checks?.length) ||
        spec.artifacts ||
        spec.base?.tools?.agent?.length ||
        cases.some((c) => c.hasStart),
    );
}

function buildSuiteSummary(spec) {
    const cases = suiteCases(spec);
    const arms = (Array.isArray(spec.arms) ? spec.arms : []).map((a, i) => ({
        name: a?.name || `arm-${i + 1}`,
        baseline: Boolean(a?.baseline || a?.name === spec.baseline),
    }));
    const checkedCount = cases.filter((c) => c.hasChecks).length;

    return {
        subject: typeof spec.subject === "string" ? spec.subject : "",
        arms,
        runs: typeof spec.runs === "number" ? spec.runs : 1,
        cases,
        checkedCount,
        reviewCount: cases.length - checkedCount,
        model: spec.base?.model ?? "",
        limits: spec.base?.limits ?? null,
        network: spec.base?.network ?? "deny",
        isEv1b: requiresDocker(spec, cases),
    };
}

export function parseSuitePreview(markdown) {
    const match = FENCE_RE.exec(String(markdown ?? ""));

    if (!match) {
        return null;
    }

    try {
        const spec = JSON.parse(match[1]);

        return spec && typeof spec === "object" ? buildSuiteSummary(spec) : null;
    } catch {
        return null;
    }
}

function failedTrialChecks({ checks = [], fileAssertions = [], commandChecks = [] }) {
    return (
        checks.some((check) => !check.passed) ||
        fileAssertions.some((check) => !check.passed) ||
        commandChecks.some((check) => check.exitCode !== 0 || Boolean(check.error))
    );
}

export function honestTrialStatus(trial) {
    if (trial?.phase !== "done") {
        return "pending";
    }

    const { outcome, checks, commandChecks, fileAssertions } = trial;

    if (ERROR_OUTCOMES.has(outcome)) {
        return "error";
    }

    if (outcome === "not_judged") {
        return "not_judged";
    }

    if (outcome === "failed" || outcome === "expected") {
        return "failed";
    }

    if (!checks?.length && !commandChecks?.length && !fileAssertions?.length) {
        return "not_judged";
    }

    return failedTrialChecks(trial) ? "failed" : "passed";
}

function summarizeArmTrials(trials) {
    const c = { passed: 0, failed: 0, not_judged: 0, error: 0, pending: 0 };

    for (const t of trials) {
        c[honestTrialStatus(t)] += 1;
    }

    const judged = c.passed + c.failed;
    const total = trials.length;
    const label =
        judged > 0
            ? `${c.passed}/${judged}`
            : c.error > 0
              ? `err ${c.error}/${total}`
              : c.pending === total
                ? "pending"
                : "not judged";

    return {
        ...c,
        judged,
        total,
        label,
        judgedCount: judged,
        k: judged,
        passAll: c.passed === judged,
        passAny: c.passed > 0,
    };
}

function classifySingle(a) {
    if (a.error > 0) {
        return "error";
    }

    if (a.judged === 0) {
        return a.pending || !a.total ? "pending" : "not_judged";
    }

    return a.passed === a.judged ? "same" : a.passed === 0 ? "broke" : "flaky";
}

const hasMixedResults = ({ passed, judged }) => passed > 0 && passed < judged;

function classifyPaired(a, b) {
    if (a.error || b.error) {
        return "error";
    }

    if (a.pending || b.pending || !a.total || !b.total) {
        return "pending";
    }

    if (!a.judged || !b.judged) {
        return "not_judged";
    }

    if (hasMixedResults(b)) {
        return "flaky";
    }

    const rA = a.passed / a.judged;
    const rB = b.passed / b.judged;

    if (rB !== rA) {
        return rB < rA ? "broke" : "fixed";
    }

    return hasMixedResults(a) ? "flaky" : "same";
}

function caseEvidence(outcome, a, b, isSingle) {
    if (isSingle && !["pending", "not_judged", "error"].includes(outcome)) {
        return `Checks passed on ${a.label} judged trials.`;
    }

    return (
        {
            pending: "Waiting for trials to finish.",
            not_judged: "No deterministic check. Compare replies and record your label.",
            error: "At least one trial hit an execution, model, or limit error.",
            broke: `Regression: A passed ${a.label}, B passed ${b.label}.`,
            fixed: `Improved: A passed ${a.label}, B passed ${b.label}.`,
            flaky: `Inconsistent across repeats: A ${a.label}, B ${b.label}.`,
        }[outcome] ?? `Matched on deterministic checks: A ${a.label}, B ${b.label}.`
    );
}

export function normalizeCaseLabel(raw) {
    const val = typeof raw === "string" ? raw : raw?.label;

    return val ? (CASE_LABELS.find((x) => x.code === val || x.label === val) ?? null) : null;
}

function findServerRating(run, idx, challenger) {
    const ratings = run?.caseRatings;

    if (!ratings) {
        return null;
    }

    if (Array.isArray(ratings)) {
        const hit = ratings.find(
            (r) => r.caseIndex === idx && (r.challengerArm ?? null) === challenger,
        );

        return normalizeCaseLabel(hit);
    }

    return normalizeCaseLabel(ratings[String(idx)] ?? ratings[idx]);
}

function averageTokens(arms, index) {
    const arm = arms.find((entry) => entry.index === index) ?? arms[index];
    const count = arm?.completedCount ?? arm?.totalCount ?? 0;

    if (!arm || !count || arm.unknownUsageCount > 0) {
        return null;
    }

    return ((arm.totalInputTokens ?? 0) + (arm.totalOutputTokens ?? 0)) / count;
}

function tokenDeltaLabel(summary, baseIdx, challengerIdx) {
    const arms = summary?.arms ?? [];
    const base = averageTokens(arms, baseIdx);
    const challenger = averageTokens(arms, challengerIdx);

    if (!base || challenger === null) {
        return "";
    }

    const pct = Math.round(((challenger - base) / base) * 100);

    return `${pct > 0 ? "+" : ""}${pct}% tok/trial`;
}

function resolveArmPair(run, summary, challengerIndex) {
    const specArms = run?.spec?.arms ?? [];
    const baseIdx = Math.max(
        0,
        specArms.findIndex((a) => a.name === (summary?.baseline ?? run?.spec?.baseline)),
    );
    const others = specArms.map((_, i) => i).filter((i) => i !== baseIdx);
    const challengerIdx = others.includes(challengerIndex) ? challengerIndex : (others[0] ?? null);

    return {
        baseIdx,
        challengerIdx,
        challengers: others.map((i) => ({ index: i, name: specArms[i].name })),
        armAName: specArms[baseIdx]?.name ?? "Baseline",
        armBName: challengerIdx !== null ? (specArms[challengerIdx]?.name ?? "Challenger") : null,
        isSingleArm: specArms.length <= 1,
    };
}

function armCell(serverCase, arm) {
    const cell = serverCase?.arms?.find((item) => item.arm === arm);

    if (!cell) {
        return { label: "pending", k: 0, judgedCount: 0 };
    }

    const { k, judgedCount, passCount, notJudgedCount, status } = cell;
    const error = k - judgedCount - notJudgedCount;
    const label = judgedCount
        ? `${passCount}/${judgedCount}`
        : ({
              not_judged: "not judged",
              incomplete: error ? `err ${error}/${cell.totalCount}` : "pending",
          }[status] ?? "pending");

    return { ...cell, label };
}

function caseOutcome(status, a, b) {
    if (status === "incomplete") {
        return [a, b].some((cell) => cell.k > cell.judgedCount + cell.notJudgedCount)
            ? "error"
            : "pending";
    }

    return { passed: "same", failed: "broke" }[status] ?? status ?? "pending";
}

function hasCaseVerdict(outcome, label) {
    const deterministic = ["broke", "fixed", "flaky", "same"].includes(outcome);

    return deterministic || Boolean(label && label.code !== "cant_tell");
}

function caseProjection(cases, idx, pair, trialsA, trialsB) {
    if (!Array.isArray(cases)) {
        const statsA = summarizeArmTrials(trialsA);
        const statsB = summarizeArmTrials(trialsB);
        const classify = pair.isSingleArm ? classifySingle : classifyPaired;

        return { statsA, statsB, outcome: classify(statsA, statsB) };
    }

    const serverCase = cases.find((entry) => entry.caseIndex === idx);
    const verdict = pair.isSingleArm
        ? serverCase
        : serverCase?.comparisons?.find((entry) => entry.challengerArm === pair.armBName);
    const statsA = armCell(serverCase, pair.armAName);
    const statsB = armCell(serverCase, pair.armBName);

    return {
        statsA,
        statsB,
        outcome: caseOutcome(verdict?.status, statsA, statsB),
        humanRating: verdict?.humanRating,
    };
}

function buildCaseRow({ run, summary, pair, localLabels }, specCase, idx) {
    const trials = (run.trials ?? []).filter((t) => t.caseIndex === idx);
    const trialsA = trials.filter((t) => t.arm === pair.baseIdx);
    const trialsB = trials.filter((t) => t.arm === pair.challengerIdx);
    const { statsA, statsB, outcome, humanRating } = caseProjection(
        summary?.cases,
        idx,
        pair,
        trialsA,
        trialsB,
    );
    const humanLabel =
        normalizeCaseLabel(humanRating) ??
        findServerRating(run, idx, pair.armBName) ??
        normalizeCaseLabel(localLabels?.[idx]);

    return {
        caseIndex: idx,
        name: specCase?.name ?? `case-${idx + 1}`,
        prompt: specCase?.task ?? trialsA[0]?.materialized?.prompt ?? "",
        repeatsA: statsA.label,
        repeatsB: pair.isSingleArm ? null : statsB.label,
        evidence: caseEvidence(outcome, statsA, statsB, pair.isSingleArm),
        outcome,
        humanLabel,
        trialsA,
        trialsB,
        statsA,
        statsB,
        isJudged: hasCaseVerdict(outcome, humanLabel),
    };
}

function countOutcomes(rows) {
    const counts = Object.fromEntries(
        [...Object.keys(OUTCOME_ORDER), "judged", "unjudged"].map((key) => [key, 0]),
    );

    for (const r of rows) {
        counts[r.outcome] = (counts[r.outcome] ?? 0) + 1;

        if (r.isJudged) {
            counts.judged += 1;
        } else if (r.outcome === "not_judged") {
            counts.unjudged += 1;
        }
    }

    return counts;
}

function passRates(rows, key) {
    const cells = rows.map((row) => row[key]).filter(({ judgedCount }) => judgedCount > 0);
    const k = cells[0]?.k;

    if (!k || cells.some((cell) => cell.k !== k)) {
        return { passAll: null, passAny: null, passK: null };
    }

    const rate = (flag) =>
        cells.every((cell) => typeof cell[flag] === "boolean")
            ? `${Math.round((cells.filter((cell) => cell[flag]).length / cells.length) * 100)}%`
            : null;

    return { passAll: rate("passAll"), passAny: rate("passAny"), passK: k };
}

export function deriveRunModel(run, summary, labelsByArm, challengerIndex) {
    const pair = resolveArmPair(run, summary, challengerIndex);
    const localLabels = labelsByArm?.[pair.armBName ?? ""];
    const rows = (run?.spec?.cases ?? [])
        .map((c, i) => buildCaseRow({ run, summary, pair, localLabels }, c, i))
        .sort(
            (a, b) =>
                OUTCOME_ORDER[a.outcome] - OUTCOME_ORDER[b.outcome] || a.caseIndex - b.caseIndex,
        );

    return {
        pair,
        rows,
        counts: countOutcomes(rows),
        ...passRates(rows, pair.isSingleArm ? "statsA" : "statsB"),
        tokenDelta: tokenDeltaLabel(summary, pair.baseIdx, pair.challengerIdx),
    };
}
