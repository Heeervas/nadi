import {
    accessSync,
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readSync,
} from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { describe, HttpError } from "../../runtime/errors.ts";
import { canonicalHostPath, expandHome, hostRealpath } from "../../runtime/paths.ts";
import type { BotProfile } from "./bots.ts";
import {
    COMPUTER_BOTS,
    COMPUTER_WORKSPACES,
    COMPUTER_WORKSPACES_BOTS,
    hostWorkspacesDir,
} from "../computer/computer.ts";

/** Managed Host bot workspace root (`~/Nadi/bots`), separate from `~/Nadi/computer`. */
export function hostBotsDir(home: string): string {
    return join(canonicalHostPath(home), "Nadi", "bots");
}

/**
 * Unified canonical Host workspace guard: refuses `~/Nadi/computer` (exact or descendant) AND
 * the `~/Nadi` root itself, resolving symlinks and non-existent children via `hostRealpath`.
 */
export function assertNotComputerWorkspace(app: NadiApp, input: string): void {
    const resolved = resolve(expandHome(input.trim()));
    const candidate = canonicalHostPath(resolved);
    const homes = new Set([canonicalHostPath(app.home), resolve(app.home)]);

    for (const home of homes) {
        const nadiRoot = canonicalHostPath(join(home, "Nadi"));
        const computerRoot = canonicalHostPath(hostWorkspacesDir(home));

        if (atOrInside(computerRoot, candidate) || relative(nadiRoot, candidate) === "") {
            throw new HttpError(
                400,
                "Host bots cannot use ~/Nadi or ~/Nadi/computer; choose a folder under ~/Nadi/bots/ or elsewhere on this machine.",
            );
        }
    }
}

/** Validate an owner-selected directory without creating it or changing any chat. */
export function validateHostWorkspace(app: NadiApp, input: unknown): string {
    const trailingWhitespaceError = "A workspace directory name cannot end in whitespace.";
    const raw = typeof input === "string" ? input : "";

    if (raw !== raw.trimEnd()) {
        throw new HttpError(400, trailingWhitespaceError);
    }

    const path = expandHome(raw.trimStart());

    if (!isAbsolute(path) || path.length > 4096 || path.includes("\0")) {
        throw new HttpError(400, "Enter an absolute path to an existing host workspace.");
    }

    const root = resolve(path);

    // Resolving can remove a final slash and expose whitespace that checkDirectory would trim.
    if (root !== root.trimEnd()) {
        throw new HttpError(400, trailingWhitespaceError);
    }

    if (app.claims(root)) {
        throw new HttpError(400, "Choose a workspace on this machine, not the shared computer.");
    }

    assertNotComputerWorkspace(app, root);
    const checked = hostRealpath(app.workspace.checkDirectory(root));

    if (app.claims(checked)) {
        throw new HttpError(400, "Choose a workspace on this machine, not the shared computer.");
    }

    assertNotComputerWorkspace(app, checked);

    return root;
}

function atOrInside(root: string, path: string): boolean {
    const child = relative(root, path);

    return !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`);
}

function overlaps(left: string, right: string): boolean {
    return atOrInside(left, right) || atOrInside(right, left);
}

function savedHostPath(path: string): string {
    try {
        return hostRealpath(path);
    } catch {
        return path;
    }
}

function ensureSetupDirectory(path: string, label: string): void {
    try {
        mkdirSync(path, { mode: 0o700 });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST" && lstatSync(path).isDirectory()) {
            return;
        }

        throw new HttpError(409, `${label} must be a writable directory, not a file or link.`);
    }
}

export const SETUP_HOST_WORKSPACE_RULE =
    "Keep your own scratch files in your folder and share bot files through ~/Nadi/shared; leave the rest of ~/Nadi tidy. You may still read or work in other folders the owner asks for.";

export function setupHostInstructions(home: string, cwd: string, instructions: string): string {
    if (
        !atOrInside(join(savedHostPath(home), "Nadi"), savedHostPath(cwd)) ||
        instructions.includes(SETUP_HOST_WORKSPACE_RULE)
    ) {
        return instructions;
    }

    return instructions === ""
        ? SETUP_HOST_WORKSPACE_RULE
        : `${instructions}\n\n${SETUP_HOST_WORKSPACE_RULE}`;
}

/** Never adopt an existing bot folder unless the original allocation was recorded for this bot. */
export function allocateSetupHostWorkspace(app: NadiApp, slug: string, saved?: string): string {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
        throw new HttpError(400, "Invalid starter bot folder name.");
    }

    const root = join(hostRealpath(app.home), "Nadi");
    const bots = join(root, "bots");
    const target = join(bots, slug);

    if (overlaps(root, hostRealpath(app.dataDir)) || app.claims(target)) {
        throw new HttpError(409, "~/Nadi cannot overlap Nadi's data folder or the Computer.");
    }

    for (const { bot, conversationId } of app.bots.list({ archived: true })) {
        if (bot.kind !== "host") {
            continue;
        }

        const folder = bot.workspacePath ?? app.cwdOf(conversationId);

        if (overlaps(savedHostPath(folder), target)) {
            throw new HttpError(409, `~/Nadi/bots/${slug} overlaps ${bot.name}'s workspace.`);
        }
    }

    if (saved !== undefined) {
        if (
            relative(target, saved) !== "" ||
            relative(target, savedHostPath(saved)) !== "" ||
            !lstatSync(saved, { throwIfNoEntry: false })?.isDirectory()
        ) {
            throw new HttpError(
                409,
                `The saved ~/Nadi/bots/${slug} must still be a directory, not a file or link.`,
            );
        }

        ensureSetupDirectory(join(root, "shared"), "~/Nadi/shared");

        return target;
    }

    ensureSetupDirectory(root, "~/Nadi");
    ensureSetupDirectory(bots, "~/Nadi/bots");
    ensureSetupDirectory(join(root, "shared"), "~/Nadi/shared");

    try {
        mkdirSync(target, { mode: 0o700 });
    } catch (error) {
        const reason =
            (error as NodeJS.ErrnoException).code === "EEXIST"
                ? "is already taken"
                : "could not be created";

        throw new HttpError(409, `~/Nadi/bots/${slug} ${reason}. No files were replaced.`);
    }

    return target;
}

