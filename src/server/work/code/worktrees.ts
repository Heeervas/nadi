/**
 * A session can work in a git worktree of its own: a checkout of the same repository, on a branch of its own, in
 * Nadi's data folder. Its changes stay apart from the folder it came from and from other sessions, and a fork in
 * a worktree tries another approach without touching the first. A worktree starts with the folder's files as they
 * are: the last commit, uncommitted changes, and new files. Ignored files, such as node_modules, are not copied.
 */
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { copyFile, lstat, mkdir } from "node:fs/promises";
import { basename, dirname, join, posix, resolve, sep } from "node:path";
import { describe, HttpError } from "../../runtime/errors.ts";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type ConversationId, InboxDoc, LiveDoc, type Tx } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { NadiApp } from "../../app.ts";
import { COMPUTER_HOME, onComputer } from "../../nadi/computer/computer.ts";
import { BackgroundDoc, type SessionMeta, SessionsDoc } from "../../storage/docs.ts";
import { type GitPlace, gitIn, HOST_GIT } from "./git.ts";

const computerFolder = `${COMPUTER_HOME}/worktrees`;

export type Worktree = {
    /** The worktree's folder. */
    path: string;
    branch: string;
    /** Legacy checkouts are on Host. Both release states fence new work. */
    environment?: "computer";
    release?: "releasing" | "released";
    /** The source repository keeps the branch. */
    source: string;
};

/** How many bytes of new files a new worktree gets, all together; any file that would go past it is left out. */
const MAX_COPIED_BYTES = 50 * 1024 * 1024;

async function regularFileSize(path: string, env?: ExecutionEnv) {
    if (env) {
        const info = await env.fileInfo(path, context);

        return info.ok && info.value.kind === "file" ? info.value.size : undefined;
    }

    const info = await lstat(path).catch(() => undefined);

    return info?.isFile() ? info.size : undefined;
}

/** Copy the repository's new (untracked, not ignored) files into the worktree. Returns the ones left out for size. */
async function copyNewFiles(
    root: string,
    into: string,
    place: GitPlace,
    env?: ExecutionEnv,
): Promise<string[]> {
    const skipped: string[] = [];
    let copied = 0;

    for (const path of (
        await place.git(root, ["ls-files", "--others", "--exclude-standard", "-z"])
    ).split("\0")) {
        if (path === "") {
            continue;
        }

        const from = env ? posix.join(root, path) : join(root, path);
        const size = await regularFileSize(from, env);

        if (size === undefined) {
            continue;
        }

        if (copied + size > MAX_COPIED_BYTES) {
            skipped.push(path);
            continue;
        }

        if (env) {
            const result = await env.exec(
                ["cp", "--parents", "-P", "--", path, into],
                { cwd: root, timeout: 60 },
                context,
            );

            if (!result.ok || result.value.exitCode !== 0) {
                throw new Error("Could not copy a Computer file.");
            }
        } else {
            await mkdir(dirname(join(into, path)), { recursive: true });
            await copyFile(from, join(into, path));
        }

        copied += size;
    }

    return skipped;
}

/** Bring the source's uncommitted tracked changes and new files into `into`; returns the files too big to copy. */
async function importUncommitted(
    root: string,
    into: string,
    place: GitPlace,
    env: ExecutionEnv | undefined,
): Promise<string[]> {
    const { git } = place;
    // Uncommitted changes to tracked files, as a commit object that changes nothing here; empty when there are none.
    const changes = (await git(root, ["stash", "create"])).trim();

    if (changes !== "") {
        await git(into, ["stash", "apply", changes]);
    }

    return copyNewFiles(root, into, place, env);
}

/**
 * Make a worktree for a session that works in `cwd`, under `folder`, named after `label`. Returns it, the folder
 * inside it that matches `cwd`, and the new files too big to copy. `clean` starts from the committed HEAD only,
 * without the source's uncommitted changes or new files.
 */
