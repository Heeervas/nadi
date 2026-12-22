import { clampThinkingLevel, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { DefaultModelChoice, User } from "./config.ts";
import { describe, HttpError } from "./errors.ts";
import type { LocalClassifierStatus } from "../local-classifier.ts";
import { isThinkingLevel, THINKING_LEVELS } from "../models/providers/models.ts";
import { checkedSpeed } from "../models/providers/request-speed.ts";
import { imageModel, imageProviders } from "../models/providers/image-models.ts";
import {
    isTtsConfigured,
    speechModel,
    speechProviders,
} from "../models/providers/speech-models.ts";
import {
    classifierModelSpecs,
    parseFunctionModels,
    TRANSCRIPTION_DEFAULTS,
    transcriptionSettings,
    ttsSettings,
    VISION_TIMEOUT_SEC,
    type FunctionModels,
} from "../nadi/function-models/function-models.ts";
import { isFfmpegAvailable } from "../nadi/function-models/tts.ts";
import { closeTtsPlayback } from "../http/tts-route.ts";
import type { NadiApp } from "../app.ts";

export type ModelSettingsHost = {
    refreshClients: (to?: (user: User) => boolean) => Promise<void>;
    refreshInBackground: (to: (user: User) => boolean) => void;
};

/** Model choices, their shared validation, and the classifier picker and local bundle. */
export class ModelSettings {
    readonly #app: NadiApp;
    readonly #host: ModelSettingsHost;

    constructor(app: NadiApp, host: ModelSettingsHost) {
        this.#app = app;
        this.#host = host;
    }

    /** One function model the owner sent, checked as `setFunctionModel` does; undefined clears the owner's value. */
    async checkFunctionModel(key: keyof FunctionModels, value: unknown) {
        const parsed = parseFunctionModels({ [key]: value }, (message) => {
            throw new HttpError(400, message);
        });

        if (
            key === "classifyModel" &&
            parsed.classifyModel !== undefined &&
            !(await this.refreshClassifierModels()).includes(parsed.classifyModel)
        ) {
            throw new HttpError(400, "classifyModel: choose a classifier model that is listed.");
        }

        if (
            key === "imageModel" &&
            parsed.imageModel !== undefined &&
            !imageModel(this.#app, parsed.imageModel)
        ) {
            throw new HttpError(400, "Choose an available image provider and model.");
        }

        return parsed[key];
    }

    /** A legacy URL supplies its own model; otherwise the provider has to be available here. */
    checkSpeechModel(model: string | undefined, hasLegacyUrl: boolean, field?: "ttsModel"): void {
        if (model !== undefined && !hasLegacyUrl && !speechModel(this.#app, model)) {
            throw new HttpError(400, "Choose an available Read aloud provider and model.", field);
        }
    }

    #classifierModels = Promise.resolve<string[]>([]);

    /** Replace the shared picker snapshot; a hello never starts its own credential read. */
    refreshClassifierModels(): Promise<string[]> {
        this.#classifierModels = classifierModelSpecs(this.#app);

        return this.#classifierModels;
    }

    async functionModelSettings(user: User) {
        if (user.role !== "owner" || user.sessions !== undefined) {
            return {};
        }

        const classifierModels = await this.#classifierModels;
        const settings = this.#app.config.functionModels;

        return {
            titleModel: this.#app.config.titleModel ?? null,
            compactionModel: settings.compactionModel ?? null,
            compactionThinking: settings.compactionThinking ?? null,
            visionModel: settings.visionModel ?? null,
            visionMode: settings.visionMode ?? "describe",
            visionTimeoutSec: settings.visionTimeoutSec ?? VISION_TIMEOUT_SEC.default,
            visionFallback: settings.visionFallback ?? "own",
            classifyModel: settings.classifyModel ?? null,
            imageModel: settings.imageModel ?? null,
            proactivityModel: settings.proactivityModel ?? null,
            proactivityThinking: settings.proactivityThinking ?? null,
            proactivitySpeed: settings.proactivitySpeed ?? null,
            imageProviders: imageProviders(this.#app),
            classifierModels,
            localClassifierEnabled: settings.localClassifierEnabled === true,
            localClassifier: this.#app.localClassifier.status(),
            transcription: {
                ...transcriptionSettings(this.#app),
                suggestedBaseUrl: TRANSCRIPTION_DEFAULTS.suggestedBaseUrl,
            },
            tts: {
                ...ttsSettings(this.#app),
                configured: isTtsConfigured(this.#app),
                providers: speechProviders(this.#app),
                ffmpegAvailable: isFfmpegAvailable(),
            },
        };
    }

    async setFunctionModel(user: User, key: keyof FunctionModels, value: unknown): Promise<void> {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that.");
        }

        const settings: FunctionModels = { [key]: await this.checkFunctionModel(key, value) };

        if (key === "ttsModel" && settings.ttsModel !== undefined) {
            this.checkSpeechModel(
                settings.ttsModel,
                this.#app.config.functionModels.ttsBaseUrl !== undefined,
            );
        }

        // Only a changed slot ends a pause: saving the same model again, while troubleshooting, does not.
        if (
            key === "classifyModel" &&
            settings.classifyModel !== this.#app.config.functionModels.classifyModel
        ) {
            this.#app.classifier.endPause();
        }

        this.#app.config.setFunctionModel(key, settings[key]);

        if (key === "ttsBaseUrl" || key === "ttsModel" || key === "ttsSpeed") {
            closeTtsPlayback(this.#app);
        }

        if (key === "visionMode") {
            await this.#app.toolPolicies.resyncVision();
        }

        if (
            key === "localClassifierEnabled" &&
            settings.localClassifierEnabled === true &&
            this.#app.localClassifier.isReady()
        ) {
            void this.#app.localClassifier.warm().catch(() => {});
        }

        await this.#host.refreshClients();
    }

    /** Status of the optional local Pulse Nano classifier bundle and ONNX runtime. */
    localClassifierStatus(user: User): LocalClassifierStatus {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that.");
        }

        return this.#app.localClassifier.status();
    }

    /**
     * Start the on-demand Pulse Nano setup (installing the local ONNX runtime if missing and downloading
     * + checksum-verifying the pinned bundle). Runs in the background; owner tabs hear updates via `hello`.
     */
    async setupLocalClassifier(user: User): Promise<LocalClassifierStatus> {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that.");
        }

        const current = this.#app.localClassifier.status();

        if (!current.runtimeAvailable) {
            throw new HttpError(400, current.detail);
        }

        if (
            current.state === "downloading" ||
            (current.state === "ready" && current.updateAvailable !== true)
        ) {
            return current;
        }

        const updating = current.state === "ready" && current.updateAvailable === true;
        const refresh = () => this.#host.refreshInBackground((each) => each.role === "owner");
        const run = this.#app.localClassifier.setupModel(refresh);

        this.#app.ownerNotice(
            "info",
            updating
                ? `${user.name} started updating Pulse Nano to v${current.latestVersion ?? "latest"}.`
                : `${user.name} started the Pulse Nano local classifier setup.`,
        );
        refresh();
        run.then(
            () => {
                this.#app.ownerNotice(
                    "info",
                    updating
                        ? "Pulse Nano local classifier is updated and ready."
                        : "Pulse Nano local classifier is installed and ready.",
                );

                if (this.#app.config.functionModels.localClassifierEnabled === true) {
                    void this.#app.localClassifier.warm().catch(() => {});
                }
            },
            (error: unknown) =>
                this.#app.ownerNotice("warning", `Pulse Nano setup failed: ${describe(error)}`),
        ).finally(refresh);

        return this.#app.localClassifier.status();
    }

    /** Remove the managed Pulse Nano weights and runtime; refuses to remove an external env directory. */
    async removeLocalClassifier(user: User): Promise<LocalClassifierStatus> {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that.");
        }

        if (!this.#app.localClassifier.managedBundle) {
            throw new HttpError(
                400,
                "Pulse Nano is loaded from an external directory (NADI_PULSE_NANO_DIR / PI_POCKET_PULSE_NANO_DIR); unset it instead of removing it here.",
            );
        }

        await this.#app.localClassifier.removeModel();

        if (this.#app.config.functionModels.localClassifierEnabled === true) {
            this.#app.config.setFunctionModel("localClassifierEnabled", undefined);
        }

        await this.#host.refreshClients();

        return this.#app.localClassifier.status();
    }

    /**
     * The owner picks the model and thinking level new sessions start with: a signed-in model, its level kept to one it
     * has. Null leaves it to the last model picked, as before there was a choice.
     */
    async setDefaultModel(user: User, choice: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const defaultModel = this.checkDefaultModel(choice, this.#app.config.defaultModel);

        if (this.#app.config.setMany({ defaultModel })) {
            await this.#host.refreshClients();
        }
    }

    /** A default model the owner sent, checked: null, or a signed-in model with a thinking level it has. */
    checkDefaultModel(choice: unknown, before?: DefaultModelChoice): DefaultModelChoice | null {
        if (choice === null) {
            return null;
        }

        const asked = (typeof choice === "object" ? choice : {}) as {
            provider?: unknown;
            modelId?: unknown;
            thinkingLevel?: unknown;
            speed?: unknown;
        };
        const speed = checkedSpeed(asked.speed) ?? before?.speed;

        // The standalone speed patch never revalidates or replaces a now unavailable pin.
        if (before && asked.speed !== undefined && Object.keys(asked).length === 1) {
            return { ...before, speed };
        }

        if (
            typeof asked.provider !== "string" ||
            typeof asked.modelId !== "string" ||
            (asked.thinkingLevel !== undefined && !isThinkingLevel(asked.thinkingLevel))
        ) {
            throw new HttpError(
                400,
                `defaultModel must be null, or { provider, modelId, thinkingLevel? } with thinkingLevel one of ${THINKING_LEVELS.join(", ")}`,
            );
        }

        const model = this.#app.models
            .getAvailableSnapshot()
            .find((each) => each.provider === asked.provider && each.id === asked.modelId);

        if (model === undefined) {
            throw new HttpError(
                400,
                `Model ${asked.provider}/${asked.modelId} is not available: sign in to its provider first.`,
            );
        }

        const thinkingLevel = clampThinkingLevel(
            model,
            (asked.thinkingLevel ?? "off") as ModelThinkingLevel,
        );

        return {
            provider: model.provider,
            modelId: model.id,
            thinkingLevel,
            ...(speed ? { speed } : {}),
        };
    }
}
