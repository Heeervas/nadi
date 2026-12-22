/** Evals compares prompt and skill variants with owner-approved isolated model calls or temporary Docker trials. */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
    defineExtension,
    defineTool,
    hook,
    section,
    ToolTask,
    type ConversationId,
    type Tx,
    type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { bool, int, map, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-schema";
import {
    toolSection,
    type ApprovalAnswer,
    type ExtensionWeb,
    type NadiHost,
    type WebMethod,
    type WebRequest,
} from "../extension-runtime/host.ts";
import {
    denyInTime,
    EVERY_TIME_APPROVAL,
    NOBODY_IN_TIME,
    NOT_SHOWN,
} from "../nadi/tools/approvals.ts";
import { appendOutputFooter, formatDuration } from "../nadi/tools/resource-signals.ts";
import { downloadArtifact, removeRunArtifacts, writeReport } from "./nadi-evals/artifacts.ts";
import { EvalError, evalError, readFrozenConfig, type FrozenConfig } from "./nadi-evals/config.ts";
import { SandboxCleanupError } from "./nadi-evals/sandbox.ts";
import { requestSpeedHook } from "../models/providers/request-speed.ts";
import { TRIAL_EXTENSION_NAME, trialToolDescriptionsHook } from "./nadi-evals/trial-worker.ts";
import { defaultSettings, frozenFolder, settingsPatch } from "./nadi-evals/workspace.ts";
import { effectiveOutcome, evalReport, evalSummary, runSummary } from "./nadi-evals/report.ts";
import {
    approvalReason,
    approvalSubject,
    clampInt,
    EVAL_GUIDE,
    evalCardOf,
    evalCardProgress,
    formatList,
    formatRunSummary,
    formatRunTrials,
    formatSingleTrial,
    formatTemplate,
    type EvalCard,
} from "./nadi-evals/tool-views.ts";
import { SessionsDoc } from "../storage/docs.ts";
import { appendRevision, regradeRun } from "./nadi-evals/regrade.ts";
import {
    checkConversation,
    readOwnerRuns,
    rejectQueued,
    RunConflict,
    RunNotFound,
    RunsDoc,
    selectRun,
    dequeue,
    clearQueue,
} from "./nadi-evals/queue.ts";
import { runSnapshot, type CaseRating, type RunView } from "./nadi-evals/run-record.ts";
import { parseEval, prepareTemplate } from "./nadi-evals/template.ts";
import {
    caseRatingLabels,
    dockerApprovalBudget,
    EvalRunner,
    preview,
    savePreview,
    saveTemplate,
    SettingsDoc,
    templates,
    TemplatesDoc,
    updateTemplateLifecycle,
    verdicts,
    type Rating,
    type Run,
    type Template,
} from "./nadi-evals/runner.ts";
import { limitRow, type LimitReader } from "../runtime/limits.ts";

function field(body: WebRequest["body"], key: string): string {
    const value = body[key];

    return typeof value === "string" ? value : evalError(`${key} must be a string.`);
}

function optionalField(body: WebRequest["body"], key: string): string | undefined {
    return body[key] === undefined ? undefined : field(body, key);
}

function optionalConversationId(body: WebRequest["body"]): string | undefined {
    const value = body.conversationId;

    if (value === undefined) {
        return undefined;
    }

    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
        return String(value);
    }

    return typeof value === "string" ? value : evalError("conversationId must be a string.");
}

function source(host: NadiHost, id?: string): ConversationId {
    if (id === undefined) {
        return (
            host.ownerDefaultConversationId() ??
            evalError("Open an owner session before previewing an eval.")
        );
    }

    const number = Number(id);

    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(number)) {
        return evalError("Invalid conversationId.");
    }

    return number as ConversationId;
}

function findTemplate(all: Template[], id: string, revision?: string): Template {
    const template = all.find((template) => template.id === id);

    if (!template) {
        throw new RunNotFound("No such eval template.");
    }

    const expected = revision?.trim() || undefined;

    if (expected !== undefined && expected !== template.revision) {
        throw new RunConflict("The template revision changed; reload it before previewing.");
    }

    return template;
}

function ratingOf(body: WebRequest["body"]): Rating {
    const verdict = verdicts.find((verdict) => verdict === body.verdict);
    const note = field(body, "note");

    if (!verdict || Buffer.byteLength(note) > 4096) {
        return evalError("Expected a verdict and a note of at most 4 KiB.");
    }

    return { verdict, note };
}

