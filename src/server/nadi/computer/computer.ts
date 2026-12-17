/**
 * Nadi's shared computer: one Docker container where computer bots work in their own workspaces,
 * sharing `shared/`, installed tools, and one browser. Pi's tools reach it through pi-env's daemon inside
 * the container, over `docker exec -i` (spikes/RESULTS.md): the container is started when a tool first needs it and
 * stopped after a while with nothing to do. Its home is a named volume, so files and logins outlive the container, and
 * so is Homebrew's prefix (/home/linuxbrew, the only one its bottles install into), so formulae outlive it too.
 */
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
    err,
    ExecutionError,
    type ExecutionEnv,
    FileError,
    toError,
} from "@earendil-works/pi-durable/env";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import {
    arr,
    bool,
    compile,
    int,
    lit,
    nullable,
    num,
    obj,
    type Static,
    str,
    union,
} from "@earendil-works/pi-schema";
import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants as fsConstants, lstatSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { APP_ROOT, type ConfigStore } from "../../runtime/config.ts";
import { HttpError } from "../../runtime/errors.ts";
import { canonicalHostPath } from "../../runtime/paths.ts";
import type { ComputerProbeTarget } from "../essentials.ts";
import { claimComputer, needsAttention } from "./computer-claim.ts";
import {
    type BindEdit,
    type BindMount,
    type BindPaths,
    type BindSettings,
    type ComputerBind,
    BINDS_UNAVAILABLE,
    bindDigest,
    bindEngineSettings,
    bindKey,
    confirmWritable,
    ensureManagedWorkspacesDir,
    folderScanLimit,
    isRetiredWorkspaceTarget,
    localBindEngine,
    MANAGED_WORKSPACE_TARGET,
    managedWorkspaceEngine,
    matchesManagedSource,
    mountedBinds,
    RETIRED_WORKSPACE_TARGET,
    validateBinds,
    validateManagedWorkspaceBind,
    volumeArgs,
    existingBindArgs,
} from "./computer-binds.ts";
import {
    ComputerImages,
    enginePlatform,
    IMAGE_ID,
    planImage,
    requireBuildSpace,
    type BuildStage,
    type ManagedImage,
} from "./computer-image.ts";
import { EMPTY_PACKAGES, type ImagePackages, type PackageDraft } from "./computer-packages.ts";
import { IMPORT_WORKSPACE } from "./computer-workspace-import.ts";
import {
    camofoxWriterGone,
    ComputerPreflight,
    COMPUTER_RESTRICTIONS,
    configuredComputerZone,
    ImagePreparationAttention,
    restoredDesktopArgs,
    trustedExec,
} from "./computer-preflight.ts";

/** The computer's home volume and its separate, Host-backed workspace root. */
export const COMPUTER_HOME = "/home/nadi";
const LEGACY_COMPUTER_HOME = "/home/noid";
const DEFAULT_COMPUTER = "nadi-computer";
const LEGACY_COMPUTER = "noid-computer";

export const COMPUTER_BOTS = `${COMPUTER_HOME}/bots`;
export const COMPUTER_WORKSPACES = MANAGED_WORKSPACE_TARGET;
export const COMPUTER_WORKSPACES_BOTS = `${COMPUTER_WORKSPACES}/bots`;
export const COMPUTER_SHARED = `${COMPUTER_WORKSPACES}/shared`;
export const RETIRED_COMPUTER_WORKSPACES = RETIRED_WORKSPACE_TARGET;
export const LEGACY_COMPUTER_SHARED = `${LEGACY_COMPUTER_HOME}/shared`;
export const COMPUTER_LOCAL_SHARED = `${COMPUTER_HOME}/shared`;
const SHARED_IMPORT_WAIT_MS = 5000;

/** Host source for the managed bind mounted at COMPUTER_WORKSPACES (`/nadi`). */
export function hostWorkspacesDir(
    home: string,
    platform: NodeJS.Platform = process.platform,
): string {
    return (platform === "win32" ? win32 : posix).join(home, "Nadi", "computer");
}

// Stable execution/policy identity, not an installed name or a path.
export const COMPUTER_ENV_ID = "noid:computer";

/** Homebrew's prefix on Linux, outside the home: a volume of its own. */
const BREW_HOME = "/home/linuxbrew";

const APP_WATCHDOG_MS = 120_000;
const APP_STATUS_MS = 10_000;
const APP_FIRST_PORT = 12100;
const APP_LAST_PORT = 12109;
const APP_PORT_COUNT = APP_LAST_PORT - APP_FIRST_PORT + 1;
const APP_RUNTIME = ["/usr/bin/python3", "-BI", "/opt/nadi/app-home/app_runtime.py"];
const APP_PORT = int({ minimum: APP_FIRST_PORT, maximum: APP_LAST_PORT });
const APP_SLOT = obj({
    port: APP_PORT,
    status: union([lit("open"), lit("closed")]),
    registered: bool(),
    enrolled: bool(),
    title: str(),
    project: nullable(str()),
    purpose: nullable(str()),
    lifecycle: nullable(str()),
    deadline: nullable(num()),
    dataPath: nullable(str()),
    routes: arr(str(), { maxItems: 24 }),
    internalUrl: str(),
});
const APP_STATUS = compile(
    obj({ ports: arr(APP_SLOT, { minItems: APP_PORT_COUNT, maxItems: APP_PORT_COUNT }) }),
);

export type ComputerAppSlot = Static<typeof APP_SLOT>;
export type ComputerAppsState =
    "unconfigured" | "stopped" | "detached" | "image-outdated" | "ready";
export type ComputerAppsSnapshot = {
    state: ComputerAppsState;
    appNetwork?: string;
    checkedAt: number;
    ports: ComputerAppSlot[];
};

export class ComputerAppError extends Error {
    readonly code: "invalid-port" | "unavailable" | "not-enrolled" | "failed";

    constructor(code: ComputerAppError["code"], message: string) {
        super(message);
        this.code = code;
    }
}

export const isComputerAppPort = compile(APP_PORT).check;

function appInternalUrl(port: number): string {
    return `http://nadi-computer:${port}/`;
}

function emptyAppSlots(): ComputerAppSlot[] {
    return Array.from({ length: APP_PORT_COUNT }, (_, index) => {
        const port = APP_FIRST_PORT + index;

        return {
            port,
            status: "closed",
            registered: false,
            enrolled: false,
            title: `Service on ${port}`,
            project: null,
            purpose: null,
            lifecycle: null,
            deadline: null,
            dataPath: null,
            routes: [],
            internalUrl: appInternalUrl(port),
        };
    });
}

function readAppPorts(stdout: string): ComputerAppSlot[] {
    const result: unknown = JSON.parse(stdout);

    if (
        !APP_STATUS.check(result) ||
        !result.ports.every(
            ({ port, internalUrl }, index) =>
                port === APP_FIRST_PORT + index && internalUrl === appInternalUrl(port),
        )
    ) {
        throw new Error("The Computer returned invalid app status.");
    }

    return result.ports;
}

type WorkspaceImport = { key: string; slug: () => Promise<string | undefined> };
type WorkspaceNotice = (level: "info" | "warning", message: string) => void;

export type ComputerOptions = {
    /** The docker command, for example Docker Desktop's `docker.exe` from WSL (`NOID_DOCKER`). */
    docker?: string;
    /**
     * The Docker engine that runs the computer, when it is not this machine's (`NOID_DOCKER_HOST`): `ssh://me@box` puts
     * the computer on another machine, which keeps working while this one sleeps. Every docker command gets `-H`.
     */
    dockerHost?: string;
    /** Names of the container, its home volume, and its image. */
    container?: string;
    volume?: string;
    image?: string;
    /** A separate internal app bridge for a named Docker fixture. */
    appNetwork?: string;
    /** Stop the container after this long with no tool running and nothing asked of it. */
    idleMs?: number;
    /**
     * How long work left running in the background (a build, a coding agent CLI under nohup) keeps the computer up
     * after the last tool call: 4 hours unless given.
     */
    backgroundMs?: number;
    /** The clock and timers, for tests. */
    now?: () => number;
    /** Where the image is built from: the `computer/` folder. */
    buildContext?: string;
    lifecycleDir?: string;
    bindConfig?: BindPaths & { store: Pick<ConfigStore, "computerBinds" | "saveComputerBinds"> };
    packageConfig?: Pick<ConfigStore, "computerPackages" | "saveComputerPackages">;
    /** A simulated filesystem for a fake Docker engine. Ignored with real Docker. */
    buildSpace?: () => Promise<void>;
    probe?: (id: string) => Promise<boolean>;
    log?: (message: string) => void;
    workspaceNotice?: WorkspaceNotice;
    /** Configured Host bot workspaces used to enforce canonical non-overlap with `~/Nadi/computer`. */
    hostBotWorkspaces?: () => string[];
    /** Host UID override for tests checking native Linux UID 1000 eligibility before mount. */
    hostUid?: () => number | undefined;
    /** Host platform override for cross-OS unit tests (defaults to `process.platform`). */
    platform?: NodeJS.Platform;
    /** Managed workspace provisioner override for cross-OS unit tests simulating a foreign OS. */
    ensureManagedWorkspace?: () => string;
};

export type ComputerState = "missing" | "stopped" | "running";
type AppStatusRead = { id: string; result: Promise<ComputerAppsSnapshot>; expiresAt?: number };
type Maintenance = "restart" | "recreate" | "rebuild";
type Outcome = { state: "done" | "kept" | "failed"; message: string };
type MaintenancePermit = { allowed: () => boolean; saved?: BindSettings };
type Pending = {
    action: Maintenance;
    automatic: boolean;
    draft?: PackageDraft;
    prepared?: Selection;
    predecessor?: string;
    permit?: MaintenancePermit;
};
type ModelMaintenanceRequest =
    { waiting: Maintenance } | { operation: Maintenance } | { refused: string };

class DockerTimeout extends Error {}
/** Read-only pre-mutation engine check timed out (e.g. Docker Desktop still booting): never latches `#attention`. */
class PreMutationDockerTimeout extends Error {}
class ImagePreparationTimeout extends DockerTimeout {}

const DOCKER_TIMEOUT_HELP = "Docker didn't answer in time. Wait a minute before trying again.";
const MAINTENANCE_DONE = {
    restart: "The computer restarted.",
    recreate: "The computer was recreated. Its files are still there.",
    rebuild: "Ready — the rebuilt image is active.",
};

type Mount = BindMount & { Name?: string; Driver?: string };
type CreateBinds = { rows: ComputerBind[]; relabel: boolean; desktop: boolean };

const CONTAINER_LABEL = "nadi.computer";
const LEGACY_CONTAINER_LABEL = "noid.computer";
const BIND_LABEL = `${CONTAINER_LABEL}.binds`;

function relabelFailed(error: unknown): boolean {
    return /relabel|lsetxattr|setfilecon/i.test(toError(error).message);
}

function fileSharingDenied(error: unknown): boolean {
    return /mounts?\s+denied|not\s+shared\s+from|drive\s+has\s+not\s+been\s+shared|file\s*sharing\s+(?:has\s+been\s+)?(?:cancelled|canceled|denied|disabled)/i.test(
        toError(error).message,
    );
}

function fileSharingMessage(source: string): string {
    return `Docker Desktop File Sharing denied mounting ~/Nadi/computer (${source}) at ${COMPUTER_WORKSPACES}. Share your home folder (or ~/Nadi/computer) in Docker Desktop Settings → Resources → File Sharing, then try again.`;
}

/** The container identity, provenance and attachments, not its environment. */
type Found = {
    id: string;
    running: boolean;
    image: string;
    imageId: string;
    ours: boolean;
    legacy: boolean;
    legacyDefault?: true;
    replaces?: string;
    staged: boolean;
    operatorRestored: boolean;
    previousGood?: string;
    bindDigest?: string;
    camofox: boolean;
    mounts: Mount[];
    networks: string[];
};
type ComputerLook = { current?: Found; old?: Found; made?: Found };
type Selection = { id: string; managed: boolean };
type Prepared = { look: ComputerLook; selected?: Selection; revision?: number };
type CreateIdentity = {
    imageId?: string;
    replaces?: string;
    previous?: string;
    manifest?: string;
    imageReplacement: boolean;
    operatorRestored: boolean;
};

function sameLook(
    before: ComputerLook,
    after: ComputerLook,
    expectedManagedSource: string | undefined,
    platform: NodeJS.Platform,
): boolean {
    return (["current", "old", "made"] as const).every((key) => {
        const a = before[key];
        const b = after[key];

        return (
            a?.id === b?.id &&
            a?.imageId === b?.imageId &&
            a?.running === b?.running &&
            bindKey(mountedBinds(a?.mounts ?? [], expectedManagedSource, platform)) ===
                bindKey(mountedBinds(b?.mounts ?? [], expectedManagedSource, platform))
        );
    });
}

const INSPECT_FORMAT =
    '{"id":{{json .Id}},"state":{{json .State.Status}},"running":{{json .State.Running}},"image":{{json .Config.Image}},"imageId":{{json .Image}},"labels":{{json .Config.Labels}},"mounts":{{json .Mounts}},"networks":{{json .NetworkSettings.Networks}}}';
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const SAME_BIND_CONTAINER = "same-bind-container";

type ManagedEngine = Awaited<ReturnType<typeof managedWorkspaceEngine>>;
type BindEngine = Extract<ManagedEngine, { kind: "linux" }> | undefined;
type ActiveBinds = { name: string; id: string; rows: ComputerBind[] };

/** A live name-to-ID check is still needed for replacement by another server or Docker CLI. */
function bindInspectFormat(cached: ActiveBinds | undefined) {
    if (cached === undefined) {
        return INSPECT_FORMAT;
    }

    const running = 'and .State.Running (eq .State.Status "running")';
    const stopped =
        'and (not .State.Running) (or (eq .State.Status "created") (eq .State.Status "exited"))';
    const same = `and (eq .Id "${cached.id}") (or (${running}) (${stopped}))`;

    return `{{if ${same}}}${SAME_BIND_CONTAINER}{{else}}${INSPECT_FORMAT}{{end}}`;
}

function parsedContainer(out: string, name: string): Found {
    const row = JSON.parse(out) as {
        id: string;
        state: string;
        running: boolean;
        image: string;
        imageId: string;
        labels: Record<string, string> | null;
        mounts: Mount[] | null;
        networks?: Record<string, unknown> | null;
    };
    const labels = row.labels ?? {};
    const legacy = Object.hasOwn(labels, LEGACY_CONTAINER_LABEL);
    const prefix = legacy ? LEGACY_CONTAINER_LABEL : CONTAINER_LABEL;
    const previousGood = labels[`${prefix}.previous-good`];

    if (legacy && Object.hasOwn(labels, CONTAINER_LABEL)) {
        throw needsAttention(`Docker reported mixed Computer ownership labels for ${name}`);
    }

    if (
        !CONTAINER_ID.test(row.id) ||
        !IMAGE_ID.test(row.imageId) ||
        typeof row.image !== "string" ||
        !["created", "exited", "running"].includes(row.state) ||
        (row.state === "running") !== row.running ||
        (previousGood !== undefined && !IMAGE_ID.test(previousGood))
    ) {
        throw needsAttention(`Docker did not confirm a settled identity for ${name}`);
    }

    return {
        id: row.id,
        running: row.running,
        image: row.image,
        imageId: row.imageId,
        staged: labels[`${prefix}.staged`] === "1",
        previousGood,
        operatorRestored: labels[`${prefix}.operator-restored`] === "1",
        ours: labels[prefix] === "1",
        legacy,
        replaces: labels[`${prefix}.replaces`],
        bindDigest: labels[`${prefix}.binds`],
        camofox: !legacy && labels["nadi.computer.camofox"] === "1",
        mounts: row.mounts ?? [],
        networks: Object.keys(row.networks ?? {}),
    };
}

