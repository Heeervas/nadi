/**
 * The app's file features for a session whose folder is not on this machine (the shared computer): the viewer, the
 * images replies show, and the `@` file list, through the session's ExecutionEnv instead of this machine's disk. They
 * answer as their host versions in `files.ts` do, so the routes and the app need not know where a folder is.
 */
import {
    type Context,
    awaitWithContext,
    withAbortSignal,
    withoutAbortSignal,
} from "@earendil-works/chord/context";
import type { ExecutionEnv, FileError, FileInfo } from "@earendil-works/pi-durable/env";
import { createHash } from "node:crypto";
import path, { posix } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";
import { parseFrontmatter, type Skill } from "@earendil-works/pi-coding-agent";
import type { FileListing, FileView } from "./files.ts";
import { IMAGE_EXTENSIONS, MAX_FILES, VIEW_BYTES, VIEW_ENTRIES } from "./files.ts";

const gzip = promisify(gzipCallback);

/** The largest image served from a remote folder: an image larger than this is not one a reply shows. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Folders the `@` list leaves out (with what git ignores): dependencies and caches. */
const SKIP = ["node_modules", "__pycache__", "bower_components", "venv", "site-packages", "target"];

const unwrap = <T>(result: { ok: true; value: T } | { ok: false; error: Error }): T => {
    if (!result.ok) {
        throw result.error;
    }

    return result.value;
};

/** A path as a session means it, in its environment: absolute, `~/…` (the environment's home), or relative to cwd. */
export async function resolveIn(
    env: ExecutionEnv,
    path: string,
    context: Context,
): Promise<string> {
    return posix.normalize(unwrap(await env.absolutePath(path.trim(), context)));
}

/** What the viewer shows of a file or folder in an environment. Throws a FileError (`not_found`) when it is not there. */
export async function viewFileIn(
    env: ExecutionEnv,
    file: string,
    context: Context,
): Promise<FileView> {
    let info = unwrap(await env.fileInfo(file, context));

    // As the viewer on this machine (stat): a link shows what it leads to.
    if (info.kind === "symlink") {
        info = unwrap(await env.fileInfo(unwrap(await env.canonicalPath(file, context)), context));
    }

    if (info.kind === "directory") {
        const entries = unwrap(await env.listDir(file, context));
        const listed = entries
            .slice(0, VIEW_ENTRIES)
            .map((entry) => ({ name: entry.name, dir: entry.kind === "directory" }))
            .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));

        return { kind: "folder", entries: listed, truncated: entries.length > VIEW_ENTRIES };
    }

    if (info.kind !== "file") {
        return { kind: "other", size: info.size };
    }

    if (IMAGE_EXTENSIONS.test(file)) {
        return { kind: "image", size: info.size };
    }

    const reader = unwrap(await env.openBinaryReader(file, {}, context));

    try {
        const bytes = unwrap(await reader.read(0, Math.min(info.size, VIEW_BYTES), context));

        // Text files have no NUL bytes; nearly every other kind does, early on.
        if (bytes.subarray(0, 8000).includes(0)) {
            return { kind: "binary", size: info.size };
        }

        return {
            kind: "text",
            size: info.size,
            text: Buffer.from(bytes).toString("utf8"),
            truncated: info.size > bytes.length,
        };
    } finally {
        await reader.close(context);
    }
}

/** An image in an environment, for the image route: an etag from its size and time, and its bytes when wanted. */
export type RemoteImage = { file: string; etag: string; read: () => Promise<Uint8Array> };

/** The image at `file`, or undefined when it is not an image file there (or too large to show). */
export async function imageIn(
    env: ExecutionEnv,
    file: string,
    context: Context,
): Promise<Omit<RemoteImage, "file"> | undefined> {
    if (!IMAGE_EXTENSIONS.test(file)) {
        return undefined;
    }

    const info = await env.fileInfo(file, context);

    if (!info.ok || info.value.kind !== "file" || info.value.size > MAX_IMAGE_BYTES) {
        return undefined;
    }

    const { size, mtimeMs } = info.value;

    return {
        etag: `"${size.toString(36)}-${Math.floor(mtimeMs).toString(36)}"`,
        read: async () => {
            const bytes = await env.readBinaryFile(file, context);

            if (!bytes.ok) {
                throw bytes.error;
            }

            return bytes.value;
        },
    };
}

