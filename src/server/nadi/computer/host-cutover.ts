import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    AgentDoc,
    type AgentState,
    type ConversationId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { HttpError } from "../../runtime/errors.ts";
import { hostRealpath } from "../../runtime/paths.ts";
import {
    BotPoliciesDoc,
    HooksDoc,
    ScheduleDoc,
    type SessionMeta,
    type SessionsCatalogue,
    SessionsDoc,
} from "../../storage/docs.ts";
import { loadAgentFiles } from "../agent-files/agent-files.ts";
import {
    allocateSetupHostWorkspace,
    SETUP_HOST_WORKSPACE_RULE,
    validateHostWorkspace,
} from "../bots/bot-workspaces.ts";
import type { BotProfile } from "../bots/bots.ts";
import { COMPUTER_BOTS, COMPUTER_WORKSPACES_BOTS, inComputerWorkspaces } from "./computer.ts";
import { ownerOf } from "../bots/owner.ts";
import { DESKTOP_EXTENSION, TOOL_POLICY_GUARD } from "../tools/policy-types.ts";

const context = BACKGROUND_CONTEXT;
const SOURCE = [
    "/home/noid/bots/noid",
    "/home/noid/bots/om",
    `${COMPUTER_BOTS}/om`,
    `${COMPUTER_WORKSPACES_BOTS}/om`,
];
const MAX_WINDOW_MS = 60 * 60 * 1000;
const MAIN_AGENT_NAMES = new Set(["Om", "Noid"]);

export function mainAgentPath(home: string, filename: "om.md" | "noid.md" = "om.md"): string {
    return join(home, ".agents", "agents", filename);
}

function canonicalFilePresent(path: string, unreadablePaths: ReadonlySet<string>) {
    if (unreadablePaths.has(dirname(path))) {
        return undefined;
    }

    try {
        // A dangling symlink is present but invalid; only a missing entry allows fallback.
        return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
    } catch (error) {
        if (
            (error as NodeJS.ErrnoException).code === "EACCES" ||
            (error as NodeJS.ErrnoException).code === "EPERM"
        ) {
            return undefined;
        }

        throw error;
    }
}

export function mainAgentFile(
    home: string,
    loaded: ReturnType<typeof loadAgentFiles>,
    options: { requireHostFolder?: boolean } = {},
) {
    const requireHostFolder = options.requireHostFolder !== false;
    const canonical = mainAgentPath(home);
    const legacy = mainAgentPath(home, "noid.md");
    const present = canonicalFilePresent(canonical, loaded.unreadablePaths);

    if (present === undefined) {
        return { path: canonical, error: "Cannot read the owner-managed om.md folder." } as const;
    }

    const path = present ? canonical : legacy;
    const claim = loaded.mainFiles.get(path);
    const name = basename(path);

    if (
        loaded.mainFiles.get(canonical)?.main === true &&
        loaded.mainFiles.get(legacy)?.main === true
    ) {
        return {
            path,
            error: "om.md and noid.md both set main: true. Keep only one main claim.",
        } as const;
    }

    if ([...loaded.mainFiles.keys()].some((each) => each !== canonical && each !== legacy)) {
        return {
            path,
            error: "Only the owner-managed om.md (or legacy noid.md) may claim main.",
        } as const;
    }

    const file = claim?.file;

    if (claim?.main !== true || file === undefined || !MAIN_AGENT_NAMES.has(file.name)) {
        return { path, error: `${name} must name Om (or Noid) and set main: true.` } as const;
    }

    if ((requireHostFolder && file.folder === undefined) || "error" in file.model) {
        return {
            path,
            error: requireHostFolder
                ? `${name} needs a valid Host folder and valid frontmatter.`
                : `${name} needs valid frontmatter.`,
        } as const;
    }

    return {
        path,
        file,
        folder: file.folder,
        development: claim.development === true,
    };
}

function privateOriginal(app: NadiApp, id: ConversationId): boolean {
    const owner = ownerOf(app);

    return (
        owner !== undefined &&
        owner.sessions === undefined &&
        app.sessionTools.isMainBotSession(id) &&
        !app.config.hasSessionInvite(String(id), app.now()) &&
        !app.config.users.some((user) => user.id !== owner.id && app.canSee(user, id))
    );
}

