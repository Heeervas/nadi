/**
 * Nadi's bots: persistent teammates, each a session with one continuous thread, a name, a role, a face, and a place to
 * work. A bot is an ordinary session whose meta carries its profile (`SessionMeta.bot`), so the session list, its
 * updates, and a restart's recovery carry bots with no store of their own; its instructions are the session's own
 * (Durable's per-conversation `instructions`). A computer bot works in `bots/<slug>` on the shared computer, a host bot
 * in a folder of this machine. The main bot is made on first open and cannot be archived.
 */
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { BotToolPolicy, ToolSelection } from "../tools/policy-types.ts";
import { isFreshToolPolicy, storedDelegates } from "../tools/tool-policy.ts";
import { agentInputs, TemplateSync } from "../tools/template-sync.ts";
import { parseSkillsField, skillSelection, skillSettingsView } from "../skills/skill-policy.ts";
import {
    skillCategory,
    skillCategoryRoots,
    skillSourceKind,
    type SkillCategoryRoot,
    type SkillList,
} from "../skills/skills.ts";
import { SESSION_TOOLS_EXTENSION } from "../../sessions/runs/session-tools.ts";
import {
    computerFolders,
    FOLDER_LIMITS,
    folderRow,
    type HostFolders,
    rowContext,
    usableFolders,
} from "../skills/skill-folders.ts";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
    AgentDoc,
    configure,
    InboxDoc,
    LiveDoc,
    type AgentState,
    type ConversationId,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { Delegations } from "./coordination/delegations.ts";
import { groupRoomProfile } from "./coordination/profile-sessions.ts";
import type { User } from "../../runtime/config.ts";
import { type SessionMeta, SessionsDoc, TurnsDoc } from "../../storage/docs.ts";
import type { Client } from "../../sessions/room.ts";
import {
    resolveProfileModel,
    setProfileModelSource,
    validateProfileDefaults,
    type ProfileModel,
} from "./profile-model.ts";
import { checkedSpeed, type RequestSpeed } from "../../models/providers/request-speed.ts";
import { describe, HttpError } from "../../runtime/errors.ts";
import { canonicalHostPath } from "../../runtime/paths.ts";
import {
    activeForkAnchor,
    isForkableBotSession,
    ownerForkBot,
    ownerOf,
    ownerProfileStart,
    requireOwner,
} from "./owner.ts";
import { mainAgentFile, mainAgentPath } from "../computer/host-cutover.ts";
import { COMPUTER_HOME, hostWorkspacesDir, inComputerWorkspaces } from "../computer/computer.ts";
import { hostWorkspaceToComputerPath, managedPathKey } from "../computer/computer-binds.ts";
import { nameBot, type Naming } from "./naming.ts";
import {
    publishAgentFile,
    renderNewAgentFile,
    unpublishAgentFile,
} from "../agent-files/agent-file-create.ts";
import { botNameClash, renameBotInCommit } from "./bot-rename.ts";
import { recordUsage } from "../../sessions/lifecycle/titles.ts";
import {
    type AgentFile,
    agentFileMemoryInjection,
    agentFileName,
    agentFileModel,
    agentFilePolicy,
    agentFolders,
    agentFoldersStatKey,
    agentFrontmatter,
    checkAgentFileFolder,
    loadAgentFiles,
    MAX_AGENT_NAME,
    MAX_AGENT_FILE_BYTES,
    readableAgentFileStatKey,
    readableAgentFileStats,
    readAgentSource,
} from "../agent-files/agent-files.ts";
import { cutWhole } from "../../sessions/records/cut.ts";
import {
    assertNotComputerWorkspace,
    legacyBotSlug,
    noticeComputerFallback,
    profileStartCwd,
    computerBotSlug,
    computerWorkspaceCwd,
    placeComputerWorkspace,
    setupHostInstructions,
    validateHostWorkspace,
} from "./bot-workspaces.ts";
import {
    AgentFilePermissionError,
    agentFileRevision,
    checkAgentFilePermissions,
    compareAndReplaceAgentFile,
    editAgentFile,
    NADI_SAVE,
    previewAgentFileEdit,
    readAgentFileForEdit,
    readAgentMemorySetting,
} from "../agent-files/agent-file-edit.ts";
import { inspectPreloadSkills } from "../skills/warm-trunk.ts";
import { skillFoldersIn, skillsIn, withinResourceDeadline } from "../../work/files/env-files.ts";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Skill } from "@earendil-works/pi-coding-agent";
import {
    AVATAR_STYLES,
    EXCLUSIVE_ACCESSORIES,
    PICKABLE_ACCESSORIES,
    ROBOT_SHELLS,
    pickRobotEyes,
    type AvatarStyle,
    type RobotAccessory,
    type RobotEyes,
    type RobotShell,
    type StoredAvatar,
} from "../../../../web/faces/robot/catalog.js";
import type { LimitReader } from "../../runtime/limits.ts";

export type { AvatarStyle, RobotAccessory, RobotEyes, RobotShell, StoredAvatar };

/** Faces: the skins, eyes, and shapes `web/faces/params.js` draws. */
export const SKINS = ["jelly", "clay", "chrome", "holo", "pixel"] as const;
export const EYES = ["capsule", "visor", "dots"] as const;
export const SHAPES = [
    "blob",
    "rectangle",
    "triangle",
    "diamond",
    "pentagon",
    "hexagon",
    "octagon",
    "star",
    "flower",
    "pumpkin",
    "cat",
    "dog",
    "drop",
    "cloud",
    "ghost",
] as const;

export type BotProfile = {
    /** New interactive chats only. Absent follows the global default. */
    defaultSpeed?: RequestSpeed;
    id: string;
    name: string;
    /** What the bot is for, in a line: shown under its name, and told to it. */
    role: string;
    /** `#rrggbb`: its face's color. */
    color: string;
    skin?: (typeof SKINS)[number];
    eyes?: (typeof EYES)[number];
    shape?: (typeof SHAPES)[number];
    /** Chosen avatar style and parts; absent derives a robot from its id (or terminal + om for main). */
    avatar?: StoredAvatar;
    /** Automatic Samskara context (defaults on). Does not grant or revoke any tools. */
    memoryInjection?: boolean;
    /** Where it works: the shared computer, or a folder of this machine. */
    kind: "computer" | "host";
    /** Host workspace on the profile anchor, independent of any chat's cwd. Legacy profiles may have none. */
    workspacePath?: string;
    /** Stable Computer folder name, independent of profile renames and workspace overrides. */
    computerSlug?: string;
    /** The main bot: made on first open, never archived. */
    main?: true;
    /** Setup controls this Om's placement. Keep its original Computer folder and an allocated Host folder for return trips. */
    setupPlacement?: { computerCwd: string; hostCwd?: string };
    /** The agent file it is made from (`agent-files.ts`): its name, role, and instructions are the file's. */
    file?: string;
    /** Retired provenance only: this path no longer claims or resolves an agent file. */
    fileClaimReleased?: true;
    /** Archived because its file is gone: it comes back with the file. */
    fileGone?: true;
    /** Wake routes the owner held when moving the bot to Host (`bot-move.ts`); moving back clears them. */
    paused?: BotPause;
    /** Proactivity (`botProactivityLevel` in `triggers/attention.ts`): no `pulse` is Off; `shadow` is old and ignored. */
    proactivity?: import("../../triggers/attention-doc.ts").BotProactivity;
};

/** Routines are `<session>/<schedule id>`; hooks are `hookPauseKey` of their id, so the profile holds no address. */
export type BotPause = {
    routines?: string[];
    hooks?: string[];
    mail?: true;
    delegations?: true;
    at: number;
};

export function hookPauseKey(id: string): string {
    return createHash("sha256").update(id).digest("hex").slice(0, 16);
}

export type BotRequest = {
    name?: unknown;
    role?: unknown;
    instructions?: unknown;
    color?: unknown;
    skin?: unknown;
    eyes?: unknown;
    shape?: unknown;
    avatar?: unknown;
    memoryInjection?: unknown;
    fileRevision?: unknown;
    kind?: unknown;
    folder?: unknown;
    /** The owner web form may change where the profile keeps files, not the cwd of any existing chat. */
    workspacePath?: unknown;
    /** The id the sheet drew its face from, so the bot looks as it did there; another is made when it is taken. */
    id?: unknown;
};

const MAX_NAME = MAX_AGENT_NAME;
const MAX_ROLE = 160;

function checkedMemoryInjection(value: unknown): boolean | undefined {
    if (value !== undefined && typeof value !== "boolean") {
        throw new HttpError(400, "Include Samskara automatically must be true or false.");
    }

    return value;
}

function saveFileMemoryInjection(
    previous: BotProfile,
    current: BotProfile,
    value: boolean | undefined,
    revision: unknown,
): string | undefined {
    if (value === undefined) {
        return;
    }

    const { file: path, fileGone, fileClaimReleased } = current;

    if (path !== previous.file || fileGone || fileClaimReleased) {
        throw new HttpError(409, "The bot's agent-file binding changed or is unavailable.");
    }

    if (path === undefined) {
        return;
    }

    if (typeof revision !== "string") {
        throw new HttpError(409, "Reload the bot's settings before saving automatic Samskara.");
    }

    try {
        const before = readAgentFileForEdit(path);

        if (revision !== before.revision) {
            throw new HttpError(409, "The agent file changed. Reload its revision before editing.");
        }

        const { next } = previewAgentFileEdit(before.source, { memoryInjection: value }, NADI_SAVE);

        if (next !== before.source) {
            compareAndReplaceAgentFile(path, before, next, checkAgentFilePermissions(path));
        }

        return agentFileRevision(next);
    } catch (error) {
        throw new HttpError(409, `Cannot save the agent file: ${describe(error)}`);
    }
}

/** A scan may have yielded since reading the file; don't apply an older value over Save. */
function syncFileMemoryInjection(bot: BotProfile, path: string): void {
    try {
        const { source } = readAgentFileForEdit(path);
        const value = agentFileMemoryInjection(agentFrontmatter(source).frontmatter);

        if (value === undefined) {
            delete bot.memoryInjection;
        } else {
            bot.memoryInjection = value;
        }
    } catch {
        // Like other file settings, keep the last good value if the file became unreadable.
    }
}

function syncMainProfile(
    meta: SessionMeta,
    current: BotProfile,
    file: AgentFile,
    workspace?: string,
) {
    const { path, name, memoryInjection } = file;

    if (
        current.file === path &&
        current.name === name &&
        workspace === undefined &&
        current.memoryInjection === memoryInjection
    ) {
        return;
    }

    meta.bot = { ...current, file: path, name, ...optional("workspacePath", workspace) };
    syncFileMemoryInjection(meta.bot, path);

    if (meta.title === current.name) {
        meta.title = name;
    }

    meta.updatedAt = Date.now();
}

const MAIN_BOT_PROFILE: Omit<BotProfile, "id"> = {
    name: "Om",
    role: "Chief of staff: keeps an eye on the other bots, and does work itself",
    color: "#7aa2f7",
    skin: "holo",
    eyes: "capsule",
    kind: "computer",
    main: true,
};

const MAIN_BOT_INSTRUCTIONS =
    "You are the owner's main bot. When a job belongs to another bot, say which one; otherwise do it yourself.";

function text(value: unknown, what: string, max: number, required: boolean): string | undefined {
    if (value === undefined || value === null) {
        if (required) {
            throw new HttpError(400, `Give the bot a ${what}.`);
        }

        return undefined;
    }

    if (typeof value !== "string") {
        throw new HttpError(400, `The ${what} must be text.`);
    }

    const trimmed = value.replace(/\s+/g, " ").trim();

    if (required && trimmed === "") {
        throw new HttpError(400, `Give the bot a ${what}.`);
    }

    if (trimmed.length > max) {
        throw new HttpError(400, `A bot's ${what} is at most ${max} characters.`);
    }

    return trimmed;
}

function pick<T extends string>(
    value: unknown,
    allowed: readonly T[],
    what: string,
): T | undefined {
    if (value === undefined || value === null || value === "") {
        return undefined;
    }

    if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
        throw new HttpError(400, `Unknown ${what}: ${String(value)}.`);
    }

    return value as T;
}

