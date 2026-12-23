// Om's shared computer, without Docker: sessions whose folder an environment claims (here a virtual /remote tree,
// which does not exist on this machine, backed by a temp folder) must reach their files only through that
// environment. Each feature is checked on such a session: Pi's tools, the viewer, images, the @ list, @ mentions,
// attachments, AGENTS.md, and the git features that refuse it. The Computer's container lifecycle is checked with a
// fake docker.
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "../../helpers.ts";
import { copyImageRecipe } from "../../computer-docker-fixture.ts";
import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
    appendFileSync,
    chmodSync,
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { DirReader, ExecutionEnv, FileError, Result } from "@earendil-works/pi-durable/env";
import { Connection, LocalExecutionEnv, localDaemon } from "@earendil-works/pi-env";
import { createHandler } from "../../../src/server/http.ts";
import { EssentialsMonitor } from "../../../src/server/nadi/essentials.ts";
import { IMAGE_PATH } from "../../../src/server/nadi/computer/computer-image.ts";
import { ConfigStore } from "../../../src/server/runtime/config.ts";
import {
    ComputerImages,
    planImage,
    requireBuildSpace,
} from "../../../src/server/nadi/computer/computer-image.ts";
import { EMPTY_PACKAGES } from "../../../src/server/nadi/computer/computer-packages.ts";
import { bindKey, type ComputerBind } from "../../../src/server/nadi/computer/computer-binds.ts";
import {
    Computer,
    COMPUTER_WORKSPACES,
    type ComputerOptions,
    type Docker,
    dockerCommand,
    dockerLimit,
    hostWorkspacesDir,
    normalFolder,
    onComputer,
} from "../../../src/server/nadi/computer/computer.ts";

const VIRTUAL = "/remote";
const real = join(root, "remote-backing");
const outside = join(root, "remote-outside");
const daemon = new Connection({ command: [localDaemon()] });

/** `/remote/…` as the temp folder behind it, and back. */
const toReal = (path: string) => {
    if (path === VIRTUAL || path.startsWith(`${VIRTUAL}/`)) {
        return real + path.slice(VIRTUAL.length);
    }

    // The fixture's git subprocess returns its real absolute path in stdout.
    return isAbsolute(path) && !path.startsWith(`${root}/`) ? join(outside, path) : path;
};

const toVirtual = (value: unknown): unknown => {
    if (typeof value === "string") {
        if (value === outside || value.startsWith(`${outside}/`)) {
            return value.slice(outside.length) || "/";
        }

        return value === real || value.startsWith(`${real}/`)
            ? VIRTUAL + value.slice(real.length)
            : value;
    }

    if (Array.isArray(value)) {
        return value.map(toVirtual);
    }

    // Plain objects only (results, file infos): readers and buffers pass as they are.
    if (
        value !== null &&
        typeof value === "object" &&
        Object.getPrototypeOf(value) === Object.prototype
    ) {
        return Object.fromEntries(
            Object.entries(value).map(([key, each]) => [key, toVirtual(each)]),
        );
    }

    return value;
};

/** An environment whose paths are under /remote: what this machine's disk does not have, as on the shared computer. */
function mappedEnv(cwd: string): ExecutionEnv {
    // As the shared computer does on a folder's first use: its environment makes it.
    mkdirSync(toReal(cwd), { recursive: true });

    const env = new LocalExecutionEnv({ cwd: toReal(cwd), connection: daemon });
    // Temporary directories returned by this daemon are already real paths, like git's root.
    const temporary = new Set<string>();

    return new Proxy(env, {
        get(target, key) {
            if (key === "cwd") {
                return cwd;
            }

            const value = Reflect.get(target, key, target) as unknown;

            if (typeof value !== "function") {
                return value;
            }

            return async (...args: unknown[]) => {
                const mapped = args.map((arg) => {
                    if (typeof arg === "string") {
                        return temporary.has(arg) ? arg : toReal(arg);
                    }

                    if (arg !== null && typeof arg === "object" && "cwd" in arg) {
                        return { ...arg, cwd: toReal(String((arg as { cwd: string }).cwd)) };
                    }

                    return arg;
                });

                const result = await (value as (...a: unknown[]) => unknown).apply(target, mapped);

                if (key === "createTempDir") {
                    const dir = result as Result<string, FileError>;

                    if (dir.ok) {
                        temporary.add(dir.value);
                    }
                }

                if (key === "openDirReader") {
                    const opened = result as Result<DirReader, FileError>;

                    if (opened.ok) {
                        const reader = opened.value;

                        return {
                            ok: true,
                            value: {
                                close: (ctx: typeof context) => reader.close(ctx),
                                next: async (size: number, ctx: typeof context) =>
                                    toVirtual(await reader.next(size, ctx)),
                            },
                        };
                    }
                }

                return toVirtual(result);
            };
        },
    }) as ExecutionEnv;
}

/** "run COMMAND" calls bash; "check WORD" says whether WORD is in Pi's system prompt; tool results are echoed. */
const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`ok: ${text}`)]);
    }

    const [verb = "", ...rest] = text.split(" ");

    if (verb === "run") {
        return fauxAssistantMessage([fauxToolCall("bash", { command: rest.join(" ") })], {
            stopReason: "toolUse",
        });
    }

    if (verb === "check") {
        // What Pi was given before this message: its system prompt (as system entries) and the earlier messages.
        const { messages, systemPrompt } = request as {
            messages: unknown[];
            systemPrompt?: string;
        };
        const given = JSON.stringify({ systemPrompt, messages: messages.slice(0, -1) });

        return fauxAssistantMessage([fauxText(`has ${rest[0]}: ${given.includes(rest[0]!)}`)]);
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

let app: App;
let stopProviding: () => void;

before(async () => {
    mkdirSync(real, { recursive: true });
    app = await openApp(scriptedModel(route), join(root, "computer-data"));
    stopProviding = app.provideEnvironment({
        claims: (cwd) => cwd === VIRTUAL || cwd.startsWith(`${VIRTUAL}/`),
        env: mappedEnv,
    });
});

after(async () => {
    stopProviding?.();
    await app?.close();
    daemon.close();
    cleanUp();
});

async function answer(id: ConversationId): Promise<string> {
    const entries = await app.transcripts.allEntries(id, true);
    const last = entries.findLast((entry) => entry.kind === "assistant");

    return last?.kind === "assistant"
        ? last.blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("")
        : "";
}

test("a session in a claimed folder works there: Pi's tools run there, nothing on this machine", async () => {
    assert.ok(!existsSync(VIRTUAL), "the test needs /remote to be absent on this machine");

    const id = await newSession(app, `${VIRTUAL}/bots/alpha`);

    assert.equal(app.cwdOf(id), `${VIRTUAL}/bots/alpha`);
    assert.equal(app.onHost(id), false);

    await say(app, id, "run pwd > where.txt && echo done");
    assert.match(await answer(id), /done/);
    assert.equal(
        readFileSync(join(real, "bots", "alpha", "where.txt"), "utf8").trim(),
        join(real, "bots", "alpha"),
    );
});

test("the viewer, the @ list, and images read the claimed folder", async () => {
    const id = await newSession(app, `${VIRTUAL}/bots/beta`);
    const folder = join(real, "bots", "beta");

    mkdirSync(folder, { recursive: true });

    writeFileSync(join(folder, "notes.md"), "# Plan\nship it\n");
    mkdirSync(join(folder, "img"), { recursive: true });
    // A 1x1 PNG.
    writeFileSync(
        join(folder, "img", "dot.png"),
        Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
            "base64",
        ),
    );

    const view = await app.workspace.viewFile(id, owner(app), "notes.md");

    assert.equal(view.kind, "text");
    assert.equal(view.path, `${VIRTUAL}/bots/beta/notes.md`);
    assert.match(view.kind === "text" ? view.text : "", /ship it/);

    const folderView = await app.workspace.viewFile(id, owner(app), ".");

    assert.equal(folderView.kind, "folder");
    await assert.rejects(app.workspace.viewFile(id, owner(app), "missing.md"), /is not there/);

    const list = await app.workspace.fileList(id, owner(app));

    assert.deepEqual([...list.files].sort(), ["img/dot.png", "notes.md"]);

    const image = await app.workspace.remoteImage(id, owner(app), "img/dot.png");

    assert.equal(image.file, `${VIRTUAL}/bots/beta/img/dot.png`);
    assert.equal(
        Buffer.from(await image.read())
            .subarray(1, 4)
            .toString(),
        "PNG",
    );
    assert.match(
        image.etag,
        /^"[0-9a-z]+-[0-9a-z]+"$/,
        "an etag from size and time, without reading the file",
    );
    await assert.rejects(app.workspace.remoteImage(id, owner(app), "notes.md"), /Image not found/);
});

test("@ mentions and attachments reach Pi from the claimed folder", async () => {
    const id = await newSession(app, `${VIRTUAL}/bots/gamma`);
    const folder = join(real, "bots", "gamma");

    mkdirSync(folder, { recursive: true });

    writeFileSync(join(folder, "todo.txt"), "buy-llama-food\n");

    const upload = join(root, "computer-upload.txt");

    writeFileSync(upload, "attached-yak\n");
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "look at @todo.txt",
        requestId: crypto.randomUUID(),
        inlineFiles: true,
        attachments: [{ path: upload, name: "notes.txt", mime: "text/plain", size: 13 }],
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);

    // What the model got: the message with the mentioned file's text, and where the attachment is.
    const { messages } = await (await app.conversation(id)).context(context);
    const sent = JSON.stringify(messages.filter((message) => message.role === "user"));

    assert.match(sent, /buy-llama-food/, "the mentioned file came from the claimed folder");
    assert.match(
        sent,
        new RegExp(`${VIRTUAL}/bots/gamma/uploads/`),
        "Pi is told where the copy is on the computer",
    );
    assert.equal(
        readFileSync(join(folder, "uploads", "computer-upload.txt"), "utf8"),
        "attached-yak\n",
    );
});

test("a mentioned file over the limit stays a mention on the computer, at the path Pi reads it", async (t) => {
    const id = await newSession(app, `${VIRTUAL}/bots/gamma`);

    writeFileSync(join(real, "bots", "gamma", "long.txt"), "z".repeat(2_000));
    await app.setLimits(owner(app), { mentionedFileChars: 1_000 });
    t.after(() => app.setLimits(owner(app), { mentionedFileChars: null }));
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "see @long.txt",
        requestId: crypto.randomUUID(),
        inlineFiles: true,
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    const { messages } = await (await app.conversation(id)).context(context);
    const sent = JSON.stringify(messages.filter((message) => message.role === "user"));

    assert.doesNotMatch(sent, /zzzzzzzzzz/);
    assert.match(sent, new RegExp(`${VIRTUAL}/bots/gamma/long\\.txt: over the size limits`));
});

test("Computer context reaches the Git root but not its enclosing folders", async () => {
    const project = join(real, "bots", "delta");
    const child = join(project, "child");

    mkdirSync(child, { recursive: true });
    mkdirSync(join(project, ".git"));
    writeFileSync(join(real, "AGENTS.md"), "Top-level-walrus rule.\n");
    writeFileSync(join(project, "AGENTS.md"), "Delta-otter rule.\n");
    writeFileSync(join(child, "AGENTS.md"), "Child-puffin rule.\n");
    const id = await newSession(app, `${VIRTUAL}/bots/delta/child`);

    await say(app, id, "check Top-level-walrus");
    assert.equal(await answer(id), "has Top-level-walrus: false");
    await say(app, id, "check Delta-otter");
    assert.equal(await answer(id), "has Delta-otter: true");
    await say(app, id, "check Child-puffin");
    assert.equal(await answer(id), "has Child-puffin: true");
});

test("skills come from the claimed folder, not from this machine", async () => {
    const skill = (folder: string, name: string, description: string) => {
        mkdirSync(join(real, folder, name), { recursive: true });
        writeFileSync(
            join(real, folder, name, "SKILL.md"),
            `---\nname: ${name}\ndescription: ${description}\n---\nDo the thing.\n`,
        );
    };

    skill("bots/eta/.agents/skills", "heron-report", "Writes the Heron-kestrel report");
    skill("bots/eta/.pi/skills", "heron-report", "Shadowed-ibis copy that loses");
    skill("bots/eta/.agents/skills/team", "nested-one", "Nested-puffin helper");
    skill("shared-skills", "linked-one", "Linked-badger helper");
    symlinkSync(
        join(real, "shared-skills", "linked-one"),
        join(real, "bots", "eta", ".agents", "skills", "linked-one"),
    );
    skill("bots/eta/.agents/skills", "blank", " ");
    mkdirSync(join(real, "bots", "eta", ".agents", "skills", "no-description"), {
        recursive: true,
    });
    writeFileSync(
        join(real, "bots", "eta", ".agents", "skills", "no-description", "SKILL.md"),
        "Lone-gecko\n",
    );

    const id = await newSession(app, `${VIRTUAL}/bots/eta`);

    await say(app, id, "check Shadowed-ibis");
    assert.equal(await answer(id), "has Shadowed-ibis: true", ".pi/skills comes first");
    // Its folder there, named once for its skills (`formatSkills`; relative to cwd with sharedPromptCache on by default).
    await say(app, id, "check In .pi/skills/<name>/SKILL.md:");
    assert.match(await answer(id), /: true$/, "the skill's location is its relative path there");
    await say(app, id, "check - heron-report:");
    assert.match(await answer(id), /: true$/, "the skill is listed");
    await say(app, id, "check Heron-kestrel");
    assert.equal(await answer(id), "has Heron-kestrel: false", "the first of each name wins");
    await say(app, id, "check no-description");
    assert.equal(await answer(id), "has no-description: false", "no description, no skill");
    await say(app, id, "check skills/blank");
    assert.equal(await answer(id), "has skills/blank: false", "a blank description is none");
    await say(app, id, "check Nested-puffin");
    assert.equal(await answer(id), "has Nested-puffin: true", "a folder of skills is looked into");
    await say(app, id, "check Linked-badger");
    assert.equal(await answer(id), "has Linked-badger: true", "through a symbolic link");
});

test("Changes, diffs, undo, and branches run git in the claimed folder; unknown environment providers cannot create worktrees", async () => {
    const folder = join(real, "bots", "epsilon");
    const sh = (command: string) => execSync(command, { cwd: folder, stdio: "pipe" }).toString();

    mkdirSync(folder, { recursive: true });
    sh("git init -q -b main && git config user.email t@t && git config user.name t");
    writeFileSync(join(folder, "kept.txt"), "one\n");
    sh("git add kept.txt && git commit -qm first");
    writeFileSync(join(folder, "kept.txt"), "one\ntwo\n");
    writeFileSync(join(folder, "new.txt"), "fresh\n");
    // A name past ASCII survives git's output coming in pieces.
    writeFileSync(join(folder, "café-ünïcode.txt"), "é\n".repeat(20_000));

    const id = await newSession(app, `${VIRTUAL}/bots/epsilon`);

    // The computer is not known to be up: the branch is not asked for just to show it.
    assert.equal(app.workspace.head(id), undefined);

    const changes = await app.workspace.changes(id, owner(app));

    assert.deepEqual(
        changes.files.map((file) => [file.path, file.kind, file.added, file.removed]),
        [
            ["kept.txt", "modified", 1, 0],
            ["café-ünïcode.txt", "new", 20_000, 0],
            ["new.txt", "new", 1, 0],
        ],
    );
    assert.deepEqual(app.workspace.head(id), { branch: "main" }, "what Changes found");
    assert.match(await app.workspace.changeDiff(id, owner(app), "café-ünïcode.txt"), /^\+é$/m);
    assert.match(await app.workspace.changeDiff(id, owner(app), "kept.txt"), /^\+two$/m);

    // Output past what is kept stops git there, as it does here.
    writeFileSync(join(folder, "huge.txt"), "x".repeat(100).concat("\n").repeat(20_000));
    await assert.rejects(
        app.workspace.changeDiff(id, owner(app), "huge.txt"),
        /printed more than it may/,
    );
    await app.workspace.revertChange(id, owner(app), "huge.txt");

    await app.workspace.revertChange(id, owner(app), "kept.txt");
    await app.workspace.revertChange(id, owner(app), "new.txt");
    assert.equal(readFileSync(join(folder, "kept.txt"), "utf8"), "one\n");
    assert.equal(existsSync(join(folder, "new.txt")), false, "a new file undone is gone");

    await app.workspace.switchBranch(id, owner(app), { name: "feature", create: true });
    assert.deepEqual(app.workspace.head(id), { branch: "feature" }, "asked again at once");
    assert.deepEqual(
        (await app.workspace.branches(id, owner(app))).local.map((branch) => [
            branch.name,
            branch.current,
        ]),
        [
            ["feature", true],
            ["main", false],
        ],
    );
    await assert.rejects(
        app.workspace.switchBranch(id, owner(app), { name: "-bad" }),
        /cannot be a branch name/,
    );

    // A switch made by Pi there shows once its run ends.
    execSync("git switch -q main", { cwd: folder });
    app.workspace.runEnded(id);
    await until(
        () => JSON.stringify(app.workspace.head(id)) === JSON.stringify({ branch: "main" }),
        "the branch after the run",
    );

    // A folder there outside any repository says so.
    const plain = await newSession(app, `${VIRTUAL}/plain-${Date.now()}`);

    await assert.rejects(app.workspace.branches(plain, owner(app)), /not in a git repository/);
    assert.equal(
        app.workspace.inRepository(`${VIRTUAL}/bots/epsilon`),
        false,
        "no worktrees there",
    );
    await assert.rejects(
        app.commands.createSession(owner(app), { cwd: `${VIRTUAL}/bots/zeta`, worktree: true }),
        /Worktrees require a Host or Computer repository/,
    );
});

