import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { contextFolderWithoutGit } from "../../context-folder.ts";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { FileError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
    contextFilesIn,
    downloadIn,
    skillsIn,
    withinResourceDeadline,
} from "../../../src/server/work/files/env-files.ts";

test("a file on the Computer downloads in parts, whole; a folder is not a download", async () => {
    const folder = mkdtempSync(join(tmpdir(), "nadi-download-"));
    const env = new NodeExecutionEnv({ cwd: folder });
    // Larger than one part, so it is read more than once.
    const bytes = Buffer.alloc(2.5 * 1024 * 1024, 7);

    bytes[0] = 0;
    bytes[bytes.length - 1] = 255;
    writeFileSync(join(folder, "big.bin"), bytes);
    writeFileSync(join(folder, "empty.txt"), "");
    mkdirSync(join(folder, "sub"));

    try {
        const download = await downloadIn(env, join(folder, "big.bin"), context);
        const parts: Uint8Array[] = [];

        assert.equal(download?.size, bytes.length);

        for await (const part of download!.chunks) {
            parts.push(part);
        }

        assert.equal(parts.length, 3);
        assert.deepEqual(Buffer.concat(parts), bytes);

        const empty = await downloadIn(env, join(folder, "empty.txt"), context);

        assert.equal(empty?.size, 0);

        for await (const _ of empty!.chunks) {
            assert.fail("an empty file has no parts");
        }

        assert.equal(await downloadIn(env, join(folder, "sub"), context), undefined);
        await assert.rejects(downloadIn(env, join(folder, "missing"), context));
    } finally {
        rmSync(folder, { recursive: true, force: true });
    }
});

for (const boundary of ["git-directory", "git-file", "workspace", "none"] as const) {
    test(`Computer project context stops at ${boundary}`, async (t) => {
        const parent =
            boundary === "none"
                ? contextFolderWithoutGit()
                : mkdtempSync(join(tmpdir(), "nadi-context-"));
        const workspace = join(parent, "workspace");
        const project = join(workspace, "project");
        const cwd = join(project, "child");
        const env = new NodeExecutionEnv({ cwd });

        t.after(() => rmSync(parent, { recursive: true, force: true }));
        mkdirSync(cwd, { recursive: true });
        writeFileSync(join(parent, "AGENTS.md"), "parent");
        writeFileSync(join(workspace, "AGENTS.md"), "workspace");
        writeFileSync(join(project, "AGENTS.md"), "project");
        writeFileSync(join(project, "AGENTS.override.md"), "\uFEFFoverride");
        writeFileSync(join(cwd, "CLAUDE.MD"), "child");
        symlinkSync(join(parent, "AGENTS.md"), join(cwd, "AGENTS.md"));

        if (boundary === "git-directory") {
            mkdirSync(join(project, ".git"));
        } else if (boundary === "git-file") {
            writeFileSync(join(project, ".git"), "gitdir: worktree");
        }

        const workspaceFile = { path: join(workspace, "AGENTS.md"), content: "workspace" };
        const override = { path: join(project, "AGENTS.override.md"), content: "override" };
        const child = { path: join(cwd, "CLAUDE.MD"), content: "child" };
        const expected = boundary === "none" ? [child] : [override, child];

        if (boundary === "workspace") {
            expected.unshift(workspaceFile);
        }

        assert.deepEqual(
            await contextFilesIn(
                env,
                `${cwd}/.`,
                context,
                boundary === "none" ? `${workspace}-other` : workspace,
            ),
            expected,
        );
    });
}

test("parallel context probes keep the earlier filename even when a later probe rejects first", async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "nadi-context-order-"));
    const env = new NodeExecutionEnv({ cwd });
    const info = env.fileInfo.bind(env);
    const later = Promise.withResolvers<void>();
    const first = join(cwd, "AGENTS.override.md");

    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(first, "override");
    writeFileSync(join(cwd, "AGENTS.md"), "later");
    t.mock.method(env, "fileInfo", async (...args: Parameters<typeof info>) => {
        if (args[0] === first) {
            await later.promise;
        } else if (args[0] === join(cwd, "AGENTS.md")) {
            later.resolve();
        } else if (args[0] === join(cwd, "CLAUDE.md")) {
            throw new Error("ignored lower-priority probe");
        }

        return info(...args);
    });
    assert.deepEqual(
        await withinResourceDeadline((ctx) => contextFilesIn(env, cwd, ctx), context),
        [{ path: first, content: "override" }],
    );
});