function caseRatingOf(run: Run, body: WebRequest["body"]): CaseRating {
    const { caseIndex } = body;
    const label = caseRatingLabels.find((item) => item === body.label);
    const note = optionalField(body, "note") ?? "";

    if (
        typeof caseIndex !== "number" ||
        !Number.isInteger(caseIndex) ||
        !run.spec.cases[caseIndex] ||
        !label ||
        Buffer.byteLength(note) > 4096
    ) {
        return evalError("Expected valid caseIndex, label, and note of at most 4 KiB.");
    }

    const requested = optionalField(body, "challengerArm");
    const arms = run.spec.arms.filter(({ name }) => name !== run.spec.baseline);
    const challengerArm = requested ?? (arms.length === 1 ? arms[0]!.name : undefined);

    if (
        challengerArm === undefined
            ? arms.length > 0
            : !arms.some(({ name }) => name === challengerArm)
    ) {
        evalError("Specify a valid challengerArm for this run (none for single-arm smoke runs).");
    }

    const rating = { caseIndex, label, note, ratedAt: Date.now() };

    return challengerArm === undefined ? rating : { ...rating, challengerArm };
}

const readRuns = (request: WebRequest, id?: string) =>
    readOwnerRuns(request, request.context, request.user.id, id);

function ownerRoute(web: ExtensionWeb) {
    return (method: WebMethod, path: string, handle: (request: WebRequest) => unknown) => {
        web.route(
            method,
            path,
            async (request) => {
                try {
                    return await handle(request);
                } catch (error) {
                    if (error instanceof EvalError) {
                        throw web.error(400, error.message);
                    }

                    if (error instanceof RunNotFound) {
                        throw web.error(404, error.message);
                    }

                    if (error instanceof RunConflict) {
                        throw web.error(409, error.message);
                    }

                    throw error;
                }
            },
            { access: "owner" },
        );
    };
}

function pageNumber(raw: string | null, minimum: number, fallback: number): number {
    if (raw === null) {
        return fallback;
    }

    const parsed = Number(raw);

    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed < minimum || parsed > 256) {
        return evalError(`Report pagination must be an integer between ${minimum} and 256.`);
    }

    return parsed;
}

const cellOf = ({ caseIndex, arm }: { caseIndex: number; arm: number }) =>
    `${caseIndex + 1}-${arm + 1}`;

async function hydratePreviewTrials(run: Run, trials: Run["trials"]) {
    if (run.executorVersion !== "ev1b-v1" || run.state !== "preview" || !run.runDir) {
        return trials;
    }

    const cache = new Map<string, FrozenConfig>();

    return Promise.all(
        trials.map(async (trial) => {
            if (!trial.configHash) {
                return trial;
            }

            const key = `${cellOf(trial)}:${trial.configHash}`;
            let frozen = cache.get(key);

            if (!frozen) {
                frozen = await readFrozenConfig(
                    frozenFolder(run.runDir!, cellOf(trial)),
                    trial.configHash,
                );
                cache.set(key, frozen);
            }

            return {
                ...trial,
                materialized: {
                    ...trial.materialized,
                    systemPrompt: frozen.systemPrompt,
                    prompt: frozen.prompt,
                },
                previewChecks: frozen.checks,
                previewAssertions: frozen.assertions,
            };
        }),
    );
}

async function reportPage(run: RunView, query: URLSearchParams, answerChars?: number) {
    const hash = query.get("manifestHash");

    if (hash !== null && hash !== run.manifestHash) {
        throw new RunConflict("The report does not match the requested manifest.");
    }

    if (query.get("card") === "1") {
        return evalCardProgress(run);
    }

    const offset = pageNumber(query.get("offset"), 0, 0);
    const limit = pageNumber(query.get("limit"), 1, 256);
    const rawTrials = run.trials.slice(offset, offset + limit);
    const trials = (await hydratePreviewTrials(run, rawTrials)).map((trial) =>
        trial.phase === "done" ? { ...trial, outcome: effectiveOutcome(run, trial) } : trial,
    );
    const summary = evalSummary(run);

    return {
        run: {
            ...run,
            approvalBudget: dockerApprovalBudget(run),
            caseRatings: run.caseRatings ?? [],
            revisions: run.revisions ?? [],
            trials,
        },
        summary,
        markdown: evalReport(run, summary, rawTrials, answerChars),
    };
}