test("a session moves onto and off a claimed folder", async () => {
    const id = await newSession(app);

    assert.equal(app.onHost(id), true);
    await app.commands.configure(id, owner(app), { cwd: `${VIRTUAL}/bots/moved` });
    assert.equal(app.onHost(id), false);
    assert.equal(app.cwdOf(id), `${VIRTUAL}/bots/moved`);
});

test("a folder is judged once `..` and a final slash are resolved, never by its spelling", async () => {
    assert.equal(onComputer("/home/noid/bots/a/"), true);
    assert.equal(onComputer("/home/noid/../noid/bots/a"), true);
    assert.equal(onComputer("/home/noid/../../etc"), false);
    assert.equal(onComputer("/home/noidx/bots"), false);
    assert.equal(onComputer("home/noid/bots"), false, "only absolute paths");
    assert.equal(normalFolder("/home/noid/bots/a/"), "/home/noid/bots/a");

    // A path that only looks claimed is this machine's, and must be there: nothing is made for it.
    await assert.rejects(
        app.commands.createSession(owner(app), { cwd: `${VIRTUAL}/../${root}/made-by-mistake` }),
        /isn't there/,
    );
    assert.ok(!existsSync(join(root, "made-by-mistake")));

    const id = await newSession(app, `${VIRTUAL}/bots/slash/`);

    assert.equal(app.cwdOf(id), `${VIRTUAL}/bots/slash`);
});

test("someone other than the owner reaches only the session's folder, links included", async () => {
    const id = await newSession(app, `${VIRTUAL}/bots/theta`);
    const folder = join(real, "bots", "theta");

    mkdirSync(folder, { recursive: true });

    writeFileSync(join(real, "secret.txt"), "the-owner-only\n");
    writeFileSync(join(folder, "shared.txt"), "for-everyone\n");
    symlinkSync(join(real, "secret.txt"), join(folder, "link.txt"));

    const guest = app.config.addUser("Theta guest", "guest", [String(id)]).user;
    const shared = await app.workspace.viewFile(id, guest, "shared.txt");

    assert.equal(shared.kind === "text" && shared.text, "for-everyone\n");
    await assert.rejects(app.workspace.viewFile(id, guest, "link.txt"), /not there/);
    await assert.rejects(app.workspace.viewFile(id, guest, `${VIRTUAL}/secret.txt`), /not there/);

    const owners = await app.workspace.viewFile(id, owner(app), "link.txt");

    assert.equal(owners.kind === "text" && owners.text, "the-owner-only\n");
});

test("the computer is the owner's: a guest works there only in a session they were invited to", async () => {
    const id = await newSession(app, `${VIRTUAL}/bots/iota`);
    const everywhere = app.config.addUser("Everywhere guest", "guest").user;
    const invited = app.config.addUser("Invited guest", "guest", [String(id)]).user;

    assert.equal(app.canSee(everywhere, id), false);
    assert.ok(!app.sessions(everywhere).some((session) => session.id === Number(id)));
    await assert.rejects(
        app.commands.submit(id, everywhere, { text: "hi", requestId: crypto.randomUUID() }),
        /not shared with you/,
    );
    assert.equal(app.canSee(invited, id), true);
    assert.equal(app.canSee(owner(app), id), true);

    // Sessions on this machine stay shared as before.
    assert.equal(app.canSee(everywhere, await newSession(app)), true);
});

test("the desktop restart can queue maintenance only for the signed-in owner", async (t) => {
    const restart = t.mock.method(app.computer, "requestMaintenance", () => ({
        waiting: "restart" as const,
    }));
    const server = createServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const port = (server.address() as { port: number }).port;
    const call = (headers: Record<string, string>) =>
        fetch(`http://127.0.0.1:${port}/api/computer/restart`, {
            method: "POST",
            headers: { "x-pocket": "1", ...headers },
        });

    assert.equal((await call({ "x-forwarded-for": "192.0.2.1" })).status, 401);

    for (const role of ["guest", "viewer"] as const) {
        const { token } = app.config.addUser(role, role);

        assert.equal((await call({ authorization: `Bearer ${token}` })).status, 403);
    }

    assert.equal(restart.mock.callCount(), 0);
    const response = await call({ authorization: `Bearer ${app.config.ownerToken}` });

    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { waiting: "restart" });
    assert.equal(restart.mock.callCount(), 1);
});

test("computer status, installed tools, maintenance and folders check owner", async (t) => {
    const status = t.mock.method(app.computer, "status", async () => ({ state: "stopped" }));
    const installed = t.mock.method(app.computer, "installedTools", async () => ({
        state: "stopped",
    }));
    const recreate = t.mock.method(app.computer, "requestMaintenance", () => ({
        waiting: "recreate" as const,
    }));
    const cancel = t.mock.method(app.computer, "cancelMaintenance", () => {});
    const save = t.mock.method(app.computer, "saveBinds", async () => ({ revision: 1, binds: [] }));
    const rebuild = t.mock.method(app.computer, "requestRebuild", () => ({
        waiting: "rebuild" as const,
    }));
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const port = (server.address() as { port: number }).port;
    const call = (token: string, body?: object, path = body ? "/recreate" : "") =>
        fetch(`http://127.0.0.1:${port}/api/computer${path}`, {
            headers: { "x-pocket": "1", authorization: `Bearer ${token}` },
            ...(path === "/waiting"
                ? { method: "DELETE" }
                : body && {
                      method: ["/binds", "/packages"].includes(path) ? "PUT" : "POST",
                      body: JSON.stringify(body),
                  }),
        });

    for (const role of ["guest", "viewer"] as const) {
        const { token } = app.config.addUser(`Computer ${role}`, role);

        assert.equal((await call(token)).status, 403);
        assert.equal((await call(token, undefined, "/installed-tools")).status, 403);
        assert.equal((await call(token, {})).status, 403);
        assert.equal((await call(token, undefined, "/waiting")).status, 403);
        assert.equal((await call(token, { revision: 0, binds: [] }, "/binds")).status, 403);
        assert.equal(
            (await call(token, { revision: 0, ...EMPTY_PACKAGES }, "/packages")).status,
            403,
        );
        assert.equal((await call(token, { revision: 0 }, "/rebuild")).status, 403);
    }

    const token = app.config.ownerToken;

    assert.equal(
        status.mock.callCount() +
            recreate.mock.callCount() +
            save.mock.callCount() +
            cancel.mock.callCount() +
            rebuild.mock.callCount() +
            installed.mock.callCount(),
        0,
    );
    assert.deepEqual(await (await call(token, { revision: 0, binds: [] }, "/binds")).json(), {
        revision: 1,
        binds: [],
    });
    assert.deepEqual(await (await call(token)).json(), { state: "stopped" });
    assert.deepEqual(await (await call(token, undefined, "/installed-tools")).json(), {
        state: "stopped",
    });
    const accepted = await call(token, {});

    assert.equal(accepted.status, 202);
    assert.deepEqual(await accepted.json(), { waiting: "recreate" });
    assert.equal((await call(token, undefined, "/waiting")).status, 200);
    assert.equal(cancel.mock.callCount(), 1);
    await checkPackageDraft((body, path) => call(token, body, path));
    assert.equal(rebuild.mock.callCount(), 1);
});

async function checkPackageDraft(call: (body: object, path: string) => Promise<Response>) {
    const edit = {
        revision: 0,
        apt: ["tree"],
        npm: ["@scope/tool@1.2.3"],
        python: ["Example_Bits==1", "example-bits==1"],
    };
    const saved = await call(edit, "/packages");

    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), { ...edit, revision: 1, python: ["example-bits==1"] });
    assert.deepEqual(
        new ConfigStore(join(root, "computer-data")).computerPackages,
        app.config.computerPackages,
    );
    assert.equal((await call(edit, "/packages")).status, 409);

    for (const part of [
        { npm: ["https://example.invalid/pkg"] },
        { apt: ["--reinstall"] },
        { python: ["x==1", "X==2"] },
        { brew: [] },
    ]) {
        assert.equal((await call({ ...edit, revision: 1, ...part }, "/packages")).status, 400);
    }

    assert.equal((await call({ revision: 1, apt: ["x".repeat(4100)] }, "/packages")).status, 413);
    assert.equal((await call({ revision: 1 }, "/rebuild")).status, 202);
}

// ─── The Computer's lifecycle, with a fake docker ───────────────────────────────────────────

test("Recreate shares one admitted operation, changes the ID, and keeps the named volumes", async () => {
    const fake = fakeDocker({ state: "running", image: true });
    const old = fake.containers.get("noid-computer")!;
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const computer = fakeComputer(async (args, input) => {
        if (args[0] === "create") {
            entered.resolve();
            await resume.promise;
        }

        return fake.docker(args, input);
    });
    const retained = computer.connection;

    for (const kind of ["a tool call", "a terminal shell", "the shared browser"]) {
        const release = computer.hold(kind);

        try {
            assert.throws(() => computer.recreate(), new RegExp(`busy with ${kind}`));
            await assert.rejects(computer.restart(), { status: 409 });
        } finally {
            release();
        }
    }

    computer.desktopLease = () => "the owner";
    assert.throws(() => computer.recreate(), /desktop held by the owner/);
    computer.desktopLease = undefined;
    computer.desktopProgramsOpen = () => true;
    assert.throws(() => computer.recreate(), /Programs are open on the Desktop/);
    await assert.rejects(computer.restart(), /Programs are open on the Desktop/);
    computer.desktopProgramsOpen = undefined;
    assert.equal(fake.calls.length, 0);
    const result = computer.recreate();

    try {
        assert.equal(computer.recreate(), result);
        await entered.promise;
        assert.equal((await computer.status()).operation, "recreate");
        assert.throws(() => computer.hold("a terminal shell"), /busy with maintenance/);
        await assert.rejects(computer.start(), /busy with maintenance/);
        await assert.rejects(
            computer.use("the shared browser", async () => assert.fail()),
            { status: 409 },
        );
        const tool = await computer.env("/home/noid").exec("true", undefined, context);

        assert.ok(!tool.ok && /busy with maintenance/.test(tool.error.message));
    } finally {
        resume.resolve();
    }

    const outcome = await result;
    const current = fake.containers.get("noid-computer")!;

    assert.equal(outcome.state, "done");
    assert.equal(fake.calls.filter((call) => call.startsWith("create ")).length, 1);
    assert.notEqual(fake.idOf(current), fake.idOf(old));
    assert.deepEqual(current.volumes, old.volumes);
    assert.notEqual(computer.connection, retained);
    assert.deepEqual((await computer.status()).outcome, outcome);
    await computer.close();
});

test("first Recreate does not report success when the exact new container fails its handshake", async () => {
    const fake = fakeDocker({ state: "missing", image: true });
    const computer = fakeComputer(fake.docker, {
        probe: async (id) => {
            const created = fake.containers.get("noid-computer")!;

            assert.equal(id, fake.idOf(created));
            assert.ok(created.running);

            return false;
        },
    });

    await assert.rejects(computer.recreate(), /the new computer did not answer pi-env/);
    assert.equal((await computer.status()).outcome?.state, "failed");
});

test("a queued Recreate with a confirmed candidate start failure restores the running predecessor", async (t) => {
    const fake = fakeDocker({ state: "running", image: true });
    const old = fake.containers.get("noid-computer")!;
    const computer = fakeComputer((args, input) => {
        const staged = fake.containers.get("noid-computer-candidate");

        if (args[0] === "start" && staged && args[1] === fake.idOf(staged)) {
            return Promise.reject(new Error("cannot mount a directory onto a file"));
        }

        return fake.docker(args, input);
    });

    t.after(() => computer.close());
    computer.requestMaintenance("recreate");
    await until(async () => (await computer.status()).outcome !== undefined, "Recreate outcome");
    const { outcome } = await computer.status();

    assert.equal(outcome?.state, "kept");
    assert.match(outcome.message, /cannot mount a directory onto a file/);
    assert.equal(fake.containers.get("noid-computer"), old);
    assert.ok(old.running);
    assert.equal(fake.containers.size, 1);
});

test("Recreate rolls back a confirmed failed handshake even on the current image", async () => {
    const fake = fakeDocker({ state: "running", image: true });
    const old = fake.containers.get("noid-computer")!;
    const computer = fakeComputer(fake.docker, { probe: async () => false });

    assert.equal((await computer.recreate()).state, "kept");
    assert.equal(fake.containers.get("noid-computer"), old);
    assert.ok(old.running);
    assert.equal(fake.containers.size, 1);
});

test("explicit Restart builds and promotes a new image; waking keeps the stopped predecessor", async () => {
    const fake = fakeDocker({ state: "stopped", image: false, made: "older:1" });
    const computer = fakeComputer(fake.docker);
    const old = fake.containers.get("noid-computer")!;

    assert.equal(await computer.start(), fake.idOf(old));
    assert.match(computer.updatePending ?? "", /Restart/);
    assert.ok(!fake.calls.includes("build --quiet"));
    assert.deepEqual(await computer.restart(), {});
    const build = fake.calls.indexOf("build --quiet");
    const stop = fake.calls.findIndex((call) => call.startsWith("stop "));

    assert.ok(build >= 0 && stop > build, "build finishes before old work stops");
    assert.deepEqual([...fake.containers.keys()], ["noid-computer"]);
    const made = fake.containers.get("noid-computer")!;

    assert.equal(made.image, FAKE_IMAGE);
    assert.ok(made.running);
    assert.notEqual(fake.idOf(made), fake.idOf(old));
    assert.deepEqual(made.volumes, VOLUMES);
    assert.ok(!fake.calls.includes("image rm"));
});

test("the status page does not build; concurrent cold starts share one build and health check", async (t) => {
    const fake = fakeDocker({ state: "missing", image: false });
    const probe = t.mock.fn(async (id: string) =>
        ["Lab", "Lab-build-check"].some((name) => {
            const container = fake.containers.get(name);

            return container?.running && id === fake.idOf(container);
        }),
    );
    const computer = fakeComputer(fake.docker, { image: undefined, container: "Lab", probe });

    t.after(() => computer.close());
    const status = await computer.status();

    assert.ok("state" in status);
    assert.equal(status.state, "unavailable");
    assert.ok(!fake.calls.includes("build --quiet"));
    const ids = await Promise.all([computer.start(), computer.start(), computer.start()]);

    assert.deepEqual(ids, Array(3).fill(fake.idOf(fake.containers.get("Lab")!)));
    assert.equal(fake.calls.filter((call) => call === "build --quiet").length, 1);
    assert.equal(probe.mock.callCount(), 2, "isolated preflight and the exact first Computer");
    assert.equal(fake.containers.get("Lab")?.volumes["/home/nadi"], "Lab-home");
});

