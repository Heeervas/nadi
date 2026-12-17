/**
 * Extra skill folders: the owner's global list (`skillFolders` in `config.json`) and a bot's own (`noid.skillFolders`
 * in its agent file). They are host paths, kept as typed (`~/…`). A bot's folders load after the project's own and
 * before Pi's places; global ones load last, so an added folder never replaces a skill the owner already has. For a
 * Computer bot each folder is translated through the Computer's binds; an unbound one is skipped.
 *
 * A folder is checked when it is added (`checkFolderList`) and the cheap refusals run again each time it is loaded
 * (`usableFolders`), as both lists can be edited by hand; only a folder that is a directory then loads. A Computer
 * folder goes through the binds that are mounted now (`Computer.activeBindMounts`), never a saved draft.
 *
 * Limits: a folder that grows past the scan bound after it was added is still loaded. The refusals check the folder
 * itself, not links inside it, so a link in an owner-chosen folder to another place still offers that place's skills.
 * The add-time bound ignores Pi's `.gitignore` rules, so a `SKILL.md` that Pi ignores still ends the count there.
 */
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, posix, relative, sep } from "node:path";
import { loadSkills, loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import type { ConversationId } from "@earendil-works/pi-durable";
import { HttpError } from "../../runtime/errors.ts";
import { canonicalHostPath, hostRealpath } from "../../runtime/paths.ts";
import { settingsEntries, type SkillSources } from "./skills.ts";
import { PROTECTED } from "../computer/computer-binds.ts";

export const FOLDER_LIMITS = { global: 16, bot: 8, entries: 2_000, depth: 6 } as const;
export const IGNORED_ENTRIES = new Set([
    ".git",
    "node_modules",
    ".venv",
    "__pycache__",
    ".DS_Store",
]);

/** `refused`: a hand-edited path that could never be added (`refusal`); it is not scanned or loaded. */
export type FolderStatus = "ok" | "missing" | "not-folder" | "unreadable" | "too-large" | "refused";

/**
 * Whether the Computer reaches the folder: `mounted` means a live bind holds its path, not that the Computer could
 * read it; `unreadable` means the last scan on the running Computer could not. Null when no live bind reaches it.
 */
export type ComputerFolderState = "mounted" | "unreadable" | null;

export type FolderRow = {
    path: string;
    label: string;
    status: FolderStatus;
    skills: number;
    sample: string[];
    /** Names in this folder that an earlier place already has: those skills are not loaded from here. */
    shadowed: string[];
    /** Inside a git work tree, so Organize can apply there. */
    git: boolean;
    /** The folder's path inside the Computer, or null when no mounted bind reaches it. */
    computer: string | null;
    computerState: ComputerFolderState;
};

/** Where Nadi and Pi keep their own files: never a skill folder. */
export type FolderPlaces = { home: string; dataDir: string; agentDir: string };

export type Bind = { source: string; target: string };

/** A refusal for one folder: the routes answer 400 `{ message, path }`. */
export class FolderRefusal extends HttpError {
    readonly path: string;

    constructor(path: string, message: string) {
        super(400, message);
        this.path = path;
    }
}

function tryRealpath(path: string): string | undefined {
    try {
        return hostRealpath(path);
    } catch {
        return undefined;
    }
}

function isFolder(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

/** A path with its links resolved, or as it is when it cannot be. */
export const realpathOr = (path: string) => tryRealpath(path) ?? path;

/** Extra skill folders as host paths: a bot's own and the owner's global ones. */
export type HostFolders = { bot: readonly string[]; global: readonly string[] };

const within = (path: string, folder: string) => {
    const rel = relative(folder, path);

    return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
};

/** An absolute host path for `typed` (absolute or `~/…`, no `..`), or undefined. */
export function hostPath(typed: string, home: string): string | undefined {
    const raw = typed.trim();

    if (raw === "" || raw.split(/[\\/]/).includes("..") || /[\0\r\n]/.test(raw)) {
        return undefined;
    }

    const expanded =
        raw === "~"
            ? home
            : raw.startsWith("~/") || raw.startsWith("~\\")
              ? join(home, raw.slice(2))
              : raw;

    if (!isAbsolute(expanded)) {
        return undefined;
    }

    const path = normalize(expanded);

    if (path.length <= 1 || /^[a-zA-Z]:[\\/]$/.test(path)) {
        return path;
    }

    return path.replace(/[\\/]+$/, "");
}

/** Why `typed` can never be a skill folder, or undefined. Runs when it is added and each time it is loaded. */
export function refusal(typed: string, places: FolderPlaces): string | undefined {
    const path = hostPath(typed, places.home);

    if (path === undefined) {
        return "Use an absolute path, or one that starts with ~/, without ..";
    }

    const target = canonicalHostPath(path);
    const home = canonicalHostPath(places.home);
    const agentDir = canonicalHostPath(places.agentDir);
    const reserved = [canonicalHostPath(places.dataDir), ...PROTECTED];

    if (within(home, target)) {
        return "Not the home folder, or a folder above it.";
    }

    if (reserved.some((each) => within(target, each) || within(each, target))) {
        return "Not Nadi's data folder or a system folder.";
    }

    if (
        within(agentDir, target) ||
        (within(target, agentDir) && !within(target, join(agentDir, "skills")))
    ) {
        return "Not Pi's own folder: only its skills folder holds skills.";
    }

    return undefined;
}

/** The folders of `list` that are not refused and are directories now, as host paths, in order and at most `max`. */
export function usableFolders(list: unknown, places: FolderPlaces, max: number): string[] {
    if (!Array.isArray(list)) {
        return [];
    }

    const folders = list
        .filter(
            (each): each is string =>
                typeof each === "string" && refusal(each, places) === undefined,
        )
        .map((each) => hostPath(each, places.home)!)
        .filter(isFolder);

    return [...new Set(folders)].slice(0, max);
}

/** A regular file (or a link to one), as Pi's loader requires of a `SKILL.md`. */
function isFile(path: string): boolean {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

/** Whether Pi's loader would read more than the bound: it follows links and stops at a skill folder. */
function tooLarge(dir: string): boolean {
    let entries = 0;

    const walk = (path: string, depth: number): boolean => {
        if (depth > FOLDER_LIMITS.depth) {
            return true;
        }

        let list;

        try {
            list = readdirSync(path, { withFileTypes: true });
        } catch {
            return false;
        }

        entries += list.length;

        if (entries > FOLDER_LIMITS.entries) {
            return true;
        }

        if (list.some(({ name }) => name === "SKILL.md" && isFile(join(path, name)))) {
            return false;
        }

        return list.some(({ name }) => {
            if (name.startsWith(".") || name === "node_modules" || name === "__pycache__") {
                return false;
            }

            const child = join(path, name);
            let folder = false;

            try {
                folder = statSync(child).isDirectory();
            } catch {
                return false;
            }

            return folder && walk(child, depth + 1);
        });
    };

    return walk(dir, 0);
}

export function folderStatus(path: string): FolderStatus {
    let stat;

    try {
        stat = statSync(path);
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
    }

    if (!stat.isDirectory()) {
        return "not-folder";
    }

    try {
        readdirSync(path);
    } catch {
        return "unreadable";
    }

    return tooLarge(path) ? "too-large" : "ok";
}

/** The folder's path in the Computer: through the bind with the longest source that holds it, or null. */
export function containerPath(path: string, binds: readonly Bind[]): string | null {
    const real = tryRealpath(path);

    if (real === undefined) {
        return null;
    }

    const bind = [...binds]
        .sort((left, right) => right.source.length - left.source.length)
        .find(({ source }) => within(real, source));

    if (bind === undefined) {
        return null;
    }

    const rest = relative(bind.source, real).split(sep).filter(Boolean);

    return posix.join(bind.target, ...rest);
}

/**
 * The canonical host path of a Computer path through the bind with the longest target that holds it, or null.
 * Rejects any symlink along the path inside the bind and any resolution outside `bind.source`.
 */
export function hostPathFromComputer(path: string, binds: readonly Bind[]): string | null {
    if (!posix.isAbsolute(path) || path.split("/").includes("..")) {
        return null;
    }

    const clean = posix.normalize(path);
    const bind = [...binds]
        .sort((left, right) => right.target.length - left.target.length)
        .find(({ target }) => {
            const trimmed = target.replace(/\/+$/, "") || "/";

            return clean === trimmed || clean.startsWith(trimmed === "/" ? "/" : `${trimmed}/`);
        });

    if (bind === undefined) {
        return null;
    }

    const rel = posix.relative(bind.target, clean);
    let current = bind.source;

    if (rel !== "") {
        for (const segment of rel.split("/")) {
            if (segment === "" || segment === ".") {
                continue;
            }

            current = join(current, segment);

            if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
                return null;
            }
        }
    }

    const realSource = canonicalHostPath(bind.source);
    const realTarget = canonicalHostPath(current);

    return within(realTarget, realSource) ? realTarget : null;
}

/** True when `folder` is already covered by `existing` or `defaults` (same folder or inside one of them). */
export function folderCovered(
    folder: string,
    existing: readonly string[],
    places: FolderPlaces,
    defaults: readonly string[],
): boolean {
    const resolved = hostPath(folder, places.home) ?? folder;
    const real = canonicalHostPath(resolved);
    const covered = [
        ...defaults.map((each) => canonicalHostPath(each)),
        ...existing.map((each) => canonicalHostPath(hostPath(each, places.home) ?? each)),
    ];

    return covered.some((each) => within(real, each));
}

/** The folders the Computer can reach, translated; an unbound one is left out ("Not in the Computer"). */
export function computerFolders(
    folders: HostFolders | undefined,
    binds: readonly Bind[],
): HostFolders | undefined {
    if (folders === undefined) {
        return undefined;
    }

    const inside = (list: readonly string[]) =>
        list.flatMap((each) => containerPath(each, binds) ?? []);

    return { bot: inside(folders.bot), global: inside(folders.global) };
}

function inGit(path: string): boolean {
    for (let current = path; ; current = dirname(current)) {
        if (existsSync(join(current, ".git"))) {
            return true;
        }

        if (dirname(current) === current) {
            return false;
        }
    }
}

const namesIn = (dir: string) =>
    loadSkillsFromDir({ dir, source: "path" }).skills.map(({ name }) => name);

export type RowContext = {
    places: FolderPlaces;
    /** The Computer's mounted binds (`activeBindMounts`). */
    binds: readonly Bind[];
    /** Computer paths the last running-Computer scan could not read. */
    unreadable: ReadonlySet<string>;
    earlier: Set<string>;
};

/** One folder's row. Adds its names to `earlier`, so a later folder's row lists what this one shadows. */
export function folderRow(typed: string, context: RowContext): FolderRow {
    const { places, binds, unreadable, earlier } = context;
    const path = hostPath(typed, places.home) ?? typed;
    const status = refusal(typed, places) === undefined ? folderStatus(path) : "refused";
    const names = status === "ok" ? [...new Set(namesIn(path))].sort() : [];
    const shadowed = names.filter((name) => earlier.has(name));

    names.forEach((name) => earlier.add(name));

    const computer =
        status === "missing" || status === "refused" ? null : containerPath(path, binds);
    let computerState: ComputerFolderState = null;

    if (computer !== null) {
        computerState = unreadable.has(computer) ? "unreadable" : "mounted";
    }

    return {
        path: typed,
        label: basename(path) || path,
        status,
        skills: names.length,
        sample: names.slice(0, 3),
        shadowed,
        git: status === "ok" && inGit(tryRealpath(path) ?? path),
        computer,
        computerState,
    };
}

/**
 * Check a whole list before it is saved: each folder is refused (400 `{ message, path }`) when it can never be one,
 * is already loaded (the same as, or inside or around, a default place or another folder of the list, in any order),
 * is a file, or is past the scan bound. A missing folder is kept. `defaults` are Pi's places, and a bot's project ones.
 */
export function checkFolderList(
    value: unknown,
    places: FolderPlaces,
    defaults: readonly string[],
    max: number,
): string[] {
    if (!Array.isArray(value) || value.some((each) => typeof each !== "string")) {
        throw new HttpError(400, "Send the folders as a list of paths.");
    }

    if (value.length > max) {
        throw new HttpError(400, `Add at most ${max} skill folders.`);
    }

    const folders = (value as string[]).map((each) => each.trim());
    const loaded = defaults.map((each) => tryRealpath(each) ?? each);

    folders.forEach((typed) => {
        const refused = refusal(typed, places);

        if (refused !== undefined) {
            throw new FolderRefusal(typed, refused);
        }
    });

    const reals = folders.map((each) => realpathOr(hostPath(each, places.home)!));

    folders.forEach((typed, index) => {
        const path = hostPath(typed, places.home)!;
        const real = reals[index]!;
        const others = reals.filter((_, other) => other !== index);

        if (
            loaded.some((each) => within(real, each)) ||
            others.some((each) => within(real, each) || within(each, real))
        ) {
            throw new FolderRefusal(typed, "These skills are already loaded from another place.");
        }

        const status = folderStatus(path);

        if (status === "not-folder" || status === "too-large") {
            throw new FolderRefusal(
                typed,
                status === "not-folder"
                    ? "This is a file, not a folder."
                    : `Too large: more than ${FOLDER_LIMITS.entries} entries or ${FOLDER_LIMITS.depth} levels to scan.`,
            );
        }
    });

    return folders;
}

/** What the Settings view needs from the app (`app.ts`). */
export type FolderApp = {
    config: {
        skillFolders: { revision: number; folders: string[] };
        saveSkillFolders(revision: unknown, folders: string[]): unknown;
        externalSkillsDir: string | undefined;
        saveExternalSkillsDir(typed: string | undefined): void;
        trustedSkillSources: {
            path: string;
            skills: string[];
            reason: string;
            approvedAt: number;
        }[];
    };
    skillSources(): SkillSources;
    skillFolderPlaces(): FolderPlaces;
    defaultSkillDirs?(): string[];
    computerSkillBinds(): Promise<Bind[]>;
    computerSkillsUnreadable(): ReadonlySet<string>;
    /** `bot` is the conversation of the bot whose list is checked; without it, the global list. */
    checkSkillFolders(value: unknown, bot?: ConversationId): string[];
    invalidateSkillPickers(): void;
};

/** The context for `rows` rows in Settings: the mounted binds, read now and only for rows, never waking the Computer. */
export async function rowContext(app: FolderApp, rows: number): Promise<RowContext> {
    return {
        places: app.skillFolderPlaces(),
        binds: rows === 0 ? [] : await app.computerSkillBinds(),
        unreadable: app.computerSkillsUnreadable(),
        earlier: new Set<string>(),
    };
}

/** A Pi settings path that is one skill: a `.md` file, or a folder with `SKILL.md` at its top. */
function single(path: string): boolean {
    return path.endsWith(".md") || existsSync(join(path, "SKILL.md"));
}

/**
 * `GET /api/skill-folders`: Pi's own places as read-only rows in Pi's order (its settings paths, its folder, the home
 * folder's `.agents/skills`), Pi's single-skill entries folded into one row, then the owner's folders.
 */
export async function folderSettings(app: FolderApp) {
    const sources = app.skillSources();
    const { revision, folders: saved } = app.config.skillFolders;
    const context = await rowContext(app, saved.length);
    const { places, earlier } = context;
    const label = (path: string) =>
        within(path, places.home) ? `~${path.slice(places.home.length)}` : path;
    const settings = settingsEntries(sources);
    const singles = settings.filter((path) => single(path) && existsSync(path));

    const count = (paths: readonly string[]) => {
        const names = loadSkills({
            cwd: places.home,
            agentDir: sources.agentDir,
            skillPaths: [...paths],
            includeDefaults: false,
        }).skills.map(({ name }) => name);

        names.forEach((name) => earlier.add(name));

        return names.length;
    };

    const folders = settings.filter((path) => !single(path) && isFolder(path));
    const builtin = [
        ...folders.map((dir) => ({
            label: label(dir),
            kind: "pi-settings" as const,
            skills: count([dir]),
        })),
        ...(singles.length === 0
            ? []
            : [
                  {
                      label: "Pi settings: single skills",
                      kind: "pi-settings" as const,
                      skills: count(singles),
                      singles: singles.length,
                  },
              ]),
        ...[
            [join(sources.agentDir, "skills"), "pi"] as const,
            [join(sources.home, ".agents", "skills"), "home"] as const,
        ].map(([dir, kind]) => ({ label: label(dir), kind, skills: count([dir]) })),
    ];

    return {
        revision,
        folders: saved.map((each) => folderRow(each, context)),
        builtin,
        limits: { max: FOLDER_LIMITS.global },
        downloads: {
            folder: app.config.externalSkillsDir ?? "",
            trusted: app.config.trustedSkillSources.map(({ path, skills, reason, approvedAt }) => ({
                path: label(path),
                skills,
                reason,
                approvedAt,
            })),
        },
    };
}

/** `PUT /api/skill-folders/downloads`: where trusted folders of others' skills are copied; blank unsets it. */
export function saveDownloadsFolder(app: FolderApp, body: { folder?: unknown }) {
    if (typeof body.folder !== "string") {
        throw new HttpError(400, "Send folder as a string (blank to unset).");
    }

    const typed = body.folder.trim();

    if (typed !== "") {
        const refused = refusal(typed, app.skillFolderPlaces());

        if (refused !== undefined) {
            throw new FolderRefusal(typed, refused);
        }

        const path = hostPath(typed, app.skillFolderPlaces().home)!;

        if (existsSync(path) && !isFolder(path)) {
            throw new FolderRefusal(typed, "This is a file, not a folder.");
        }
    }

    app.config.saveExternalSkillsDir(typed === "" ? undefined : typed);

    return folderSettings(app);
}

/** `PUT /api/skill-folders`: the whole list, checked first; a stale revision is a 409. */
export function saveFolderSettings(
    app: FolderApp,
    body: { revision?: unknown; folders?: unknown },
) {
    const folders = app.checkSkillFolders(body.folders);

    app.config.saveSkillFolders(body.revision, folders);
    app.invalidateSkillPickers();

    return folderSettings(app);
}

/** `POST /api/skill-folders/check`: one folder's row, or a 400, saving nothing. */
export async function checkFolder(
    app: FolderApp,
    path: unknown,
    bot?: ConversationId,
): Promise<FolderRow> {
    const [typed] = app.checkSkillFolders([path], bot);

    return folderRow(typed!, await rowContext(app, 1));
}

export type DetectedSkillFolder = {
    path: string;
    label: string;
    skills: number;
    sample: string[];
    builtin: boolean;
    alreadyConfigured: boolean;
};

const DETECT_CANDIDATES = [
    [".hermes/skills", "Hermes skills", false],
    [".claude/skills", "Claude Code skills", false],
    [".codex/skills", "Codex skills", false],
    [".agents/skills", "Shared agent skills", true],
] as const;

function probeSkillDir(home: string, rel: string): string | undefined {
    try {
        let cur = hostRealpath(home);

        for (const part of rel.split("/")) {
            cur = join(cur, part);
            const st = lstatSync(cur);

            if (st.isSymbolicLink() || !st.isDirectory()) {
                return undefined;
            }
        }

        return cur;
    } catch {
        return undefined;
    }
}

const DETECT_MAX_DEPTH = 3;

function readDirSafe(folder: string): string[] | undefined {
    try {
        return readdirSync(folder);
    } catch {
        return undefined;
    }
}

const isRegularFile = (path: string) =>
    lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

const isRegularDir = (path: string) =>
    lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** Bounded symlink-safe skill scan for `detect`: skips symlinks and `IGNORED_ENTRIES`, max depth 3. */
function detectedSkillNames(root: string): string[] | undefined {
    const names: string[] = [];
    let entries = 0;

    const walk = (folder: string, depth: number): boolean => {
        const items = readDirSafe(folder);

        if (items === undefined) {
            return depth > 0;
        }

        const active = items.filter((name) => !IGNORED_ENTRIES.has(name));

        entries += active.length;

        if (entries > FOLDER_LIMITS.entries) {
            return false;
        }

        if (active.includes("SKILL.md") && isRegularFile(join(folder, "SKILL.md"))) {
            names.push(basename(folder));

            return true;
        }

        if (depth >= DETECT_MAX_DEPTH) {
            return true;
        }

        for (const name of active) {
            const child = join(folder, name);

            if (isRegularDir(child) && !walk(child, depth + 1)) {
                return false;
            }
        }

        return true;
    };

    return walk(root, 0) ? [...new Set(names)].sort() : undefined;
}

/** `GET /api/skill-folders/detect`: known local harness skill libraries, symlink-safe and read-only. */
export function detectSkillFolders(app: FolderApp): { candidates: DetectedSkillFolder[] } {
    const places = app.skillFolderPlaces();
    const saved = app.config.skillFolders.folders;
    const defaults = app.defaultSkillDirs?.() ?? [
        join(places.agentDir, "skills"),
        join(places.home, ".agents", "skills"),
    ];
    const savedReals = saved.map((e) => canonicalHostPath(hostPath(e, places.home) ?? e));

    return {
        candidates: DETECT_CANDIDATES.flatMap(([rel, label, builtin]) => {
            const dir = probeSkillDir(places.home, rel);
            const typed = `~/${rel}`;

            if (!dir || (!builtin && refusal(typed, places))) {
                return [];
            }

            const names = detectedSkillNames(dir);

            if (names === undefined) {
                return [];
            }

            const dirReal = canonicalHostPath(dir);
            const alreadyConfigured =
                builtin ||
                folderCovered(typed, saved, places, defaults) ||
                savedReals.some((e) => within(e, dirReal));

            return [
                {
                    path: typed,
                    label,
                    skills: names.length,
                    sample: names.slice(0, 3),
                    builtin,
                    alreadyConfigured,
                },
            ];
        }),
    };
}
