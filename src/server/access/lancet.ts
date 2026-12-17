/**
 * Lancet Guard, borrowed from the user's Pi install.
 *
 * Nadi runs its tools outside Pi, so Pi's extensions do not see them. This module loads the gate, rules, and
 * classifier of the installed `specpi-lancet-guard` package and exposes one `judge()` call. The guard's own settings
 * file (`~/.pi/lancet-guard.json`) decides whether it is on, exactly as it does inside Pi.
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { describe } from "../runtime/errors.ts";
import { loadSharedOnnxRuntime } from "../models/functions/onnx-runtime.ts";

export type GateDecision =
    | { action: "allow"; source: string; reason: string; audited: boolean; score?: number }
    | { action: "block"; source: string; reason: string; score?: number; terminate: boolean }
    | { action: "ask"; source: string; reason: string; score?: number };

interface GuardSettings {
    enabled: boolean;
    [key: string]: unknown;
}

interface LancetModules {
    judgeCommand(
        command: string,
        shell: "bash",
        settings: GuardSettings,
        score: Scorer,
    ): Promise<GateDecision>;
    judgePath(target: string, cwd: string, settings: GuardSettings): GateDecision | undefined;
    loadSettings(globalFile: string, projectFile?: string): GuardSettings;
    classifier(): Promise<{ score: Scorer }>;
}

type Scorer = (
    command: string,
    shell: string,
) => Promise<{
    classification: "risky" | "not_flagged" | "review";
    score: number | null;
    reason: string | null;
    windows?: number;
}>;

export interface GuardStatus {
    available: boolean;
    enabled: boolean;
    detail: string;
}

export interface ToolJudgement {
    decision: GateDecision;
    /** What the decision is about, for the approval card: a command or a path. */
    subject: string;
}

const SHELL_TOOLS = new Set(["bash", "background"]);
const FILE_TOOLS = new Set(["write", "edit"]);
/** Matches shell commands or file paths touching Nadi's live SQLite database or its WAL/SHM sidecars. */
const LIVE_DB_PATTERN = /\bpocket\.sqlite(?:-(?:wal|shm))?\b/i;
const LIVE_DB_BASENAME_PATTERN = /^pocket\.sqlite(?:-(?:wal|shm))?$/i;
const SAFE_PIPE = new Set(["head", "tail", "wc", "uniq", "cut", "nl"]);
const SEARCH_VAL = new Set(
    "-e --regexp -A -B -C -m --max-count -g --glob --iglob -t --type -T --type-not -d --max-depth --color --context --after-context --before-context --exclude --include --exclude-dir --include-dir".split(
        " ",
    ),
);
const BAD_SEARCH_FLAG = new Set(["--pre", "--pre-glob", "-f", "--file"]);
const BAD_OFFLINE_CMD = new Set(
    "sh bash zsh dash fish env eval exec sudo su chroot xargs find cd pushd nohup timeout tar".split(
        " ",
    ),
);
const WORD_PART =
    String.raw`(?:'[^']*'|"(?:\\.|[^"\\$` +
    "`" +
    String.raw`])*"|\\.|[^\s'"|;&><$()` +
    "`" +
    String.raw`\\])`;
const PIPELINE_RE = new RegExp(`^(?:\\s*(?:\\||${WORD_PART}+))+\\s*$`);
const TOKEN_RE = new RegExp(`\\||${WORD_PART}+`, "g");
const PART_RE = new RegExp(WORD_PART, "g");

type ShellToken = { value: string; quoted: boolean };

const realOf = (path: string) => {
    try {
        return realpathSync(path);
    } catch {
        return undefined;
    }
};