async function persistPreview(
    run: Run,
    commit: (save: (tx: Tx) => Promise<void>) => Promise<unknown>,
) {
    try {
        await commit((tx) => savePreview(tx, run));
    } catch (error) {
        // A disconnected request can be uncertain; never remove a preview that may already be committed.
        if (run.runDir && (error instanceof RunConflict || error instanceof RunNotFound)) {
            await rm(run.runDir, { force: true, recursive: true });
        }

        throw error;
    }
}

function registerDraftRoutes(host: NadiHost, route: ReturnType<typeof ownerRoute>) {
    route("GET", "templates", async (request) => {
        const existing = (await request.snapshot(TemplatesDoc, request.context))?.templates;
        const defaultId = host.ownerDefaultConversationId();

        return {
            templates: existing ?? (await request.commit(templates)),
            defaultConversationId: defaultId === undefined ? null : String(defaultId),
        };
    });
    route("POST", "templates", async ({ body, commit }) => {
        const prepared = prepareTemplate(field(body, "name"), field(body, "markdown"));
        const expectedRevision = optionalField(body, "expectedRevision");

        await commit((tx) => saveTemplate(tx, prepared.template, expectedRevision));

        return prepared;
    });
    route("GET", "settings", async (request) => ({
        settings: (await request.snapshot(SettingsDoc, request.context)) ?? defaultSettings(),
    }));
    route("POST", "settings", async ({ body, commit }) => ({
        settings: await commit(async (tx) => {
            const current = await tx.doc(SettingsDoc);
            const next = await settingsPatch(current, body);

            Object.assign(current, next);

            return next;
        }),
    }));
    route("POST", "preview", async ({ body, commit, user, signal, snapshot, context }) => {
        const conversationId = source(host, optionalConversationId(body));
        const template = findTemplate(
            await commit(templates),
            field(body, "templateId"),
            optionalField(body, "templateRevision"),
        );

        await commit((tx) => checkConversation(tx, String(conversationId)));

        const settings = (await snapshot(SettingsDoc, context)) ?? defaultSettings();
        const run = await preview(
            host,
            template,
            user.id,
            conversationId,
            settings,
            body.concurrency,
            signal,
        );

        await persistPreview(run, commit);

        return {
            run: {
                ...run,
                approvalBudget: dockerApprovalBudget(run),
                trials: await hydratePreviewTrials(run, run.trials),
            },
        };
    });
}

function archiveField(body: WebRequest["body"]) {
    const { archived } = body;

    return typeof archived === "boolean" ? archived : evalError("archived must be a boolean.");
}

function registerLifecycleRoutes(route: ReturnType<typeof ownerRoute>, runner: EvalRunner) {
    route("POST", "runs/:id/dequeue", async ({ params, user, commit }) => ({
        run: await commit((tx) => dequeue(tx, params.id!, user.id)),
    }));
    route("POST", "queue/clear", ({ user, commit }) => commit((tx) => clearQueue(tx, user.id)));
    route("POST", "runs/:id/archive", async ({ params, body, user, commit }) => {
        const archived = archiveField(body);

        await commit((tx) => runner.archive(tx, params.id!, user.id, archived));

        return { archived };
    });
    route("DELETE", "runs/:id", async (request) => {
        const { params, user, commit } = request;

        await runner.queue.retryCleanup(params.id!, user.id);
        const run = await commit((tx) => runner.remove(tx, params.id!, user.id));

        // The record is already gone; a vanished or unsafe artifact directory cannot undo that.
        await removeRunArtifacts(run).catch(() => {});

        return { deleted: true };
    });
    route("POST", "templates/:id/archive", async ({ params, body, commit }) => {
        const archived = archiveField(body);

        await commit((tx) => updateTemplateLifecycle(tx, params.id!, archived));

        return { archived };
    });
    route("DELETE", "templates/:id", async ({ params, commit }) => {
        await commit((tx) => updateTemplateLifecycle(tx, params.id!));

        return { deleted: true };
    });
}