export function liveHostDevelopment(app: NadiApp, id: ConversationId): boolean {
    const meta = app.sessionMeta(id);

    if (
        meta?.bot?.kind !== "host" ||
        meta.bot.setupPlacement !== undefined ||
        !app.onHost(id) ||
        !privateOriginal(app, id)
    ) {
        return false;
    }

    const profile = mainAgentFile(app.home, loadAgentFiles(app.bots.agentFolders()));

    return (
        profile.development === true &&
        profile.path === meta.bot.file &&
        profile.folder === meta.cwd &&
        profile.folder === meta.bot.workspacePath
    );
}

function refuse(reason: string): never {
    throw new Error(`Main bot Host cutover refused: ${reason}`);
}

/** No HTTP handler or Durable workload may be active while making this placement change. */
export async function checkHostCutoverWindow(app: NadiApp, deadline: number): Promise<void> {
    const inspection = await app.harness.inspect(context);

    if (inspection.scheduling !== "paused" || inspection.submissions.length > 0) {
        refuse("Durable work was not drained before startup.");
    }

    for (const { record, state } of inspection.tasks) {
        if (record.kind === "pocket.schedule") {
            if (state.kind !== "sleeping" || state.until === undefined || state.until <= deadline) {
                refuse("a routine can become due before the quiet window ends.");
            }
        } else if (state.kind !== "sleeping") {
            refuse("Durable work was not drained before startup.");
        }
    }

    if (app.now() >= deadline) {
        refuse("the quiet window expired; keep normal traffic stopped.");
    }
}

function cutoverProfile(app: NadiApp) {
    const profile = mainAgentFile(app.home, loadAgentFiles(app.bots.agentFolders()));

    if (profile.error !== undefined) {
        refuse(profile.error);
    }

    if (
        app.bots
            .list({ archived: true })
            .some(({ bot }) => bot.main !== true && bot.file === profile.file.path)
    ) {
        refuse(`${basename(profile.path)} is already bound to another bot.`);
    }

    const folder = validateHostWorkspace(app, profile.folder);

    if (realpathSync(folder) !== folder) {
        refuse("the staged Host workspace must be a canonical directory, not a redirected path.");
    }

    return { ...profile, folder };
}

async function applyPlacement(
    app: NadiApp,
    tx: Tx,
    id: ConversationId,
    deadline: number,
): Promise<void> {
    const meta = (await tx.doc(SessionsDoc)).items[String(id)];
    const agent = await tx.doc(AgentDoc, id);

    if (meta?.bot?.main !== true || meta.bot.kind !== "computer" || !SOURCE.includes(meta.cwd)) {
        refuse("the stored original is not the expected Computer bot.");
    }

    if (agent.cwd !== meta.cwd) {
        refuse("the stored agent folder does not match the original bot.");
    }

    const profile = cutoverProfile(app);

    if (app.now() >= deadline) {
        refuse("the quiet window expired before the placement commit.");
    }

    setPlacement(meta, agent, profile.folder, {
        ...meta.bot,
        kind: "host",
        file: profile.file.path,
        workspacePath: profile.folder,
    });
    agent.instructions = profile.file.instructions || agent.instructions;
}

/** Both startup paths publish cwd, profile and desktop selection in the same Durable commit. */
function setPlacement(meta: SessionMeta, agent: AgentState, folder: string, bot: BotProfile) {
    const extensions = agent.extensions;
    const desktop = bot.kind === "computer";
    const removeDesktop = (name: string) => name !== DESKTOP_EXTENSION;
    const additions = desktop ? [DESKTOP_EXTENSION] : [];

    agent.extensions = Array.isArray(extensions)
        ? [...new Set([TOOL_POLICY_GUARD, ...extensions.filter(removeDesktop), ...additions])]
        : {
              add: [...(extensions?.add ?? []).filter(removeDesktop), ...additions],
              remove: [
                  ...(extensions?.remove ?? []).filter(
                      (name) => removeDesktop(name) && name !== TOOL_POLICY_GUARD,
                  ),
                  ...(desktop ? [] : [DESKTOP_EXTENSION]),
              ],
          };
    agent.cwd = folder;
    meta.cwd = folder;
    meta.bot = bot;
}

