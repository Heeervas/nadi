import { createRequire } from "node:module";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
    AgentDoc,
    type ConversationId,
    hook,
    ProviderDoc,
    type Registry,
    ToolTask,
} from "@earendil-works/pi-durable";
import { CodingTools, createCodingTools } from "@earendil-works/pi-durable/tools";
import type { EssentialsMonitor } from "../nadi/essentials.ts";
import { describe } from "./errors.ts";
import { type ApprovalRequest, Approvals } from "../extension-runtime/host.ts";
import { judgeLiveDatabase } from "../access/lancet.ts";
import { enforceGuardJudgement } from "../extensions/guard.ts";
import { samskaraNeedsRevalidation, samskaraOptedOut } from "../nadi/context/samskara-context.ts";
import type { ComputerOptions } from "../nadi/computer/computer.ts";
import { MCP_FILE } from "../nadi/mcp/config.ts";
import { McpManager } from "../nadi/mcp/manager.ts";
import { CacheKeeper } from "../models/providers/cache-keeper.ts";
import { AccessUploads } from "./access-uploads.ts";
import { SessionActivity } from "./session-activity.ts";
import { SessionHello } from "./session-hello.ts";
import { SessionProjections } from "./session-projections.ts";
import { DocumentPublisher } from "./document-publisher.ts";
import type { ClientConnections } from "./client-connections.ts";
import type { SettingsService } from "./settings-service.ts";
import type { NadiApp } from "../app.ts";

const context = BACKGROUND_CONTEXT;

/** How other devices reach this server, as reported by the launcher (`bin/nadi.js`). */
export type AccessInfo = {
    mode: string;
    label: string;
    /** The address other devices should use, such as a tunnel's public https URL. */
    url?: string;
};

/** Whether an AgentDoc's extension filter permits `name` (mirrors Pi Durable's `selectExtensions`). */
function selectsExtensionName(
    extensions: readonly string[] | { remove?: readonly string[] } | undefined,
    name: string,
): boolean {
    if (extensions === undefined) {
        return true;
    }

    if (Array.isArray(extensions)) {
        return extensions.includes(name);
    }

    return !("remove" in extensions && extensions.remove?.includes(name));
}

/** Always-on fence for `pocket.sqlite` when `pocket-guard` is not active on the session's agent. */
export function liveDatabaseGuardHook(app: NadiApp) {
    return hook(ToolTask, {
        beforeTool: async (call, api, ctx) => {
            const agent = await api.snapshot(AgentDoc, api.conversationId, ctx);

            if (
                app.hasInstalledExtension("pocket-guard") &&
                selectsExtensionName(agent?.extensions, "pocket-guard")
            ) {
                return undefined;
            }

            const cwd = agent?.cwd ?? process.cwd();
            const judged = judgeLiveDatabase(
                call.name,
                call.arguments as Record<string, unknown>,
                cwd,
                app.dataDir,
            );

            if (judged === undefined) {
                return undefined;
            }

            return enforceGuardJudgement(
                {
                    approvals: app.approvals,
                    botOf: (id) => app.bots.of(id),
                    toolsAllowed: (id, toolCtx) => app.toolPolicies.allows(id, toolCtx),
                    isVerifiedOwnerWork: (id, taskId) => app.isVerifiedOwnerWork(id, taskId),
                    notice: () => undefined,
                },
                call,
                api,
                ctx,
                judged,
            );
        },
    });
}

/** How long the server waits, when it stops, for extension modules' cleanups that wait. */
export const CLEANUP_LIMIT_MS = 3000;
/** How often agent files are looked at again (`Bots.syncAgentFiles`). */
export const AGENT_FILES_MS = 10_000;

export interface OpenOptions {
    dataDir: string;
    defaultCwd: string;
    supervised: boolean;
    log?: (line: string) => void;
    shutdownPending?: () => boolean;
    /** Tests register scripted providers here. */
    configureModels?: (models: ModelRuntime) => void;
    /** The clock durable work runs by, such as scheduled messages. Tests move it ahead. */
    now?: () => number;
    /** The browser to run for the Browser panel and tool; null for none. Undefined finds one on this machine. */
    browser?: string | null;
    /** The home folder, whose `.agents/skills/` every session has. Undefined is Pi's: `$HOME`. Tests use their own. */
    home?: string;
    /** Create the main bot when there is none (default true; tests that do not test bots leave it out). */
    mainBot?: boolean;
    /** An operator-only startup window for moving the main bot's original session to Host. */
    hostCutoverUntil?: string;
    /** Override the `web/` directory scanned for `webBuild` (tests only; defaults to `WEB`). */
    webDir?: string;
}

/** How long Nadi's shared computer may sit idle before it stops (NADI_COMPUTER_IDLE_MINUTES; 0 never stops it). */
export function idleMinutes(): number {
    const minutes = Number(
        process.env.NADI_COMPUTER_IDLE_MINUTES ?? process.env.NOID_COMPUTER_IDLE_MINUTES ?? 15,
    );

    return minutes > 0 ? minutes : Number.POSITIVE_INFINITY;
}

