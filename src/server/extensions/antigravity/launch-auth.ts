import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { AgentDoc, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type {
    AntigravityTurn,
    ApprovalAnswer,
    HostRemember,
    NadiHost,
} from "../../extension-runtime/host.ts";
import { CONVERSATION_ID } from "./steps.ts";
import { escalate } from "../../nadi/tools/origin-escalation.ts";
import type { BackgroundAuth, BackgroundTask } from "../../sessions/runs/background.ts";
import type { AntigravityRunBinding, AntigravityScope } from "../../storage/docs.ts";

export const ANTIGRAVITY_EXTENSION = "pocket-antigravity";

export type DelegatedAuto = {
    enabled: boolean;
    bots: string[];
    allowedFolders: string[];
    maxRunsPerRoot: number;
};

export const DEFAULT_DELEGATED_AUTO: DelegatedAuto = {
    enabled: true,
    bots: ["builder", "dev-coordinator"],
    allowedFolders: [],
    maxRunsPerRoot: 3,
};

function boundedList(value: unknown, valid: (item: string) => boolean): value is string[] {
    return (
        Array.isArray(value) &&
        value.length <= 32 &&
        value.every((item) => typeof item === "string" && valid(item))
    );
}

/** Invalid persisted policy fails closed; the same validator rejects invalid HTTP updates. */
export function delegatedPolicy(value: unknown): DelegatedAuto | undefined {
    if (!value || typeof value !== "object") {
        return undefined;
    }

    const { enabled, bots, allowedFolders, maxRunsPerRoot } = value as Partial<DelegatedAuto>;

    if (
        typeof enabled !== "boolean" ||
        !boundedList(bots, (id) => /^[\w-]{1,80}$/.test(id)) ||
        !boundedList(allowedFolders, validAbsoluteFolder) ||
        typeof maxRunsPerRoot !== "number" ||
        !Number.isInteger(maxRunsPerRoot) ||
        maxRunsPerRoot < 1 ||
        maxRunsPerRoot > 10
    ) {
        return undefined;
    }

    return {
        enabled,
        bots: [...new Set(bots)],
        allowedFolders: [...new Set(allowedFolders)],
        maxRunsPerRoot,
    };
}

function contains(root: string, folder: string): boolean {
    const path = relative(root, folder);

    return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

/** Only an explicit absolute target (or a retained one) can cross the workspace boundary. */
export async function folderIn(cwd: string, asked?: string, allowExternal = false) {
    const root = await realpath(cwd);
    const path = asked || ".";
    const folder = await realpath(resolve(root, path)).catch(() => undefined);

    if (!folder || !validAbsoluteFolder(folder)) {
        throw new Error("The folder must exist and have a valid Host path.");
    }

    const external = !contains(root, folder);

    if (external && !(allowExternal && isAbsolute(path))) {
        throw new Error("The folder must exist inside the session's folder.");
    }

    if (!(await stat(folder)).isDirectory()) {
        throw new Error(`${path} is not a folder.`);
    }

    return { folder, external };
}

const BOT_ID = /^[\w-]{1,80}$/;

export const MAX_HOST_FOLDERS = 32;
export type HostFolderGrant = Extract<HostRemember, { mode: string }>;

function validAbsoluteFolder(path: string) {
    return path.length <= 4096 && isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path);
}

export function hostFolderGrants(value: unknown): HostFolderGrant[] | undefined {
    if (!Array.isArray(value) || value.length > MAX_HOST_FOLDERS) {
        return undefined;
    }

    const valid = (row: unknown): row is HostFolderGrant => {
        const grant = row as Partial<HostFolderGrant> | null;

        return (
            (grant?.mode === "direct" || grant?.mode === "delegated") &&
            typeof grant.bot === "string" &&
            BOT_ID.test(grant.bot) &&
            typeof grant.folder === "string" &&
            validAbsoluteFolder(grant.folder)
        );
    };

    return value.every(valid)
        ? value.map(({ folder, bot, mode }) => ({ folder, bot, mode }))
        : undefined;
}

function rememberedAllowed(
    turn: AntigravityTurn,
    state: LaunchState,
    mode: HostFolderGrant["mode"],
) {
    const folders = (state.settings.hostFolders ?? [])
        .filter((grant) => grant.mode === mode && grant.bot === turn.botId)
        .map((grant) => grant.folder);

    return folderAllowed(folders, state.payload.run.folder);
}

export async function folderAllowed(allowedFolders: readonly string[], folder: string) {
    const roots = await Promise.all(
        allowedFolders.map((path) => realpath(path).catch(() => undefined)),
    );

    return roots.some(
        (root, index) => root === resolve(allowedFolders[index]!) && contains(root, folder),
    );
}

function boundedForDelegatedAuto(run: AntigravityRunBinding): boolean {
    const boundedTime = run.timeLimitMinutes > 0 && run.timeLimitMinutes <= 60;
    const boundedIdle =
        run.idleTimeoutMinutes !== undefined &&
        run.idleTimeoutMinutes > 0 &&
        run.idleTimeoutMinutes <= 60;

    return boundedTime || boundedIdle;
}

function delegatedEligible(turn: AntigravityTurn, { settings, payload }: LaunchState) {
    const policy = settings.delegatedAuto;

    return (
        turn.scope?.kind === "delegated" &&
        turn.mainRoot !== undefined &&
        !!turn.botId &&
        policy.enabled &&
        policy.bots.some((id) => id === turn.botId || id === turn.profileId) &&
        boundedForDelegatedAuto(payload.run)
    );
}

/**
 * What an owner-delegated Host launch card may offer to remember for future autonomous runs.
 * Groups, direct turns, disabled policy, out-of-range timeouts, and already-covered turns return undefined.
 */
export async function rememberCandidate(
    turn: AntigravityTurn,
    policy: DelegatedAuto,
    bound: LaunchPayload,
): Promise<HostRemember | undefined> {
    if (
        turn.scope?.kind !== "delegated" ||
        !turn.mainRoot ||
        !turn.botId ||
        !policy.enabled ||
        !boundedForDelegatedAuto(bound.run)
    ) {
        return undefined;
    }

    const botMatched = policy.bots.some((id) => id === turn.botId || id === turn.profileId);
    const covered = await folderAllowed(policy.allowedFolders, bound.run.folder);

    if (botMatched && covered) {
        return undefined;
    }

    const botId = botMatched ? undefined : (turn.profileId ?? turn.botId);

    if (botId !== undefined && (!BOT_ID.test(botId) || policy.bots.length >= 32)) {
        return undefined;
    }

    if (!covered && policy.allowedFolders.length >= 32) {
        return undefined;
    }

    return {
        folder: bound.run.folder,
        addFolder: !covered,
        ...(botId === undefined ? {} : { botId }),
    };
}

export async function rememberDelegatedPolicy(
    policy: DelegatedAuto,
    remember: Exclude<HostRemember, HostFolderGrant>,
) {
    if (!policy.enabled) {
        return undefined;
    }

    const covered = await folderAllowed(policy.allowedFolders, remember.folder);

    if (!covered && !remember.addFolder) {
        // Covering folder was removed after the card was shown: do not grant bot-only access.
        return undefined;
    }

    const bot = remember.botId;
    const bots =
        bot !== undefined && !policy.bots.includes(bot) ? [...policy.bots, bot] : policy.bots;
    const allowedFolders = covered
        ? policy.allowedFolders
        : [...policy.allowedFolders, remember.folder];

    return bots === policy.bots && allowedFolders === policy.allowedFolders
        ? undefined
        : delegatedPolicy({ ...policy, bots, allowedFolders });
}

/** Nadi background attempt IDs start at 0x1000000 (7 hex digits); legacy IDs used 6 hex digits. */
export const RUN_ID = /^[0-9a-f]{6,16}$/i;
const CONVERSATION_FILE = /^[0-9a-f]{6,16}(?:\.scoped)?\.conversation$/i;

/** The custom agent whose hooks deliver steering messages. */
export const STEER_AGENT = "pi-worker";

export function effectiveRunAgent(settings: { worker: boolean; agent: string }) {
    return settings.worker && (settings.agent === "" || settings.agent === STEER_AGENT)
        ? STEER_AGENT
        : settings.agent;
}

export function keptFileFor(dir: string, id: string, scoped = false) {
    return join(dir, `${id}${scoped ? ".scoped" : ""}.conversation`);
}

export function runInboxPath(inboxDir: string, scope: AntigravityRunBinding["scope"]) {
    if (scope === undefined) {
        return inboxDir;
    }

    const origin = scope.kind === "delegated" ? scope.receipt : scope.audience;

    return join(inboxDir, hash(JSON.stringify([scope.kind, scope.source, origin])));
}

type ResumeTarget = { conversation: string; folder?: string };

async function readResumeTarget(file: string): Promise<ResumeTarget | undefined> {
    const raw = (await readFile(file, "utf8").catch(() => "")).trim();
    const scoped = file.endsWith(".scoped.conversation");

    if (raw.startsWith("{")) {
        try {
            const { conversation, folder, scopeKind } = JSON.parse(raw);

            if (
                scopeKind !== (scoped ? "delegated" : "unscoped") ||
                typeof conversation !== "string" ||
                !CONVERSATION_ID.test(conversation)
            ) {
                return undefined;
            }

            return { conversation: conversation.toLowerCase(), folder };
        } catch {
            return undefined;
        }
    }

    if (scoped) {
        return undefined;
    }

    const conversation = raw.toLowerCase();

    if (!CONVERSATION_ID.test(conversation)) {
        return undefined;
    }

    const folder = await readFile(`${file}.folder`, "utf8").catch(
        (error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") {
                throw error;
            }

            return undefined;
        },
    );

    return { conversation, folder };
}

