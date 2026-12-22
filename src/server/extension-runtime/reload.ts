/**
 * Live editing. Extension modules are imported again when they change and installed under the same names, which
 * replaces them in one step: a tool call already running finishes on the old code, the next one uses the new code.
 * Web files only need the browsers to reload.
 *
 * Modules come from two folders: Nadi's own (`src/server/extensions/`), and the owner's drop-ins
 * (`extensions/` in the data folder), which load after them and stay off until the owner turns them on. The owner
 * can turn modules off and on from the app. A module that is off is not loaded, and turning one off uninstalls what
 * it installed; a tool call already running still finishes. What a module adds to the app (routes, a browser module,
 * commands) is kept by `ExtensionWebs` and goes in and out with its extensions.
 */
import {
    existsSync,
    type FSWatcher,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    symlinkSync,
    watch,
    writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Extension, Registry } from "@earendil-works/pi-durable";
import { describe } from "../runtime/errors.ts";
import { documentImports } from "./extension-document-imports.ts";
import { RESERVED_RENAMED_FILES } from "./extension-names.ts";
import { ExtensionWebs, NADI_API } from "./extension-web.ts";
import type { ExtensionModule, NadiHost, WebAccess } from "./host.ts";
import {
    EVALS_MODULE,
    parseGroupContribution,
    parseGroupExclusions,
    type GroupMembership,
    type GroupModule,
    type PluginModule,
} from "../nadi/tools/tool-groups.ts";

/**
 * How long a module may take to load (its import, and an async default export) before its load fails. At the server's
 * start the modules share it: once it is spent, each module after has a fifteenth of it (2 s).
 */
const LOAD_LIMIT_MS = 30_000;

/** A valid new declaration cannot hide an unsupported legacy one, or vice versa. */
function requireSupportedApi(loaded: ExtensionModule): void {
    for (const needs of [loaded.nadiApi, loaded.pocketApi]) {
        if (needs !== undefined && !(typeof needs === "number" && needs <= NADI_API)) {
            throw new Error(
                `the module needs version ${String(needs)} of Nadi's extension API, and this Nadi has ${NADI_API}: update Nadi`,
            );
        }
    }
}

/** Loads so far in this process: each import of a module gets an address of its own. */
let imports = 0;

/** Built-in extension modules, in install order. Other `.ts` files in the directory load after them, by name. */
const ORDER = [
    "prompt.ts",
    "artifacts.ts",
    "browser.ts",
    "camofox.ts",
    "diagrams.ts",
    "subagents.ts",
    "agent-teams.ts",
    "schedules.ts",
    "goals.ts",
    "background.ts",
    "antigravity.ts",
    "guard.ts",
    "codemode.ts",
    "memory.ts",
    "session-tools.ts",
    "triggers.ts",
    "gallery.ts",
    "nadi-mcp.ts",
    "nadi-evals.ts",
    "nadi-feedback.ts",
    "nadi-external-history.ts",
    "nadi-samskara.ts",
    "ask.ts",
    "secrets.ts",
    "nadi-transcription.ts",
    "nadi-vision.ts",
    "nadi-image.ts",
    "session-title.ts",
    "session-cleanup.ts",
    "nadi-apps.ts",
    "nadi-radar.ts",
    "nadi-classify.ts",
    "nadi-skill-organize.ts",
    "nadi-tools-ui.ts",
    "tool-search.ts",
];

/** Built-in module names without `.ts`, including the former names reserved against drop-in reuse. */
export const BUILT_IN_MODULES: ReadonlySet<string> = new Set(
    [...ORDER, ...RESERVED_RENAMED_FILES].map((file) => file.replace(/\.ts$/, "")),
);
/** Modules the app cannot work without: always on. */
const REQUIRED = new Set(["prompt.ts"]);
/** Built-in modules that stay off until the owner turns them on. Drop-ins all do. */
const OFF_BY_DEFAULT = new Set([
    "camofox.ts",
    "antigravity.ts",
    "guard.ts",
    "nadi-evals.ts",
    "nadi-external-history.ts",
    "nadi-samskara.ts",
    "nadi-apps.ts",
]);
const TITLES: Record<string, string> = {
    "prompt.ts": "System prompt",
    "artifacts.ts": "Artifacts",
    "browser.ts": "Browser",
    "camofox.ts": "Camofox",
    "diagrams.ts": "Diagrams",
    "subagents.ts": "Subagents",
    "agent-teams.ts": "Agent Teams",
    "schedules.ts": "Scheduled messages",
    "goals.ts": "Done when",
    "background.ts": "Background tasks",
    "antigravity.ts": "Antigravity",
    "guard.ts": "Lancet Guard",
    "codemode.ts": "Codemode",
    "memory.ts": "Memory",
    "session-tools.ts": "Main bot's session tools",
    "triggers.ts": "Triggers",
    "gallery.ts": "Extension gallery",
    "nadi-mcp.ts": "MCP Servers",
    "nadi-evals.ts": "Evals",
    "nadi-feedback.ts": "Feedback reports",
    "nadi-external-history.ts": "External history",
    "nadi-samskara.ts": "Samskara memory",
    "ask.ts": "Ask",
    "secrets.ts": "Secrets",
    "nadi-transcription.ts": "Transcription",
    "nadi-vision.ts": "Vision",
    "nadi-image.ts": "Image generation",
    "session-title.ts": "Session titles",
    "session-cleanup.ts": "Session cleanup",
    "nadi-apps.ts": "Apps",
    "nadi-radar.ts": "Radar",
    "nadi-classify.ts": "Classify",
    "nadi-skill-organize.ts": "Organize skills",
    "nadi-tools-ui.ts": "Tools page",
    "tool-search.ts": "Tool search",
};

/** Built-in modules that are mutually exclusive within a named group (at most one active at a time). */
const EXCLUSIVE_GROUPS: Readonly<Record<string, string>> = {
    "memory.ts": "memory",
    "nadi-samskara.ts": "memory",
};

/** Drop-ins may opt into an exclusive group declaratively in their leading doc comment without being imported. */
const EXCLUSIVE_GROUP_TAG = /@exclusiveGroup\s+(memory)\b/;

/**
 * Names Nadi keeps for itself, whether the module that uses them is on or off. Installing an extension, or a tool,
 * with a name already taken replaces it in place, so a drop-in that used one would quietly replace a built-in (or be
 * replaced by it when the built-in is turned on), and turning the drop-in off would remove the built-in too.
 */