test("idle update prepares while the old computer serves, then waits for work and joins duplicate taps", async (t) => {
    const fake = fakeDocker({ state: "running", image: false, made: "older:1" });
    const old = fake.containers.get("noid-computer")!;
    let building = false;
    let worker = true;
    const prepared = Promise.withResolvers<void>();
    const computer = fakeComputer(
        async (args, input) => {
            if (args[0] === "build") {
                building = true;
                await prepared.promise;
            }

            if (args[0] === "exec" && worker) {
                return "42 0\n";
            }

            return fake.docker(args, input);
        },
        { idleMs: 1000, backgroundMs: 0 },
    );
    const release = computer.hold("a terminal shell");
    const unwatch = computer.watchIdle(10);

    t.after(async () => {
        unwatch();
        prepared.resolve();
        release();
        await computer.close();
    });
    await until(() => building, "automatic build starts");
    assert.equal(await computer.start(), fake.idOf(old));
    assert.ok(old.running);
    assert.deepEqual(computer.requestMaintenance("recreate"), { waiting: "recreate" });
    assert.deepEqual(computer.requestMaintenance("recreate"), { waiting: "recreate" });
    prepared.resolve();
    await until(async () => !(await computer.status()).preparing, "prepared image");
    assert.match((await computer.status()).busy ?? "", /terminal shell/);
    assert.ok(old.running);
    computer.cancelMaintenance();
    assert.equal((await computer.status()).waiting, undefined);
    assert.deepEqual(computer.requestMaintenance("recreate"), { waiting: "recreate" });
    release();
    await until(
        async () => /background/.test((await computer.status()).busy ?? ""),
        "a detached worker blocks Recreate even past the idle-stop cap",
        1000,
    );
    assert.equal(fake.containers.get("noid-computer"), old);
    assert.ok(old.running);
    worker = false;
    await until(async () => (await computer.status()).outcome?.state === "done", "queued Recreate");
    assert.notEqual(fake.containers.get("noid-computer"), old);
    assert.deepEqual(fake.containers.get("noid-computer")?.volumes, old.volumes);
    assert.equal(fake.calls.filter((call) => call.startsWith("create ")).length, 1);
});

function writeFakeProc(procs: Record<string, [comm: string, cmdline: string]>) {
    const dir = mkdtempSync(join(root, "work-proc-"));

    for (const [pid, [comm, cmdline]] of Object.entries(procs)) {
        mkdirSync(join(dir, pid));
        writeFileSync(
            join(dir, pid, "stat"),
            `${pid} (${comm}) S 1 1 1 0 -1 0 0 0 0 0 5 7 0 0 20 0 1 0 1 0 0\n`,
        );
        writeFileSync(join(dir, pid, "cmdline"), cmdline);
    }

    return dir;
}

test(
    "Recreate ignores start.sh's at-spi-bus-launcher paths while still waiting on user work",
    { skip: process.platform !== "linux" },
    async (t) => {
        const fake = fakeDocker({ state: "running", image: true });
        const old = fake.containers.get("noid-computer")!;
        const own: Record<string, [string, string]> = {
            "1": ["tini", "/usr/bin/tini\0--\0/opt/nadi/start.sh\0"],
            "21": ["at-spi-bus-laun", "/usr/libexec/at-spi-bus-launcher\0--launch-immediately\0"],
            "22": [
                "at-spi-bus-laun",
                "/usr/lib/at-spi2-core/at-spi-bus-launcher\0--launch-immediately\0",
            ],
            "23": ["at-spi2-registr", "/usr/libexec/at-spi2-registryd\0--use-gnome-session\0"],
            "24": [
                "at-spi2-registr",
                "/usr/lib/at-spi2-core/at-spi2-registryd\0--use-gnome-session\0",
            ],
        };
        const busyProc = writeFakeProc({
            ...own,
            "30": ["at-spi-bus-laun", "/tmp/at-spi-bus-launcher\0--launch-immediately\0"],
            "31": ["at-spi-bus-laun", "/usr/libexec/at-spi-bus-launcher\0--other\0"],
            "32": ["python3", "/usr/libexec/at-spi-bus-launcher\0--launch-immediately\0"],
            "33": ["at-spi2-registr", "/tmp/at-spi2-registryd\0--use-gnome-session\0"],
            "42": ["python3", "python3\0job.py\0"],
        });
        const idleProc = writeFakeProc(own);
        const harness = `import builtins, os, sys
proc, orig_list, orig_open = sys.argv[1], os.listdir, builtins.open
os.listdir = lambda p=".": orig_list(proc) if p == "/proc" else orig_list(p)
builtins.open = lambda p, *a, **k: orig_open(proc + p[5:], *a, **k) if isinstance(p, str) and p.startswith("/proc/") else orig_open(p, *a, **k)
exec(compile(sys.argv[2], "WORK_SCRIPT", "exec"), {})`;
        let activeProc = busyProc;
        let lastOut = "";
        const computer = fakeComputer((args, input) => {
            if (args[0] === "exec" && args.includes("/usr/bin/python3")) {
                lastOut = execFileSync(
                    "/usr/bin/python3",
                    ["-BI", "-c", harness, activeProc, args.at(-1)!],
                    {
                        encoding: "utf8",
                    },
                );

                return Promise.resolve(lastOut);
            }

            return fake.docker(args, input);
        });
        const unwatch = computer.watchIdle(10);

        t.after(async () => {
            unwatch();
            await computer.close();
        });
        assert.deepEqual(computer.requestMaintenance("recreate"), { waiting: "recreate" });
        await until(
            async () => /background/.test((await computer.status()).busy ?? ""),
            "work blocks",
            1000,
        );
        assert.deepEqual(
            lastOut
                .trim()
                .split("\n")
                .map((line) => line.split(" ")[0])
                .sort(),
            ["30", "31", "32", "33", "42"],
        );
        assert.equal(fake.containers.get("noid-computer"), old);
        activeProc = idleProc;
        await until(
            async () => (await computer.status()).outcome?.state === "done",
            "idle promotes",
            2000,
        );
        assert.notEqual(fake.containers.get("noid-computer"), old);
    },
);

function fakeBoundPackageComputer(
    fake: ReturnType<typeof fakeDocker>,
    store: ConfigStore,
    dataDir: string,
) {
    const creates: (readonly string[])[] = [];
    const computer = fakeComputer(
        (args, input) => {
            if (args[0] === "context") {
                return Promise.resolve("unix:///var/run/docker.sock");
            }

            if (args[0] === "info" && args[2]?.includes("SecurityOptions")) {
                return Promise.resolve(JSON.stringify(["Fedora Linux", []]));
            }

            if (args[0] === "create") {
                creates.push(args);
            }

            return fake.docker(args, input);
        },
        { bindConfig: { home: root, dataDir, store }, packageConfig: store },
    );

    return { computer, creates };
}

async function checkMaintenanceOutcome(computer: Computer, expected: "done" | "failed") {
    await until(async () => (await computer.status()).outcome !== undefined, "maintenance outcome");
    const outcome = (await computer.status()).outcome;

    assert.ok(outcome);
    assert.equal(outcome.state, expected, outcome.message);

    return outcome;
}

test("model Recreate waits and refuses a changed saved revision before mutating the fake Computer", async (t) => {
    const dataDir = join(root, "model-maintenance-data");
    const source = join(root, "model-maintenance-source");

    mkdirSync(source);
    const store = new ConfigStore(dataDir);
    const first = { source, target: "/mnt/first", mode: "ro" as const };
    const current = { ...first, target: "/mnt/current" };

    store.saveComputerBinds(0, [first]);
    const fake = fakeDocker({ state: "running", image: true });
    const old = fake.containers.get("noid-computer");
    const image = fake.activeImage();
    const { computer, creates } = fakeBoundPackageComputer(fake, store, dataDir);
    const release = computer.hold("fixture shell");
    const unwatch = computer.watchIdle(10);

    t.after(async () => {
        unwatch();
        release();
        await computer.close();
    });

    assert.deepEqual(
        computer.requestModelMaintenance("recreate", () => true),
        { waiting: "recreate" },
    );
    await until(
        async () => /fixture shell/.test((await computer.status()).busy ?? ""),
        "waiting for work",
    );
    const draft = computer.savePackages({ revision: 0, ...EMPTY_PACKAGES, apt: ["tree"] });

    assert.equal((await computer.status()).waiting, "recreate", "package draft is independent");
    store.saveComputerBinds(1, [current]);
    release();
    const stale = await checkMaintenanceOutcome(computer, "failed");

    assert.match(stale.message, /saved Computer folders changed/);
    assert.equal(fake.containers.get("noid-computer"), old);
    assert.ok(old?.running);
    assert.equal(creates.length, 0);
    assert.ok(!fake.calls.some((call) => /^stop |^rename /.test(call)));

    assert.deepEqual(
        computer.requestModelMaintenance("recreate", () => true),
        { waiting: "recreate" },
    );
    await checkMaintenanceOutcome(computer, "done");
    assert.equal(creates.length, 1);
    assert.ok(creates[0]?.includes(`${source}:/mnt/current:ro`));
    assert.ok(!creates[0]?.includes(`${source}:/mnt/first:ro`));
    assert.deepEqual((await computer.status()).folders?.active, [current]);
    assert.equal(fake.activeImage(), image, "Recreate retains the applied image");
    assert.deepEqual((await computer.status()).packageDraft, draft);

    store.saveComputerBinds(2, [first]);
    assert.deepEqual(
        computer.requestModelMaintenance("restart", () => true),
        { waiting: "restart" },
    );
    await checkMaintenanceOutcome(computer, "done");
    assert.deepEqual((await computer.status()).folders?.active, [current]);
    assert.deepEqual(
        (await computer.status()).packages?.applied.apt,
        [],
        "Restart never uses the new draft",
    );
    assert.deepEqual(fake.containers.get("noid-computer")?.volumes, old?.volumes);
});

for (const phase of ["inspect", "build"] as const) {
    test(`superseded model ${phase} failure cannot clear or report against the owner Rebuild`, async (t) => {
        const fake = fakeDocker({ state: "running", image: false, made: "legacy:base" });
        const preparing = Promise.withResolvers<void>();
        const fail = Promise.withResolvers<void>();
        const logged = Promise.withResolvers<void>();
        const reason = "fixture stale preparation";
        const dataDir = join(root, `superseded-${phase}`);
        const store = new ConfigStore(dataDir);
        let predecessorReads = 0;
        let blocked = false;
        const computer = fakeComputer(
            async (args, input) => {
                const recheck =
                    args[0] === "inspect" &&
                    args.at(-1) === "noid-computer" &&
                    ++predecessorReads === 2;

                if (!blocked && (phase === "inspect" ? recheck : args[0] === "build")) {
                    blocked = true;
                    preparing.resolve();
                    await fail.promise;

                    throw new Error(
                        phase === "inspect" ? `The computer needs attention: ${reason}` : reason,
                    );
                }

                return fake.docker(args, input);
            },
            {
                image: undefined,
                bindConfig: { home: root, dataDir, store },
                packageConfig: store,
                log: (message) => {
                    if (message.includes(reason) || message.includes("image did not build")) {
                        logged.resolve();
                    }
                },
            },
        );

        t.after(async () => {
            fail.resolve();
            await computer.close();
        });
        const draft = computer.savePackages({ revision: 0, ...EMPTY_PACKAGES, apt: ["tree"] });
        const modelAction = phase === "inspect" ? "recreate" : "restart";

        assert.deepEqual(
            computer.requestModelMaintenance(modelAction, () => true),
            { waiting: modelAction },
        );
        await preparing.promise;
        assert.deepEqual(computer.requestRebuild(draft.revision), { waiting: "rebuild" });
        fail.resolve();
        await logged.promise;
        const status = await computer.status();

        assert.equal(status.waiting, "rebuild");
        assert.equal(status.outcome, undefined);
        assert.ok(fake.containers.get("noid-computer")?.running);

        if (phase === "inspect") {
            assert.ok("state" in status && status.state === "needs attention");
            assert.ok("message" in status);
            assert.match(status.message ?? "", /fixture stale preparation/);
        }

        const unwatch = computer.watchIdle(10);

        t.after(unwatch);
        await until(
            async () => (await computer.status()).outcome !== undefined,
            "owner Rebuild settles",
        );
        const outcome = (await computer.status()).outcome;

        assert.equal(outcome?.state, "done", outcome?.message ?? "No owner Rebuild outcome");
        assert.deepEqual((await computer.status()).packages?.applied.apt, ["tree"]);
        assert.deepEqual(fake.containers.get("noid-computer")?.volumes, VOLUMES);
    });
}

test("automatic update discovery retries after Docker comes back", async (t) => {
    let offline = true;
    const fake = fakeDocker({
        state: "stopped",
        image: true,
        made: "older:1",
        fail: ([verb]) => offline && verb === "inspect" && "Cannot connect to the Docker daemon",
    });
    const computer = fakeComputer(fake.docker);
    const unwatch = computer.watchIdle(10);

    t.after(async () => {
        unwatch();
        await computer.close();
    });
    await until(
        async () => (await computer.status()).outcome?.state === "failed",
        "offline discovery",
    );
    offline = false;
    await until(
        async () => (await computer.status()).outcome?.state === "done",
        "update after reconnect",
        1000,
    );
    assert.equal(fake.containers.get("noid-computer")?.image, FAKE_IMAGE);
});

test("a foreign journal marker prevents both manual and idle stop of the last-good computer", async () => {
    const fake = fakeDocker({ state: "running", image: true });
    const old = fake.containers.get("noid-computer")!;
    const computer = fakeComputer(fake.docker);

    fake.containers.set("noid-computer-previous", { ...old, running: false, ours: false });
    await assert.rejects(computer.restart(), /needs attention/);
    await assert.rejects(computer.stop({ ifIdle: true }), /needs attention/);
    assert.ok(old.running);
    assert.ok(!fake.calls.some((call) => call.startsWith("stop ")));
});

test("a failed build keeps last-good; an image-inspect outage never starts a build", async () => {
    const fake = fakeDocker({
        state: "stopped",
        image: false,
        made: "older:1",
        fail: ([verb]) => verb === "build",
    });
    const old = fake.containers.get("noid-computer")!;

    assert.match((await fakeComputer(fake.docker).restart()).updatePending ?? "", /did not build/);
    assert.ok(old.running);
    assert.equal(fake.containers.get("noid-computer"), old);
    const outage = fakeDocker({
        state: "running",
        image: true,
        made: "older:1",
        fail: ([verb]) => verb === "image" && "engine denied inspect",
    });

    await assert.rejects(fakeComputer(outage.docker).restart(), /engine denied inspect/);
    assert.ok(!outage.calls.some((call) => /^(stop|build) /.test(call)));
});

test("a rejected stage leaves last-good usable on the next start", async () => {
    const fake = fakeDocker({
        state: "running",
        image: true,
        made: "older:1",
        fail: ([verb]) => verb === "create",
    });
    const old = fake.containers.get("noid-computer")!;

    await assert.rejects(fakeComputer(fake.docker).restart(), /needs attention.*create/);
    assert.equal(await fakeComputer(fake.docker).start(), fake.idOf(old));
    assert.ok(old.running);
    assert.deepEqual([...fake.containers.keys()], ["noid-computer"]);
});

test("Restart re-arms the idle watcher both with and without a replacement", async () => {
    for (const made of [FAKE_IMAGE, "older:1"]) {
        const fake = fakeDocker({ state: "running", image: true, made });
        let now = 0;
        const computer = fakeComputer(fake.docker, {
            now: () => now,
            idleMs: 100,
            backgroundMs: 0,
        });
        const unwatch = computer.watchIdle(10);

        try {
            await computer.restart();
            const current = fake.containers.get("noid-computer")!;

            assert.ok(current.running);
            now += 200;
            await until(() => !current.running, "Restart to re-arm idle stop", 2000);
        } finally {
            unwatch();
            await computer.close();
        }
    }
});

test("two Computers sharing one engine cannot enter lifecycle mutations together", async () => {
    const fake = fakeDocker({ state: "running", image: true, made: "older:1" });
    const old = fake.containers.get("noid-computer")!;
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();

    const docker: Docker = async (args, input) => {
        if (args[0] === "create") {
            entered.resolve();
            await resume.promise;
        }

        return fake.docker(args, input);
    };

    const switching = fakeComputer(docker).restart();

    await entered.promise;

    try {
        await assert.rejects(fakeComputer(docker).start(), /already running|busy/);
        await assert.rejects(fakeComputer(docker).stop(), /already running|busy/);
        assert.equal(fake.containers.get("noid-computer"), old);
        assert.ok(old.running);
    } finally {
        resume.resolve();
    }

    await switching;
    assert.notEqual(await fakeComputer(docker).start(), fake.idOf(old));
    assert.equal(fake.containers.size, 1);
});

test("recovery rolls back a startup failure, but not EOF or a wrong-home candidate", async () => {
    for (const mode of ["failed", "ambiguous", "wrong home"]) {
        const fake = fakeDocker({ state: "missing", image: true });
        const old = { running: false, image: "older:1", ours: true, volumes: VOLUMES };
        const made = {
            running: mode !== "wrong home",
            image: FAKE_IMAGE,
            ours: true,
            replaces: fake.idOf(old),
            volumes: mode === "wrong home" ? { ...VOLUMES, "/home/noid": "elsewhere" } : VOLUMES,
        };

        fake.containers.set("noid-computer-previous", old);
        fake.containers.set("noid-computer-candidate", made);
        const relay = join(root, `probe-${mode}`);
        const marker = mode === "failed" ? "NADI_PI_ENV_NOT_EXECUTABLE" : "NADI_PI_ENV_EXITED";

        writeFileSync(relay, `#!/bin/sh\necho ${marker} >&2\n`, { mode: 0o700 });
        const computer = fakeComputer(fake.docker, { docker: relay, probe: undefined });

        if (mode === "failed") {
            assert.equal(await computer.start(), fake.idOf(old));
            assert.ok(old.running, "last good accepts tool connections");
            assert.equal(await fake.docker(["exec", fake.idOf(old), "true"]), "");
            assert.deepEqual([...fake.containers.keys()], ["noid-computer"]);
        } else {
            await assert.rejects(computer.start(), /needs attention/);
            assert.equal(fake.containers.get("noid-computer-candidate"), made);
            assert.ok(!fake.calls.some((call) => /^(stop|rm|rename) /.test(call)));
        }
    }
});