async function keptConversation(dir: string, resume: string) {
    const files = await readdir(dir).catch(() => [] as string[]);

    for (const name of files.filter((name) => CONVERSATION_FILE.test(name))) {
        const kept = await readResumeTarget(join(dir, name));

        if (kept?.conversation === resume) {
            return kept;
        }
    }

    return undefined;
}

export async function resolveResumeTarget(
    resume: string,
    dir: string,
    items: BackgroundTask[],
    conversationOfRun: (item: BackgroundTask) => Promise<string | undefined>,
    scoped: boolean,
): Promise<ResumeTarget | undefined> {
    if (resume === "") {
        return undefined;
    }

    const eligible = items.filter((item) => scoped || item.antigravity?.scope?.kind !== "group");

    if (RUN_ID.test(resume)) {
        const item = eligible.find((each) => each.id === resume);

        if (item !== undefined) {
            const uuid = await conversationOfRun(item);

            if (!uuid) {
                throw new Error(
                    `Antigravity run ${resume} has not printed a conversation id yet. Try again later.`,
                );
            }

            return { conversation: uuid, folder: item.antigravity?.folder };
        }

        if (!scoped) {
            const kept =
                (await readResumeTarget(keptFileFor(dir, resume))) ??
                (await readResumeTarget(keptFileFor(dir, resume, true)));

            if (kept !== undefined) {
                return kept;
            }
        }
    } else if (CONVERSATION_ID.test(resume)) {
        for (const item of eligible) {
            if ((await conversationOfRun(item)) === resume) {
                return { conversation: resume, folder: item.antigravity?.folder };
            }
        }

        if (!scoped) {
            const kept = await keptConversation(dir, resume);

            if (kept !== undefined) {
                return kept;
            }
        }

        throw new Error(
            `Conversation ${resume} does not belong to any Antigravity run in this session.`,
        );
    } else {
        throw new Error(
            "resume must be a run id of this session or a conversation UUID belonging to this work.",
        );
    }

    throw new Error(`There is no Antigravity run ${resume} in this session to resume.`);
}