export async function createWorktree(
    app: NadiApp,
    cwd: string,
    label: string,
    options: { clean?: boolean } = {},
): Promise<{ worktree: Worktree; cwd: string; skipped: string[] }> {
    const env = computerEnv(app, cwd);
    const place = env ? gitIn(env, context) : HOST_GIT;
    const { git } = place;
    const folder = env ? await verifiedComputerFolder(env) : app.managedStorage.root("worktrees");
    const root = await git(cwd, ["rev-parse", "--show-toplevel"]).then(
        (value) => value.trim(),
        () => undefined,
    );

    if (root === undefined) {
        throw new HttpError(
            400,
            `${cwd} is not in a git repository, so it cannot have a worktree.`,
        );
    }

    // Where `cwd` is within the repository, as git sees it: `cwd` may be reached through a symbolic link, `root` not.
    const within = (await git(cwd, ["rev-parse", "--show-prefix"])).trim();

    if (
        !(await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(
            () => true,
            () => false,
        ))
    ) {
        throw new HttpError(400, "The repository has no commits yet: commit once, then try again.");
    }

    const slug =
        label
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 40) || "session";
    const name = `${slug}-${randomUUID().slice(0, 6)}`;
    const worktree: Worktree = {
        path: env ? posix.join(folder, name) : join(folder, name),
        branch: `nadi/${name}`,
        source: cwd,
        ...(env ? { environment: "computer" } : {}),
    };

    await git(root, ["worktree", "add", "-b", worktree.branch, worktree.path, "HEAD"]);

    try {
        const skipped = options.clean
            ? []
            : await importUncommitted(root, worktree.path, place, env);

        if (!env) {
            app.managedStorage.recordWorktree(name);
        }

        return {
            worktree,
            cwd: env ? posix.resolve(worktree.path, within) : resolve(worktree.path, within),
            skipped,
        };
    } catch (error) {
        await discardWorktree(app, worktree).catch(() => undefined);

        throw new HttpError(500, `The worktree could not be set up: ${describe(error)}`);
    }
}

/** Whether a folder is the worktree's or one inside it, also when reached through a symbolic link. */
export function inWorktree(worktree: Worktree, cwd: string): boolean {
    if (worktree.environment === "computer") {
        return cwd === worktree.path || posix.normalize(cwd).startsWith(worktree.path + "/");
    }

    const real = (path: string) => {
        try {
            return realpathSync(path);
        } catch {
            return resolve(path);
        }
    };

    const base = real(worktree.path);
    const folder = real(cwd);

    return folder === base || folder.startsWith(base + sep);
}

async function verifiedComputerFolder(env: ExecutionEnv) {
    const made = await env.createDir(computerFolder, { recursive: true }, context);
    const actual = made.ok ? await env.canonicalPath(computerFolder, context) : made;

    if (!actual.ok || actual.value !== computerFolder) {
        throw new HttpError(409, "Cannot verify the Computer worktree folder.");
    }

    return computerFolder;
}

function computerEnv(app: NadiApp, cwd: string) {
    if (app.claims(cwd) !== onComputer(cwd)) {
        throw new HttpError(400, "Worktrees require a Host or Computer repository.");
    }

    return onComputer(cwd) ? app.envAt(cwd) : undefined;
}

/** Undo a checkout that was never admitted. Never used for release. */
export async function discardWorktree(app: NadiApp, tree: Worktree) {
    const { git } = placement(app, tree);

    await git(tree.source, ["worktree", "remove", "--force", tree.path]);
    await git(tree.source, ["branch", "-D", tree.branch]);
}

export function managedName(dataDir: string, tree: Worktree) {
    const name = basename(tree.path);

    if (
        tree.environment !== undefined ||
        onComputer(tree.source) ||
        onComputer(tree.path) ||
        !name ||
        name === "." ||
        name === ".." ||
        resolve(dataDir, "worktrees", name) !== tree.path
    ) {
        throw new HttpError(409, "Not a managed Host worktree folder.");
    }

    return name;
}

