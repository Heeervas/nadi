import { basename } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
    type ConversationId,
    type CompactionSettings,
    type TaskId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
    decideCapability,
    ownerForkStillPrivate,
    type TurnFacts,
    turnFacts,
} from "../nadi/tools/turn-origin.ts";
import { BackgroundDoc, type AntigravityScope } from "../storage/docs.ts";
import { HttpError } from "./errors.ts";
import {
    type IsolatedCompletion,
    type IsolatedCompletionResult,
    type NadiHost,
} from "../extension-runtime/host.ts";
import {
    type CompactionLimits,
    compactionReader,
    policyFor,
} from "../sessions/lifecycle/compaction.ts";
import { DelegationsDoc } from "../nadi/bots/coordination/delegations.ts";
import { samskaraOptedOut, samskaraTurnEligibility } from "../nadi/context/samskara-context.ts";
import { simulate } from "../triggers/program-test.ts";
import type { Bots } from "../nadi/bots/bots.ts";
import { sameThread } from "../nadi/bots/coordination/delegation-provenance.ts";
import { ownerOf, ownerProfileStart } from "../nadi/bots/owner.ts";
import { liveHostDevelopment, setupHostDevelopment } from "../nadi/computer/host-cutover.ts";
import { isolatedOutputCapProblem, resolveModel } from "../models/providers/models.ts";
import { makeImage } from "../nadi/images/images.ts";
import { testTranscription, transcribe } from "../nadi/function-models/transcription.ts";
import { conversationUpload, imageAnalyzer } from "../models/functions/tool-vision.ts";
import type { NadiApp } from "../app.ts";

const context = BACKGROUND_CONTEXT;

/** The app's live-turn and placement checks, shared by built-ins and the extension host. */
export class TurnCapability {
    readonly #app: NadiApp;
    readonly #codemodeSandbox: CodemodeSandbox;
    readonly #analyzeImage: ReturnType<typeof imageAnalyzer>;

    constructor(app: NadiApp, sandbox: CodemodeSandbox) {
        this.#app = app;
        this.#codemodeSandbox = sandbox;
        this.#analyzeImage = imageAnalyzer(app);
    }

