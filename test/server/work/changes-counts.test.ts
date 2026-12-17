// Adapted from Lucas Neuhaus's issue #57 regression cases.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { changesIn } from "../../../src/server/work/code/changes.ts";

import { HOST_GIT } from "../../../src/server/work/code/git.ts";

function fixture(firstCommit = true) {
    const root = mkdtempSync(join(tmpdir(), "nadi-counts-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });

    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");

    if (firstCommit) {
        writeFileSync(join(root, "tracked.txt"), "old\n");
        git("add", "tracked.txt");
        git("commit", "-qm", "baseline");
    }

    return { root, git };
}

const counts = (files: Awaited<ReturnType<typeof changesIn>>["files"]) =>
    files
        .map(({ path, added, removed }) => ({ path, added, removed }))
        .sort((a, b) => a.path.localeCompare(b.path));

test("new text and binary counts stay correct after staging, even with a large diff and tabbed path", async (t) => {
    const { root, git } = fixture();

    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, "tracked.txt"), "new\n");
    // Patch output exceeds the Git runner's buffer; summary counts must still work.
    writeFileSync(join(root, "large\tfile.txt"), `${"x".repeat(79)}\n`.repeat(16384));
    writeFileSync(join(root, "binary.bin"), Buffer.from([0, 1, 2, 10]));
    const expected = [
        { path: "binary.bin", added: undefined, removed: undefined },
        { path: "large\tfile.txt", added: 16384, removed: 0 },
        { path: "tracked.txt", added: 1, removed: 1 },
    ];

    assert.deepEqual(counts((await changesIn(root, [])).files), expected);
    git("add", "-A");
    assert.deepEqual(counts((await changesIn(root, [])).files), expected);
});

test("before the first commit, staged and untracked files both have counts", async (t) => {
    const { root, git } = fixture(false);

    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, "staged.txt"), "one\ntwo\n");
    git("add", "staged.txt");
    writeFileSync(join(root, "fresh.txt"), "three");
    const changes = await changesIn(root, []);

    assert.deepEqual(counts(changes.files), [
        { path: "fresh.txt", added: 1, removed: 0 },
        { path: "staged.txt", added: 2, removed: 0 },
    ]);
});

test("one batch counts literal paths without changing the real index or counting oversized files", async (t) => {
    const { root, git } = fixture();

    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, "tracked.txt"), "staged");
    git("add", "tracked.txt");
    const index = () => readFileSync(join(root, ".git/index"));
    const before = index();
    const objects = git("count-objects", "-v");

    for (let i = 0; i < 50; i++) {
        writeFileSync(join(root, `-file*${i}`), "new");
    }

    writeFileSync(join(root, "huge"), "a".repeat(2_000_001));
    let calls = 0;
    const changes = await changesIn(root, [], false, {
        ...HOST_GIT,
        git(cwd, args, options) {
            calls++;

            return HOST_GIT.git(cwd, args, options);
        },
    });

    assert.equal(
        changes.files.filter((file) => file.kind === "new" && file.added === 1).length,
        50,
    );
    assert.equal(changes.files.find((file) => file.path === "huge")?.added, undefined);
    assert.deepEqual(index(), before);
    assert.equal(git("count-objects", "-v"), objects);
    assert.ok(calls <= 9, `${calls} git calls`);
});

test("a failed batch leaves counts unknown and removes its temporary index", async (t) => {
    const { root } = fixture();
    const scratch = mkdtempSync(join(tmpdir(), "nadi-index-test-"));

    t.after(() => {
        rmSync(root, { recursive: true, force: true });
        rmSync(scratch, { recursive: true, force: true });
    });
    t.mock.property(process, "env", {
        ...process.env,
        TMPDIR: scratch,
        GIT_INDEX_FILE: join(scratch, "wrong"),
    });
    writeFileSync(join(root, "new.txt"), "fresh");
    let failed = false;
    const changes = await changesIn(root, [], false, {
        ...HOST_GIT,
        async git(cwd, args, options) {
            if (args.includes("diff")) {
                failed = true;

                throw new Error("diff interrupted");
            }

            return HOST_GIT.git(cwd, args, options);
        },
    });

    assert.ok(failed);
    assert.deepEqual(counts(changes.files), [
        { path: "new.txt", added: undefined, removed: undefined },
    ]);
    assert.deepEqual(readdirSync(scratch), []);
});