function placement(app: NadiApp, tree: Worktree) {
    const env = computerEnv(app, tree.source);

    if (
        env &&
        tree.environment === "computer" &&
        posix.dirname(tree.path) === computerFolder &&
        tree.branch === `nadi/${posix.basename(tree.path)}`
    ) {
        return gitIn(env, context);
    }

    if (env || app.claims(tree.path)) {
        throw new HttpError(409, "Worktree environment changed.");
    }

    managedName(app.managedStorage.canonicalDataDir, tree);

    return HOST_GIT;
}

/** Check both sides: the source registry and the checkout itself. Git removal alone ignores ignored files. */
async function registered(tree: Worktree, place: GitPlace) {
    const list = await place.git(tree.source, ["worktree", "list", "--porcelain", "-z"]);

    return list.split("\0\0").find((row) => row.startsWith(`worktree ${tree.path}\0`));
}

export async function checkoutState(tree: Worktree, place: GitPlace) {
    const entry = await registered(tree, place);
    const { git } = place;
    const common = (cwd: string) =>
        git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);

    if (
        (await common(tree.source)) !== (await common(tree.path)) ||
        !entry?.split("\0").includes(`branch refs/heads/${tree.branch}`) ||
        (await git(tree.path, ["rev-parse", "--show-toplevel"])).trim() !== tree.path ||
        (await git(tree.path, ["symbolic-ref", "HEAD"])).trim() !== `refs/heads/${tree.branch}`
    ) {
        throw new HttpError(409, "Worktree repository or branch changed.");
    }

    const status = await git(tree.path, [
        "status",
        "--porcelain",
        "--untracked-files=all",
        "--ignored",
        "-z",
    ]);

    if (status.split("\0").some((line) => line.startsWith("!! "))) {
        return "ignored";
    }

    return status ? "changes" : "clean";
}

// A user shell command runs independently of the model's LiveDoc.
async function runningShell(app: NadiApp, id: ConversationId) {
    const chats = new Set(app.conversationsOf(id));
    const graph = await app.harness.watchTaskGraph(context);

    try {
        return Object.values(graph.value.tasks).some(
            (task) =>
                task.kind === app.shell.task.definition.name && chats.has(task.conversationId),
        );
    } finally {
        await graph.stop();
    }
}

async function activeWork(app: NadiApp, tx: Tx, id: ConversationId) {
    for (const chat of app.conversationsOf(id)) {
        const tasks = (await tx.doc(BackgroundDoc, chat)).items;

        if (
            (await tx.doc(LiveDoc, chat)).run ||
            (await tx.doc(InboxDoc, chat)).items.length ||
            Object.values(tasks).some(
                (task) =>
                    task.status === "running" ||
                    task.status === "starting" ||
                    (task.notify && task.endedAt !== undefined && task.toldAt === undefined),
            )
        ) {
            return true;
        }
    }

    return false;
}

/** No new session can join the checkout between the reservation and Git removal. */
export function requireAvailableFolder(sessions: Record<string, SessionMeta>, cwd: string) {
    for (const { worktree } of Object.values(sessions)) {
        if (
            worktree?.release === "releasing" &&
            (worktree.environment === "computer") === onComputer(cwd) &&
            inWorktree(worktree, cwd)
        ) {
            throw new HttpError(409, "This worktree is being released.");
        }
    }
}

/** Check the live subtree and reserve in the same Durable transaction as admission. */
async function reserve(app: NadiApp, tx: Tx, id: ConversationId, tree: Worktree, claim: boolean) {
    const sessions = (await tx.doc(SessionsDoc)).items;
    const current = sessions[String(id)]?.worktree;

    if (
        !current ||
        current.path !== tree.path ||
        current.branch !== tree.branch ||
        current.source !== tree.source ||
        current.environment !== tree.environment ||
        current.release
    ) {
        throw new HttpError(409, "Worktree changed or already released.");
    }

    if (await activeWork(app, tx, id)) {
        return "busy";
    }

    const inside = (cwd: string) =>
        app.claims(cwd) === (tree.environment === "computer") && inWorktree(tree, cwd);

    if (app.busyConversations().some((chat) => inside(app.cwdOf(chat)))) {
        return "busy";
    }

    if (Object.entries(sessions).some(([key, meta]) => key !== String(id) && inside(meta.cwd))) {
        return "shared";
    }

    if (claim) {
        await app.sessionCleanup.requireInactive(tx, app.conversationsOf(id), "release");
        current.release = "releasing";
    }

    return "clean";
}