/** How much of a file a download reads from an environment at a time. */
const DOWNLOAD_CHUNK = 1024 * 1024;

/**
 * A file in an environment to download: its size and its bytes in parts, read as they are sent. Undefined when it is not
 * a regular file (a folder, say). Throws a FileError (`not_found`) when it is not there.
 */
export async function downloadIn(
    env: ExecutionEnv,
    file: string,
    context: Context,
): Promise<{ size: number; chunks: AsyncIterable<Uint8Array> } | undefined> {
    const real = unwrap(await env.canonicalPath(file, context));
    const info = unwrap(await env.fileInfo(real, context));

    if (info.kind !== "file") {
        return undefined;
    }

    // As much as there was when it was asked for: a file that grows meanwhile still ends where its length said.
    async function* chunks(): AsyncIterable<Uint8Array> {
        const reader = unwrap(await env.openBinaryReader(real, {}, context));

        try {
            for (let offset = 0; offset < info.size;) {
                const bytes = unwrap(
                    await reader.read(
                        offset,
                        Math.min(DOWNLOAD_CHUNK, info.size - offset),
                        context,
                    ),
                );

                if (bytes.length === 0) {
                    throw new Error(`${file} got shorter while it was read`);
                }

                offset += bytes.length;
                yield bytes;
            }
        } finally {
            await reader.close(context);
        }
    }

    return { size: info.size, chunks: chunks() };
}

/** The files under a folder in an environment, for `@` mentions: what git does not ignore, without dependency folders. */
export async function listFilesIn(
    env: ExecutionEnv,
    cwd: string,
    context: Context,
): Promise<FileListing> {
    let files: string[] = [];
    let truncated = false;

    if (env.listFiles !== undefined) {
        const listing = await env.listFiles(
            cwd,
            { hidden: false, exclude: SKIP, maxEntries: MAX_FILES },
            context,
        );

        // The computer could not list (waking, or its exec failed): said, not passed off as an empty folder, so the
        // empty list is not kept as the folder's (`FileLists` keeps only lists that were made).
        if (!listing.ok) {
            throw listing.error;
        }

        files = listing.value.entries
            .filter((entry) => entry.kind === "file")
            .map((entry) => entry.path);
        truncated = listing.value.truncated;
    }

    return fileListing(files, truncated);
}

/** A list of files as the `@` list takes it: with its version, its JSON, and that gzipped once when asked. */
export function fileListing(files: string[], truncated: boolean): FileListing {
    const version = createHash("sha256").update(files.join("\n")).digest("hex").slice(0, 16);
    const list = { files, truncated, version };
    const json = JSON.stringify(list);
    let compressed: Promise<Buffer> | undefined;

    return { ...list, json, gzipped: () => (compressed ??= gzip(json, { level: 6 })) };
}

/** Register the waiter before starting work; awaitWithContext does not observe an already-aborted call. */
export function awaitResource<T>(work: (context: Context) => Promise<T>, context: Context) {
    const pending = Promise.resolve().then(() => {
        context.abortSignal?.throwIfAborted();

        return work(context);
    });

    return context.abortSignal?.aborted ? pending : awaitWithContext(pending, context);
}

/** One deadline for a computer resource lookup, including waking a stopped computer. */
export function withinResourceDeadline<T>(
    work: (context: Context) => Promise<T>,
    context: Context,
) {
    return awaitResource(work, withAbortSignal(AbortSignal.timeout(5_000), context));
}

const missingPath = (error: FileError) =>
    error.code === "not_found" || error.code === "not_directory";

/** The names Pi looks for in each folder, in its order (pi-coding-agent's `loadContextFileFromDir`). */
const CONTEXT_FILES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
const GOALS_FILE = "GOALS.md";
const MAX_GOALS_BYTES = 8 * 1024;

type ContextFile = { path: string; content: string };
type ContextSources = { stopRoot: string | null; files: ContextFile[] };
type Paths = typeof posix;
type ContextOptions = {
    workspace?: string;
    agentDir?: string;
    paths?: Paths;
    includeGoals?: boolean;
};

type FileResult<T> = { ok: true; value: T } | { ok: false; error: FileError };

