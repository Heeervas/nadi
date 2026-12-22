/** Owner defaults and per-bot selections for auxiliary requests, independent of the conversation model. */
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { findModel, isThinkingLevel, THINKING_LEVELS } from "../../models/providers/models.ts";
import { checkedSpeed, type RequestSpeed } from "../../models/providers/request-speed.ts";
import { parseProfileModel } from "../bots/profile-model.ts";

export const VISION_TOOL = "vision_analyze";
export const VISION_EXTENSION = "noid-vision";
export type VisionMode = "describe" | "native" | "on-demand";

export function tracksVisionAttachments(mode?: VisionMode): boolean {
    return mode === "describe" || mode === "on-demand";
}

/** What happens when the vision model fails: the bot's own image-capable model answers, or nothing does. */
export type VisionFallback = "own" | "none";
export type FunctionModels = {
    compactionModel?: string;
    compactionThinking?: ModelThinkingLevel;
    visionModel?: string;
    visionMode?: VisionMode;
    visionTimeoutSec?: number;
    visionFallback?: VisionFallback;
    /** The one classifier model every `host.classify` call uses: an exact `provider/modelId`, never a fallback. */
    classifyModel?: string;
    imageModel?: string;
    /** Runs a bot's background pulses (Proactivity); blank uses the bot's own model. */
    proactivityModel?: string;
    /** Thinking level for background pulses; blank uses the bot's own thinking level. */
    proactivityThinking?: ModelThinkingLevel;
    /** Request speed for background pulses; blank uses normal. */
    proactivitySpeed?: RequestSpeed;
    /** Opt-in flag (off by default) for Pulse Nano local ONNX CPU classification on supported local checks. */
    localClassifierEnabled?: boolean;
    transcriptionBaseUrl?: string;
    transcriptionModel?: string;
    transcriptionKeyEnv?: string;
    transcriptionLanguage?: string;
    transcriptionPrompt?: string;
    transcriptionTimeoutSec?: number;
    ttsBaseUrl?: string;
    ttsModel?: string;
    ttsVoice?: string;
    ttsKeyEnv?: string;
    ttsMaxChars?: number;
    ttsSpeed?: number;
};
/** Keys a bot's agent file may override (`agent-files.ts` reads this list). */
export const FUNCTION_MODEL_KEYS = [
    "compactionModel",
    "compactionThinking",
    "visionModel",
    "visionMode",
] as const satisfies readonly (keyof FunctionModels)[];
/** The owner's transcription settings (Settings → Transcription). */
export const TRANSCRIPTION_KEYS = [
    "transcriptionBaseUrl",
    "transcriptionModel",
    "transcriptionKeyEnv",
    "transcriptionLanguage",
    "transcriptionPrompt",
    "transcriptionTimeoutSec",
] as const satisfies readonly (keyof FunctionModels)[];
/** The owner's Read aloud (TTS) settings (Settings → Read aloud). */
export const TTS_KEYS = [
    "ttsBaseUrl",
    "ttsModel",
    "ttsVoice",
    "ttsKeyEnv",
    "ttsMaxChars",
    "ttsSpeed",
] as const satisfies readonly (keyof FunctionModels)[];
/** Owner-global keys: stored with the others, but no agent file overrides them. */
const OWNER_ONLY_KEYS = [
    "visionTimeoutSec",
    "visionFallback",
    "classifyModel",
    "imageModel",
    "proactivityModel",
    "proactivityThinking",
    "proactivitySpeed",
    "localClassifierEnabled",
    ...TRANSCRIPTION_KEYS,
    ...TTS_KEYS,
] as const satisfies readonly (keyof FunctionModels)[];

/** Every function-model key the owner sets in Settings (`POST /api/settings`). */
export const SETTINGS_FUNCTION_MODEL_KEYS: ReadonlySet<string> = new Set([
    ...FUNCTION_MODEL_KEYS,
    ...OWNER_ONLY_KEYS,
]);

export const VISION_TIMEOUT_SEC = { default: 30, min: 5, max: 120 } as const;