test("a missing or shared volume prevents Restart before any container mutation", async () => {
    for (const mode of ["missing", "in use"]) {
        const fake = fakeDocker({
            state: "stopped",
            image: true,
            made: "older:1",
            fail: ([verb]) => mode === "missing" && verb === "volume" && "volume missing",
        });
        const old = fake.containers.get("noid-computer");

        if (mode === "in use") {
            fake.containers.set("other", {
                running: true,
                image: "other",
                ours: false,
                volumes: { "/other": VOLUMES["/home/linuxbrew"] },
            });
        }

        await assert.rejects(fakeComputer(fake.docker).restart(), /volume missing|in use/);
        assert.equal(fake.containers.get("noid-computer"), old);
        assert.ok(!fake.calls.some((call) => /^(rename|rm|create) /.test(call)));
    }
});

test("a container Nadi did not create, or with another home, is never replaced or removed", async () => {
    const mutations = ["rename", "rm", "create", "start", "stop", "build"];
    const foreign = { running: false, image: "other:1", ours: false, volumes: VOLUMES };
    const cases = {
        "a stranger with the computer's name": { "noid-computer": foreign },
        "a running stranger with the computer's name": {
            "noid-computer": { ...foreign, running: true },
        },
        "a stranger with the expected image and an operator restoration marker": {
            "noid-computer": {
                ...foreign,
                image: FAKE_IMAGE,
                labels: { "noid.computer.operator-restored": "1" },
            },
        },
        "another home": {
            "noid-computer": { ...foreign, ours: true, volumes: { "/home/noid": "elsewhere" } },
        },
        "a stranger named as the old one": {
            "noid-computer-previous": foreign,
        },
        "a stranger where the new one would be": {
            "noid-computer-previous": { ...foreign, ours: true },
            "noid-computer": foreign,
        },
    };

    for (const [name, containers] of Object.entries(cases)) {
        const fake = fakeDocker({ state: "missing", image: true });

        for (const [key, container] of Object.entries(containers)) {
            fake.containers.set(key, container);
        }

        await assert.rejects(fakeComputer(fake.docker).start(), /needs attention/, name);
        assert.ok(
            !fake.calls.some((call) => mutations.includes(call.split(" ")[0]!)),
            `${name}: nothing changed (${fake.calls.join(", ")})`,
        );
    }

    const running = fakeDocker({ state: "missing", image: true });

    running.containers.set("noid-computer", { ...foreign, running: true });
    await assert.rejects(fakeComputer(running.docker).restart(), /needs attention/);
    assert.equal(running.containers.get("noid-computer")?.running, true);
    assert.ok(!running.calls.includes("stop --time"));

    // A docker that cannot answer is not a missing computer: nothing is built or made.
    const down = fakeDocker({
        state: "stopped",
        image: true,
        fail: (args) => args[0] === "inspect" && "Cannot connect to the Docker daemon",
    });

    await assert.rejects(fakeComputer(down.docker).start(), /Cannot connect/);
    assert.ok(!down.calls.some((call) => mutations.includes(call.split(" ")[0]!)));
});

test("a computer is made with no capabilities, no new privileges, and a bound on processes (rakazo 023d408b4)", async () => {
    let made: readonly string[] = [];
    const fake = fakeDocker({ state: "missing", image: true });

    const docker: Docker = (args, input) => {
        if (args[0] === "create") {
            made = args;
        }

        return fake.docker(args, input);
    };

    await fakeComputer(docker).start();
    const flag = (name: string) => made[made.indexOf(name) + 1];

    assert.equal(flag("--cap-drop"), "ALL");
    assert.equal(flag("--security-opt"), "no-new-privileges");
    assert.equal(flag("--pids-limit"), "4096");
});

test("a docker command that does not answer fails in time, so the computer's start is not held for good (rakazo 88737d37e)", async () => {
    // A docker that hangs, as a stuck Docker Desktop or an ssh:// host does. `exec`: the hung process is the one
    // killed; a sleep left behind as its child kept the test process open for its 30 s.
    const folder = mkdtempSync(join(root, "hung-docker-"));
    const hung = join(folder, "docker");

    writeFileSync(hung, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(hung, 0o755);
    const docker = dockerCommand(hung, () => 300);
    const started = Date.now();

    await assert.rejects(docker(["inspect", "noid-computer"]), /did not answer in 0 s/);
    assert.ok(Date.now() - started < 5_000, "failed in time, not after the sleep");
    // On another machine, the error names the command, not the host flag.
    await assert.rejects(
        docker(["-H", "ssh://me@box", "inspect", "noid-computer"]),
        /docker inspect did not answer/,
    );

    // Explicit builds have a separate bound.
    assert.equal(dockerLimit(["build", "--quiet"]), 1_500_000);
    assert.equal(dockerLimit(["start", "noid-computer"]), 120_000);
    assert.equal(dockerLimit(["inspect", "noid-computer"]), 60_000);
});

test("a computer on another machine: every docker command names its engine", async () => {
    const engines = new Set<string>();
    const inner = fakeDocker({ state: "stopped", image: true });

    const docker: Docker = (args, input) => {
        assert.equal(args[0], "-H");
        engines.add(args[1]!);
        // The host changes no time limit.
        assert.equal(dockerLimit(args), dockerLimit(args.slice(2)), args.join(" "));

        return inner.docker(args.slice(2), input);
    };

    const computer = fakeComputer(docker, { dockerHost: "ssh://me@box" });

    assert.equal(dockerLimit(["-H", "ssh://me@box", "build", "--quiet"]), 1_500_000);
    assert.equal(dockerLimit(["-H", "ssh://me@box", "start", "noid-computer"]), 120_000);
    await computer.start();
    await computer.stop();
    assert.deepEqual([...engines], ["ssh://me@box"]);
    assert.ok(inner.calls.includes(`start ${inner.idOf(inner.containers.get("noid-computer")!)}`));
    assert.ok(inner.calls.some((call) => call.startsWith("stop")));
});

test("workspace paths are pinned to ~/Nadi/computer regardless of legacy env vars and require an exact writable /nadi bind", async (t) => {
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        DOCKER_HOST: undefined,
        NADI_WORKSPACES_DIR: undefined,
        NOID_WORKSPACES_DIR: undefined,
    };
    const dataDir = join(root, "workspace-path-data");
    const backing = join(root, "Nadi", "computer");
    const older = join(root, "older-workspaces");
    const fake = fakeDocker({ state: "running", image: true });
    const active = fake.containers.get("noid-computer")!;

    const localDocker: Docker = (args, input) => {
        if (args[0] === "context") {
            return Promise.resolve("unix:///var/run/docker.sock");
        }

        if (args[0] === "info" && args[2]?.includes("SecurityOptions")) {
            return Promise.resolve(JSON.stringify(["Fedora Linux", []]));
        }

        return fake.docker(args, input);
    };

    const computer = fakeComputer(localDocker, {
        bindConfig: { home: root, dataDir, store: new ConfigStore(dataDir) },
    });

    t.mock.property(process, "env", env);
    t.after(() => computer.close());
    assert.equal(hostWorkspacesDir(root), backing);
    env.NOID_WORKSPACES_DIR = older;
    env.NADI_WORKSPACES_DIR = older;
    assert.equal(hostWorkspacesDir(root), backing, "legacy env overrides are ignored");
    active.binds = [{ source: older, target: COMPUTER_WORKSPACES, mode: "rw" }];
    assert.equal(await computer.hasWorkspaceBind(), false);
    active.binds = [{ source: backing, target: COMPUTER_WORKSPACES, mode: "ro" }];
    assert.equal(await computer.hasWorkspaceBind(), false);
    active.binds[0]!.mode = "rw";
    assert.equal(await computer.hasWorkspaceBind(), true);
});

test("managed /nadi bind mounts on first wake for UID 1000, omits before mount on UID mismatch, drops legacy /mnt/agents-workspaces on Recreate, and refuses retired execution", async (t) => {
    const localDocker = (fake: ReturnType<typeof fakeDocker>, creates: (readonly string[])[]) => {
        return (args: readonly string[], input?: NodeJS.ReadableStream) => {
            if (args[0] === "context") {
                return Promise.resolve("unix:///var/run/docker.sock");
            }

            if (args[0] === "info" && args[2]?.includes("SecurityOptions")) {
                return Promise.resolve(JSON.stringify(["Fedora Linux", []]));
            }

            if (args[0] === "create") {
                creates.push(args);
            }

            return fake.docker(args, input);
        };
    };

    // 1. Clean first boot with UID 1000 mounts ~/Nadi/computer -> /nadi automatically.
    const home1 = mkdtempSync(join(root, "cw-uid1000-"));
    const data1 = join(home1, ".nadi");
    const store1 = new ConfigStore(data1);
    const fake1 = fakeDocker({ state: "missing", image: true });
    const creates1: (readonly string[])[] = [];
    const comp1 = fakeComputer(localDocker(fake1, creates1), {
        bindConfig: { home: home1, dataDir: data1, store: store1 },
        hostUid: () => 1000,
    });

    t.after(() => comp1.close());
    assert.equal(await comp1.managedWorkspaceReady(), true);
    await comp1.start();
    const expectedSource = join(home1, "Nadi", "computer");

    assert.ok(creates1[0]?.includes(`type=bind,source=${expectedSource},target=/nadi`));
    assert.equal(await comp1.hasWorkspaceBind(), true);
    assert.deepEqual(
        (await comp1.status()).folders?.active,
        [],
        "/nadi excluded from user folders",
    );
    assert.equal((await comp1.status()).folders?.pending, false);
    assert.ok(comp1.lastActiveBindMounts().some((b) => b.source === expectedSource));

    // Retired /mnt/agents-workspaces stays classified as Computer and refuses execution.
    assert.equal(onComputer("/mnt/agents-workspaces/builder-workspace"), true);
    assert.equal(onComputer("/nadi/bots/builder"), true);
    const retiredExec = await comp1
        .env("/mnt/agents-workspaces/builder-workspace")
        .exec("pwd", undefined, context);

    assert.equal(retiredExec.ok, false);
    assert.match(retiredExec.error.message, /was replaced by \/nadi\/bots\/builder/);
    await assert.rejects(
        comp1.prepare("/mnt/agents-workspaces/builder-workspace"),
        /was replaced by \/nadi\/bots\/builder/,
    );

    // 2. Host UID != 1000 omits /nadi BEFORE mount and emits an owner notice.
    const home2 = mkdtempSync(join(root, "cw-uid2000-"));
    const data2 = join(home2, ".nadi");
    const fake2 = fakeDocker({ state: "missing", image: true });
    const creates2: (readonly string[])[] = [];
    const notices: string[] = [];
    const comp2 = fakeComputer(localDocker(fake2, creates2), {
        bindConfig: { home: home2, dataDir: data2, store: new ConfigStore(data2) },
        hostUid: () => 2000,
        workspaceNotice: (_level, message) => notices.push(message),
    });

    t.after(() => comp2.close());
    assert.equal(await comp2.managedWorkspaceReady(), false);
    await comp2.start();
    assert.ok(!creates2[0]?.some((arg) => arg.includes(":/nadi:")));
    assert.equal(await comp2.hasWorkspaceBind(), false);
    assert.ok(notices.some((msg) => /UID 2000/.test(msg)));

    // 3. Recreate preserves unrelated user binds, drops legacy /mnt/agents-workspaces, and mounts /nadi.
    const home3 = mkdtempSync(join(root, "cw-recreate-"));
    const data3 = join(home3, ".nadi");
    const keepDir = join(home3, "skills-ro");
    const oldWsDir = join(home3, "agents-workspaces");

    mkdirSync(keepDir, { recursive: true });
    mkdirSync(oldWsDir, { recursive: true });
    const store3 = new ConfigStore(data3);

    store3.saveComputerBinds(0, [
        { source: keepDir, target: "/mnt/skills", mode: "ro" },
        { source: oldWsDir, target: "/mnt/agents-workspaces", mode: "rw" },
    ]);
    const fake3 = fakeDocker({ state: "running", image: true });
    const old3 = fake3.containers.get("noid-computer")!;

    old3.binds = [
        { source: keepDir, target: "/mnt/skills", mode: "ro" },
        { source: oldWsDir, target: "/mnt/agents-workspaces", mode: "rw" },
    ];
    old3.bindDigest = createHash("sha256").update(bindKey(old3.binds)).digest("hex");
    const creates3: (readonly string[])[] = [];
    const comp3 = fakeComputer(localDocker(fake3, creates3), {
        bindConfig: { home: home3, dataDir: data3, store: store3 },
        hostUid: () => 1000,
    });

    t.after(() => comp3.close());
    assert.equal((await comp3.recreate()).state, "done");
    assert.ok(
        creates3[0]?.includes(`type=bind,source=${join(home3, "Nadi", "computer")},target=/nadi`),
    );
    assert.ok(creates3[0]?.includes(`${keepDir}:/mnt/skills:ro`));
    assert.ok(!creates3[0]?.some((arg) => arg.includes("/mnt/agents-workspaces")));
    assert.deepEqual((await comp3.status()).folders?.active, [
        { source: keepDir, target: "/mnt/skills", mode: "ro" },
    ]);
    assert.deepEqual((await comp3.status()).folders?.binds, [
        { source: keepDir, target: "/mnt/skills", mode: "ro" },
    ]);
    assert.equal(store3.computerBinds.binds.length, 2, "stored config untouched until save");
    assert.equal((await comp3.status()).folders?.pending, false);
});

test("starting a Computer selects no app bridge unless configured and connects only a verified bridge", async (t) => {
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        NADI_COMPUTER: undefined,
        NOID_COMPUTER: undefined,
        NADI_COMPUTER_APP_NETWORK: undefined,
    };
    const bridge = "fixture-apps";
    const bridgeId = "a".repeat(64);

    t.mock.property(process, "env", env);

    for (const [setting, confirmed] of [
        [undefined, ""],
        [bridge, ""],
        [bridge, bridgeId],
    ] as const) {
        const fake = fakeDocker({ state: "missing", image: true });
        const networkCalls: string[] = [];

        env.NADI_COMPUTER_APP_NETWORK = setting;
        const computer = fakeComputer(
            async (args, input) => {
                if (args[0] !== "network") {
                    return fake.docker(args, input);
                }

                networkCalls.push(args[1]!);

                if (args[1] === "inspect") {
                    assert.equal(args.at(-1), bridge);
                    assert.match(args[3]!, /\.Internal.*\.Driver "bridge"/);

                    return confirmed;
                }

                assert.deepEqual(args, [
                    "network",
                    "connect",
                    "--alias",
                    "nadi-computer",
                    bridgeId,
                    fake.idOf(fake.containers.get("nadi-computer")!),
                ]);

                return "";
            },
            { container: undefined },
        );

        t.after(() => computer.close());
        const id = await computer.start();

        const status = await computer.status();

        assert.ok("containerId" in status);
        assert.equal(status.containerId, id);
        env.NADI_COMPUTER_APP_NETWORK = undefined;
        const reopened = fakeComputer(fake.docker, { container: undefined });

        t.after(() => reopened.close());
        assert.equal(await reopened.start(), id, "unsetting leaves the existing container alone");
        assert.ok(!fake.calls.some((call) => call.startsWith("network ")));
        assert.deepEqual(
            networkCalls,
            setting === undefined ? [] : confirmed ? ["inspect", "connect"] : ["inspect"],
        );
    }
});

/** The computer's two named volumes, by the folder each is mounted at. */
const VOLUMES = {
    "/home/nadi": "noid-computer-home",
    "/home/linuxbrew": "noid-computer-linuxbrew",
};

const FAKE_IMAGE = "noid-computer:test-current";

function fakeComputer(docker: Docker, options: ComputerOptions = {}): Computer {
    return new Computer(
        {
            container: "noid-computer",
            image: FAKE_IMAGE,
            lifecycleDir: join(root, "computer-claims"),
            probe: async () => true,
            buildSpace: async () => {},
            ...options,
        },
        docker,
    );
}