/** Explicit operator startup only; no copying, scheduling changes, or changes to document definitions. */
export async function cutoverMainBotToHost(app: NadiApp, until: string): Promise<number> {
    const deadline = Date.parse(until);
    const remaining = deadline - app.now();

    if (!Number.isFinite(remaining) || remaining <= 0 || remaining > MAX_WINDOW_MS) {
        refuse("set a future UTC quiet-window end no more than one hour away.");
    }

    const id = app.sessionTools.mainBotSession();

    if (id === undefined || !privateOriginal(app, id)) {
        refuse("the main bot's original session is missing or is not private.");
    }

    const bot = app.sessionMeta(id)!.bot!;

    await checkHostCutoverWindow(app, deadline);

    if (bot.kind === "computer") {
        await app.harness.commit((tx) => applyPlacement(app, tx, id, deadline), context);
    } else {
        const profile = cutoverProfile(app);

        if (bot.file !== profile.file.path || app.cwdOf(id) !== profile.folder) {
            refuse(
                "the main bot's original session is already on Host; startup cannot move it again.",
            );
        }
    }

    return deadline;
}

type SetupPlacement = "host" | "docker";
const HOST_RULE_SUFFIX = `\n\n${SETUP_HOST_WORKSPACE_RULE}`;

function currentPlacement(meta?: SessionMeta): SetupPlacement | null {
    if (meta?.bot?.main !== true) {
        return null;
    }

    return meta.bot.kind === "computer" ? "docker" : "host";
}

function hasOtherOmSessions(
    app: NadiApp,
    id: ConversationId,
    items: Readonly<Record<string, SessionMeta>> = app.sessionCatalogue(),
) {
    return (
        app.conversationsOf(id).length > 1 ||
        Object.entries(items).some(([key, other]) => {
            const num = Number(key) as ConversationId;

            return (
                num !== id &&
                (other.profileSession?.anchor === Number(id) ||
                    other.botStartedFrom === Number(id) ||
                    app.bots.toolOrigin(num)?.bot?.main === true)
            );
        })
    );
}

async function readWakeState(
    app: NadiApp,
    id: ConversationId,
    txState?: { tx: Tx; catalogue: SessionsCatalogue },
) {
    if (txState !== undefined) {
        const [schedules, hooks, policies] = await Promise.all([
            txState.tx.doc(ScheduleDoc, id),
            txState.tx.doc(HooksDoc),
            txState.tx.doc(BotPoliciesDoc),
        ]);

        return { schedules, hooks, policies, catalogue: txState.catalogue };
    }

    const [schedules, hooks, policies, catalogue] = await Promise.all([
        app.harness.snapshot(ScheduleDoc, id, context),
        app.harness.snapshot(HooksDoc, context),
        app.harness.snapshot(BotPoliciesDoc, context),
        app.harness.snapshot(SessionsDoc, context),
    ]);

    return { schedules, hooks, policies, catalogue };
}

async function hasOmWakeRoutes(
    app: NadiApp,
    id: ConversationId,
    botId: string,
    txState?: { tx: Tx; catalogue: SessionsCatalogue },
) {
    const { schedules, hooks, policies, catalogue } = await readWakeState(app, id, txState);

    return (
        Object.keys(schedules?.items ?? {}).length > 0 ||
        Object.values(hooks?.items ?? {}).some((hook) => hook.target === Number(id)) ||
        Object.values(policies?.namedChildren ?? {}).some((child) => child.bot === botId) ||
        Object.values(catalogue?.pendingProfileSessions ?? {}).some(
            ({ anchor }) => anchor === Number(id),
        )
    );
}

async function placementBlocker(
    app: NadiApp,
    id: ConversationId,
    startup = false,
): Promise<string | undefined> {
    const meta = app.sessionMeta(id);
    const bot = meta?.bot;

    if (bot?.main !== true || !privateOriginal(app, id)) {
        return "Om must be an unshared owner chat to change where it works.";
    }

    const conversation = await app.conversation(id);
    const entries = await conversation.entries({}, 1, undefined, context);

    if (entries.items.length > 0 || hasOtherOmSessions(app, id)) {
        return "Setup can only move Om before its first turn or extra chat. Its history and files were not moved.";
    }

    if (await hasOmWakeRoutes(app, id, bot.id)) {
        return "Om has routines, webhooks or pending related chats. Setup did not move it.";
    }

    const work = await app.harness.inspect(context);

    if (startup && work.scheduling !== "paused") {
        return "Om's placement can only change before the server resumes work.";
    }

    if (
        work.submissions.some((item) => item.conversationId === id) ||
        work.tasks.some(({ record }) => record.conversationId === id)
    ) {
        return "Wait for Om's queued or running work to finish.";
    }
}

