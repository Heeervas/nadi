import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HttpError } from "./errors.ts";
import { botEnvNameList } from "../access/secrets.ts";
import {
    migrateExtensionChoices,
    readExtensionChoices,
} from "../extension-runtime/extension-names.ts";
import type { PersonFace } from "../nadi/bots/bots.ts";
import type { BindSettings, ComputerBind } from "../nadi/computer/computer-binds.ts";
import {
    EMPTY_PACKAGES,
    imagePackages,
    type PackageDraft,
} from "../nadi/computer/computer-packages.ts";
import type { HistorySettings } from "../nadi/external-history/types.ts";
import {
    parseFunctionModels,
    type FunctionModels,
} from "../nadi/function-models/function-models.ts";
import { isLocalToolName } from "./selection-list.ts";
import { isLimitValue, limitRow, limitValue, type LimitChanges, type LimitKey } from "./limits.ts";
import { parseUiPrefsPatch, sanitizeUiPrefs, type UiPrefs } from "./ui-prefs.ts";
import {
    currentGroupId,
    groupId,
    parseToolGroups,
    type ToolGroup,
} from "../nadi/tools/tool-groups.ts";

export { APP_ROOT, dataDir } from "./paths.ts";

/** owner: everything. guest: steers Pi (which can run commands here). viewer: reads, chats, and reacts, never steers. */
export type Role = "owner" | "guest" | "viewer";

export interface User {
    id: string;
    name: string;
    role: Role;
    /** sha256 of the user's login token; the token itself is only kept for the owner. */
    tokenHash: string;
    createdAt: number;
    lastSeen?: number;
    /** Conversation ids of the only sessions this person may open; absent means every session. */
    sessions?: string[];
    /**
     * The Cloudflare quick tunnel host (`abc-def.trycloudflare.com`) this person's device signed in through. Its sign-in
     * cookie works only there, and each tunnel gets a new address, so they are removed once that tunnel is gone.
     */
    tunnel?: string;
    /** The most Pi may spend for this person, in dollars; never for the owner. */
    budget?: number;
    /** the face they picked, as a bot's; absent picks are the face from their id. */
    face?: PersonFace;
}

/** An invite not yet used, kept by its code's sha256 (the code itself is only shown to whoever made it). */
export interface StoredInvite {
    codeHash: string;
    role: Role;
    /** The one session it is for; absent means every session. Never set for an owner invite. */
    session?: string;
    expiresAt: number;
    /** Who made it: it works only while they may still invite. */
    createdBy: string;
}

/** The theme (a theme folder's id, or "pocket") and the colors ("desktop", a palette's id, or a folder's) a browser
 * starts with until its person chooses. */
export interface ThemeDefault {
    look: string;
    colors: string;
}
export type SkillFolderSettings = { revision: number; folders: string[] };
/** A folder of others' skills the owner trusted from a card, as it was then (`nadi/skills/skill-source.ts`). */
export type TrustedSkillSource = {
    path: string;
    manifest: string;
    skills: string[];
    reason: string;
    approvedAt: number;
};

export interface ModelChoice {
    provider: string;
    modelId: string;
    thinkingLevel?: string;
}

export type DefaultModelChoice = ModelChoice & {
    speed?: import("../models/providers/request-speed.ts").RequestSpeed;
};

export interface BackgroundConfig {
    running?: number;
    commandQuietMinutes?: number;
    taskQuietMinutes?: number;
}

export type OnboardingStep = "model" | "where" | "browser" | "memory" | "om" | "phone";
export type OnboardingState = {
    step: OnboardingStep;
    done: OnboardingStep[];
    skipped: OnboardingStep[];
    finished: boolean;
    /** Once set, never auto-open again. The owner may still open setup from the card or Settings. */
    reminder?: "card" | "dismissed";
};

export { parseUiPrefsPatch, type UiPrefs };