function registerCaseRoutes(route: ReturnType<typeof ownerRoute>) {
    route("POST", "runs/:id/case-rating", async ({ params, body, user, commit }) => {
        const run = await commit(async (tx) => {
            const stored = selectRun((await tx.doc(RunsDoc)).runs, params.id!, user.id);

            rejectQueued(stored);

            if (stored.state === "preview" || stored.state === "running") {
                throw new RunConflict("Rate cases after the eval finishes, pauses or is stopped.");
            }

            const rating = caseRatingOf(stored, body);

            stored.caseRatings = (stored.caseRatings ?? []).filter(
                ({ caseIndex, challengerArm }) =>
                    caseIndex !== rating.caseIndex || challengerArm !== rating.challengerArm,
            );
            stored.caseRatings.push(rating);

            return runSnapshot(stored);
        });

        return { run, summary: evalSummary(run) };
    });

    async function regradeInput(request: WebRequest, run: Run) {
        const { body } = request;

        if (
            ["answerChecks", "assertions", "checks", "caseChecks"].some(
                (key) => body[key] !== undefined,
            )
        ) {
            return body;
        }

        const saved = (await request.snapshot(TemplatesDoc, request.context))?.templates;
        const current = saved?.find(({ id }) => id === run.templateId);
        const { cases, answerChecks, assertions, checks } = current
            ? parseEval(current.markdown)
            : run.spec;
        const caseChecks = Object.fromEntries(
            cases
                .filter(
                    ({ name, answerChecks }) =>
                        answerChecks?.length && run.spec.cases.some((item) => item.name === name),
                )
                .map(({ name, answerChecks }) => [name, { answerChecks }]),
        );

        return {
            ...(answerChecks?.length ? { answerChecks } : {}),
            ...(assertions?.length ? { assertions } : {}),
            ...(checks?.length ? { checks } : {}),
            ...(Object.keys(caseChecks).length ? { caseChecks } : {}),
            ...(body.note === undefined ? {} : { note: body.note }),
        };
    }

    route("POST", "runs/:id/regrade", async (request) => {
        const id = request.params.id!;
        const run = selectRun(await readRuns(request, id), id, request.user.id);
        const draft = await regradeRun(run, await regradeInput(request, run));

        return request.commit((tx) => appendRevision(tx, run, draft));
    });
}

function registerRunRoutes(
    host: NadiHost,
    web: ExtensionWeb,
    route: ReturnType<typeof ownerRoute>,
    runner: EvalRunner,
) {
    route("GET", "runs", async (request) => ({
        runs: (await readRuns(request)).map(runSummary).reverse(),
    }));
    route("GET", "runs/:id", async (request) => {
        const id = request.params.id!;
        const run = selectRun(await readRuns(request, id), id, request.user.id);

        return reportPage(run, request.query, host.limit?.("evalReportAnswerChars"));
    });

    for (const mode of ["approve", "resume"] as const) {
        route("POST", `runs/:id/${mode}`, async (request) => {
            const { params, body, user, commit } = request;
            const hash = field(body, "manifestHash");

            if (mode === "resume") {
                await runner.queue.retryCleanup(params.id!, user.id);
            }

            return {
                run: await commit((tx) => runner.admit(tx, params.id!, user.id, mode, hash)),
            };
        });
    }

    route("POST", "runs/:id/stop", async ({ params, user, commit }) => {
        const run = await commit((tx) => runner.stop(tx, params.id!, user.id));

        runner.abort(run.id);

        return { run };
    });
    route("POST", "runs/:id/rate", async ({ params, body, user, commit }) => {
        const run = await commit((tx) => runner.rate(tx, params.id!, user.id, ratingOf(body)));

        await writeReport(run, host.limit?.("evalReportAnswerChars")).catch(() => {});

        return { run };
    });
    route("GET", "runs/:id/trials/:trialId/artifact", async (request) => {
        const { id, trialId } = request.params;
        const run = selectRun(await readRuns(request, id!), id!, request.user.id);

        return downloadArtifact(
            web,
            run,
            trialId!,
            request.query.get("path"),
            request.query.get("download") === "1",
        );
    });
}

async function evalActor(
    host: NadiHost,
    api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "snapshot">,
    ctx: Context,
) {
    const owner = await host.ownerEvalActor(api.conversationId, api.taskId);

    if (owner === undefined) {
        throw new Error(
            "Evals tools require a direct message from the owner or an owner-tracked delegation.",
        );
    }

    const meta = (await api.snapshot(SessionsDoc, ctx))?.items[String(api.conversationId)];

    if (meta === undefined || meta.groupRoom !== undefined) {
        throw new Error(
            "Evals tools are not available in Groups or shared rooms. Ask the owner in a private chat instead.",
        );
    }

    return owner;
}