// Nadi's own (approvals, bot mail, the desktop, groups) are all noid-: a drop-in of one's name would replace the guard.
export const RESERVED_EXTENSIONS = /^(pocket-.*|noid-.*|coding-tools)$/;

/** Static ownership of tool names, including modules the loader must never import while off. */
const MODULE_TOOLS = {
    "artifacts.ts": ["artifact"],
    "browser.ts": ["browser"],
    "agent-teams.ts": ["team"],
    "schedules.ts": ["schedule", "gate", "routine"],
    "triggers.ts": ["webhook", "watch_pr"],
    "background.ts": ["background"],
    "antigravity.ts": ["antigravity"],
    "codemode.ts": ["codemode"],
    "tool-search.ts": ["tool_search"],
    "memory.ts": ["memory"],
    "session-tools.ts": [
        "sessions",
        "session_read",
        "session_start",
        "session_send",
        "session_follow",
        "session_stop",
        "session_archive",
        "session_schedule",
        "approvals",
        "repo_watch",
        "session_watch_pr",
    ],
    "session-title.ts": ["session_title"],
    "ask.ts": ["ask"],
    "secrets.ts": ["request_secret", "list_secrets", "write_dotenv", "set_env"],
    "nadi-vision.ts": ["vision_analyze"],
    "nadi-image.ts": ["image"],
    "nadi-transcription.ts": ["transcribe"],
    "nadi-classify.ts": ["classify", "skill_sort_dry_run"],
    "nadi-evals.ts": ["eval_mcp", "eval_list", "eval_get", "eval_draft", "eval_run", "eval_report"],
    "nadi-feedback.ts": ["report_feedback"],
    "nadi-radar.ts": ["radar_card"],
    "nadi-external-history.ts": ["external_history_search", "external_history_read"],
    "nadi-samskara.ts": [
        "samsk_context",
        "samsk_search",
        "samsk_get",
        "samsk_health",
        "samsk_add",
        "samsk_update",
    ],
};

const BUILT_IN_TOOL_MODULES = new Map(
    Object.entries(MODULE_TOOLS).flatMap(([file, names]) =>
        names.map((name) => [name, file] as const),
    ),
);

export const BUILT_IN_TOOLS: ReadonlySet<string> = new Set([
    "read",
    "find",
    "grep",
    "ls",
    "write",
    "edit",
    "bash",
    ...BUILT_IN_TOOL_MODULES.keys(),
    // Retired (`team` runs quick workers now): still reserved, since old grants of it upgrade to `team`.
    "subagent",
    // Nadi's bot mail and delegation, overseer, own settings, and desktop.
    "bot_delegate",
    "bot_brief",
    "bot_create",
    "bot_update",
    "bot_archive",
    "bot_settings",
    "chat_search",
    "desktop",
    "computer_maintenance",
]);

/** Nadi's own modules, or the owner's from the drop-in folder. */
export type ModuleSource = "built-in" | "drop-in";

export interface ExtensionInfo {
    file: string;
    title: string;
    source: ModuleSource;
    /** Where a drop-in's file is. */
    path?: string;
    /** The first sentence of the module's doc comment. */
    summary: string;
    enabled: boolean;
    required: boolean;
    /** Mutually exclusive group name (e.g. "memory"): enabling this module disables other modules in the group. */
    exclusiveGroup?: string;
    /**
     * What the module installed: each extension's tools (and which of them say they only read), the hooks' handlers,
     * prompt sections, and the tools and sections it wraps (`tool bash`).
     */
    extensions: {
        name: string;
        tools: string[];
        readOnlyTools: string[];
        hooks: string[];
        sections: string[];
        wraps: string[];
    }[];
    /**
     * What it adds to the app: its routes (`GET status`), who loads its browser module, when it has one, the widest
     * access of the two, and its commands (`conversation /name`, `global /name`).
     */
    web?: { routes: string[]; client?: WebAccess; access?: WebAccess; commands?: string[] };
    /** Why the module is not loaded, when it failed. */
    error?: string;
}

type Module = { file: string; directory: string; source: ModuleSource };
type LoadedModule = ExtensionModule & GroupExports;
type StartupImports = ReadonlyMap<string, Promise<LoadedModule>>;

function moduleUrl(module: Module): string {
    return pathToFileURL(join(module.directory, module.file)).href;
}

type GroupExports = Pick<ExtensionModule, "toolGroups"> & { toolGroupExclude?: unknown };

/** Extension modules in a folder: `.ts` files, except tests and files starting with `_`. A missing folder has none. */
function moduleFiles(directory: string): string[] {
    try {
        return readdirSync(directory).filter(
            (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.startsWith("_"),
        );
    } catch {
        return [];
    }
}

function dropInNameTaken(file: string, builtIn: readonly string[]): boolean {
    return RESERVED_RENAMED_FILES.has(file) || builtIn.includes(file);
}

/**
 * Make the drop-in folder, with a `node_modules` link to Nadi's own packages. Drop-ins then import
 * `@earendil-works/pi-durable` and the rest as built-in modules do, and get the very modules the server runs. A
 * `node_modules` folder the owner made there stays as it is; a link to another place is replaced.
 */
export function prepareDropInFolder(directory: string, appModules: string): void {
    mkdirSync(directory, { recursive: true });
    // A junction on Windows: no administrator rights needed.
    keepLink(
        join(directory, "node_modules"),
        appModules,
        process.platform === "win32" ? "junction" : "dir",
    );
}

/** The first line of a copy of the types that Nadi made where it cannot link: it refreshes only such a copy. */
const TYPES_COPY =
    "// Nadi refreshes this copy of its public types at each start. Edits here are lost.\n";
const LEGACY_TYPES_COPY =
    "// A copy of Pi Pocket's types/pocket.d.ts: Pi Pocket refreshes it at each start. Edits here are lost.\n";
const DEPRECATED_TYPES =
    "// Deprecated Nadi compatibility types; import ./_nadi.d.ts for new modules.\n" +
    'export type * from "./_nadi.d.ts";\n' +
    'export type { Nadi as Pocket } from "./_nadi.d.ts";\n';

/**
 * Link `_nadi.d.ts` and the compatibility `_pocket.d.ts` to Nadi's public types, so a drop-in imports them
 * from beside it on any machine. The leading `_` keeps them from loading as modules. Only known managed links and
 * copies are replaced; even a broken owner link is left alone. Where a canonical link cannot be made, use a managed
 * copy. The compatibility entry always re-exports the canonical file from beside it.
 */
export function linkTypes(directory: string, types: string): void {
    linkTypeFile(join(directory, "_nadi.d.ts"), types);
    linkTypeFile(join(directory, "_pocket.d.ts"), types, true);
}

/** Determine what the startup writer owns without following a link or changing any entry. */
function typeEntry(link: string, types: string, deprecated: boolean) {
    let found: ReturnType<typeof lstatSync>;

    try {
        found = lstatSync(link);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return "missing";
        }

        throw error;
    }

    if (found.isSymbolicLink() && deprecated) {
        const target = resolve(dirname(link), readlinkSync(link));

        if (target === types || target === join(dirname(types), "pocket.d.ts")) {
            return "old-link";
        }
    }

    if (found.isFile()) {
        const content = readFileSync(link, "utf8");

        if (
            content.startsWith(TYPES_COPY) ||
            content.startsWith(LEGACY_TYPES_COPY) ||
            content === DEPRECATED_TYPES
        ) {
            return "managed-copy";
        }
    }

    return "owner";
}