type FakeContainer = {
    running: boolean;
    image: string;
    ours: boolean;
    replaces?: string;
    volumes: Record<string, string>;
    imageId?: string;
    labels?: Record<string, string>;
    state?: string;
    binds?: ComputerBind[];
    bindDigest?: string;
};

const fakeImageId = (ref: string) =>
    ref.startsWith("sha256:") ? ref : `sha256:${createHash("sha256").update(ref).digest("hex")}`;
const SIGNATURE = "143\n/usr/bin/python3.11\n3.11\ndebian:12\namd64\nglibc 2.36";

function fakeLabels(args: readonly string[]): Record<string, string> {
    return Object.fromEntries(
        args.flatMap((arg, at) => {
            const equals = arg.indexOf("=");

            return args[at - 1] === "--label" && equals > 0
                ? [[arg.slice(0, equals), arg.slice(equals + 1)]]
                : [];
        }),
    );
}

function fakeInspect(id: string, found: FakeContainer, format: string): string {
    const { running, image, ours, replaces, volumes } = found;

    const imageId = found.imageId ?? fakeImageId(image);

    if (format.includes("nadi.computer.preflight")) {
        return JSON.stringify([
            id,
            imageId,
            running,
            [],
            found.labels?.["nadi.computer.preflight"],
        ]);
    }

    return JSON.stringify({
        id,
        state: found.state ?? (running ? "running" : "exited"),
        running,
        image,
        imageId,
        labels: ours
            ? {
                  ...found.labels,
                  "nadi.computer": "1",
                  "nadi.computer.replaces": replaces,
                  "nadi.computer.binds": found.bindDigest,
              }
            : (found.labels ?? null),
        mounts: [
            ...Object.entries(volumes).map(([Destination, Name]) => ({
                Type: "volume",
                Driver: "local",
                RW: true,
                Name,
                Destination,
            })),
            ...(found.binds ?? []).map(({ source, target, mode }) => ({
                Type: "bind",
                Source: source,
                Destination: target,
                RW: mode === "rw",
            })),
        ],
    });
}

function fakeRun(args: readonly string[], images: FakeImages): FakeContainer {
    const binds: ComputerBind[] = [];
    const volumes = args.flatMap((arg, at) => {
        if (args[at - 1] === "--volume") {
            const [source, target, mode] = arg.split(":");

            if (mode !== undefined) {
                binds.push({
                    source: source!,
                    target: target!,
                    mode: mode.startsWith("rw") ? "rw" : "ro",
                });

                return [];
            }

            return [[target!, source!]];
        }

        if (args[at - 1] !== "--mount") {
            return [];
        }

        const bind = /^type=bind,"?source=([^"]+)"?,"?target=([^"]+)"?(,readonly)?$/.exec(arg);

        if (bind) {
            binds.push({ source: bind[1]!, target: bind[2]!, mode: bind[3] ? "ro" : "rw" });

            return [];
        }

        const volume = /^type=volume,source=([^,]+),target=([^,]+)/.exec(arg);

        return volume ? [[volume[2]!, volume[1]!]] : [];
    });
    const entrypoint = args.indexOf("--entrypoint");
    const image = (entrypoint < 0 ? args.at(-1) : args[entrypoint + 2])!;

    return {
        running: false,
        image,
        imageId: images.get(image)?.id ?? fakeImageId(image),
        labels: fakeLabels(args),
        ours: args.includes("nadi.computer=1"),
        replaces: args.find((arg) => arg.startsWith("nadi.computer.replaces="))?.split("=")[1],
        bindDigest: args.find((arg) => arg.startsWith("nadi.computer.binds="))?.split("=")[1],
        volumes: Object.fromEntries(volumes),
        binds,
    };
}

function fakeContainers() {
    const containers = new Map<string, FakeContainer>();
    const ids = new WeakMap<FakeContainer, string>();
    let nextId = 0;

    const idOf = (container: FakeContainer) => {
        let id = ids.get(container);

        if (id === undefined) {
            id = (++nextId).toString(16).padStart(64, "0");
            ids.set(container, id);
        }

        return id;
    };

    const lookup = (key: string) => {
        const row = [...containers].find(([name, entry]) => key === name || key === idOf(entry));

        if (row === undefined) {
            throw new Error(`Error response from daemon: No such container: ${key}`);
        }

        return row;
    };

    return { containers, lookup, idOf };
}

/**
 * A docker engine that remembers what it was asked: containers by name (`noid-computer` in `state`, made from `made`
 * with the computer's volumes) and whether the image is there. `fail` makes a command fail, with its message if a
 * string.
 */
function fakeDocker(initial: {
    state: "missing" | "stopped" | "running";
    image: boolean;
    /** The image the container was made from. */
    made?: string;
    fail?: (args: readonly string[]) => string | boolean;
}) {
    const calls: string[] = [];
    const engine = randomUUID();
    const { containers, lookup, idOf } = fakeContainers();
    const images = fakeInitialState(containers, initial);

    const run = (args: readonly string[]): string => {
        const [verb] = args;
        const failure = initial.fail?.(args);

        if (failure) {
            throw new Error(failure === true ? `${verb} failed` : failure);
        }

        switch (verb) {
            case "info":
                return args.at(-1) === "{{.OSType}}/{{.Architecture}}" ? "linux/x86_64" : engine;
            case "image":
                return fakeImageCommand(images, args);

            case "build": {
                const ref = args[args.indexOf("--tag") + 1]!;
                const labels = fakeLabels(args);
                const id = fakeImageId(`${ref}/${labels["nadi.computer.attempt"]}`);

                images.set(ref, { id, labels });

                return id;
            }

            case "volume": {
                const wanted = args.at(-1)!;

                if (
                    ![...containers.values()].some(({ volumes }) =>
                        Object.values(volumes).includes(wanted),
                    )
                ) {
                    throw new Error(`Error response from daemon: get ${wanted}: no such volume`);
                }

                return "local";
            }

            case "ps": {
                const [kind, value] = args[args.indexOf("--filter") + 1]!.split("=");

                return [...containers.values()]
                    .filter((item) =>
                        kind === "volume"
                            ? item.running && Object.values(item.volumes).includes(value!)
                            : (item.imageId ?? fakeImageId(item.image)) === value,
                    )
                    .map(idOf)
                    .join("\n");
            }

            case "create": {
                const name = args[args.indexOf("--name") + 1]!;

                assert.ok(!containers.has(name), "Docker cannot create over another container");
                const made = fakeRun(args, images);

                containers.set(name, made);

                return idOf(made);
            }

            default:
                return fakeContainerCommand(args, { lookup, idOf, containers });
        }
    };

    const docker: Docker = async (args, input) => {
        calls.push(args.slice(0, 2).join(" "));
        input?.resume(); // A build's context must drain as Docker does.
        await new Promise((resolve) => setTimeout(resolve, 5));

        return run(args);
    };

    const activeImage = () => {
        const active = containers.get("noid-computer")!;

        return active.imageId ?? fakeImageId(active.image);
    };

    return { docker, calls, containers, idOf, images, activeImage };
}

function fakeInitialState(
    containers: Map<string, FakeContainer>,
    initial: { state: string; image: boolean; made?: string },
): FakeImages {
    const images: FakeImages = new Map();
    const ref = initial.made ?? FAKE_IMAGE;

    if (initial.image) {
        images.set(FAKE_IMAGE, { id: fakeImageId(FAKE_IMAGE), labels: {} });
    }

    if (initial.state !== "missing") {
        if (ref !== FAKE_IMAGE) {
            images.set(ref, { id: fakeImageId(ref), labels: {} });
        }

        containers.set("noid-computer", {
            running: initial.state === "running",
            image: ref,
            ours: true,
            volumes: VOLUMES,
        });
    }

    return images;
}

function fakeContainerCommand(args: readonly string[], fixture: ReturnType<typeof fakeContainers>) {
    const [verb, arg] = args;
    const workdir = args.indexOf("--workdir");
    const nameArg = verb === "exec" || verb === "rename" ? arg! : args.at(-1)!;
    const [name, found] = fixture.lookup(workdir >= 0 ? args[workdir + 2]! : nameArg);

    if (verb === "inspect") {
        return fakeInspect(fixture.idOf(found), found, args[args.indexOf("--format") + 1]!);
    }

    fakeOperate(fixture.containers, args, name, found);

    return fakeExec(args);
}

type FakeImages = Map<string, { id: string; labels: Record<string, string> }>;

function fakeImageCommand(images: FakeImages, args: readonly string[]): string {
    const ref = args.at(-1)!;
    const byId = (id: string) => [...images.values()].find((entry) => entry.id === id);

    switch (args[1]) {
        case "ls": {
            const prefix = args[args.indexOf("--filter") + 1]!.slice("reference=".length, -1);

            return [...images.keys()].filter((tag) => tag.startsWith(prefix)).join("\n");
        }

        case "rm":
            images.delete(ref);

            return "";
        case "tag":
            images.set(ref, byId(args[2]!)!);

            return "";

        default: {
            const found = images.get(ref) ?? byId(ref);

            if (!found) {
                throw new Error("No such image");
            }

            const tags = [...images]
                .filter(([, entry]) => entry.id === found.id)
                .map(([tag]) => tag);

            return args[3] === "{{.Id}}"
                ? found.id
                : JSON.stringify([found.id, found.labels, tags, []]);
        }
    }
}

function fakeExec(args: readonly string[]) {
    if (args.some((arg) => arg.includes("GNU_LIBC_VERSION"))) {
        return SIGNATURE;
    }

    if (args.includes("access")) {
        return "allowed";
    }

    return args.some(
        (arg) => arg.includes("getdisplaygeometry") || arg.endsWith("/computer/smoke.ts"),
    )
        ? "ready"
        : "";
}

function fakeOperate(
    containers: Map<string, FakeContainer>,
    args: readonly string[],
    name: string,
    found: FakeContainer,
): void {
    switch (args[0]) {
        case "start":
            assert.ok(
                ![...containers.values()].some(
                    (item) =>
                        item !== found &&
                        item.running &&
                        Object.values(item.volumes).some((volume) =>
                            Object.values(found.volumes).includes(volume),
                        ),
                ),
                "two running containers must never share a volume",
            );
            found.running = true;
            found.state = "running";
            break;
        case "stop":
            found.running = false;
            found.state = "exited";
            break;
        case "rm":
            assert.ok(!found.running, "Docker cannot remove a running container without force");
            assert.ok(
                found.ours || found.labels?.["nadi.computer.preflight"],
                "the worker may only remove a labeled container",
            );
            containers.delete(name);
            break;
        case "rename":
            assert.ok(!containers.has(args[2]!), "Docker cannot overwrite a name");
            containers.set(args[2]!, found);
            containers.delete(name);
            break;
        case "exec":
            if (!found.running) {
                throw new Error(`container ${name} is not running`);
            }

            break;
    }
}

test("the computer is created once when missing, started when stopped, left alone when running", async () => {
    const missing = fakeDocker({ state: "missing", image: true });
    const computer = fakeComputer(missing.docker);

    await Promise.all([computer.start(), computer.start(), computer.start()]);
    assert.equal(
        missing.calls.filter((call) => call.startsWith("create")).length,
        1,
        "one container for three asks",
    );
    assert.equal(await computer.state(), "running");

    const stopped = fakeDocker({ state: "stopped", image: true });

    await fakeComputer(stopped.docker).start();
    assert.ok(stopped.calls.some((call) => call.startsWith("start ")));
    assert.ok(!stopped.calls.some((call) => call.startsWith("create")));

    const running = fakeDocker({ state: "running", image: true });

    await fakeComputer(running.docker).start();
    assert.ok(running.calls.every((call) => /^(inspect|info) /.test(call)));
});

test("the computer stops only after its idle time, never while held", async () => {
    let now = 0;
    const { docker, calls } = fakeDocker({ state: "running", image: true });
    const computer = fakeComputer(docker, { idleMs: 1000, now: () => now });

    assert.equal(computer.idle(), false);
    now = 999;
    assert.equal(computer.idle(), false);
    now = 1000;
    assert.equal(computer.idle(), true);

    const release = computer.hold();

    now = 5000;
    assert.equal(computer.idle(), false, "held");
    release();
    assert.equal(computer.idle(), false, "a release is activity");
    now = 6000;
    assert.equal(computer.idle(), true);
    // An idle stop that finds work begun while docker answered leaves the container running.
    const busy = computer.stop({ ifIdle: true });
    const hold = computer.hold();

    await busy;
    assert.ok(!calls.includes("stop --time"), "not stopped under work that began meanwhile");
    hold();
    now = 20_000;
    await computer.stop({ ifIdle: true });
    assert.ok(calls.includes("stop --time"));
    assert.equal(await computer.state(), "stopped");
    await computer.close(context);
});

test("work left running in the background keeps the computer up while it uses CPU, for a time (rakazo 8d90ea634)", async () => {
    let now = 0;
    let ticks = 500;
    const { docker: inner, calls } = fakeDocker({ state: "running", image: true });
    // A build under nohup: process 42, with the CPU time it has used so far.
    const docker: Docker = async (args) =>
        args[0] === "exec" ? (calls.push("exec"), `42 ${String(ticks)}\n`) : inner(args);
    const computer = fakeComputer(docker, { idleMs: 1000, backgroundMs: 100_000, now: () => now });
    const stopped = () => calls.includes("stop --time");

    now = 1000;
    await computer.stop({ ifIdle: true });
    assert.ok(!stopped(), "a first look only notes the CPU time");
    now = 1060;
    ticks += 300;
    await computer.stop({ ifIdle: true });
    assert.ok(!stopped(), "3 s of CPU in a minute: it works");
    assert.equal(computer.idle(), false, "which counts as activity");
    now = 2060;
    ticks += 2;
    await computer.stop({ ifIdle: true });
    assert.ok(stopped(), "a process that waits does not keep the computer up");

    // Past backgroundMs after the last tool call, the background no longer counts.
    const again = fakeDocker({ state: "running", image: true });
    const busy: Docker = async (args) =>
        args[0] === "exec" ? `42 ${String((ticks += 1000))}\n` : again.docker(args);
    const capped = fakeComputer(busy, { idleMs: 1000, backgroundMs: 5000, now: () => now });

    now += 1000;
    await capped.stop({ ifIdle: true });
    now += 60;
    await capped.stop({ ifIdle: true });
    assert.ok(!again.calls.includes("stop --time"));
    now += 10_000;
    await capped.stop({ ifIdle: true });
    assert.ok(again.calls.includes("stop --time"), "not past its time");
    await computer.close(context);
    await capped.close(context);
});

test("closing the computer cleans up its environments (they are proxies over pi-env's)", async () => {
    const { docker } = fakeDocker({ state: "running", image: true });
    const computer = fakeComputer(docker);

    computer.env("/home/noid/bots/one");
    computer.env("/home/noid/bots/two/");
    await computer.close(context);
});

test("a computer that cannot start gives an error result, not a throw", async () => {
    const broken: Docker = async (args) => {
        throw new Error(args[0] === "build" ? "no docker here" : "No such object");
    };

    const computer = fakeComputer(broken);
    const result = await computer.env("/home/noid/bots/down").exec("true", undefined, context);

    assert.equal(result.ok, false);
    assert.match(!result.ok ? result.error.message : "", /Could not make \/home\/noid\/bots\/down/);
    await computer.close(context);
});

function fakeStore(available: bigint, measured: string[] = []) {
    const docker: Docker = async (args) => {
        switch (args.slice(0, 2).join(" ")) {
            case "context inspect":
                return "unix:///var/run/docker.sock";
            case "context show":
                return "default";
            case "buildx inspect":
                return "Driver: docker\nNodes:\nEndpoint: default";
        }

        if (args.at(-1)?.includes("DockerRootDir")) {
            return JSON.stringify([
                "/test/docker",
                "overlayfs",
                [["driver-type", "io.containerd.snapshotter.v1"]],
                { Address: "/test/containerd.sock" },
            ]);
        }

        return JSON.stringify(["Linux fixture", []]);
    };

    const probe = {
        socket: () => true,
        free: (path: string) => {
            measured.push(path);

            return path === "/test/containerd" ? available : 8n * 1024n ** 3n;
        },
    };

    return (root?: string) => requireBuildSpace(docker, false, root, probe);
}