// Keep the computer override separate from the public service configuration.
// Opt-in suites use it to run two app instances against their own Docker fixture.
export type NadiOpenOptions = OpenOptions & {
    /** Engine, image and lifecycle claim directory for the isolated computer. */
    computer?: ComputerOptions;
    /** Tests with a scripted provider use no live Essentials probes unless they supply a fixture. */
    essentials?: EssentialsMonitor;
    /** Internal opt-out for tests checking disabled mode; production enables group Ask and Secret cards by default. */
    allowGroupCards?: boolean;
};

/**
 * Pi Durable's coding tools, whose `read` shrinks and converts images with Photon, in a worker thread that exits when
 * idle (pi-pocket 0adf63d3). Without Photon's WebAssembly, `read` sends only images that fit the model's limits as
 * they are.
 */
export async function codingTools(log: (line: string) => void) {
    try {
        const node = import.meta.resolve("@earendil-works/pi-durable/images/node");

        // Where Pi Durable loads it from, so a missing package shows now and not on the first image.
        createRequire(node).resolve("@silvia-odwyer/photon/photon_rs_bg.wasm");
        // Imported here, not at the top: the module loads Photon as it loads, and without it the server must still
        // start.
        const { createNodePhotonImages } = await import("@earendil-works/pi-durable/images/node");

        return createCodingTools({ images: await createNodePhotonImages() });
    } catch (error) {
        log(`read cannot shrink images, Photon is missing: ${describe(error)}`);

        return CodingTools;
    }
}

/** The conversation in a run now whose model requests go under provider session `sessionId`, for the cache keeper. */
async function conversationOfSession(app: NadiApp, sessionId: string): Promise<number | undefined> {
    for (const id of app.busyConversations()) {
        const mine = await app.harness.snapshot(ProviderDoc, id, context).catch(() => undefined);

        if (mine?.sessionId === sessionId) {
            return Number(id);
        }
    }

    return undefined;
}

export function createCacheKeeper(app: NadiApp, isBusy: (id: ConversationId) => boolean) {
    return new CacheKeeper({
        log: (line) => app.log(line),
        conversationOf: (sessionId) => conversationOfSession(app, sessionId),
        isRunning: (conversationId) => isBusy(conversationId as ConversationId),
        accountFor: (conversationId) => {
            const id = conversationId as ConversationId;

            if (app.isEvalConversation(id)) {
                return undefined;
            }

            const payer = app.spend.payer(id);

            return {
                check: () => {
                    const person = app.config.userById(payer);

                    if (
                        person === undefined ||
                        !isBusy(id) ||
                        samskaraOptedOut(app, id) ||
                        samskaraNeedsRevalidation(app, id)
                    ) {
                        return false;
                    }

                    try {
                        app.spend.check(person, id);

                        return true;
                    } catch {
                        return false;
                    }
                },
                recordUsage: (message) => app.spend.recordModelUsage(id, payer, message),
            };
        },
    });
}

export function createAppApprovals(
    app: NadiApp,
    checkGroupCard: (request: ApprovalRequest) => void,
) {
    return new Approvals(
        (id) => app.attribution.requesterOf(id),
        (request) => {
            if (app.sessionMeta(request.conversationId)?.program) {
                throw new Error("An observation cannot ask for approval.");
            }

            checkGroupCard(request);
        },
    );
}

export function createAppMcp(app: NadiApp, registry: () => Registry) {
    return new McpManager({
        harness: () => app.harness,
        registry,
        enabled: () => app.config.extensionChoice(MCP_FILE) !== false,
        codemodeEnabled: () => app.registeredTools().some(({ tool }) => tool.name === "codemode"),
        onCatalogChanged: (tx) => app.toolPolicies.syncMcpCatalog(tx),
        toolsAllowed: (id, ctx) => app.toolPolicies.allows(id, ctx),
        approvals: app.approvals,
    });
}

/** The projections and the single publisher that updates them share one set of live views. */
export function createSessionViews(
    app: NadiApp,
    connections: ClientConnections,
    settings: SettingsService,
    closing: () => boolean,
) {
    const accessUploads: AccessUploads = new AccessUploads(app, {
        connections,
        agents: () => activity.agents,
        pendingProfile: (id) => projections.pendingProfile(id),
    });
    const activity: SessionActivity = new SessionActivity(app, {
        connections,
        access: accessUploads,
        pendingProfile: (id) => projections.pendingProfile(id),
        scheduleSessions: () => hello.scheduleSessions(),
    });
    const projections: SessionProjections = new SessionProjections(app, {
        connections,
        activity,
        access: accessUploads,
        closing,
        scheduleSessions: () => hello.scheduleSessions(),
    });
    const hello: SessionHello = new SessionHello(app, {
        activity,
        access: accessUploads,
        projections,
        settings,
        closing,
    });
    const publisher = new DocumentPublisher(app, {
        activity,
        projections,
        accessUploads,
        connections,
        hello,
    });

    return { accessUploads, activity, projections, hello, publisher };
}