const reply = (data: object, evalCard?: EvalCard) => ({
    output: [{ type: "text" as const, text: JSON.stringify(data) }],
    ...(evalCard && { details: { evalCard } }),
});

const readOnly = <T extends object>(tool: T) =>
    Object.assign(tool, { annotations: { readOnlyHint: true } });

type EvalPreviewMemo = {
    runId: string;
    manifestHash: string;
    cost: Run["cost"];
    requiresEV1b: string[];
    subject: string;
    reason: string;
    card?: EvalCard;
};

type EvalRunArgs = {
    templateId?: string;
    templateRevision?: string;
    spec?: { name?: string; markdown: string };
    concurrency?: number;
    previewOnly?: boolean;
};

function adhocTemplate({ name = "", markdown }: NonNullable<EvalRunArgs["spec"]>) {
    const slug = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .slice(0, 33);

    return prepareTemplate(`adhoc-${slug}${randomUUID().slice(0, 8)}`, markdown).template;
}

async function resolveRunTemplate(
    api: ToolExecutionApi,
    { templateId, templateRevision, spec }: EvalRunArgs,
) {
    if ((templateId === undefined) === (spec === undefined)) {
        return evalError("Provide exactly one of templateId or spec.");
    }

    if (spec !== undefined) {
        if (templateRevision !== undefined) {
            return evalError("templateRevision cannot be used with an inline spec.");
        }

        return adhocTemplate(spec);
    }

    return findTemplate(
        await api.commit(templates, BACKGROUND_CONTEXT),
        templateId!.trim(),
        templateRevision,
    );
}

async function freezeChatPreview(
    host: NadiHost,
    api: ToolExecutionApi,
    args: EvalRunArgs,
    owner: string,
    ctx: Context,
) {
    const template = await resolveRunTemplate(api, args);
    const settings = (await api.snapshot(SettingsDoc, ctx)) ?? defaultSettings();
    const { conversationId: chat } = api;
    const { abortSignal: signal } = ctx;
    const run = await preview(host, template, owner, chat, settings, args.concurrency, signal);

    await persistPreview(run, (save) =>
        api.commit(async (tx) => {
            if (args.spec !== undefined) {
                await saveTemplate(tx, template);
            }

            await save(tx);
        }, BACKGROUND_CONTEXT),
    );

    return api.memo<EvalPreviewMemo>(
        "noid-evals.preview",
        {
            runId: run.id,
            manifestHash: run.manifestHash,
            cost: run.cost,
            requiresEV1b: run.requiresEV1b,
            subject: approvalSubject(run),
            reason: approvalReason(run),
            card: evalCardOf(run),
        },
        ctx,
    );
}

function approvedReply(run: RunView, approvedBy: string, next: string) {
    return reply(
        {
            runId: run.id,
            state: run.state,
            queuePosition: run.queuePosition,
            approved: true,
            approvedBy,
            manifestHash: run.manifestHash,
            cost: run.cost,
            next,
        },
        evalCardOf(run),
    );
}

async function launchApprovedPreview(
    host: NadiHost,
    runner: EvalRunner,
    api: ToolExecutionApi,
    ctx: Context,
    { saved, owner, approvedBy }: { saved: EvalPreviewMemo; owner: string; approvedBy: string },
) {
    if (runner.disposed || !host.hasExtension("noid-evals")) {
        throw new Error("Evals was turned off while waiting for approval.");
    }

    if ((await evalActor(host, api, ctx)) !== owner || NOT_SHOWN.test(saved.subject)) {
        throw new Error(
            "This eval approval can no longer be allowed. Review the saved preview in Eval Lab.",
        );
    }

    const block = host.toolCheck
        ? (await host.toolCheck(api.conversationId, "eval_run", ctx, api.taskId))?.block
        : (await host.toolsAllowed(api.conversationId, ctx))("eval_run")
          ? undefined
          : "eval_run was turned off while waiting for approval.";

    if (block) {
        throw new Error(block);
    }

    try {
        const started = await api.commit(
            (tx) => runner.admit(tx, saved.runId, owner, "approve", saved.manifestHash),
            BACKGROUND_CONTEXT,
        );

        if (started.state === "queued") {
            return approvedReply(
                started,
                approvedBy,
                "Eval queued. It will start automatically when the current eval finishes.",
            );
        }

        return approvedReply(started, approvedBy, "Eval started. Open Eval Lab to watch progress.");
    } catch (error) {
        if (error instanceof RunConflict) {
            const runs = await readOwnerRuns(api, ctx, owner, saved.runId);
            const existing = runs.find((item) => item.id === saved.runId && item.ownerId === owner);

            if (existing && existing.state !== "preview") {
                return approvedReply(existing, approvedBy, "Eval is already active or finished.");
            }
        }

        throw error;
    }
}