async function present<T>(
    result: FileResult<T> | Promise<FileResult<T>>,
    skipUnreadableHostCandidate = false,
) {
    const answer = await result;

    if (!answer.ok) {
        const error = answer.error;
        const unreadable =
            error.code === "permission_denied" ||
            (error.cause as NodeJS.ErrnoException | undefined)?.code === "ELOOP";

        if (missingPath(error) || (skipUnreadableHostCandidate && unreadable)) {
            return undefined;
        }
    }

    return unwrap(answer);
}

function containsPath(paths: Paths, root: string, file: string): boolean {
    const relative = paths.relative(root, file);

    return (
        relative !== ".." && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative)
    );
}

async function enclosingContextRoot(
    env: ExecutionEnv,
    cwd: string,
    workspace: string | undefined,
    paths: Paths,
    context: Context,
): Promise<string | null> {
    for (let folder = cwd; paths.dirname(folder) !== folder; folder = paths.dirname(folder)) {
        if (folder === workspace) {
            return folder;
        }

        context.abortSignal?.throwIfAborted();
        const info = await present(env.fileInfo(paths.join(folder, ".git"), context));

        if (info?.kind === "directory" || info?.kind === "file") {
            return folder;
        }
    }

    return null;
}

async function readContextCandidate(
    env: ExecutionEnv,
    file: string,
    info: FileInfo | undefined,
    allowed: (file: string) => boolean,
    context: Context,
    host: boolean,
): Promise<ContextFile | undefined> {
    let source = file;

    if (info?.kind === "symlink") {
        const canonical = await present(env.canonicalPath(file, context), host);

        if (canonical === undefined || !allowed(canonical)) {
            return undefined;
        }

        source = canonical;
        info = await present(env.fileInfo(source, context), host);
    }

    if (info?.kind === "file") {
        const text = await present(env.readTextFile(source, context), host);

        if (text !== undefined) {
            return { path: file, content: text.replace(/^\uFEFF/, "") };
        }
    }
}

async function firstContextFile(
    env: ExecutionEnv,
    folder: string,
    allowed: (file: string) => boolean,
    paths: Paths,
    context: Context,
    host: boolean,
): Promise<ContextFile | undefined> {
    context.abortSignal?.throwIfAborted();
    const files = CONTEXT_FILES.map((name) => paths.join(folder, name));
    const stopProbes = new AbortController();
    const probeContext = withAbortSignal(stopProbes.signal, context);
    // Settle each speculative probe independently. A later error or stall must not hide an earlier winner.
    const probes = host ? [] : files.map((file) => settle(() => env.fileInfo(file, probeContext)));

    try {
        for (const [index, path] of files.entries()) {
            context.abortSignal?.throwIfAborted();
            const info = host
                ? await present(env.fileInfo(path, context), true)
                : await present(settledValue(await probes[index]!));
            const file = await readContextCandidate(env, path, info, allowed, context, host);

            if (file !== undefined) {
                return file;
            }
        }
    } finally {
        stopProbes.abort();
    }
}

async function settle<T>(read: () => Promise<T>): Promise<PromiseSettledResult<T>> {
    try {
        return { status: "fulfilled", value: await read() };
    } catch (reason) {
        return { status: "rejected", reason };
    }
}

function settledValue<T>(result: PromiseSettledResult<T>): T {
    if (result.status === "rejected") {
        throw result.reason;
    }

    return result.value;
}

async function readGoalsFile(
    env: ExecutionEnv,
    folder: string,
    allowed: (file: string) => boolean,
    paths: Paths,
    context: Context,
    host: boolean,
): Promise<ContextFile | undefined> {
    const file = paths.join(folder, GOALS_FILE);
    const info = await present(env.fileInfo(file, context), host);
    const candidate = await readContextCandidate(env, file, info, allowed, context, host);

    if (candidate === undefined || candidate.content.trim() === "") {
        return undefined;
    }

    if (Buffer.byteLength(candidate.content, "utf8") <= MAX_GOALS_BYTES) {
        return candidate;
    }

    const clipped = Buffer.from(candidate.content, "utf8")
        .subarray(0, MAX_GOALS_BYTES)
        .toString("utf8");

    return {
        path: candidate.path,
        content: `${clipped.trimEnd()}\n\n[Truncated GOALS.md at ${MAX_GOALS_BYTES} bytes; prune closed goals.]`,
    };
}