function delegatedOwner(
    turn: AntigravityTurn,
    item: BackgroundTask,
    scope: Extract<AntigravityScope, { kind: "delegated" }>,
) {
    const recorded = item.antigravity?.scope;

    if (recorded?.kind === "group") {
        return false;
    }

    if (recorded && recorded.source !== scope.source) {
        return false;
    }

    const prior = recorded?.receipt ?? item.delegation;

    if (prior === scope.receipt) {
        return true;
    }

    if (!recorded?.requesterBot) {
        return !!prior && turn.legacyReceipts?.includes(prior) === true;
    }

    return (
        scope.requesterChat !== undefined &&
        scope.requesterChat === recorded.requesterChat &&
        scope.requesterBot === recorded.requesterBot
    );
}

export function ownsRun(turn: AntigravityTurn, item: BackgroundTask) {
    const { scope } = turn;
    const recorded = item.antigravity?.scope;

    if (scope === undefined) {
        return true;
    }

    if (scope.kind === "delegated") {
        return (
            !!turn.ownerId && item.requestedBy === turn.ownerId && delegatedOwner(turn, item, scope)
        );
    }

    return (
        recorded?.kind === "group" &&
        scope.source === recorded.source &&
        scope.groupId === recorded.groupId &&
        scope.audience === recorded.audience
    );
}