function linkTypeFile(link: string, types: string, deprecated = false): void {
    const entry = typeEntry(link, types, deprecated);

    if (entry === "owner") {
        return;
    }

    if (entry === "old-link") {
        rmSync(link, { force: true });
    }

    if (entry === "missing" && !deprecated && process.platform !== "win32") {
        try {
            symlinkSync(types, link, "file");

            return;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EPERM") {
                throw error;
            }
        }
    }

    copyTypes(link, types, deprecated);
}

/** Write the managed declaration or compatibility entry, unless it is the same already. */
function copyTypes(link: string, types: string, deprecated: boolean): void {
    const content = deprecated ? DEPRECATED_TYPES : TYPES_COPY + readFileSync(types, "utf8");

    try {
        if (readFileSync(link, "utf8") === content) {
            return;
        }
    } catch {
        // Missing: written below.
    }

    writeFileSync(link, content);
}

/** Make `link` lead to `target`, unless it does already, or is a file or folder of its own. */
function keepLink(link: string, target: string, type: "dir" | "file" | "junction"): void {
    let current: string | undefined;

    try {
        if (!lstatSync(link).isSymbolicLink()) {
            return;
        }

        current = realpathSync(link);
    } catch {
        // Missing, or a link to nowhere: made below.
    }

    if (current === realpathSync(target)) {
        return;
    }

    rmSync(link, { force: true });
    symlinkSync(target, link, type);
}

export class ExtensionLoader {
    readonly #registry: Registry;
    readonly #host: NadiHost;
    readonly #builtIn: string;
    readonly #dropIn: string | undefined;
    readonly #choice: (file: string) => boolean | undefined;
    readonly #webs: ExtensionWebs;
    /** Extension names each file installed, to uninstall the ones a new version no longer provides. */
    readonly #installed = new Map<string, Extension[]>();
    readonly #groups = new Map<string, { groups: GroupMembership; excluded: Set<string> }>();
    readonly #errors = new Map<string, string>();
    readonly #timers = new Map<string, NodeJS.Timeout>();
    /** Drop-ins already reported for having a built-in module's name, so each is reported once. */
    readonly #clashes = new Set<string>();
    readonly #watchers: FSWatcher[] = [];
    readonly #notify: (level: "info" | "warning" | "error", message: string) => void;
    /**
     * Each file's latest load, counted. A load counts only while it is the latest: one that finishes after a newer load
     * started, or after the module was turned off or removed, or after the server began to stop, installs nothing.
     */
    readonly #generations = new Map<string, number>();
    readonly #loadLimitMs: number;
    readonly #stopDocumentImports: () => void;
    /** The folder of each file's latest load: its removal from that folder takes that version away. */
    readonly #sources = new Map<string, string>();
    /** How to end each load still waiting for its module: the server stopping ends them. */
    readonly #waiting = new Set<() => void>();
    /** Modules currently staged for rollback-safe exclusive swap before their config choice commits. */
    readonly #staged = new Set<string>();
    /** Exclusive group pinned at install time so hot-editing a drop-in cannot bypass exclusivity mid-run. */
    readonly #installedGroups = new Map<string, string | undefined>();
    readonly #persistChoices: ((updates: Record<string, boolean>) => void) | undefined;
    #closed = false;