/** Docker's answer for a name nothing has. Anything else (a daemon that is down, or does not answer) is not "missing". */
const NOT_FOUND = /^(?:error(?: response from daemon)?:\s*)?no such (container|object)\b/i;

/**
 * The CPU time, in clock ticks, of each process on the computer that is not the computer's own (its init, start.sh,
 * display, desktop, session bus, browser, and the bridges Nadi runs there): one `pid ticks` line each.
 */
const WORK_SCRIPT = `
import os, sys
from pathlib import Path
managed = set()
app_home = "/opt/nadi/app-home"
if Path(app_home, "app_runtime.py").is_file():
    sys.path.insert(0, app_home)
    from runtime_services.watchdog import managed_pids
    managed = set(managed_pids())
own = {"tini", "Xvfb", "fluxbox", "dbus-daemon", "dbus-launch", "sleep", "pi-env", "chrome_crashpad"}
for pid in os.listdir("/proc"):
    if not pid.isdigit() or pid == str(os.getpid()) or int(pid) in managed:
        continue
    try:
        stat = open("/proc/" + pid + "/stat").read()
        command = open("/proc/" + pid + "/cmdline", "rb").read().decode(errors="replace")
    except OSError:
        continue
    name = stat[stat.index("(") + 1 : stat.rindex(")")]
    fields = stat[stat.rindex(")") + 2 :].split()
    if name in own or name.startswith("chrom") or "cdp-bridge.py" in command or "/opt/nadi/" in command:
        continue
    print(pid, int(fields[11]) + int(fields[12]))
`;
/** CPU time between two looks that says the background works: a second, at Linux's 100 ticks a second. */
const WORKING_TICKS = 100;

/** Runs a docker command, resolving with its output; a failure rejects with what docker said. */
export type Docker = (args: readonly string[], input?: NodeJS.ReadableStream) => Promise<string>;

function dockerBinding(options: ComputerOptions, fake?: Docker) {
    const binary = options.docker ?? process.env.NADI_DOCKER ?? process.env.NOID_DOCKER ?? "docker";
    const host = options.dockerHost ?? process.env.NADI_DOCKER_HOST ?? process.env.NOID_DOCKER_HOST;
    const hostArgs = host ? ["-H", host] : [];
    const run = fake ?? dockerCommand(binary);
    const docker: Docker = (args, input) => run([...hostArgs, ...args], input);

    return { binary, hostArgs, docker, spaceProbe: fake && options.buildSpace };
}

/** The docker command `args` run, past a leading `-H <host>` (`NOID_DOCKER_HOST`). */
export function dockerVerb(args: readonly string[]): string | undefined {
    return args[0] === "-H" || args[0] === "--host" ? args[2] : args[0];
}

/**
 * How long a docker command may take before it counts as hung, in ms: a stuck Docker Desktop or an `ssh://` host that
 * does not answer would otherwise hold the computer's one start, and every tool call behind it (rakazo 88737d37e).
 * A build has its own deadline, including when needed on first use.
 */
export function dockerLimit(args: readonly string[]): number | undefined {
    const verb = dockerVerb(args);

    if (verb === "build") {
        return 25 * 60_000;
    }

    if (verb === "version") {
        return 5000;
    }

    return verb === "create" || verb === "start" || verb === "stop" ? 120_000 : 60_000;
}

export function dockerCommand(binary: string, limitOf = dockerLimit): Docker {
    return (args, input) =>
        new Promise((resolve, reject) => {
            const child = spawn(binary, args, {
                windowsHide: true,
                stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
            });
            let output = "";
            let errors = "";
            const limit = limitOf(args);
            const timer =
                limit === undefined
                    ? undefined
                    : setTimeout(() => {
                          child.kill("SIGKILL");
                          reject(
                              new DockerTimeout(
                                  `${binary} ${dockerVerb(args)} did not answer in ${Math.round(limit / 1000)} s: is Docker running?`,
                              ),
                          );
                      }, limit);

            child.stdout!.setEncoding("utf8");
            child.stdout!.on("data", (chunk: string) => (output += chunk));
            child.stderr!.setEncoding("utf8");
            child.stderr!.on("data", (chunk: string) => (errors = (errors + chunk).slice(-4000)));
            child.on("error", (error) => {
                clearTimeout(timer);
                reject(new Error(`Could not run ${binary}: ${error.message}`));
            });
            child.on("close", (code) => {
                clearTimeout(timer);
                // Docker Desktop's Windows binary writes CRLF; nothing here wants the CR.
                const clean = (text: string) => text.replace(/\r/g, "").trim();

                if (code === 0) {
                    resolve(clean(output));
                } else {
                    reject(new Error(clean(errors) || `${binary} ${args[0]} failed (${code})`));
                }
            });

            if (input !== undefined && child.stdin !== null) {
                // Docker may stop reading (it failed, or never started): that is its error, reported on close, not a
                // broken pipe to throw from the stream.
                child.stdin.on("error", () => {});
                input.on("error", (error: Error) => {
                    child.kill();
                    reject(error);
                });
                input.pipe(child.stdin);
            }
        });
}

/** A folder as Nadi keeps it: absolute, `..` and `.` resolved, no slash at the end. */
export function normalFolder(cwd: string): string {
    const normal = posix.normalize(cwd.trim());

    return normal.length > 1 && normal.endsWith("/") ? normal.slice(0, -1) : normal;
}

/** Retired `/mnt/agents-workspaces` paths remain classified as Computer (never Host) and are refused. */
export function inRetiredComputerWorkspaces(cwd: string): boolean {
    const folder = normalFolder(cwd);

    return (
        cwd.trim().startsWith("/") &&
        (folder === RETIRED_COMPUTER_WORKSPACES ||
            folder.startsWith(`${RETIRED_COMPUTER_WORKSPACES}/`))
    );
}

export function retiredWorkspaceMessage(cwd: string): string {
    const folder = normalFolder(cwd);
    const rest = folder.slice(RETIRED_COMPUTER_WORKSPACES.length).replace(/^\/+/, "");
    const first = rest.split("/")[0] ?? "";
    const slug = first.replace(/-workspace$/, "");
    const suggested =
        slug && slug !== "shared" && /^[a-z0-9-]+$/.test(slug)
            ? `${COMPUTER_WORKSPACES_BOTS}/${slug}`
            : `${COMPUTER_WORKSPACES_BOTS}/<slug>`;

    return `${RETIRED_COMPUTER_WORKSPACES} was replaced by ${suggested}; repoint the workspace or start a fresh chat.`;
}

/** Both Computer roots stay remote even when a bind is unavailable. Resolve `..` before claiming a path. */
export function inComputerWorkspaces(folder: string): boolean {
    return folder === COMPUTER_WORKSPACES || folder.startsWith(`${COMPUTER_WORKSPACES}/`);
}

export function onComputer(cwd: string): boolean {
    const folder = normalFolder(cwd);

    return (
        cwd.trim().startsWith("/") &&
        (folder === COMPUTER_HOME ||
            folder.startsWith(`${COMPUTER_HOME}/`) ||
            folder === LEGACY_COMPUTER_HOME ||
            folder.startsWith(`${LEGACY_COMPUTER_HOME}/`) ||
            inComputerWorkspaces(folder) ||
            folder === RETIRED_COMPUTER_WORKSPACES ||
            folder.startsWith(`${RETIRED_COMPUTER_WORKSPACES}/`))
    );
}

/** Choose which existing identity to check, without probing unrelated names for an explicit fixture or install. */
export function computerIdentity(configured: string | undefined) {
    const named = configured ?? (process.env.NADI_COMPUTER ?? process.env.NOID_COMPUTER)?.trim();

    return {
        name: named || DEFAULT_COMPUTER,
        discoverLegacy: !named,
        requireLegacy: configured === undefined && named === LEGACY_COMPUTER,
    };
}