function pendingPlacementError(current: SetupPlacement, pending: SetupPlacement): HttpError {
    const currentName = current === "host" ? "Host" : "Docker";
    const pendingName = pending === "host" ? "Host" : "Docker";

    return new HttpError(
        409,
        `Om is waiting to move to ${pendingName} at the next restart. Restart Nadi to apply, or choose ${currentName} in Setup to stay on ${currentName}.`,
    );
}

function pendingMove(meta?: SessionMeta) {
    const current = currentPlacement(meta);
    const pending = meta?.omPlacementRequest?.placement;

    if (current === null || pending === undefined || pending === current) {
        return undefined;
    }

    return { current, pending };
}

/** Pre-effect guard: block virgin original Om before file copies or slash expansion while a move waits for restart. */
export async function requireNoPendingOmPlacement(app: NadiApp, id: ConversationId): Promise<void> {
    const move = pendingMove(app.sessionMeta(id));

    if (move === undefined) {
        return;
    }

    if ((await placementBlocker(app, id)) === undefined) {
        throw pendingPlacementError(move.current, move.pending);
    }
}

/** Admission-time guard on the Durable mutation line for virgin original Om. Never locks out an already-used Om. */
export async function assertNoPendingOmPlacementInTx(
    app: NadiApp,
    tx: Tx,
    id: ConversationId,
): Promise<void> {
    const catalogue = await tx.doc(SessionsDoc);
    const meta = catalogue.items[String(id)];
    const move = pendingMove(meta);

    if (move === undefined || !privateOriginal(app, id)) {
        return;
    }

    if (
        (await tx.latestEntryId(id)) !== undefined ||
        hasOtherOmSessions(app, id, catalogue.items) ||
        (await hasOmWakeRoutes(app, id, meta!.bot!.id, { tx, catalogue }))
    ) {
        return;
    }

    throw pendingPlacementError(move.current, move.pending);
}

export async function setupOmPlacement(app: NadiApp, id: ConversationId | undefined) {
    const meta = id === undefined ? undefined : app.sessionMeta(id);
    const pending = meta?.omPlacementRequest;
    const blocked = id === undefined ? "Om is not available." : await placementBlocker(app, id);
    const reason = blocked ?? pending?.reason;

    return {
        current: currentPlacement(meta),
        changeable: blocked === undefined,
        pending: pending?.placement ?? null,
        ...(reason === undefined ? {} : { reason }),
    };
}

export async function requestSetupOmPlacement(
    app: NadiApp,
    id: ConversationId,
    placement: unknown,
) {
    if (placement !== "host" && placement !== "docker") {
        throw new HttpError(400, "placement must be host or docker.");
    }

    const current = currentPlacement(app.sessionMeta(id));

    if (placement !== current) {
        const reason = await placementBlocker(app, id);

        if (reason !== undefined) {
            throw new HttpError(409, reason);
        }

        await requireDocker(app, placement);
    }

    await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(id)];

        if (meta?.bot?.main !== true) {
            throw new HttpError(409, "Om is not available.");
        }

        if (placement === currentPlacement(meta)) {
            delete meta.omPlacementRequest;
        } else {
            meta.omPlacementRequest = { placement };
        }
    }, context);

    return setupOmPlacement(app, id);
}

async function requireDocker(app: NadiApp, placement: SetupPlacement) {
    if (placement === "docker" && !(await app.computer.linuxEngineReachable())) {
        throw new HttpError(
            409,
            "Docker is not available. Start Docker with Linux containers and try again.",
        );
    }
}

function canonicalWorkspace(cwd: string): boolean {
    try {
        return relative(cwd, hostRealpath(cwd)) === "" && lstatSync(cwd).isDirectory();
    } catch {
        return false;
    }
}

/** Setup grants only the ordinary private-owner Host turn path, not operator Computer maintenance. */
export function setupHostDevelopment(app: NadiApp, id: ConversationId): boolean {
    const meta = app.sessionMeta(id);
    const bot = meta?.bot;
    const cwd = meta?.cwd;

    return (
        bot?.kind === "host" &&
        cwd !== undefined &&
        bot.setupPlacement?.hostCwd === cwd &&
        bot.workspacePath === cwd &&
        app.cwdOf(id) === cwd &&
        canonicalWorkspace(cwd) &&
        app.onHost(id) &&
        privateOriginal(app, id)
    );
}