    /**
     * `folders` are where the built-in modules and the owner's drop-ins are. `choice` says whether the owner turned a
     * module on (true) or off (false), or never chose (undefined, so the module's default applies). It is read again
     * on every load. `webs` keeps what modules add to the app. `notify` tells about modules (loaded, failed, removed):
     * the owner's, as a module's errors can name the server's folders or quote what a provider said.
     */
    constructor(
        registry: Registry,
        host: NadiHost,
        folders: { builtIn: string; dropIn?: string },
        choice: (file: string) => boolean | undefined = () => undefined,
        options: {
            webs?: ExtensionWebs;
            notify?: (level: "info" | "warning" | "error", message: string) => void;
            persistChoices?: (updates: Record<string, boolean>) => void;
            /** How long a load may take; tests make it short. */
            loadLimitMs?: number;
        } = {},
    ) {
        this.#registry = registry;
        this.#host = host;
        this.#builtIn = folders.builtIn;
        this.#dropIn = folders.dropIn;
        this.#choice = choice;
        this.#webs = options.webs ?? new ExtensionWebs();
        this.#notify = options.notify ?? ((level, message) => host.notice(level, message));
        this.#persistChoices = options.persistChoices;
        this.#loadLimitMs = options.loadLimitMs ?? LOAD_LIMIT_MS;
        this.#stopDocumentImports =
            this.#dropIn === undefined
                ? () => {}
                : documentImports(this.#dropIn, (message) => this.#notify("warning", message));
    }

    /** Every module, built-in ones first in install order. A drop-in with a built-in's name is left out. */
    #modules(): Module[] {
        const present = moduleFiles(this.#builtIn);
        const builtIn = [
            ...ORDER.filter((file) => present.includes(file)),
            ...present.filter((file) => !ORDER.includes(file)).sort(),
        ];
        const dropIns = this.#dropIn === undefined ? [] : moduleFiles(this.#dropIn).sort();

        return [
            ...builtIn.map((file) => ({
                file,
                directory: this.#builtIn,
                source: "built-in" as const,
            })),
            ...dropIns
                .filter((file) => !dropInNameTaken(file, builtIn))
                .map((file) => ({ file, directory: this.#dropIn!, source: "drop-in" as const })),
        ];
    }

    #module(file: string): Module | undefined {
        return this.#modules().find((module) => module.file === file);
    }

    /** Tell the owner about drop-ins that have a built-in module's name, each once: they are never loaded. */
    #reportClashes(): void {
        if (this.#dropIn === undefined) {
            return;
        }

        const builtIn = moduleFiles(this.#builtIn);

        for (const file of moduleFiles(this.#dropIn)) {
            if (!dropInNameTaken(file, builtIn) || this.#clashes.has(file)) {
                continue;
            }

            this.#clashes.add(file);
            this.#notify(
                "warning",
                `The drop-in extension ${file} uses a reserved built-in name and is not loaded. Rename it.`,
            );
        }
    }

    #isOn(module: Module): boolean {
        return (
            REQUIRED.has(module.file) ||
            (this.#choice(module.file) ??
                (module.source === "built-in" && !OFF_BY_DEFAULT.has(module.file)))
        );
    }

    disabledToolModule(name: string): string | undefined {
        const file = BUILT_IN_TOOL_MODULES.get(name);

        return file === undefined ? undefined : this.disabledModuleTitle(file);
    }

    disabledModuleTitle(file: string): string | undefined {
        const module = this.#module(file);

        return module?.source === "built-in" && !this.#isOn(module)
            ? titleOf(module.file)
            : undefined;
    }

    enabled(file: string): boolean {
        const module = this.#module(file);

        return module !== undefined && this.#isOn(module);
    }

    files(): string[] {
        return this.#modules().map((module) => module.file);
    }

    #groupOf(module: Module): string | undefined {
        return this.#installedGroups.has(module.file)
            ? this.#installedGroups.get(module.file)
            : exclusiveGroupOf(module);
    }

    exclusiveGroup(file: string): string | undefined {
        const module = this.#module(file);

        return module === undefined ? undefined : this.#groupOf(module);
    }

    /** Enabled peers in the same exclusive group (excluding `exceptFile`). */
    activeInExclusiveGroup(group: string, exceptFile?: string): string[] {
        return this.#modules()
            .filter(
                (module) =>
                    module.file !== exceptFile &&
                    this.#groupOf(module) === group &&
                    this.#isOn(module),
            )
            .map((module) => module.file);
    }

    async #loadStartupModule(
        file: string,
        spent: number,
        warming: StartupImports,
    ): Promise<boolean> {
        try {
            await this.#load(
                file,
                false,
                Math.max(spent, Date.now() + this.#loadLimitMs / 15),
                warming,
            );

            return true;
        } catch (error) {
            if (error instanceof Overtaken) {
                return false;
            }

            this.#errors.set(file, describe(error));
            this.#notify("error", `Extension ${file} failed to load: ${describe(error)}`);

            return false;
        }
    }

    /**
     * Order enabled members of an exclusive group by startup priority: explicit owner enables
     * (`choice === true`) beat default-on modules; ties go to the later module in load order.
     */
    #startupOrder(members: readonly Module[]): Module[] {
        const explicit = members.filter((module) => this.#choice(module.file) === true).reverse();
        const implicit = members.filter((module) => this.#choice(module.file) !== true).reverse();

        return [...explicit, ...implicit];
    }

    /** Load an exclusive group's first working candidate, then persist every other member off. */
    async #loadExclusiveGroup(
        members: readonly Module[],
        spent: number,
        updates: Record<string, boolean>,
        warming: StartupImports,
    ): Promise<void> {
        const ordered = this.#startupOrder(members);

        for (let index = 0; index < ordered.length; index++) {
            if (this.#closed) {
                return;
            }

            const candidate = ordered[index]!;

            if (await this.#loadStartupModule(candidate.file, spent, warming)) {
                for (const displaced of ordered.filter((_, i) => i !== index)) {
                    updates[displaced.file] = false;
                }

                return;
            }
        }
    }

    #enabledByExclusiveGroup(modules: readonly Module[]): Map<string, Module[]> {
        const grouped = new Map<string, Module[]>();

        for (const module of modules) {
            const group = this.#isOn(module) ? exclusiveGroupOf(module) : undefined;

            if (group !== undefined) {
                const list = grouped.get(group) ?? [];

                list.push(module);
                grouped.set(group, list);
            }
        }