async function requestEvalApproval(
    host: NadiHost,
    api: ToolExecutionApi,
    saved: EvalPreviewMemo,
    ctx: Context,
) {
    const previous = await api.memo<ApprovalAnswer>("noid-evals.approval", ctx);

    if (previous !== undefined) {
        return previous;
    }

    const id = `${EVERY_TIME_APPROVAL}eval:${saved.runId}:${saved.manifestHash.slice(0, 16)}:${api.taskId}:${api.callId}`;
    const timer = denyInTime(host.approvals, id);

    try {
        const asked = await host.approvals.request(
            {
                id,
                conversationId: api.conversationId,
                taskId: api.taskId,
                callId: api.callId,
                tool: "eval_run",
                ownerOnly: true,
                subject: saved.subject,
                reason: saved.reason,
                createdAt: Date.now(),
            },
            ctx,
        );

        return await api.memo<ApprovalAnswer>("noid-evals.approval", asked, ctx);
    } finally {
        clearTimeout(timer);
    }
}

const PREVIEW_NEXT = {
    preview: "Inspect the preview and tap Approve & Run in Eval Lab.",
    denied: "Not started. The preview remains saved in Eval Lab.",
    timed_out: "Approval timed out. The preview remains saved in Eval Lab.",
};

function previewReply(saved: EvalPreviewMemo, answer: ApprovalAnswer | undefined, card: EvalCard) {
    const { runId, manifestHash, cost, requiresEV1b } = saved;
    const denied = answer?.by === NOBODY_IN_TIME ? "timed_out" : "denied";
    const state = answer ? denied : "preview";
    const extra = answer ? { approved: false, deniedBy: answer.by } : { requiresEV1b };

    return reply(
        { runId, manifestHash, cost, next: PREVIEW_NEXT[state], state: "preview", ...extra },
        { ...card, state, previewOnly: !answer },
    );
}

async function executeEvalRun(
    host: NadiHost,
    runner: EvalRunner,
    args: EvalRunArgs,
    api: ToolExecutionApi,
    ctx: Context,
) {
    const owner = await evalActor(host, api, ctx);
    const saved =
        (await api.memo<EvalPreviewMemo>("noid-evals.preview", ctx)) ??
        (await freezeChatPreview(host, api, args, owner, ctx));

    const previewOnly = args.previewOnly === true;
    const answer = previewOnly ? undefined : await requestEvalApproval(host, api, saved, ctx);

    if (!answer?.allow) {
        return previewReply(
            saved,
            answer,
            saved.card ??
                evalCardOf(
                    selectRun((await api.snapshot(RunsDoc, ctx))?.runs ?? [], saved.runId, owner),
                ),
        );
    }

    return launchApprovedPreview(host, runner, api, ctx, { saved, owner, approvedBy: answer.by });
}

function limitReader(host: NadiHost): LimitReader {
    return (key) => host.limit?.(key) ?? limitRow(key).default;
}

