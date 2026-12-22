import type { CompactionSettings } from "@earendil-works/pi-durable";
import {
    type BotCreateApprovalMode,
    parseBotCreateApprovalMode,
    parseUiPrefsPatch,
    type SettingsChanges,
    type UiPrefs,
    type User,
} from "./config.ts";
import { describe, HttpError } from "./errors.ts";
import { policyFor } from "../sessions/lifecycle/compaction.ts";
import { toolResultCeilingBytes } from "../extension-runtime/tool-output-history.ts";
import {
    isLimitValue,
    LIMITS,
    limitRow,
    MAIN_BOT_COMPACT_KEY,
    parseLimitChanges,
} from "./limits.ts";
import { CLAUDE_CLI_PROVIDER } from "../nadi/function-models/claude-cli.ts";
import {
    SETTINGS_FUNCTION_MODEL_KEYS,
    type FunctionModels,
} from "../nadi/function-models/function-models.ts";
import { closeTtsPlayback } from "../http/tts-route.ts";
import { BASE_THEME } from "../themes.ts";
import { THEME_ID } from "../themes/format.ts";
import type { NadiApp } from "../app.ts";
import { ModelSettings, type ModelSettingsHost } from "./model-settings.ts";

type SettingsHost = ModelSettingsHost & {
    log: (line: string) => void;
    compactionSettings: () => CompactionSettings;
    invalidateCompaction: () => void;
};

/** Prepare settings without holding a config snapshot across awaits. ConfigStore owns the commit. */
export class SettingsService {
    readonly #app: NadiApp;
    readonly #host: SettingsHost;
    readonly models: ModelSettings;

    constructor(app: NadiApp, host: SettingsHost) {
        this.#app = app;
        this.#host = host;
        this.models = new ModelSettings(app, host);
    }

    /**
     * Save several settings at once (`POST /api/settings` with more than one): each is authorized and checked as its own
     * setter does, then all go in one `config.json` write, then their effects run once. The first refusal names its
     * `field` and nothing is saved. `subagentModels` is saved on its own (`setSubagentModels`). Returns the limits page
     * when `limits` was sent, and the owner's `uiPrefs` when they were.
     */
    async updateSettings(user: User, body: Record<string, unknown>) {
        const keys = Object.keys(body);

        for (const key of keys) {
            authorizeSetting(user, key);
        }

        const changes: SettingsChanges = {};

        for (const key of keys) {
            await withField(key, () => this.#checkSetting(changes, key, body[key]));
        }

        this.#checkBatchTogether(changes, body);

        if (changes.titleModel !== undefined && changes.titleModel !== null) {
            await withField("titleModel", () =>
                this.#app.titles.readyForModel(changes.titleModel!),
            );
        }

        // From here on nothing waits until the write: the copy written is the config as it is now.
        await this.#saveSettings(user, changes);

        return {
            ...(changes.limits !== undefined ? this.limits(user) : {}),
            ...(changes.uiPrefs !== undefined ? { uiPrefs: this.#app.config.uiPrefs ?? {} } : {}),
        };
    }

    /** Check one setting of a batch (`updateSettings`) as its setter does, and add it to `changes`. */
    async #checkSetting(changes: SettingsChanges, key: string, value: unknown): Promise<void> {
        if (SETTINGS_FUNCTION_MODEL_KEYS.has(key)) {
            const name = key as keyof FunctionModels;

            changes.functionModels = {
                ...changes.functionModels,
                [name]: await this.models.checkFunctionModel(name, value),
            };

            return;
        }

        switch (key) {
            case "approvalRule":
                changes.approvalRule = checkApprovalRule(value);
                break;
            case "defaultModel":
                changes.defaultModel = this.models.checkDefaultModel(value);
                break;
            case "titleModel":
                changes.titleModel = checkTitleModel(value);
                break;
            case "noidCompactAt":
                changes.noidCompactAt = checkMainBotCompactAt(value);
                break;

            case "limits":
                Object.assign(changes, checkedLimits(value));
                break;
            case "uiPrefs":
                changes.uiPrefs = parseUiPrefsPatch(value);
                break;
            case "sharedPromptCache":
                changes.sharedPromptCache = checkSharedPromptCache(value);
                break;
            case "autoApproveBotCreate":
                changes.autoApproveBotCreate = parseBotCreateApprovalMode(value);
                break;
            case "subagentModels":
                throw new HttpError(400, "Save subagentModels on its own.");
            default:
                throw new HttpError(400, `Unknown setting: ${key}`);
        }
    }

    /** Checks across settings of one batch, after each was checked on its own. */
    #checkBatchTogether(changes: SettingsChanges, body: Record<string, unknown>): void {
        const sent = changes.functionModels ?? {};
        const ttsModel = sent.ttsModel as string | undefined;
        // The Read aloud model is checked against the legacy URL as it will be after this save.
        const ttsBaseUrl =
            "ttsBaseUrl" in sent ? sent.ttsBaseUrl : this.#app.config.functionModels.ttsBaseUrl;

        this.models.checkSpeechModel(ttsModel, ttsBaseUrl !== undefined, "ttsModel");

        const limits = body.limits as Record<string, unknown> | undefined;

        if ("noidCompactAt" in body && limits !== undefined && MAIN_BOT_COMPACT_KEY in limits) {
            throw new HttpError(
                400,
                `Send noidCompactAt or limits.${MAIN_BOT_COMPACT_KEY}, not both.`,
                "noidCompactAt",
            );
        }
    }

    /** Write a checked batch in one config write, then run each changed setting's effect once, in a fixed order. */
    async #saveSettings(user: User, changes: SettingsChanges): Promise<void> {
        const functionsBefore = this.#app.config.functionModels;
        const ruleBefore = this.#app.config.approvalRule;
        const windowsBefore =
            changes.limits !== undefined && "claudeCodeWindow" in changes.limits
                ? this.#claudeWindows()
                : undefined;

        if (!this.#app.config.setMany(changes)) {
            return;
        }

        const functionsAfter = this.#app.config.functionModels;
        const changed = (key: keyof FunctionModels) =>
            changes.functionModels !== undefined &&
            key in changes.functionModels &&
            functionsBefore[key] !== functionsAfter[key];

        if (changed("classifyModel")) {
            this.#app.classifier.endPause();
        }

        if (changed("ttsBaseUrl") || changed("ttsModel") || changed("ttsSpeed")) {
            closeTtsPlayback(this.#app);
        }

        if (changed("visionMode")) {
            await this.#app.toolPolicies.resyncVision();
        }

        if (
            changes.functionModels?.localClassifierEnabled === true &&
            this.#app.localClassifier.isReady()
        ) {
            void this.#app.localClassifier.warm().catch(() => {});
        }

        this.#refreshChangedWindows(windowsBefore);

        await this.#host.refreshClients();

        if (this.#app.config.approvalRule !== ruleBefore) {
            this.#approvalRuleNotice(user);
        }
    }

    /** Claude Code models' context windows, which the `claudeCodeWindow` limit sets. */
    #claudeWindows(): number[] {
        return this.#app.models
            .getModels()
            .filter((model) => model.provider === CLAUDE_CLI_PROVIDER)
            .map((model) => model.contextWindow);
    }