        return grouped;
    }

    #persistExclusiveUpdates(updates: Record<string, boolean>): void {
        if (Object.keys(updates).length === 0 || this.#persistChoices === undefined) {
            return;
        }

        try {
            this.#persistChoices(updates);
        } catch (error) {
            this.#notify(
                "warning",
                `Could not persist exclusive extension resolution: ${describe(error)}`,
            );
        }
    }

    /** Load every module that is on. A module that fails to load at startup is reported and skipped. */
    async loadAll(): Promise<void> {
        this.#reportClashes();
        const modules = this.#modules();
        const grouped = this.#enabledByExclusiveGroup(modules);

        // One limit for them all: modules that hang cannot each hold up the start by the whole of it.
        const spent = Date.now() + this.#loadLimitMs;
        const updates: Record<string, boolean> = {};
        const handledGroups = new Set<string>();
        const warming = new Map<string, Promise<LoadedModule>>();

        if (this.#closed) {
            return;
        }

        for (const module of modules) {
            if (module.source === "built-in" && this.#isOn(module)) {
                const url = moduleUrl(module);

                warming.set(url, import(url) as Promise<LoadedModule>);
            }
        }

        // Observe early rejections now, without waiting for any later import before installing the earlier modules.
        // Each load still reports its own failure in order and uses the existing deadline and exclusive priority.
        void Promise.allSettled(warming.values());

        for (const module of modules) {
            // The server stopping during its start: the modules not loaded yet stay so.
            if (this.#closed) {
                return;
            }

            if (!this.#isOn(module)) {
                continue;
            }

            const group = exclusiveGroupOf(module);
            const peers = group === undefined ? undefined : grouped.get(group);

            if (peers !== undefined && peers.length > 1) {
                if (!handledGroups.has(group!)) {
                    handledGroups.add(group!);
                    await this.#loadExclusiveGroup(peers, spent, updates, warming);
                }

                continue;
            }

            await this.#loadStartupModule(module.file, spent, warming);
        }

        this.#persistExclusiveUpdates(updates);
    }

    /**
     * Stage and load `file` before committing the choice and uninstalling exclusive `peers`.
     * If loading or `commitChoices()` fails, `peers` remain loaded and any staged install is rolled back.
     */
    async swapEnable(
        file: string,
        peers: readonly string[],
        commitChoices: () => void,
    ): Promise<void> {
        if (!this.files().includes(file)) {
            throw new Error(`There is no extension module ${file}`);
        }

        this.#staged.add(file);

        let installed = false;

        try {
            const loaded = await this.#reload(file);

            if (loaded === undefined) {
                throw new Error(`Enabling ${file} was superseded before it finished loading.`);
            }

            installed = true;
            commitChoices();
        } catch (error) {
            if (installed) {
                this.#uninstall(file);
            }

            throw error;
        } finally {
            this.#staged.delete(file);
        }

        for (const peer of peers) {
            if (peer !== file) {
                this.#uninstall(peer);
            }
        }
    }

    /**
     * Install a module that was turned on, or uninstall one that was turned off (after `choice` already says so).
     * Throws when a module that was turned on fails to load; it stays on, and the error shows in `list()`.
     */
    async apply(file: string): Promise<void> {
        if (!this.files().includes(file)) {
            throw new Error(`There is no extension module ${file}`);
        }

        if (this.enabled(file)) {
            await this.reload(file);

            return;
        }

        this.#uninstall(file);
    }

    #uninstall(file: string): void {
        // A load still running for it installs nothing.
        this.#generation(file);
        this.#sources.delete(file);

        for (const extension of this.#installed.get(file) ?? []) {
            try {
                this.#registry.uninstall(extension);
            } catch (error) {
                // A listener that threw: the registry changed all the same. What the module added to the app goes too.
                this.#notify(
                    "warning",
                    `Uninstalling the extension ${extension.name} reported: ${describe(error)}`,
                );
            }
        }

        this.#webs.remove(file);
        this.#installed.delete(file);
        this.#installedGroups.delete(file);
        this.#groups.delete(file);
        this.#errors.delete(file);
    }

    /**
     * Import a module again and install what it builds. When a newer load (or turning the module off) overtakes this
     * one, it installs nothing and answers what is installed: the newer one reports for itself.
     */
    async reload(file: string): Promise<Extension[]> {
        return (await this.#reload(file)) ?? this.#installed.get(file) ?? [];
    }

    /** `reload`, answering nothing when a newer load overtook this one. */
    async #reload(file: string): Promise<Extension[] | undefined> {
        try {
            return await this.#load(file, true);
        } catch (error) {
            if (error instanceof Overtaken) {
                return undefined;
            }

            this.#errors.set(file, describe(error));

            throw error;
        }
    }

    /** Start a file's next load, or end the one running: the number of the load that counts from now. */
    #generation(file: string): number {
        const next = (this.#generations.get(file) ?? 0) + 1;

        this.#generations.set(file, next);

        return next;
    }

    /** Whether a load still counts: no newer load started, the module was not turned off or removed, the server runs. */
    #isLatest(file: string, generation: number): boolean {
        return !this.#closed && this.#generations.get(file) === generation;
    }

    /** Throw when a load no longer counts. */
    #stillLatest(file: string, generation: number): void {
        if (!this.#isLatest(file, generation)) {
            throw new Overtaken(file);
        }
    }

    toolGroups(): GroupModule[] {
        return this.#modules().map((module) => ({
            file: module.file,
            status: this.#groupStatus(module),
            groups: this.#isOn(module)
                ? structuredClone(this.#groups.get(module.file)?.groups ?? {})
                : {},
        }));
    }

    pluginTools(): PluginModule[] {
        const installed = new Set(this.#registry.snapshot().installed());

        return this.#modules().map((module) => ({
            file: module.file,
            status: this.#groupStatus(module),
            tools: this.#isOn(module) ? this.#ownedPluginTools(module.file, installed) : [],
        }));
    }

    /** Every extension module with all local tools it installs (including `toolGroupExclude` tools) for Edit bot → Extensions. */
    extensionToolModules(): {
        file: string;
        title: string;
        summary: string;
        source: Module["source"];
        status: GroupModule["status"];
        tools: string[];
    }[] {
        const installed = new Set(this.#registry.snapshot().installed());

        return this.#modules().map((module) => ({
            file: module.file,
            title: titleOf(module.file),
            summary: summary(join(module.directory, module.file)),
            source: module.source,
            status: this.#groupStatus(module),
            tools: this.#isOn(module) ? this.#allOwnedTools(module.file, installed) : [],
        }));
    }

    #allOwnedTools(file: string, installed: ReadonlySet<Extension>) {
        return [
            ...new Set(
                (this.#installed.get(file) ?? [])
                    .filter(
                        (extension) =>
                            installed.has(extension) &&
                            (file !== EVALS_MODULE || extension.name === "noid-evals"),
                    )
                    .flatMap(({ tools }) => (tools ?? []).map(({ name }) => name)),
            ),
        ];
    }

    #ownedPluginTools(file: string, installed: ReadonlySet<Extension>) {
        const excluded = this.#groups.get(file)?.excluded;

        return this.#allOwnedTools(file, installed).filter((name) => !excluded?.has(name));
    }

    #groupStatus(module: Module): GroupModule["status"] {
        if (!this.#isOn(module)) {
            return "disabled";
        }

        if (!this.#installed.has(module.file)) {
            return "unavailable";
        }

        return this.#errors.has(module.file) ? "reload-failed" : "active";
    }

    list(): ExtensionInfo[] {
        return this.#modules().map((module) => {
            const { file } = module;
            const error = this.#errors.get(file);
            const web = this.#webs.describe(file);
            const group = this.#groupOf(module);

            return {
                file,
                title: titleOf(file),
                source: module.source,
                ...(module.source === "drop-in" ? { path: join(module.directory, file) } : {}),
                summary: summary(join(module.directory, file)),
                enabled: this.#isOn(module),
                required: REQUIRED.has(file),
                ...(group === undefined ? {} : { exclusiveGroup: group }),
                extensions: (this.#installed.get(file) ?? []).map(declared),
                ...(web === undefined ? {} : { web }),
                ...(error === undefined ? {} : { error }),
            };
        });
    }

    /**
     * The tools the built-in modules mark read-only (`readOnlyHint`), as their own definitions say: a drop-in's wrap can
     * change what a tool looks like to the agent, not these.
     */
    readOnlyBuiltIns(): Set<string> {
        const names = new Set<string>();

        for (const module of this.#modules()) {
            if (module.source !== "built-in") {
                continue;
            }

            for (const extension of this.#installed.get(module.file) ?? []) {
                for (const tool of declared(extension).readOnlyTools) {
                    names.add(tool);
                }
            }
        }

        return names;
    }

    extensionNames(): string[] {
        return [...this.#installed.values()].flat().map((extension) => extension.name);
    }

    async #load(
        file: string,
        cacheBust: boolean,
        until?: number,
        warming?: StartupImports,
    ): Promise<Extension[]> {
        const module = this.#module(file);

        if (module === undefined) {
            throw new Error(`There is no extension module ${file}`);
        }

        // Nothing loads once the server stops, and a module that is off never runs: the name may lead to the other
        // folder's module by now (a built-in removed while the server starts leaves its drop-in), whose choice counts.
        if (this.#closed || (!this.#isOn(module) && !this.#staged.has(file))) {
            throw new Overtaken(file);
        }

        const generation = this.#generation(file);
        // Its own limit, or less when the server's start has spent the shared one.
        const deadline = Math.min(Date.now() + this.#loadLimitMs, until ?? Infinity);

        this.#sources.set(file, module.directory);

        try {
            return await this.#build(module, generation, cacheBust, deadline, warming);
        } catch (error) {
            // A load that no longer counts fails quietly too: the newer load, or the module turned off, says what holds.
            if (!(error instanceof Overtaken) && !this.#isLatest(file, generation)) {
                throw new Overtaken(file);
            }

            throw error;
        }
    }

    async #build(
        module: Module,
        generation: number,
        cacheBust: boolean,
        deadline: number,
        warming?: StartupImports,
    ): Promise<Extension[]> {
        const { file } = module;
        // A load waits for the module (its import, and an async default export), but not forever: one that never settles
        // would hold up the server's start, and every load after it.
        const url =
            moduleUrl(module) +
            // Each load its own address, or a second load in the same millisecond would get the first one's module.
            (cacheBust ? `?v=${Date.now()}-${++imports}` : "");
        const importing = warming?.get(url) ?? (import(url) as Promise<LoadedModule>);
        const loaded = await this.#within(importing, deadline, file);

        // The import can take a while (a module may wait at its top level): the module may be off by now, or edited.
        this.#stillLatest(file, generation);

        if (typeof loaded.default !== "function") {
            throw new Error("the module has no default export function");
        }

        requireSupportedApi(loaded);

        // What it adds to the app counts only once it installed; a version that fails leaves the one before in place,
        // and what it set up (its cleanups) goes. The new version starts before the old one's cleanups run.
        const { part, web } = this.#webs.stage(
            file,
            module.directory,
            titleOf(file),
            module.source === "built-in",
        );
        let committed = false;

        try {
            // Built-in modules have internal services that are not part of the drop-in API.
            const host = module.source === "drop-in" ? withoutClassify(this.#host) : this.#host;
            const returned = loaded.default(host, web) as unknown;
            // An async default export: it may register until it settles.
            const built = isThenable(returned)
                ? await this.#within(Promise.resolve(returned), deadline, file)
                : returned;

            this.#stillLatest(file, generation);

            const extensions = moduleExtensions(built, part.empty && part.disposers.length === 0);
            const installed = this.#install(module, extensions, loaded, part);

            committed = true;

            return installed;
        } finally {
            if (!committed) {
                this.#webs.discard(part);
            }
        }
    }

    #checkExclusiveInstall(file: string, group: string | undefined): void {
        if (group === undefined || this.#staged.has(file)) {
            return;
        }

        for (const [peer, installedGroup] of this.#installedGroups) {
            if (peer !== file && installedGroup === group) {
                throw new Error(`${peer} is already active in the ${group} exclusive group.`);
            }
        }
    }

    #install(
        module: Module,
        extensions: Extension[],
        exports: GroupExports,
        part: ReturnType<ExtensionWebs["stage"]>["part"],
    ) {
        const { file, source } = module;
        const group = this.#groupOf(module);
        const previous = this.#installed.get(file) ?? [];

        this.#checkExclusiveInstall(file, group);

        if (source === "drop-in") {
            this.#checkNames(file, extensions);
        }

        // Validate against tools this replacement actually registers, not wraps or Durable metadata.
        const installed = source === "drop-in" ? extensions.map(keepsContent) : extensions;
        const tools = installed.flatMap((extension) => declared(extension).tools);
        const owned = new Set(tools);
        const groups = parseGroupContribution(exports.toolGroups, owned);
        const excluded = parseGroupExclusions(exports.toolGroupExclude, owned);

        this.#checkContributedNames(file, tools, groups);

        this.#webs.check(part);
        this.#replace(installed, previous);
        this.#webs.commit(part, tools);
        this.#installed.set(file, installed);
        this.#installedGroups.set(file, group);
        this.#groups.set(file, { groups, excluded });
        this.#errors.delete(file);

        return installed;
    }

    /**
     * `promise`, or a failure once `deadline` passed. The load then has failed, whatever the module does later: what it
     * staged is discarded, and what it would return is never installed.
     */
    async #within<T>(promise: Promise<T>, deadline: number, file: string): Promise<T> {
        let timer: NodeJS.Timeout | undefined;

        let stop = () => {};

        const late = new Promise<never>((_resolve, reject) => {
            // The server stopping: the load ends now, as one that no longer counts.
            stop = () => reject(new Overtaken(file));
            timer = setTimeout(
                () => {
                    reject(
                        new Error(
                            `it did not finish loading in time (${this.#loadLimitMs / 1000} s at most, less at the server's start): a module must not wait for long while it loads`,
                        ),
                    );
                },
                Math.max(0, deadline - Date.now()),
            );
        });

        this.#waiting.add(stop);

        // The server stopped before this load began to wait: it ends now too.
        if (this.#closed) {
            stop();
        }

        try {
            return await Promise.race([promise, late]);
        } finally {
            clearTimeout(timer);
            this.#waiting.delete(stop);
        }
    }

    /**
     * Put a version's extensions in place of the previous version's, all or none: when the registry refuses one, or a
     * listener of it throws, the registry is put back as it was before, every extension in its place.
     */
    #replace(extensions: readonly Extension[], previous: readonly Extension[]): void {
        const before = this.#registry.snapshot().installed();

        try {
            for (const extension of extensions) {
                this.#registry.install(extension);
            }

            for (const old of previous) {
                if (!extensions.some((extension) => extension.name === old.name)) {
                    this.#registry.uninstall(old);
                }
            }
        } catch (error) {
            this.#restore(before);

            throw error;
        }
    }

    /**
     * Make the registry hold `before` again, in its order: from the first place it differs, take out what is there
     * (last first), then put back what was (in order). Taking out first frees what the extensions own (a task's name),
     * so putting them back meets no clash.
     */
    #restore(before: readonly Extension[]): void {
        const now = () => this.#registry.snapshot().installed();

        // A listener that throws once the registry changed: what counts is what it holds after.
        const quietly = (change: () => void) => {
            try {
                change();
            } catch {
                // Checked below.
            }
        };

        const current = now();
        let from = 0;

        while (from < before.length && current[from] === before[from]) {
            from++;
        }

        for (const extension of current.slice(from).reverse()) {
            quietly(() => this.#registry.uninstall(extension));
        }

        for (const extension of before.slice(from)) {
            quietly(() => this.#registry.install(extension));
        }

        const after = now();

        if (after.length !== before.length || after.some((each, at) => each !== before[at])) {
            this.#notify(
                "error",
                "Could not put the extensions back as they were: restart the server to load them again",
            );
        }
    }

    /**
     * Refuse a drop-in that would take a name Nadi keeps, or one another module installed: installing it would
     * replace that one. Throws before anything is installed, so a version that loaded before keeps running.
     */
    #checkNames(file: string, extensions: readonly Extension[]): void {
        const owners = new Map<string, string>();
        const tools = this.#otherRegisteredTools(file);

        for (const [other, installed] of this.#installed) {
            if (other === file) {
                continue;
            }

            for (const extension of installed) {
                owners.set(extension.name, other);

                for (const tool of extension.tools ?? []) {
                    tools.set(tool.name, other);
                }
            }
        }

        for (const extension of extensions) {
            if (RESERVED_EXTENSIONS.test(extension.name)) {
                throw new Error(
                    `the extension name ${extension.name} is Nadi's own: give it a name of your own`,
                );
            }

            if (owners.has(extension.name)) {
                throw new Error(
                    `${owners.get(extension.name)} already installs an extension named ${extension.name}: give it a name of your own`,
                );
            }

            for (const tool of extension.tools ?? []) {
                if (BUILT_IN_TOOLS.has(tool.name)) {
                    throw new Error(
                        `the tool name ${tool.name} is a built-in tool's: give it a name of your own`,
                    );
                }

                if (tools.has(tool.name)) {
                    throw new Error(
                        `${tools.get(tool.name)} already has a tool named ${tool.name}: give it a name of your own`,
                    );
                }
            }
        }
    }

    #checkContributedNames(file: string, tools: string[], groups: GroupMembership) {
        const others = this.#otherRegisteredTools(file);
        const newClaims = new Set(Object.values(groups).flat());
        const otherClaims = new Set(
            [...this.#groups]
                .filter(([owner]) => owner !== file)
                .flatMap(([, { groups }]) => Object.values(groups).flat()),
        );
        const conflict = tools.find(
            (name) => otherClaims.has(name) || (newClaims.has(name) && others.has(name)),
        );

        if (conflict !== undefined) {
            throw new Error(
                `the contributed tool name ${conflict} is already installed by another module`,
            );
        }
    }

    #otherRegisteredTools(file: string) {
        const tools = new Map<string, string>();
        const ownExtensions = new Set(this.#installed.get(file)?.map(({ name }) => name));

        for (const { tool, extension } of this.#registry.snapshot().tools()) {
            if (!ownExtensions.has(extension.name)) {
                tools.set(tool.name, extension.name);
            }
        }

        return tools;
    }

    /** Watch both folders and reload a module shortly after it changes. Keeps the old code when the new one fails. */
    watch(): void {
        this.#webs.watch();

        for (const directory of [this.#builtIn, this.#dropIn]) {
            if (directory === undefined) {
                continue;
            }

            try {
                this.#watchers.push(
                    watch(
                        directory,
                        (_event, name) =>
                            name !== null && this.#changed(basename(name.toString()), directory),
                    ),
                );
            } catch (error) {
                this.#notify(
                    "warning",
                    `Extensions in ${directory} are not reloaded when edited: ${describe(error)}`,
                );
            }
        }
    }

    #changed(file: string, directory: string): void {
        // A browser module's file, or its folder: tabs load the new version.
        this.#webs.touched(directory, file);

        if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file.startsWith("_")) {
            return;
        }

        if (directory === this.#dropIn) {
            this.#reportClashes();
        }

        // A moment later, for an edit and a removal alike: an editor that saves by writing a new file and renaming it
        // over the old one removes the file for an instant, and that is no removal. One wait for each file in each
        // folder: a built-in's edit and a drop-in's of the same name do not share one.
        const key = `${directory}\0${file}`;

        clearTimeout(this.#timers.get(key));
        this.#timers.set(
            key,
            setTimeout(() => {
                this.#timers.delete(key);
                this.#settle(file, directory);
            }, 300),
        );
    }

    /** After a module's file changed: take away a drop-in that is gone, or load the new version of one that is on. */
    #settle(file: string, directory: string): void {
        const module = this.#module(file);

        // Gone from the folder its version came from (or from both folders): that version goes, and a load of it still
        // running (its first, say) installs nothing. A module of that name in the other folder is not loaded by this.
        if (
            !existsSync(join(directory, file)) &&
            (module === undefined || this.#sources.get(file) === directory)
        ) {
            const installed = this.#installed.has(file);

            this.#uninstall(file);

            if (installed) {
                this.#notify(
                    "info",
                    directory === this.#dropIn
                        ? `Removed the drop-in extension ${file}.`
                        : `Removed the extension module ${file}.`,
                );
            }

            return;
        }

        // A module that is off stays off when its file is edited; turning it on loads the new code.
        if (module?.directory !== directory || !this.enabled(file)) {
            return;
        }

        const loaded = this.#installed.has(file);

        this.#reload(file).then(
            (extensions) => {
                if (extensions !== undefined) {
                    this.#notify(
                        "info",
                        `Reloaded ${file}: ${extensions.map((extension) => extension.name).join(", ") || "it adds to the app"}`,
                    );
                }
            },
            (error: unknown) =>
                this.#notify(
                    "error",
                    loaded
                        ? `Kept the previous ${file}; the edited one failed to load: ${describe(error)}`
                        : `${file} failed to load: ${describe(error)}`,
                ),
        );
    }

    /** Stop watching, and run every module's cleanups: settles once they finished, the ones that wait included. */
    close(): Promise<void> {
        // Loads still running install nothing, and those waiting for their module end now.
        this.#closed = true;
        this.#stopDocumentImports();

        for (const stop of this.#waiting) {
            stop();
        }

        for (const watcher of this.#watchers) {
            watcher.close();
        }

        for (const timer of this.#timers.values()) {
            clearTimeout(timer);
        }

        return this.#webs.close();
    }
}