export const TRANSCRIPTION_TIMEOUT_SEC = { default: 60, min: 5, max: 300 } as const;
export const TRANSCRIPTION_DEFAULTS = {
    /** Only a suggestion for the Settings field: with no base URL set, transcription is off. */
    suggestedBaseUrl: "http://127.0.0.1:8786/v1",
    model: "cohere-transcribe-2.0-nano",
    language: "auto",
} as const;
export const TTS_MAX_CHARS = { default: 4_096, min: 100, max: 5_000 } as const;
export const TTS_SPEED = { default: 1.25, min: 0.75, max: 2 } as const;
export const TTS_DEFAULTS = {
    /** Only a suggestion for the Settings field: with no base URL set, Read aloud is off. */
    suggestedBaseUrl: "http://127.0.0.1:8000/v1",
    model: "tts-1",
    voice: "alloy",
} as const;

/** HTTPS, or plain HTTP only on this machine; no credentials, query or fragment in it. */
export function validBaseUrl(value: string): boolean {
    let url: URL;

    try {
        url = new URL(value);
    } catch {
        return false;
    }

    const loopback = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/.test(url.hostname);
    const scheme = url.protocol === "https:" || (url.protocol === "http:" && loopback);

    return (
        value.length <= 300 &&
        scheme &&
        url.username === "" &&
        url.password === "" &&
        url.search === "" &&
        url.hash === "" &&
        !value.includes("?") &&
        !value.includes("#")
    );
}

const MAX_TRANSCRIPTION_PROMPT = 400;
const AUDIO_SERVICE_URL = {
    check: validBaseUrl,
    hint: "use an https URL, or http only for this machine, with no login, query or fragment.",
};
const ENV_VAR_NAME = {
    check: (value: string) => /^[A-Za-z_]\w{0,63}$/.test(value),
    hint: "give the name of an environment variable, never the key itself.",
};
/** Plain text settings of the speech services, each with the check that keeps its value usable. */
const AUDIO_TEXT = {
    transcriptionBaseUrl: AUDIO_SERVICE_URL,
    transcriptionModel: {
        check: (value: string) => /^[\w.:/-]{1,100}$/.test(value),
        hint: "use the model's name, such as cohere-transcribe-2.0-nano.",
    },
    transcriptionKeyEnv: ENV_VAR_NAME,
    transcriptionLanguage: {
        check: (value: string) => /^(auto|[a-z]{2,3}(-[A-Za-z]{2,4})?)$/.test(value),
        hint: "use auto or a language code such as es or en.",
    },
    transcriptionPrompt: {
        check: (value: string) => value.length <= MAX_TRANSCRIPTION_PROMPT,
        hint: `use at most ${MAX_TRANSCRIPTION_PROMPT} characters.`,
    },
    ttsBaseUrl: AUDIO_SERVICE_URL,
    ttsModel: {
        check: (value: string) => /^[\w.:/-]{1,100}$/.test(value),
        hint: "use the model's name, such as tts-1 or pocket-tts.",
    },
    ttsVoice: {
        check: (value: string) => /^[\w.:/-]{1,100}$/.test(value),
        hint: "use a voice name such as alloy.",
    },
    ttsKeyEnv: ENV_VAR_NAME,
} satisfies Partial<
    Record<keyof FunctionModels, { check: (value: string) => boolean; hint: string }>
>;

type AudioTextKey = keyof typeof AUDIO_TEXT;

function isAudioTextKey(key: keyof FunctionModels): key is AudioTextKey {
    return Object.hasOwn(AUDIO_TEXT, key);
}

function modelSpec(value: unknown): string | undefined {
    if (typeof value === "string" && value.length > 512) {
        throw new Error("model ID is too long.");
    }

    const { model } = parseProfileModel({ model: value });

    if (model === undefined) {
        return undefined;
    }

    return `${model.provider}/${model.modelId}`;
}

function parseVisionMode(value: unknown): VisionMode {
    if (value === "describe" || value === "native" || value === "on-demand") {
        return value;
    }

    throw new Error("use describe, native, or on-demand.");
}

type ChoiceKey = "compactionThinking" | "proactivityThinking" | "proactivitySpeed";