const inDir = (candidate: string, dir: string) => {
    const rel = relative(dir, candidate);

    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

function liveProtectedDirs(dataDir: string): string[] {
    const home = homedir();
    const dirs = new Set<string>();

    for (const dir of [dataDir, join(home, ".nadi"), join(home, ".noid")]) {
        const resolved = resolve(dir);
        const real = existsSync(resolved) ? realOf(resolved) : undefined;

        dirs.add(resolved);

        if (real !== undefined) {
            dirs.add(real);
        }
    }

    return [...dirs];
}

function expandPathArg(raw: string, cwd: string): string | undefined {
    if (raw === "" || /[$*?[\]\n\r\0]/.test(raw)) {
        return undefined;
    }

    return raw === "~"
        ? homedir()
        : raw.startsWith("~/") || raw.startsWith("~\\")
          ? resolve(homedir(), raw.slice(2))
          : raw.startsWith("~")
            ? undefined
            : resolve(cwd, raw);
}

function isDisjointDir(raw: string, cwd: string, dirs: readonly string[]): boolean {
    const resolved = expandPathArg(raw, cwd);
    const real = resolved === undefined ? undefined : realOf(resolved);

    return (
        resolved !== undefined &&
        real !== undefined &&
        [resolved, real].every((p) => dirs.every((d) => !inDir(p, d) && !inDir(d, p)))
    );
}

function isSafeOfflinePath(raw: string, cwd: string, dirs: readonly string[]): boolean {
    const resolved = expandPathArg(raw, cwd);
    const parent = resolved === undefined ? undefined : dirname(resolved);
    const parentReal = parent === undefined ? undefined : realOf(parent);

    if (
        resolved === undefined ||
        parent === undefined ||
        parentReal === undefined ||
        dirs.some((d) => inDir(resolved, d) || inDir(parent, d) || inDir(parentReal, d))
    ) {
        return false;
    }

    try {
        lstatSync(resolved);
    } catch {
        return true;
    }

    const targetReal = realOf(resolved);

    return targetReal !== undefined && !dirs.some((d) => inDir(targetReal, d));
}

function parseSimplePipeline(command: string): ShellToken[][] | undefined {
    if (/[\0\n\r`]/.test(command) || !PIPELINE_RE.test(command)) {
        return undefined;
    }

    const segments: ShellToken[][] = [[]];

    for (const [raw] of command.matchAll(TOKEN_RE)) {
        if (raw === "|") {
            if (segments.at(-1)!.length === 0) {
                return undefined;
            }

            segments.push([]);
            continue;
        }

        let value = "";
        let quoted = false;

        for (const [p] of raw.matchAll(PART_RE)) {
            quoted ||= p.startsWith("'") || p.startsWith('"');
            value += p.startsWith("'")
                ? p.slice(1, -1)
                : p.startsWith('"')
                  ? p.slice(1, -1).replace(/\\(.)/g, "$1")
                  : p.startsWith("\\")
                    ? p.slice(1)
                    : p;
        }

        segments.at(-1)!.push({ value, quoted });
    }

    return segments.at(-1)!.length === 0 ? undefined : segments;
}

function isSafePipeStage(tokens: readonly ShellToken[]): boolean {
    if (tokens.length === 0 || !SAFE_PIPE.has(tokens[0]!.value)) {
        return false;
    }

    let expectVal = false;

    for (const { value: arg } of tokens.slice(1)) {
        if (LIVE_DB_PATTERN.test(arg)) {
            return false;
        }

        if (expectVal) {
            expectVal = false;
        } else if (arg.startsWith("-")) {
            expectVal = /^-[ncdfbswvi]$/.test(arg);
        } else if (!/^\d+$/.test(arg)) {
            return false;
        }
    }

    return !expectVal;
}

function searchHeader(
    first: readonly ShellToken[],
    cwd: string,
): { searchCwd: string; start: number } | undefined {
    const cmd = first[0]?.value;

    if (cmd === "rg" || cmd === "grep") {
        return { searchCwd: cwd, start: 1 };
    }

    if (cmd === "git" && first[1]?.value === "grep") {
        return { searchCwd: cwd, start: 2 };
    }

    if (cmd === "git" && first[1]?.value === "-C" && first[2] && first[3]?.value === "grep") {
        const searchCwd = expandPathArg(first[2].value, cwd);

        return searchCwd === undefined ? undefined : { searchCwd, start: 4 };
    }

    return undefined;
}

function isSafeReadOnlySearch(
    first: readonly ShellToken[],
    cwd: string,
    dirs: readonly string[],
): boolean {
    const header = searchHeader(first, cwd);
    const paths =
        header && isDisjointDir(header.searchCwd, cwd, dirs)
            ? collectSearchPaths(first.slice(header.start))
            : undefined;

    return (
        paths !== undefined && paths.every((t) => isDisjointDir(t.value, header!.searchCwd, dirs))
    );
}

function collectSearchPaths(args: readonly ShellToken[]): ShellToken[] | undefined {
    const positional: ShellToken[] = [];
    let hasPattern = false;
    let expectVal = false;
    let endOfFlags = false;

    for (const token of args) {
        const arg = token.value;

        if (expectVal) {
            expectVal = false;
        } else if (!endOfFlags && arg === "--") {
            endOfFlags = true;
        } else if (!endOfFlags && arg.startsWith("-") && arg !== "-") {
            const flag = arg.split("=")[0]!;

            if (BAD_SEARCH_FLAG.has(flag)) {
                return undefined;
            }

            hasPattern ||= flag === "-e" || flag === "--regexp";
            expectVal = !arg.includes("=") && SEARCH_VAL.has(flag);
        } else {
            positional.push(token);
        }
    }

    return expectVal ? undefined : hasPattern ? positional : positional.slice(1);
}

function isSafeOfflineCommand(
    first: readonly ShellToken[],
    cwd: string,
    dirs: readonly string[],
): boolean {
    if (first.length === 0 || BAD_OFFLINE_CMD.has(first[0]!.value)) {
        return false;
    }

    let matched = 0;

    for (const { value, quoted } of first.slice(1)) {
        if (value === "-C" || (!quoted && /[*?[\]]/.test(value))) {
            return false;
        }

        if (!LIVE_DB_PATTERN.test(value)) {
            continue;
        }

        matched++;
        const path = /^--[a-zA-Z0-9_-]+=(.+)$/.exec(value)?.[1] ?? value;

        if (
            !/[/\\]/.test(path) ||
            !LIVE_DB_BASENAME_PATTERN.test(basename(path)) ||
            !isSafeOfflinePath(path, cwd, dirs)
        ) {
            return false;
        }
    }

    return matched > 0;
}

function isExemptLiveDbCommand(command: string, cwd: string, dataDir: string): boolean {
    const segments = parseSimplePipeline(command);
    const dirs =
        segments && segments.slice(1).every(isSafePipeStage)
            ? liveProtectedDirs(dataDir)
            : undefined;

    return (
        dirs !== undefined &&
        (isSafeReadOnlySearch(segments![0]!, cwd, dirs) ||
            isSafeOfflineCommand(segments![0]!, cwd, dirs))
    );
}

export function guardLabel(decision: Pick<GateDecision, "source">): string {
    return decision.source === "live-database" ? "Live-database guard" : "Lancet Guard";
}

function liveDbAsk(subject: string, detail: string): ToolJudgement {
    return { subject, decision: { action: "ask", source: "live-database", reason: detail } };
}

function judgeLiveDbFile(tool: string, target: string, cwd: string): ToolJudgement | undefined {
    const touches =
        target !== "" &&
        (LIVE_DB_PATTERN.test(target) ||
            LIVE_DB_BASENAME_PATTERN.test(basename(resolve(cwd, target))));

    return touches
        ? liveDbAsk(
              `${tool} ${target}`,
              "it touches Nadi's live SQLite database (modifying it while the server writes can corrupt state)",
          )
        : undefined;
}

/**
 * Always-on live SQLite database fence: guards `bash`, `background` (`start`), `write`, and `edit` calls that
 * touch `pocket.sqlite` (or `-wal`/`-shm` sidecars), even when Lancet Guard is uninstalled or disabled.
 * Fails closed when `dataDir` is omitted.
 */
export function judgeLiveDatabase(
    tool: string,
    args: Record<string, unknown>,
    cwd: string,
    dataDir?: string,
): ToolJudgement | undefined {
    if (tool === "background" && args.action !== "start") {
        return undefined;
    }

    const active = dataDir !== undefined && dataDir.trim() !== "" ? dataDir : undefined;

    if (SHELL_TOOLS.has(tool)) {
        const cmd = typeof args.command === "string" ? args.command : "";

        return LIVE_DB_PATTERN.test(cmd) &&
            (active === undefined || !isExemptLiveDbCommand(cmd, cwd, active))
            ? liveDbAsk(
                  cmd,
                  "it touches Nadi's live SQLite database (copying or modifying it while the server writes can stall the host or corrupt state)",
              )
            : undefined;
    }

    return FILE_TOOLS.has(tool)
        ? judgeLiveDbFile(tool, typeof args.path === "string" ? args.path : "", cwd)
        : undefined;
}

export class LancetGuard {
    readonly directory: string | undefined;
    readonly settingsFile = join(homedir(), ".pi", "lancet-guard.json");
    readonly #dataDir: string | undefined;
    #modules: Promise<LancetModules> | undefined;
    #loadError: string | undefined;
    readonly #verdicts = new Map<string, Awaited<ReturnType<Scorer>>>();

    /** True when PI_POCKET_GUARD=off turned the guard off for this process. */
    readonly disabled = (process.env.NADI_GUARD ?? process.env.PI_POCKET_GUARD) === "off";

    constructor(dataDir?: string) {
        this.#dataDir = dataDir;
        const candidates = [
            process.env.NADI_LANCET_DIR ?? process.env.PI_POCKET_LANCET_DIR,
            join(getAgentDir(), "npm", "node_modules", "specpi-lancet-guard"),
            join(
                getAgentDir(),
                "git",
                "github.com",
                "TannerMidd",
                "SpecPi",
                "packages",
                "lancet-guard",
            ),
        ].filter((candidate): candidate is string => candidate !== undefined && candidate !== "");

        this.directory = candidates.find((candidate) =>
            existsSync(join(candidate, "src", "gate.ts")),
        );
    }

    #load(): Promise<LancetModules> {
        if (this.directory === undefined) {
            return Promise.reject(new Error("specpi-lancet-guard is not installed in Pi"));
        }

        this.#modules ??= (async () => {
            const src = join(this.directory!, "src");
            // The package ships TypeScript inside node_modules, which Node will not strip; jiti can.
            const jiti = createJiti(import.meta.url, { moduleCache: true });
            const gate = (await jiti.import(join(src, "gate.ts"))) as Pick<
                LancetModules,
                "judgeCommand" | "judgePath"
            >;
            const settings = (await jiti.import(join(src, "settings.ts"))) as Pick<
                LancetModules,
                "loadSettings"
            >;
            const runtime = (await import(pathToFileURL(join(src, "runtime.mjs")).href)) as {
                classifier(): Promise<{ score: Scorer }>;
                useRuntimeImporter(importer: () => Promise<unknown>): void;
            };
            const onnx = createRequire(join(src, "index.ts")).resolve("onnxruntime-node");

            runtime.useRuntimeImporter(() => loadSharedOnnxRuntime(onnx));

            return {
                judgeCommand: gate.judgeCommand,
                judgePath: gate.judgePath,
                loadSettings: settings.loadSettings,
                classifier: () => runtime.classifier(),
            };
        })();
        this.#modules.catch((error: unknown) => {
            this.#loadError = describe(error);
            this.#modules = undefined;
        });

        return this.#modules;
    }

    /**
     * Whether the settings file turns the guard on, read as the guard reads it: off unless `enabled` is true, and off
     * when the file is missing or unreadable. Needs none of the guard's code, so it answers when the guard cannot load.
     */
    #switchedOn(): boolean {
        try {
            const parsed: unknown = JSON.parse(
                readFileSync(this.settingsFile, "utf8").replace(/^\uFEFF/, ""),
            );

            return (
                typeof parsed === "object" &&
                parsed !== null &&
                (parsed as { enabled?: unknown }).enabled === true
            );
        } catch {
            return false;
        }
    }

    async status(): Promise<GuardStatus> {
        if (this.disabled) {
            return {
                available: false,
                enabled: false,
                detail: "Lancet Guard is off (NADI_GUARD=off or legacy PI_POCKET_GUARD=off); tools run unguarded.",
            };
        }

        if (this.directory === undefined) {
            return {
                available: false,
                enabled: false,
                detail: "Lancet Guard is not installed in Pi; tools run unguarded.",
            };
        }

        try {
            const modules = await this.#load();
            const settings = modules.loadSettings(this.settingsFile);

            return {
                available: true,
                enabled: settings.enabled === true,
                detail: settings.enabled
                    ? "Lancet Guard checks bash, write, and edit calls."
                    : `Lancet Guard is off in ${this.settingsFile}.`,
            };
        } catch (error) {
            const reason = this.#loadError ?? describe(error);

            return this.#switchedOn()
                ? {
                      available: false,
                      enabled: true,
                      detail: `Lancet Guard is on but failed to load, so bash, write, and edit calls are blocked: ${reason}`,
                  }
                : {
                      available: false,
                      enabled: false,
                      detail: `Lancet Guard failed to load (it is off in ${this.settingsFile}): ${reason}`,
                  };
        }
    }

    /** Warm the classifier so the first gated call does not pay for loading it. */
    async warm(): Promise<void> {
        if (this.disabled) {
            return;
        }

        const modules = await this.#load();

        if (modules.loadSettings(this.settingsFile).enabled) {
            await modules.classifier();
        }
    }

    /**
     * The guard's decision for one tool call, or undefined when the guard does not apply (another tool, or off).
     * Fails closed: a guard that is on but cannot load blocks the call. One that is off stays out of the way.
     */
    async judge(
        tool: string,
        args: Record<string, unknown>,
        cwd: string,
    ): Promise<ToolJudgement | undefined> {
        // A background task's command is judged as bash's is; reading or stopping one runs nothing.
        if (tool === "background" && args.action !== "start") {
            return undefined;
        }

        if (!SHELL_TOOLS.has(tool) && !FILE_TOOLS.has(tool)) {
            return undefined;
        }

        const liveDatabase = judgeLiveDatabase(tool, args, cwd, this.#dataDir);
        const lancet = await this.#judgeLancet(tool, args, cwd);

        if (lancet?.decision.action === "block") {
            return lancet;
        }

        return liveDatabase ?? lancet;
    }

    async #judgeLancet(
        tool: string,
        args: Record<string, unknown>,
        cwd: string,
    ): Promise<ToolJudgement | undefined> {
        if (this.disabled || this.directory === undefined) {
            return undefined;
        }

        let modules: LancetModules;

        try {
            modules = await this.#load();
        } catch (error) {
            if (!this.#switchedOn()) {
                return undefined;
            }

            return {
                subject: tool,
                decision: {
                    action: "block",
                    source: "unavailable",
                    reason: `Lancet Guard could not load: ${describe(error)}`,
                    terminate: false,
                },
            };
        }

        const settings = modules.loadSettings(this.settingsFile);

        if (settings.enabled !== true) {
            return undefined;
        }

        if (SHELL_TOOLS.has(tool)) {
            const command = typeof args.command === "string" ? args.command : "";

            const score: Scorer = async (text, shell) => {
                const key = `${shell}\0${text}`;
                const hit = this.#verdicts.get(key);

                if (hit !== undefined) {
                    return hit;
                }

                const verdict = await (await modules.classifier()).score(text, shell);

                this.#verdicts.set(key, verdict);

                if (this.#verdicts.size > 200) {
                    this.#verdicts.delete(this.#verdicts.keys().next().value!);
                }

                return verdict;
            };

            return {
                subject: command,
                decision: await modules.judgeCommand(command, "bash", settings, score),
            };
        }

        const target = typeof args.path === "string" ? args.path : "";
        const decision = modules.judgePath(target, cwd, settings);

        return decision === undefined
            ? undefined
            : { subject: `${tool} ${target || "(missing path)"}`, decision };
    }
}