test("a stalled optional skill read cannot consume the required skills deadline", async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "nadi-skill-stall-"));
    const env = new NodeExecutionEnv({ cwd });
    const open = env.openBinaryReader.bind(env);
    const extra = join(cwd, "extra");
    const stalled = Promise.withResolvers<void>();
    const stuck = join(extra, "b", "SKILL.md");
    const needed = join(cwd, "required");
    const required = join(needed, "required.md");
    const reports: boolean[] = [];

    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(join(extra, "b"), { recursive: true });
    mkdirSync(needed);

    for (const file of [stuck, join(extra, "a.md"), required]) {
        writeFileSync(file, "---\ndescription: Skill\n---\n");
    }

    t.mock.method(env, "openBinaryReader", async (...args: Parameters<typeof open>) => {
        const result = await open(...args);

        if (result.ok && args[0] === stuck) {
            const read = result.value.read.bind(result.value);

            t.mock.method(result.value, "read", async (...args: Parameters<typeof read>) => {
                await stalled.promise;

                return read(...args);
            });
        }

        return result;
    });
    // Real AbortSignal timeouts are unref'ed; keep the test alive while the mocked I/O is stalled.
    const keepAlive = setTimeout(stalled.resolve, 6_000);

    try {
        const skills = await withinResourceDeadline(
            (ctx) =>
                skillsIn(env, [extra, needed], ctx, new Set([extra]), (_, ok) => reports.push(ok)),
            context,
        );

        assert.deepEqual(
            skills.map(({ filePath }) => filePath),
            [required],
        );
        assert.deepEqual(reports, []);
    } finally {
        clearTimeout(keepAlive);
        stalled.resolve();
    }
});

test("parallel skills keep sorted depth-first precedence and discard a partially unreadable extra", async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "nadi-skill-order-"));
    const env = new NodeExecutionEnv({ cwd });
    const open = env.openBinaryReader.bind(env);
    const later = Promise.withResolvers<void>();
    const [extra, first, second] = ["extra", "first", "second"].map((dir) => join(cwd, dir)) as [
        string,
        string,
        string,
    ];
    const fast = join(first, "b.md");
    const probe = join(first, "a", "SKILL.md");
    const slow = join(first, "a", "nested", "SKILL.md");

    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(join(first, "a", "nested"), { recursive: true });
    mkdirSync(extra);
    mkdirSync(second);

    for (const [file, name] of [
        [slow, "same"],
        [fast, "same"],
        [join(second, "a.md"), "same"],
        [join(extra, "a.md"), "extra"],
    ] as const) {
        writeFileSync(file, `---\nname: ${name}\ndescription: Skill\n---\n`);
    }

    const bad = join(extra, "b.md");

    writeFileSync(bad, "");
    t.mock.method(env, "openBinaryReader", async (...args: Parameters<typeof open>) => {
        if (args[0] === probe) {
            await later.promise;
        } else if (args[0] === fast) {
            later.resolve();
        } else if (args[0] === bad) {
            return {
                ok: false as const,
                error: new FileError("permission_denied", "extra read failed"),
            };
        }

        return open(...args);
    });
    const skills = await withinResourceDeadline(
        (ctx) => skillsIn(env, [first, extra, second], ctx, new Set([extra])),
        context,
    );

    assert.deepEqual(
        skills.map(({ filePath }) => filePath),
        [slow],
    );
});

test("bot workspace GOALS.md loads only when includeGoals is true, non-empty, confined and capped", async (t) => {
    const parent = mkdtempSync(join(tmpdir(), "nadi-goals-"));
    const workspace = join(parent, "bot");
    const sub = join(workspace, "sub");
    const env = new NodeExecutionEnv({ cwd: sub });

    t.after(() => rmSync(parent, { recursive: true, force: true }));
    mkdirSync(join(sub, ".git"), { recursive: true });
    writeFileSync(join(workspace, "AGENTS.md"), "bot rules");
    writeFileSync(join(workspace, "GOALS.md"), "   \n");
    writeFileSync(join(parent, "GOALS.md"), "outside");

    // Empty GOALS.md is skipped (0 tokens).
    const emptyFiles = await contextFilesIn(env, sub, context, workspace, true);

    assert.equal(
        emptyFiles.some((f) => f.path.endsWith("GOALS.md")),
        false,
    );

    // Non-empty GOALS.md loads only when includeGoals=true, even from a nested .git subdir.
    writeFileSync(join(workspace, "GOALS.md"), "# Goals\n- [active] Ship v1\n");
    const offFiles = await contextFilesIn(env, sub, context, workspace, false);

    assert.equal(
        offFiles.some((f) => f.path.endsWith("GOALS.md")),
        false,
    );
    const onFiles = await contextFilesIn(env, sub, context, workspace, true);

    assert.match(onFiles.find((f) => f.path.endsWith("GOALS.md"))?.content ?? "", /Ship v1/);

    // Oversized GOALS.md is capped cleanly; symlink escaping workspace is rejected.
    writeFileSync(join(workspace, "GOALS.md"), "x".repeat(10_000));
    const capped = await contextFilesIn(env, sub, context, workspace, true);

    assert.match(
        capped.find((f) => f.path.endsWith("GOALS.md"))?.content ?? "",
        /Truncated GOALS\.md/,
    );
    rmSync(join(workspace, "GOALS.md"));
    symlinkSync(join(parent, "GOALS.md"), join(workspace, "GOALS.md"));
    const escaped = await contextFilesIn(env, sub, context, workspace, true);

    assert.equal(
        escaped.some((f) => f.path.endsWith("GOALS.md")),
        false,
    );
});