function moduleExtensions(built: unknown, empty: boolean): Extension[] {
    const extensions = (built == null ? [] : Array.isArray(built) ? built : [built]) as Extension[];

    if (built == null && empty) {
        throw new Error(
            "the module returned no extensions and added nothing to the app: return its extensions",
        );
    }

    const names = extensions.map((extension) => extension?.name);

    if (names.some((name) => typeof name !== "string" || name === "")) {
        throw new Error("the module returns an extension without a name");
    }

    const twice = names.find((name, index) => names.indexOf(name) !== index);

    if (twice !== undefined) {
        throw new Error(`the module returns two extensions named ${twice}`);
    }

    return extensions;
}

/** A load that a newer one, or turning the module off, overtook: it installs nothing, and is no failure. */
class Overtaken extends Error {
    constructor(file: string) {
        super(`a newer load of ${file} replaced this one`);
    }
}

/**
 * Pi Durable 1.2 renamed a tool result's `content` to `output`. A drop-in written before still returns `content`, and
 * would give the model nothing: read it as `output`, so those modules keep working.
 */
function keepsContent(extension: Extension): Extension {
    if (extension.tools === undefined) {
        return extension;
    }

    const tools = extension.tools.map((tool) =>
        withValues(tool, {
            execute: async (...args: Parameters<typeof tool.execute>) => {
                const result = await tool.execute(...args);

                if (typeof result !== "object" || result === null) {
                    return result;
                }

                const { content, ...rest } = result as typeof result & { content?: unknown };

                return content === undefined || result.output !== undefined
                    ? result
                    : ({ ...rest, output: content } as typeof result);
            },
        }),
    );

    return withValues(extension, { tools });
}