function color(value: unknown): string | undefined {
    if (value === undefined || value === null || value === "") {
        return undefined;
    }

    if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value)) {
        throw new HttpError(400, "A face's color is #rrggbb.");
    }

    return value.toLowerCase();
}

/**
 * Shared write validator for stored avatars (bot create, bot update, and `/api/me`).
 * - `undefined`: absent (caller keeps existing value on update / omits on create).
 * - `null`: explicit reset to default (caller removes stored avatar).
 * - object: requires a supported style, valid optional shell/accessory/eyes ids, and a real boolean `animated`.
 *   Exclusive accessories (`om`) are allowed only when `allowMain` is true.
 */
export function parseAvatar(
    value: unknown,
    { allowMain }: { allowMain: boolean },
): StoredAvatar | null | undefined {
    if (value === undefined) {
        return undefined;
    }

    if (value === null) {
        return null;
    }

    if (typeof value !== "object" || Array.isArray(value)) {
        throw new HttpError(400, "An avatar must be an object with a style.");
    }

    const raw = value as Record<string, unknown>;

    if (typeof raw.style !== "string" || !AVATAR_STYLES.includes(raw.style as AvatarStyle)) {
        throw new HttpError(400, `Unknown avatar style: ${String(raw.style)}.`);
    }

    const style = raw.style as AvatarStyle;
    let shell: RobotShell | undefined;

    if (raw.shell !== undefined) {
        if (typeof raw.shell !== "string" || !ROBOT_SHELLS.includes(raw.shell as RobotShell)) {
            throw new HttpError(400, `Unknown avatar shell: ${String(raw.shell)}.`);
        }

        shell = raw.shell as RobotShell;
    }

    const accessory = parseAvatarAccessory(raw.accessory, allowMain);
    const eyes = pickRobotEyes(raw.eyes);

    if (raw.eyes !== undefined && eyes === undefined) {
        throw new HttpError(400, "Avatar eyes must be bars, wide, or dots.");
    }

    let animated: boolean | undefined;

    if (raw.animated !== undefined) {
        if (typeof raw.animated !== "boolean") {
            throw new HttpError(400, "Avatar animated must be true or false.");
        }

        animated = raw.animated;
    }

    return {
        style,
        ...optional("shell", shell),
        ...optional("accessory", accessory),
        ...optional("eyes", eyes),
        ...optional("animated", animated),
    };
}

function parseAvatarAccessory(value: unknown, allowMain: boolean): RobotAccessory | undefined {
    if (value === undefined) {
        return undefined;
    }

    if (typeof value === "string" && EXCLUSIVE_ACCESSORIES.has(value)) {
        if (!allowMain) {
            throw new HttpError(400, `Avatar accessory ${value} is only for the main bot.`);
        }

        return value as RobotAccessory;
    }

    const pick = PICKABLE_ACCESSORIES.find((accessory) => accessory === value);

    if (pick === undefined) {
        throw new HttpError(400, `Unknown avatar accessory: ${String(value)}.`);
    }

    return pick;
}

/** A person's face, as `POST /api/me` gets it: the same picks as a bot's, each one optional; none is the face from their id. */
export type PersonFace = {
    color?: string;
    skin?: (typeof SKINS)[number];
    eyes?: (typeof EYES)[number];
    shape?: (typeof SHAPES)[number];
    avatar?: StoredAvatar;
};

/**
 * A person's face from a request, checked as a bot's is: absent or "" leaves color/skin/eyes/shape to their id.
 * When `avatar` is absent, `keptAvatar` is preserved so legacy or unrelated saves never erase a stored avatar;
 * explicit `avatar: null` clears it.
 */
export function personFace(value: unknown, keptAvatar?: StoredAvatar): PersonFace {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new HttpError(400, "A face is an object of color, skin, eyes, shape, and avatar.");
    }

    const request = value as Record<string, unknown>;
    const avatar = parseAvatar(request.avatar, { allowMain: false });
    const nextAvatar = request.avatar === undefined ? keptAvatar : (avatar ?? undefined);

    return {
        ...optional("color", color(request.color)),
        ...optional("skin", pick(request.skin, SKINS, "skin")),
        ...optional("eyes", pick(request.eyes, EYES, "eyes")),
        ...optional("shape", pick(request.shape, SHAPES, "shape")),
        ...optional("avatar", nextAvatar),
    };
}

/** A folder name from a bot's name: lowercase letters, digits, and dashes. */
export function slugOf(name: string): string {
    return slug(name, 32, "bot");
}

/** Text as a folder name: accents dropped, lowercase words joined by dashes, at most `max`, never ending in a dash. */
export function slug(text: string, max: number, fallback: string): string {
    return (
        text
            .normalize("NFKD")
            .replace(/\p{M}+/gu, "")
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .slice(0, max)
            .replace(/^-+|-+$/g, "") || fallback
    );
}

function sameReloadAnchor(
    original: import("../../storage/docs.ts").SessionMeta | undefined,
    bot: BotProfile,
    path: string,
    cwd: string,
) {
    return original?.cwd === cwd && original.bot?.id === bot.id && original.bot.file === path;
}

function policySource(
    meta:
        | Pick<
              import("../../storage/docs.ts").SessionMeta,
              "forkedFrom" | "botStartedFrom" | "linkedFrom"
          >
        | undefined,
    forks: boolean,
): number | undefined {
    return (
        (forks ? meta?.forkedFrom?.id : undefined) ?? meta?.botStartedFrom ?? meta?.linkedFrom?.id
    );
}

type ToolOrigin = {
    id: ConversationId;
    bot: BotProfile | undefined;
    forked: boolean;
    fresh?: import("../../storage/docs.ts").SessionMeta["profileSession"];
    groupAnchor?: ConversationId;
    forkAnchor?: ConversationId;
};

type SkillSettingsRequest = {
    revision?: unknown;
    mode?: unknown;
    skills?: unknown;
    excludeSkills?: unknown;
    preloadSkills?: unknown;
};

type ModelDefaultsRequest = { revision?: unknown; model?: unknown; thinking?: unknown };

function modelFileDefaults(path: string) {
    try {
        const { revision, source } = readAgentFileForEdit(path);

        return { revision, ...modelDefaultsFromSource(source) };
    } catch {
        return undefined;
    }
}

/** Model and thinking resolve per key, as the reader does: the effective namespace first, then the shared top-level key. */
export function modelDefaultsFromSource(source: string) {
    const { fields, fileKeys } = agentFilePolicy(agentFrontmatter(source).frontmatter);
    const { model, thinking } = fields;

    if (model === null || thinking === null) {
        throw new HttpError(409, "Agent file model defaults cannot be read.");
    }

    return {
        model: modelFileValue(model, "model") ?? null,
        thinking: modelFileValue(thinking, "thinking") ?? null,
        fileKeys: { model: fileKeys.model, thinking: fileKeys.thinking },
    };
}

function modelFileSource(path: string) {
    try {
        return readAgentFileForEdit(path);
    } catch {
        return undefined;
    }
}

function modelFileValue(value: unknown, field: string): string | null | undefined {
    if (value === undefined || value === null || typeof value === "string") {
        return value;
    }

    throw new HttpError(400, `${field} must be text or null to clear it.`);
}

function requestedModelDefaults(request: ModelDefaultsRequest | null) {
    if (typeof request?.revision !== "string") {
        throw new HttpError(400, "Load the agent file's revision before saving model defaults.");
    }

    const model = modelFileValue(request.model, "model");
    const thinking = modelFileValue(request.thinking, "thinking");

    if (model === "inherit" || (model === undefined && thinking === undefined)) {
        throw new HttpError(400, "Send a model or thinking change; use null to clear the pin.");
    }

    return { revision: request.revision, model, thinking };
}

/** How much of a SKILL.md the router mark is looked for in: its front matter comes first. */
const ROUTER_READ_BYTES = 16_384;

/** Whether a Host skill's front matter marks it a router (`metadata.role: router`, from Organize skills). */
function isRouterSkill(filePath: string): boolean {
    const bytes = Buffer.alloc(ROUTER_READ_BYTES);
    let length: number;

    try {
        const fd = openSync(filePath, "r");

        try {
            length = readSync(fd, bytes, 0, bytes.length, 0);
        } finally {
            closeSync(fd);
        }
    } catch {
        return false;
    }

    try {
        const { frontmatter } = parseFrontmatter(bytes.subarray(0, length).toString("utf8")) as {
            frontmatter?: { metadata?: unknown };
        };
        const metadata = frontmatter?.metadata;

        return (
            typeof metadata === "object" &&
            metadata !== null &&
            (metadata as Record<string, unknown>).role === "router"
        );
    } catch {
        return false;
    }
}

/** A bot's skill catalogue as read: where, which skills (with their real paths), and the roots that categorize them. */
export type SkillListing = {
    env: ExecutionEnv;
    skills: Skill[];
    roots: readonly SkillCategoryRoot[];
    /** Read on the Host, where router marks are read too; a Computer's skills are read in its container. */
    host: boolean;
    ctx: Context;
};

/**
 * Read the bot's skills within the resource deadline, on the Host or in its running Computer, and hand them to `use`.
 * Undefined when the Host folder is claimed elsewhere. Shared by Edit bot → Skills and Recommend (`recommend.ts`): the
 * paths stay on the server.
 */
export async function withSkillListing<T>(
    app: NadiApp,
    bot: BotProfile,
    cwd: string,
    extra: HostFolders,
    use: (listing: SkillListing) => Promise<T>,
): Promise<T | undefined> {
    return withinResourceDeadline(async (ctx) => {
        if (bot.kind === "computer") {
            // The mounted binds are read only when there is a folder to translate.
            const none = extra.bot.length + extra.global.length === 0;
            const inside = none ? extra : computerFolders(extra, await app.computerSkillBinds())!;
            const optional = new Set([...inside.bot, ...inside.global]);
            const botSet = new Set(inside.bot);
            const globalSet = new Set(inside.global);
            const sharedAgents = `${COMPUTER_HOME}/.agents/skills`;
            const folders = skillFoldersIn(cwd, COMPUTER_HOME, inside);
            const roots: SkillCategoryRoot[] = folders.map((dir, index) => ({
                dir,
                ...(index < 2 && dir !== sharedAgents && !optional.has(dir)
                    ? { project: true }
                    : {}),
                ...(dir === "/opt/nadi-skills" ? { builtIn: true } : {}),
                ...(botSet.has(dir)
                    ? { externalKind: "bot" as const, externalLabel: basename(dir) || dir }
                    : globalSet.has(dir)
                      ? { externalKind: "global" as const, externalLabel: basename(dir) || dir }
                      : {}),
            }));

            return app.computer.withRunningEnvironment(cwd, ctx, async (env) =>
                use({
                    env,
                    skills: await skillsIn(env, folders, ctx, optional),
                    roots,
                    host: false,
                    ctx,
                }),
            );
        }

        if (!app.claims(cwd)) {
            return use({
                env: app.envAt(cwd),
                skills: app.skills(cwd, extra),
                roots: [
                    ...extra.bot.map((dir) => ({
                        dir,
                        externalKind: "bot" as const,
                        externalLabel: basename(dir) || dir,
                    })),
                    ...extra.global.map((dir) => ({
                        dir,
                        externalKind: "global" as const,
                        externalLabel: basename(dir) || dir,
                    })),
                    ...skillCategoryRoots(cwd, app.skillSources()),
                ],
                host: true,
                ctx,
            });
        }

        return undefined;
    }, context);
}

/** Why Edit bot cannot change a bot's skill folders. */
function foldersReadOnly(bot: BotProfile): string {
    if (bot.main === true) {
        return "The main bot reads its skill folders from its agent file: edit the file to change them.";
    }

    return bot.file === undefined
        ? "This bot has no agent file to keep skill folders in."
        : "This bot's settings are saved in Nadi, or its agent file is read-only.";
}