interface NadiConfig extends FunctionModels {
    version: 1;
    /** Printed in the login URL at every start. Keep this file private. */
    ownerToken: string;
    users: User[];
    /** Absent on upgrades. Only a newly created config is eligible for automatic setup. */
    onboarding?: "new" | OnboardingState;
    computer?: BindSettings & { packages?: PackageDraft; startOnBoot?: boolean };
    /** the owner's extra skill folders for every session, as typed (`noid/skill-folders.ts`). */
    skillFolders?: SkillFolderSettings;
    /** Folders of others' skills the owner trusted; Om may give their skills to bots without another card. */
    trustedSkillSources?: TrustedSkillSource[];
    /** Where a trusted folder of others' skills is copied, as typed (`~/…`); unset: trusted where it is. */
    externalSkillsDir?: string;
    /** Env names the owner permits bots to set in their Host workspace. */
    botEnvNames?: string[];
    /** Invites not yet used: kept here so one that lasts a day or a week outlives a restart. */
    invites?: StoredInvite[];
    lastModel?: ModelChoice;
    /** The model and thinking level new sessions start with, as the owner chose; absent: the last one picked. */
    defaultModel?: DefaultModelChoice;
    titleModel?: string;
    /** The theme and colors of browsers that have not chosen their own (`theme.js`), as the owner chose; absent: Pocket. */
    themeDefault?: ThemeDefault;
    /** Owner workflow UI preferences synced across devices (`theme.js`); partial so absent keys fall back to browser defaults. */
    uiPrefs?: UiPrefs;
    /** Extension modules (file names in `src/server/extensions/`) the owner turned off. */
    disabledExtensions?: string[];
    /** Extension modules the owner turned on. Matters for modules that are off by default, like Lancet Guard. */
    enabledExtensions?: string[];
    /** Local tools that wait for tool_search. Absent keeps the built-in defaults. */
    deferredTools?: string[];
    /** Owner-defined local tool groups; extensions cannot write these definitions. */
    toolGroups?: Record<string, ToolGroup>;
    /** "others": a guest cannot allow a risky call that their own message led to. Absent: anyone who can steer may. */
    approvals?: ApprovalRule;
    /** The tokens of context above which the main bot compacts itself once idle; 0: only as sessions do. Absent: the default. */
    noidCompactAt?: number;
    /**
     * The models (`provider/modelId`) Pi may start subagents on besides their session's own, as the owner allowed them.
     * Absent or empty: none, and subagents always run on their session's model.
     */
    subagentModels?: string[];
    externalHistory?: HistorySettings;
    /** Token budget for Samskara memory injection (256..16000; absent = default 8000). */
    samskaraBudgetTokens?: number;
    /** Marks that samskaraBudgetTokens was explicitly saved after the 2000->8000 default bump. */
    samskaraBudgetMigrated?: true;
    /** Recommended per-card token threshold for Samskara health indicators (20..500; absent = default 80). */
    samskaraCardTokenLimit?: number;
    /** Owner limits for durable background commands (`background.ts` / `deadline.ts`). */
    background?: BackgroundConfig;
    /** The owner's model-facing limits by key (`limits.ts`); absent or invalid keys read as their defaults. */
    limits?: Record<string, unknown>;
    /** Experimental: reuse prompt cache across chats and forks of the same bot (absent = on; `false` keeps it off). */
    sharedPromptCache?: boolean;
    /** Experimental: auto-approve bot_create cards ("off" | "standard" | "full"; absent = "standard"; "off" is stored). */
    autoApproveBotCreate?: BotCreateApprovalMode;
}

export type BotCreateApprovalMode = "off" | "standard" | "full";
const BOT_CREATE_APPROVAL_MODES = new Set<BotCreateApprovalMode>(["off", "standard", "full"]);

/** Check an `autoApproveBotCreate` value the owner sent. */
export function parseBotCreateApprovalMode(value: unknown): BotCreateApprovalMode {
    if (
        typeof value !== "string" ||
        !BOT_CREATE_APPROVAL_MODES.has(value as BotCreateApprovalMode)
    ) {
        throw new HttpError(400, 'autoApproveBotCreate must be "off", "standard", or "full".');
    }

    return value as BotCreateApprovalMode;
}

/**
 * Owner settings already checked by `app.updateSettings`, saved together by `Config.setMany`. Only the keys present
 * change; `undefined` in `functionModels`, `null` in `limits`, `defaultModel` or `titleModel` drop the owner's value.
 */
export interface SettingsChanges {
    functionModels?: Partial<Record<keyof FunctionModels, FunctionModels[keyof FunctionModels]>>;
    limits?: LimitChanges;
    noidCompactAt?: number;
    uiPrefs?: UiPrefs;
    approvalRule?: ApprovalRule;
    defaultModel?: DefaultModelChoice | null;
    titleModel?: string | null;
    sharedPromptCache?: boolean;
    autoApproveBotCreate?: BotCreateApprovalMode;
}

export const SAMSKARA_BUDGET_DEFAULT = 8_000;
export const SAMSKARA_BUDGET_MIN = 256;
export const SAMSKARA_BUDGET_MAX = 16_000;
export const SAMSKARA_CARD_LIMIT_DEFAULT = 80;
export const SAMSKARA_CARD_LIMIT_MIN = 20;
export const SAMSKARA_CARD_LIMIT_MAX = 500;

/** Who may allow a risky tool call: anyone who can steer, or (for guests) only someone other than who asked. */
export type ApprovalRule = "anyone" | "others";

function newToken(): string {
    return randomBytes(24).toString("base64url");
}

function hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

function sameHash(a: string, b: string): boolean {
    const left = Buffer.from(a, "hex");
    const right = Buffer.from(b, "hex");

    return left.length === right.length && timingSafeEqual(left, right);
}

/** The most invites one person keeps live at once. */
export const MAX_INVITES = 50;