    #refreshChangedWindows(before: number[] | undefined): boolean {
        if (!before || !this.#claudeWindows().some((window, index) => window !== before[index])) {
            return false;
        }

        this.#host.invalidateCompaction();
        this.#app.refreshViews();

        return true;
    }

    #approvalRuleNotice(user: User): void {
        this.#app.notice(
            "info",
            this.#app.config.approvalRule === "others"
                ? `${user.name} made approvals need someone other than who asked.`
                : `${user.name} let anyone who can steer allow risky calls.`,
        );
    }

    /** The owner changes who may allow risky calls. */
    async setApprovalRule(user: User, value: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const rule = checkApprovalRule(value);

        if (rule === this.#app.config.approvalRule) {
            return;
        }

        this.#app.config.approvalRule = rule;
        await this.#host.refreshClients();
        this.#approvalRuleNotice(user);
    }

    /** The owner chooses when the main bot compacts itself: above so many tokens of context once idle, or (0) as sessions. */
    async setMainBotCompactAt(user: User, value: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const tokens = checkMainBotCompactAt(value);

        if (tokens === this.#app.nadiCompaction.compactAt) {
            return;
        }

        this.#app.config.noidCompactAt = tokens;
        await this.#host.refreshClients();
    }

    /** Save owner workflow UI preferences to config.json and push live updates to the owner's connected tabs/devices. */
    async setUiPrefs(user: User, raw: unknown): Promise<UiPrefs> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const patch = parseUiPrefsPatch(raw);
        const current = this.#app.config.uiPrefs ?? {};
        const changed = Object.entries(patch).some(
            ([key, value]) => current[key as keyof UiPrefs] !== value,
        );

        if (!changed) {
            return { ...current };
        }

        const next = this.#app.config.mergeUiPrefs(patch);

        await this.#host.refreshClients((each) => each.role === "owner");

        return next;
    }

    /**
     * The owner's limits page (`runtime/limits.ts`): each limit with its value, default, bounds, and whether the owner
     * set it, and where each available model compacts with the values in force.
     */
    limits(user: User) {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const limits = LIMITS.map((row) => {
            const main = row.key === MAIN_BOT_COMPACT_KEY;
            const value = main
                ? this.#app.nadiCompaction.compactAt
                : this.#app.config.limit(row.key);

            return {
                key: row.key,
                group: row.group,
                unit: row.unit,
                label: row.label,
                description: row.description,
                applies: row.applies,
                value,
                default: row.default,
                overridden: main ? value !== row.default : this.#app.config.limitSet(row.key),
                min: row.min,
                max: row.max,
                zero: row.zero ?? null,
            };
        });

        return { limits, compaction: this.#compactionByModel() };
    }

    /** Where each available model compacts, using the same policy as the harness. */
    #compactionByModel() {
        const available = this.#app.models.getAvailableSnapshot();
        const settings = this.#host.compactionSettings();

        const outputMaxBytes = this.#app.config.limit("toolOutputMaxBytes");

        return available.map((model) => {
            const window = model.contextWindow;
            const modelOutputBytes = toolResultCeilingBytes(window);
            const policy = policyFor(settings, model);
            const blocksAt = window > 0 ? window - policy.reserveTokens : null;
            const compactsAt = blocksAt === null ? null : blocksAt - policy.backgroundTokens;
            const percent = (tokens: number | null) =>
                tokens === null ? null : Math.round((tokens / window) * 100);

            return {
                model: `${model.provider}/${model.id}`,
                name: model.name,
                contextWindow: window,
                ...policy,
                compactsAt,
                compactsAtPercent: percent(compactsAt),
                blocksAt,
                blocksAtPercent: percent(blocksAt),
                toolResultCeilingBytes:
                    modelOutputBytes === null ? null : Math.min(outputMaxBytes, modelOutputBytes),
            };
        });
    }

    /** Change limits, checked whole first (`parseLimitChanges`); `null` puts one back to its default. */
    async setLimits(user: User, body: unknown) {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const { limits: changes, noidCompactAt: threshold } = checkedLimits(body);
        const beforeWindows = "claudeCodeWindow" in changes ? this.#claudeWindows() : undefined;
        const mainChanged =
            threshold !== undefined && threshold !== this.#app.nadiCompaction.compactAt;

        if (Object.keys(changes).length > 0 || threshold !== undefined) {
            this.#app.config.setLimits(changes, threshold);
        }

        const windowChanged = this.#refreshChangedWindows(beforeWindows);

        if (mainChanged || windowChanged) {
            await this.#host.refreshClients();
        }

        return this.limits(user);
    }

    /** Unrestricted owner-only experimental settings readback (`config.json`). */
    experimentalSettings(user: User): {
        sharedPromptCache: boolean;
        autoApproveBotCreate: BotCreateApprovalMode;
    } {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that");
        }

        return {
            sharedPromptCache: this.#app.config.sharedPromptCache,
            autoApproveBotCreate: this.#app.config.autoApproveBotCreate,
        };
    }

    /** Toggle experimental prompt-cache reuse across chats; takes effect on the next request. */
    setSharedPromptCache(user: User, value: unknown): { sharedPromptCache: boolean } {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that");
        }

        return {
            sharedPromptCache: this.#app.config.setSharedPromptCache(checkSharedPromptCache(value)),
        };
    }

    /** Configure experimental bot_create auto-approval ("off" | "standard" | "full"). */
    setAutoApproveBotCreate(
        user: User,
        value: unknown,
    ): { autoApproveBotCreate: BotCreateApprovalMode } {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that");
        }

        return { autoApproveBotCreate: this.#app.config.setAutoApproveBotCreate(value) };
    }

    /**
     * The theme and colors browsers start with until their person chooses (`config.themeDefault`): the owner's to set,
     * or `null` for the app's own. Everyone's tabs hear it in `hello`.
     */
    async setThemeDefault(user: User, choice: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner sets the default theme");
        }

        if (choice === null) {
            this.#app.config.themeDefault = undefined;
        } else {
            const { look, colors } = (choice ?? {}) as { look?: unknown; colors?: unknown };

            if (
                typeof look !== "string" ||
                typeof colors !== "string" ||
                !THEME_ID.test(look) ||
                !THEME_ID.test(colors.replace(/@(dark|light)$/, ""))
            ) {
                throw new HttpError(
                    400,
                    "The default is { look, colors }: a theme's id and colors' id, or null",
                );
            }

            if (!this.#app.themes.list().some((each) => each.id === look && each.usable)) {
                throw new HttpError(404, "No such theme");
            }

            // Colors that are not here (the desktop's, on a machine without Omarchy) would leave new browsers on none.
            if (!(await this.#app.themes.hasColors(colors))) {
                throw new HttpError(404, "No such colors here");
            }

            this.#app.config.themeDefault = { look, colors };
        }

        await this.#host.refreshClients();
    }

    /**
     * The owner's default after a theme went (removed in Appearance or the gallery, or its folder deleted): a theme that
     * is gone gives way to Pocket, and colors that went with it (its own) to the desktop's; with both gone, no default.
     * Everyone's tabs hear it.
     */
    async themeDefaultStillHere(): Promise<void> {
        const before = this.#app.config.themeDefault;

        // When the owner's themes could not be read at the start, they are not gone: keep the default for the next start.
        if (before === undefined || this.#app.themes.failure !== undefined) {
            return;
        }

        try {
            const lookGone =
                before.look !== BASE_THEME &&
                !this.#app.themes.list().some((each) => each.id === before.look);
            // The desktop's colors are the app's own default: they never go.
            const colorsGone =
                before.colors !== "desktop" && !(await this.#app.themes.hasColors(before.colors));

            if (!lookGone && !colorsGone) {
                return;
            }

            const look = lookGone ? BASE_THEME : before.look;
            // its own colors are what browsers start with, and are always there.
            const colors = colorsGone ? "noid" : before.colors;

            this.#app.config.themeDefault =
                look === BASE_THEME && colors === "noid" ? undefined : { look, colors };
            await this.#host.refreshClients();
        } catch (error) {
            this.#host.log(`The default theme could not be checked: ${describe(error)}`);
        }
    }

    async setTitleModel(user: User, spec: unknown): Promise<void> {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that.");
        }

        await this.#app.titles.setModel(checkTitleModel(spec) ?? undefined);
        await this.#host.refreshClients();
    }
}