/** Validate the existing Host choice without changing the anchor's backend. */
export function profileStartCwd(app: NadiApp, bot: BotProfile, anchorCwd: string): string {
    if (bot.workspacePath === undefined) {
        return anchorCwd;
    }

    if (bot.kind !== "host" || app.claims(anchorCwd)) {
        throw new HttpError(
            409,
            "Start with the bot's original chat on this machine to use its host workspace.",
        );
    }

    return validateHostWorkspace(app, bot.workspacePath);
}

/** The existing, readable Host project folder a hand-off asks a Host bot to start in (`resolveTaskFolder`). */
export function hostDelegationFolder(app: NadiApp, bot: BotProfile, input: string): string {
    try {
        const folder = validateHostWorkspace(app, input);

        accessSync(folder, constants.R_OK | constants.X_OK);

        return folder;
    } catch (error) {
        throw new HttpError(
            400,
            `Cannot start in folder ${JSON.stringify(input)}: ${describe(error)} Give the absolute path of an existing, readable project folder on Host, or leave folder out to use ${bot.name}'s own workspace.`,
        );
    }
}

/** The current BW1 workspace, only for a live bot anchor and a chat actually in that workspace. */
export function canonicalHostBotWorkspace(app: NadiApp, id: ConversationId): string | undefined {
    const session = app.sessionMeta(id);
    const origin = app.bots.toolOrigin(id, false);

    if (session === undefined || origin?.bot?.kind !== "host") {
        return undefined;
    }

    const anchorId = (origin.fresh?.anchor ?? origin.id) as ConversationId;
    const anchor = app.sessionMeta(anchorId);

    if (anchor?.bot?.id !== origin.bot.id || anchor.archived || !app.onHost(anchorId)) {
        return undefined;
    }

    try {
        const workspace = hostRealpath(profileStartCwd(app, anchor.bot, anchor.cwd));

        // No cwdOf fallback: the persisted session folder and the captured env (checked by the caller) must match.
        if (!app.claims(workspace) && relative(workspace, hostRealpath(session.cwd)) === "") {
            return workspace;
        }
    } catch {
        // Missing or inaccessible is not authority to use a different folder.
    }

    return undefined;
}

export function legacyBotSlug(cwd: string): string | undefined {
    for (const root of [COMPUTER_BOTS, "/home/noid/bots"]) {
        if (cwd.startsWith(`${root}/`)) {
            const slug = cwd.slice(root.length + 1);

            return /^[a-z0-9-]+$/.test(slug) ? slug : undefined;
        }
    }

    return undefined;
}

export function computerWorkspaceCwd(slug: string, mounted: boolean, override?: string) {
    return mounted
        ? (override ?? `${COMPUTER_WORKSPACES_BOTS}/${slug}`)
        : `${COMPUTER_BOTS}/${slug}`;
}

export function computerBotSlug(bot: BotProfile, anchorCwd: string): string | undefined {
    return bot.kind === "computer" ? (bot.computerSlug ?? legacyBotSlug(anchorCwd)) : undefined;
}

export async function placeComputerWorkspace(
    app: NadiApp,
    slug: string,
    override?: string,
    botId?: string,
) {
    const folder = computerWorkspaceCwd(slug, true, override);
    const clash = app.bots.computerWorkspaceConflict(folder, botId);

    if (clash !== undefined) {
        throw new HttpError(409, clash);
    }

    return (await app.computer.managedWorkspaceReady(folder))
        ? folder
        : computerWorkspaceCwd(slug, false);
}

/** New chats use the current placement; old chats and their files are never moved. */
export async function freshProfileCwd(
    app: NadiApp,
    bot: BotProfile,
    anchorCwd: string,
    override?: string,
) {
    const slug = computerBotSlug(bot, anchorCwd);

    if (app.claims(anchorCwd) && slug !== undefined) {
        return placeComputerWorkspace(app, slug, override, bot.id);
    }

    return profileStartCwd(app, bot, anchorCwd);
}