/** A copy of `object` with these values replaced: its prototype, getters, and other properties stay as they were. */
function withValues<T extends object>(object: T, values: Partial<T>): T {
    return Object.create(Object.getPrototypeOf(object), {
        ...Object.getOwnPropertyDescriptors(object),
        ...Object.fromEntries(
            Object.entries(values).map(([key, value]) => [
                key,
                { value, enumerable: true, writable: true, configurable: true },
            ]),
        ),
    }) as T;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
    return (
        typeof value === "object" &&
        value !== null &&
        typeof (value as { then?: unknown }).then === "function"
    );
}

/** What an extension installs, by name: what the Extensions sheet and the gallery's index say it does. */
function declared(extension: Extension): ExtensionInfo["extensions"][number] {
    const tools = extension.tools ?? [];

    return {
        name: extension.name,
        tools: tools.map((tool) => tool.name),
        readOnlyTools: tools
            .filter(
                (tool) =>
                    (tool as { annotations?: { readOnlyHint?: unknown } }).annotations
                        ?.readOnlyHint === true,
            )
            .map((tool) => tool.name),
        hooks: [...new Set((extension.hooks ?? []).flatMap((each) => Object.keys(each.handlers)))],
        sections: (extension.sections ?? []).map((each) => each.key),
        wraps: (extension.wraps ?? []).map((each) =>
            "tool" in each ? `tool ${each.tool}` : `section ${each.section}`,
        ),
    };
}