function evalTools(host: NadiHost, runner: EvalRunner) {
    const evalList = readOnly(
        defineTool({
            name: "eval_list",
            description:
                "List saved eval templates (id, name, revision) and recent runs (compact summaries, newest first). Use before eval_get or eval_report.",
            parameters: obj({
                kind: opt(oneOf(["all", "templates", "runs"])),
                limit: opt(int({ minimum: 1, maximum: 50 })),
            }),
            replay: "safe",
            execute: async ({ kind, limit }, api, ctx) => {
                const owner = await evalActor(host, api, ctx);
                const selectedKind = kind ?? "all";
                const maxRuns = clampInt(limit, 1, 50, 10);
                const allTemplates =
                    selectedKind === "runs" ? [] : await api.commit(templates, BACKGROUND_CONTEXT);
                const allRuns =
                    selectedKind === "templates" ? [] : await readOwnerRuns(api, ctx, owner);

                return reply(formatList(allTemplates, allRuns, selectedKind, maxRuns));
            },
        }),
    );

    const evalGet = readOnly(
        defineTool({
            name: "eval_get",
            description:
                "Read an eval template (or seeded example `skill-text-ab` / `docker-skill-deliverable`) with its revision and bounded Markdown slice.",
            parameters: obj({
                templateId: str(),
                offset: opt(int({ minimum: 0 })),
                maxChars: opt(int({ minimum: 200, maximum: limitRow("evalTemplateChars").max })),
            }),
            replay: "safe",
            execute: async ({ templateId, offset, maxChars }, api, ctx) => {
                await evalActor(host, api, ctx);

                const existing = await api.commit(templates, BACKGROUND_CONTEXT);
                const template = findTemplate(existing, templateId);

                return reply(formatTemplate(template, offset ?? 0, maxChars, limitReader(host)));
            },
        }),
    );

    const evalDraft = defineTool({
        name: "eval_draft",
        description:
            "Validate and save an Evals Markdown template with one nadi-eval JSON fence. Omit expectedRevision when creating a new template; supply it when updating an existing template. Saving does not run trials.",
        parameters: obj({ name: str(), markdown: str(), expectedRevision: opt(str()) }),
        replay: "unsafe",
        execute: async ({ name, markdown, expectedRevision }, api, ctx) => {
            await evalActor(host, api, ctx);

            const { template, requiresEV1b } = prepareTemplate(name, markdown);
            const revision = expectedRevision?.trim() || undefined;

            await api.commit((tx) => saveTemplate(tx, template, revision), BACKGROUND_CONTEXT);

            return reply({ templateId: template.id, revision: template.revision, requiresEV1b });
        },
    });

    const evalRun = defineTool({
        name: "eval_run",
        description:
            "Freeze an eval preview from either a saved templateId OR an inline spec ({ name?, markdown }) and raise an owner-only approval card in chat to launch it immediately (Deny keeps the preview saved). Set previewOnly: true to freeze without asking.",
        parameters: obj({
            templateId: opt(str()),
            templateRevision: opt(str()),
            spec: opt(obj({ name: opt(str()), markdown: str() })),
            concurrency: opt(int({ minimum: 1, maximum: 4 })),
            previewOnly: opt(bool()),
        }),
        replay: "unsafe",
        execute: (args, api, ctx) => executeEvalRun(host, runner, args, api, ctx),
    });

    const evalReportTool = readOnly(
        defineTool({
            name: "eval_report",
            description:
                "Read an eval run incrementally: default view `summary` returns paired arm metrics, owner rating/note and compact trial index; use `trials` (paginated) or `trial` + trialId for deep inspection.",
            parameters: obj({
                runId: str(),
                view: opt(oneOf(["summary", "trials", "trial"])),
                trialId: opt(str()),
                offset: opt(int({ minimum: 0, maximum: 256 })),
                limit: opt(int({ minimum: 1, maximum: 50 })),
                maxAnswerChars: opt(int({ minimum: 0, maximum: limitRow("evalAnswerChars").max })),
            }),
            replay: "safe",
            execute: async ({ runId, view, trialId, offset, limit, maxAnswerChars }, api, ctx) => {
                const owner = await evalActor(host, api, ctx);
                const run = selectRun(await readOwnerRuns(api, ctx, owner, runId), runId, owner);
                const selectedView = view ?? "summary";

                if (selectedView === "trials") {
                    return reply(formatRunTrials(run, offset ?? 0, limit ?? 10, limitReader(host)));
                }

                if (selectedView === "trial") {
                    if (!trialId) {
                        return evalError("trialId is required when view is `trial`.");
                    }

                    return reply(
                        formatSingleTrial(run, trialId, maxAnswerChars, limitReader(host)),
                    );
                }

                return reply(formatRunSummary(run, limitReader(host)));
            },
        }),
    );

    return [evalList, evalGet, evalDraft, evalRun, evalReportTool];
}