/** Use the room only for provenance and the card. Only the private anchor passes the background gate. */
export async function launchTurn(
    host: NadiHost,
    api: ToolExecutionApi,
    context: Context,
    action: string,
    disposed: () => boolean,
) {
    const source = api.conversationId;
    const decision = await host.turnCapability?.(source, api.taskId, "antigravity", action);
    const turn = decision?.antigravity;

    if (!decision?.allowed || !turn) {
        throw new Error(
            decision?.reason ?? "Antigravity needs a verified private owner or Group turn on Host.",
        );
    }

    const auth: BackgroundAuth = turn.scope?.kind === "group" ? {} : { taskId: api.taskId };

    await host.background.authorize(turn.execution, auth);

    await requireGrant(host, api, context, disposed);

    if (!host.onHost(source) || !host.onHost(turn.execution)) {
        throw new Error("Antigravity's Host placement changed while waiting.");
    }

    return { turn, auth };
}

async function requireGrant(
    host: NadiHost,
    api: ToolExecutionApi,
    context: Context,
    disposed: () => boolean,
) {
    const agent = await api.snapshot(AgentDoc, api.conversationId, context);
    const allowed = await host.toolsAllowed(api.conversationId, context);
    const tools = agent?.tools;
    const permits =
        tools === undefined ||
        (Array.isArray(tools)
            ? tools.includes("antigravity")
            : !tools.remove.includes("antigravity"));
    const extensions = agent?.extensions;
    const enabled = Array.isArray(extensions)
        ? extensions.includes(ANTIGRAVITY_EXTENSION)
        : !(
              extensions &&
              "remove" in extensions &&
              extensions.remove?.includes(ANTIGRAVITY_EXTENSION)
          );

    context.abortSignal?.throwIfAborted();

    if (disposed() || !host.hasExtension(ANTIGRAVITY_EXTENSION) || !enabled) {
        throw new Error("Antigravity was turned off while waiting or preparing this call.");
    }

    if (!permits || !allowed("antigravity")) {
        throw new Error("antigravity was turned off for this session while waiting.");
    }

    if (!host.recheckToolEffect) {
        throw new Error(
            "Restart Nadi before launching Antigravity so it can check live tool permissions.",
        );
    }

    await host.recheckToolEffect("antigravity", api, context);
}

export type LaunchPayload = {
    operation: "start" | "resume" | "steer";
    run: AntigravityRunBinding;
    conversation?: string;
    id?: string;
    text: string;
};

type LaunchState = {
    payload: LaunchPayload;
    settings: { hostFolders?: readonly HostFolderGrant[]; delegatedAuto: DelegatedAuto };
    guardCwd: string;
    external?: boolean;
    command?: string;
};
type Guard = { action: "allow" | "ask"; label: string };

async function judge(host: NadiHost, state: LaunchState): Promise<Guard> {
    if (!host.hasExtension("pocket-guard")) {
        return { action: "allow", label: "Lancet Guard: off" };
    }

    const { command, guardCwd, payload } = state;
    // Judge the shell launcher as a command, and the task text as Antigravity input.
    const judgements = await Promise.all([
        command === undefined
            ? undefined
            : host.guard.judge("background", { action: "start", command }, guardCwd),
        host.guard.judge(
            "antigravity",
            {
                action: payload.operation,
                id: payload.id,
                folder: payload.run.folder,
                message: payload.text,
            },
            guardCwd,
        ),
    ]);
    const decisions = judgements.flatMap((each) => (each ? [each.decision] : []));
    const block = decisions.find((each) => each.action === "block");

    if (block) {
        throw new Error(`Lancet Guard blocked this ${payload.operation}: ${block.reason}.`);
    }

    const ask = decisions.filter((each) => each.action === "ask");
    const notes = (ask.length ? ask : decisions)
        .map((each) => each.reason)
        .filter(Boolean)
        .join("; ");

    return {
        action: ask.length ? "ask" : "allow",
        label: `Lancet Guard: ${notes || "no objection"}`,
    };
}