/** The main bot threshold lives beside limits. Store its default on reset: absence means the legacy 60,000. */
function checkedLimits(value: unknown) {
    const { [MAIN_BOT_COMPACT_KEY]: mainBot, ...limits } = parseLimitChanges(value);

    if (mainBot === undefined) {
        return { limits };
    }

    return { limits, noidCompactAt: mainBot ?? limitRow(MAIN_BOT_COMPACT_KEY).default };
}

function checkSharedPromptCache(value: unknown): boolean {
    if (typeof value !== "boolean") {
        throw new HttpError(400, "sharedPromptCache must be true or false.");
    }

    return value;
}

/** Settings only the unrestricted owner changes (not one invited to some sessions), as their setters require. */
const UNRESTRICTED_SETTINGS = new Set([
    ...SETTINGS_FUNCTION_MODEL_KEYS,
    "titleModel",
    "sharedPromptCache",
    "autoApproveBotCreate",
]);
/** Settings the owner role changes. */
const OWNER_SETTINGS = new Set([
    "approvalRule",
    "defaultModel",
    "noidCompactAt",
    "limits",
    "uiPrefs",
    "subagentModels",
]);

/** Whether `user` may change setting `key` in a batch (`updateSettings`); unknown keys are refused later, as a 400. */
function authorizeSetting(user: User, key: string): void {
    const owner = user.role === "owner";
    const unrestricted = owner && user.sessions === undefined;

    if ((OWNER_SETTINGS.has(key) && !owner) || (UNRESTRICTED_SETTINGS.has(key) && !unrestricted)) {
        throw new HttpError(403, "Only the owner can do that.", key);
    }
}