function brokerTool(host: NadiHost, runner: EvalRunner) {
    const { active } = runner.worker;

    return defineTool({
        name: "eval_mcp",
        description: "List this trial's approved MCP tools, or call one listed tool by exact name.",
        parameters: obj({
            action: oneOf(["list", "call"]),
            name: opt(str()),
            args: opt(map(unknown())),
        }),
        callers: ["model", "tools"],
        replay: "unsafe",
        async execute({ action, name, args }, api, ctx) {
            const current = active.get(api.conversationId);

            if (
                current?.effective.network !== "allow" ||
                current.effective.harness === "bot" ||
                !current.mcpTools.length ||
                !host.mcpEval.isEnabled()
            ) {
                throw new Error("MCP is not available in this eval trial.");
            }

            const grants = current.effective.mcp;

            if (action === "list") {
                const { tools } = await host.mcpEval.list(grants);

                return reply({
                    tools: tools.filter((tool) =>
                        current.mcpTools.some(
                            (pin) =>
                                pin.name === tool.name &&
                                pin.generation === tool.generation &&
                                pin.digest === tool.digest,
                        ),
                    ),
                });
            }

            const pinned = name ? current.mcpTools.find((tool) => tool.name === name) : undefined;

            if (action !== "call" || !pinned) {
                throw new Error("This eval trial has not granted that MCP tool.");
            }

            return host.mcpEval.call(grants, pinned.name, args ?? {}, api, ctx, {
                generation: pinned.generation,
                digest: pinned.digest,
            });
        },
    });
}

function trialExtension(host: NadiHost, runner: EvalRunner) {
    const { active, started } = runner.worker;

    return defineExtension({
        name: TRIAL_EXTENSION_NAME,
        tools: [brokerTool(host, runner)],
        sections: [
            section(
                "eval-context",
                ({ conversationId }) => active.get(conversationId)?.systemPrompt || undefined,
            ),
        ],
        hooks: [
            requestSpeedHook(),
            trialToolDescriptionsHook(active),
            ...(host.trialVisionHook ? [host.trialVisionHook()] : []),
            hook(ToolTask, {
                afterTool(call, result, api) {
                    if (call.parent !== undefined) {
                        return undefined;
                    }

                    const current = active.get(api.conversationId);
                    const startedAt = started.get(api.conversationId);

                    if (current === undefined || startedAt === undefined) {
                        return undefined;
                    }

                    const elapsedMs = Math.max(0, api.now() - startedAt);
                    const limitMs = current.effective.limits.maxSeconds * 1000;

                    return appendOutputFooter(
                        result,
                        `[Eval: elapsed ${formatDuration(elapsedMs)} / ${formatDuration(limitMs)}]`,
                    );
                },
            }),
        ],
    });
}

export default function createEvals(host: NadiHost, web?: ExtensionWeb) {
    if (
        typeof host.evalCommit !== "function" ||
        typeof host.completeIsolated !== "function" ||
        typeof host.isolatedModelProblem !== "function" ||
        typeof host.isDirectOwnerTurn !== "function" ||
        typeof host.ownerEvalActor !== "function" ||
        typeof host.ownerDefaultConversationId !== "function" ||
        typeof host.registerConversationEnv !== "function" ||
        (typeof web?.binary !== "function" && web !== undefined)
    ) {
        throw new Error("Evals needs a server restart before it can be used.");
    }

    const runner = new EvalRunner(host);

    if (web !== undefined) {
        const route = ownerRoute(web);

        registerDraftRoutes(host, route);
        registerRunRoutes(host, web, route, runner);
        registerCaseRoutes(route);
        registerLifecycleRoutes(route, runner);
        web.onDispose(() => runner.dispose());
        runner.queue.start();

        if (existsSync(new URL("./nadi-evals-ui/index.js", import.meta.url))) {
            web.client("nadi-evals-ui", { access: "owner" });
        }
    }

    setImmediate(() => {
        // Docker can be unavailable; a slow probe must not hold extension load or Nadi startup.
        void runner.reapOrphans().catch((error: unknown) => {
            if (error instanceof SandboxCleanupError) {
                host.notice("warning", error.message, "owner");
            }
        });
    });

    return [
        defineExtension({
            name: "noid-evals",
            tasks: [runner.task],
            tools: evalTools(host, runner),
            sections: [toolSection("nadi-evals-guide", "eval_draft", () => EVAL_GUIDE)],
        }),
        trialExtension(host, runner),
    ];
}