test("Docker Desktop builds require 5 GiB free on the profile drive", async (t) => {
    const pipe = "npipe:////./pipe/dockerDesktopLinuxEngine";
    const env = { ...process.env, DOCKER_HOST: undefined as string | undefined };

    t.mock.property(process, "env", env);

    let endpoint = pipe;
    let info: [string, string, string[]] = ["Docker Desktop", "linux", []];

    const docker: Docker = async ([command]) => {
        if (command === "context") {
            return endpoint;
        }

        assert.equal(command, "info");

        return JSON.stringify(info);
    };

    const limit = 5n * 1024n ** 3n;
    let available: bigint | undefined = limit;
    const measured: string[] = [];
    const probe = {
        socket: () => assert.fail("Desktop does not inspect a native Docker socket"),
        free: (path: string) => {
            measured.push(path);

            if (available === undefined) {
                throw new Error("Drive unavailable");
            }

            return available;
        },
    };
    const windows = (remote = false) =>
        requireBuildSpace(docker, remote, undefined, probe, "win32");

    await windows();
    endpoint = "unix:///Users/example/.docker/run/docker.sock";
    env.DOCKER_HOST = endpoint;
    await requireBuildSpace(docker, false, undefined, probe, "darwin");
    available = limit - 1n;
    await assert.rejects(windows(), { status: 409, message: /5 GiB.*profile drive/ });
    available = undefined;
    const refused = { status: 409, message: /local Docker Desktop.*Linux containers/ };

    await assert.rejects(windows(), refused);
    assert.deepEqual(measured.splice(0), Array(4).fill(homedir()));

    available = limit;
    endpoint = pipe;
    env.DOCKER_HOST = "tcp://example.test:2376";
    await assert.rejects(windows(), refused);
    env.DOCKER_HOST = undefined;
    await assert.rejects(windows(true), refused);
    endpoint = "npipe:////remote/pipe/docker_engine";
    await assert.rejects(windows(), refused);
    endpoint = pipe;

    for (info of [
        ["Other Linux", "linux", []],
        ["Docker Desktop", "windows", []],
        ["Docker Desktop", "linux", ["name=rootless"]],
    ] satisfies (typeof info)[]) {
        await assert.rejects(windows(), refused);
    }

    assert.deepEqual(measured, [], "unsupported engines must not probe host disk space");
});

function packageConfig() {
    return new ConfigStore(join(root, `c4b-config-${randomUUID()}`));
}

test(
    "managed explicit and passive builds fail closed on missing or low Docker storage, not on reusing the current image",
    { skip: process.platform !== "linux" },
    async (t) => {
        const measured: string[] = [];

        await fakeStore(5n * 1024n ** 3n, measured)("/test/containerd");
        assert.deepEqual(measured, ["/test/docker", "/test/containerd"]);

        for (const [mode, low] of [
            ["explicit", true],
            ["passive", false],
        ] as const) {
            const fake = fakeDocker({ state: "running", image: false, made: "legacy:base" });
            const config = packageConfig();
            const old = fake.containers.get("noid-computer")!;
            const computer = fakeComputer(fake.docker, {
                image: undefined,
                packageConfig: config,
                buildSpace: () => fakeStore(1024n)(low ? "/test/containerd" : undefined),
            });
            const unwatch = computer.watchIdle(25);

            t.after(async () => {
                unwatch();
                await computer.close();
            });

            if (mode === "explicit") {
                computer.requestRebuild(config.computerPackages.revision);
            }

            await until(
                async () => (await computer.status()).outcome?.state === "kept",
                `${mode} refused before build`,
            );
            assert.match(
                (await computer.status()).outcome!.message,
                low ? /5 GiB/ : /operator-attested/,
            );
            assert.ok(
                !fake.calls.some((call) => /^(build --quiet|create|rename|stop)\b/.test(call)),
            );
            assert.equal(await computer.start(), fake.idOf(old));
            assert.equal(
                (await computer.recreate()).state,
                "done",
                "same image requires no build headroom",
            );
        }
    },
);

test("Essentials probes the running Computer once, ignores late output and recovers at explicit refresh", async (t) => {
    const fake = fakeDocker({ state: "stopped", image: true });
    const first = Promise.withResolvers<string>();
    let probes = 0;
    const output = (major: number, commands: string) =>
        `arch x86_64\ncommand python3\n${commands}\n3.11\nPIL:${major === 7 ? 1 : 0},openpyxl:1,docx:0,pypdf:0,requests:0,bs4:0`;
    const monitor = new EssentialsMonitor();
    const computer = fakeComputer(async (args, input) => {
        if (args.at(-1)?.includes('printf "arch %s')) {
            assert.equal(args[1], "--workdir");
            assert.equal(args[2], "/");
            assert.ok(args.includes(`PATH=${IMAGE_PATH}`));
            assert.equal(args[3], fake.idOf(fake.containers.get("noid-computer")!));
            assert.deepEqual(args.slice(-7, -1), [
                "/usr/bin/timeout",
                "-k",
                "1s",
                "5s",
                "/bin/sh",
                "-c",
            ]);
            probes++;

            if (probes === 1) {
                return first.promise;
            }

            if (probes === 2) {
                throw new Error("probe timed out");
            }

            return output(7, "command magick\nim-magick Version: ImageMagick 7.1.0");
        }

        if (args.at(-2) === "/opt/nadi/nadi-packages" && args.at(-1) === "list") {
            return '{"state":"ready"}';
        }

        return fake.docker(args, input);
    });
    let warm: Promise<void> | undefined;

    computer.onEssentialsReady = (target) => {
        warm = monitor.warmComputer(target);
    };

    computer.onEssentialsInvalidated = () => monitor.invalidate("computer");
    t.after(() => computer.close());
    assert.deepEqual(await computer.installedTools(), { state: "stopped" });
    assert.equal(probes, 0);
    await computer.start();
    await computer.start();
    assert.equal(probes, 1);
    assert.equal(monitor.summary("computer"), undefined);
    const late = warm;

    await computer.stop();
    await computer.start();
    await warm;
    first.resolve(output(6, "command identify\nim-identify Version: ImageMagick 6.9.0"));
    await late;
    assert.equal(probes, 2);
    assert.equal(monitor.summary("computer"), undefined);
    await computer.start();
    assert.equal(probes, 2, "failure does not trigger a retry on each open");
    assert.deepEqual(await computer.installedTools(), { state: "ready" });
    await warm;
    const result = monitor.summary("computer")!;

    assert.equal(probes, 3);
    assert.match(result, /computer linux\/x86_64.*Python 3\.11.*IM7: magick.*in base Python: PIL/);
    assert.doesNotMatch(result, /IM6|openpyxl|not in base Python: PIL/);
    assert.equal(monitor.summary("host"), undefined);
});

test("an explicit installed tools refresh does not wake a stopped Computer", async () => {
    const fake = fakeDocker({ state: "stopped", image: true });
    const computer = fakeComputer(fake.docker);

    try {
        assert.deepEqual(await computer.installedTools(), { state: "stopped" });
        assert.deepEqual(fake.calls, ["inspect --type"]);
    } finally {
        await computer.close();
    }
});

test("installed tools refresh never executes in a foreign container or with foreign mounts", async () => {
    const fake = fakeDocker({ state: "running", image: true });
    const computer = fakeComputer(fake.docker);
    const current = fake.containers.get("noid-computer")!;

    try {
        fake.containers.set("noid-computer", { ...current, ours: false });
        assert.deepEqual(await computer.installedTools(), { state: "unavailable" });
        fake.containers.set("noid-computer", { ...current, volumes: { "/home/noid": "foreign" } });
        assert.deepEqual(await computer.installedTools(), { state: "unavailable" });
        assert.deepEqual(fake.calls, ["inspect --type", "inspect --type"]);
    } finally {
        await computer.close();
    }
});

test("only list executes in the exact running legacy Computer; no legacy skill environment is exposed", async (t) => {
    const fake = fakeDocker({ state: "missing", image: false });
    const old = {
        running: true,
        image: "legacy:base",
        ours: false,
        labels: { "noid.computer": "1" },
        volumes: { "/home/noid": "noid-computer-home" },
    };
    const execs: string[][] = [];

    const docker: Docker = (args, input) => {
        if (args[0] !== "exec") {
            return fake.docker(args, input);
        }

        execs.push([...args]);

        return Promise.resolve('{"state":"ready","packages":[{"name":"fixture"}]}');
    };

    const computer = fakeComputer(docker, { container: "noid-computer" });

    t.after(() => computer.close());
    fake.containers.set("noid-computer", old);
    assert.deepEqual(await computer.installedTools(), {
        state: "ready",
        packages: [{ name: "fixture" }],
    });
    assert.equal(execs.length, 1);
    assert.deepEqual(execs[0]!.slice(0, 6), [
        "exec",
        "--workdir",
        "/",
        fake.idOf(old),
        "/usr/bin/env",
        "-i",
    ]);
    assert.deepEqual(execs[0]!.slice(-6), [
        "/usr/bin/timeout",
        "-k",
        "1s",
        "10s",
        "/opt/noid/noid-packages",
        "list",
    ]);
    assert.equal(
        await computer.withRunningEnvironment("/home/noid", context, async () =>
            assert.fail("legacy skill lookup"),
        ),
        undefined,
    );
    fake.containers.set("noid-computer", { ...old, running: false });
    assert.deepEqual(await computer.installedTools(), { state: "unavailable" });
    assert.equal(execs.length, 1, "no other command in a running or stopped legacy Computer");
});

test("the Camofox lockfile and smoke entry point change the image digest", () => {
    const repo = join(root, "recipe-with-camofox");
    const recipe = copyImageRecipe(repo);
    const plan = () => planImage(recipe, "linux/amd64", EMPTY_PACKAGES);

    assert.equal(plan().camofox, true);

    for (const path of [
        "installer/manifest/package-lock.json",
        "computer/smoke.ts",
        "runtime.ts",
    ]) {
        const before = plan().digest;

        appendFileSync(join(repo, "src/server/extensions/camofox", path), "\n");
        assert.notEqual(plan().digest, before);
    }
});

test("a same-size pi-env change changes canonical build inputs", () => {
    const path = join(root, "recipe-daemon");
    const recipe = join(import.meta.dirname, "..", "..", "..", "computer");
    const digest = () => planImage(recipe, "linux/amd64", EMPTY_PACKAGES, path).digest;

    writeFileSync(path, "fixture-a", { mode: 0o755 });
    const first = digest();

    writeFileSync(path, "fixture-b");
    assert.notEqual(digest(), first);
    assert.equal(digest(), digest());
});

test("cleanup refuses foreign refs and stopped consumers, then un-tags only the unused exact managed image", async () => {
    const fake = fakeDocker({ state: "missing", image: true });
    const images = new ComputerImages("noid-computer", fake.docker);
    const plan = planImage(
        join(import.meta.dirname, "..", "..", "..", "computer"),
        "linux/amd64",
        EMPTY_PACKAGES,
    );
    const stale = await images.build(plan);
    const ref = stale.tags[0]!;
    const unrelated = fake.images.get(FAKE_IMAGE);
    const consumer = "unrelated-fixture";

    fake.images.set("foreign:fixture", fake.images.get(ref)!);
    await assert.rejects(images.reclaim(new Set()), /foreign ref/);
    assert.equal(fake.images.get("foreign:fixture")?.id, stale.id);
    fake.images.delete("foreign:fixture");
    fake.containers.set(consumer, { image: stale.id, running: false, ours: false, volumes: {} });
    await assert.rejects(images.reclaim(new Set()), /Docker consumer/);
    assert.equal(fake.images.get(ref)?.id, stale.id);
    fake.containers.delete(consumer);
    await images.reclaim(new Set());
    assert.equal(fake.images.get(ref), undefined);
    assert.equal(fake.images.get(FAKE_IMAGE), unrelated);
});

test("ComputerImages.build pins default on Linux and uses the active context builder on Desktop", async () => {
    const plan = planImage(
        join(import.meta.dirname, "..", "..", "..", "computer"),
        "linux/amd64",
        EMPTY_PACKAGES,
    );

    const buildArgsFor = async (
        platform: NodeJS.Platform,
        activeContext: string,
        endpoint = "npipe:////./pipe/dockerDesktopLinuxEngine",
    ) => {
        const fake = fakeDocker({ state: "missing", image: false });
        let buildArgs: readonly string[] = [];
        let showedContext = false;

        const docker: Docker = (args, input) => {
            if (args[0] === "context" && args[1] === "show") {
                showedContext = true;

                return Promise.resolve(activeContext);
            }

            if (args[0] === "context" && args[1] === "inspect") {
                return Promise.resolve(endpoint);
            }

            if (args[0] === "build") {
                buildArgs = args;
            }

            return fake.docker(args, input);
        };

        await new ComputerImages("nadi-computer", docker, platform).build(plan);

        return { builder: buildArgs[buildArgs.indexOf("--builder") + 1], showedContext };
    };

    assert.deepEqual(await buildArgsFor("linux", "desktop-linux"), {
        builder: "default",
        showedContext: false,
    });
    assert.deepEqual(await buildArgsFor("win32", "desktop-linux"), {
        builder: "desktop-linux",
        showedContext: true,
    });
    assert.deepEqual(
        await buildArgsFor("darwin", "default", "unix:///Users/example/.docker/run/docker.sock"),
        {
            builder: "default",
            showedContext: true,
        },
    );
    await assert.rejects(buildArgsFor("win32", "--bad"), /usable local Desktop context/);
    await assert.rejects(
        buildArgsFor("win32", "remote-ctx", "tcp://example.test:2376"),
        /does not point to a local engine/,
    );
});

test("a fresh default Computer creates canonical resources and reopens the exact image", async (t) => {
    const fake = fakeDocker({ state: "missing", image: false });
    const store = packageConfig();
    const inventory: string[] = [];
    let inventoryAvailable = true;

    const docker: Docker = (args, input) => {
        if (args.at(-1) !== "list") {
            return fake.docker(args, input);
        }

        inventory.push(args.at(-2)!);

        return inventoryAvailable
            ? Promise.resolve('{"state":"ready","packages":[]}')
            : Promise.reject(new Error("helper unavailable"));
    };

    const options = { container: "", image: undefined, packageConfig: store };
    const computer = fakeComputer(docker, options);
    const reopened = fakeComputer(docker, options);

    t.after(async () => {
        await computer.close();
        await reopened.close();
    });
    const id = await computer.start();
    const found = fake.containers.get("nadi-computer")!;

    assert.equal(id, fake.idOf(found));
    assert.deepEqual(found.labels, { "nadi.computer": "1", "nadi.computer.staged": "1" });
    assert.equal(found.volumes["/home/nadi"], "nadi-computer-home");
    assert.ok([...fake.images.keys()].every((ref) => ref.startsWith("nadi-computer-c4b-")));
    assert.deepEqual(await computer.installedTools(), { state: "ready", packages: [] });
    inventoryAvailable = false;
    assert.deepEqual(await computer.installedTools(), { state: "unavailable" });
    assert.deepEqual(inventory, ["/opt/nadi/nadi-packages", "/opt/nadi/nadi-packages"]);
    assert.equal(await reopened.start(), id);
    assert.equal(await reopened.currentImage(), found.imageId);
});

test("legacy Computer discovery never acts on old, ambiguous or foreign resources", async (t) => {
    const fake = fakeDocker({ state: "missing", image: false });
    const computer = fakeComputer(fake.docker, {
        container: "",
        image: undefined,
        packageConfig: packageConfig(),
    });
    const old = {
        running: true,
        image: "legacy:base",
        ours: false,
        labels: { "noid.computer": "1" },
        volumes: {
            "/home/noid": "noid-computer-home",
            "/home/linuxbrew": "noid-computer-linuxbrew",
        },
    };

    t.after(() => computer.close());
    fake.containers.set("noid-computer", old);
    fake.images.set(old.image, { id: fakeImageId(old.image), labels: {} });
    assert.equal(await computer.state(), "running");
    assert.equal(await computer.currentImage(), fakeImageId(old.image));
    assert.equal(await computer.currentImage({ forTrial: true }), undefined);
    await assert.rejects(computer.start(), /lookup only/);
    computer.requestRebuild(0);
    await until(
        async () => (await computer.status()).outcome?.state === "failed",
        "legacy Rebuild refused",
    );
    assert.match((await computer.status()).outcome?.message ?? "", /lookup only/);

    fake.containers.set("nadi-computer", { ...old, labels: { "nadi.computer": "1" } });
    await assert.rejects(computer.start(), /cannot select one owned Computer/);
    assert.deepEqual(await computer.installedTools(), { state: "unavailable" });
    fake.containers.delete("nadi-computer");
    fake.containers.set("noid-computer", { ...old, labels: {} });
    await assert.rejects(computer.start(), /cannot select one owned Computer/);
    assert.deepEqual(await computer.installedTools(), { state: "unavailable" });
    fake.containers.set("noid-computer", { ...old, volumes: { "/home/noid": "foreign" } });
    await assert.rejects(computer.start(), /volume/);
    assert.deepEqual(await computer.installedTools(), { state: "unavailable" });
    assert.ok(old.running);
    assert.ok(
        !fake.calls.some((call) =>
            /^(exec|build|create|start|stop|rename|rm|image (tag|rm))\b/.test(call),
        ),
        fake.calls.join(", "),
    );
});