export function hash(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

function binding(
    turn: AntigravityTurn,
    { payload, settings, guardCwd, command, external }: LaunchState,
) {
    const { text, ...target } = payload;
    const { delegatedAuto: _delegated, hostFolders: _folders, ...launchSettings } = settings;

    return hash(
        JSON.stringify({
            turn: { ...turn, legacyReceipts: undefined },
            target,
            settings: launchSettings,
            guardCwd,
            command,
            external: external || undefined,
            textHash: hash(text),
        }),
    );
}

function formatMinutes(value: number | undefined, fallback = "default"): string {
    if (value === undefined) {
        return fallback;
    }

    return value > 0 ? `${value}m` : "none";
}

function subject({ operation, run, conversation, id, text }: LaunchPayload, bot?: string): string {
    const {
        folder,
        binary,
        mode,
        sandbox,
        model,
        effort,
        agent,
        autoCompact,
        timeLimitMinutes,
        idleTimeoutMinutes,
    } = run;

    return [
        `Operation: ${operation}`,
        `Folder: ${folder}`,
        ...(bot === undefined ? [] : [`Bot: ${bot}`]),
        ...(id === undefined ? [] : [`Run: ${id}`]),
        ...(conversation === undefined ? [] : [`Conversation: ${conversation}`]),
        `Mode: ${mode} · Sandbox: ${sandbox ? "on" : "off"} · Timeout: ${formatMinutes(timeLimitMinutes, "none")} · Idle watchdog: ${formatMinutes(idleTimeoutMinutes)}`,
        `Model: ${model || "default"} · Effort: ${effort || "default"} · Agent: ${agent || "default"}`,
        `Auto-compact: ${autoCompact || "default"} · Binary: ${binary}`,
        "",
        text,
    ].join("\n");
}

type LaunchOptions = {
    host: NadiHost;
    api: ToolExecutionApi;
    context: Context;
    key: string;
    turn: AntigravityTurn;
    state: LaunchState;
    askDirect: boolean;
    refresh: () => Promise<{ turn: AntigravityTurn; state: LaunchState }>;
};

async function mayRunWithoutCard({ turn, state, askDirect }: LaunchOptions) {
    if (turn.scope === undefined) {
        return state.external ? rememberedAllowed(turn, state, "direct") : !askDirect;
    }

    return (
        delegatedEligible(turn, state) &&
        ((await folderAllowed(
            state.settings.delegatedAuto.allowedFolders,
            state.payload.run.folder,
        )) ||
            (state.external === true && (await rememberedAllowed(turn, state, "delegated"))))
    );
}

function canRememberDelegated({ host, turn, state, key }: LaunchOptions) {
    return (
        delegatedEligible(turn, state) &&
        host.antigravityBudget?.(turn, key, state.settings.delegatedAuto.maxRunsPerRoot, true).then(
            () => true,
            () => false,
        )
    );
}

async function rememberOffer(options: LaunchOptions): Promise<HostRemember | undefined> {
    const { turn, state } = options;

    if (!state.external) {
        return rememberCandidate(turn, state.settings.delegatedAuto, state.payload);
    }

    const bot = turn.botId;
    const mode = turn.scope === undefined ? "direct" : "delegated";

    if (
        bot &&
        BOT_ID.test(bot) &&
        (state.settings.hostFolders?.length ?? 0) < MAX_HOST_FOLDERS &&
        (mode === "direct" || (await canRememberDelegated(options)))
    ) {
        return { bot, mode, folder: state.payload.run.folder };
    }

    return undefined;
}

async function prepareLaunchApproval(options: LaunchOptions, digest: string, guard: Guard) {
    const { api, context, state } = options;
    const previous = await api.memo<string>("antigravity.launch.binding", context);
    const changed = previous !== undefined && previous !== digest;
    const memoKey = `antigravity.approval.${digest}.${hash(guard.label)}`;
    const priorAnswer = await api.memo<ApprovalAnswer>(memoKey, context);
    const ask =
        priorAnswer !== undefined ||
        changed ||
        guard.action === "ask" ||
        !(await mayRunWithoutCard(options));

    if (!ask) {
        return { answer: undefined, candidate: undefined };
    }

    // Freeze the displayed option before asking, so a replay cannot remember a different grant.
    const offer = !changed && !priorAnswer ? await rememberOffer(options) : undefined;
    const frozen = await api.memo(`${memoKey}.offer`, offer ?? null, context);
    const candidate = frozen && (!state.external || "mode" in frozen) ? frozen : undefined;
    const answer = priorAnswer ?? (await approve(options, guard, memoKey, candidate));

    return { answer, candidate };
}

/** One payload-bound card and one last-mile check shared by start, resume and steer. */
export async function authorizeLaunch(options: LaunchOptions) {
    const { host, api, context, key, turn, state, refresh } = options;
    const digest = binding(turn, state);
    const guard = await judge(host, state);
    const { answer, candidate } = await prepareLaunchApproval(options, digest, guard);

    if (answer?.allow === false) {
        return { deniedBy: answer.by } as const;
    }

    await api.memo("antigravity.launch.binding", digest, context);

    const recheck = async (persistDelegated = false) => {
        const latest = await refresh();
        const now = await judge(host, latest.state);

        if (
            binding(latest.turn, latest.state) !== digest ||
            (now.action === "ask" && (!answer?.allow || now.label !== guard.label))
        ) {
            throw new Error(
                "Antigravity authority, settings, folder, target, or Guard decision changed while preparing this call. Try again.",
            );
        }

        if (!answer && turn.scope !== undefined) {
            if (!(await mayRunWithoutCard({ ...options, ...latest })) || !host.antigravityBudget) {
                throw new Error("Antigravity's autonomous Host policy changed. Try again.");
            }

            await host.antigravityBudget(
                latest.turn,
                key,
                latest.state.settings.delegatedAuto.maxRunsPerRoot,
            );
        }

        // The effect's destination cannot change across recovery, even with a second approval on this call.
        if ((await api.memo("antigravity.launch.effect", digest, context)) !== digest) {
            throw new Error(
                "This call already prepared another Antigravity effect. Use a new call.",
            );
        }

        await checkFinalLaunch(options, digest, answer, persistDelegated);
        context.abortSignal?.throwIfAborted();
    };

    const remember =
        answer?.allow === true && answer.values?.remember === "1" ? candidate : undefined;

    return { recheck, approved: answer?.allow === true, remember } as const;
}

async function checkFinalLaunch(
    options: LaunchOptions,
    digest: string,
    answer: ApprovalAnswer | undefined,
    persistDelegated: boolean,
) {
    const final = await options.refresh();

    if (binding(final.turn, final.state) !== digest) {
        throw new Error("Antigravity's launch binding changed before execution. Try again.");
    }

    if (!answer && final.state.external && !(await mayRunWithoutCard({ ...options, ...final }))) {
        throw new Error("Antigravity's remembered Host permission was revoked. Try again.");
    }

    if (persistDelegated && !(await canRememberDelegated({ ...options, ...final }))) {
        throw new Error(
            "Antigravity's delegated Host grant changed before it could be remembered.",
        );
    }
}

async function approve(
    { host, api, context, state, turn }: LaunchOptions,
    guard: Guard,
    memoKey: string,
    hostRemember?: HostRemember,
) {
    const display = turn.approvalRoute?.chat;

    return escalate(host, api, context, {
        id: `${api.taskId}:${api.callId}:${hash(memoKey).slice(0, 16)}`,
        memoKey,
        // Display only (`origin-escalation.ts`): the owner chat at the verified root of this hand-off.
        route:
            display === undefined
                ? undefined
                : { execution: api.conversationId, provenance: "delegated", display },
        card: {
            tool: "antigravity",
            ownerOnly: true,
            ...(state.external || turn.scope !== undefined ? { hostLaunch: true as const } : {}),
            ...(hostRemember === undefined ? {} : { hostRemember }),
            subject: subject(state.payload, turn.approvalRoute?.bot),
            reason: guard.label,
        },
        expires: false,
    });
}