const blocked = {
    ignored: "Its worktree has git-ignored files. Move or delete them first.",
    changes: "The worktree has uncommitted changes.",
    busy: "Pi is working in the worktree: stop it first.",
    shared: "Another session works in this worktree too. Move it first.",
};

function verifyFolder(app: NadiApp, tree: Worktree) {
    if (!tree.environment && !app.managedStorage.folder("worktrees", basename(tree.path))) {
        throw new HttpError(409, "Missing managed checkout.");
    }
}

export async function preflightWorktreeRelease(app: NadiApp, id: ConversationId, tree: Worktree) {
    const place = placement(app, tree);

    if (app.hasConversationEnv(id)) {
        throw new HttpError(409, "Cannot verify this worktree environment.");
    }

    verifyFolder(app, tree);

    if (await runningShell(app, id)) {
        return "busy";
    }

    const state = await app.harness.commit((tx) => reserve(app, tx, id, tree, false), context);

    return state === "clean" ? checkoutState(tree, place) : state;
}

async function finish(app: NadiApp, id: ConversationId, tree: Worktree, released: boolean) {
    await app.harness.commit(async (tx) => {
        const current = (await tx.doc(SessionsDoc)).items[String(id)]?.worktree;

        if (current?.path === tree.path && current.release === "releasing") {
            if (released) {
                current.release = "released";
            } else {
                delete current.release;
            }
        }
    }, context);
}

/** Caller authorizes the target. Leave uncertain outcomes fenced until reconciliation. */
export async function releaseSessionWorktree(app: NadiApp, id: ConversationId) {
    const tree = app.sessionMeta(id)?.worktree;

    if (!tree) {
        throw new HttpError(404, "This session has no worktree");
    }

    const state = await preflightWorktreeRelease(app, id, tree);

    if (state !== "clean") {
        throw new HttpError(409, blocked[state]);
    }

    const claimed = await app.harness.commit((tx) => reserve(app, tx, id, tree, true), context);

    if (claimed !== "clean") {
        throw new HttpError(409, blocked[claimed]);
    }

    const place = placement(app, tree);

    try {
        if (await runningShell(app, id)) {
            throw new HttpError(409, blocked.busy);
        }

        const final = await checkoutState(tree, place);

        if (final !== "clean") {
            throw new HttpError(409, blocked[final]);
        }

        verifyFolder(app, tree);

        await place.git(tree.source, ["worktree", "remove", tree.path]);
    } catch (error) {
        await reconcile(app, id, tree).catch(() => undefined);

        throw error;
    }

    await finish(app, id, tree, true);

    return tree.branch;
}

async function reconcile(app: NadiApp, id: ConversationId, tree: Worktree) {
    const place = placement(app, tree);

    if (await registered(tree, place)) {
        verifyFolder(app, tree);
        await checkoutState(tree, place);
        await finish(app, id, tree, false);

        return;
    }

    const info = await app.envAt(tree.source).fileInfo(tree.path, context);

    if (info.ok || info.error.code !== "not_found") {
        throw new HttpError(409, "Cannot confirm that the checkout is gone.");
    }

    await place.git(tree.source, ["rev-parse", "--verify", `refs/heads/${tree.branch}`]);
    await finish(app, id, tree, true);
}

export async function reconcileWorktreeReleases(app: NadiApp) {
    for (const [key, meta] of Object.entries(app.sessionCatalogue())) {
        if (meta.worktree?.release === "releasing") {
            await reconcile(app, Number(key) as unknown as ConversationId, meta.worktree).catch(
                (error) => app.log(`Worktree ${key} still read-only: ${describe(error)}`),
            );
        }
    }
}