function isChoiceKey(key: keyof FunctionModels): key is ChoiceKey {
    return (
        key === "compactionThinking" || key === "proactivityThinking" || key === "proactivitySpeed"
    );
}

function applyChoiceField(settings: FunctionModels, key: ChoiceKey, value: unknown) {
    if (value === "") {
        return;
    }

    if (key === "proactivitySpeed") {
        settings.proactivitySpeed = checkedSpeed(value);

        return;
    }

    if (!isThinkingLevel(value)) {
        throw new Error(`use one of ${THINKING_LEVELS.join(", ")}.`);
    }

    settings[key] = value;
}

function applyField(settings: FunctionModels, key: keyof FunctionModels, value: unknown) {
    if (isChoiceKey(key)) {
        applyChoiceField(settings, key, value);

        return;
    }

    if (isAudioTextKey(key)) {
        const { check, hint } = AUDIO_TEXT[key];

        if (typeof value !== "string") {
            throw new Error(hint);
        }

        const trimmed = value.trim();

        // Empty clears the setting, back to its default.
        if (trimmed !== "") {
            if (!check(trimmed)) {
                throw new Error(hint);
            }

            settings[key] = trimmed;
        }

        return;
    }

    switch (key) {
        case "visionMode":
            settings.visionMode = parseVisionMode(value);
            break;
        case "visionTimeoutSec":
            if (
                !Number.isInteger(value) ||
                (value as number) < VISION_TIMEOUT_SEC.min ||
                (value as number) > VISION_TIMEOUT_SEC.max
            ) {
                throw new Error(
                    `use whole seconds from ${VISION_TIMEOUT_SEC.min} to ${VISION_TIMEOUT_SEC.max}.`,
                );
            }

            settings.visionTimeoutSec = value as number;
            break;
        case "visionFallback":
            if (value !== "own" && value !== "none") {
                throw new Error("use own or none.");
            }

            settings.visionFallback = value;
            break;
        case "localClassifierEnabled":
            if (typeof value !== "boolean") {
                throw new Error("use true or false.");
            }

            if (value) {
                settings.localClassifierEnabled = true;
            }

            break;
        case "transcriptionTimeoutSec":
            if (
                !Number.isInteger(value) ||
                (value as number) < TRANSCRIPTION_TIMEOUT_SEC.min ||
                (value as number) > TRANSCRIPTION_TIMEOUT_SEC.max
            ) {
                throw new Error(
                    `use whole seconds from ${TRANSCRIPTION_TIMEOUT_SEC.min} to ${TRANSCRIPTION_TIMEOUT_SEC.max}.`,
                );
            }

            settings.transcriptionTimeoutSec = value as number;
            break;
        case "ttsMaxChars":
            if (
                !Number.isInteger(value) ||
                (value as number) < TTS_MAX_CHARS.min ||
                (value as number) > TTS_MAX_CHARS.max
            ) {
                throw new Error(
                    `use whole characters from ${TTS_MAX_CHARS.min} to ${TTS_MAX_CHARS.max}.`,
                );
            }

            settings.ttsMaxChars = value as number;
            break;
        case "ttsSpeed":
            if (
                typeof value !== "number" ||
                !Number.isFinite(value) ||
                value < TTS_SPEED.min ||
                value > TTS_SPEED.max
            ) {
                throw new Error(`use a speed from ${TTS_SPEED.min} to ${TTS_SPEED.max}.`);
            }

            settings.ttsSpeed = Math.round(value * 100) / 100;
            break;

        default:
            const model = modelSpec(value);

            if (model !== undefined) {
                settings[key] = model;
            }

            break;
    }
}

export function parseFunctionModels(
    fields: Partial<Record<keyof FunctionModels, unknown>>,
    invalid?: (notice: string) => void,
): FunctionModels {
    const settings: FunctionModels = {};

    for (const key of [...FUNCTION_MODEL_KEYS, ...OWNER_ONLY_KEYS]) {
        const value = fields[key];

        if (value === undefined || value === null) {
            continue;
        }

        try {
            applyField(settings, key, value);
        } catch (error) {
            const reason = error instanceof Error ? error.message : "invalid value.";

            invalid?.(`${key}: ${reason}`);
        }
    }

    return settings;
}