export class Computer {
    readonly container: string;
    readonly volume: string;
    /** The volume Homebrew installs into. */
    readonly brewVolume: string;
    readonly image: string;
    /** The old container's name while a new one replaces it. */
    readonly previous: string;
    readonly #candidate: string;
    readonly #appNetwork?: string;
    #appWatchDue = 0;
    #appStatus?: AppStatusRead;
    #checkingAppWatch = false;
    readonly #lifecycleDir?: string;
    readonly #probe?: (id: string) => Promise<boolean>;
    #tail = Promise.resolve();
    #updatePending: string | undefined;
    readonly #docker: Docker;
    readonly #binary: string;
    /** `-H <engine>` before every docker command, when the computer is on another machine. */
    readonly #hostArgs: string[];
    readonly #bindConfig: ComputerOptions["bindConfig"];
    // Read-only cache; reset when the inspected container ID changes or inspection fails.
    #bindEngineCache?: {
        routing: string;
        probe: Promise<ManagedEngine>;
        engine?: ManagedEngine;
        containerId?: string;
    };
    #bindEpoch = 0;
    #activeBinds?: ActiveBinds;
    #managedReadyCache?: {
        epoch: number;
        containerId: string;
        running: boolean;
        expected: string;
        at: number;
    };
    readonly #writableCache = new Map<string, number>();
    readonly #packageConfig: ComputerOptions["packageConfig"];
    readonly #images: ComputerImages;
    readonly #preflight: ComputerPreflight;
    readonly #explicitImage: boolean;
    readonly #containerdRoot =
        process.env.NADI_DOCKER_CONTAINERD_ROOT ?? process.env.NOID_DOCKER_CONTAINERD_ROOT;
    readonly #spaceProbe: ComputerOptions["buildSpace"];
    #initialized?: string;
    readonly #idleMs: number;
    readonly #now: () => number;
    readonly #buildContext: string;
    readonly #log: (message: string) => void;
    readonly #envs = new Map<string, ExecutionEnv>();
    /** Folders made on the computer (or being made) since this server started: each is made once, on first use. */
    readonly #made = new Map<string, Promise<void>>();
    #sharedImport?: Promise<void>;
    #sharedReady = false;
    readonly #workspaceNotice?: WorkspaceNotice;
    readonly #hostBotWorkspaces?: () => string[];
    readonly #hostUid: () => number | undefined;
    readonly #platform: NodeJS.Platform;
    readonly #ensureManagedWorkspace?: () => string;
    #lastActiveBindMounts: ComputerBind[] = [];
    #uidMismatchNoticed = false;
    #connection: Connection | undefined;
    #maintenance?: { action: Maintenance; result: Promise<Outcome> };
    #pending?: Pending;
    #waitingFor?: string;
    #preparing?: Promise<Selection | undefined>;
    #buildStage?: BuildStage;
    #checkingIdle = false;
    #autoPaused = false;
    #attention?: { message: string; preparationOnly: boolean };
    #closed = false;
    #outcome?: Outcome;
    readonly #uses = new Map<symbol, string>();
    desktopLease?: () => string | undefined;
    desktopProgramsOpen?: () => boolean;
    refreshDesktopPrograms?: (exec: (argv: string[]) => Promise<string>) => Promise<void>;
    watchedBrowser?: () => boolean;
    beforeStop?: (id: string) => Promise<void>;
    onEssentialsReady?: (target: ComputerProbeTarget) => void;
    onEssentialsInvalidated?: () => void;
    #stopFence = false;
    #camofoxImage: boolean | undefined;
    #starting: Promise<string> | undefined;
    #stopping: Promise<void> | undefined;
    /** Requests to the daemon now running, and when the last one ended (or the computer was last asked for). */
    #inFlight = 0;
    #lastActive: number;
    #holds = 0;
    /** When the last request to the daemon ended; never, since this server started, at 0. */
    #lastRequest = 0;
    #idleTimer: NodeJS.Timeout | undefined;
    readonly #backgroundMs: number;
    /** When this server started: work in the background counts from here when no request ran since. */
    readonly #since: number;
    /** The CPU time of the computer's work processes at the last look before an idle stop, and when that was. */
    #lastLook: { at: number; ticks: Map<string, number> } | undefined;
    /** False once a stop (or a look) found it not running, until something asks for it again: no idle polling meanwhile. */
    #mayBeRunning = true;
    readonly #legacyImages?: ComputerImages;
    readonly #selectedLegacyName: boolean;

    constructor(options: ComputerOptions = {}, docker?: Docker) {
        const binding = dockerBinding(options, docker);
        const identity = computerIdentity(options.container);

        this.#binary = binding.binary;
        this.#hostArgs = binding.hostArgs;
        this.#docker = binding.docker;
        this.#spaceProbe = binding.spaceProbe;
        this.container = identity.name;
        this.#selectedLegacyName = identity.requireLegacy;
        this.#platform = options.platform ?? process.platform;

        if (identity.discoverLegacy) {
            this.#legacyImages = new ComputerImages(LEGACY_COMPUTER, this.#docker, this.#platform);
        }

        this.#appNetwork =
            options.appNetwork ??
            (options.container === undefined
                ? process.env.NADI_COMPUTER_APP_NETWORK?.trim()
                : undefined);
        this.previous = `${this.container}-previous`;
        this.#candidate = `${this.container}-candidate`;
        this.#lifecycleDir = options.lifecycleDir;
        this.#probe = options.probe;
        this.#bindConfig = options.bindConfig;
        this.#packageConfig = options.packageConfig;
        this.#explicitImage = options.image !== undefined;
        this.#images = new ComputerImages(this.container, this.#docker, this.#platform);
        this.#preflight = new ComputerPreflight(this.container, this.#docker);
        this.volume = options.volume ?? `${this.container}-home`;
        this.brewVolume = `${this.container}-linuxbrew`;
        this.#buildContext = options.buildContext ?? join(APP_ROOT, "computer");
        this.image = options.image ?? "nadi-computer:unresolved";
        this.#idleMs = options.idleMs ?? 15 * 60_000;
        this.#now = options.now ?? Date.now;
        this.#log = options.log ?? (() => {});
        this.#workspaceNotice = options.workspaceNotice;
        this.#hostBotWorkspaces = options.hostBotWorkspaces;
        this.#hostUid = options.hostUid ?? (() => process.getuid?.());
        this.#ensureManagedWorkspace = options.ensureManagedWorkspace;
        this.#lastActiveBindMounts = [];
        this.#lastActive = this.#now();
        this.#backgroundMs = options.backgroundMs ?? 4 * 60 * 60_000;
        this.#since = this.#now();
    }

    get connection(): Connection {
        return (this.#connection ??= this.#connect());
    }

    #connect(): Connection {
        const connection = new Connection({
            command: async () => {
                const id = await this.start();

                return [this.#binary, ...this.#hostArgs, "exec", "-i", id, "/opt/pi-env/pi-env"];
            },
            onLog: (text) => this.#log(`pi-env: ${text.trim()}`),
        });

        this.#countRequests(connection);

        return connection;
    }

    /**
     * The environment for a folder on the computer. Every folder shares one id: one computer, one set of files. The
     * folder is made on its first use, so a new bot wakes nothing until it works.
     */
    env(cwd: string, workspaceImport?: WorkspaceImport): ExecutionEnv {
        const folder = normalFolder(cwd);
        const key = workspaceImport === undefined ? folder : `${folder}\0${workspaceImport.key}`;

        return this.#cachedEnv(key, () =>
            this.#environment(folder, () => this.#make(folder, workspaceImport)),
        );
    }

    /**
     * The environment of a task folder placed on the computer (`SessionMeta.placement`): it must already be there,
     * through an active bind or in the volume. Never made: a missing bind fails each call instead of leaving an empty
     * folder in its place.
     */
    existingEnv(cwd: string): ExecutionEnv {
        const folder = normalFolder(cwd);

        return this.#cachedEnv(`${folder}\0existing`, () =>
            this.#environment(folder, () => this.#checked(folder)),
        );
    }

    /** A folder's canonical path on the computer, checked without making anything. */
    async existingDirectory(cwd: string, ctx: Context = BACKGROUND_CONTEXT): Promise<string> {
        const folder = normalFolder(cwd);

        if (inRetiredComputerWorkspaces(folder)) {
            throw new HttpError(409, retiredWorkspaceMessage(folder));
        }

        return this.use("checking a Computer folder", async () => {
            const home = new RemoteExecutionEnv({
                connection: this.connection,
                id: COMPUTER_ENV_ID,
                cwd: COMPUTER_HOME,
            });
            const canonical = await home.canonicalPath(folder, ctx);
            const info = canonical.ok ? await home.fileInfo(canonical.value, ctx) : undefined;

            if (!canonical.ok || !info?.ok || info.value.kind !== "directory") {
                throw new HttpError(404, `${folder} is not an existing folder on the Computer.`);
            }

            return canonical.value;
        });
    }

    /** One probe at a time per folder, shared by the calls that wait on it; every later use probes again. */
    #checked(folder: string): Promise<void> {
        const key = `${folder}\0existing`;
        let checked = this.#made.get(key);

        if (checked === undefined) {
            const probe = this.existingDirectory(folder).then(() => undefined);

            // A bind can go away (or come back) at any time: only the probe in flight is shared.
            const settled = () => {
                if (this.#made.get(key) === probe) {
                    this.#made.delete(key);
                }
            };

            probe.then(settled, settled);
            this.#made.set(key, probe);
            checked = probe;
        }

        return checked;
    }

    #cachedEnv(key: string, create: () => ExecutionEnv): ExecutionEnv {
        let env = this.#envs.get(key);

        if (env === undefined) {
            env = create();
            this.#envs.set(key, env);
        }

        return env;
    }

    #environment(folder: string, prepare: () => Promise<void>): ExecutionEnv {
        const make = () =>
            new RemoteExecutionEnv({
                connection: this.connection,
                id: COMPUTER_ENV_ID,
                cwd: folder,
            });
        let remote = make();

        return new Proxy(remote, {
            get: (target, key) => {
                const value = Reflect.get(target, key, target) as unknown;

                if (typeof value !== "function") {
                    return value;
                }

                // Bound to the real environment: its private fields are not the proxy's.
                if (key === "cleanup") {
                    return (context: Context) => remote.cleanup(context);
                }

                return async (...args: unknown[]) => {
                    let release: (() => void) | undefined;

                    try {
                        release = this.hold("a tool call");
                        await prepare();
                    } catch (error) {
                        release?.();
                        // As every ExecutionEnv method: an expected failure is a result, not a throw.
                        const message = `Could not make ${folder} on the shared computer: ${toError(error).message}`;

                        return err(
                            key === "exec"
                                ? new ExecutionError("spawn_error", message)
                                : new FileError("unknown", message, folder),
                        );
                    }

                    try {
                        if (remote.connection !== this.connection) {
                            remote = make();
                        }

                        return await (value as (...a: unknown[]) => unknown).apply(remote, args);
                    } finally {
                        release();
                    }
                };
            },
        });
    }

    #make(folder: string, workspaceImport?: WorkspaceImport): Promise<void> {
        if (inRetiredComputerWorkspaces(folder)) {
            return Promise.reject(new HttpError(409, retiredWorkspaceMessage(folder)));
        }

        const key = workspaceImport === undefined ? folder : `${folder}\0${workspaceImport.key}`;
        let made = this.#made.get(key);

        if (made === undefined) {
            made = (async () => {
                if (inComputerWorkspaces(folder)) {
                    await this.#prepareWorkspace(folder, workspaceImport);
                    this.#sharedImport ??= this.#prepareShared();

                    return;
                }

                const home = new RemoteExecutionEnv({
                    connection: this.connection,
                    id: COMPUTER_ENV_ID,
                    cwd: COMPUTER_HOME,
                });
                const result = await home.createDir(
                    folder,
                    { recursive: true },
                    BACKGROUND_CONTEXT,
                );

                if (!result.ok) {
                    throw result.error;
                }

                this.#sharedImport ??= this.#prepareShared();
            })();
            // A failure (the computer could not start) is tried again on the next use.
            made.catch(() => this.#made.delete(key));
            this.#made.set(key, made);
        }

        return made;
    }

    get sharedFolder(): string {
        return this.#sharedReady ? COMPUTER_SHARED : COMPUTER_LOCAL_SHARED;
    }

    /**
     * The shared folder for a prompt. The prompt is rendered before any tool call has touched the Computer, so
     * a running Computer starts its import here, as `#make` does; a stopped one is never started by a prompt.
     * The wait is a few seconds at most.
     */
    async sharedFolderReady(): Promise<string> {
        if (this.#sharedImport === undefined && !this.#sharedReady) {
            if ((await this.state().catch(() => "missing")) === "running") {
                this.#sharedImport ??= this.#prepareShared();
            }
        }

        const importing = this.#sharedImport;

        if (importing !== undefined && !this.#sharedReady) {
            let timer: NodeJS.Timeout | undefined;
            const timeout = new Promise<void>((resolve) => {
                timer = setTimeout(resolve, SHARED_IMPORT_WAIT_MS);
                timer.unref();
            });

            await Promise.race([importing.catch(() => undefined), timeout]);
            clearTimeout(timer);
        }

        return this.sharedFolder;
    }

    async #prepareShared(): Promise<void> {
        if (!(await this.hasWorkspaceBind())) {
            this.#sharedImport = undefined;

            return;
        }

        // This is independent of preparing a bot session, including uploads in a legacy chat.
        this.#sharedReady = await this.use("importing the shared Computer folder", async () => {
            const id = await this.#workspaceContainer();

            return this.#importWorkspace(id, COMPUTER_SHARED, COMPUTER_LOCAL_SHARED);
        }).catch(() => false);

        if (!this.#sharedReady) {
            this.#workspaceNotice?.(
                "warning",
                `Could not import ${COMPUTER_SHARED}. Bots will use ${COMPUTER_LOCAL_SHARED}; originals were kept.`,
            );
        }
    }

    async #workspaceContainer(): Promise<string> {
        const id = await this.start();

        if (!(await this.hasWorkspaceBind(id))) {
            throw new Error(
                "The Computer does not have the writable ~/Nadi/computer (/nadi) workspace mount; use Settings → Computer → Recreate computer.",
            );
        }

        return id;
    }

    async writableWorkspace(folder: string): Promise<boolean> {
        if (inRetiredComputerWorkspaces(folder)) {
            return false;
        }

        const cached = this.#freshManagedReady();

        if (cached?.running) {
            const fast = await this.#probeWritableOnContainer(
                cached.containerId,
                cached.expected,
                folder,
            );

            if (fast) {
                return true;
            }

            // A failed fast probe may mean the container restarted externally: fall through once.
            this.#invalidateActiveBinds();
        }

        if (!(await this.hasWorkspaceBind())) {
            return false;
        }

        return this.use("checking a Computer workspace", async () => {
            const id = await this.#workspaceContainer();

            await this.#runWorkspace(id, folder, "", true);
            this.#rememberWritable(id, folder);

            return true;
        }).catch(() => false);
    }

    #freshManagedReady() {
        const cached = this.#managedReadyCache;

        if (
            cached === undefined ||
            cached.epoch !== this.#bindEpoch ||
            this.#now() - cached.at > 15_000
        ) {
            return undefined;
        }

        return cached;
    }

    #rememberWritable(containerId: string, folder: string): void {
        const now = this.#now();

        this.#writableCache.set(`${containerId}\0${folder}`, now);

        if (folder.startsWith(`${COMPUTER_WORKSPACES_BOTS}/`)) {
            this.#writableCache.set(`${containerId}\0${COMPUTER_WORKSPACES_BOTS}`, now);
        }
    }

    #hostSubdirWritable(expected: string, folder: string): boolean {
        if (this.#platform !== "linux" || !folder.startsWith(`${COMPUTER_WORKSPACES}/`)) {
            return false;
        }

        const hostPath = join(expected, folder.slice(COMPUTER_WORKSPACES.length + 1));

        try {
            const stat = lstatSync(hostPath);

            if (!stat.isDirectory()) {
                return false;
            }

            accessSync(hostPath, fsConstants.W_OK);

            return true;
        } catch (error) {
            return (error as NodeJS.ErrnoException).code === "ENOENT";
        }
    }

    async #probeWritableOnContainer(
        containerId: string,
        expected: string,
        folder: string,
    ): Promise<boolean> {
        const now = this.#now();
        const exact = this.#writableCache.get(`${containerId}\0${folder}`);

        if (exact !== undefined && now - exact <= 15_000) {
            return true;
        }

        if (folder.startsWith(`${COMPUTER_WORKSPACES_BOTS}/`)) {
            const parent = this.#writableCache.get(`${containerId}\0${COMPUTER_WORKSPACES_BOTS}`);

            if (
                parent !== undefined &&
                now - parent <= 15_000 &&
                this.#hostSubdirWritable(expected, folder)
            ) {
                this.#writableCache.set(`${containerId}\0${folder}`, now);

                return true;
            }
        }

        return this.use("checking a Computer workspace", async () => {
            await this.#runWorkspace(containerId, folder, "", true);
            this.#rememberWritable(containerId, folder);

            return true;
        }).catch(() => false);
    }

    async #prepareWorkspace(folder: string, workspaceImport?: WorkspaceImport): Promise<void> {
        if (inRetiredComputerWorkspaces(folder)) {
            throw new HttpError(409, retiredWorkspaceMessage(folder));
        }

        const id = await this.#workspaceContainer();

        if (folder !== COMPUTER_WORKSPACES) {
            const slug = await workspaceImport?.slug();
            const source =
                slug !== undefined && /^[a-z0-9-]+$/.test(slug) ? `${COMPUTER_BOTS}/${slug}` : "";

            await this.#importWorkspace(id, folder, source);
        }
    }

    #runWorkspace(id: string, folder: string, source: string, probe = false): Promise<string> {
        const extra = probe
            ? ["probe"]
            : folder === COMPUTER_SHARED
              ? ["--exclude-top=downloads"]
              : [];

        return this.#docker(
            trustedExec(id, [
                "/usr/bin/timeout",
                "--kill-after=3s",
                probe ? "5s" : "50s",
                "/usr/bin/python3",
                "-I",
                "-c",
                IMPORT_WORKSPACE,
                COMPUTER_WORKSPACES,
                folder.slice(COMPUTER_WORKSPACES.length + 1),
                source,
                ...extra,
            ]),
        );
    }

    async #importWorkspace(id: string, folder: string, source: string): Promise<boolean> {
        const out = await this.#runWorkspace(id, folder, source);

        if (out === "") {
            return true;
        }

        const { markerConflict, skippedConflicts, skippedExcluded } = JSON.parse(out);

        if (markerConflict === true) {
            if (folder !== COMPUTER_SHARED) {
                this.#workspaceNotice?.(
                    "warning",
                    `Did not import ${source} into ${folder}: its existing import marker is invalid or names another source. The marker and files were kept.`,
                );
            }

            return false;
        }

        this.#workspaceNotice?.(
            "info",
            `Copied ${source} to ${folder}. Skipped conflicts: ${skippedConflicts}; excluded: ${skippedExcluded}. Originals were kept.`,
        );

        return true;
    }

    async #inspectOutput(name: string, format: string): Promise<string | undefined> {
        try {
            return await this.#docker(["inspect", "--type", "container", "--format", format, name]);
        } catch (error) {
            if (NOT_FOUND.test(toError(error).message)) {
                return undefined;
            }

            throw error;
        }
    }

    /** A container by name, or undefined when there is none. A docker that cannot say throws. */
    async #inspect(name: string): Promise<Found | undefined> {
        const out = await this.#inspectOutput(name, INSPECT_FORMAT);

        return out === undefined ? undefined : parsedContainer(out, name);
    }

    #emitEssentialsReady(found: Pick<Found, "id" | "imageId">): void {
        this.onEssentialsReady?.({
            containerId: found.id,
            imageId: found.imageId,
            exec: (argv) => this.#docker(trustedExec(found.id, argv)),
        });
    }

    #invalidateActiveBinds(resetEngine = false) {
        this.#bindEpoch++;
        this.#activeBinds = undefined;
        this.#managedReadyCache = undefined;
        this.#writableCache.clear();

        if (resetEngine) {
            this.#bindEngineCache = undefined;
        }
    }

    async state(): Promise<ComputerState> {
        const found = await this.#currentContainer();

        if (found && !found.legacyDefault) {
            this.#check(this.container, found, true);
        }

        return found === undefined ? "missing" : found.running ? "running" : "stopped";
    }

    #isDesktopPlatform(): boolean {
        return this.#platform === "darwin" || this.#platform === "win32";
    }

    #expectedManagedSource(): string | undefined {
        const home = this.#bindConfig?.home;

        if (home === undefined) {
            return undefined;
        }

        if (this.#platform !== process.platform) {
            return hostWorkspacesDir(home, this.#platform);
        }

        return canonicalHostPath(hostWorkspacesDir(home));
    }

    #mountedBinds(mounts: readonly BindMount[]): ComputerBind[] {
        return mountedBinds(mounts, this.#expectedManagedSource(), this.#platform);
    }

    #provisionManagedWorkspacesDir(): string {
        if (this.#ensureManagedWorkspace !== undefined) {
            return this.#ensureManagedWorkspace();
        }

        return ensureManagedWorkspacesDir(
            this.#bindConfig!,
            this.#hostBotWorkspaces?.() ?? [],
            this.#platform === "win32" ? undefined : this.#hostUid(),
            this.#platform,
        );
    }

    #validateManagedBind(bind: ComputerBind): ComputerBind {
        if (this.#ensureManagedWorkspace !== undefined) {
            if (bind.target !== COMPUTER_WORKSPACES || bind.mode !== "rw") {
                throw new HttpError(
                    400,
                    `Managed Computer workspace must mount read-write at ${COMPUTER_WORKSPACES}.`,
                );
            }

            const canonical = this.#ensureManagedWorkspace();

            if (!matchesManagedSource(bind.source, canonical, this.#platform)) {
                throw new HttpError(
                    409,
                    "The managed Computer workspace source resolved to a different folder.",
                );
            }

            return { source: canonical, target: COMPUTER_WORKSPACES, mode: "rw" };
        }

        return validateManagedWorkspaceBind(
            bind,
            this.#bindConfig!,
            this.#hostBotWorkspaces?.() ?? [],
            this.#platform === "win32" ? undefined : this.#hostUid(),
            this.#platform,
        );
    }

    #desktopFileSharingError(
        binds: readonly ComputerBind[],
        error: unknown,
    ): HttpError | undefined {
        if (!this.#isDesktopPlatform() || !fileSharingDenied(error)) {
            return undefined;
        }

        const managed = binds.find((bind) => bind.target === COMPUTER_WORKSPACES);

        if (managed === undefined) {
            return undefined;
        }

        const message = fileSharingMessage(managed.source);

        this.#log(
            `Docker Desktop File Sharing refused ${COMPUTER_WORKSPACES}: ${toError(error).message}`,
        );
        this.#workspaceNotice?.("warning", message);

        return new HttpError(409, message);
    }

    #recordActiveBinds(found: Found | undefined): void {
        if (found?.ours === true && !found.legacy) {
            this.#lastActiveBindMounts = this.#mountedBinds(found.mounts);
        }
    }

    /** Last verified active bind mounts observed on the canonical container (sync read for gate checks). */
    lastActiveBindMounts(): readonly ComputerBind[] {
        return this.#lastActiveBindMounts;
    }

    /** Active verified bind mounts on this container on a local Docker engine (never saved drafts, never wakes Computer). */
    async activeBindMounts(container = this.container): Promise<ComputerBind[]> {
        for (let attempt = 0; attempt < 2; attempt++) {
            const pending = this.#managedEngine();
            const epoch = this.#bindEpoch;
            const engine = await pending;

            if (epoch !== this.#bindEpoch) {
                continue;
            }

            if (engine === undefined) {
                return [];
            }

            const observed = await this.#inspectActiveBinds(container).catch(() => undefined);

            if (epoch !== this.#bindEpoch) {
                continue;
            }

            if (!observed) {
                this.#invalidateActiveBinds(true);

                return [];
            }

            const probe = this.#bindEngineCache;

            if (
                engine.settings !== bindEngineSettings(engine.context) ||
                (probe?.containerId !== undefined && probe.containerId !== observed.id)
            ) {
                this.#invalidateActiveBinds(true);
                continue;
            }

            if (probe !== undefined) {
                probe.containerId = observed.id;
            }

            this.#activeBinds = observed;
            const expected = this.#expectedManagedSource();
            const rows =
                engine.kind === "desktop"
                    ? observed.rows.filter(
                          (row) =>
                              row.target === COMPUTER_WORKSPACES &&
                              row.mode === "rw" &&
                              expected !== undefined &&
                              matchesManagedSource(row.source, expected, this.#platform),
                      )
                    : observed.rows;

            return rows.map((row) => ({ ...row }));
        }

        return [];
    }

    async #inspectActiveBinds(name: string): Promise<ActiveBinds | undefined> {
        const cached = this.#activeBinds?.name === name ? this.#activeBinds : undefined;
        const out = await this.#inspectOutput(name, bindInspectFormat(cached));

        if (out === SAME_BIND_CONTAINER) {
            return cached;
        }

        const found = out === undefined ? undefined : parsedContainer(out, name);

        if (found?.ours === true) {
            const rows = this.#mountedBinds(found.mounts);

            if (name === this.container && !found.legacy) {
                this.#lastActiveBindMounts = rows;
            }

            return { name, id: found.id, rows };
        }
    }

    #hasManagedMount(found: Found, expected: string): boolean {
        return this.#mountedBinds(found.mounts).some(
            (bind) =>
                bind.target === COMPUTER_WORKSPACES &&
                bind.mode === "rw" &&
                matchesManagedSource(bind.source, expected, this.#platform),
        );
    }

    /** Check the active bind, not a saved draft, without starting the Computer. */
    async hasWorkspaceBind(container = this.container): Promise<boolean> {
        const expected = this.#expectedManagedSource();

        if (
            expected === undefined ||
            this.#hostArgs.length > 0 ||
            (await this.#managedEngine()) === undefined
        ) {
            return false;
        }

        const found = await this.#inspect(container).catch(() => undefined);

        return found?.ours === true && this.#hasManagedMount(found, expected);
    }

    async #managedWorkspaceBind(
        options: { notify?: boolean; engine?: ManagedEngine } = {},
    ): Promise<ComputerBind | undefined> {
        const config = this.#bindConfig;

        if (!config) {
            return undefined;
        }

        const engine = "engine" in options ? options.engine : await this.#managedEngine();

        if (engine === undefined) {
            return undefined;
        }

        if (this.#platform === "linux") {
            const uid = this.#hostUid();

            if (uid !== 1000) {
                if (options.notify && !this.#uidMismatchNoticed) {
                    this.#uidMismatchNoticed = true;
                    this.#workspaceNotice?.(
                        "warning",
                        `Computer workspaces are using the container volume (/home/nadi/bots/) because host UID ${String(uid)} does not match container UID 1000.`,
                    );
                }

                return undefined;
            }
        }

        try {
            const source = this.#provisionManagedWorkspacesDir();

            return { source, target: COMPUTER_WORKSPACES, mode: "rw" };
        } catch (error) {
            const message = toError(error).message;

            this.#log(`managed workspace unavailable: ${message}`);

            if (options.notify) {
                this.#workspaceNotice?.(
                    "warning",
                    `Could not prepare ~/Nadi/computer for the Computer (${message}). Bots will use the Computer volume instead.`,
                );
            }

            return undefined;
        }
    }

    /**
     * Whether new Computer placements should select `/nadi/bots/<slug>`:
     * - On clean first boot (no container yet), eligible engine + UID 1000 (on Linux) + provisioned `~/Nadi/computer`
     *   immediately returns true (first `#wake` mounts `/nadi` automatically).
     * - On an existing container, requires the canonical `/nadi` rw bind to already be mounted (and writable).
     */
    async managedWorkspaceReady(folder?: string): Promise<boolean> {
        const expected = this.#expectedManagedSource();

        if (expected === undefined) {
            return false;
        }

        const cached = this.#freshManagedReady();

        if (cached !== undefined && cached.expected === expected) {
            if (folder === undefined) {
                return true;
            }

            if (cached.running) {
                const fast = await this.#probeWritableOnContainer(
                    cached.containerId,
                    expected,
                    folder,
                );

                if (fast) {
                    return true;
                }

                this.#invalidateActiveBinds();
            } else {
                return this.writableWorkspace(folder);
            }
        }

        const engine = await this.#managedEngine();

        if (engine === undefined) {
            return false;
        }

        let found: Found | undefined;

        try {
            found = await this.#currentContainer();
        } catch {
            return false;
        }

        if (found !== undefined) {
            if (!found.ours || found.legacy || !this.#hasManagedMount(found, expected)) {
                return false;
            }

            this.#managedReadyCache = {
                epoch: this.#bindEpoch,
                containerId: found.id,
                running: found.running,
                expected,
                at: this.#now(),
            };

            if (folder === undefined) {
                return true;
            }

            if (found.running) {
                return this.#probeWritableOnContainer(found.id, expected, folder);
            }

            return this.writableWorkspace(folder);
        }

        return (await this.#managedWorkspaceBind({ notify: true, engine })) !== undefined;
    }

    /** Why the computer still runs an older image (a new one did not build, or did not start), until one replaces it. */
    get updatePending(): string | undefined {
        return this.#updatePending;
    }

    async start(): Promise<string> {
        this.#requireAvailable();
        this.#touch();
        this.#starting ??= this.#lifecycle(() => this.#wake())
            .catch((error: unknown) => {
                this.#rememberAttention(error);

                throw error;
            })
            .finally(() => {
                this.#starting = undefined;
            });

        return this.#starting;
    }

    #lifecycle<T>(work: () => Promise<T>): Promise<T> {
        const next = this.#tail.then(async () => {
            let engine: string;

            try {
                engine = await this.#docker(["info", "--format", "{{.ID}}"]);
            } catch (error) {
                if (error instanceof DockerTimeout) {
                    throw new PreMutationDockerTimeout(DOCKER_TIMEOUT_HELP);
                }

                throw error;
            }

            const release = claimComputer(engine, this.container, this.#lifecycleDir);

            try {
                return await work();
            } finally {
                release();
            }
        });

        this.#tail = next.then(
            () => {},
            () => {},
        );

        return next;
    }

    async #wake(): Promise<string> {
        const attention = this.#attention;

        if (attention !== undefined) {
            const { current, old, made } = await this.#inspectUpdate();

            if (current && !old && !made) {
                this.#requireCanonicalResource(current);

                if (attention.preparationOnly) {
                    return this.#open(current);
                }

                if (
                    current.running &&
                    (!current.staged || attention.message.includes("the new image is committed"))
                ) {
                    return current.id;
                }
            }

            throw new HttpError(409, attention.message);
        }

        const found = await this.#recover();

        if (found !== undefined) {
            return this.#open(found);
        }

        const selected = await this.#prepareImage();

        if (!selected) {
            throw needsAttention(this.#updatePending ?? "Docker did not confirm the first image");
        }

        return this.#open(undefined, [], selected);
    }

    async #open(
        found: Found | undefined,
        rows: ComputerBind[] = [],
        selected?: Selection,
    ): Promise<string> {
        this.#invalidateActiveBinds();
        const first = found === undefined;
        let expectedBinds = rows;

        if (found === undefined) {
            const binds = await this.#bindSpec(rows, { includeManaged: true });

            expectedBinds = binds.rows;
            found = await this.#create(this.container, undefined, binds, selected);
        }

        if (this.#explicitImage) {
            this.#updatePending =
                found.image === this.image
                    ? undefined
                    : (this.#updatePending ?? "Restart to use the new image.");
        }

        this.#requireCanonicalResource(found);

        const wasRunning = found.running;

        if (!wasRunning) {
            try {
                await this.#startStopped(found);
            } catch (error) {
                const denied = this.#desktopFileSharingError(
                    this.#mountedBinds(found.mounts),
                    error,
                );

                if (denied !== undefined) {
                    if (first) {
                        const stopped = await this.#inspect(found.id).catch(() => undefined);

                        if (stopped?.ours && stopped.id === found.id && !stopped.running) {
                            await this.#remove(stopped).catch(() => {});
                        }
                    }

                    throw denied;
                }

                throw error;
            }

            await this.#verifyStartingBinds(found, expectedBinds);
        }

        if (first && !(await this.#healthy(found.id))) {
            await this.#stop({ ...found, running: true }, false);

            throw needsAttention("the new computer did not answer pi-env");
        }

        if (!wasRunning || found.staged) {
            await this.#initializeHome(found.id);
        }

        this.#recordActiveBinds(found);
        this.#touch();
        this.#camofoxImage = found.camofox;

        this.#emitEssentialsReady(found);

        return found.id;
    }

    async #verifyStartingBinds(found: Found, rows: ComputerBind[]): Promise<void> {
        if (rows.length && found.bindDigest) {
            const actual = await this.#inspectStarted(found);

            if (
                found.bindDigest !== bindDigest(this.#mountedBinds(actual.mounts), this.#platform)
            ) {
                await this.#stop(actual, false);
                await this.#remove(actual);

                throw needsAttention("Docker mounted different folders than requested");
            }
        }
    }

    async #initializeHome(id: string): Promise<void> {
        if (this.#initialized !== id) {
            await this.#docker(
                trustedExec(id, [
                    "/usr/bin/mkdir",
                    "-p",
                    COMPUTER_BOTS,
                    COMPUTER_LOCAL_SHARED,
                    `${COMPUTER_HOME}/.local/bin`,
                ]),
            );
            this.#initialized = id;
        }
    }

    async #startStopped(found: Found): Promise<void> {
        this.onEssentialsInvalidated?.();
        await this.#checkActiveBinds(found);
        await this.#mutate(["start", found.id]);
    }

    async #checkActiveBinds(found: Found): Promise<void> {
        await this.#bindSpec(this.#mountedBinds(found.mounts), { allowRetired: true });
    }

    async #replace(
        old: Found,
        rows: ComputerBind[],
        selected: Selection,
        includeManaged = false,
    ): Promise<Found> {
        this.#invalidateActiveBinds();
        this.#requireCanonicalResource(old);
        await this.#checkVolumes(old, old.running ? old : undefined);
        await this.#verifyRetention(old, selected);
        const binds = await this.#bindSpec(rows, {
            includeManaged,
            allowRetired: !includeManaged,
        });

        // The lifecycle claim and maintenance admission fence are already held. A refused
        // checkpoint must leave the canonical Computer running, with no staged replacement.
        if (old.running) {
            await this.beforeStop?.(old.id);
        }

        const made = await this.#create(this.#candidate, old, binds, selected);

        await this.#stop(old, false, true);
        await this.#rename(old, this.previous);

        try {
            await this.#startStopped(made);
        } catch (error) {
            if (error instanceof DockerTimeout) {
                throw error;
            }

            const stopped = await this.#inspect(made.id);

            if (!stopped?.ours || stopped.id !== made.id || stopped.running) {
                throw error;
            }

            const denied = this.#desktopFileSharingError(this.#mountedBinds(made.mounts), error);

            return this.#rollback(old, stopped, denied?.message ?? toError(error).message);
        }

        return this.#promote(old, { ...made, running: true });
    }

    async #currentContainer(): Promise<Found | undefined> {
        const current = await this.#inspect(this.container);

        if (this.#selectedLegacyName && !current?.legacy) {
            throw needsAttention("the selected legacy Computer is missing or not recognized");
        }

        if (!this.#legacyImages) {
            this.#recordActiveBinds(current);

            return current;
        }

        const legacy = await this.#inspect(LEGACY_COMPUTER);

        if (!legacy) {
            this.#recordActiveBinds(current);

            return current;
        }

        if (current || !legacy.legacy) {
            throw needsAttention("cannot select one owned Computer; set NADI_COMPUTER explicitly");
        }

        this.#check(LEGACY_COMPUTER, legacy, true);

        return { ...legacy, legacyDefault: true };
    }

    async #inspectUpdate() {
        const [current, old, made] = await Promise.all([
            this.#currentContainer(),
            this.#inspect(this.previous),
            this.#inspect(this.#candidate),
        ]);

        if (current && !current.legacyDefault) {
            this.#check(this.container, current, old === undefined);
        }

        if (current?.legacyDefault && (old || made)) {
            throw needsAttention("canonical recovery names conflict with the existing Computer");
        }

        if (old) {
            this.#check(this.previous, old, true);
        }

        if (old?.running || (current && old && made)) {
            throw needsAttention("the Docker update names are inconsistent");
        }

        return { current, old, made };
    }

    /** After promotion, the canonical name is the commit record: never roll a committed candidate back. */
    async #recover(observed?: ComputerLook): Promise<Found | undefined> {
        const { current, old, made } = observed ?? (await this.#inspectUpdate());

        if (old || made) {
            this.#requireCanonicalResource(old);
            this.#requireCanonicalResource(made);
            this.#requireCanonicalResource(current);
        }

        if (made) {
            this.#checkReplacement(made, old ?? current);

            if (made.staged && old) {
                return this.#rollback(
                    old,
                    made,
                    "an unpublished image was discarded after Nadi reopened",
                );
            }

            if (old && made.running) {
                return this.#promote(old, made);
            }

            if (made.running) {
                throw needsAttention("a staged computer is running without a stopped predecessor");
            }

            await this.#remove(made);
        }

        return old ? this.#recoverPredecessor(old, current) : current;
    }

    async #recoverPredecessor(old: Found, current?: Found): Promise<Found> {
        await this.#checkVolumes(old, current?.running ? current : undefined);

        if (current) {
            this.#checkReplacement(current, old);
            const verified = await this.#attachAppNetwork(current);

            await this.#finishCommit(old, verified);

            return verified;
        }

        await this.#rename(old, this.container);

        return old;
    }

    async #promote(old: Found, made: Found): Promise<Found> {
        await this.#checkVolumes(old, made);

        if (made.bindDigest) {
            const actual = await this.#inspectStarted(made);

            if (made.bindDigest !== bindDigest(this.#mountedBinds(actual.mounts), this.#platform)) {
                return this.#rollback(
                    old,
                    actual,
                    "Docker mounted different folders than requested.",
                );
            }
        }

        if (made.staged && !(await this.#checkMountedAccess(made))) {
            return this.#rollback(
                old,
                made,
                "the candidate cannot access the existing volumes or folders without relabeling",
            );
        }

        if (!(await this.#healthy(made.id))) {
            return this.#rollback(old, made, "the new image did not answer pi-env");
        }

        const attached = await this.#attachAppNetwork(made);

        await this.#rename(attached, this.container);
        this.#recordActiveBinds(attached);
        this.#stopped();
        this.#touch();
        await this.#finishCommit(old, attached);
        this.#emitEssentialsReady(attached);

        return attached;
    }

    async #finishCommit(old: Found, made: Found): Promise<void> {
        await this.#pinPredecessor(old, made);
        await this.#remove(old);

        if (made.staged && made.imageId !== old.imageId) {
            try {
                await this.#images.reclaim(new Set([made.imageId, old.imageId]));
            } catch {
                throw needsAttention(
                    "the new image is committed, but old image cleanup is blocked; both good images are retained",
                );
            }
        }
    }

    async #verifyRetention(current: Found, selected: Selection): Promise<void> {
        if (selected.managed) {
            await this.#images.verifyPin(current.previousGood, { forWrite: true });
        }
    }

    async #pinPredecessor(old: Found, made: Found): Promise<void> {
        if (!made.staged || old.imageId === made.imageId) {
            return;
        }

        if (made.previousGood !== old.imageId) {
            throw needsAttention(
                "the committed candidate does not record the exact previous-good image",
            );
        }

        try {
            await this.#images.retainPrevious(old.previousGood, old.imageId);
        } catch {
            throw needsAttention(
                "the new image is committed, but the previous-good ref could not be verified; the predecessor container was kept",
            );
        }
    }

    async #checkMountedAccess(made: Found): Promise<boolean> {
        const args = made.mounts.flatMap(({ Destination, RW }) => [RW ? "rw" : "ro", Destination]);
        const result = await this.#docker(
            trustedExec(made.id, [
                "/bin/sh",
                "-c",
                `
            while [ "$#" -gt 0 ]; do
                if ! [ -r "$2" ] || ! [ -x "$2" ] || { [ "$1" = rw ] && ! [ -w "$2" ]; }; then
                    echo denied; exit 0
                fi
                shift 2
            done
            echo allowed`,
                "access",
                ...args,
            ]),
        );

        if (result !== "allowed" && result !== "denied") {
            throw needsAttention("Docker did not confirm access to the existing mounts");
        }

        return result === "allowed";
    }

    async #inspectStarted(created: Found): Promise<Found> {
        const actual = await this.#inspect(created.id);

        if (!actual?.ours || actual.id !== created.id || !actual.running) {
            throw needsAttention("Docker could not verify the new computer after starting it");
        }

        return actual;
    }

    async #rollback(old: Found, made: Found, reason: string): Promise<Found> {
        await this.#stop(made, false);

        if (made.staged) {
            const view = await this.#inspectUpdate();

            if (
                view.current ||
                view.old?.id !== old.id ||
                view.made?.id !== made.id ||
                view.made.running
            ) {
                throw needsAttention(
                    "Docker did not confirm the stopped unpublished candidate and its predecessor",
                );
            }
        }

        await this.#remove(made);
        await this.#rename(old, this.container);
        this.#keep(reason);

        return old;
    }

    #healthy(id: string): Promise<boolean> {
        return this.#probe?.(id) ?? this.#handshake(id);
    }

    async #handshake(id: string): Promise<boolean> {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const probe = new Connection({
                command: [
                    this.#binary,
                    ...this.#hostArgs,
                    ...trustedExec(
                        id,
                        [
                            "/bin/sh",
                            "-c",
                            'if [ ! -x /opt/pi-env/pi-env ]; then echo NADI_PI_ENV_NOT_EXECUTABLE >&2; exit 126; fi; exec /opt/pi-env/pi-env "$@"',
                            "pi-env",
                        ],
                        true,
                    ),
                ],
            });

            try {
                await probe.info(AbortSignal.timeout(10_000));

                return true;
            } catch (error) {
                const err = toError(error);
                const message = err.message;

                // EOF alone proves nothing, even when the daemon exits cleanly after its stdin closes.
                if (
                    /^(Unsupported protocol |Corrupt frame from pi-env\b)/.test(message) ||
                    /^NADI_PI_ENV_NOT_EXECUTABLE$/m.test(message)
                ) {
                    return false;
                }

                if (attempt === 0 && (err.name === "TimeoutError" || err.name === "AbortError")) {
                    continue;
                }

                throw needsAttention(`pi-env did not confirm readiness: ${String(error)}`);
            } finally {
                probe.close();
            }
        }

        return false;
    }

    #checkReplacement(made: Found, old: Found | undefined): void {
        this.#check(this.#candidate, made, false);

        if (old === undefined || made.replaces !== old.id) {
            throw needsAttention("the candidate is not labeled for its predecessor");
        }
    }

    #rename(found: Found, name: string) {
        return this.#mutate(["rename", found.id, name]);
    }

    #remove(found: Found) {
        return this.#mutate(["rm", found.id]);
    }

    async #mutate(args: readonly string[]): Promise<string> {
        this.#invalidateActiveBinds();

        try {
            return await this.#docker(args);
        } catch (error) {
            if (error instanceof DockerTimeout) {
                throw error;
            }

            if (relabelFailed(error)) {
                throw needsAttention(`SELinux relabel failed: ${toError(error).message}`);
            }

            throw needsAttention(`Docker did not confirm ${args[0]}: ${toError(error).message}`);
        } finally {
            this.#invalidateActiveBinds();
        }
    }

    /** Existing volumes must still exist, and even a new Brew prefix must not have another running user. */
    async #checkVolumes(old: Found, allowed?: Found): Promise<void> {
        for (const name of [this.volume, this.brewVolume]) {
            const mount = old.mounts.find(({ Name }) => Name === name);

            if (
                mount &&
                (await this.#docker(["volume", "inspect", "--format", "{{.Driver}}", name])) !==
                    mount.Driver
            ) {
                throw needsAttention(`the driver of volume ${name} changed`);
            }

            const users = await this.#docker([
                "ps",
                "--no-trunc",
                "--filter",
                `volume=${name}`,
                "--format",
                "{{.ID}}",
            ]);

            if (users.split(/\s+/).some((id) => id !== "" && id !== allowed?.id)) {
                throw needsAttention(`volume ${name} is in use by another container`);
            }
        }
    }

    /**
     * Refuse to replace or keep a container that Nadi did not make, or whose home (or Homebrew prefix) is another
     * volume than this computer's: its files would be left behind. One made before Homebrew (`beforeBrew`) has none.
     */
    #check(name: string, found: Found, beforeBrew: boolean): void {
        if (!found.ours) {
            throw needsAttention(`${name}: Nadi did not create it`);
        }

        const homePath = found.legacy ? LEGACY_COMPUTER_HOME : COMPUTER_HOME;
        const home = found.mounts.find((mount) => mount.Destination === homePath);
        const brew = found.mounts.find((mount) => mount.Destination === BREW_HOME);

        const legacyDefault = name === LEGACY_COMPUTER && this.container !== name;

        this.#expectVolume(name, home, legacyDefault ? `${name}-home` : this.volume);

        if (brew !== undefined || !beforeBrew) {
            this.#expectVolume(name, brew, legacyDefault ? `${name}-linuxbrew` : this.brewVolume);
        }

        const binds = this.#mountedBinds(found.mounts);

        if (
            found.bindDigest !== bindDigest(binds, this.#platform) ||
            found.mounts.length !== binds.length + (brew === undefined ? 1 : 2)
        ) {
            throw needsAttention(`${name} has other mounts`);
        }
    }

    #requireCanonicalResource(found: Found | undefined): void {
        if (found?.legacy) {
            throw needsAttention(
                "the existing legacy Computer is recognized for lookup only; leave it and its recovery state in place",
            );
        }
    }

    #expectVolume(name: string, mount: Mount | undefined, volume: string): void {
        if (
            mount?.Type !== "volume" ||
            mount.Name !== volume ||
            !mount.Driver ||
            mount.RW !== true
        ) {
            throw needsAttention(`${name} does not have the writable volume ${volume}`);
        }
    }

    #keep(reason: string): void {
        this.#updatePending = reason;
        this.#log(`kept ${this.container} unchanged: ${reason}`);
    }

    /** Make the container from the image, with the computer's volumes. */
    async #create(
        name: string,
        old: Found | undefined,
        binds: CreateBinds,
        selected?: Selection,
    ): Promise<Found> {
        const imageId = selected?.managed ? selected.id : undefined;
        const imageReplacement = Boolean(imageId && old && old.imageId !== imageId);
        const identity = {
            imageId,
            imageReplacement,
            operatorRestored: old?.operatorRestored === true && imageId === old.imageId,
            replaces: old?.id,
            previous: imageReplacement ? old?.imageId : old?.previousGood,
            manifest: bindDigest(binds.rows, this.#platform),
        };
        const args = this.#createArgs(name, binds, identity);
        const appNetworkId = await this.#appNetworkId();
        let id: string;

        try {
            id = await this.#mutate(args);
        } catch (error) {
            const denied = binds.desktop
                ? this.#desktopFileSharingError(binds.rows, error)
                : undefined;

            if (denied !== undefined) {
                throw denied;
            }

            throw error;
        }

        const found = await this.#inspect(name);

        if (!found || found.id !== id || found.running) {
            throw needsAttention(`${name} was not created as a stopped container`);
        }

        await this.#verifyCreated(name, found, identity);

        if (appNetworkId) {
            await this.#joinAppNetwork(found, appNetworkId, true);
        }

        return found;
    }

    async #appNetworkId(logMissing = true): Promise<string | undefined> {
        const network = this.#appNetwork;

        if (!network) {
            return undefined;
        }

        const id = await this.#docker([
            "network",
            "inspect",
            "--format",
            '{{if and .Internal (eq .Driver "bridge")}}{{.Id}}{{end}}',
            network,
        ]).catch((error: unknown) => {
            if (
                toError(error).message ===
                `Error response from daemon: network ${network} not found`
            ) {
                return "";
            }

            throw error;
        });

        if (!id) {
            if (logMissing) {
                this.#log(`App ports are off: ${network} is missing or is not an internal bridge.`);
            }
        } else if (!CONTAINER_ID.test(id)) {
            throw needsAttention("Docker did not confirm the app bridge ID");
        }

        return id || undefined;
    }

    async #attachAppNetwork(found: Found): Promise<Found> {
        const network = this.#appNetwork;

        if (!network) {
            return found;
        }

        const networkId = await this.#appNetworkId();

        if (!networkId) {
            return found;
        }

        const live = await this.#inspect(found.id);

        if (!live || live.id !== found.id) {
            throw needsAttention(
                "Docker could not confirm the candidate container before bridge attach",
            );
        }

        if (live.networks.includes(network)) {
            return live;
        }

        await this.#joinAppNetwork(live, networkId, false);
        const verified = await this.#inspect(live.id);

        if (!verified || verified.id !== live.id || !verified.networks.includes(network)) {
            throw needsAttention("Docker did not confirm attachment to the configured app bridge");
        }

        return verified;
    }

    async #joinAppNetwork(
        found: Found,
        networkId: string,
        removeOnFailure: boolean,
    ): Promise<void> {
        // Docker create cannot combine the default bridge with a user-defined network.
        // Connect this verified container before finalizing replacement or promotion.
        try {
            await this.#mutate([
                "network",
                "connect",
                "--alias",
                DEFAULT_COMPUTER,
                networkId,
                found.id,
            ]);
        } catch (error) {
            if (removeOnFailure && !(error instanceof DockerTimeout)) {
                await this.#remove(found);
            }

            throw error;
        }
    }

    #createArgs(name: string, binds: CreateBinds, identity: CreateIdentity): string[] {
        const { imageId, replaces, previous, manifest, imageReplacement, operatorRestored } =
            identity;

        return [
            "create",
            "--name",
            name,
            "--label",
            `${CONTAINER_LABEL}=1`,
            "--pull=never",
            ...(replaces ? ["--label", `${CONTAINER_LABEL}.replaces=${replaces}`] : []),
            ...(imageId ? ["--label", `${CONTAINER_LABEL}.staged=1`] : []),
            ...(previous ? ["--label", `${CONTAINER_LABEL}.previous-good=${previous}`] : []),
            ...(operatorRestored ? ["--label", `${CONTAINER_LABEL}.operator-restored=1`] : []),
            ...(manifest ? ["--label", `${BIND_LABEL}=${manifest}`] : []),
            ...COMPUTER_RESTRICTIONS,
            // The owner's time zone, not UTC: the desktop's clock, and what sites see in its browser.
            "--env",
            `TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
            ...this.#volumeMounts(Boolean(replaces && imageId)),
            ...(imageReplacement
                ? existingBindArgs(binds.rows)
                : volumeArgs(binds.rows, binds.relabel)),
            ...this.#desktopArgs(identity),
        ];
    }

    #desktopArgs({ operatorRestored, imageId }: CreateIdentity): string[] {
        const image = imageId ?? this.image;

        return operatorRestored ? restoredDesktopArgs(image) : [image];
    }

    async #verifyCreated(name: string, found: Found, identity: CreateIdentity): Promise<void> {
        const { imageId, previous, manifest, replaces } = identity;

        try {
            this.#check(name, found, false);

            if (
                imageId &&
                (found.imageId !== imageId || !found.staged || found.previousGood !== previous)
            ) {
                throw needsAttention(
                    "Docker did not create the candidate from the prepared immutable image",
                );
            }

            if (
                manifest !== found.bindDigest ||
                found.replaces !== replaces ||
                found.operatorRestored !== identity.operatorRestored
            ) {
                throw needsAttention(
                    "Docker did not create the requested folder mounts and predecessor label",
                );
            }
        } catch (error) {
            if (found.ours) {
                await this.#remove(found);
            }

            throw error;
        }
    }

    #volumeMounts(noCopy: boolean): string[] {
        const volumes = [
            [this.volume, COMPUTER_HOME],
            [this.brewVolume, BREW_HOME],
        ];

        return volumes.flatMap(([volume, target]) =>
            noCopy
                ? ["--mount", `type=volume,source=${volume},target=${target},volume-nocopy`]
                : ["--volume", `${volume}:${target}`],
        );
    }

    stop({ ifIdle = false }: { ifIdle?: boolean } = {}): Promise<void> {
        this.#stopping ??= this.#lifecycle(async () =>
            this.#stop(await this.#recover(), ifIdle),
        ).finally(() => {
            this.#stopping = undefined;
        });

        return this.#stopping;
    }

    async #stop(found: Found | undefined, ifIdle: boolean, drained = false): Promise<void> {
        this.#invalidateActiveBinds();

        if (!found?.running) {
            this.#mayBeRunning = false;
            this.onEssentialsInvalidated?.();

            return;
        }

        if (found.legacy && ifIdle) {
            return;
        }

        this.#requireCanonicalResource(found);

        if (ifIdle && (!this.idle() || (await this.#background()) !== "idle" || !this.idle())) {
            return;
        }

        this.#stopFence = true;

        try {
            if (!drained) {
                await this.beforeStop?.(found.id);
            }

            await this.#mutate(["stop", "--time", "10", found.id]);
            found.running = false;
            this.#stopped();
            this.#mayBeRunning = false;
        } finally {
            this.#stopFence = false;
        }
    }

    /**
     * A connection to the computer's one browser, an ordinary Chromium on its desktop (`nadi-browser`, started if it
     * is not running): the `docker exec` process whose stdin and stdout are its DevTools pipe (pi-pocket's
     * `Chromium.over` speaks it), joined there to the browser's DevTools socket by `cdp-bridge.py`. Stopping it lets go
     * of the browser, which keeps running for the people using it.
     */
    async connectBrowser(): Promise<ChildProcess> {
        const id = await this.start();
        const zone = await configuredComputerZone(this.#docker, id);

        return spawn(
            this.#binary,
            [
                ...this.#hostArgs,
                ...trustedExec(
                    id,
                    [
                        `HOME=${COMPUTER_HOME}`,
                        ...zone,
                        "/usr/bin/python3",
                        "-I",
                        "/opt/nadi/cdp-bridge.py",
                    ],
                    true,
                ),
            ],
            { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
        );
    }

    get camofoxAvailable(): boolean {
        return this.#camofoxImage === true;
    }

    async resolveCamofoxImage(): Promise<boolean> {
        if (this.#camofoxImage === undefined) {
            const current = await this.#currentContainer();

            if (current?.ours) {
                this.#camofoxImage = current.camofox;
            } else if (current === undefined) {
                await this.start();
            }
        }

        return this.camofoxAvailable;
    }

    async connectCamofox() {
        const id = await this.start();

        if (!this.camofoxAvailable) {
            throw new HttpError(
                409,
                "This Computer image has no Camofox. Use Browser, or rebuild the Computer.",
            );
        }

        const zone = await configuredComputerZone(this.#docker, id);

        this.#requireAvailable();

        return {
            id,
            child: spawn(
                this.#binary,
                [
                    ...this.#hostArgs,
                    ...trustedExec(
                        id,
                        [
                            ...zone,
                            "/usr/local/bin/node",
                            "/opt/nadi/camofox-source/extensions/camofox/computer/relay.ts",
                        ],
                        true,
                    ),
                ],
                { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
            ),
        };
    }

    /** An unclean app exit may leave the in-container writer attached to an old relay. */
    async confirmNoCamofoxWriter(id: string) {
        const found = await this.#inspect(id);

        if (found?.camofox && !(await camofoxWriterGone(this.#docker, id))) {
            throw new HttpError(
                409,
                "An earlier Computer Camofox worker is still running. Its logins could not be checkpointed; the Computer was not stopped.",
            );
        }
    }

    /** Build a base image for an explicitly named disposable fixture. Normal use selects managed images. */
    async build(): Promise<void> {
        if (!this.#explicitImage) {
            throw new Error(
                "A standalone Computer build requires an explicitly named fixture image",
            );
        }

        const plan = planImage(
            this.#buildContext,
            await enginePlatform(this.#docker),
            EMPTY_PACKAGES,
        );

        await this.#requireBuildSpace();
        await this.#images.build(plan, this.image);
    }

    #requireBuildSpace() {
        if (this.#attention?.preparationOnly) {
            throw new HttpError(409, this.#attention.message);
        }

        return (
            this.#spaceProbe?.() ??
            requireBuildSpace(this.#docker, this.#hostArgs.length > 0, this.#containerdRoot)
        );
    }

    async #applied(found: Found): Promise<ManagedImage> {
        const records = found.legacyDefault ? this.#legacyImages! : this.#images;
        const image = await records.describe(found.imageId);

        if (!image || image.id !== found.imageId) {
            throw needsAttention("Docker did not confirm the canonical immutable image");
        }

        return image;
    }

    /** Read-only canonical image resolution for consumers such as Evals. Never wake or recover the Computer. */
    async currentImage({ forTrial = false } = {}): Promise<string | undefined> {
        const { current } = await this.#inspectUpdate();

        if (!current || !IMAGE_ID.test(current.imageId)) {
            return undefined;
        }

        if (forTrial && (current.legacy || (await this.#applied(current)).legacy)) {
            return undefined;
        }

        return current.imageId;
    }

    /**
     * Make a folder on the computer before something outside its environments (a terminal) works there. Made again
     * each time, unlike the environments' once: someone may have removed it since.
     */
    prepare(cwd: string): Promise<void> {
        const folder = normalFolder(cwd);

        this.#made.delete(folder);

        return this.#make(folder);
    }

    /** Told each time what ran on the computer is gone (it stopped, or was made again): its process ids mean nothing now. */
    readonly #onStop = new Set<(maintenance: boolean) => void>();

    onStop(listener: (maintenance: boolean) => void): () => void {
        this.#onStop.add(listener);

        return () => this.#onStop.delete(listener);
    }

    #stopped(): void {
        this.#camofoxImage = undefined;
        this.#invalidateActiveBinds();
        this.onEssentialsInvalidated?.();

        if (this.#maintenance) {
            this.#connection?.close();
            this.#connection = undefined;
        }

        this.#made.clear();
        this.#sharedImport = undefined;
        this.#sharedReady = false;
        this.#initialized = undefined;
        this.#lastLook = undefined;

        for (const listener of this.#onStop) {
            try {
                listener(this.#maintenance !== undefined);
            } catch (error) {
                this.#log(`a stop listener failed: ${toError(error).message}`);
            }
        }
    }

    async restart(): Promise<{ updatePending?: string }> {
        await this.#maintain("restart");

        return this.#updatePending === undefined ? {} : { updatePending: this.#updatePending };
    }

    recreate(): Promise<Outcome> {
        return this.#maintain("recreate");
    }

    #requireAvailable(): void {
        if (this.#maintenance || this.#stopFence) {
            throw new HttpError(
                409,
                "The computer is busy with maintenance. Try again when it finishes.",
            );
        }
    }

    #busy(): string | undefined {
        if (this.desktopProgramsOpen?.()) {
            return "The computer is busy. Programs are open on the Desktop: close them or press I'm done.";
        }

        const lease = this.desktopLease?.();
        const uses = new Set(this.#uses.values());

        if (lease) {
            uses.add(`the desktop held by ${lease}`);
        }

        if (this.watchedBrowser?.()) {
            uses.add("the shared browser");
        }

        if (this.#inFlight || this.#starting || this.#holds > this.#uses.size) {
            uses.add("a computer request");
        }

        if (this.#stopping) {
            uses.add("stopping the computer");
        }

        return uses.size
            ? `The computer is busy with ${[...uses].join(", ")}. Finish that work and try again.`
            : undefined;
    }

    /** One in-memory request. A newer owner action supersedes a waiting action, never an active cutover. */
    requestMaintenance(action: Exclude<Maintenance, "rebuild">): {
        waiting?: Maintenance;
        operation?: Maintenance;
    } {
        if (this.#maintenance !== undefined) {
            return { operation: this.#maintenance.action };
        }

        if (this.#pending?.action !== action || this.#pending.automatic || this.#pending.permit) {
            this.#setPending({ action, automatic: false });
        }

        void this.#checkIdle();

        return { waiting: action };
    }

    /** A model request uses the native idle slot and cannot replace an already queued manual request. */
    requestModelMaintenance(
        action: Exclude<Maintenance, "rebuild">,
        allowed: () => boolean,
    ): ModelMaintenanceRequest {
        if (this.#closed || !allowed()) {
            return { refused: "This Host maintenance grant is no longer active." };
        }

        if (this.#maintenance !== undefined) {
            return { operation: this.#maintenance.action };
        }

        if (this.#pending !== undefined && !this.#pending.automatic) {
            return { refused: "Maintenance is already waiting. Check Settings → Computer." };
        }

        const saved = action === "recreate" ? this.#bindConfig?.store.computerBinds : undefined;

        if (action === "recreate" && saved === undefined) {
            return { refused: "The saved Computer folders are unavailable." };
        }

        this.#setPending({ action, automatic: false, permit: { allowed, saved } });
        void this.#checkIdle();

        return { waiting: action };
    }

    requestRebuild(revision: unknown): { waiting?: Maintenance; operation?: Maintenance } {
        const draft = this.#packageConfig?.computerPackages;

        if (!draft || revision !== draft.revision) {
            throw new HttpError(409, "Reload the saved image package list before rebuilding.");
        }

        if (this.#maintenance) {
            return { operation: this.#maintenance.action };
        }

        if (this.#pending?.draft?.revision !== draft.revision) {
            this.#pending = { action: "rebuild", automatic: false, draft };
            this.#outcome = undefined;
            this.#waitingFor = undefined;
        }

        void this.#checkIdle();

        return { waiting: "rebuild" };
    }

    savePackages(edit: Record<string, unknown>) {
        if (!this.#packageConfig || this.#maintenance?.action === "rebuild") {
            throw new HttpError(
                409,
                "Wait for Computer switching to finish before saving packages.",
            );
        }

        const saved = this.#packageConfig.saveComputerPackages(edit);

        if (this.#pending?.draft) {
            this.cancelMaintenance();
            this.#outcome = {
                state: "kept",
                message: "Saved a newer draft. Rebuild again to apply it.",
            };
        }

        return saved;
    }

    #setPending(pending: Pending): void {
        this.#pending = pending;
        this.#waitingFor = undefined;
        this.#outcome = undefined;
    }

    cancelMaintenance(): void {
        if (this.#pending !== undefined) {
            this.#autoPaused = true;
        }

        this.#pending = undefined;
        this.#waitingFor = undefined;
    }

    #maintain(
        action: Maintenance,
        expected?: Prepared,
        permit?: MaintenancePermit,
    ): Promise<Outcome> {
        if (this.#maintenance?.action === action) {
            return this.#maintenance.result;
        }

        this.#requireAvailable();
        const busy = this.#busy();

        if (busy) {
            throw new HttpError(409, busy);
        }

        const result = this.#lifecycle(() => this.#cutover(action, expected, permit))
            .then((outcome) => {
                this.#autoPaused = outcome.state !== "done";

                if (!this.#attention?.preparationOnly) {
                    this.#attention = undefined;
                }

                if (outcome.state === "done") {
                    this.#updatePending = undefined;
                }

                return (this.#outcome = outcome);
            })
            .catch((error: unknown) => {
                const message = this.#failure(error);

                this.#rememberAttention(error);
                this.#autoPaused = true;

                this.#outcome = { state: "failed", message };

                throw new HttpError(409, message);
            })
            .finally(() => {
                this.#maintenance = undefined;
            });

        this.#maintenance = { action, result };

        return result;
    }

    #requireMaintenancePermit(permit?: MaintenancePermit): void {
        if (permit === undefined) {
            return;
        }

        if (!permit.allowed()) {
            throw new Error("Refused Computer maintenance: the Host grant is no longer active.");
        }

        if (
            permit.saved !== undefined &&
            permit.saved.revision !== this.#bindConfig?.store.computerBinds.revision
        ) {
            throw new Error(
                "Refused Recreate: saved Computer folders changed while waiting. Request it again for the current saved folders.",
            );
        }
    }

    async #recoverForCutover(
        expected?: Prepared,
        permit?: MaintenancePermit,
    ): Promise<Found | undefined> {
        const observed = await this.#inspectUpdate();

        if (this.#attention && !this.#attention.preparationOnly && observed.made?.staged) {
            throw needsAttention(
                "an earlier Docker result is still unconfirmed; reconcile the exact candidate and predecessor before retrying",
            );
        }

        if (
            expected &&
            !sameLook(expected.look, observed, this.#expectedManagedSource(), this.#platform)
        ) {
            throw needsAttention("the computer changed while maintenance was waiting");
        }

        const selected = expected?.selected;

        if (
            selected &&
            (await this.#images.id(selected.managed ? selected.id : this.image)) !== selected.id
        ) {
            throw needsAttention("the prepared image changed before maintenance");
        }

        if (
            expected?.revision !== undefined &&
            expected.revision !== this.#packageConfig?.computerPackages.revision
        ) {
            throw new HttpError(409, "The saved image package list changed before switching.");
        }

        // Check again on the lifecycle claim after Docker inspection, before recovery can mutate the container.
        this.#requireMaintenancePermit(permit);

        return this.#recover(observed);
    }

    async #cutover(
        action: Maintenance,
        expected?: Prepared,
        permit?: MaintenancePermit,
    ): Promise<Outcome> {
        this.#invalidateActiveBinds();
        this.#touch();
        const saved = this.#maintenanceBinds(action, permit);
        const old = await this.#recoverForCutover(expected, permit);

        this.#requireCanonicalResource(old);
        const rows = saved ?? this.#mountedBinds(old?.mounts ?? []);
        let found = old;
        let kept = false;

        const selected = expected?.selected ?? (await this.#maintenanceImage(action, old, true));
        const inPlace = action === "restart" && old && selected && old.imageId === selected.id;

        if (inPlace) {
            await this.#checkActiveBinds(old);
            await this.#stop(old, false);
        } else if (selected && old) {
            found = await this.#replace(old, rows, selected, action === "recreate");
            kept = found.id === old.id;
        } else if (!selected) {
            kept = true;
        }

        const reason = this.#updatePending;

        await this.#open(found, rows, selected);
        this.#appWatchDue = 0;

        if (kept) {
            return {
                state: "kept",
                message: `Kept the previous computer: ${reason ?? "the new computer did not start."}`,
            };
        }

        return {
            state: "done",
            message: MAINTENANCE_DONE[action],
        };
    }

    async #maintenanceImage(
        action: Maintenance,
        old: Found | undefined,
        claimed: boolean,
    ): Promise<Selection | undefined> {
        if (old && action === "recreate" && IMAGE_ID.test(old.imageId)) {
            // First attachment needs the new recipe, not a copy of a pre-APP1 image.
            // Do not apply a saved-but-unbuilt packages draft.
            if (!(await this.#needsAppAttachment(old))) {
                return { id: old.imageId, managed: true };
            }
        }

        if (old?.operatorRestored && action === "restart") {
            return { id: old.imageId, managed: true };
        }

        if (old && action === "restart" && this.#explicitImage && old.image === this.image) {
            return { id: old.imageId, managed: false };
        }

        return this.#prepareImage(old, undefined, claimed);
    }

    #maintenanceBinds(action: Maintenance, permit?: MaintenancePermit): ComputerBind[] | undefined {
        if (action !== "recreate") {
            return undefined;
        }

        const rows = permit?.saved?.binds ?? this.#bindConfig?.store.computerBinds.binds;

        return rows?.filter(
            (bind) => bind.target !== COMPUTER_WORKSPACES && !isRetiredWorkspaceTarget(bind.target),
        );
    }

    #rememberAttention(error: unknown): void {
        if (
            error instanceof ImagePreparationTimeout ||
            error instanceof ImagePreparationAttention
        ) {
            // Preparing an image cannot have stopped or renamed the canonical container.
            const message =
                error instanceof ImagePreparationTimeout
                    ? "Docker did not confirm image preparation settled. Keep using the previous Computer. Reconcile the exact Docker resources before reopening Nadi to build again."
                    : error.message;

            this.#attention ??= { message, preparationOnly: true };
        } else if (error instanceof DockerTimeout) {
            this.#attention = { message: DOCKER_TIMEOUT_HELP, preparationOnly: false };
        } else if (toError(error).message.startsWith("The computer needs attention:")) {
            this.#attention = { message: toError(error).message, preparationOnly: false };
        }
    }

    #failure(error: unknown): string {
        const detail = toError(error).message;

        this.#log(detail);

        if (error instanceof DockerTimeout) {
            return DOCKER_TIMEOUT_HELP;
        }

        return detail;
    }

    #managedEngine() {
        const routing = bindEngineSettings();
        const cached = this.#bindEngineCache;
        const engine = cached?.engine;

        if (
            routing !== undefined &&
            cached?.routing === routing &&
            (engine === undefined || engine.settings === bindEngineSettings(engine.context))
        ) {
            return cached.probe;
        }

        this.#invalidateActiveBinds(true);
        const probe = managedWorkspaceEngine(
            this.#docker,
            this.#hostArgs.length > 0,
            this.#platform,
        );

        if (routing !== undefined) {
            const pending = { routing, probe, engine: undefined as ManagedEngine };

            this.#bindEngineCache = pending;
            void probe.then((engine) => {
                if (this.#bindEngineCache === pending) {
                    if (engine?.settings === undefined) {
                        this.#bindEngineCache = undefined;
                    } else {
                        pending.engine = engine;
                    }
                }
            });
        }

        return probe;
    }

    async #bindEngine(): Promise<BindEngine> {
        const engine = await this.#managedEngine();

        return engine?.kind === "linux" ? engine : undefined;
    }

    async saveBinds(edit: BindEdit) {
        const config = this.#bindConfig;

        if (
            !config ||
            !(await localBindEngine(this.#docker, this.#hostArgs.length > 0, this.#platform))
        ) {
            throw new HttpError(409, BINDS_UNAVAILABLE);
        }

        const limit = folderScanLimit(
            edit.scanLimit === undefined ? config.store.computerBinds.scanLimit : edit.scanLimit,
        );
        const rows = await validateBinds(edit.binds, config, limit);

        confirmWritable(edit.binds, rows, edit.confirmedWritable);

        this.#invalidateActiveBinds();

        return config.store.saveComputerBinds(edit.revision, rows, limit);
    }

    async #bindSpec(
        rows: ComputerBind[],
        options: { includeManaged?: boolean; allowRetired?: boolean } = {},
    ): Promise<CreateBinds> {
        const managedRows = rows.filter((bind) => bind.target === COMPUTER_WORKSPACES);
        const userRows = rows.filter((bind) => bind.target !== COMPUTER_WORKSPACES);

        if (managedRows.length > 1) {
            throw new HttpError(409, "Multiple managed Computer workspace mounts are not allowed.");
        }

        const existingManaged = managedRows[0];

        if (!existingManaged && !userRows.length && !options.includeManaged) {
            return { rows: [], relabel: false, desktop: false };
        }

        const engine = await managedWorkspaceEngine(
            this.#docker,
            this.#hostArgs.length > 0,
            this.#platform,
        );

        if (userRows.length > 0 && (!this.#bindConfig || engine?.kind !== "linux")) {
            throw new HttpError(409, BINDS_UNAVAILABLE);
        }

        if (existingManaged !== undefined && (!this.#bindConfig || !engine)) {
            throw new HttpError(409, BINDS_UNAVAILABLE);
        }

        let managed: ComputerBind | undefined;

        if (existingManaged !== undefined) {
            managed = this.#validateManagedBind(existingManaged);
        } else if (options.includeManaged) {
            managed = await this.#managedWorkspaceBind({ notify: true, engine });
        }

        let checkedUser: ComputerBind[] = [];

        if (userRows.length > 0) {
            const limit = folderScanLimit(this.#bindConfig!.store.computerBinds.scanLimit);

            checkedUser = await validateBinds(userRows, this.#bindConfig!, limit, {
                allowRetired: options.allowRetired,
            });

            if (bindKey(userRows) !== bindKey(checkedUser)) {
                throw new HttpError(
                    409,
                    "A source now resolves to a different folder. Save it again before recreating.",
                );
            }
        }

        const combined = [...(managed ? [managed] : []), ...checkedUser];

        return {
            rows: combined,
            relabel: combined.length > 0 && engine?.kind === "linux" && engine.relabel === true,
            desktop: engine?.kind === "desktop",
        };
    }

    async #folderStatus(current: Found | undefined) {
        const saved = this.#bindConfig?.store.computerBinds;

        if (!saved) {
            return undefined;
        }

        const active = this.#mountedBinds(current?.mounts ?? []).filter(
            (bind) => bind.target !== COMPUTER_WORKSPACES,
        );
        const effectiveSaved = saved.binds.filter(
            (bind) => bind.target !== COMPUTER_WORKSPACES && !isRetiredWorkspaceTarget(bind.target),
        );
        const engine = await this.#bindEngine();

        return {
            ...saved,
            binds: effectiveSaved,
            scanLimit: folderScanLimit(saved.scanLimit),
            active,
            pending: bindKey(effectiveSaved) !== bindKey(active),
            available: engine !== undefined,
            relabel: engine?.relabel,
        };
    }

    /** Explicit owner refresh: read metadata in an already-running exact container, never wake one. */
    async installedTools() {
        try {
            const current = await this.#currentContainer();

            if (!current) {
                this.onEssentialsInvalidated?.();

                return { state: "unavailable" };
            }

            this.#check(current.legacyDefault ? LEGACY_COMPUTER : this.container, current, true);

            if (!current.running) {
                this.onEssentialsInvalidated?.();

                return { state: current.legacy ? "unavailable" : "stopped" };
            }

            const helper = current.legacy ? "/opt/noid/noid-packages" : "/opt/nadi/nadi-packages";

            return await this.use("reading installed tools", async () => {
                const output = await this.#docker(
                    trustedExec(current.id, [
                        "/usr/bin/timeout",
                        "-k",
                        "1s",
                        "10s",
                        helper,
                        "list",
                    ]),
                );

                if (Buffer.byteLength(output) <= 65536) {
                    // Exact image-owned helper, isolated Python, bounded structured metadata only.
                    const result = JSON.parse(output) as { state?: unknown } | null;

                    if (result?.state === "ready") {
                        if (!current.legacy) {
                            this.onEssentialsInvalidated?.();
                            this.#emitEssentialsReady(current);
                        }

                        return result;
                    }
                }

                return { state: "unavailable" };
            });
        } catch {
            return { state: "unavailable" };
        }
    }

    /** A read-only probe of the configured Docker engine, without starting the Computer. */
    async linuxEngineReachable(): Promise<boolean> {
        try {
            return (await this.#docker(["version", "--format", "{{.Server.Os}}"])) === "linux";
        } catch {
            return false;
        }
    }

    async status() {
        const observed = this.#maintenance ? undefined : await this.#statusFromDocker();

        return {
            ...observed,
            state: observed?.state,
            message: observed?.message,
            folders: observed?.folders,
            packages: observed && "packages" in observed ? observed.packages : undefined,
            operation: this.#maintenance?.action,
            waiting: this.#pending?.action,
            preparing: this.#preparing !== undefined,
            buildStage: this.#buildStage,
            readyToSwitch: this.#pending?.prepared !== undefined,
            packageDraft: this.#packageConfig?.computerPackages,
            outcome: this.#maintenance ? undefined : this.#outcome,
            busy: this.#busy() ?? this.#waitingFor,
        };
    }

    async #statusFromDocker() {
        try {
            const { current, old, made } = await this.#inspectUpdate();
            const folders = await this.#folderStatus(current);
            const packages = await this.#packageStatus(current);

            if (old || made || this.#attention) {
                return {
                    state: "needs attention",
                    folders,
                    packages,
                    message:
                        this.#attention?.message ??
                        "An earlier update is unfinished. Try Recreate to recover it.",
                };
            }

            if (current) {
                const updatePending = this.#explicitImage
                    ? current.image !== this.image
                    : this.#updatePending !== undefined;

                return {
                    state: current.running ? "running" : "stopped",
                    updatePending,
                    folders,
                    packages,
                    containerId: current.id,
                    message: current.legacy
                        ? "Existing legacy Computer: lookup only. Nadi will not start, use or replace it."
                        : current.operatorRestored
                          ? "Automatic image replacement is paused after operator recovery. Rebuild with the saved list when ready."
                          : this.#appNetworkMessage(current),
                };
            }

            return {
                state: "unavailable",
                folders,
                message: "The computer has not been set up. It builds on first use.",
            };
        } catch (error) {
            const message = this.#failure(error);

            return {
                state:
                    error instanceof DockerTimeout ||
                    message.startsWith("The computer needs attention:")
                        ? "needs attention"
                        : "unavailable",
                folders: await this.#folderStatus(undefined),
                message,
            };
        }
    }

    async #needsAppAttachment(current: Found): Promise<boolean> {
        return !!this.#appNetworkMessage(current) && !!(await this.#appNetworkId(false));
    }

    #appNetworkMessage(current: Found): string | undefined {
        if (this.#appNetwork && !current.networks.includes(this.#appNetwork)) {
            return "App ports are off: check the configured internal Docker app bridge, then Recreate the Computer.";
        }

        return undefined;
    }

    async #packageStatus(current?: Found) {
        if (current && this.#packageConfig) {
            const image = await this.#applied(current);

            if (current.legacy && current.previousGood) {
                await (current.legacyDefault ? this.#legacyImages! : this.#images).verifyPin(
                    current.previousGood,
                );
            }

            return {
                applied: image.packages,
                imageId: image.id,
                previousGood: current.previousGood,
            };
        }

        return undefined;
    }

    #prepareImage(
        found?: Found,
        draft?: PackageDraft,
        claimed = true,
    ): Promise<Selection | undefined> {
        this.#preparing ??= this.#prepareSelection(found, draft, claimed)
            .catch((error: unknown) => {
                if (error instanceof DockerTimeout) {
                    throw new ImagePreparationTimeout(error.message, { cause: error });
                }

                throw error;
            })
            .finally(() => {
                this.#preparing = undefined;
                this.#buildStage = undefined;
            });

        return this.#preparing;
    }

    async #prepareSelection(
        found: Found | undefined,
        draft: PackageDraft | undefined,
        claimed: boolean,
    ): Promise<Selection | undefined> {
        try {
            if (this.#explicitImage && !draft && !found?.staged) {
                return await this.#prepareFixtureImage();
            }

            return await this.#prepareManaged(found, draft, claimed);
        } catch (error) {
            if (
                !found ||
                error instanceof DockerTimeout ||
                error instanceof ImagePreparationAttention
            ) {
                throw error;
            }

            const detail = toError(error).message;

            if (detail.startsWith("The computer needs attention:")) {
                throw new ImagePreparationAttention(detail, { cause: error });
            }

            if (
                this.#explicitImage &&
                !draft &&
                this.#buildStage === undefined &&
                !(error instanceof HttpError)
            ) {
                throw error;
            }

            this.#keep(
                error instanceof HttpError
                    ? error.message
                    : "The new Computer image did not build. Check the saved package names and versions, then retry.",
            );

            return undefined;
        }
    }

    async #prepareFixtureImage(): Promise<Selection> {
        let id = await this.#images.id(this.image);

        if (!id) {
            this.#buildStage = "building";
            await this.build();
            id = await this.#images.id(this.image);
        }

        if (!id) {
            throw needsAttention("Docker did not confirm the built image");
        }

        return { id, managed: false };
    }

    /** Only a canonical container and its canonical image can supply an existing Rebuild's inputs. */
    async #rebuildSource(found: Found | undefined): Promise<ManagedImage | undefined> {
        this.#requireCanonicalResource(found);

        if (!found) {
            return undefined;
        }

        const applied = await this.#applied(found);

        if (applied.legacy) {
            throw needsAttention(
                "Rebuild would replace an existing Computer resource; keep using it without rebuilding until its owner has reconciled recovery",
            );
        }

        return applied;
    }

    async #prepareManaged(
        found: Found | undefined,
        draft: PackageDraft | undefined,
        claimed: boolean,
    ): Promise<Selection | undefined> {
        const applied = await this.#rebuildSource(found);
        const packages = draft
            ? { apt: draft.apt, npm: draft.npm, python: draft.python }
            : (applied?.packages ?? EMPTY_PACKAGES);
        const plan = await this.#futurePlan(packages);

        if (!draft && applied?.input === plan.digest) {
            return { id: applied.id, managed: true };
        }

        await this.#requireBuildSpace();
        const admit = () => this.#admitBuild(found);

        if (claimed) {
            await admit();
        } else {
            await this.#lifecycle(admit);
        }

        this.#buildStage = "building";
        const candidate = await this.#images.build(plan);

        this.#buildStage = "checking";
        const signature = await this.#preflight.check(
            candidate.id,
            (id) => this.#healthy(id),
            plan.camofox,
        );
        const compatible =
            signature && (!found || (await this.#preflight.signature(found.imageId)) === signature);

        if (!compatible) {
            const discard = () => this.#images.reclaim(this.#retained(found));

            await (claimed ? discard() : this.#lifecycle(discard));

            throw new HttpError(
                409,
                signature
                    ? "The new image has an incompatible or unverifiable Node, Python or system ABI. The old Computer was kept."
                    : "The new image failed its isolated pi-env, desktop, browser or base tool check.",
            );
        }

        return { id: candidate.id, managed: true };
    }

    async #futurePlan(packages: ImagePackages) {
        try {
            return planImage(this.#buildContext, await enginePlatform(this.#docker), packages);
        } catch (error) {
            throw new ImagePreparationAttention(
                "The computer needs attention: the future image recipe, inputs or Docker build platform could not be verified; no build was started.",
                { cause: error },
            );
        }
    }

    #retained(found?: Found): Set<string> {
        return new Set(
            [found?.imageId, found?.previousGood].filter((id): id is string => id !== undefined),
        );
    }

    async #admitBuild(found?: Found): Promise<void> {
        await this.#preflight.noScratch();

        if (!found) {
            await this.#images.checkEmpty();
            await this.#legacyImages?.checkEmpty();
            await this.#checkFirstVolumes();

            return;
        }

        const { current, old, made } = await this.#inspectUpdate();

        if (current?.id !== found.id || current.imageId !== found.imageId || old || made) {
            throw needsAttention("the canonical Computer changed before image preparation");
        }

        await this.#images.verifyPin(current.previousGood, { forWrite: true });
        await this.#images.reclaim(this.#retained(current));
    }

    async #checkFirstVolumes(): Promise<void> {
        const names = [this.volume, this.brewVolume];

        if (this.#legacyImages) {
            names.push(`${LEGACY_COMPUTER}-home`, `${LEGACY_COMPUTER}-linuxbrew`);
        }

        for (const name of names) {
            try {
                await this.#docker(["volume", "inspect", "--format", "{{.Driver}}", name]);
            } catch (error) {
                const message = toError(error).message;

                if (
                    message === `Error response from daemon: get ${name}: no such volume` ||
                    /^no such volume\b/i.test(message)
                ) {
                    continue;
                }

                throw error;
            }

            throw needsAttention(
                "the canonical container is missing but a Computer volume remains; reconcile the previous image and volume IDs",
            );
        }
    }

    async use<T>(activity: string, work: () => Promise<T>): Promise<T> {
        const release = this.hold(activity);

        try {
            return await work();
        } finally {
            release();
        }
    }

    /** Keep the computer up; named activity also blocks maintenance. */
    hold(activity?: string): () => void {
        this.#requireAvailable();
        this.#holds += 1;
        const ticket = Symbol();

        if (activity !== undefined) {
            this.#uses.set(ticket, activity);
        }

        this.#touch();

        let released = false;

        return () => {
            if (!released) {
                released = true;
                this.#holds -= 1;

                this.#uses.delete(ticket);
                this.#touch();
            }
        };
    }

    async #workerTicks(container: string): Promise<Map<string, number>> {
        const out = await this.#docker(
            trustedExec(container, ["/usr/bin/python3", "-BI", "-c", WORK_SCRIPT]),
        );

        return new Map(
            out
                .split("\n")
                .map((line) => line.trim().split(/\s+/))
                .filter(([pid, used]) => /^\d+$/.test(pid ?? "") && /^\d+$/.test(used ?? ""))
                .map(([pid, used]) => [pid!, Number(used)]),
        );
    }

    /** Maintenance waits until the exact container has no workers and the scan can confirm it. */
    async #maintenanceHasWorkers(container: string): Promise<boolean> {
        try {
            return (await this.#workerTicks(container)).size > 0;
        } catch (error) {
            if (error instanceof DockerTimeout) {
                throw error;
            }

            return true;
        }
    }

    /** Legacy idle stop uses CPU growth between samples and gives up after `backgroundMs` of no tool calls. */
    async #background(): Promise<"idle" | "working" | "unsure"> {
        if (this.#now() - Math.max(this.#lastRequest, this.#since) >= this.#backgroundMs) {
            return "idle";
        }

        let ticks: Map<string, number>;

        try {
            ticks = await this.#workerTicks(this.container);
        } catch {
            return "idle";
        }

        const last = this.#lastLook;

        this.#lastLook = { at: this.#now(), ticks };

        if (ticks.size === 0) {
            return "idle";
        }

        // A look long ago says nothing of the last minute: look again.
        if (last === undefined || this.#now() - last.at > 5 * 60_000) {
            return "unsure";
        }

        let used = 0;

        for (const [pid, now] of ticks) {
            used += now - (last.ticks.get(pid) ?? 0);
        }

        if (used < WORKING_TICKS) {
            return "idle";
        }

        this.#log(`kept running: work in the background used ${String(used / 100)} s of CPU`);
        this.#touch();

        return "working";
    }

    /** Whether the computer has had nothing to do for its idle time. */
    idle(): boolean {
        return (
            this.#inFlight === 0 &&
            this.#holds === 0 &&
            this.#now() - this.#lastActive >= this.#idleMs
        );
    }

    async #checkIdle(): Promise<void> {
        if (
            this.#closed ||
            this.#checkingIdle ||
            this.#maintenance ||
            this.#starting ||
            this.#stopping
        ) {
            return;
        }

        this.#checkingIdle = true;
        const observed = this.#pending;

        try {
            await this.#maintainWhenIdle();
        } catch (error) {
            this.#idleFailure(error, observed);
        } finally {
            this.#checkingIdle = false;
        }
    }

    #idleFailure(error: unknown, attempt: Pending | undefined): void {
        // Engine attention belongs to the Computer; queue state belongs only to the attempt that failed.
        this.#rememberAttention(error);
        const message = this.#failure(error);

        if (this.#pending === attempt) {
            this.#autoPaused ||= attempt !== undefined || this.#attention !== undefined;
            this.#pending = undefined;
            this.#waitingFor = undefined;
            this.#outcome = { state: "failed", message };
        }
    }

    #needsExplicitMaintenance(look: ComputerLook): boolean {
        return Boolean(this.#attention || look.old || look.made);
    }

    async #canUpdate(look: ComputerLook): Promise<boolean> {
        const current = look.current;

        if (
            this.#autoPaused ||
            this.#needsExplicitMaintenance(look) ||
            !current ||
            current.legacy
        ) {
            return false;
        }

        // Attaching an existing Computer to the app edge is an explicit Recreate, not an idle image update.
        if (await this.#needsAppAttachment(current)) {
            return false;
        }

        if (this.#explicitImage && !current.staged) {
            return current.image !== this.image;
        }

        const applied = await this.#applied(current);

        if (current.operatorRestored || applied.legacy) {
            return false;
        }

        return applied.input !== (await this.#futurePlan(applied.packages)).digest;
    }

    async #prepareCutover(look: ComputerLook, pending: Pending): Promise<Prepared | undefined> {
        if (!pending.automatic) {
            this.#requireCanonicalResource(look.current);
        }

        if (pending.draft && (!look.current || look.old || look.made)) {
            throw new HttpError(
                409,
                "Start or recover the current Computer before rebuilding its image.",
            );
        }

        if (!look.current || look.old || look.made) {
            // For a cold start or interrupted name transaction, prepare under the final maintenance claim.
            return { look };
        }

        const selected = pending.prepared ?? (await this.#preparePending(look.current, pending));

        if (selected === undefined) {
            if (!this.#stillWaiting(pending)) {
                return undefined;
            }

            if (this.#pending === pending) {
                this.#outcome = { state: "kept", message: this.#updatePending! };
                this.cancelMaintenance();
            }

            return undefined;
        }

        return this.#recheckPreparation(look.current, pending, selected);
    }

    #preparePending(current: Found | undefined, pending: Pending) {
        return pending.draft
            ? this.#prepareImage(current, pending.draft, false)
            : this.#maintenanceImage(pending.action, current, false);
    }

    async #recheckPreparation(
        current: Found | undefined,
        pending: Pending,
        selected: Selection,
    ): Promise<Prepared | undefined> {
        // Allow ordinary work to wake the same exact predecessor while preparation runs, never replace a new one.
        const ready = await this.#inspectUpdate();
        const predecessor = pending.predecessor ?? current?.id;

        if (
            ready.current?.id !== predecessor ||
            ready.old ||
            ready.made ||
            !this.#stillWaiting(pending)
        ) {
            if (this.#pending === pending) {
                this.cancelMaintenance();
            }

            return undefined;
        }

        pending.predecessor = predecessor;
        pending.prepared = selected;

        return { look: ready, selected, revision: pending.draft?.revision };
    }

    /** Observe the app bridge without starting, repairing, or keeping the Computer awake. */
    async appsSnapshot(options?: { fresh?: boolean }): Promise<ComputerAppsSnapshot> {
        const appNetwork = this.#appNetwork;

        if (!appNetwork) {
            return this.#emptyApps("unconfigured");
        }

        const { current } = await this.#inspectUpdate();

        if (!current?.running) {
            return this.#emptyApps("stopped", appNetwork);
        }

        if (!current.networks.includes(appNetwork) || !(await this.#appNetworkId(false))) {
            return this.#emptyApps("detached", appNetwork);
        }

        const saved = this.#appStatus;

        if (
            !options?.fresh &&
            saved?.id === current.id &&
            (saved.expiresAt ?? Infinity) > this.#now()
        ) {
            return saved.result;
        }

        const next: AppStatusRead = {
            id: current.id,
            result: this.#readApps(current.id, appNetwork),
        };

        this.#appStatus = next;

        try {
            const result = await next.result;

            next.expiresAt = result.checkedAt + APP_STATUS_MS;

            return result;
        } catch (error) {
            if (this.#appStatus === next) {
                this.#appStatus = undefined;
            }

            throw error;
        }
    }

    #emptyApps(state: ComputerAppsState, appNetwork?: string): ComputerAppsSnapshot {
        this.#appStatus = undefined;

        return {
            state,
            ...(appNetwork ? { appNetwork } : {}),
            checkedAt: this.#now(),
            ports: emptyAppSlots(),
        };
    }

    async #readApps(id: string, appNetwork: string): Promise<ComputerAppsSnapshot> {
        let output: string;

        try {
            output = await this.#docker(trustedExec(id, [...APP_RUNTIME, "--status"]));
        } catch (error) {
            if (/unrecognized arguments?: --status(?:\s|$)/.test(toError(error).message)) {
                return {
                    state: "image-outdated",
                    appNetwork,
                    checkedAt: this.#now(),
                    ports: emptyAppSlots(),
                };
            }

            throw error;
        }

        const ports = readAppPorts(output);

        return { state: "ready", appNetwork, checkedAt: this.#now(), ports };
    }

    async restartApp(port: number): Promise<ComputerAppsSnapshot> {
        if (!isComputerAppPort(port)) {
            throw new ComputerAppError("invalid-port", "Choose an app port from 12100 to 12109.");
        }

        const current = await this.#runningAppComputer();

        if (!current || this.#closed || this.#maintenance || this.#stopping) {
            throw new ComputerAppError(
                "unavailable",
                "The Computer's app network is not available.",
            );
        }

        try {
            await this.#docker(trustedExec(current.id, [...APP_RUNTIME, "--stop", String(port)]));
        } catch (error) {
            if (/App watchdog refused/.test(toError(error).message)) {
                throw new ComputerAppError(
                    "not-enrolled",
                    "The watchdog refused or could not stop this enrolled app.",
                );
            }

            throw new ComputerAppError(
                "failed",
                "Could not verify whether the app stopped; inspect the Computer's app state.",
            );
        } finally {
            this.#appStatus = undefined;
        }

        try {
            const notice = await this.#docker(trustedExec(current.id, APP_RUNTIME));

            if (notice) {
                this.#log(notice);
            }
        } catch {
            this.#appStatus = undefined;

            throw new ComputerAppError(
                "failed",
                "The app was stopped, but the watchdog could not finish.",
            );
        }

        return this.appsSnapshot({ fresh: true });
    }

    async #runningAppComputer(): Promise<Found | undefined> {
        const { current, old, made } = await this.#inspectUpdate();

        if (
            !current?.running ||
            current.legacy ||
            !this.#appNetwork ||
            !current.networks.includes(this.#appNetwork) ||
            old ||
            made ||
            (this.#attention && !this.#attention.preparationOnly)
        ) {
            return undefined;
        }

        if (!(await this.#appNetworkId())) {
            return undefined;
        }

        await this.#checkActiveBinds(current);

        return current;
    }

    async #watchApps(): Promise<void> {
        const now = this.#now();

        if (
            !this.#appNetwork ||
            this.#checkingAppWatch ||
            this.#closed ||
            this.#maintenance ||
            now < this.#appWatchDue
        ) {
            return;
        }

        this.#checkingAppWatch = true;
        this.#appWatchDue = now + APP_WATCHDOG_MS;

        try {
            const current = await this.#runningAppComputer();

            if (!current) {
                return;
            }

            if (!this.#closed && !this.#maintenance && !this.#stopping) {
                const notice = await this.#docker(trustedExec(current.id, APP_RUNTIME));

                if (notice) {
                    this.#log(notice);
                }
            }
        } catch {
            this.#log("App watchdog did not finish; inspect the Computer's app state.");
        } finally {
            this.#checkingAppWatch = false;
        }
    }

    async #maintainWhenIdle(): Promise<void> {
        const look = await this.#inspectUpdate();

        if (this.#closed || this.#maintenance || this.#starting || this.#stopping) {
            return;
        }

        if (!this.#pending && (await this.#canUpdate(look)) && !this.#pending) {
            this.#updatePending = "A new Computer recipe is ready to prepare.";
            this.#pending = { action: "restart", automatic: true };
        }

        const pending = this.#pending;

        if (pending) {
            await this.#advanceMaintenance(look, pending).catch((error: unknown) =>
                this.#idleFailure(error, pending),
            );
        } else if (
            this.#mayBeRunning &&
            this.idle() &&
            !this.#busy() &&
            !this.#needsExplicitMaintenance(look)
        ) {
            await this.stop({ ifIdle: true });
        }
    }

    #stillWaiting(pending: Pending): boolean {
        return this.#pending === pending && !this.#closed && !this.#maintenance;
    }

    async #advanceMaintenance(look: ComputerLook, pending: Pending): Promise<void> {
        const eligible =
            !pending.automatic || pending.prepared !== undefined || (await this.#canUpdate(look));

        if (!this.#stillWaiting(pending)) {
            return;
        }

        if (!eligible) {
            this.cancelMaintenance();

            return;
        }

        this.#requireMaintenancePermit(pending.permit);
        const prepared = await this.#prepareCutover(look, pending);

        if (!prepared || !this.#stillWaiting(pending)) {
            return;
        }

        const { current, made } = prepared.look;
        const running = current?.running ? current : made?.running ? made : undefined;
        const blocker = await this.#idleBlocker(running, pending);

        if (this.#stillWaiting(pending)) {
            this.#waitingFor = blocker;

            if (!blocker && !this.#busy()) {
                this.#pending = undefined;
                await this.#maintain(pending.action, prepared, pending.permit).catch(() => {});
            }
        }
    }

    async #idleBlocker(running: Found | undefined, pending: Pending): Promise<string | undefined> {
        if (running) {
            await this.refreshDesktopPrograms?.((argv) =>
                this.#docker(trustedExec(running.id, argv)),
            );
        }

        const busy = this.#busy();

        if (busy || !running) {
            return busy;
        }

        if (pending.automatic && Number.isFinite(this.#idleMs) && !this.idle()) {
            return "Waiting for the computer's idle period.";
        }

        const lastActive = this.#lastActive;

        if ((await this.#maintenanceHasWorkers(running.id)) || lastActive !== this.#lastActive) {
            return "Waiting for work in the background to finish.";
        }

        return undefined;
    }

    /** Retry pending maintenance, discover updates, or stop the idle computer. */
    watchIdle(every = 60_000): () => void {
        clearInterval(this.#idleTimer);
        const timer = setInterval(() => {
            void this.#checkIdle();
            // A long image build or a waiting request must not pause the running apps.
            void this.#watchApps();
        }, every);

        this.#idleTimer = timer;
        timer.unref();

        return () => clearInterval(timer);
    }

    /** Close the connection and stop checking; the container keeps running (a restarted server finds it). */
    async close(context: Context = BACKGROUND_CONTEXT): Promise<void> {
        this.#closed = true;
        clearInterval(this.#idleTimer);
        this.cancelMaintenance();

        for (const env of this.#envs.values()) {
            await env.cleanup(context);
        }

        this.#connection?.close();
    }

    #touch(): void {
        this.#lastActive = this.#now();
        this.#mayBeRunning = true;
    }

    /** Every request to the daemon (each file operation and command) is activity, from its start to its end. */
    #countRequests(connection: Connection): void {
        const request = connection.request.bind(connection);

        connection.request = async (...args) => {
            this.#requireAvailable();
            this.#inFlight += 1;
            this.#touch();

            try {
                return await request(...args);
            } finally {
                this.#inFlight -= 1;
                this.#lastRequest = this.#now();
                this.#touch();
            }
        };
    }

    /**
     * Whether the computer is known to be up: a request is running, or one ended in the last minute. Something that
     * only shows a detail (a session's branch) asks it only then, rather than start the computer for that.
     */
    get awake(): boolean {
        return this.#inFlight > 0 || this.#now() - this.#lastRequest < 60_000;
    }

    /** Observe files in a running computer, without creating a folder or ever calling start(). */
    async withRunningEnvironment<T>(
        cwd: string,
        context: Context,
        read: (env: ExecutionEnv) => Promise<T>,
    ): Promise<T | undefined> {
        if (inRetiredComputerWorkspaces(cwd)) {
            return undefined;
        }

        const found = await this.#inspect(this.container);

        context.abortSignal?.throwIfAborted();

        if (!found?.running || !found.ours || found.legacy || this.#maintenance || this.#closed) {
            return undefined;
        }

        // Docker exec on this exact ID fails if it stops; it cannot wake a stopped computer.
        const connection = new Connection({
            command: [
                this.#binary,
                ...this.#hostArgs,
                "exec",
                "-i",
                found.id,
                "/opt/pi-env/pi-env",
            ],
        });
        const env = new RemoteExecutionEnv({ connection, id: COMPUTER_ENV_ID, cwd });

        try {
            return await read(env);
        } finally {
            connection.close();
        }
    }
}