async function appendGoalsFile(
    files: ContextFile[],
    opts: {
        env: ExecutionEnv;
        goalsFolder: string;
        global: string | undefined;
        ignoreGlobal: boolean;
        paths: Paths;
        context: Context;
        host: boolean;
    },
): Promise<void> {
    const { env, goalsFolder, global, ignoreGlobal, paths, context, host } = opts;
    const goalsAllowed = (file: string) =>
        containsPath(paths, goalsFolder, file) &&
        (!ignoreGlobal || !containsPath(paths, global!, file));
    const goals = await readGoalsFile(env, goalsFolder, goalsAllowed, paths, context, host);

    if (goals !== undefined) {
        files.push(goals);
    }
}

/** Resolve the boundary before reading any context, then read one file per folder, outermost first. */
export async function contextSourcesIn(
    env: ExecutionEnv,
    cwd: string,
    context: Context,
    { workspace, agentDir, paths = posix, includeGoals = false }: ContextOptions = {},
): Promise<ContextSources> {
    context.abortSignal?.throwIfAborted();
    const folder = await present(env.canonicalPath(paths.normalize(cwd), context));
    const files: ContextFile[] = [];

    if (folder === undefined) {
        return { stopRoot: null, files };
    }

    const workspaceRoot =
        workspace === undefined
            ? undefined
            : await present(env.canonicalPath(paths.normalize(workspace), context));
    const stopRoot = await enclosingContextRoot(env, folder, workspaceRoot, paths, context);
    const root = stopRoot ?? folder;
    const global =
        agentDir === undefined ? undefined : await present(env.canonicalPath(agentDir, context));
    const ignoreGlobal = global !== undefined && !containsPath(paths, global, folder);
    const allowed = (file: string) =>
        containsPath(paths, root, file) && (!ignoreGlobal || !containsPath(paths, global, file));
    const folders = [folder];

    while (folders.at(-1) !== root) {
        folders.push(paths.dirname(folders.at(-1)!));
    }

    for (const directory of folders.reverse()) {
        const file = await firstContextFile(
            env,
            directory,
            allowed,
            paths,
            context,
            agentDir !== undefined,
        );

        if (file !== undefined) {
            files.push(file);
        }
    }

    if (includeGoals) {
        await appendGoalsFile(files, {
            env,
            goalsFolder: workspaceRoot ?? folder,
            global,
            ignoreGlobal,
            paths,
            context,
            host: agentDir !== undefined,
        });
    }

    return { stopRoot, files };
}

/** Project context in the Computer, with no Host filesystem fallback. */
export async function contextFilesIn(
    env: ExecutionEnv,
    cwd: string,
    context: Context,
    workspace?: string,
    includeGoals = false,
): Promise<ContextFile[]> {
    return (await contextSourcesIn(env, cwd, context, { workspace, includeGoals })).files;
}

/**
 * Use only the Host project's context; Pi's agent directory is not a global source. `home`: the workspace of a bot that
 * works in another folder. Its own file comes first (it changes least), and a file both walks reach comes once.
 */
export async function contextSourcesOnHost(
    cwd: string,
    agentDir: string,
    context: Context,
    workspace?: string,
    home?: string,
    includeGoals = false,
): Promise<ContextSources> {
    const read = (folder: string, root?: string, goals = false) => {
        const absolute = path.resolve(folder);
        const env = new NodeExecutionEnv({ cwd: absolute });

        return contextSourcesIn(env, absolute, context, {
            workspace: root,
            agentDir,
            paths: path,
            includeGoals: goals,
        });
    };

    const project = await read(cwd, workspace, home === undefined && includeGoals);

    if (home === undefined) {
        return project;
    }

    const env = new NodeExecutionEnv({ cwd: path.resolve(home) });
    const real = async ({ path: file }: ContextFile) =>
        (await present(env.canonicalPath(file, context), true)) ?? file;
    const known = new Set(await Promise.all(project.files.map(real)));
    const own: ContextFile[] = [];

    for (const file of (await read(home, home, includeGoals)).files) {
        if (!known.has(await real(file))) {
            own.push(file);
        }
    }

    return { stopRoot: project.stopRoot, files: [...own, ...project.files] };
}

/** Extra skill folders as Computer paths (`nadi/skills/skill-folders.ts`): a bot's own, and the owner's global ones. */
export type ExtraFolders = { bot: readonly string[]; global: readonly string[] };