async function skillSettingsCatalogue(
    app: NadiApp,
    bot: BotProfile,
    cwd: string,
    names: readonly string[],
    allowed: SkillList,
    extra: HostFolders,
) {
    const reader: LimitReader = (key) => app.config.limit(key);

    try {
        // `routers` only on the Host: a Computer's skills are read in its container, and never woken for this.
        const catalogue = await withSkillListing(
            app,
            bot,
            cwd,
            extra,
            async ({ env, skills, roots, host, ctx }) => ({
                available: skills.map(({ name, description, filePath }) => ({
                    name,
                    description,
                    category: skillCategory(filePath, roots),
                    sourceKind: skillSourceKind(filePath, roots),
                    ...(host && isRouterSkill(filePath) ? { router: true } : {}),
                })),
                catalogueUnavailable: false,
                preloadCheck: await inspectPreloadSkills(env, names, skills, allowed, ctx, reader),
            }),
        );

        if (catalogue !== undefined) {
            return catalogue;
        }
    } catch {
        // The file can still be edited when the catalogue is unavailable.
    }

    return {
        available: [],
        catalogueUnavailable: true,
        preloadCheck: await inspectPreloadSkills(undefined, names, [], allowed, context, reader),
    };
}

const AGENT_FILES_TARGET_TTL_MS = 5_000;