test("an explicit old Computer name does not authorize creating an old resource", async (t) => {
    const fake = fakeDocker({ state: "missing", image: false });
    const before = process.env.NADI_COMPUTER;
    const computer = (() => {
        process.env.NADI_COMPUTER = "noid-computer";

        try {
            return fakeComputer(fake.docker, { container: undefined, image: undefined });
        } finally {
            if (before === undefined) {
                delete process.env.NADI_COMPUTER;
            } else {
                process.env.NADI_COMPUTER = before;
            }
        }
    })();

    t.after(() => computer.close());
    await assert.rejects(computer.start(), /selected legacy Computer is missing/);
    assert.ok(fake.calls.includes("inspect --type"));
    assert.ok(
        fake.calls.every((call) => /^(info|inspect)\b/.test(call)),
        fake.calls.join(", "),
    );
});

test("legacy image recovery reads only an exact owned previous-good pin and refuses Rebuild without mutation", async (t) => {
    const name = "noid-computer";
    const key = createHash("sha256").update(name).digest("hex").slice(0, 24);
    const prefix = `noid-computer-c4b-${key}`;
    const fake = fakeDocker({ state: "running", image: false, made: `${prefix}:candidate` });
    const image = fake.images.get(`${prefix}:candidate`)!;
    const images = new ComputerImages(name, fake.docker);
    const pin = `${prefix}:previous-good`;
    const computer = fakeComputer(fake.docker, {
        image: undefined,
        packageConfig: packageConfig(),
    });

    t.after(() => computer.close());
    image.labels = {
        "noid.computer.owner": name,
        "noid.computer.input": "a".repeat(64),
        "noid.computer.packages": JSON.stringify(EMPTY_PACKAGES),
        "noid.computer.attempt": randomUUID(),
    };
    await assert.rejects(images.verifyPin(image.id), /previous-good image ref differs/);
    await assert.rejects(images.retainPrevious(undefined, image.id), /cannot be retagged/);
    fake.images.set(pin, image);
    await images.verifyPin(image.id);
    await assert.rejects(images.verifyPin(image.id, { forWrite: true }), /lookup only/);
    fake.images.set(images.pin, { id: fakeImageId("other"), labels: {} });
    await assert.rejects(images.verifyPin(image.id), /refs disagree/);
    fake.images.delete(images.pin);
    await assert.rejects(images.verifyPin(fakeImageId("other")), /committed Computer record/);
    image.labels["noid.computer.owner"] = "foreign";
    await assert.rejects(images.verifyPin(image.id), /unrecognized Computer image/);
    image.labels["noid.computer.owner"] = name;
    await images.reclaim(new Set());
    assert.equal(fake.images.get(pin), image);
    assert.equal(await computer.currentImage(), image.id);
    assert.equal(await computer.currentImage({ forTrial: true }), undefined);

    computer.requestRebuild(0);
    await until(
        async () => (await computer.status()).outcome?.state === "failed",
        "legacy Rebuild refused",
    );
    assert.match(
        (await computer.status()).outcome?.message ?? "",
        /would replace an existing Computer resource/,
    );
    assert.ok(fake.containers.get(name)?.running);
    assert.equal(await computer.currentImage(), image.id);
    assert.ok(
        !fake.calls.some((call) =>
            /^(build|create|start|stop|rename|rm|image (tag|rm))\b/.test(call),
        ),
    );
});

test("a recipe update uses applied packages; a superseded Rebuild never promotes either draft", async (t) => {
    const fake = fakeDocker({ state: "running", image: false, made: "legacy:base" });
    const buildContext = copyImageRecipe(join(root, "fixture-upgrade-recipe"));
    const store = packageConfig();
    const incoming = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let blocked = false;

    const docker: Docker = async (args, input) => {
        if (blocked && args[0] === "build") {
            incoming.resolve();
            await release.promise;
        }

        return fake.docker(args, input);
    };

    const computer = fakeComputer(docker, {
        image: undefined,
        packageConfig: store,
        buildContext,
        idleMs: 0,
    });
    const keepAwake = computer.hold("fixture warm");

    t.after(async () => {
        keepAwake();
        release.resolve();
        await computer.close();
    });
    const revision = computer.savePackages({
        revision: 0,
        ...EMPTY_PACKAGES,
        apt: ["tree"],
    }).revision;

    computer.requestRebuild(revision);
    const unwatch = computer.watchIdle(25);

    t.after(unwatch);
    await until(async () => (await computer.status()).readyToSwitch, "first image ready");
    keepAwake();
    await until(
        async () => (await computer.status()).outcome?.state === "done",
        "first image active",
    );
    const released = fake.activeImage();
    const draft = computer.savePackages({ revision, ...EMPTY_PACKAGES, apt: ["less"] });

    appendFileSync(join(buildContext, "Dockerfile"), "\n# synthetic recipe revision\n");
    await until(
        async () =>
            (await computer.status()).outcome?.state === "done" && fake.activeImage() !== released,
        "automatic recipe update",
    );
    assert.deepEqual((await computer.status()).packages?.applied.apt, ["tree"]);
    const updated = fake.activeImage();

    blocked = true;
    computer.requestRebuild(draft.revision);
    await incoming.promise;
    computer.savePackages({ revision: draft.revision, ...EMPTY_PACKAGES, apt: ["curl"] });
    blocked = false;
    release.resolve();
    await until(
        async () => !(await computer.status()).preparing,
        "superseded image preparation settled",
    );
    assert.equal((await computer.status()).waiting, undefined);
    assert.equal(fake.activeImage(), updated);
    assert.deepEqual((await computer.status()).packages?.applied.apt, ["tree"]);
});

test("invalid future recipe or platform keeps the exact running, managed Computer accessible without an update", async (t) => {
    const fake = fakeDocker({ state: "running", image: false, made: "legacy:base" });
    const store = packageConfig();
    const original = fakeComputer(fake.docker, { image: undefined, packageConfig: store });

    original.requestRebuild(0);
    await until(
        async () => (await original.status()).outcome?.state === "done",
        "managed initial image",
    );
    await original.close();
    const id = fake.idOf(fake.containers.get("noid-computer")!);
    const invalidRecipe = join(root, "broken-future-recipe");

    cpSync(join(import.meta.dirname, "..", "..", "..", "computer"), invalidRecipe, {
        recursive: true,
    });
    writeFileSync(join(invalidRecipe, "Dockerfile"), "FROM debian:bookworm-slim\n");

    for (const fault of ["recipe", "platform"]) {
        const docker: Docker = (args, input) =>
            fault === "platform" && args.at(-1) === "{{.OSType}}/{{.Architecture}}"
                ? Promise.resolve("linux/s390x")
                : fake.docker(args, input);
        const consumer = fakeComputer(docker, {
            image: undefined,
            packageConfig: store,
            ...(fault === "recipe" ? { buildContext: invalidRecipe } : {}),
        });
        const since = fake.calls.length;
        const unwatch = consumer.watchIdle(25);

        t.after(async () => {
            unwatch();
            await consumer.close();
        });
        await until(
            async () => (await consumer.status()).outcome?.state === "failed",
            `invalid future ${fault}`,
        );
        assert.match((await consumer.status()).message ?? "", /future image.*no build/);
        assert.equal(await consumer.start(), id);
        assert.ok(
            !fake.calls.slice(since).some((call) => /^(build|create|stop|rename|rm)\b/.test(call)),
        );
    }
});

test("checkpoint refusal fences activity and leaves no staged replacement", async (t) => {
    const fake = fakeDocker({ state: "running", image: false, made: "legacy:base" });
    const old = fake.containers.get("noid-computer");
    const computer = fakeComputer(fake.docker, {
        image: undefined,
        packageConfig: packageConfig(),
    });

    t.after(() => computer.close());
    let checkpointAttempts = 0;

    computer.beforeStop = async (id) => {
        checkpointAttempts++;
        assert.equal(id, fake.idOf(old!));
        assert.throws(() => computer.hold("new work"), /busy with maintenance/);
        assert.equal(fake.containers.has("noid-computer-candidate"), false);

        throw new Error("fixture login checkpoint failed");
    };

    computer.requestRebuild(0);
    await until(async () => (await computer.status()).outcome !== undefined, "drain refused");
    assert.match(
        (await computer.status()).outcome?.message ?? "",
        /fixture login checkpoint failed/,
    );
    assert.equal(checkpointAttempts, 1);
    assert.equal(fake.containers.get("noid-computer"), old);
    assert.ok(old?.running);
    assert.equal(fake.containers.has("noid-computer-candidate"), false);
});

test("an isolated Camofox smoke failure keeps the running Computer and discards the check", async (t) => {
    const fake = fakeDocker({ state: "running", image: false, made: "legacy:base" });
    const old = fake.containers.get("noid-computer");
    let smokeArgs: readonly string[] | undefined;
    let smokeReply = "failed";

    const docker: Docker = (args, input) => {
        if (args[0] === "exec" && args.at(-1)?.endsWith("/computer/smoke.ts")) {
            smokeArgs = args;

            return Promise.resolve(smokeReply);
        }

        return fake.docker(args, input);
    };

    const computer = fakeComputer(docker, { image: undefined, packageConfig: packageConfig() });

    t.after(() => computer.close());

    computer.requestRebuild(0);
    await until(async () => (await computer.status()).outcome !== undefined, "smoke failed");
    assert.match((await computer.status()).outcome?.message ?? "", /failed its isolated.*browser/);
    assert.equal(fake.containers.get("noid-computer"), old);
    assert.ok(old?.running);
    assert.equal(fake.containers.has("noid-computer-build-check"), false);
    assert.ok(smokeArgs, "captured real Camofox smoke exec args");
    assert.match(smokeArgs.join(" "), /\/usr\/bin\/timeout -k 2s 120s \/usr\/local\/bin\/node/);
    assert.equal(smokeArgs.at(-1), "/opt/nadi/camofox-source/extensions/camofox/computer/smoke.ts");
    assert.equal(dockerLimit(smokeArgs), 135_000);
    assert.equal(dockerLimit(["-H", "ssh://me@box", ...smokeArgs]), 135_000);
    assert.equal(dockerLimit(["exec", "noid-computer", "/bin/sh", "-c", "echo smoke.ts"]), 60_000);
    assert.equal(dockerLimit(["exec", "noid-computer", "cat", smokeArgs.at(-1)!]), 60_000);
    assert.equal(dockerLimit([...smokeArgs, "extra"]), 60_000);

    smokeReply = "";
    computer.requestRebuild(0);
    await until(
        async () => (await computer.status()).state === "needs attention",
        "ambiguous smoke",
    );
    assert.equal(fake.containers.get("noid-computer"), old);
    assert.ok(old?.running);
    assert.ok(fake.containers.has("noid-computer-build-check"));
});

test("an unconfirmed scratch start leaves the scratch and working Computer alone and cannot trigger another build", async (t) => {
    const fake = fakeDocker({ state: "running", image: false, made: "legacy:base" });
    const store = packageConfig();
    const id = fake.idOf(fake.containers.get("noid-computer")!);

    const docker: Docker = async (args, input) => {
        const answer = await fake.docker(args, input);
        const scratch = fake.containers.get("noid-computer-build-check");

        if (args[0] === "start" && scratch && args[1] === fake.idOf(scratch)) {
            throw new Error("Docker lost its response after starting scratch");
        }

        return answer;
    };

    const computer = fakeComputer(docker, { image: undefined, packageConfig: store });

    t.after(() => computer.close());
    computer.requestRebuild(0);
    await until(
        async () => (await computer.status()).outcome?.state === "failed",
        "unconfirmed check reported",
    );
    const first = await computer.status();
    const scratch = fake.containers.get("noid-computer-build-check");

    assert.equal(first.state, "needs attention");
    assert.match(first.outcome?.message ?? "", /did not confirm the isolated image check/);
    assert.ok(scratch?.running);
    assert.equal(await computer.start(), id);
    const since = fake.calls.length;

    computer.requestRebuild(0);
    await until(
        async () => (await computer.status()).outcome !== undefined,
        "unsafe retry refused",
    );
    assert.equal(fake.containers.get("noid-computer-build-check"), scratch);
    assert.ok(
        !fake.calls.slice(since).some((call) => /^(build|create|stop|rename|rm)\b/.test(call)),
    );
});

test("a double tap joins one Rebuild; same-image Recreate and a failed incompatible candidate do not rotate the legacy previous-good pin", async (t) => {
    let incompatible = false;
    const fake = fakeDocker({ state: "running", image: false, made: "legacy:base" });

    const docker: Docker = async (args, input) => {
        const answer = await fake.docker(args, input);
        const check = fake.containers.get("noid-computer-build-check");

        return incompatible && answer === SIGNATURE && check?.image !== fake.activeImage()
            ? SIGNATURE.replace("/usr/bin/python3.11", "/usr/bin/python3.12")
            : answer;
    };

    const store = packageConfig();
    const start = () => fakeComputer(docker, { image: undefined, packageConfig: store });
    const previous = new ComputerImages("noid-computer", docker).pin;
    const computer = start();
    const release = computer.hold("active tool");
    const unwatch = computer.watchIdle(25);
    const legacy = fake.activeImage();
    const { revision } = computer.savePackages({ revision: 0, ...EMPTY_PACKAGES, apt: ["tree"] });
    const builds = () => fake.calls.filter((call) => call === "build --quiet").length;

    t.after(async () => {
        release();
        unwatch();
        await computer.close();
    });
    assert.throws(() => computer.requestRebuild(0), /Reload/);
    assert.deepEqual(computer.requestRebuild(revision), { waiting: "rebuild" });
    assert.deepEqual(computer.requestRebuild(revision), { waiting: "rebuild" });
    await until(
        async () => builds() === 1 && !(await computer.status()).preparing,
        "one prepared attempt",
    );
    assert.equal(fake.activeImage(), legacy);
    release();
    await until(async () => (await computer.status()).outcome?.state === "done", "image committed");
    const good = fake.activeImage();

    assert.notEqual(good, legacy);
    assert.equal(fake.images.get(previous)?.id, legacy);
    const draft = computer.savePackages({ revision, ...EMPTY_PACKAGES, apt: ["less"] });

    assert.equal((await computer.recreate()).state, "done");
    assert.equal(fake.activeImage(), good);
    assert.equal(builds(), 1);
    await computer.close();
    const reopened = start();

    t.after(() => reopened.close());
    await reopened.start();
    assert.deepEqual((await reopened.status()).packages?.applied.apt, ["tree"]);
    assert.equal((await reopened.status()).packageDraft?.revision, draft.revision);
    incompatible = true;
    reopened.requestRebuild(draft.revision);
    await until(
        async () => (await reopened.status()).outcome?.state === "kept",
        "failed compatibility",
    );
    assert.match((await reopened.status()).outcome!.message, /incompatible.*ABI/);
    assert.equal(fake.activeImage(), good);
    assert.equal(fake.images.get(previous)?.id, legacy);
    assert.equal(builds(), 2);
});

test("reopen discards an unpublished Rebuild, retains a named commit and does not mutate an unsettled candidate", async () => {
    for (const phase of ["unpublished", "committed", "unsettled"]) {
        const fake = fakeDocker({ state: "stopped", image: true, made: "legacy:base" });
        const old = fake.containers.get("noid-computer")!;
        const oldImage = fake.activeImage();
        const made: FakeContainer = {
            ...old,
            image: FAKE_IMAGE,
            running: true,
            replaces: fake.idOf(old),
            labels: { "nadi.computer.staged": "1", "nadi.computer.previous-good": oldImage },
            state: phase === "unsettled" ? "paused" : "running",
        };

        fake.containers.delete("noid-computer");
        fake.containers.set("noid-computer-previous", old);
        fake.containers.set(
            phase === "committed" ? "noid-computer" : "noid-computer-candidate",
            made,
        );
        const computer = fakeComputer(fake.docker, { image: undefined });

        if (phase === "unsettled") {
            await assert.rejects(computer.start(), /settled identity/);
            assert.ok(!fake.calls.some((call) => /^(rm|stop|rename)\b/.test(call)));
        } else {
            assert.equal(await computer.start(), fake.idOf(phase === "committed" ? made : old));
            assert.deepEqual([...fake.containers.keys()], ["noid-computer"]);
            const pin = new ComputerImages("noid-computer", fake.docker).pin;

            assert.equal(fake.images.get(pin)?.id, phase === "committed" ? oldImage : undefined);
        }

        await computer.close();
    }
});