/** `config.json` in the data directory, written atomically with mode 0600. */
/** the owner's name until they choose one, as two words picked at random: "Brisk Otter", not "Owner". */
const ADJECTIVES = [
    "Brisk",
    "Calm",
    "Clever",
    "Cosmic",
    "Dapper",
    "Fuzzy",
    "Gentle",
    "Jolly",
    "Lucky",
    "Mellow",
    "Nimble",
    "Plucky",
    "Quiet",
    "Rusty",
    "Snappy",
    "Sunny",
    "Swift",
    "Tidy",
    "Witty",
    "Zesty",
];
const CREATURES = [
    "Badger",
    "Beaver",
    "Falcon",
    "Ferret",
    "Gecko",
    "Heron",
    "Koala",
    "Lemur",
    "Lynx",
    "Marmot",
    "Moose",
    "Narwhal",
    "Otter",
    "Owl",
    "Panda",
    "Puffin",
    "Quokka",
    "Raven",
    "Walrus",
    "Yak",
];

export function funName(pick: (count: number) => number = (count) => randomInt(count)): string {
    return `${ADJECTIVES[pick(ADJECTIVES.length)]} ${CREATURES[pick(CREATURES.length)]}`;
}

/** Put checked limit changes into a next config copy: `null` drops one; no limits left drops `limits`. */
function withLimits(next: NadiConfig, changes: LimitChanges): void {
    const limits = { ...next.limits };

    for (const [key, value] of Object.entries(changes)) {
        if (value === null || value === undefined) {
            delete limits[key];
        } else {
            limits[key] = value;
        }
    }

    if (Object.keys(limits).length === 0) {
        delete next.limits;
    } else {
        next.limits = limits;
    }
}

/** Put checked function models into a next config copy: they are stored flat; `undefined` drops the owner's value. */
function withFunctionModels(
    next: NadiConfig,
    changes: NonNullable<SettingsChanges["functionModels"]>,
): void {
    for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) {
            delete next[key as keyof FunctionModels];
        } else {
            Object.assign(next, { [key]: value });
        }
    }
}

/** Put the owner's other checked choices into a next config copy, dropping a default rather than storing it. */
function withOwnerChoices(next: NadiConfig, changes: SettingsChanges): void {
    if (changes.approvalRule === "anyone") {
        delete next.approvals;
    } else if (changes.approvalRule !== undefined) {
        next.approvals = changes.approvalRule;
    }

    if (changes.defaultModel === null) {
        delete next.defaultModel;
    } else if (changes.defaultModel !== undefined) {
        const speed = changes.defaultModel.speed ?? next.defaultModel?.speed;

        next.defaultModel = speed ? { ...changes.defaultModel, speed } : changes.defaultModel;
    }

    if (changes.titleModel === null) {
        delete next.titleModel;
    } else if (changes.titleModel !== undefined) {
        next.titleModel = changes.titleModel;
    }

    // An owner's off is stored, never deleted: absent now means the default (on / "standard").
    if (changes.sharedPromptCache !== undefined) {
        next.sharedPromptCache = changes.sharedPromptCache;
    }

    if (changes.autoApproveBotCreate !== undefined) {
        next.autoApproveBotCreate = changes.autoApproveBotCreate;
    }
}

export class ConfigStore {
    readonly file: string;
    #config: NadiConfig;

    constructor(directory: string) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        this.file = join(directory, "config.json");