/** Run a setting's check; a refusal names the setting as its `field`. */
async function withField<T>(field: string, check: () => T | Promise<T>): Promise<T> {
    try {
        return await check();
    } catch (error) {
        if (error instanceof HttpError && error.field === undefined) {
            throw new HttpError(error.status, error.message, field);
        }

        throw error;
    }
}

function checkApprovalRule(rule: unknown): "anyone" | "others" {
    if (rule !== "anyone" && rule !== "others") {
        throw new HttpError(400, "approvalRule must be anyone or others");
    }

    return rule;
}

/** A title model the owner sent: an exact provider/model ID, or null to turn automatic titles off. */
function checkTitleModel(spec: unknown): string | null {
    if (spec !== null && (typeof spec !== "string" || !/^[^/\s]+\/\S{1,200}$/.test(spec))) {
        throw new HttpError(
            400,
            "Give an exact provider/model ID, or clear it to turn off automatic titles.",
        );
    }

    return spec;
}

function checkMainBotCompactAt(tokens: unknown): number {
    const row = limitRow(MAIN_BOT_COMPACT_KEY);

    if (!isLimitValue(row, tokens)) {
        throw new HttpError(
            400,
            `noidCompactAt must be 0 or a whole number from ${row.min} to ${row.max}`,
        );
    }

    return tokens;
}
