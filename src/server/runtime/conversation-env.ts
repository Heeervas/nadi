import { basename } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
    ConversationId,
    CompactionSettings,
    HarnessSettings,
    Registry,
} from "@earendil-works/pi-durable";
import { err, ExecutionError, FileError, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { withQuietLimit } from "./deadline.ts";
import { isBotOnlyExtension } from "../nadi/tools/tool-policy.ts";
import type { ConversationEnvOptions, NadiHost } from "../extension-runtime/host.ts";
import { programEnv } from "../triggers/program-access.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import { inComputerWorkspaces } from "../nadi/computer/computer.ts";
import { computerBotSlug } from "../nadi/bots/bot-workspaces.ts";
import { sessionPlacement } from "../nadi/bots/coordination/worker-context.ts";
import {
    configuredFunctionModel,
    configuredClassifier,
} from "../nadi/function-models/function-models.ts";
import { toolVisionHook } from "../models/functions/tool-vision.ts";
import { requestFor } from "../sessions/submissions/requests.ts";
import { createTrialStubRegistry } from "../extensions/nadi-evals/trial-stubs.ts";
import {
    captureTrialRuntime,
    installedDeferredTools,
} from "../extensions/nadi-evals/trial-runtime.ts";
import type { NadiApp } from "../app.ts";

const context = BACKGROUND_CONTEXT;

/**
 * An environment other than this machine (Nadi's shared computer): which folders it runs, and the environment of each.
 * `claims` only looks at the path, so asking costs nothing.
 */
export type EnvironmentProvider = {
    claims(cwd: string): boolean;
    env(cwd: string): ExecutionEnv;
};

function failingEnv(cwd: string): ExecutionEnv {
    const message = "Isolated eval environment lease expired or missing";

    return new Proxy({ id: "nadi:isolated-missing", cwd } as ExecutionEnv, {
        get(target, key) {
            if (key === "exec") {
                return async () => err(new ExecutionError("spawn_error", message));
            }

            if (key === "cleanup") {
                return async () => {};
            }

            if (key === "then" || typeof key !== "string" || Object.hasOwn(target, key)) {
                return Reflect.get(target, key);
            }

            return async (path: unknown) =>
                err(
                    new FileError(
                        "permission_denied",
                        message,
                        typeof path === "string" ? path : cwd,
                    ),
                );
        },
    });
}

type EnvironmentHost = {
    registry: () => Registry | undefined;
    compaction: () => CompactionSettings;
};

export class ConversationEnv {
    readonly #app: NadiApp;
    readonly #host: EnvironmentHost;

    readonly #envs = new Map<string, NodeExecutionEnv>();
    readonly #trialToolView = (id: ConversationId) => {
        const options = this.trialEnvOptions(id);

        return options?.bot && options.toolView;
    };
    readonly #trialStubs = createTrialStubRegistry(
        (id) => {
            const options = this.trialEnvOptions(id);

            return (
                options?.bot && {
                    harness: "bot",
                    memoryCards: options.memoryCards,
                    history: options.history,
                    recall: options.recall,
                }
            );
        },
        (id) => this.isEvalConversation(id),
        this.#trialToolView,
    );
    readonly #conversationEnvs = new Map<
        ConversationId,
        { env: ExecutionEnv; options?: ConversationEnvOptions; children?: Set<ConversationId> }
    >();
    /** Extensions' environments (Nadi's shared computer): the first that claims a cwd runs its commands. */
    readonly #environments = new Set<EnvironmentProvider>();

    constructor(app: NadiApp, host: EnvironmentHost) {
        this.#app = app;
        this.#host = host;
    }

    get trialWraps() {
        return this.#trialStubs.wraps;
    }

    async cleanup(): Promise<void> {
        for (const env of this.#envs.values()) {
            await env.cleanup(context);
        }
    }

    isolatedEnvironments(
        engine: { binary: string; hostArgs: readonly string[] },
        whenReady: NadiHost["whenReady"],
    ): Pick<
        NadiHost,
        | "registerConversationEnv"
        | "hasConversationEnv"
        | "inheritConversationEnv"
        | "computerDocker"
        | "ownerAgentFiles"
        | "ownerFunctionModels"
        | "captureTrialRuntime"
        | "trialRuntime"
        | "installedDeferredTools"
        | "trialProfile"
        | "trialHidden"
        | "trialMedia"
        | "trialToolView"
        | "trialBotContext"
        | "trialVisionHook"
        | "ownerAgentFileTools"
        | "ownerGuardedAgentFileModel"
        | "hasExtension"
        | "mcpEval"
        | "whenReady"
        | "requestFor"
    > {
        return {
            registerConversationEnv: (id, env, opts) =>
                this.#registerConversationEnv(id, env, opts),
            hasConversationEnv: (id) => this.hasConversationEnv(id),
            inheritConversationEnv: (source, child) => this.#inheritConversationEnv(source, child),
            computerDocker: () => ({
                ...engine,
                image: this.#app.computer.image,
                currentImage: () => this.#app.computer.currentImage({ forTrial: true }),
            }),
            ownerAgentFiles: () => this.#app.bots.agentFiles(),
            ownerFunctionModels: () => ({
                visionModel: this.#app.config.functionModels.visionModel,
                classifyModel: this.#app.config.functionModels.classifyModel,
                visionMode: this.#app.config.functionModels.visionMode,
                compactionModel: this.#app.config.functionModels.compactionModel,
                compactionThinking: this.#app.config.functionModels.compactionThinking,
            }),
            captureTrialRuntime: (primary, slots) => captureTrialRuntime(this.#app, primary, slots),
            installedDeferredTools: () => installedDeferredTools(this.#app),
            trialProfile: this.#app.toolPolicies.trialProfile.bind(this.#app.toolPolicies),
            trialHidden: this.#app.toolPolicies.trialHidden.bind(this.#app.toolPolicies),
            trialMedia: async ({ visionModel, classifyModel }, includeClassifier) => ({
                vision:
                    !!visionModel &&
                    configuredFunctionModel(this.#app, visionModel)?.input.includes("image") ===
                        true,
                classifier:
                    !!classifyModel &&
                    includeClassifier &&
                    !!(await configuredClassifier(this.#app, classifyModel)),
            }),
            trialToolView: this.#trialToolView,
            trialRuntime: (id) => this.trialEnvOptions(id)?.runtime,
            trialBotContext: (id) => this.trialEnvOptions(id)?.bot,
            trialVisionHook: () => toolVisionHook(this.#app),
            ownerAgentFileTools: (file) =>
                this.#app.toolPolicies.fileLocalTools(file.toolSelection),
            ownerGuardedAgentFileModel: (file, admit) =>
                this.#app.bots.agentFileStartModel(file, admit),
            hasExtension: (name) => this.#app.hasInstalledExtension(name),
            mcpEval: this.#app.mcp.eval,
            whenReady,
            requestFor,
        };
    }

    harnessSettings(): HarnessSettings {
        const settings = this.#app.settings;
        // Each model's own compaction values from Pi's settings, too (Pi Pocket a0a7f6c).

        const safe = <T>(read: () => T): T | undefined => {
            try {
                return read();
            } catch {
                return undefined;
            }
        };

        const registry = this.#host.registry;
        const stream = () => this.#app.streamSettings();
        const retry = () => this.#app.retrySettings();
        const compaction = this.#host.compaction;

        return {
            // A phase can wait for hours without changing state; repeated process kills must not park it.
            restartLimit: Infinity,
            // Every installed extension, in install order, but bots' own (the session tools, bot mail, their settings):
            // those are for bots' conversations only, which select them by name (`Bots.#toolsOf`).
            get extensions() {
                return registry()
                    ?.snapshot()
                    .installed()
                    .filter((extension) => !isBotOnlyExtension(extension.name));
            },
            get stream() {
                return stream();
            },
            get compaction() {
                return safe(compaction) ?? {};
            },
            get retry() {
                return retry();
            },
            // Every steer that waits goes in at once, so a queue of agents' messages and reports (linked sessions',
            // subagents') costs one turn, not one each. Follow-ups keep Pi's one at a time: a bot answers each
            // teammate's mail, and the owner each queued message, in a turn of its own. Pi's own setting, when the
            // owner set one, still wins.
            get steeringMode() {
                return safe(() => settings.getSettings().steeringMode) ?? "all";
            },
            get followUpMode() {
                return safe(() => settings.getFollowUpMode());
            },
        } as HarnessSettings;
    }

    /** Where a conversation's commands run: an extension's environment that claims its folder, else this machine. */
    envFor(id: ConversationId): ExecutionEnv {
        return this.envForConversation(id, this.#app.cwdOf(id));
    }

    hasConversationEnv(id: ConversationId): boolean {
        return this.#conversationEnvs.has(id);
    }

    isEvalConversation(id: ConversationId): boolean {
        return this.hasConversationEnv(id) || this.#app.cwdOf(id).startsWith("eval://");
    }

    trialEnvOptions(id: ConversationId): ConversationEnvOptions | undefined {
        return this.#conversationEnvs.get(id)?.options;
    }

    agentFilesFor(id: ConversationId) {
        if (this.isEvalConversation(id)) {
            return [...(this.trialEnvOptions(id)?.subagentProfiles ?? [])];
        }

        return this.#app.attribution.requesterOf(id) === ownerOf(this.#app)?.id
            ? this.#app.bots.agentFiles()
            : [];
    }

    selfSubagentFor(id: ConversationId) {
        const bot =
            !this.isEvalConversation(id) && this.#app.sessionTools.isBot(id)
                ? this.#app.bots.of(id)
                : undefined;
        const requester = this.#app.attribution.requesterOf(id);

        if (
            bot === undefined ||
            (requester !== undefined && requester !== ownerOf(this.#app)?.id)
        ) {
            return undefined;
        }

        const bound = bot.file !== undefined && bot.fileClaimReleased !== true;

        return {
            name: bot.name,
            ...(bound ? { fileStem: basename(bot.file!).replace(/\.md$/i, "") } : {}),
            ...(bound ? { instructions: this.#app.bots.boundAgentFile(bot)?.instructions } : {}),
        };
    }

    #registerConversationEnv(id: ConversationId, env: ExecutionEnv, opts?: ConversationEnvOptions) {
        if (this.hasConversationEnv(id)) {
            throw new Error("This conversation already has an isolated environment lease.");
        }

        const lease = { env, options: opts };

        this.#conversationEnvs.set(id, lease);

        return () => {
            if (this.#conversationEnvs.get(id) === lease) {
                this.#releaseConversationEnv(id, env);
            }
        };
    }

    #releaseConversationEnv(id: ConversationId, env: ExecutionEnv): void {
        const lease = this.#conversationEnvs.get(id);

        if (lease?.env !== env) {
            return;
        }

        this.#conversationEnvs.delete(id);
        this.#trialStubs.clear(id);

        for (const child of lease.children ?? []) {
            this.#releaseConversationEnv(child, env);
        }
    }

    #inheritConversationEnv(source: ConversationId, child: ConversationId): boolean {
        const lease = this.#conversationEnvs.get(source);
        const existing = this.#conversationEnvs.get(child);

        if (lease === undefined || existing !== undefined) {
            return lease !== undefined && existing?.env === lease.env;
        }

        (lease.children ??= new Set()).add(child);
        const {
            bot: _bot,
            functionModels: _models,
            memoryCards: _cards,
            history: _history,
            recall: _recall,
            toolView: _view,
            ...minimal
        } = lease.options ?? {};

        this.#conversationEnvs.set(child, { env: lease.env, options: lease.options && minimal });

        return true;
    }

    envForConversation(
        id: ConversationId | undefined,
        cwd: string | undefined,
        wake = false,
    ): ExecutionEnv {
        const lease = id === undefined ? undefined : this.#conversationEnvs.get(id)?.env;

        if (lease !== undefined) {
            return lease;
        }

        const base = this.#baseEnv(id, cwd ?? this.#app.defaultCwd);

        if (id !== undefined && (wake || this.#app.sessionMeta(id)?.program)) {
            return programEnv(this.#app, id, base);
        }

        return withQuietLimit(base, () => this.#app.background.commandQuietMs);
    }

    #baseEnv(id: ConversationId | undefined, folder: string): ExecutionEnv {
        // Check a placed Computer folder first, never create or import it (even under /nadi).
        if (id !== undefined && this.placement(id, folder) === "computer") {
            return this.#app.computer.existingEnv(folder);
        }

        if (id !== undefined && inComputerWorkspaces(folder)) {
            return this.#app.computer.env(folder, {
                key: String(id),
                slug: () => this.#workspaceImportSlug(id, folder),
            });
        }

        return this.#app.envAt(folder);
    }

    async #workspaceImportSlug(id: ConversationId, folder: string): Promise<string | undefined> {
        const named = await this.#app.toolPolicies.namedWorkspaceImport(id, folder);

        if (named !== undefined) {
            return named.slug;
        }

        const origin = this.#app.bots.toolOrigin(id);
        const anchor =
            origin &&
            this.#app.sessionCatalogue()[
                String(origin.groupAnchor ?? origin.fresh?.anchor ?? origin.id)
            ];

        return origin?.bot && anchor ? computerBotSlug(origin.bot, anchor.cwd) : undefined;
    }

    /** Whether a conversation's folder is on this machine, so features that read it directly (files, git) may. */
    onHost(id: ConversationId): boolean {
        if (this.hasConversationEnv(id)) {
            return false;
        }

        const cwd = this.#app.cwdOf(id);
        const placed = this.placement(id, cwd);

        return placed === undefined ? !this.claims(cwd) : placed === "host";
    }

    /** The side a task folder was placed on at creation (`SessionMeta.placement`), inherited by its subagents and forks. */
    placement(id: ConversationId, cwd: string) {
        return sessionPlacement(this.#app.sessionCatalogue(), this.#app, id, cwd);
    }

    /** Whether an extension's environment runs this folder (it is not a folder of this machine). */
    claims(cwd: string): boolean {
        return cwd.startsWith("eval://") || this.providerOf(cwd) !== undefined;
    }

    /** Adds an environment: it claims the folders it runs (returning their environment) and leaves the rest. */
    provideEnvironment(provider: EnvironmentProvider): () => void {
        this.#environments.add(provider);

        return () => this.#environments.delete(provider);
    }

    providerOf(cwd: string): EnvironmentProvider | undefined {
        for (const provider of this.#environments) {
            if (provider.claims(cwd)) {
                return provider;
            }
        }

        return undefined;
    }

    /** Where commands in a folder run: the environment that claims it, else this machine. */
    envAt(cwd: string): ExecutionEnv {
        if (cwd.startsWith("eval://")) {
            return failingEnv(cwd);
        }

        return this.providerOf(cwd)?.env(cwd) ?? this.#env(cwd);
    }

    #env(cwd: string): NodeExecutionEnv {
        let env = this.#envs.get(cwd);

        if (env === undefined) {
            env = new NodeExecutionEnv({ cwd });
            this.#envs.set(cwd, env);
        }

        return env;
    }
}