/**
 * Where a session on the computer finds skills, in order: its own folder's, the bot's extra folders, then those every
 * bot shares, then the owner's global extra folders.
 */
export const skillFoldersIn = (cwd: string, home: string, extra?: ExtraFolders): string[] => [
    posix.join(cwd, ".pi", "skills"),
    posix.join(cwd, ".agents", "skills"),
    ...(extra?.bot ?? []),
    ...sharedSkillFolders(home),
    ...(extra?.global ?? []),
];

/** The skill folders every computer bot shares, in order. */
export const sharedSkillFolders = (home: string): string[] => [
    posix.join(home, ".pi", "agent", "skills"),
    posix.join(home, ".agents", "skills"),
    "/opt/skills",
    "/opt/nadi-app-skills",
    "/opt/nadi-skills",
];

/** How long all extra skill folders may take together, inside the 5 s resource deadline. */
const EXTRA_SCAN_MS = 3_000;

/** How deep below a skill folder a skill may be, as a folder of folders (`team/report/SKILL.md`). */
const SKILL_DEPTH = 3;
const SKILL_ENTRIES = 500;
const SKILL_READ_CONCURRENCY = 8;
const SKILL_BYTES = 256 * 1024;

const reservedSkillPath = (path: string) =>
    /^\/opt\/(?:pi-env|nadi|noid)(?:\/|$)/.test(posix.normalize(path));

/** Read a regular file through the computer. Discovery uses only a prefix; an explicit send requires the whole file. */
export async function readSkillIn(
    env: ExecutionEnv,
    file: string,
    context: Context,
    prefixOnly = false,
): Promise<string | undefined> {
    context.abortSignal?.throwIfAborted();

    if (reservedSkillPath(file)) {
        return undefined;
    }

    const real = await env.canonicalPath(file, context);

    if (!real.ok && missingPath(real.error)) {
        return undefined;
    }

    const path = unwrap(real);

    if (reservedSkillPath(path)) {
        return undefined;
    }

    context.abortSignal?.throwIfAborted();

    const opened = await env.openBinaryReader(path, { noFollow: true }, context);

    if (!opened.ok && (missingPath(opened.error) || opened.error.code === "is_directory")) {
        return undefined;
    }

    const reader = unwrap(opened);

    try {
        context.abortSignal?.throwIfAborted();

        const checkSize = async () => {
            if (unwrap(await reader.info(context)).size > SKILL_BYTES) {
                throw new Error("The computer skill is larger than 256 KB.");
            }
        };

        if (!prefixOnly) {
            await checkSize();
        }

        const bytes = unwrap(await reader.read(0, SKILL_BYTES, context));

        if (!prefixOnly && bytes.length === SKILL_BYTES) {
            await checkSize();
        }

        return new TextDecoder().decode(bytes);
    } finally {
        await reader.close(withoutAbortSignal(context));
    }
}

/** Read at most one entry past the limit, rather than materializing an arbitrarily large directory. */
async function skillEntries(
    env: ExecutionEnv,
    folder: string,
    context: Context,
): Promise<FileInfo[]> {
    context.abortSignal?.throwIfAborted();

    const opened = await env.openDirReader(folder, context);

    if (!opened.ok && missingPath(opened.error)) {
        return [];
    }

    const reader = unwrap(opened);
    const entries: FileInfo[] = [];

    try {
        for (;;) {
            context.abortSignal?.throwIfAborted();

            const page = unwrap(await reader.next(SKILL_ENTRIES + 1 - entries.length, context));

            entries.push(...page.entries);

            if (entries.length > SKILL_ENTRIES) {
                throw new Error("Too many entries in a computer skill folder.");
            }

            if (page.done) {
                return entries.sort((a, b) => a.name.localeCompare(b.name));
            }
        }
    } finally {
        await reader.close(withoutAbortSignal(context));
    }
}

export type ComputerSkill = Skill & { fallbackName: string };