    testProgram(home: ConversationId, id: string, body: Record<string, unknown>) {
        return simulate(this.#app, this.#codemodeSandbox, home, id, body);
    }

    isolatedModelProblem(spec: string): string | undefined {
        const ref = resolveModel(this.#app.models, spec, this.#app.signInNeeded);
        const model = this.#app.models.getModel(ref.provider, ref.modelId)!;

        return isolatedOutputCapProblem(model);
    }

    async completeIsolated(request: IsolatedCompletion): Promise<IsolatedCompletionResult> {
        const { conversationId, payerId, signal } = request;
        const ref = resolveModel(this.#app.models, request.model, this.#app.signInNeeded);
        const model = this.#app.models.getModel(ref.provider, ref.modelId)!;
        const capProblem = isolatedOutputCapProblem(model);

        if (capProblem !== undefined) {
            throw new Error(capProblem);
        }

        const why = this.#app.spend.heldBack(conversationId, payerId);

        if (why !== undefined) {
            throw new Error(why);
        }

        signal.throwIfAborted();

        const reply = await this.#app.models.completeSimple(
            model,
            {
                systemPrompt: request.systemPrompt,
                messages: [{ role: "user", content: request.prompt, timestamp: this.#app.now() }],
            },
            {
                reasoning: request.thinking === "off" ? undefined : request.thinking,
                maxTokens: request.maxOutputTokens,
                maxRetries: 0,
                cacheRetention: "none",
                signal,
            },
        );
        const { input, output, cacheRead, cacheWrite, totalTokens, cost } = reply.usage;
        const reported = input + output + cacheRead + cacheWrite + totalTokens + cost.total > 0;

        if (reported) {
            // The spend recorder commits in its own background context, even on provider error or Stop.
            await this.#app.spend.recordModelUsage(conversationId, payerId, reply);
        }

        return {
            text: reply.content
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join(""),
            stopReason: reply.stopReason,
            ...(reply.content.some(({ type }) => type === "toolCall" || String(type) === "tool_use")
                ? { toolCallsRejected: true as const }
                : {}),
            ...(reply.errorMessage === undefined ? {} : { errorMessage: reply.errorMessage }),
            usage: reported ? { input, output, cacheRead, cacheWrite } : null,
        };
    }

    /** Who this exact live tool call or model request works for; undefined outside a live turn. */
    turnFacts(id: ConversationId, taskId: TaskId, phase?: "tool" | "generation") {
        return this.#app.harness.commit(
            (tx) => turnFacts(this.#app, tx, id, taskId, phase),
            context,
        );
    }

    #actsForOwner(id: ConversationId): boolean {
        return (
            this.#app.sessionTools.isBot(id) &&
            this.#app.sessionTools.actsFor(id) === ownerOf(this.#app)?.id
        );
    }

    async isDirectOwnerTurn(id: ConversationId, taskId: TaskId): Promise<boolean> {
        return (
            this.#app.rootOf(id) === id &&
            this.#actsForOwner(id) &&
            (await this.#app.turnFacts(id, taskId))?.written === true
        );
    }

    async isDirectOwnerModelTurn(id: ConversationId, taskId: TaskId): Promise<boolean> {
        const facts = await this.#app.turnFacts(id, taskId);

        // Never a Codemode script, and only in the owner's own chat, on Host or Computer.
        return facts?.origin === "direct-owner" && facts.call === "model" && this.#ownerChat(id);
    }

    modelToolHost(): Pick<
        NadiHost,
        | "analyzeImage"
        | "makeImage"
        | "classify"
        | "conversationUpload"
        | "uploadLineage"
        | "transcription"
        | "isPrivateOwnerAutomationTurn"
    > {
        return {
            analyzeImage: this.#analyzeImage,
            isPrivateOwnerAutomationTurn: (id, taskId) =>
                this.#app.isPrivateOwnerAutomationTurn(id, taskId),
            makeImage: (request, api, ctx) => makeImage(this.#app, request, api, ctx),
            // Built-in classifier callers only; hidden from drop-ins.
            classify: (request, signal, conversationId) =>
                this.#app.classifier.classify(request, signal, conversationId),
            conversationUpload: (id, name) => conversationUpload(this.#app, id, name),
            uploadLineage: (id) => this.#app.workspace.uploadLineage(id),
            transcription: {
                transcribe: (bytes, mime, options, signal) =>
                    transcribe(this.#app, bytes, mime, options, signal),
                test: (options, signal) => testTranscription(this.#app, options, signal),
            },
        };
    }

    async #privateThread(tx: Tx, id: ConversationId, facts?: TurnFacts) {
        if (facts?.origin !== "owner-delegated" || facts.receipts.length !== 1) {
            return {};
        }

        const { items } = await tx.doc(DelegationsDoc);
        const receipt = items[facts.receipts[0]!];

        if (!receipt || receipt.group || receipt.route.target !== id) {
            return {};
        }

        return {
            ownerId: receipt.owner,
            key: { requesterChat: receipt.source, requesterBot: receipt.sender?.id },
            legacyReceipts: Object.keys(items).filter((key) => sameThread(receipt, items[key]!)),
        };
    }

    async turnCapability(id: ConversationId, taskId: TaskId, tool: string, op: string) {
        const live = await this.#app.harness.commit(async (tx) => {
            const facts = await turnFacts(this.#app, tx, id, taskId);
            const { reasons } = decideCapability({ turn: { facts } }, tool, op);
            const group =
                tool === "antigravity" && facts?.origin === "owner-group" && !reasons.length
                    ? await this.#app.groups.hostLaunchOrigin(tx, id, facts.requestIds, op)
                    : undefined;

            return {
                facts,
                reason: reasons[0],
                group,
                thread: await this.#privateThread(tx, id, facts),
            };
        }, context);

        if (live.reason !== undefined) {
            return { allowed: false, reason: live.reason };
        }

        if (tool !== "antigravity") {
            return { allowed: true };
        }

        const { facts, group } = live;
        const bot = this.#app.bots.toolOrigin(id);
        const execution = group === undefined ? id : bot?.groupAnchor;
        const scope: AntigravityScope | undefined =
            group ??
            (facts?.origin === "owner-delegated" && facts.receipts.length === 1
                ? { kind: "delegated", receipt: facts.receipts[0]!, source: id, ...live.thread.key }
                : undefined);

        if (
            execution === undefined ||
            !this.#ownerHostChat(id) ||
            !this.#ownerHostChat(execution) ||
            (facts?.origin !== "direct-owner" && (scope === undefined || bot?.bot?.kind !== "host"))
        ) {
            return {
                allowed: false,
                reason: "Antigravity runs only in a Host session with private owner placement and one verified work origin.",
            };
        }

        if (
            group !== undefined &&
            bot?.bot?.main &&
            !(await this.#app.canDevelopOnHost(id, taskId))
        ) {
            return { allowed: false, reason: "Enable Host development for the main bot first." };
        }

        return {
            allowed: true,
            antigravity: {
                ownerId: live.thread.ownerId,
                legacyReceipts: live.thread.legacyReceipts,
                execution,
                botId: bot?.bot?.id,
                profileId:
                    scope?.kind === "delegated" &&
                    bot?.bot?.file &&
                    !bot.bot.fileClaimReleased &&
                    !bot.bot.fileGone
                        ? basename(bot.bot.file, ".md")
                        : undefined,
                scope,
                ...this.#antigravityDelegation(scope, facts, bot?.bot?.name),
            },
        };
    }

    #antigravityDelegation(
        scope: AntigravityScope | undefined,
        facts: TurnFacts | undefined,
        bot?: string,
    ) {
        if (scope?.kind !== "delegated") {
            return {};
        }

        const chat = facts?.ownerRoot;

        return {
            mainRoot: facts?.mainRoot,
            approvalRoute: chat !== undefined && bot !== undefined ? { chat, bot } : undefined,
        };
    }

    async antigravityBudget(
        turn: import("../extension-runtime/host.ts").AntigravityTurn,
        key: string,
        max: number,
        checkOnly = false,
    ) {
        const root = turn.mainRoot;
        const owner = ownerOf(this.#app);

        if (!root || !owner || turn.scope?.kind !== "delegated") {
            throw new HttpError(
                403,
                "Autonomous Antigravity requires a verified brief from the main bot.",
            );
        }

        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(BackgroundDoc, root.source);

            this.#app.spend.check(owner, root.source);
            this.#app.spend.check(owner, turn.execution);

            const input = String(root.input);
            const calls = doc.antigravityBudget?.[input] ?? [];

            if (calls.includes(key)) {
                return;
            }

            if (calls.length >= max) {
                throw new HttpError(
                    409,
                    `Autonomous Antigravity reached its limit of ${max} actions for this owner request.`,
                );
            }

            if (!checkOnly) {
                (doc.antigravityBudget ??= {})[input] = [...calls, key];
            }
        }, context);
    }

    async isVerifiedOwnerWork(id: ConversationId, taskId: TaskId): Promise<boolean> {
        const origin = (await this.#app.turnFacts(id, taskId))?.origin;

        return origin === "direct-owner" || origin === "owner-delegated";
    }

    #ownerHostChat(id: ConversationId): boolean {
        return this.#app.onHost(id) && this.#ownerChat(id);
    }

    #ownerChat(id: ConversationId): boolean {
        return (
            this.#app.rootOf(id) === id &&
            this.#app.sessionMeta(id)?.linkedFrom === undefined &&
            (!this.#app.sessionTools.isBot(id) || this.#actsForOwner(id))
        );
    }

    async authorizeFeedbackTurn(
        id: ConversationId,
        taskId: TaskId,
        phase: "tool" | "generation" = "tool",
    ): Promise<boolean> {
        const facts =
            this.#app.rootOf(id) === id ? await this.#app.turnFacts(id, taskId, phase) : undefined;

        return (
            (facts?.written === true && facts.unshared) ||
            (facts?.automation === true && this.#app.sessionTools.isBot(id))
        );
    }

    samskaraTurnEligibility(
        id: ConversationId,
        taskId: TaskId,
        phase: "tool" | "generation",
        ctx: Context = context,
    ) {
        return samskaraTurnEligibility(this.#app, id, taskId, phase, ctx);
    }

    hasLiveHostDevelopment(id: ConversationId): boolean {
        return liveHostDevelopment(this.#app, id);
    }

    async canRunComputerMaintenance(id: ConversationId, taskId: TaskId): Promise<boolean> {
        const facts =
            this.#app.rootOf(id) === id ? await this.#app.turnFacts(id, taskId) : undefined;
        const own = `u:${ownerOf(this.#app)?.id}:host-owner:`;

        return (
            facts?.written === true &&
            facts.unshared &&
            facts.requestIds.every((requestId) => requestId.startsWith(own)) &&
            liveHostDevelopment(this.#app, id)
        );
    }

    hasHostDevelopmentGrant(id: ConversationId): boolean {
        const origin = this.#app.bots.toolOrigin(id);

        if (origin?.bot?.main === true && (origin.fresh ?? origin.forkAnchor)) {
            return this.#freshOmHostAccess(
                id,
                origin.forkAnchor ?? this.#app.ownerOpenedOmAnchor(origin.id),
                origin.forkAnchor !== undefined ? id : origin.id,
            );
        }

        if (origin?.bot?.setupPlacement === undefined) {
            return this.#operatorHostDevelopment(id, origin);
        }

        const main = this.#app.sessionTools.mainBotSession();

        return main !== undefined && this.#app.onHost(id) && setupHostDevelopment(this.#app, main);
    }

    async canDevelopOnHost(
        id: ConversationId,
        taskId: TaskId,
        phase: "tool" | "generation" = "tool",
    ): Promise<boolean> {
        if (!(await this.#app.isPrivateOwnerAutomationTurn(id, taskId, phase))) {
            return false;
        }

        // Resolve the live grant after validating the turn, so revocation during that check wins.
        return this.#app.hasHostDevelopmentGrant(id);
    }

    #operatorHostDevelopment(id: ConversationId, origin: ReturnType<Bots["toolOrigin"]>): boolean {
        const anchor = origin?.groupAnchor ?? origin?.id;

        return (
            liveHostDevelopment(this.#app, id) ||
            (anchor !== undefined &&
                anchor !== id &&
                origin?.bot?.main === true &&
                origin.bot.kind === "host" &&
                this.#app.onHost(id) &&
                liveHostDevelopment(this.#app, anchor))
        );
    }

    /** The original Om session for a verified owner-opened fresh Om chat, never for derived work. */
    ownerOpenedOmAnchor(id: ConversationId): ConversationId | undefined {
        const owner = ownerOf(this.#app);
        const meta = this.#app.sessionMeta(id);
        const fresh = ownerProfileStart(meta);

        if (
            owner === undefined ||
            owner.sessions !== undefined ||
            fresh === undefined ||
            meta?.createdBy !== owner.id ||
            this.#app.rootOf(id) !== id ||
            this.#app.bots.of(id)?.main !== true
        ) {
            return undefined;
        }

        return fresh.anchor as ConversationId;
    }

    #freshOmHostAccess(
        id: ConversationId,
        anchor = this.#app.ownerOpenedOmAnchor(id),
        originId = id,
    ): boolean {
        const owner = ownerOf(this.#app);

        if (
            owner === undefined ||
            anchor === undefined ||
            !this.#app.onHost(id) ||
            owner.sessions !== undefined ||
            !this.#app.isOwnerPrivateSession(owner, id) ||
            (originId !== id && !this.#app.isOwnerPrivateSession(owner, originId)) ||
            !this.#app.isOwnerPrivateSession(owner, anchor)
        ) {
            return false;
        }

        return this.#app.sessionMeta(anchor)?.bot?.setupPlacement === undefined
            ? liveHostDevelopment(this.#app, anchor)
            : setupHostDevelopment(this.#app, anchor);
    }

    ownerForkAllowsTool(id: ConversationId, name: string): boolean {
        const owner = ownerOf(this.#app);

        return (
            owner !== undefined &&
            owner.sessions === undefined &&
            ownerForkStillPrivate(this.#app, id, owner) &&
            (!name.startsWith("samsk_") || !samskaraOptedOut(this.#app, id))
        );
    }

    /**
     * Private owner turn check used by `automation-tools.ts` for `gate`, `routine`, and `webhook` tools.
     * Allows direct owner messages, delegations, bot-mail, requested-result wakes, owner group chats,
     * routines, and owner subagents; blocks external webhooks and watches, guests/shared sessions, eval trials, and work
     * a Group handed to another chat.
     */
    async isPrivateOwnerAutomationTurn(
        id: ConversationId,
        taskId: TaskId,
        phase: "tool" | "generation" = "tool",
    ): Promise<boolean> {
        return (await this.#app.turnFacts(id, taskId, phase))?.automation === true;
    }

    /** The same, or a Group's hand-off: for a bot's own subagents and vision, which give it no private source. */
    async isPrivateWorkTurn(
        id: ConversationId,
        taskId: TaskId,
        phase: "tool" | "generation" = "tool",
    ): Promise<boolean> {
        const facts = await this.#app.turnFacts(id, taskId, phase);

        return facts?.automation === true || facts?.groupWork === true;
    }

    async ownerEvalActor(id: ConversationId, taskId: TaskId): Promise<string | undefined> {
        const owner = ownerOf(this.#app);

        if (
            owner === undefined ||
            owner.sessions !== undefined ||
            this.#app.rootOf(id) !== id ||
            !this.#app.sessionTools.isBot(id) ||
            this.#app.sessionTools.actsFor(id) !== owner.id
        ) {
            return undefined;
        }

        return (await this.#app.isPrivateOwnerAutomationTurn(id, taskId)) ? owner.id : undefined;
    }

    ownerDefaultConversationId(): ConversationId | undefined {
        const main = this.#app.sessionTools.mainBotSession();
        const owner = ownerOf(this.#app);

        if (owner === undefined || owner.sessions !== undefined) {
            return undefined;
        }

        if (main !== undefined && this.#app.canSee(owner, main)) {
            return main;
        }

        const first = Object.entries(this.#app.sessionCatalogue()).find(
            ([id, meta]) =>
                meta.createdBy === owner.id &&
                this.#app.canSee(owner, Number(id) as ConversationId),
        );

        return first === undefined ? undefined : (Number(first[0]) as ConversationId);
    }

    #compaction: (() => CompactionSettings) | undefined;

    invalidateCompaction(): void {
        this.#compaction = undefined;
    }

    /**
     * What Pi Durable compacts by (`sessions/lifecycle/compaction.ts`): every model Pi knows, so each gets room for its
     * summary when Pi's settings set no reserve, with the owner's limits over Pi's settings.
     */
    compactionReader(): () => CompactionSettings {
        this.#compaction ??= compactionReader(
            this.#app.settings,
            (line) => this.#app.log(line),
            () => {
                try {
                    return this.#app.models.getModels();
                } catch {
                    return [];
                }
            },
            Date.now,
            () => this.#compactionLimits(),
        );

        return this.#compaction;
    }

    /** The owner's compaction limits that are not automatic (0). */
    #compactionLimits(): CompactionLimits {
        const limits: Record<string, number> = {};
        const fields = [
            ["reserveTokens", "compactionReserveTokens"],
            ["keepRecentTokens", "compactionKeepRecentTokens"],
            ["backgroundTokens", "compactionBackgroundTokens"],
        ] as const;

        for (const [field, key] of fields) {
            const value = this.#app.config.limit(key);

            if (value > 0) {
                limits[field] = value;
            }
        }

        return limits;
    }

    /** The compaction values sessions on `model` use; the general ones when `model` is unknown. */
    compactionPolicy(model: { readonly provider: string; readonly id: string } | undefined) {
        let settings: CompactionSettings;

        try {
            settings = this.compactionReader()();
        } catch {
            settings = {};
        }

        return policyFor(settings, model ?? { provider: "", id: "" });
    }
}