/** A module's title in the Extensions sheet: a built-in's own, or a drop-in's file name. */
function titleOf(file: string): string {
    return TITLES[file] ?? file.replace(/\.ts$/, "");
}

function exclusiveGroupOf(module: Module): string | undefined {
    if (module.source === "built-in") {
        return EXCLUSIVE_GROUPS[module.file];
    }

    try {
        const comment =
            /^\s*\/\*\*([\s\S]*?)\*\//.exec(
                readFileSync(join(module.directory, module.file), "utf8"),
            )?.[1] ?? "";

        return EXCLUSIVE_GROUP_TAG.exec(comment)?.[1];
    } catch {
        return undefined;
    }
}

/** The first sentence of a module's doc comment: its description in the Extensions sheet. */
function summary(path: string): string {
    try {
        const comment = /^\s*\/\*\*([\s\S]*?)\*\//.exec(readFileSync(path, "utf8"))?.[1] ?? "";
        const text = comment
            .replace(/^\s*\* ?/gm, "")
            .replace(EXCLUSIVE_GROUP_TAG, "")
            .replace(/\s+/g, " ")
            .trim();

        return /^(.*?[.!?])(\s|$)/.exec(text)?.[1] ?? text;
    } catch {
        return "";
    }
}

/** Calls `onChange` shortly after anything under `directory` changes. */
export function watchTree(directory: string, onChange: (file: string) => void): () => void {
    let timer: NodeJS.Timeout | undefined;
    let last = "";
    const watcher = watch(directory, { recursive: true }, (_event, name) => {
        last = name?.toString() ?? "";
        clearTimeout(timer);
        timer = setTimeout(() => onChange(last), 200);
    });

    return () => {
        clearTimeout(timer);
        watcher.close();
    };
}

const DROP_IN_HIDDEN = new Set<string | symbol>([
    "classify",
    "sessionCleanup",
    "computerApps",
    "makeImage",
    "essentialsSummary",
]);

/** The host as a drop-in sees it: internal services are hidden, including from reflection. */
export function withoutClassify(host: NadiHost): NadiHost {
    return new Proxy(host, {
        get: (target, key) =>
            DROP_IN_HIDDEN.has(key) ? undefined : Reflect.get(target, key, target),
        has: (target, key) => !DROP_IN_HIDDEN.has(key) && Reflect.has(target, key),
        ownKeys: (target) => Reflect.ownKeys(target).filter((key) => !DROP_IN_HIDDEN.has(key)),
        getOwnPropertyDescriptor: (target, key) =>
            DROP_IN_HIDDEN.has(key) ? undefined : Reflect.getOwnPropertyDescriptor(target, key),
    });
}