        if (existsSync(this.file)) {
            this.#config = JSON.parse(readFileSync(this.file, "utf8")) as NadiConfig;

            if (this.#config.toolGroups !== undefined) {
                this.#config.toolGroups = parseToolGroups(this.#config.toolGroups);
            }

            if (this.#config.uiPrefs !== undefined) {
                const cleaned = sanitizeUiPrefs(this.#config.uiPrefs);

                if (cleaned === undefined) {
                    delete this.#config.uiPrefs;
                } else {
                    this.#config.uiPrefs = cleaned;
                }
            }
        } else {
            const ownerToken = newToken();

            // On a new install the main bot compacts as sessions do (pi-pocket 5cedb46); one from before has no choice stored,
            // so it keeps NADI_COMPACT_DEFAULT, as it did.
            this.#config = {
                version: 1,
                noidCompactAt: 0,
                onboarding: "new",
                ownerToken,
                users: [
                    {
                        id: randomUUID(),
                        name: funName(),
                        role: "owner",
                        tokenHash: hashToken(ownerToken),
                        createdAt: Date.now(),
                    },
                ],
            };
            this.save();
        }
    }

    get onboarding(): "new" | OnboardingState | undefined {
        return this.#config.onboarding;
    }

    saveOnboarding(state: OnboardingState): void {
        this.#write({ ...this.#config, onboarding: state });
        this.#config.onboarding = state;
    }

    get ownerToken(): string {
        return this.#config.ownerToken;
    }

    get users(): readonly User[] {
        return this.#config.users;
    }

    get deferredTools(): string[] {
        const names = this.#config.deferredTools;

        if (!Array.isArray(names) || names.length > 256 || !names.every(isLocalToolName)) {
            return [
                "browser",
                "desktop",
                "schedule",
                "session_schedule",
                "watch_pr",
                "session_watch_pr",
                "gate",
                "routine",
                "webhook",
                "background",
                "antigravity",
                "bot_create",
                "bot_update",
                "bot_archive",
                "skill_sort_dry_run",
                "classify",
            ];
        }

        return [...new Set(names)].filter((name) => name !== "codemode" && name !== "tool_search");
    }

    get toolGroups(): Record<string, ToolGroup> {
        return structuredClone(this.#config.toolGroups ?? {});
    }

    editToolGroup(id: string, change: { definition: unknown; create?: boolean } | null): void {
        const key = currentGroupId(groupId(id));
        const previous = this.#config.toolGroups;
        const groups = this.toolGroups;
        const exists = Object.hasOwn(groups, key);

        if (change === null) {
            if (!exists) {
                throw new HttpError(404, "No owner definition for this tool group.");
            }

            delete groups[key];
        } else {
            if (change.create && exists) {
                throw new HttpError(409, "An owner definition already uses this tool group ID.");
            }

            // Validate the whole candidate before changing memory or writing config.json.
            Object.assign(groups, parseToolGroups({ [key]: change.definition }));
        }

        this.#config.toolGroups = parseToolGroups(groups);

        try {
            this.save();
        } catch (error) {
            this.#config.toolGroups = previous;

            throw error;
        }
    }

    get computerBinds(): BindSettings {
        const { revision = 0, binds = [], scanLimit } = this.#config.computer ?? {};

        return { revision, binds: structuredClone(binds), scanLimit };
    }

    saveComputerBinds(
        revision: unknown,
        binds: ComputerBind[],
        scanLimit = this.#config.computer?.scanLimit,
    ): BindSettings {
        const previous = this.#config.computer;

        if (revision !== (previous?.revision ?? 0)) {
            throw new HttpError(
                409,
                "Another edit saved these folders. Reload them before saving again.",
            );
        }

        this.#config.computer = {
            ...previous,
            revision: (previous?.revision ?? 0) + 1,
            binds: structuredClone(binds),
            scanLimit,
        };

        try {
            this.save();
        } catch (error) {
            this.#config.computer = previous;

            throw error;
        }

        return this.computerBinds;
    }

    /** A missing or malformed key is an empty list. */
    get skillFolders(): SkillFolderSettings {
        const { revision = 0, folders = [] } = this.#config.skillFolders ?? {};

        return {
            revision,
            folders: Array.isArray(folders)
                ? folders.filter((each) => typeof each === "string")
                : [],
        };
    }

    saveSkillFolders(revision: unknown, folders: string[]): SkillFolderSettings {
        const previous = this.#config.skillFolders;

        if (revision !== this.skillFolders.revision) {
            throw new HttpError(
                409,
                "Another edit saved these skill folders. Reload them before saving again.",
            );
        }

        this.#config.skillFolders = {
            revision: this.skillFolders.revision + 1,
            folders: [...folders],
        };

        try {
            this.save();
        } catch (error) {
            this.#config.skillFolders = previous;

            throw error;
        }

        return this.skillFolders;
    }

    /** A missing or malformed key is an empty list. */
    get trustedSkillSources(): TrustedSkillSource[] {
        const list = this.#config.trustedSkillSources;

        return Array.isArray(list)
            ? list.filter(
                  (each) =>
                      typeof each?.path === "string" &&
                      typeof each.manifest === "string" &&
                      Array.isArray(each.skills),
              )
            : [];
    }

    get externalSkillsDir(): string | undefined {
        const typed = this.#config.externalSkillsDir;

        return typeof typed === "string" && typed.trim() !== "" ? typed : undefined;
    }

    saveExternalSkillsDir(typed: string | undefined): void {
        const previous = this.#config.externalSkillsDir;

        this.#config.externalSkillsDir = typed;

        try {
            this.save();
        } catch (error) {
            this.#config.externalSkillsDir = previous;

            throw error;
        }
    }

    /** Record a trusted folder, replacing an earlier record of the same path. */
    trustSkillSource(source: TrustedSkillSource): void {
        const previous = this.#config.trustedSkillSources;

        this.#config.trustedSkillSources = [
            ...this.trustedSkillSources.filter((each) => each.path !== source.path),
            source,
        ];

        try {
            this.save();
        } catch (error) {
            this.#config.trustedSkillSources = previous;

            throw error;
        }
    }

    get botEnvNames(): string[] {
        return botEnvNameList(this.#config.botEnvNames) ?? [];
    }

    get sharedPromptCache(): boolean {
        return this.#config.sharedPromptCache !== false;
    }

    get autoApproveBotCreate(): BotCreateApprovalMode {
        const raw = this.#config.autoApproveBotCreate;

        return raw !== undefined && BOT_CREATE_APPROVAL_MODES.has(raw) ? raw : "standard";
    }

    setAutoApproveBotCreate(value: unknown): BotCreateApprovalMode {
        const mode = parseBotCreateApprovalMode(value);
        // "off" is stored, not deleted: absent means the "standard" default.
        const next: NadiConfig = { ...this.#config, autoApproveBotCreate: mode };

        this.#write(next);
        this.#config = next;

        return this.autoApproveBotCreate;
    }

    setSharedPromptCache(value: boolean): boolean {
        // false is stored, not deleted: absent means on.
        const next: NadiConfig = { ...this.#config, sharedPromptCache: value };

        this.#write(next);
        this.#config = next;

        return this.sharedPromptCache;
    }

    setBotEnvNames(value: unknown): string[] {
        const names = botEnvNameList(value);

        if (names === undefined) {
            throw new HttpError(400, "botEnvNames must be a list of allowed env variable names.");
        }

        const next = { ...this.#config, botEnvNames: names };

        this.#write(next);
        this.#config = next;

        return [...names];
    }

    get computerStartOnBoot(): boolean {
        return this.#config.computer?.startOnBoot === true;
    }

    setComputerStartOnBoot(startOnBoot: unknown): boolean {
        if (typeof startOnBoot !== "boolean") {
            throw new HttpError(400, "startOnBoot must be true or false.");
        }

        const computer = { ...this.computerBinds, ...this.#config.computer, startOnBoot };
        const next = { ...this.#config, computer };

        this.#write(next);
        this.#config = next;

        return startOnBoot;
    }

    get computerPackages(): PackageDraft {
        const draft = this.#config.computer?.packages;

        return draft
            ? { ...imagePackages(draft), revision: draft.revision }
            : structuredClone({ ...EMPTY_PACKAGES, revision: 0 });
    }

    saveComputerPackages(edit: Record<string, unknown>): PackageDraft {
        if (Object.keys(edit).some((key) => !["revision", "apt", "npm", "python"].includes(key))) {
            throw new HttpError(400, "Image packages accept only apt, npm and Python lists.");
        }

        const previous = this.#config.computer;
        const revision = previous?.packages?.revision ?? 0;

        if (edit.revision !== revision) {
            throw new HttpError(
                409,
                "Another edit saved these packages. Reload the saved list first.",
            );
        }

        const packages = { ...imagePackages(edit), revision: revision + 1 };

        this.#config.computer = { ...previous, ...this.computerBinds, packages };

        try {
            this.save();
        } catch (error) {
            this.#config.computer = previous;

            throw error;
        }

        return structuredClone(packages);
    }

    get lastModel(): ModelChoice | undefined {
        return this.#config.lastModel;
    }

    set lastModel(choice: ModelChoice | undefined) {
        this.#config.lastModel = choice;
        this.save();
    }

    get themeDefault(): ThemeDefault | undefined {
        return this.#config.themeDefault;
    }

    get uiPrefs(): UiPrefs | undefined {
        return this.#config.uiPrefs ? { ...this.#config.uiPrefs } : undefined;
    }

    mergeUiPrefs(patch: UiPrefs): UiPrefs {
        const next: UiPrefs = { ...(this.#config.uiPrefs ?? {}), ...patch };

        this.#config.uiPrefs = next;
        this.save();

        return { ...next };
    }

    get background(): BackgroundConfig {
        return this.#config.background ?? {};
    }

    setBackground(next: BackgroundConfig): BackgroundConfig {
        const cleaned: BackgroundConfig = {};

        if (next.running !== undefined) {
            if (!Number.isInteger(next.running) || next.running < 1 || next.running > 50) {
                throw new HttpError(400, "background.running must be an integer between 1 and 50.");
            }

            cleaned.running = next.running;
        }

        if (next.commandQuietMinutes !== undefined) {
            if (
                typeof next.commandQuietMinutes !== "number" ||
                !Number.isFinite(next.commandQuietMinutes) ||
                next.commandQuietMinutes < 0 ||
                next.commandQuietMinutes > 1440
            ) {
                throw new HttpError(
                    400,
                    "background.commandQuietMinutes must be a number between 0 and 1440.",
                );
            }

            cleaned.commandQuietMinutes = next.commandQuietMinutes;
        }

        if (next.taskQuietMinutes !== undefined) {
            if (
                typeof next.taskQuietMinutes !== "number" ||
                !Number.isFinite(next.taskQuietMinutes) ||
                next.taskQuietMinutes < 0 ||
                next.taskQuietMinutes > 10080
            ) {
                throw new HttpError(
                    400,
                    "background.taskQuietMinutes must be a number between 0 and 10080.",
                );
            }

            cleaned.taskQuietMinutes = next.taskQuietMinutes;
        }

        if (Object.keys(cleaned).length === 0) {
            delete this.#config.background;
        } else {
            this.#config.background = cleaned;
        }

        this.save();

        return this.background;
    }

    set themeDefault(choice: ThemeDefault | undefined) {
        if (choice === undefined) {
            delete this.#config.themeDefault;
        } else {
            this.#config.themeDefault = choice;
        }

        this.save();
    }

    get titleModel(): string | undefined {
        return this.#config.titleModel;
    }

    set titleModel(model: string | undefined) {
        this.#config.titleModel = model;
        this.save();
    }

    get functionModels(): FunctionModels {
        return parseFunctionModels(this.#config);
    }

    setFunctionModel<K extends keyof FunctionModels>(key: K, value: FunctionModels[K]): void {
        const settings: FunctionModels = this.#config;

        settings[key] = value;
        this.save();
    }

    /** A live invitation may disclose a session even before anyone has redeemed it. */
    hasGuestInvite(canSee: (scope: string | undefined, role: "guest" | "viewer") => boolean) {
        return (
            this.#config.invites?.some(
                (invite) =>
                    invite.role !== "owner" &&
                    invite.expiresAt >= Date.now() &&
                    canSee(invite.session, invite.role),
            ) === true
        );
    }

    get defaultModel(): DefaultModelChoice | undefined {
        return this.#config.defaultModel;
    }

    set defaultModel(choice: DefaultModelChoice | undefined) {
        this.setMany({ defaultModel: choice ?? null });
    }

    /** The owner's choice of when the main bot compacts itself (`nadi/context/compaction.ts`); undefined: its default. */
    get noidCompactAt(): number | undefined {
        return this.#config.noidCompactAt;
    }

    set noidCompactAt(tokens: number | undefined) {
        if (tokens === undefined) {
            delete this.#config.noidCompactAt;
        } else {
            this.#config.noidCompactAt = tokens;
        }

        this.save();
    }

    /** The models Pi may start subagents on besides their session's own (`provider/modelId`); empty: none. */
    get subagentModels(): readonly string[] {
        const models = this.#config.subagentModels;

        // Read from a file people may have edited: only strings count.
        return Array.isArray(models) ? models.filter((each) => typeof each === "string") : [];
    }

    set subagentModels(models: readonly string[]) {
        if (models.length === 0) {
            delete this.#config.subagentModels;
        } else {
            this.#config.subagentModels = [...models];
        }

        this.save();
    }

    get approvalRule(): ApprovalRule {
        return this.#config.approvals ?? "anyone";
    }

    set approvalRule(rule: ApprovalRule) {
        if (rule === "anyone") {
            delete this.#config.approvals;
        } else {
            this.#config.approvals = rule;
        }

        this.save();
    }

    get externalHistory(): HistorySettings {
        return this.#config.externalHistory ?? { sources: [], grants: {} };
    }

    setExternalHistory(settings: HistorySettings): void {
        const prior = this.#config.externalHistory;

        this.#config.externalHistory = settings;

        try {
            this.save();
        } catch (error) {
            this.#config.externalHistory = prior;

            throw error;
        }
    }

    hasSessionInvite(id: string, now: number): boolean {
        return (
            this.#config.invites?.some(
                (invite) => invite.session === id && invite.expiresAt > now,
            ) ?? false
        );
    }

    /** Normal startup only, under the data-directory lock and after maintenance refusals. */
    migrateBuiltInExtensionChoices(): void {
        // Use the raw JSON so the save does not persist constructor normalization (e.g. tool groups).
        const raw = JSON.parse(readFileSync(this.file, "utf8")) as NadiConfig;
        const updates = migrateExtensionChoices(readExtensionChoices(raw));

        if (Object.keys(updates).length === 0) {
            return;
        }

        this.#write({ ...raw, ...updates });
        Object.assign(this.#config, updates);
    }

    get disabledExtensions(): readonly string[] {
        return this.#config.disabledExtensions ?? [];
    }

    get enabledExtensions(): readonly string[] {
        return this.#config.enabledExtensions ?? [];
    }

    /** Whether the owner turned a module on or off; undefined when they never chose, so its default applies. */
    extensionChoice(file: string): boolean | undefined {
        if (this.#config.disabledExtensions?.includes(file)) {
            return false;
        }

        if (this.#config.enabledExtensions?.includes(file)) {
            return true;
        }

        return undefined;
    }

    setExtensionEnabled(file: string, enabled: boolean): void {
        this.setExtensionsEnabled({ [file]: enabled });
    }

    /** Atomically apply one or more extension enable/disable choices; rolls back in-memory state if save() throws. */
    setExtensionsEnabled(updates: Record<string, boolean>): void {
        const entries = Object.entries(updates);

        if (entries.length === 0) {
            return;
        }

        const prevDisabled =
            this.#config.disabledExtensions === undefined
                ? undefined
                : [...this.#config.disabledExtensions];
        const prevEnabled =
            this.#config.enabledExtensions === undefined
                ? undefined
                : [...this.#config.enabledExtensions];
        const disabled = new Set(prevDisabled ?? []);
        const turnedOn = new Set(prevEnabled ?? []);

        for (const [file, enabled] of entries) {
            if (enabled) {
                disabled.delete(file);
                turnedOn.add(file);
            } else {
                disabled.add(file);
                turnedOn.delete(file);
            }
        }

        if (disabled.size === 0) {
            delete this.#config.disabledExtensions;
        } else {
            this.#config.disabledExtensions = [...disabled].sort();
        }

        if (turnedOn.size === 0) {
            delete this.#config.enabledExtensions;
        } else {
            this.#config.enabledExtensions = [...turnedOn].sort();
        }

        try {
            this.save();
        } catch (error) {
            if (prevDisabled === undefined) {
                delete this.#config.disabledExtensions;
            } else {
                this.#config.disabledExtensions = prevDisabled;
            }

            if (prevEnabled === undefined) {
                delete this.#config.enabledExtensions;
            } else {
                this.#config.enabledExtensions = prevEnabled;
            }

            throw error;
        }
    }

    get samskaraBudgetTokens(): number {
        const value = this.#config.samskaraBudgetTokens;

        if (
            typeof value === "number" &&
            Number.isSafeInteger(value) &&
            value >= SAMSKARA_BUDGET_MIN &&
            value <= SAMSKARA_BUDGET_MAX
        ) {
            if (value === 2_000 && this.#config.samskaraBudgetMigrated !== true) {
                return SAMSKARA_BUDGET_DEFAULT;
            }

            return value;
        }

        return SAMSKARA_BUDGET_DEFAULT;
    }

    setSamskaraBudgetTokens(value: unknown): number {
        if (
            typeof value !== "number" ||
            !Number.isSafeInteger(value) ||
            value < SAMSKARA_BUDGET_MIN ||
            value > SAMSKARA_BUDGET_MAX
        ) {
            throw new HttpError(
                400,
                `budgetTokens must be a whole number from ${SAMSKARA_BUDGET_MIN} to ${SAMSKARA_BUDGET_MAX}.`,
            );
        }

        const previous = this.#config.samskaraBudgetTokens;
        const previousMigrated = this.#config.samskaraBudgetMigrated;

        this.#config.samskaraBudgetTokens = value;
        this.#config.samskaraBudgetMigrated = true;

        try {
            this.save();
        } catch (error) {
            if (previous === undefined) {
                delete this.#config.samskaraBudgetTokens;
            } else {
                this.#config.samskaraBudgetTokens = previous;
            }

            if (previousMigrated === undefined) {
                delete this.#config.samskaraBudgetMigrated;
            } else {
                this.#config.samskaraBudgetMigrated = previousMigrated;
            }

            throw error;
        }

        return value;
    }

    get samskaraCardTokenLimit(): number {
        const value = this.#config.samskaraCardTokenLimit;

        if (
            typeof value === "number" &&
            Number.isSafeInteger(value) &&
            value >= SAMSKARA_CARD_LIMIT_MIN &&
            value <= SAMSKARA_CARD_LIMIT_MAX
        ) {
            return value;
        }

        return SAMSKARA_CARD_LIMIT_DEFAULT;
    }

    setSamskaraCardTokenLimit(value: unknown): number {
        if (
            typeof value !== "number" ||
            !Number.isSafeInteger(value) ||
            value < SAMSKARA_CARD_LIMIT_MIN ||
            value > SAMSKARA_CARD_LIMIT_MAX
        ) {
            throw new HttpError(
                400,
                `Samskara per-card token limit must be an integer from ${SAMSKARA_CARD_LIMIT_MIN} to ${SAMSKARA_CARD_LIMIT_MAX}.`,
            );
        }

        const previous = this.#config.samskaraCardTokenLimit;

        this.#config.samskaraCardTokenLimit = value;

        try {
            this.save();
        } catch (error) {
            if (previous === undefined) {
                delete this.#config.samskaraCardTokenLimit;
            } else {
                this.#config.samskaraCardTokenLimit = previous;
            }

            throw error;
        }

        return value;
    }

    /** The value of a limit stored in `limits`: the owner's when valid, else its default. */
    limit(key: LimitKey): number {
        return limitValue(limitRow(key), this.#config.limits?.[key]);
    }

    /** Whether the owner stored a valid value of their own for `key` (one equal to the default included). */
    limitSet(key: LimitKey): boolean {
        return isLimitValue(limitRow(key), this.#config.limits?.[key]);
    }

    /** Apply checked changes (`parseLimitChanges`) at once: `null` drops a key. Nothing changes when saving fails. */
    setLimits(changes: LimitChanges, noidCompactAt?: number): void {
        const next = { ...this.#config };

        withLimits(next, changes);

        if (noidCompactAt !== undefined) {
            next.noidCompactAt = noidCompactAt;
        }

        this.#write(next);
        this.#config = next;
    }

    /**
     * Save several checked owner settings (`app.updateSettings`) in one write of `config.json`: one next copy, written
     * whole (temp file, then rename), then used. Nothing changes when saving fails. Stored shapes match the one-setting
     * setters: defaults are dropped rather than stored. Returns false, writing nothing, when nothing would change.
     */
    setMany(changes: SettingsChanges): boolean {
        const next: NadiConfig = { ...this.#config };

        withFunctionModels(next, changes.functionModels ?? {});

        if (changes.limits !== undefined) {
            withLimits(next, changes.limits);
        }

        if (changes.noidCompactAt !== undefined) {
            next.noidCompactAt = changes.noidCompactAt;
        }

        if (changes.uiPrefs !== undefined) {
            next.uiPrefs = { ...next.uiPrefs, ...changes.uiPrefs };
        }

        withOwnerChoices(next, changes);

        if (JSON.stringify(next) === JSON.stringify(this.#config)) {
            return false;
        }

        this.#write(next);
        this.#config = next;

        return true;
    }

    userByToken(token: string): User | undefined {
        const hash = hashToken(token);

        return this.#config.users.find((user) => sameHash(user.tokenHash, hash));
    }

    userById(id: string): User | undefined {
        return this.#config.users.find((user) => user.id === id);
    }

    addUser(name: string, role: Role, sessions?: string[]): { user: User; token: string } {
        const token = newToken();
        const user: User = {
            id: randomUUID(),
            name,
            role,
            tokenHash: hashToken(token),
            createdAt: Date.now(),
            ...(sessions === undefined ? {} : { sessions: [...sessions] }),
        };

        this.#config.users.push(user);
        this.save();

        return { user, token };
    }

    updateUser(
        id: string,
        patch: Partial<
            Pick<User, "name" | "lastSeen" | "role" | "sessions" | "tunnel" | "budget" | "face">
        >,
    ): void {
        const user = this.userById(id);

        if (user === undefined) {
            return;
        }

        // The owner stays the owner, and nobody else becomes one.
        if (patch.role !== undefined && (user.role === "owner" || patch.role === "owner")) {
            delete patch.role;
        }

        if ("sessions" in patch && user.role === "owner") {
            delete patch.sessions;
        }

        if ("budget" in patch && user.role === "owner") {
            delete patch.budget;
        }

        Object.assign(user, patch);

        if (user.sessions === undefined) {
            delete user.sessions;
        }

        if (user.budget === undefined) {
            delete user.budget;
        }

        if (user.face === undefined) {
            delete user.face;
        }

        this.save();
    }

    /** Remove someone (never the owner), and the invites they made, which could no longer be used. */
    removeUser(id: string): void {
        this.#config.users = this.#config.users.filter(
            (user) => user.id !== id || user.role === "owner",
        );

        if (!this.#config.users.some((user) => user.id === id)) {
            this.#config.invites = this.#config.invites?.filter(
                (invite) => invite.createdBy !== id,
            );
        }

        this.save();
    }

    /** Keep a new invite. A person keeps at most `MAX_INVITES` live: beyond that, their oldest ends. */
    addInvite(code: string, invite: Omit<StoredInvite, "codeHash">): void {
        this.#pruneInvites();
        const theirs = (this.#config.invites ?? []).filter(
            (each) => each.createdBy === invite.createdBy,
        );
        const ending = new Set(theirs.slice(0, Math.max(0, theirs.length - MAX_INVITES + 1)));

        this.#config.invites = [
            ...(this.#config.invites ?? []).filter((each) => !ending.has(each)),
            { codeHash: hashToken(code), ...invite },
        ];
        this.save();
    }

    /** A live invite by its code, or undefined when there is none or it expired. */
    invite(code: string): StoredInvite | undefined {
        this.#pruneInvites();
        const hash = hashToken(code);

        return this.#config.invites?.find((invite) => sameHash(invite.codeHash, hash));
    }

    /** Remove an invite, and say whether it was there (and live). */
    removeInvite(code: string): boolean {
        const found = this.invite(code);

        if (found === undefined) {
            return false;
        }

        this.#config.invites = this.#config.invites?.filter((invite) => invite !== found);
        this.save();

        return true;
    }

    #pruneInvites(): void {
        const now = Date.now();
        const live = (this.#config.invites ?? []).filter((invite) => invite.expiresAt >= now);

        if (live.length !== (this.#config.invites ?? []).length) {
            this.#config.invites = live;
            this.save();
        }
    }

    /**
     * Replace the owner token, signing out every device that used the old one. Owner invites not yet used go too: one
     * spent later would hand out the new token.
     */
    rotateOwnerToken(): string {
        const token = newToken();

        this.#config.ownerToken = token;
        const owner = this.#config.users.find((user) => user.role === "owner");

        if (owner !== undefined) {
            owner.tokenHash = hashToken(token);
        }

        if (this.#config.invites !== undefined) {
            this.#config.invites = this.#config.invites.filter((invite) => invite.role !== "owner");
        }

        this.save();

        return token;
    }

    save(): void {
        this.#write(this.#config);
    }

    #write(config: NadiConfig): void {
        mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
        const temp = `${this.file}.${process.pid}.tmp`;

        writeFileSync(temp, `${JSON.stringify(config, null, "\t")}\n`, { mode: 0o600 });
        chmodSync(temp, 0o600);
        renameSync(temp, this.file);
    }
}