test("the app watchdog supervises an attached Computer only on a verified internal bridge", async (t) => {
    const bridge = "fixture-bridge";
    const verifiedId = "a".repeat(64);

    for (const reply of ["", "unconfirmed-id", verifiedId]) {
        const fake = fakeDocker({ state: "running", image: true });
        const active = fake.containers.get("noid-computer")!;
        const containerId = fake.idOf(active);
        const commands: string[] = [];
        const logs: string[] = [];
        const computer = fakeComputer(
            async (args) => {
                if (args[0] === "network") {
                    commands.push(args[1]!);
                    assert.deepEqual(args.slice(0, 3), ["network", "inspect", "--format"]);
                    assert.match(args[3]!, /\.Internal.*\.Driver "bridge"/);
                    assert.equal(args.at(-1), bridge);

                    return reply;
                }

                if (args.at(-1) === "/opt/nadi/app-home/app_runtime.py") {
                    commands.push("supervise");
                    assert.equal(args[3], containerId);

                    return "fixture app supervised";
                }

                const result = await fake.docker(args);

                return args[0] === "inspect" && args.at(-1) === "noid-computer"
                    ? JSON.stringify({ ...JSON.parse(result), networks: { [bridge]: {} } })
                    : result;
            },
            { appNetwork: bridge, idleMs: Infinity, log: (message) => logs.push(message) },
        );
        const unwatch = computer.watchIdle(10);

        t.after(async () => {
            unwatch();
            await computer.close();
        });
        await until(() => logs.length > 0, "watchdog finished the fixture check");
        unwatch();
        assert.deepEqual(commands, reply === verifiedId ? ["inspect", "supervise"] : ["inspect"]);
        assert.equal(fake.containers.get("noid-computer"), active);
        assert.equal(active.running, true);
        assert.ok(
            !fake.calls.some((command) => /^(create|stop|rename|rm|network)\b/.test(command)),
        );
    }
});

test("reopen recovery attaches a replacement Computer to the configured app bridge and verifies membership", async (t) => {
    const bridge = "fixture-bridge";
    const bridgeId = "b".repeat(64);

    for (const confirm of [true, false]) {
        const fake = fakeDocker({ state: "stopped", image: true, made: "legacy:base" });
        const old = fake.containers.get("noid-computer")!;
        const oldImage = fake.activeImage();
        const made: FakeContainer = {
            ...old,
            image: FAKE_IMAGE,
            running: true,
            replaces: fake.idOf(old),
            labels: {
                "nadi.computer.operator-restored": "1",
                "nadi.computer.previous-good": oldImage,
            },
        };
        let attached = false;
        let connects = 0;

        fake.containers.delete("noid-computer");
        fake.containers.set("noid-computer-previous", old);
        fake.containers.set("noid-computer", made);

        const computer = fakeComputer(
            async (args) => {
                if (args[0] === "network" && args[1] === "inspect") {
                    assert.equal(args.at(-1), bridge);

                    return bridgeId;
                }

                if (args[0] === "network" && args[1] === "connect") {
                    assert.deepEqual(args.slice(2), [
                        "--alias",
                        "nadi-computer",
                        bridgeId,
                        fake.idOf(made),
                    ]);
                    connects++;
                    attached = confirm;

                    return "";
                }

                if (args[0] === "exec" && args.includes("--status")) {
                    throw new Error("unrecognized arguments: --status");
                }

                const result = await fake.docker(args);

                if (
                    args[0] === "inspect" &&
                    (args.at(-1) === "noid-computer" || args.at(-1) === fake.idOf(made))
                ) {
                    return JSON.stringify({
                        ...JSON.parse(result),
                        networks: attached ? { [bridge]: {} } : {},
                    });
                }

                return result;
            },
            { image: undefined, appNetwork: bridge },
        );

        t.after(() => computer.close());

        if (confirm) {
            assert.equal(await computer.start(), fake.idOf(made));
            assert.equal(connects, 1);
            assert.deepEqual([...fake.containers.keys()], ["noid-computer"]);
            const apps = await computer.appsSnapshot({ fresh: true });

            assert.notEqual(apps.state, "detached");
        } else {
            await assert.rejects(
                computer.start(),
                /did not confirm attachment to the configured app bridge/,
            );
            assert.equal(connects, 1);
            assert.ok(fake.containers.has("noid-computer"));
            assert.ok(fake.containers.has("noid-computer-previous"));
        }
    }
});

test("recreate promote fresh-inspects candidate bridge membership and re-attaches when missing", async (t) => {
    const bridge = "fixture-bridge";
    const bridgeId = "b".repeat(64);
    const fake = fakeDocker({ state: "running", image: true });
    let connects = 0;

    const computer = fakeComputer(
        async (args, input) => {
            if (args[0] === "network" && args[1] === "inspect") {
                assert.equal(args.at(-1), bridge);

                return bridgeId;
            }

            if (args[0] === "network" && args[1] === "connect") {
                connects++;

                return "";
            }

            if (args[0] === "exec" && args.includes("--status")) {
                throw new Error("unrecognized arguments: --status");
            }

            const result = await fake.docker(args, input);
            const candidate = fake.containers.get("noid-computer-candidate");
            const current = fake.containers.get("noid-computer");

            if (
                args[0] === "inspect" &&
                ((candidate &&
                    (args.at(-1) === "noid-computer-candidate" ||
                        args.at(-1) === fake.idOf(candidate))) ||
                    (connects >= 2 &&
                        current &&
                        (args.at(-1) === "noid-computer" || args.at(-1) === fake.idOf(current))))
            ) {
                return JSON.stringify({
                    ...JSON.parse(result),
                    networks: connects >= 2 ? { [bridge]: {} } : {},
                });
            }

            return result;
        },
        { appNetwork: bridge },
    );

    t.after(() => computer.close());
    assert.equal((await computer.recreate()).state, "done");
    assert.equal(connects, 2);
    assert.notEqual((await computer.appsSnapshot({ fresh: true })).state, "detached");
});

function mountFakeBind(container: FakeContainer, row: ComputerBind) {
    container.binds = [row];
    container.bindDigest = createHash("sha256")
        .update(bindKey([row]))
        .digest("hex");
}

test(
    "active bind metadata is cached only while Docker still confirms the live container",
    { skip: process.platform !== "linux" },
    async (t) => {
        const fake = fakeDocker({ state: "running", image: true });
        const name = "noid-computer";
        const old = fake.containers.get(name)!;
        const dataDir = mkdtempSync(join(root, "bind-cache-"));
        const store = new ConfigStore(dataDir);
        const dockerConfig = mkdtempSync(join(root, "bind-docker-"));
        const row: ComputerBind = {
            source: mkdtempSync(join(root, "bind-source-")),
            target: "/mnt/cache",
            mode: "ro",
        };
        const inspections: string[] = [];
        let engineProbes = 0;
        let endpoint = "unix:///var/run/docker.sock default";
        let local = true;
        const computer = fakeComputer(
            async (args, input) => {
                if (args[0] === "context") {
                    engineProbes++;

                    return args.at(-1)?.includes(".Name") ? endpoint : endpoint.split(" ")[0]!;
                }

                if (args[0] === "info" && args[2]?.includes("SecurityOptions")) {
                    return JSON.stringify([local ? "Linux" : "Docker Desktop", []]);
                }

                const out = await fake.docker(args, input);

                if (args[0] !== "inspect" || args.at(-1) !== name) {
                    return out;
                }

                const id = (JSON.parse(out) as { id: string }).id;
                const reply = args[4]?.startsWith(`{{if and (eq .Id "${id}")`)
                    ? "same-bind-container"
                    : out;

                inspections.push(reply);

                return reply;
            },
            { bindConfig: { home: root, dataDir, store } },
        );

        t.after(() => computer.close());
        t.mock.property(process, "env", {
            ...process.env,
            DOCKER_CONFIG: dockerConfig,
            DOCKER_HOST: undefined,
        });
        mountFakeBind(old, row);

        assert.deepEqual(await computer.activeBindMounts(), [row]);
        assert.deepEqual(await computer.activeBindMounts(), [row]);
        assert.equal(inspections.at(-1), "same-bind-container");
        assert.equal(engineProbes, 1);

        local = false;
        await assert.rejects(computer.saveBinds({ revision: 0, binds: [] }), { status: 409 });
        local = true;

        await computer.saveBinds({ revision: 0, binds: [] });
        assert.deepEqual(
            await computer.activeBindMounts(),
            [row],
            "a draft is not an active mount",
        );
        assert.notEqual(inspections.at(-1), "same-bind-container", "saving resets the cache");
        await computer.stop();
        assert.deepEqual(await computer.activeBindMounts(), [row]);
        assert.notEqual(inspections.at(-1), "same-bind-container", "stopping resets the cache");
        await computer.start();
        assert.deepEqual(await computer.activeBindMounts(), [row]);
        assert.notEqual(inspections.at(-1), "same-bind-container", "opening resets the cache");

        const replacement = { ...row, target: "/mnt/replacement" };

        fake.containers.set(name, { ...old, running: true, binds: [replacement] });
        assert.deepEqual(
            await computer.activeBindMounts(),
            [replacement],
            "external recreation revokes the old mapping",
        );
        assert.notEqual(inspections.at(-1), "same-bind-container");
        assert.equal(engineProbes, 5, "a replacement ID reruns locality detection");

        endpoint = "ssh://different-engine other";
        writeFileSync(join(dockerConfig, "config.json"), '{"currentContext":"other"}');
        assert.deepEqual(await computer.activeBindMounts(), []);
        assert.equal(engineProbes, 6, "changing Docker context reruns locality detection");
    },
);

test(
    "active bind inspection retries when opening the running Computer bumps its epoch",
    { skip: process.platform !== "linux" },
    async (t) => {
        const fake = fakeDocker({ state: "running", image: true });
        const row: ComputerBind = { source: root, target: "/mnt/cache", mode: "ro" };
        const inspecting = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let first = true;
        const computer = fakeComputer(async (args, input) => {
            if (args[0] === "context") {
                return "unix:///var/run/docker.sock default";
            }

            if (args[0] === "info" && args[2]?.includes("SecurityOptions")) {
                return '["Linux",[]]';
            }

            const out = await fake.docker(args, input);

            if (first && args[0] === "inspect" && args.at(-1) === computer.container) {
                first = false;
                inspecting.resolve();
                await release.promise;
            }

            return out;
        });

        t.after(() => computer.close());
        t.mock.property(process, "env", {
            ...process.env,
            DOCKER_CONFIG: root,
            DOCKER_HOST: undefined,
        });
        mountFakeBind(fake.containers.get(computer.container)!, row);
        const binds = computer.activeBindMounts();

        await inspecting.promise;

        try {
            await computer.start();
        } finally {
            release.resolve();
        }

        assert.deepEqual(await binds, [row]);
    },
);

test("Docker Desktop mounts /nadi with --mount, normalizes VM-rewritten inspect paths to native Host paths, and cleans up File Sharing denials", async (t) => {
    const winHome = "C:\\Users\\Alice";
    const winManaged = "C:\\Users\\Alice\\Nadi\\computer";
    const vmSource = "/run/desktop/mnt/host/c/Users/Alice/Nadi/computer";
    const dataDir = mkdtempSync(join(root, "cw-desktop-data-"));
    const dockerConfig = mkdtempSync(join(root, "cw-desktop-docker-"));
    const store = new ConfigStore(dataDir);
    const fake = fakeDocker({ state: "missing", image: true });
    const creates: (readonly string[])[] = [];
    const notices: string[] = [];
    let denyCreate = false;
    let denyStart = false;

    const desktopDocker: Docker = async (args, input) => {
        if (args[0] === "context") {
            return JSON.stringify(["npipe:////./pipe/dockerDesktopLinuxEngine", "desktop-linux"]);
        }

        if (args[0] === "info" && args[2]?.includes("SecurityOptions")) {
            return JSON.stringify(["Docker Desktop", "linux", []]);
        }

        if (args[0] === "create") {
            if (denyCreate) {
                throw new Error(
                    "Error response from daemon: Mounts denied: The path C:\\Users\\Alice\\Nadi\\computer is not shared from the host.",
                );
            }

            creates.push(args);
            const id = await fake.docker(args, input);
            const created = fake.containers.get(args[args.indexOf("--name") + 1]!)!;

            // Simulate Docker Desktop WSL2 VM path rewriting on docker inspect.
            created.binds = created.binds?.map((bind) =>
                bind.target === COMPUTER_WORKSPACES ? { ...bind, source: vmSource } : bind,
            );

            return id;
        }

        if (args[0] === "start" && denyStart) {
            denyStart = false;

            throw new Error("Error response from daemon: Drive has not been shared");
        }

        return fake.docker(args, input);
    };

    const computer = fakeComputer(desktopDocker, {
        bindConfig: { home: winHome, dataDir, store },
        platform: "win32",
        ensureManagedWorkspace: () => winManaged,
        workspaceNotice: (_level, message) => notices.push(message),
    });

    t.after(() => computer.close());
    t.mock.property(process, "env", {
        ...process.env,
        DOCKER_CONFIG: dockerConfig,
        DOCKER_HOST: undefined,
    });

    // 1. File Sharing denial on docker create gives actionable notice and leaves no stuck attention state.
    denyCreate = true;
    await assert.rejects(computer.start(), /Docker Desktop File Sharing.*~\/Nadi\/computer/);
    assert.ok(notices.some((msg) => /Docker Desktop File Sharing.*~\/Nadi\/computer/.test(msg)));
    assert.equal((await computer.status()).state, "unavailable");
    denyCreate = false;

    // 2. File Sharing denial on first-boot docker start removes the failed stopped container cleanly.
    denyStart = true;
    await assert.rejects(computer.start(), /Docker Desktop File Sharing.*~\/Nadi\/computer/);
    assert.equal(fake.containers.size, 0, "failed first-boot container cleaned up");
    assert.equal((await computer.status()).state, "unavailable");
    denyStart = false;

    // 3. Clean first boot on Desktop uses --mount type=bind and normalizes VM-rewritten .Mounts[].Source.
    assert.equal(await computer.managedWorkspaceReady(), true);
    await computer.start();
    assert.ok(creates.at(-1)?.includes(`type=bind,source=${winManaged},target=/nadi`));
    assert.ok(!creates.at(-1)?.includes(`${winManaged}:/nadi:rw`));
    assert.equal(await computer.hasWorkspaceBind(), true);
    assert.deepEqual(await computer.activeBindMounts(), [
        { source: winManaged, target: "/nadi", mode: "rw" },
    ]);
    assert.deepEqual(computer.lastActiveBindMounts(), [
        { source: winManaged, target: "/nadi", mode: "rw" },
    ]);
    assert.equal((await computer.status()).folders?.available, false);
    await assert.rejects(computer.saveBinds({ revision: 0, binds: [] }), { status: 409 });

    // 4. File Sharing denial during Recreate rolls back candidate and keeps working predecessor.
    denyStart = true;
    const outcome = await computer.recreate();

    assert.equal(outcome.state, "kept");
    assert.match(outcome.message, /Docker Desktop File Sharing.*~\/Nadi\/computer/);
    assert.equal(fake.containers.has("noid-computer-candidate"), false);
    assert.equal(fake.containers.has("noid-computer"), true);

    // 5. Windows case-only folder rename keeps digest valid while preserving canonical Host path spelling.
    const renamedHome = "c:\\users\\alice";
    const renamedManaged = "c:\\users\\alice\\Nadi\\computer";
    const renamed = fakeComputer(desktopDocker, {
        bindConfig: { home: renamedHome, dataDir, store },
        platform: "win32",
        ensureManagedWorkspace: () => renamedManaged,
    });

    t.after(() => renamed.close());
    assert.equal(await renamed.state(), "running");
    assert.equal(await renamed.hasWorkspaceBind(), true);
    assert.deepEqual(await renamed.activeBindMounts(), [
        { source: renamedManaged, target: "/nadi", mode: "rw" },
    ]);

    // 6. Desktop activeBindMounts ignores read-only /nadi binds.
    fake.containers.get("noid-computer")!.binds = [
        { source: vmSource, target: "/nadi", mode: "ro" },
    ];
    assert.deepEqual(await computer.activeBindMounts(), []);

    // 7. Remote/ineligible engine refuses existing /nadi binds in both hasWorkspaceBind and managedWorkspaceReady.
    fake.containers.get("noid-computer")!.binds = [
        { source: vmSource, target: "/nadi", mode: "rw" },
    ];
    process.env.DOCKER_HOST = "tcp://10.0.0.5:2375";
    assert.equal(await computer.hasWorkspaceBind(), false);
    assert.equal(await computer.managedWorkspaceReady(), false);
});