export function functionModelsFor(app: NadiApp, id: ConversationId): FunctionModels {
    if (app.isEvalConversation(id)) {
        return { ...(app.trialEnvOptions(id)?.functionModels ?? {}) };
    }

    return functionModelsForBot(app, app.bots.of(id));
}

export function functionModelsForBot(
    app: NadiApp,
    bot: ReturnType<NadiApp["bots"]["of"]>,
): FunctionModels {
    const override =
        bot?.file === undefined ? undefined : app.bots.boundAgentFile(bot)?.functionModels;
    const settings = { ...app.config.functionModels, ...override };

    // Owner-global: an agent file's own value never applies.
    for (const key of OWNER_ONLY_KEYS) {
        delete settings[key];
    }

    return settings;
}

/** The owner's vision timeout and fallback, with their defaults; the same for every bot. */
export function visionSettings(app: NadiApp): { timeoutMs: number; fallback: VisionFallback } {
    const { visionTimeoutSec, visionFallback } = app.config.functionModels;

    return {
        timeoutMs: (visionTimeoutSec ?? VISION_TIMEOUT_SEC.default) * 1000,
        fallback: visionFallback ?? "own",
    };
}

/** The owner's transcription settings with their defaults; the same for every bot. */
export function transcriptionSettings(app: NadiApp) {
    const settings = app.config.functionModels;

    return {
        /** Undefined means transcription is off. */
        baseUrl: settings.transcriptionBaseUrl?.replace(/\/+$/, ""),
        model: settings.transcriptionModel ?? TRANSCRIPTION_DEFAULTS.model,
        keyEnv: settings.transcriptionKeyEnv,
        language: settings.transcriptionLanguage ?? TRANSCRIPTION_DEFAULTS.language,
        prompt: settings.transcriptionPrompt,
        timeoutSec: settings.transcriptionTimeoutSec ?? TRANSCRIPTION_TIMEOUT_SEC.default,
    };
}

/** The owner's Read aloud (TTS) settings with their defaults; the same for every bot. */
export function ttsSettings(app: NadiApp) {
    const settings = app.config.functionModels;

    return {
        /** Undefined means no legacy standalone URL is configured. */
        baseUrl: settings.ttsBaseUrl?.replace(/\/+$/, ""),
        /** Provider-qualified `provider/modelId` (canonical) or bare model name (legacy `ttsBaseUrl`). */
        model: settings.ttsModel,
        voice: settings.ttsVoice ?? TTS_DEFAULTS.voice,
        keyEnv: settings.ttsKeyEnv,
        maxChars: settings.ttsMaxChars ?? TTS_MAX_CHARS.default,
        speed: settings.ttsSpeed ?? TTS_SPEED.default,
    };
}

/** Use only an exact, available model; do not select another provider implicitly. */
export function configuredFunctionModel(app: NadiApp, spec: string) {
    const model = findModel(app.models, spec);

    return model && app.providers.needsSignIn(model.provider) === undefined ? model : undefined;
}

/**
 * Classifier models Pi lists as available for the current credentials, whose provider's sign-in works as far as Nadi
 * knows. Used for picker refreshes and checked live again on save or use.
 */
export async function availableClassifiers(app: NadiApp, signal?: AbortSignal) {
    // An unreadable credential store means no classifier is available; it must not fail a save or a call.
    const listed = await app.models
        .getAvailableOfType("classifier", undefined, { signal })
        .catch(() => []);

    return listed.filter((model) => app.providers.needsSignIn(model.provider) === undefined);
}

export async function classifierModelSpecs(app: NadiApp): Promise<string[]> {
    const listed = await availableClassifiers(app);

    return listed.map(({ provider, id }) => `${provider}/${id}`);
}

/** The exact classifier model, only while it is listed as available; never another model. */
export async function configuredClassifier(app: NadiApp, spec: string, signal?: AbortSignal) {
    const listed = await availableClassifiers(app, signal);

    return listed.find((model) => `${model.provider}/${model.id}` === spec);
}