function savedComputerFolder(
    app: NadiApp,
    meta: SessionMeta,
    bot: BotProfile,
    cwd: string | undefined,
) {
    const computerCwd =
        bot.setupPlacement?.computerCwd ??
        (bot.kind === "computer" ? meta.cwd : `${COMPUTER_BOTS}/${bot.computerSlug ?? "om"}`);

    if (
        cwd !== meta.cwd ||
        !SOURCE.includes(computerCwd) ||
        !app.claims(computerCwd) ||
        (bot.kind === "computer" && meta.cwd !== computerCwd)
    ) {
        throw new HttpError(409, "Om's working folder does not match its saved placement.");
    }

    return computerCwd;
}

function moveSetupOriginal(
    app: NadiApp,
    meta: SessionMeta,
    agent: AgentState,
    placement: SetupPlacement,
    managedComputerReady = false,
) {
    const bot = meta.bot!;
    const computerCwd = savedComputerFolder(app, meta, bot, agent.cwd);
    const instructions = agent.instructions ?? "";

    if (placement === "host") {
        const folder = allocateSetupHostWorkspace(app, "om", bot.setupPlacement?.hostCwd);

        setPlacement(meta, agent, folder, {
            ...bot,
            kind: "host",
            workspacePath: folder,
            setupPlacement: { computerCwd, hostCwd: folder },
        });
        agent.instructions = instructions.endsWith(HOST_RULE_SUFFIX)
            ? instructions
            : instructions + HOST_RULE_SUFFIX;

        return;
    }

    const { workspacePath: _host, ...rest } = bot;
    const slug = bot.computerSlug ?? "om";
    const targetComputerCwd = managedComputerReady
        ? `${COMPUTER_WORKSPACES_BOTS}/${slug}`
        : inComputerWorkspaces(computerCwd)
          ? `${COMPUTER_BOTS}/${slug}`
          : computerCwd;

    if (!SOURCE.includes(targetComputerCwd) || !app.claims(targetComputerCwd)) {
        throw new HttpError(409, "Om's working folder does not match its saved placement.");
    }

    setPlacement(meta, agent, targetComputerCwd, {
        ...rest,
        kind: "computer",
        setupPlacement: { computerCwd: targetComputerCwd, hostCwd: bot.setupPlacement?.hostCwd },
    });

    if (instructions.endsWith(HOST_RULE_SUFFIX)) {
        agent.instructions = instructions.slice(0, -HOST_RULE_SUFFIX.length);
    }
}

async function applySetupPlacement(app: NadiApp, id: ConversationId, placement: SetupPlacement) {
    const reason = await placementBlocker(app, id, true);

    if (reason !== undefined) {
        throw new HttpError(409, reason);
    }

    await requireDocker(app, placement);
    const omSlug = app.sessionMeta(id)?.bot?.computerSlug ?? "om";
    const managedComputerReady =
        placement === "docker"
            ? await app.computer.managedWorkspaceReady(`${COMPUTER_WORKSPACES_BOTS}/${omSlug}`)
            : false;

    await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(id)];
        const agent = await tx.doc(AgentDoc, id);

        if (meta?.bot?.main !== true || meta.omPlacementRequest?.placement !== placement) {
            throw new HttpError(409, "Om's saved placement request changed.");
        }

        if (currentPlacement(meta) !== placement) {
            moveSetupOriginal(app, meta, agent, placement, managedComputerReady);
        }

        delete meta.omPlacementRequest;
    }, context);

    const moved = app.sessionMeta(id)?.bot;

    if (moved !== undefined) {
        const { syncStarterOmFolder } = await import("../bots/bot-packs.ts");

        syncStarterOmFolder(app, moved);
    }
}

/** Called once, with no request handler and before Durable resumes. A refusal leaves the server usable. */
export async function applyPendingOmPlacement(app: NadiApp, id: ConversationId | undefined) {
    const request = id === undefined ? undefined : app.sessionMeta(id)?.omPlacementRequest;

    if (id === undefined || request === undefined) {
        return;
    }

    try {
        await applySetupPlacement(app, id, request.placement);
    } catch (error) {
        const reason =
            error instanceof HttpError
                ? error.message
                : "Nadi could not apply Om's placement. Check the server and workspace before retrying.";

        await app.harness.commit(async (tx) => {
            const pending = (await tx.doc(SessionsDoc)).items[String(id)]?.omPlacementRequest;

            if (pending?.placement === request.placement) {
                pending.reason = reason;
            }
        }, context);

        app.ownerNotice("warning", reason);
    }
}