export class Bots {
    readonly #app: NadiApp;
    /** The agent files as last synced (`agentInputs`): none of them changed while it is the same. */
    #synced: string | undefined;
    #agentFilesCache?: {
        scopeKey: string;
        signature: string;
        folderStats: string;
        fileStats: Map<string, string>;
        loadedAt: number;
        loaded: ReturnType<typeof loadAgentFiles> & { reserved: Set<string> };
    };
    readonly delegations: Delegations;
    readonly #templates: TemplateSync;
    /** Agent files no bot could be made from, by path, so each is told about once. */
    /** Current owner-only warnings by file, including those waiting for the first owner tab. */
    readonly #agentFileWarnings = new Map<
        string,
        { message: string; delivered: WeakSet<Client> }
    >();
    #syncing: Promise<void> | undefined;

    constructor(app: NadiApp) {
        this.#app = app;
        this.delegations = new Delegations(app);
        this.#templates = new TemplateSync(app);
    }

    /** The bots, with their sessions; archived ones only when asked. */
    list({ archived = false }: { archived?: boolean } = {}): {
        conversationId: ConversationId;
        bot: BotProfile;
    }[] {
        // From the catalogue the app keeps, not the list it builds for the app: bots are looked up often.
        return Object.entries(this.#app.sessionCatalogue()).flatMap(([id, meta]) =>
            meta.bot !== undefined && (archived || meta.archived !== true)
                ? [{ conversationId: Number(id) as unknown as ConversationId, bot: meta.bot }]
                : [],
        );
    }

    async setRetired(user: User, id: ConversationId, retired: unknown): Promise<void> {
        requireOwner(user, "Only the owner retires or restores bots.");
        this.#app.requireSee(user, id);

        if (typeof retired !== "boolean") {
            throw new HttpError(400, "retired must be true or false.");
        }

        await this.#app.harness.commit(async (tx) => {
            const { items } = await tx.doc(SessionsDoc);
            const meta = items[String(id)];
            const bot = meta?.bot;

            if (meta === undefined || bot === undefined || bot.main === true) {
                throw new HttpError(404, "There is no bot you can retire or restore here.");
            }

            if (!retired && bot.fileClaimReleased === true) {
                throw new HttpError(
                    409,
                    "This retired bot has released its agent-file binding and cannot be restored.",
                );
            }

            if (
                !retired &&
                (bot.fileGone === true || (bot.file !== undefined && !existsSync(bot.file)))
            ) {
                throw new HttpError(409, "Put the bot's agent file back to restore it.");
            }

            if (!retired && botNameClash(this.#app, items, bot.name, id)) {
                throw new HttpError(409, `The name ${bot.name} is already in use.`);
            }

            // A manual retirement supersedes automatic restoration on the file's return.
            delete bot.fileGone;
            meta.archived = retired;
        }, context);
    }

    /** Select an active original, human-started fresh session, or an explicitly qualified fork. */
    ownerForkSource(items: Readonly<Record<string, SessionMeta>>, id: ConversationId) {
        const meta = items[String(id)];

        if (!isForkableBotSession(meta)) {
            return undefined;
        }

        if (meta.forkedFrom !== undefined) {
            const marker = meta.forkedFrom.ownerBot;

            return marker !== undefined && ownerForkBot(items, id) !== undefined
                ? { ...marker }
                : undefined;
        }

        const original = activeForkAnchor(meta);

        if (original !== undefined) {
            return { anchor: Number(id), botId: original.id };
        }

        const fresh = ownerProfileStart(meta);

        if (
            fresh === undefined ||
            !(fresh.anchor < Number(id)) ||
            !isFreshToolPolicy(fresh.tools)
        ) {
            return undefined;
        }

        const bot = activeForkAnchor(items[String(fresh.anchor)]);

        if (bot === undefined) {
            return undefined;
        }

        return { anchor: fresh.anchor, botId: bot.id };
    }

    /** The bot a conversation works for. A fork needs the explicit owner-bot marker. */
    of(id: ConversationId): BotProfile | undefined {
        return this.#app.sessionMeta(id)?.forkedFrom?.ownerBot === undefined
            ? this.toolOrigin(id, false)?.bot
            : ownerForkBot(this.#app.sessionCatalogue(), id);
    }

    isFresh(id: ConversationId): boolean {
        return this.toolOrigin(id, false)?.fresh !== undefined;
    }

    /** The chat whose policy applies, including ordinary forks and chains traversing deleted intermediate tombstones. */
    toolOrigin(id: ConversationId, forks = true): ToolOrigin | undefined {
        const origin = this.#traceToolOrigin(id, forks);
        const marker = forks && this.#app.sessionMeta(id)?.forkedFrom?.ownerBot;

        if (!origin?.forked || !marker) {
            return origin;
        }

        const bot = ownerForkBot(this.#app.sessionCatalogue(), id);

        return bot ? { ...origin, bot, forkAnchor: marker.anchor as ConversationId } : origin;
    }

    #traceToolOrigin(id: ConversationId, forks: boolean): ToolOrigin | undefined {
        let root = this.#app.rootOf(id);
        let forked = false;

        for (;;) {
            const meta = this.#app.sessionMeta(root) ?? this.#app.deletedSession(root);

            if (meta?.bot !== undefined) {
                return { id: root, bot: meta.bot, forked };
            }

            const room = this.#groupOrigin(root, forked);

            if (room !== undefined) {
                return room;
            }

            const fresh = meta?.profileSession;

            if (fresh !== undefined) {
                return { id: root, bot: this.#freshBot(fresh, root), forked, fresh };
            }

            const source = policySource(meta, forks);

            if (source === undefined || source >= Number(root)) {
                return undefined;
            }

            forked ||= meta?.forkedFrom !== undefined || meta?.botStartedFrom !== undefined;
            root = this.#app.rootOf(source as unknown as ConversationId);
        }
    }

    #groupOrigin(id: ConversationId, forked: boolean) {
        const room = this.#app.sessionMeta(id)?.groupRoom;

        if (room === undefined) {
            return undefined;
        }

        const profile = groupRoomProfile(this.#app.sessionCatalogue(), room.botId);

        return { id, bot: profile?.bot, forked, groupAnchor: profile?.id };
    }

    #freshBot(
        fresh: NonNullable<import("../../storage/docs.ts").SessionMeta["profileSession"]>,
        id: ConversationId,
    ): BotProfile | undefined {
        if (!isFreshToolPolicy(fresh?.tools) || fresh.anchor >= Number(id)) {
            return undefined;
        }

        const anchorId = fresh.anchor as unknown as ConversationId;
        const bot = (this.#app.sessionMeta(anchorId) ?? this.#app.deletedSession(anchorId))?.bot;

        if (bot?.main === true && ownerProfileStart(this.#app.sessionMeta(id)) === undefined) {
            return undefined;
        }

        return bot;
    }

    /** Make a bot and its session. Only a discovery snapshot makes the file the source of the name. */
    async create(
        user: User,
        request: BotRequest,
        source?: string | Pick<AgentFile, "name" | "path">,
        toolSelection?: ToolSelection,
        profileModel?: ProfileModel,
        computerFolder?: string,
    ): Promise<{ id: ConversationId; bot: BotProfile }> {
        const app = this.#app;
        const file = typeof source === "string" ? source : source?.path;

        // Bots act as the owner (the session tools), so they are the owner's alone.
        requireOwner(user, "Only the owner makes bots.");

        const role = text(request.role, "role", MAX_ROLE, false) ?? "";
        const instructions = instructionsOf(
            request.instructions,
            file !== undefined,
            app.config.limit("sessionInstructionsChars"),
        );
        const memoryInjection = checkedMemoryInjection(request.memoryInjection);
        // Validate face and avatar before any model call or workspace creation.
        const pickedColor = color(request.color);
        const pickedSkin = pick(request.skin, SKINS, "skin");
        const pickedEyes = pick(request.eyes, EYES, "eyes");
        const pickedShape = pick(request.shape, SHAPES, "shape");
        const pickedAvatar = parseAvatar(request.avatar, {
            allowMain: request === MAIN_BOT_REQUEST,
        });
        // No name: a model names it for what it does, as a teammate's job title reads.
        const given = text(request.name, "name", MAX_NAME, false);
        let naming: Naming | undefined;

        if (!given) {
            if (role === "" && instructions === "") {
                throw new HttpError(400, "Give it a name, or say what it does so it can be named.");
            }

            naming = await nameBot(
                app,
                { role, instructions },
                this.list({ archived: true }).map((each) => each.bot.name),
            );
        }

        const name = given || naming!.name;
        const kind = pick(request.kind, ["computer", "host"] as const, "kind") ?? "computer";
        const { cwd, computerSlug } = await this.#botFolder(
            kind,
            name,
            request.folder,
            computerFolder,
        );

        if (this.list().some((each) => each.bot.name.toLowerCase() === name.toLowerCase())) {
            throw new HttpError(409, `There is a bot called ${name} already.`);
        }

        const bot: BotProfile = {
            id: this.#newBotId(request.id),
            name,
            role,
            color: pickedColor ?? randomColor(name),
            ...optional("skin", pickedSkin),
            ...optional("eyes", pickedEyes),
            ...optional("shape", pickedShape),
            ...optional("avatar", pickedAvatar ?? undefined),
            ...optional("memoryInjection", memoryInjection),
            kind,
            ...(request === MAIN_BOT_REQUEST ? { main: true as const } : {}),
            ...optional("file", file),
            ...optional("computerSlug", computerSlug),
        };
        const { id } = await app.commands.createSession(
            user,
            { cwd, title: name },
            {
                bot,
                extensions: this.sessionExtensions(bot),
                toolSelection,
                profileModel,
                instructions: initialBotInstructions(app, bot, cwd, instructions),
                init: async (tx, newId) => {
                    const { items } = await tx.doc(SessionsDoc);

                    if (botNameClash(app, items, name, newId)) {
                        throw new HttpError(409, `There is a bot called ${name} already.`);
                    }

                    if (typeof source === "object" && !fileStillNamed(source.path, source.name)) {
                        throw new HttpError(
                            409,
                            "The agent-file name changed before this bot was made.",
                        );
                    }
                },
            },
        );

        // Naming it counts in its spend, as a session's title does.
        if (naming !== undefined) {
            await app.harness.commit(
                (tx) => recordUsage(tx, id, naming.model, naming.usage),
                context,
            );
        }

        // Every bot has the session tools, which a new conversation selects by name, as `ensureTools` does.
        await this.#ensureTools(id, bot);
        await app.collab.activity(id, user, `made the bot ${name}`);
        noticeComputerFallback(app, bot, cwd);

        return { id, bot };
    }

    /**
     * Make a bot as an agent file (`~/.agents/agents/<name>.md`, which other harnesses read too) and bind it, as
     * discovery binds a file: what it does, its tools and its folder are the file's. Its face stays in Nadi.
     */
    async createWithFile(
        user: User,
        request: BotRequest,
        selection?: ToolSelection,
    ): Promise<{ id: ConversationId; bot: BotProfile; file: string }> {
        const app = this.#app;

        requireOwner(user, "Only the owner makes bots.");

        const role = text(request.role, "role", MAX_ROLE, false) ?? "";
        const instructions = instructionsOf(request.instructions, true, 0);
        const kind = pick(request.kind, ["computer", "host"] as const, "kind") ?? "computer";
        const hostFolder = kind === "host" ? this.#hostFolder(request.folder) : undefined;

        // Everything create() checks of the request is checked before the file is written.
        color(request.color);
        pick(request.skin, SKINS, "skin");
        pick(request.eyes, EYES, "eyes");
        pick(request.shape, SHAPES, "shape");
        parseAvatar(request.avatar, { allowMain: false });

        if (hostFolder !== undefined && !isAbsolute(hostFolder) && !hostFolder.startsWith("~/")) {
            throw new HttpError(
                400,
                "Give the bot's folder as a full path or one starting with ~/.",
            );
        }

        let name = text(request.name, "name", MAX_NAME, false);
        let naming: Naming | undefined;

        if (!name) {
            if (role === "" && instructions === "") {
                throw new HttpError(400, "Give it a name, or say what it does so it can be named.");
            }

            naming = await nameBot(
                app,
                { role, instructions },
                this.list({ archived: true }).map((each) => each.bot.name),
            );
            name = naming.name;
        }

        const named = name;
        const source = renderNewAgentFile({
            name: named,
            role,
            instructions,
            ...optional("selection", selection),
            ...optional("hostFolder", hostFolder),
            ...optional("memoryInjection", checkedMemoryInjection(request.memoryInjection)),
        });

        const made = await this.#withSyncHeld(async () => {
            const { path, published } = this.#publishNewAgentFile(named, source);

            try {
                this.#agentFilesCache = undefined;
                // A copy: the cached entry is shared with the next scan.
                const cached = this.#loadAgentFiles().files.find((each) => each.path === path);
                const file = cached === undefined ? undefined : structuredClone(cached);

                if (
                    file === undefined ||
                    file.name !== named ||
                    "error" in file.model ||
                    file.folderError !== undefined
                ) {
                    throw new HttpError(
                        409,
                        `Nadi could not read back ${path}: ${file?.folderError ?? (file !== undefined && "error" in file.model ? file.model.error : "another file has its name.")}`,
                    );
                }

                const bot = await this.create(
                    user,
                    {
                        name: file.name,
                        role,
                        instructions: file.instructions,
                        memoryInjection: file.memoryInjection,
                        color: request.color,
                        skin: request.skin,
                        eyes: request.eyes,
                        shape: request.shape,
                        avatar: request.avatar,
                        id: request.id,
                        ...(file.folder === undefined ? {} : { kind: "host", folder: file.folder }),
                    },
                    file,
                    file.toolSelection,
                    file.model.selection,
                    file.computerFolder,
                );

                return { ...bot, file: path };
            } catch (error) {
                // Nothing is left half made: the file goes unless a bot is bound to it or it was replaced meanwhile.
                const bound = this.list({ archived: true }).find(({ bot }) => bot.file === path);

                if (bound !== undefined) {
                    throw new HttpError(
                        error instanceof HttpError ? error.status : 500,
                        `Made ${bound.bot.name} from ${path}, but a later step failed: ${describe(error)}`,
                    );
                }

                if (!unpublishAgentFile(path, published)) {
                    throw new HttpError(
                        error instanceof HttpError ? error.status : 500,
                        `${describe(error)} Remove ${path} before trying again.`,
                    );
                }

                throw error;
            }
        });

        // Naming it counts in its spend, as a session's title does.
        if (naming !== undefined) {
            await app.harness.commit(
                (tx) => recordUsage(tx, made.id, naming.model, naming.usage),
                context,
            );
        }

        return made;
    }

    /** A file bot's new role or instructions (Om's bot_update): written to its file, then applied to its chat. */
    async updateFileProfile(
        user: User,
        id: ConversationId,
        change: { role?: string; instructions?: string },
    ): Promise<{ file: string; reloaded: boolean; why?: string }> {
        requireOwner(user, "Only the owner changes bots.");

        const path = this.#app.sessionMeta(id)?.bot?.file;

        if (path === undefined) {
            throw new HttpError(409, "This bot has no agent file.");
        }

        const role =
            change.role === undefined ? undefined : text(change.role, "role", MAX_ROLE, false);
        const instructions =
            change.instructions === undefined
                ? undefined
                : instructionsOf(change.instructions, true, 0);

        try {
            editAgentFile(
                path,
                readAgentFileForEdit(path).revision,
                { ...optional("description", role), ...optional("instructions", instructions) },
                { ...NADI_SAVE, guardPermissions: true },
            );
        } catch (error) {
            throw new HttpError(409, `Could not save ${path}: ${describe(error)}`);
        }

        await this.resyncAgentFiles();

        if (instructions === undefined) {
            return { file: path, reloaded: true };
        }

        // Only the new instructions go to its chat: a model picked there and its tools stay.
        try {
            const bot = this.#app.sessionMeta(id)?.bot;
            const file = bot === undefined ? undefined : this.boundAgentFile(bot);

            if (file === undefined) {
                throw new HttpError(409, `${path} is not this bot's file any more.`);
            }

            await (
                await this.#app.conversation(id)
            ).configure({ instructions: file.instructions || null }, context);

            return { file: path, reloaded: true };
        } catch (error) {
            return { file: path, reloaded: false, why: describe(error) };
        }
    }

    /** Write a new bot's file under a free name in the first agent-file folder; refuse a name another bot or file has. */
    #publishNewAgentFile(name: string, source: string) {
        const lower = name.toLowerCase();
        const bound = this.list().find((each) => each.bot.name.toLowerCase() === lower);

        if (bound !== undefined) {
            throw new HttpError(409, `There is a bot called ${bound.bot.name} already.`);
        }

        const other = this.#loadAgentFiles().files.find(
            (file) => file.name.toLowerCase() === lower,
        );

        if (other !== undefined) {
            throw new HttpError(409, `The agent file ${other.path} is called ${name} already.`);
        }

        const folder = this.agentFolders()[0]!;
        // A missing file may still be claimed by a retired bot: a new file there would bring it back.
        const claimed = new Set(
            this.list({ archived: true })
                .filter(({ bot }) => bot.file !== undefined && bot.fileClaimReleased !== true)
                .map(({ bot }) => bot.file!.toLowerCase()),
        );
        const stem = slugOf(name);

        for (let count = 1; count < 100; count++) {
            const fileName = count === 1 ? `${stem}.md` : `${stem}-${count}.md`;
            const path = join(folder, fileName);

            if (!claimed.has(path.toLowerCase()) && publishAgentFile(folder, fileName, source)) {
                const { dev, ino } = lstatSync(path);

                return { path, published: { dev, ino } };
            }
        }

        throw new HttpError(409, `No free file name for ${name} in ${folder}.`);
    }

    /**
     * Run `work` while no agent-file look runs, and start none until it ends, so discovery never makes a second bot
     * from a file `work` is binding. Then one look sees what it wrote, as a look a caller waited on meanwhile expects.
     */
    async #withSyncHeld<T>(work: () => Promise<T>): Promise<T> {
        while (this.#syncing !== undefined) {
            await this.#syncing.catch(() => undefined);
        }

        const run = work();

        const held: Promise<void> = run
            .then(
                () => undefined,
                () => undefined,
            )
            .then(() => this.#syncFilesAndTemplates())
            .finally(() => {
                if (this.#syncing === held) {
                    this.#syncing = undefined;
                }

                this.deliverAgentFileWarnings();
            });

        this.#syncing = held;
        // A failed look is told by the next one, as the timer's are.
        held.catch(() => undefined);

        return run;
    }

    #newBotId(asked: unknown): string {
        if (
            typeof asked === "string" &&
            /^[0-9a-f]{8}$/.test(asked) &&
            !this.list({ archived: true }).some(({ bot }) => bot.id === asked)
        ) {
            return asked;
        }

        return crypto.randomUUID().slice(0, 8);
    }

    /**
     * A new name for a bot, written by a model from its role and instructions, and none any other bot has (nor its own
     * now): for someone to use or not. What it costs counts in the bot's spend.
     */
    async suggestName(user: User, id: ConversationId): Promise<{ name: string }> {
        const app = this.#app;

        requireOwner(user, "Only the owner names bots.");
        app.requireSee(user, id);

        const current = app.sessionMeta(id)?.bot;

        if (current === undefined) {
            throw new HttpError(404, "Not a bot.");
        }

        const naming = await nameBot(
            app,
            { role: current.role, instructions: (await app.agentState(id))?.instructions ?? "" },
            this.list({ archived: true }).map((each) => each.bot.name),
        );

        await app.harness.commit((tx) => recordUsage(tx, id, naming.model, naming.usage), context);

        return { name: naming.name };
    }

    /** Change a bot's name, role, face, instructions, or host workspace. */
    async update(
        user: User,
        id: ConversationId,
        request: BotRequest,
        { legacyNameOnly = false }: { legacyNameOnly?: boolean } = {},
    ): Promise<BotProfile & { savedFileRevision?: string }> {
        const app = this.#app;

        requireOwner(user, "Only the owner changes bots.");
        app.requireSee(user, id);

        const current = app.sessionMeta(id)?.bot;

        if (current === undefined) {
            throw new HttpError(404, "Not a bot.");
        }

        const name = text(request.name, "name", MAX_NAME, false) || current.name;
        const renaming = name !== current.name;

        if (renaming) {
            if (user.sessions !== undefined) {
                throw new HttpError(403, "Only the owner can rename a bot.");
            }

            if (current.main === true) {
                throw new HttpError(409, "Om cannot be renamed.");
            }
        }

        // A file-backed bot's identity is what its file says.
        if (
            current.file !== undefined &&
            (name !== current.name ||
                (text(request.role, "role", MAX_ROLE, false) ?? current.role) !== current.role)
        ) {
            throw new HttpError(
                409,
                `This bot's name and role are its file's: edit ${current.file}.`,
            );
        }

        if (
            name.toLowerCase() !== current.name.toLowerCase() &&
            this.list().some((each) => each.bot.name.toLowerCase() === name.toLowerCase())
        ) {
            throw new HttpError(409, `There is a bot called ${name} already.`);
        }

        // Absent keeps the face's pick; "" goes back to the one from its name.
        const face = <T extends string>(
            value: unknown,
            allowed: readonly T[],
            what: string,
            kept?: T,
        ) => (value === undefined ? kept : pick(value, allowed, what));
        const role = text(request.role, "role", MAX_ROLE, false);
        const newColor = color(request.color);
        const skin = face(request.skin, SKINS, "skin", current.skin);
        const eyes = face(request.eyes, EYES, "eyes", current.eyes);
        const shape = face(request.shape, SHAPES, "shape", current.shape);
        const avatar = parseAvatar(request.avatar, { allowMain: current.main === true });
        const workspacePath = this.#selectedWorkspace(current, request.workspacePath);
        const memoryInjection = checkedMemoryInjection(request.memoryInjection);

        // Onto the profile as it is when written: what changed meanwhile (the agent-file sync's `fileGone`, another
        // edit) stays.
        const changed = (profile: BotProfile): BotProfile => {
            const { skin: _skin, eyes: _eyes, shape: _shape, avatar: _avatar, ...rest } = profile;
            const nextAvatar =
                request.avatar === undefined ? profile.avatar : (avatar ?? undefined);

            return {
                ...rest,
                role: role ?? profile.role,
                color: newColor ?? profile.color,
                ...optional("skin", request.skin === undefined ? profile.skin : skin),
                ...optional("eyes", request.eyes === undefined ? profile.eyes : eyes),
                ...optional("shape", request.shape === undefined ? profile.shape : shape),
                ...optional("avatar", nextAvatar),
                ...optional("memoryInjection", memoryInjection),
                ...optional("workspacePath", workspacePath),
            };
        };

        let next = changed(current);
        let savedFileRevision: string | undefined;

        // Instructions still use the separate session write; the sheet saves rename on its own step.
        if (request.instructions !== undefined) {
            await app.commands.setInstructions(id, user, request.instructions);
        }

        await app.harness.commit(async (tx) => {
            const { items } = await tx.doc(SessionsDoc);
            const meta = items[String(id)];

            if (meta?.bot !== undefined) {
                if (renaming && legacyNameOnly) {
                    if (meta.bot.file !== undefined || meta.bot.name !== current.name) {
                        throw new HttpError(
                            409,
                            "The bot changed. Reload its settings before renaming.",
                        );
                    }

                    if (botNameClash(app, items, name, id)) {
                        throw new HttpError(409, `The name ${name} is already in use.`);
                    }

                    meta.bot.name = name;
                } else if (renaming) {
                    await renameBotInCommit(app, tx, id, {
                        id: current.id,
                        from: current.name,
                        to: name,
                    });
                }

                savedFileRevision = saveFileMemoryInjection(
                    current,
                    meta.bot,
                    memoryInjection,
                    request.fileRevision,
                );
                next = changed(meta.bot);
                meta.bot = next;
                meta.title = next.name;
                meta.updatedAt = Date.now();
            }
        }, context);

        return { ...next, savedFileRevision };
    }

    #selectedWorkspace(bot: BotProfile, path: unknown): string | undefined {
        if (path === undefined) {
            return undefined;
        }

        if (bot.kind !== "host") {
            throw new HttpError(400, "Only host bots can select a host workspace.");
        }

        return validateHostWorkspace(this.#app, path);
    }

    /** Where agent files are looked for (`agent-files.ts`). */
    agentFolders(): string[] {
        return agentFolders(this.#app.home, getAgentDir());
    }

    /** The agent files, the first of each name: bots, and what `team` takes as `agent`. */
    agentFiles(): AgentFile[] {
        return structuredClone(this.#loadAgentFiles().files);
    }

    #reservedAgentFiles() {
        const id = this.#app.sessionTools.mainBotSession();
        const { home } = this.#app;
        const bound = id === undefined ? undefined : this.#app.sessionMeta(id)?.bot?.file;
        const canonical = mainAgentPath(home);
        const reserved = new Set([canonical]);

        if (bound !== undefined) {
            reserved.add(bound);
        }

        // A fallback rename must not create an ordinary bot while its main marker is being fixed.
        if (bound === canonical && !existsSync(canonical)) {
            reserved.add(mainAgentPath(home, "noid.md"));
        }

        return reserved;
    }

    #cachedTargetFiles(targetPath: string, scopeKey: string, folderStats: string | undefined) {
        const cached = this.#agentFilesCache;
        const expected = cached?.fileStats.get(targetPath);

        return cached &&
            expected !== undefined &&
            folderStats === cached.folderStats &&
            Date.now() - cached.loadedAt < AGENT_FILES_TARGET_TTL_MS &&
            cached.scopeKey === scopeKey &&
            readableAgentFileStatKey(targetPath) === expected
            ? cached.loaded
            : undefined;
    }

    #loadAgentFiles(candidate?: { path: string; source: string }, targetPath?: string) {
        const reserved = this.#reservedAgentFiles();
        const folders = this.agentFolders();

        // A preview is not the on-disk catalogue and must neither use nor populate its cache.
        if (candidate !== undefined) {
            return { ...loadAgentFiles(folders, [...reserved], undefined, candidate), reserved };
        }

        const scopeKey = JSON.stringify([folders, [...reserved]]);
        const folderStats = agentFoldersStatKey(folders);
        const hit = targetPath && this.#cachedTargetFiles(targetPath, scopeKey, folderStats);

        if (hit) {
            return hit;
        }

        const fileStats = readableAgentFileStats(folders);
        const signature = fileStats === undefined ? undefined : JSON.stringify([...fileStats]);
        const cached = this.#agentFilesCache;

        if (
            signature !== undefined &&
            cached?.scopeKey === scopeKey &&
            cached.signature === signature
        ) {
            cached.folderStats = folderStats ?? cached.folderStats;
            cached.loadedAt = Date.now();

            return cached.loaded;
        }

        const loaded = { ...loadAgentFiles(folders, [...reserved]), reserved };

        this.#agentFilesCache =
            fileStats && folderStats && signature && loaded.unreadablePaths.size === 0
                ? { scopeKey, signature, folderStats, fileStats, loadedAt: Date.now(), loaded }
                : undefined;

        return loaded;
    }

    /** Resolve a saved binding, optionally previewing its replacement through the same scan. */
    boundAgentFile(bot: BotProfile, source?: string): AgentFile | undefined {
        if (bot.file === undefined || bot.fileClaimReleased === true) {
            return undefined;
        }

        const loaded = this.#loadAgentFiles(
            source === undefined ? undefined : { path: bot.file, source },
            source === undefined ? bot.file : undefined,
        );

        return structuredClone(this.#boundAgentFile(bot, loaded));
    }

    #boundAgentFile(bot: BotProfile, loaded: ReturnType<typeof loadAgentFiles>) {
        if (bot.main === true) {
            if (bot.kind === "host" && bot.setupPlacement === undefined) {
                const main = mainAgentFile(this.#app.home, loaded);

                return main.path === bot.file && main.folder === bot.workspacePath
                    ? main.file
                    : undefined;
            }

            const main = mainAgentFile(this.#app.home, loaded, { requireHostFolder: false });
            const folderOk =
                bot.kind === "host" ? main.folder === bot.workspacePath : main.folder === undefined;

            return main.error === undefined && main.path === bot.file && folderOk
                ? main.file
                : undefined;
        }

        return loaded.files.find(({ path }) => path === bot.file);
    }

    /** The configured recipient policy, not the current tool exposure or destination readiness. */
    delegatesOf(
        bot: BotProfile | undefined,
        previous?: ToolSelection["delegates"],
        loaded?: ReturnType<typeof loadAgentFiles>,
    ): ToolSelection["delegates"] {
        if (bot === undefined || bot.fileGone === true || bot.fileClaimReleased === true) {
            return undefined;
        }

        if (bot.file === undefined) {
            return bot.main === true ? "all" : previous;
        }

        loaded ??= this.#loadAgentFiles(undefined, bot.file);
        const file = this.#boundAgentFile(bot, loaded);

        if (file !== undefined) {
            return (
                structuredClone(file.toolSelection.delegates) ??
                (bot.main === true ? "all" : undefined)
            );
        }

        // Ordinary bots with a rejected main marker keep the last valid projection.
        if (bot.main !== true && loaded.mainFiles.get(bot.file)?.file !== undefined) {
            return previous;
        }
    }

    delegationSenders(
        user: User,
        target: BotProfile,
        saved: Readonly<Record<string, BotToolPolicy>>,
    ) {
        if (target.main === true) {
            return [];
        }

        const loaded = this.#loadAgentFiles();
        const name = target.name.toLowerCase();

        return this.list().flatMap(({ conversationId, bot }) => {
            if (bot.id === target.id || !this.#app.canSee(user, conversationId)) {
                return [];
            }

            const list = this.delegatesOf(bot, storedDelegates(bot, saved[bot.id]), loaded);

            return list === "all" || list?.includes(name) ? [bot.id] : [];
        });
    }

    #fileBot(user: User, id: ConversationId) {
        requireOwner(user, "Only the owner chooses a bot's model.");
        const meta = this.#app.sessionMeta(id);
        const bot = meta?.bot;

        if (meta === undefined || bot?.file === undefined) {
            throw new HttpError(404, "Not a bot from an agent file.");
        }

        if (bot.fileClaimReleased === true) {
            throw new HttpError(409, "The retired bot’s agent file is unavailable.");
        }

        return { meta, bot, path: bot.file };
    }

    #skillSettingsBot(user: User, id: ConversationId) {
        requireOwner(user, "Only the owner can edit a bot's skills.");
        this.#app.requireSee(user, id);
        const bot = this.#app.sessionMeta(id)?.bot;

        if (bot === undefined) {
            throw new HttpError(404, "Not a bot.");
        }

        if (bot.fileClaimReleased === true) {
            throw new HttpError(409, "The retired bot’s agent file is unavailable.");
        }

        return bot;
    }

    async skillSettings(user: User, id: ConversationId, preview?: string[], draft?: string[]) {
        const bot = this.#skillSettingsBot(user, id);
        const { selected, revision, notices, fileKeys, fileUnavailable, skillFolders } =
            await this.#app.toolPolicies.skillDefaults(bot);

        if (fileUnavailable) {
            throw new HttpError(409, "The bound agent file is missing, unreadable or invalid.");
        }

        const lists = skillSettingsView(selected);
        const names =
            preview === undefined
                ? lists.preloadSkills
                : parseSkillsField(preview, "preloadSkills");
        // `?folder=` previews the catalogue with a draft list of the bot's folders, checked as a Save would.
        const typed = draft === undefined ? skillFolders : this.#app.checkSkillFolders(draft, id);
        const places = this.#app.skillFolderPlaces();
        const extra = {
            bot: usableFolders(typed, places, FOLDER_LIMITS.bot),
            global: (await this.#app.skillFoldersOf(id)).global,
        };
        const catalogue = await skillSettingsCatalogue(
            this.#app,
            bot,
            this.#app.cwdOf(id),
            names,
            preview === undefined ? skillSelection(selected) : undefined,
            extra,
        );
        const rows = await rowContext(this.#app, typed.length);
        const folders = {
            editable: revision !== undefined,
            ...(revision === undefined ? { why: foldersReadOnly(bot) } : {}),
            rows: typed.map((each) => folderRow(each, rows)),
            limits: { max: FOLDER_LIMITS.bot },
        };

        return { ...lists, revision, notices, fileKeys, ...catalogue, folders };
    }

    async saveSkills(user: User, id: ConversationId, request: SkillSettingsRequest | null) {
        const bot = this.#skillSettingsBot(user, id);

        if (bot.main === true) {
            throw new HttpError(403, "Use Save for the main bot's settings in Nadi.");
        }

        if (request === null || typeof request !== "object" || Array.isArray(request)) {
            throw new HttpError(400, "Send a skill mode, its list and the preload list.");
        }

        // The old Skills dialog cannot represent deny mode and sends null for unrestricted.
        if (request.mode === undefined) {
            const { selected } = await this.#app.toolPolicies.skillDefaults(bot);

            if (skillSettingsView(selected).mode === "deny") {
                throw new HttpError(
                    409,
                    "This bot uses deny mode. Save from a Skills dialog with a mode selector.",
                );
            }
        }

        const { revision, mode = request.skills === null ? "all" : "allow", ...lists } = request;

        await this.#app.toolPolicies.save(user, id, { revision, skills: { mode, ...lists } });

        return this.skillSettings(user, id);
    }

    /** Model of a fresh session of this agent file, including the bot's saved workspace when bound. */
    async agentFileStartModel(
        file: AgentFile,
        admitWorkspace: (cwd: string) => Promise<void>,
    ): Promise<ProfileModel> {
        const app = this.#app;
        const anchor = this.list({ archived: true }).find(
            ({ bot }) => bot.fileClaimReleased !== true && bot.file === file.path,
        );
        let cwd = file.folder;

        if (anchor !== undefined) {
            const original = app.cwdOf(anchor.conversationId);

            checkAgentFileFolder(file, anchor.bot.kind, original);
            cwd = profileStartCwd(app, anchor.bot, original);
        } else if (cwd !== undefined) {
            cwd = validateHostWorkspace(app, cwd);
        }

        const folder = cwd === undefined ? undefined : app.workspace.prepareFolder(cwd);
        const host = folder === undefined || app.claims(folder) ? undefined : folder;

        if (host !== undefined) {
            await admitWorkspace(host);
        }

        return app.commands.sessionStartModel(host, agentFileModel(file));
    }

    #modelInheritance(bot: BotProfile, id: ConversationId) {
        const app = this.#app;

        try {
            const cwd = profileStartCwd(app, bot, app.cwdOf(id));

            return app.commands.defaultModel(app.claims(cwd) ? undefined : cwd).model;
        } catch {
            // Unresolvable inheritance is not a reason to hide or replace an explicit pin.
            return undefined;
        }
    }

    async saveProfileSpeed(user: User, id: ConversationId, value: unknown) {
        const app = this.#app;

        requireOwner(user, "Only the owner chooses a bot's speed.");
        app.requireSee(user, id);
        const speed = value === null ? null : checkedSpeed(value);

        if (speed === undefined) {
            throw new HttpError(400, "Choose a speed or null to inherit.");
        }

        return app.harness.commit(async (tx) => {
            const current = app.config.userById(user.id);

            if (
                current?.role !== "owner" ||
                current.sessions !== undefined ||
                user.sessions !== undefined
            ) {
                throw new HttpError(403, "Only the owner chooses a bot's speed.");
            }

            const meta = (await tx.doc(SessionsDoc)).items[String(id)];
            const bot = meta?.bot;

            if (!bot || meta?.archived || bot.fileClaimReleased) {
                throw new HttpError(404, "No active bot here.");
            }

            if (bot.main || (bot.file && !this.boundAgentFile(bot))) {
                throw new HttpError(403, "This profile is read-only.");
            }

            if (speed === null) {
                delete bot.defaultSpeed;
            } else {
                bot.defaultSpeed = speed;
            }

            return { speed };
        }, context);
    }

    async modelSettings(user: User, id: ConversationId) {
        const { meta, bot, path } = this.#fileBot(user, id);
        const agent = await this.#app.agentState(id);
        const file = bot.main === true ? undefined : modelFileDefaults(path);

        return {
            model: agent?.model,
            thinkingLevel: agent?.thinkingLevel,
            source: meta.modelSource ?? "override",
            file: file && { ...file, inheritedModel: this.#modelInheritance(bot, id) },
            samskara: readAgentMemorySetting(path),
            ...(bot.main === true ? { fileReadOnly: true } : {}),
        };
    }

    async saveModelDefaults(user: User, id: ConversationId, request: ModelDefaultsRequest | null) {
        const { bot, path } = this.#fileBot(user, id);

        if (bot.main === true) {
            throw new HttpError(403, "Edit the main bot's agent file outside the app.");
        }

        const { revision, ...patch } = requestedModelDefaults(request);
        const file = modelFileSource(path);

        if (file?.revision !== revision) {
            throw new HttpError(
                409,
                "Agent file changed or cannot be read. Reload the file settings.",
            );
        }

        const modelPatch = this.#validatedModelPatch(id, bot, file.source, patch);

        try {
            editAgentFile(path, revision, modelPatch, { ...NADI_SAVE, guardPermissions: true });
        } catch (error) {
            if (error instanceof AgentFilePermissionError || error instanceof HttpError) {
                throw new HttpError(409, error.message);
            }

            throw new HttpError(409, "Could not save the agent file. Reload the file settings.");
        }

        return this.modelSettings(user, id);
    }

    modelSavePatch(
        id: ConversationId,
        bot: BotProfile,
        source: string,
        request: ModelDefaultsRequest,
    ) {
        const { revision: _revision, ...patch } = requestedModelDefaults(request);

        return this.#validatedModelPatch(id, bot, source, patch);
    }

    /** The one model write check: the unified Save, the model route and bot_settings. */
    #validatedModelPatch(
        id: ConversationId,
        bot: BotProfile,
        source: string,
        patch: { model?: string | null; thinking?: string | null },
    ) {
        const file = modelDefaultsFromSource(source);

        // A clear never unlinks a shared key, even when the shared key is missing (a no-op otherwise).
        for (const key of ["model", "thinking"] as const) {
            if (patch[key] === null && file.fileKeys[key] === "linked") {
                throw new HttpError(
                    409,
                    `nadi.${key} links the shared ${key}. Edit the file to unlink it before clearing it.`,
                );
            }
        }

        const changes = {
            model: patch.model === file.model ? undefined : patch.model,
            thinking: patch.thinking === file.thinking ? undefined : patch.thinking,
        };
        let rendered: ReturnType<typeof modelDefaultsFromSource>;

        // Validate the pair the saved file will resolve to: one key can be Nadi's while the other is shared.
        try {
            rendered = modelDefaultsFromSource(
                previewAgentFileEdit(source, changes, NADI_SAVE).next,
            );
        } catch (error) {
            if (error instanceof HttpError) {
                throw error;
            }

            throw new HttpError(409, `Could not save the agent file. ${describe(error)}`);
        }

        validateProfileDefaults(this.#app, rendered, () => this.#modelInheritance(bot, id));

        return changes;
    }

    /** Recheck the model pair of the exact candidate a Save is about to commit. */
    checkRenderedModel(id: ConversationId, bot: BotProfile, candidate: string) {
        validateProfileDefaults(this.#app, modelDefaultsFromSource(candidate), () =>
            this.#modelInheritance(bot, id),
        );
    }

    async followFileModel(user: User, id: ConversationId) {
        const app = this.#app;
        const { bot } = this.#fileBot(user, id);

        await app.requireDriver(id, user);
        const file = this.boundAgentFile(bot);

        if (file === undefined) {
            throw new HttpError(409, "The agent file cannot be read. Its current model was kept.");
        }

        const cwd = bot.kind === "host" ? app.cwdOf(id) : undefined;
        const { model, thinkingLevel } = await resolveProfileModel(app, agentFileModel(file), () =>
            app.commands.defaultModel(cwd),
        );

        await app.harness.commit(async (tx) => {
            await configure(tx, id, { model: model ?? null, thinkingLevel });
            await setProfileModelSource(tx, id, "file");
        }, context);

        return this.modelSettings(user, id);
    }

    async #reloadSnapshot(id: ConversationId) {
        const app = this.#app;
        const origin = this.toolOrigin(id);
        const bot = origin?.bot;

        if (origin?.id !== id || bot?.file === undefined) {
            throw new HttpError(
                409,
                "/reload needs a bot chat backed by an agent file, not a fork or subagent.",
            );
        }

        const anchor = String(origin.fresh?.anchor ?? id);
        const anchorCwd = app.sessionCatalogue()[anchor]?.cwd;
        const cwd = app.cwdOf(id);
        const file = this.boundAgentFile(bot);

        if (file === undefined || anchorCwd === undefined) {
            throw new HttpError(
                409,
                "The agent file is missing or invalid. This chat was not changed.",
            );
        }

        checkAgentFileFolder(file, bot.kind, anchorCwd);
        const pick = await resolveProfileModel(app, agentFileModel(file), () =>
            app.commands.defaultModel(bot.kind === "host" ? cwd : undefined),
        );

        return { anchor, anchorCwd, bot, cwd, file, pick };
    }

    async reload(user: User, id: ConversationId) {
        const app = this.#app;
        const owner = app.config.userById(user.id);

        if (
            owner?.role !== "owner" ||
            owner.sessions !== undefined ||
            user.sessions !== undefined
        ) {
            throw new HttpError(403, "Only the owner can reload an agent file.");
        }

        app.requireSee(owner, id);
        const { anchor, anchorCwd, bot, cwd, file, pick } = await this.#reloadSnapshot(id);

        let followsBot = false;

        await app.harness.commit(async (tx) => {
            const { items } = await tx.doc(SessionsDoc);
            const meta = items[String(id)];
            const original = items[anchor];
            const turns = await tx.doc(TurnsDoc, id);

            if (app.config.userById(user.id) !== owner || (turns.on && turns.driver !== owner.id)) {
                throw new HttpError(403, "Only the current owner and driver can reload this chat.");
            }

            if (meta?.cwd !== cwd || !sameReloadAnchor(original, bot, file.path, anchorCwd)) {
                throw new HttpError(409, "The bot chat changed while loading its file. Try again.");
            }

            if ((await tx.doc(LiveDoc, id)).run || (await tx.doc(InboxDoc, id)).items.length > 0) {
                throw new HttpError(
                    409,
                    "Wait until this chat has no running or queued work, then reload.",
                );
            }

            await configure(tx, id, {
                ...pick,
                model: pick.model ?? null,
                // Undefined keeps the stored instructions; null clears them for ordinary bots.
                instructions: file.instructions || (bot.main === true ? undefined : null),
            });
            const policy = await app.toolPolicies.reloadFile(
                tx,
                id,
                bot,
                file.toolSelection,
                meta.profileSession !== undefined,
            );

            if (meta.profileSession !== undefined) {
                meta.profileSession.tools = policy;
                // Instructions come from the file; a proven owner chat's tools stay the bot's live list.
                followsBot = await app.toolPolicies.followLive(tx, id);
            }

            meta.modelSource = "file";
        }, context);
        app.resetPreloadedSkills(id);
        app.invalidateSkillPickerFor(id);

        if (followsBot) {
            return {
                ok: true,
                conversationId: id,
                toolSource: "bot",
                notice: "This chat took the agent file's instructions and model. Its tools follow the bot's current list.",
            };
        }

        return {
            ok: true,
            conversationId: id,
            toolSource: "file",
            reason: "reloaded-agent-file",
            notice: "This chat switched to the agent file's tool selection. Profile defaults and other chats are unchanged.",
        };
    }

    /**
     * Make a bot for each new file, keep its name and role current, and archive it while its file is gone. Instructions
     * and tools stay as the chat took them. Nothing to do while no file changed. A bot a
     * person archived stays archived. A file whose name another bot has, or whose instructions are too long, makes no
     * bot: the owner is told, once.
     */
    syncAgentFiles(): Promise<void> {
        // One at a time: a look that comes while one runs waits for it.
        this.#syncing ??= this.#syncFilesAndTemplates().finally(() => {
            this.#syncing = undefined;
            this.deliverAgentFileWarnings();
        });

        return this.#syncing;
    }

    /** One batch of outstanding warnings per owner connection, including after reconnecting. */
    deliverAgentFileWarnings(): void {
        if (this.#syncing !== undefined) {
            return;
        }

        for (const client of this.#app.clients) {
            if (client.user.role === "owner" && client.user.sessions === undefined) {
                this.#deliverAgentFileBatch(client);
            }
        }
    }

    #deliverAgentFileBatch(client: Client): void {
        const pending = [...this.#agentFileWarnings.values()].filter(
            ({ delivered }) => !delivered.has(client),
        );

        if (pending.length === 0) {
            return;
        }

        client.send("notice", {
            level: "warning",
            message: `Agent file problems:\n${pending.map(({ message }) => message).join("\n")}`,
        });

        for (const { delivered } of pending) {
            delivered.add(client);
        }
    }

    #warnAgentFile(path: string, message: string): void {
        if (this.#agentFileWarnings.get(path)?.message !== message) {
            this.#agentFileWarnings.set(path, { message, delivered: new WeakSet() });
        }
    }

    #refuseAgentFile(file: AgentFile, why: string): void {
        this.#warnAgentFile(file.path, `No bot from ${file.path}: ${why}`);
    }

    async #syncAgentFiles(signature: string): Promise<void> {
        if (signature === this.#synced) {
            return;
        }

        const owner = ownerOf(this.#app);

        if (owner === undefined) {
            return;
        }

        // The reconciler can hand policies to the mutable session store; do not share cached objects.
        const loaded = structuredClone(this.#loadAgentFiles());
        const { files, unreadablePaths, reasons, reserved } = loaded;

        for (const path of unreadablePaths) {
            this.#warnAgentFile(
                path,
                `${path}: ${reasons.get(path) ?? "Cannot read this agent-file folder."} Keeping the last good settings.`,
            );
        }

        const claims = new Set([...reserved, ...loaded.mainFiles.keys()]);

        await this.#reconcileAgentFiles(owner, files, unreadablePaths, claims);
        await this.#syncMainAgentFile(loaded);
        await this.#app.toolPolicies.syncDelegationTools();
        await this.#app.toolPolicies.resyncVision();
        this.#synced = signature;
    }

    async #syncMainAgentFile(loaded: ReturnType<typeof loadAgentFiles>): Promise<void> {
        const app = this.#app;
        const id = app.sessionTools.mainBotSession();
        const bot = id === undefined ? undefined : app.sessionMeta(id)?.bot;

        if (id === undefined || bot?.main !== true) {
            return;
        }

        if (bot.kind !== "host" || bot.setupPlacement !== undefined) {
            if (loaded.mainFiles.size === 0) {
                return;
            }

            let main = mainAgentFile(app.home, loaded, { requireHostFolder: false });

            if (main.error !== undefined) {
                this.#warnAgentFile(main.path, main.error);

                return;
            }

            let folderOk =
                bot.kind === "host" ? main.folder === bot.workspacePath : main.folder === undefined;

            if (!folderOk) {
                const { syncStarterOmFolder } = await import("./bot-packs.ts");

                if (syncStarterOmFolder(app, bot)) {
                    const currentLoaded = loadAgentFiles(this.agentFolders());

                    main = mainAgentFile(app.home, currentLoaded, { requireHostFolder: false });

                    if (main.error !== undefined) {
                        this.#warnAgentFile(main.path, main.error);

                        return;
                    }

                    folderOk =
                        bot.kind === "host"
                            ? main.folder === bot.workspacePath
                            : main.folder === undefined;
                }
            }

            if (!folderOk) {
                return;
            }

            this.#reportAgentFileProblems(main.path, main.file.settingsNotices ?? []);
            await this.#syncManagedMainBot(id, bot, main.file);

            return;
        }

        if (!readsOperatorMainFile(bot, loaded.mainFiles.size > 0)) {
            return;
        }

        const main = mainAgentFile(app.home, loaded);
        const { path } = main;

        if (main.error !== undefined) {
            this.#warnAgentFile(path, `${main.error} Host development is unavailable.`);

            return;
        }

        this.#reportAgentFileProblems(path, main.file.settingsNotices ?? []);

        let nextWorkspace: string | undefined;

        if (
            main.folder !== undefined &&
            (main.folder !== bot.workspacePath || main.folder !== app.cwdOf(id))
        ) {
            nextWorkspace = this.#reboundMainWorkspace(id, bot, main.folder);

            if (nextWorkspace === undefined) {
                this.#warnAgentFile(
                    path,
                    `${basename(path)} no longer matches the saved Host workspace. Host development is unavailable.`,
                );

                return;
            }
        }

        await this.#syncHostMainBot(id, bot, main.file, nextWorkspace);
    }

    async #syncManagedMainBot(id: ConversationId, bot: BotProfile, file: AgentFile): Promise<void> {
        const app = this.#app;
        const { path, name, instructions, description } = file;
        const role =
            description.length > MAX_ROLE
                ? `${cutWhole(description, MAX_ROLE - 1).trimEnd()}…`
                : description || bot.role;
        const rebind = path !== bot.file;

        if (rebind) {
            if (
                bot.file === mainAgentPath(app.home) &&
                path === mainAgentPath(app.home, "noid.md")
            ) {
                return;
            }

            if (
                bot.file !== undefined &&
                bot.file !== mainAgentPath(app.home) &&
                bot.file !== mainAgentPath(app.home, "noid.md")
            ) {
                return;
            }

            if (this.list({ archived: true }).some((each) => each.bot.file === path)) {
                this.#warnAgentFile(path, `${basename(path)} is already bound to another bot.`);

                return;
            }
        }

        if (
            name !== bot.name &&
            this.list().some(
                (each) =>
                    each.bot.name.toLowerCase() === name.toLowerCase() &&
                    each.conversationId !== id,
            )
        ) {
            this.#warnAgentFile(
                path,
                `Cannot rename main bot: there is a bot called ${name} already.`,
            );

            return;
        }

        await app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(id)];

            if (
                meta?.bot?.main !== true ||
                meta.bot.id !== bot.id ||
                meta.bot.file !== bot.file ||
                meta.bot.kind !== bot.kind
            ) {
                return;
            }

            if (instructions !== "") {
                const agent = await tx.doc(AgentDoc, id);

                if (agent.instructions !== instructions) {
                    agent.instructions = instructions;
                }
            }

            meta.bot = { ...meta.bot, file: path, name, role };
            syncFileMemoryInjection(meta.bot, path);

            if (meta.title === bot.name) {
                meta.title = name;
            }
        }, context);

        const updated = app.sessionMeta(id)?.bot;

        if (updated?.main === true && updated.file === path) {
            await app.toolPolicies.syncMainFilePolicy(id, updated, file.toolSelection);
        }
    }

    #reboundMainWorkspace(id: ConversationId, bot: BotProfile, target: string): string | undefined {
        const app = this.#app;

        if (
            bot.workspacePath === undefined ||
            bot.workspacePath !== app.cwdOf(id) ||
            existsSync(bot.workspacePath)
        ) {
            return undefined;
        }

        let folder: string;

        try {
            folder = validateHostWorkspace(app, target);

            if (realpathSync(folder) !== folder) {
                return undefined;
            }
        } catch {
            return undefined;
        }

        if (
            this.list({ archived: true }).some(
                (each) =>
                    each.conversationId !== id &&
                    each.bot.workspacePath !== undefined &&
                    workspacePathsOverlap(folder, each.bot.workspacePath),
            )
        ) {
            return undefined;
        }

        return folder;
    }

    async #syncHostMainBot(
        id: ConversationId,
        bot: BotProfile,
        file: AgentFile,
        nextWorkspace?: string,
    ): Promise<void> {
        const app = this.#app;
        const { path, name, instructions } = file;
        const rebind = path !== bot.file;
        const rename = name !== bot.name;
        const moveWorkspace = nextWorkspace !== undefined;

        if (rebind) {
            // Losing the canonical file must not give an old fallback file new authority.
            if (
                bot.file === mainAgentPath(app.home) &&
                path === mainAgentPath(app.home, "noid.md")
            ) {
                return;
            }

            if (
                bot.file !== mainAgentPath(app.home) &&
                bot.file !== mainAgentPath(app.home, "noid.md")
            ) {
                return;
            }

            if (this.list({ archived: true }).some((each) => each.bot.file === path)) {
                this.#warnAgentFile(
                    path,
                    `${basename(path)} is already bound to another bot. Host development is unavailable.`,
                );

                return;
            }
        }

        if (
            rename &&
            this.list().some(
                (each) =>
                    each.bot.name.toLowerCase() === name.toLowerCase() &&
                    each.conversationId !== id,
            )
        ) {
            this.#warnAgentFile(
                path,
                `Cannot rename main bot: there is a bot called ${name} already.`,
            );

            return;
        }

        if (
            !rebind &&
            !rename &&
            !moveWorkspace &&
            instructions === "" &&
            bot.memoryInjection === file.memoryInjection
        ) {
            return;
        }

        await app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(id)];
            const expectedFolder = moveWorkspace ? bot.workspacePath : file.folder;

            if (!operatorMainMatches(meta, bot, expectedFolder)) {
                return;
            }

            if (
                moveWorkspace &&
                ((await tx.doc(LiveDoc, id)).run !== undefined ||
                    (await tx.doc(InboxDoc, id)).items.length > 0)
            ) {
                return;
            }

            const agent = moveWorkspace || instructions !== "" ? await tx.doc(AgentDoc, id) : null;

            if (agent !== null && moveWorkspace) {
                agent.cwd = nextWorkspace;
                meta.cwd = nextWorkspace;
            }

            if (agent !== null && instructions !== "" && agent.instructions !== instructions) {
                agent.instructions = instructions;
            }

            syncMainProfile(meta, meta.bot, file, nextWorkspace);
        }, context);
    }

    async #reconcileAgentFiles(
        owner: User,
        files: AgentFile[],
        unreadablePaths: ReadonlySet<string>,
        claims: ReadonlySet<string>,
    ): Promise<void> {
        const app = this.#app;
        const bots = this.list({ archived: true }).filter(
            ({ bot }) => bot.fileClaimReleased !== true,
        );

        for (const file of files) {
            const name = file.name;
            const role =
                file.description.length > MAX_ROLE
                    ? `${cutWhole(file.description, MAX_ROLE - 1).trimEnd()}…`
                    : file.description;

            const refuse = (why: string) => this.#refuseAgentFile(file, why);

            if ("error" in file.model) {
                refuse(file.model.error);

                continue;
            }

            if (file.folderError !== undefined) {
                refuse(file.folderError);

                continue;
            }

            const own = bots.find((each) => each.bot.file === file.path);
            const clash = bots.find(
                (each) =>
                    each.bot.file !== file.path &&
                    each.bot.name.toLowerCase() === name.toLowerCase() &&
                    app.sessionMeta(each.conversationId)?.archived !== true,
            );

            if (clash !== undefined) {
                refuse(`there is a bot called ${clash.bot.name} already.`);

                continue;
            }

            if (own === undefined) {
                const made = await this.create(
                    owner,
                    {
                        name,
                        role,
                        instructions: file.instructions,
                        memoryInjection: file.memoryInjection,
                        ...(file.folder === undefined ? {} : { kind: "host", folder: file.folder }),
                    },
                    file,
                    file.toolSelection,
                    file.model.selection,
                    file.computerFolder,
                ).catch((error: unknown) => {
                    // One file that cannot be a bot (a name another file took first) leaves the others to sync.
                    const missing =
                        file.folder !== undefined &&
                        error instanceof HttpError &&
                        error.status === 404;
                    const hint = missing ? " Create the folder, then resave this agent file." : "";

                    refuse(describe(error) + hint);
                });

                if (made !== undefined) {
                    this.#reportAgentFileProblems(file.path, file.settingsNotices ?? []);
                    bots.push({ conversationId: made.id, bot: made.bot });
                }

                continue;
            }

            const { conversationId: id, bot } = own;

            await this.#refreshAgentFile(id, bot, file, role);
        }

        await this.#archiveMissingAgentFiles(files, bots, unreadablePaths, claims);
    }

    async #refreshAgentFile(
        id: ConversationId,
        bot: BotProfile,
        file: AgentFile,
        role: string,
    ): Promise<void> {
        const app = this.#app;
        const name = file.name;

        await this.#checkAgentFileWarnings(id, bot, file);

        // The file's identity follows it; each chat keeps the instructions and tools with which it was opened.
        if (
            bot.name !== name ||
            bot.role !== role ||
            bot.fileGone === true ||
            bot.memoryInjection !== file.memoryInjection
        ) {
            await app.harness.commit(async (tx) => {
                const { items } = await tx.doc(SessionsDoc);
                const meta = items[String(id)];

                if (
                    meta?.bot?.file === file.path &&
                    meta.bot.fileClaimReleased !== true &&
                    fileStillNamed(file.path, name) &&
                    !botNameClash(app, items, name, id)
                ) {
                    const { fileGone, ...rest } = meta.bot;

                    meta.bot = { ...rest, name, role };
                    syncFileMemoryInjection(meta.bot, file.path);
                    meta.title = name;

                    if (fileGone === true) {
                        meta.archived = false;
                    }

                    meta.updatedAt = Date.now();
                }
            }, context);
        }
    }

    async #checkAgentFileWarnings(id: ConversationId, bot: BotProfile, file: AgentFile) {
        const expected = file.folder === undefined ? "computer" : "host";
        const matches =
            bot.kind === expected &&
            (file.folder === undefined || file.folder === this.#app.cwdOf(id));

        const problems = [...(file.settingsNotices ?? [])];

        if (!matches) {
            problems.push(
                "The working folder doesn't match its existing bot. If it moved, use Finish move in Edit bot → Manage; otherwise retire the bot and rename its file so Nadi makes it again.",
            );
        }

        if (file.computerFolder !== undefined && bot.kind === "computer") {
            const conflict = this.computerWorkspaceConflict(file.computerFolder, bot.id);

            if (conflict !== undefined) {
                problems.push(conflict);
            }
        }

        if ("selection" in file.model && file.model.selection.model !== undefined) {
            await resolveProfileModel(this.#app, file.model.selection, () => ({})).catch(
                (error: unknown) => {
                    problems.push(describe(error));
                },
            );
        }

        this.#reportAgentFileProblems(file.path, problems);
    }

    #reportAgentFileProblems(path: string, problems: string[]) {
        if (problems.length === 0) {
            this.#agentFileWarnings.delete(path);
        } else {
            this.#warnAgentFile(path, `${path}: ${problems.join(" ")}`);
        }
    }

    async #archiveMissingAgentFiles(
        files: AgentFile[],
        bots: ReturnType<Bots["list"]>,
        unreadablePaths: ReadonlySet<string>,
        claims: ReadonlySet<string>,
    ): Promise<void> {
        const app = this.#app;
        const paths = new Set([...files.map((file) => file.path), ...claims]);
        const unreadable = (path: string) =>
            unreadablePaths.has(path) || unreadablePaths.has(dirname(path));

        for (const path of this.#agentFileWarnings.keys()) {
            if (!paths.has(path) && !unreadable(path)) {
                this.#agentFileWarnings.delete(path);
            }
        }

        for (const { conversationId: id, bot } of bots) {
            if (bot.main === true || (bot.file !== undefined && claims.has(bot.file))) {
                continue;
            }

            if (bot.file !== undefined && unreadable(bot.file)) {
                await app.toolPolicies.unavailableFile(id, bot);

                continue;
            }

            if (
                bot.file !== undefined &&
                !paths.has(bot.file) &&
                bot.fileGone !== true &&
                app.sessionMeta(id)?.archived !== true
            ) {
                await app.harness.commit(async (tx) => {
                    const meta = (await tx.doc(SessionsDoc)).items[String(id)];

                    if (meta?.bot !== undefined && meta.archived !== true) {
                        meta.bot = { ...meta.bot, fileGone: true };
                        meta.archived = true;
                        meta.updatedAt = Date.now();
                    }
                }, context);
            }
        }
    }

    /** Create the main bot on first open or in an older store without one. */
    async ensureMainBot(): Promise<ConversationId> {
        const found = this.list({ archived: true }).find((each) => each.bot.main === true);

        if (found !== undefined) {
            return found.conversationId;
        }

        const owner = ownerOf(this.#app)!;

        return (await this.create(owner, MAIN_BOT_REQUEST)).id;
    }

    /**
     * A bot's own tools: mail and delegation (`bot_delegate`), its own settings, and its chats' search for every bot, bot management tools for the main bot, and the desktop for bots on
     * the computer.
     */
    sessionExtensions(bot: BotProfile, fresh = false) {
        const mail = this.#app.botMail;

        return [
            ...(!fresh || bot.file !== undefined ? [this.#app.botSettings.extension] : []),
            this.#app.chatSearch.extension,
            ...(bot.main === true ? [mail.overseer] : []),
            // `bot_delegate` comes with bot mail, even without a "Can delegate to" list (live teammates).
            this.delegations.extension,
            ...(bot.kind === "computer" ? [this.#app.desktop.extension] : []),
            ...(!fresh && bot.main === true && bot.kind === "host"
                ? [this.#app.computerMaintenance]
                : []),
        ];
    }

    /**
     * Give every bot its tools (bots made before they existed), added to whatever its selection is: nothing else in it
     * changes, and bots that have them are left alone.
     */
    async ensureTools(): Promise<void> {
        for (const { conversationId, bot } of this.list({ archived: true })) {
            await this.#ensureTools(conversationId, bot);
        }

        for (const [key, meta] of Object.entries(this.#app.sessionCatalogue())) {
            if (meta.profileSession === undefined) {
                continue;
            }

            const id = Number(key) as unknown as ConversationId;
            const bot = this.#freshBot(meta.profileSession, id);

            if (bot?.file !== undefined) {
                await this.#ensureTools(id, bot, true);
                await this.#app.toolPolicies.enableFreshSettings(id, bot);
            }
        }
    }

    async #ensureTools(
        conversationId: ConversationId,
        bot: BotProfile,
        fresh = false,
    ): Promise<void> {
        // Every bot has the session tools too, acting for the owner (`SessionTools.actsFor`).
        const want = [
            ...this.sessionExtensions(bot, fresh).map((extension) => extension.name),
            SESSION_TOOLS_EXTENSION,
            "noid-evals",
        ];
        const has = (selection: AgentState["extensions"]) =>
            Array.isArray(selection)
                ? want.every((name) => selection.includes(name))
                : want.every(
                      (name) =>
                          (selection?.add ?? []).includes(name) &&
                          !(selection?.remove ?? []).includes(name),
                  );

        if (has((await this.#app.agentState(conversationId))?.extensions)) {
            return;
        }

        await this.#app.harness.commit(async (tx) => {
            const state = await tx.doc(AgentDoc, conversationId);
            const selection = state.extensions;

            if (Array.isArray(selection)) {
                state.extensions = [
                    ...selection,
                    ...want.filter((name) => !selection.includes(name)),
                ];

                return;
            }

            const add = selection?.add ?? [];
            const remove = (selection?.remove ?? []).filter((name) => !want.includes(name));

            state.extensions = {
                add: [...add, ...want.filter((name) => !add.includes(name))],
                ...(remove.length === 0 ? {} : { remove }),
            };
        }, context);
    }

    async #botFolder(
        kind: BotProfile["kind"],
        name: string,
        requested: unknown,
        override?: string,
    ) {
        if (kind === "host") {
            return { cwd: this.#hostFolder(requested) };
        }

        const computerSlug = this.freeSlug(slugOf(name));
        const cwd = await placeComputerWorkspace(this.#app, computerSlug, override);

        return { cwd, computerSlug };
    }

    computerWorkspaceConflict(
        folder: string,
        own?: string,
        platform: NodeJS.Platform = process.platform,
    ): string | undefined {
        const app = this.#app;
        const used = this.#storedWorkspaceClash(folder, own, platform);

        if (used !== undefined) {
            return workspaceClashMessage(folder, used);
        }

        const files = new Map(this.agentFiles().map((file) => [file.path, file.computerFolder]));
        const hostRoot = canonicalHostPath(hostWorkspacesDir(app.home));

        for (const { bot, conversationId } of this.list({ archived: true })) {
            if (bot.id === own) {
                continue;
            }

            const cwd = app.cwdOf(conversationId);
            const slug = computerBotSlug(bot, cwd);
            const override =
                bot.file === undefined || bot.fileClaimReleased === true
                    ? undefined
                    : files.get(bot.file);
            const host =
                bot.kind === "host" && app.sessionMeta(conversationId)?.archived !== true
                    ? (bot.workspacePath ?? cwd)
                    : "";
            const occupied = [
                inComputerWorkspaces(cwd) ? cwd : "",
                slug === undefined ? "" : computerWorkspaceCwd(slug, true, override),
                host === "" ? "" : hostWorkspaceToComputerPath(canonicalHostPath(host), hostRoot),
            ];

            if (occupied.some((other) => workspacePathsOverlap(folder, other, platform))) {
                return workspaceClashMessage(folder, bot.name);
            }
        }

        return undefined;
    }

    #storedWorkspaceClash(
        folder: string,
        own?: string,
        platform: NodeJS.Platform = process.platform,
    ): string | undefined {
        const items = this.#app.sessionCatalogue();

        for (const meta of Object.values(items)) {
            const anchor = meta.profileSession?.anchor;
            const bot = anchor === undefined ? undefined : items[String(anchor)]?.bot;

            if (
                bot !== undefined &&
                bot.id !== own &&
                workspacePathsOverlap(folder, meta.cwd, platform)
            ) {
                return bot.name;
            }
        }

        return undefined;
    }

    /** Canonical Host placement check shared by bot creation and `bot_create` preview. */
    checkHostFolder(input: unknown): string {
        return this.#hostFolder(input);
    }

    /** Planned Computer workspace path for a new bot before allocation (never wakes Computer). */
    plannedComputerCwd(name: string): string {
        return computerWorkspaceCwd(this.freeSlug(slugOf(name)), true);
    }

    #hostFolder(input: unknown): string {
        // `text` would fold runs of spaces into one and name another folder.
        const folder = typeof input === "string" ? input.trim() : "";

        if (folder === "" || folder.length > 4096) {
            throw new HttpError(400, "Give the bot a folder.");
        }

        if (this.#app.claims(folder)) {
            throw new HttpError(400, "A host bot works in a folder of this machine.");
        }

        assertNotComputerWorkspace(this.#app, folder);

        return folder;
    }

    /** Whether the owner paused this routine or webhook when moving its bot to Host. */
    pausedRoute(route: { routine: string } | { hook: string }): boolean {
        const [list, key] =
            "routine" in route
                ? (["routines", route.routine] as const)
                : (["hooks", hookPauseKey(route.hook)] as const);

        return this.list({ archived: true }).some(({ bot }) => bot.paused?.[list]?.includes(key));
    }

    /** A stable workspace name no bot uses yet, including bots with a legacy anchor. */
    freeSlug(slug: string): string {
        const taken = new Set(
            Object.values(this.#app.sessionCatalogue()).map(
                (meta) => meta.bot?.computerSlug ?? legacyBotSlug(meta.cwd),
            ),
        );

        for (let count = 1; ; count++) {
            const candidate = count === 1 ? slug : `${slug}-${count}`;

            if (!taken.has(candidate)) {
                return candidate;
            }
        }
    }

    /** An explicit installer retry must revisit files even when their bytes and models haven't changed. */
    async resyncAgentFiles(): Promise<void> {
        await this.#syncing;
        this.#synced = undefined;
        this.#agentFilesCache = undefined;
        this.#app.toolPolicies.invalidateTurnTools();
        await this.syncAgentFiles();
    }

    async #syncFilesAndTemplates() {
        const inputs = agentInputs(this.#app);
        // Never synced, or `resyncAgentFiles` asked.
        const force = this.#synced === undefined;

        await this.#syncAgentFiles(inputs);
        await this.#templates.run(inputs, force);
    }
}

function fileStillNamed(path: string, name: string) {
    try {
        return agentFileName(path, agentFrontmatter(readAgentSource(path)).frontmatter) === name;
    } catch {
        return false;
    }
}

function workspacePathsOverlap(
    folder: string,
    other: string,
    platform: NodeJS.Platform = process.platform,
) {
    if (!inComputerWorkspaces(other)) {
        return false;
    }

    const left = managedPathKey(folder, platform);
    const right = managedPathKey(other, platform);

    return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function workspaceClashMessage(folder: string, bot: string): string {
    return `Workspace ${folder} overlaps ${bot}’s workspace. Choose a separate folder in nadiFolder.`;
}

/** The only request that creates the main bot. */
const MAIN_BOT_REQUEST: BotRequest = { ...MAIN_BOT_PROFILE, instructions: MAIN_BOT_INSTRUCTIONS };

function readsOperatorMainFile(bot: BotProfile | undefined, hasClaim: boolean) {
    return bot?.setupPlacement === undefined && (bot?.kind === "host" || hasClaim);
}

function operatorMainMatches(
    meta: SessionMeta | undefined,
    previous: BotProfile,
    folder: string | undefined,
): meta is SessionMeta & { bot: BotProfile } {
    const bot = meta?.bot;

    return (
        bot?.main === true &&
        bot.kind === "host" &&
        bot.setupPlacement === undefined &&
        bot.file === previous.file &&
        bot.workspacePath === folder &&
        meta?.cwd === folder
    );
}

function initialBotInstructions(app: NadiApp, bot: BotProfile, cwd: string, text: string) {
    const instructions = bot.kind === "host" ? setupHostInstructions(app.home, cwd, text) : text;

    return instructions || undefined;
}

/** A new bot's instructions, checked as `Commands.setInstructions` checks them. */
function instructionsOf(value: unknown, fromFile: boolean, maxChars: number): string {
    if (value === undefined || value === null) {
        return "";
    }

    if (typeof value !== "string") {
        throw new HttpError(400, "Instructions must be text.");
    }

    const instructions = value.trim();

    if (fromFile && Buffer.byteLength(instructions) > MAX_AGENT_FILE_BYTES) {
        throw new HttpError(413, "Agent files are limited to 32 KiB (UTF-8).");
    }

    if (!fromFile && instructions.length > maxChars) {
        throw new HttpError(413, `Instructions are limited to ${maxChars} characters`);
    }

    return instructions;
}

const optional = <K extends string, V>(key: K, value: V | undefined) =>
    (value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;

/** A steady color from a name, from the faces' defaults, for a bot made without one. */
function randomColor(name: string): string {
    const colors = [
        "#7aa2f7",
        "#9ece6a",
        "#ff9e64",
        "#bb9af7",
        "#7dcfff",
        "#f7768e",
        "#e0af68",
        "#2ac3de",
    ];
    let hash = 0;

    for (const char of name) {
        hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    }

    return colors[hash % colors.length]!;
}