/** Use the same metadata rules for discovery and the bytes read for an explicit send. */
export function parseComputerSkill(
    file: string,
    text: string,
    fallbackName: string,
): ComputerSkill | undefined {
    let frontmatter: Record<string, unknown>;

    try {
        frontmatter = parseFrontmatter(text).frontmatter as Record<string, unknown>;
    } catch {
        return undefined;
    }

    const name =
        typeof frontmatter.name === "string"
            ? frontmatter.name.trim() || fallbackName
            : fallbackName;
    const description =
        typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";

    if (description === "") {
        return undefined;
    }

    return {
        name,
        description,
        filePath: file,
        baseDir: posix.dirname(file),
        sourceInfo: { path: file, source: "computer" } as Skill["sourceInfo"],
        disableModelInvocation: frontmatter["disable-model-invocation"] === true,
        fallbackName,
    };
}

/** Resolve an entry's own skill before deciding whether the scan descends into it. */
async function probeSkill(env: ExecutionEnv, entry: FileInfo, depth: number, context: Context) {
    const topMarkdown = depth === 0 && entry.kind !== "directory" && entry.name.endsWith(".md");

    if (!topMarkdown && entry.kind === "file") {
        return {};
    }

    const file = topMarkdown ? entry.path : posix.join(entry.path, "SKILL.md");
    const text = await readSkillIn(env, file, context, true);

    if (text !== undefined) {
        return {
            skill: parseComputerSkill(
                file,
                text,
                topMarkdown ? entry.name.slice(0, -3) : entry.name,
            ),
        };
    }

    if (!topMarkdown && depth + 1 < SKILL_DEPTH) {
        return { child: entry.path };
    }

    return {};
}

async function scanSkills(
    env: ExecutionEnv,
    folder: string,
    depth: number,
    context: Context,
    skills: Map<string, ComputerSkill>,
): Promise<void> {
    const entries = (await skillEntries(env, folder, context)).filter(
        ({ name }) => !name.startsWith("."),
    );

    for (let index = 0; index < entries.length; index += SKILL_READ_CONCURRENCY) {
        context.abortSignal?.throwIfAborted();
        const group = entries.slice(index, index + SKILL_READ_CONCURRENCY);
        const probes = await Promise.allSettled(
            group.map((entry) => probeSkill(env, entry, depth, context)),
        );

        // Finish descendants before moving to the next sorted sibling; completion order never wins.
        for (const result of probes) {
            const { skill, child } = settledValue(result);

            if (skill !== undefined && !skills.has(skill.name)) {
                skills.set(skill.name, skill);
            }

            if (child !== undefined) {
                await scanSkills(env, child, depth + 1, context, skills);
            }
        }
    }
}

/**
 * Pi's skills in a session's environment, as Pi finds them on this machine: in each skill folder, a `.md` file at its
 * top, and below it every folder with a `SKILL.md` (a folder with one is a skill, and is not looked into further),
 * through symbolic links too; each with a description in its front matter. The first of each name wins. A folder that
 * is not there is skipped; one that cannot be read fails the whole look, so it is not taken for having none. Only an
 * `optional` folder (an extra one) that cannot be read is skipped whole, and the rest still load; `report` hears
 * whether each one could be read. Optional folders share a budget (`EXTRA_SCAN_MS`) shorter than the caller's
 * deadline, so slow ones are skipped and the others still finish.
 */
export async function skillsIn(
    env: ExecutionEnv,
    folders: readonly string[],
    context: Context,
    optional: ReadonlySet<string> = new Set(),
    report?: (folder: string, readable: boolean) => void,
): Promise<ComputerSkill[]> {
    const skills = new Map<string, ComputerSkill>();
    const budget = AbortSignal.timeout(EXTRA_SCAN_MS);
    const extraContext = withAbortSignal(budget, context);

    for (const folder of folders) {
        if (!optional.has(folder)) {
            await scanSkills(env, folder, 0, context, skills);
            continue;
        }

        // A stalled read may outlive its waiter. Only a completed folder can publish its entries.
        const staged = new Map<string, ComputerSkill>();

        try {
            await awaitResource((ctx) => scanSkills(env, folder, 0, ctx, staged), extraContext);
            extraContext.abortSignal?.throwIfAborted();
        } catch {
            context.abortSignal?.throwIfAborted();

            // Out of time is not unreadable: it says nothing about the folder.
            if (!budget.aborted) {
                report?.(folder, false);
            }

            continue;
        }

        for (const [name, skill] of staged) {
            if (!skills.has(name)) {
                skills.set(name, skill);
            }
        }

        report?.(folder, true);
    }

    return [...skills.values()];
}