export function computerFallbackNotice(bot: BotProfile, cwd: string): string | undefined {
    return bot.kind === "computer" && legacyBotSlug(cwd) !== undefined
        ? `${bot.name} is using ${cwd} in the Computer volume. No writable ~/Nadi/computer (/nadi) folder is available; check Docker and folder permissions.`
        : undefined;
}

export function noticeComputerFallback(app: NadiApp, bot: BotProfile, cwd: string): void {
    const notice = computerFallbackNotice(bot, cwd);

    if (notice !== undefined) {
        app.ownerNotice("warning", notice);
    }
}

const BOT_CONTEXT_FILES = [
    "AGENTS.override.md",
    "AGENTS.md",
    "AGENTS.MD",
    "CLAUDE.md",
    "CLAUDE.MD",
] as const;
const MAX_BOT_AGENTS_MD_BYTES = 32 * 1024;
const DIR_FLAGS =
    constants.O_RDONLY |
    (constants.O_DIRECTORY ?? 0) |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
const FILE_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function openChildSegment(parentFd: number, parentPath: string, segment: string, flags: number) {
    // On Linux, /proc/self/fd/<fd>/<segment> resolves relative to the held directory descriptor with O_NOFOLLOW.
    const target =
        process.platform === "linux"
            ? `/proc/self/fd/${parentFd}/${segment}`
            : join(parentPath, segment);

    return openSync(target, flags);
}

function readConfinedBotContextFile(
    homeRoot: string,
    segments: readonly string[],
): { label: string; content: string } | undefined {
    let dirFd: number | undefined;
    let currentPath: string;

    try {
        currentPath = hostRealpath(homeRoot);
        dirFd = openSync(currentPath, DIR_FLAGS);

        if (!fstatSync(dirFd).isDirectory()) {
            return undefined;
        }

        for (const segment of segments) {
            const nextFd = openChildSegment(dirFd, currentPath, segment, DIR_FLAGS);

            closeSync(dirFd);
            dirFd = nextFd;
            currentPath = join(currentPath, segment);

            if (!fstatSync(dirFd).isDirectory()) {
                return undefined;
            }
        }

        for (const label of BOT_CONTEXT_FILES) {
            let fileFd: number | undefined;

            try {
                fileFd = openChildSegment(dirFd, currentPath, label, FILE_FLAGS);
                const stat = fstatSync(fileFd);

                if (!stat.isFile()) {
                    continue;
                }

                const buf = Buffer.alloc(MAX_BOT_AGENTS_MD_BYTES + 1);
                let total = 0;

                while (total < buf.length) {
                    const n = readSync(fileFd, buf, total, buf.length - total, null);

                    if (n === 0) {
                        break;
                    }

                    total += n;
                }

                const truncated = total > MAX_BOT_AGENTS_MD_BYTES;
                const raw = new TextDecoder("utf-8", { fatal: false })
                    .decode(buf.subarray(0, truncated ? MAX_BOT_AGENTS_MD_BYTES : total))
                    .replace(/^\uFEFF/, "")
                    .trim();

                if (raw === "") {
                    return undefined;
                }

                return { label, content: truncated ? `${raw}\n…[truncated]` : raw };
            } catch {
                continue;
            } finally {
                if (fileFd !== undefined) {
                    closeSync(fileFd);
                }
            }
        }

        return undefined;
    } catch {
        return undefined;
    } finally {
        if (dirFd !== undefined) {
            closeSync(dirFd);
        }
    }
}

function computerManagedSegments(bot: BotProfile, anchorCwd: string): string[] | undefined {
    const normalized = posix.normalize(anchorCwd);

    if (normalized.startsWith(`${COMPUTER_WORKSPACES}/`)) {
        const suffix = normalized.slice(COMPUTER_WORKSPACES.length + 1);
        const parts = suffix.split("/").filter(Boolean);

        if (
            parts.length > 0 &&
            parts.every((part) => part !== "." && part !== ".." && !/[\\/\0]/.test(part))
        ) {
            return ["Nadi", "computer", ...parts];
        }
    }

    const slug = computerBotSlug(bot, anchorCwd);

    if (slug !== undefined && /^[a-z0-9-]+$/.test(slug)) {
        return ["Nadi", "computer", "bots", slug];
    }

    return undefined;
}

/**
 * A bot's workspace AGENTS.md, read on Host whichever side asks: a Host bot's own folder, or a Computer bot's
 * Host-backed `~/Nadi/computer/...` workspace. Every segment goes through held directory descriptors with
 * `O_NOFOLLOW`, at most 32 KiB, and Docker is never woken: a workspace only in the Computer's volume is not read.
 */
export function readBotWorkspaceFile(
    app: NadiApp,
    bot: BotProfile,
    anchorCwd: string,
): { label: string; content: string } | undefined {
    if (bot.kind === "host" && !app.claims(anchorCwd)) {
        return readConfinedBotContextFile(bot.workspacePath ?? anchorCwd, []);
    }

    const segments = computerManagedSegments(bot, anchorCwd);

    return segments === undefined ? undefined : readConfinedBotContextFile(app.home, segments);
}
