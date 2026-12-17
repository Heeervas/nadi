// Lancet Guard when the installed guard cannot load: it blocks only while its settings turn it on.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "nadi-lancet-"));
const guard = join(root, "guard");

mkdirSync(join(guard, "src"), { recursive: true });
writeFileSync(join(guard, "src", "gate.ts"), 'throw new Error("broken guard");\n');
// This file runs in its own process: point the guard and its settings file at the temp folder.
process.env.PI_POCKET_LANCET_DIR = guard;
process.env.HOME = join(root, "home");
// Windows finds the home folder through USERPROFILE.
process.env.USERPROFILE = join(root, "home");
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
delete process.env.PI_POCKET_GUARD;
mkdirSync(join(root, "home", ".pi"), { recursive: true });

const { judgeLiveDatabase, LancetGuard } = await import("../../../src/server/access/lancet.ts");

after(() => rmSync(root, { recursive: true, force: true }));

test("a guard that cannot load stays out of the way while off, and blocks while on", async () => {
    const lancet = new LancetGuard();
    const settings = join(root, "home", ".pi", "lancet-guard.json");

    // No settings file: off, as the guard's own default.
    assert.equal(await lancet.judge("bash", { command: "ls" }, root), undefined);

    // On, with a byte order mark as some editors write: every guarded call is blocked.
    writeFileSync(settings, '\uFEFF{"enabled": true}');
    const judged = await lancet.judge("bash", { command: "ls" }, root);

    assert.equal(judged?.decision.action, "block");
    const dbBlocked = await lancet.judge("bash", { command: "cp pocket.sqlite /tmp/bak" }, root);

    assert.equal(dbBlocked?.decision.action, "block");
});

test("live pocket.sqlite calls require approval even with NADI_GUARD=off and Lancet uninstalled", async () => {
    const prevDir = process.env.PI_POCKET_LANCET_DIR;
    const prevGuard = process.env.NADI_GUARD;

    process.env.PI_POCKET_LANCET_DIR = join(root, "missing-lancet");
    process.env.NADI_GUARD = "off";

    try {
        const lancet = new LancetGuard();

        assert.equal(lancet.disabled, true);
        assert.equal(lancet.directory, undefined);

        for (const command of [
            "cp ~/.nadi/pocket.sqlite /tmp/bak.sqlite",
            "sqlite3 /data/pocket.sqlite '.backup /tmp/b.db'",
            "ls pocket.sqlite-wal",
            "cat pocket.sqlite-shm",
        ]) {
            const judged = await lancet.judge("bash", { command }, root);

            assert.equal(judged?.decision.action, "ask", command);
            assert.equal(judged?.decision.source, "live-database", command);
        }

        const bg = await lancet.judge(
            "background",
            { action: "start", command: "cp pocket.sqlite /tmp/x" },
            root,
        );

        assert.equal(bg?.decision.action, "ask");
        assert.equal(bg?.decision.source, "live-database");

        for (const [tool, path, cwd] of [
            ["write", "pocket.sqlite", root],
            ["edit", "../data/pocket.sqlite-wal", root],
            ["write", "/var/lib/nadi/pocket.sqlite-shm", root],
            ["edit", ".", join(root, "pocket.sqlite")],
        ] as const) {
            const judged = await lancet.judge(tool, { path }, cwd);

            assert.equal(judged?.decision.action, "ask", `${tool} ${path}`);
            assert.equal(judged?.decision.source, "live-database", `${tool} ${path}`);
        }

        for (const action of ["list", "output", "stop"]) {
            assert.equal(
                await lancet.judge("background", { action, id: "x" }, root),
                undefined,
                action,
            );
        }

        assert.equal(await lancet.judge("bash", { command: "rm -rf /tmp/x" }, root), undefined);
        assert.equal(await lancet.judge("write", { path: "notes.txt" }, root), undefined);
        assert.equal(await lancet.judge("read", { path: "pocket.sqlite" }, root), undefined);
    } finally {
        process.env.PI_POCKET_LANCET_DIR = prevDir;

        if (prevGuard === undefined) {
            delete process.env.NADI_GUARD;
        } else {
            process.env.NADI_GUARD = prevGuard;
        }
    }
});

async function withGuardOff<T>(run: () => Promise<T>): Promise<T> {
    const prevDir = process.env.PI_POCKET_LANCET_DIR;
    const prevGuard = process.env.NADI_GUARD;

    process.env.PI_POCKET_LANCET_DIR = join(root, "missing-lancet");
    process.env.NADI_GUARD = "off";

    try {
        return await run();
    } finally {
        process.env.PI_POCKET_LANCET_DIR = prevDir;

        if (prevGuard === undefined) {
            delete process.env.NADI_GUARD;
        } else {
            process.env.NADI_GUARD = prevGuard;
        }
    }
}

test("live-DB guard exempts safe read-only text searches outside dataDir and fails closed without dataDir", async () => {
    const dataDir = join(root, "live-data-search");
    const repoDir = join(root, "repo-search");

    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(repoDir, "src"), { recursive: true });
    mkdirSync(join(root, "home", ".nadi"), { recursive: true });

    await withGuardOff(async () => {
        const lancet = new LancetGuard(dataDir);

        for (const command of [
            'git grep -n "pocket.sqlite" src',
            "rg 'pocket\\.sqlite$' src | head -n 20",
            "grep -rn pocket.sqlite src | wc -l",
            `git -C ${repoDir} grep -e pocket.sqlite src`,
        ]) {
            assert.equal(await lancet.judge("bash", { command }, repoDir), undefined, command);
        }

        assert.equal(
            judgeLiveDatabase("bash", { command: 'git grep "pocket.sqlite" src' }, repoDir)
                ?.decision.action,
            "ask",
        );

        for (const [command, cwd] of [
            ["rg pocket.sqlite ~/.nadi", repoDir],
            [`rg pocket.sqlite ${dataDir}`, repoDir],
            ["rg pocket.sqlite ~", repoDir],
            ["rg pocket.sqlite", dataDir],
            ["rg pocket.sqlite", join(root, "home")],
            ["rg pocket.sqlite src > /tmp/out", repoDir],
            ["rg pocket.sqlite src && ls", repoDir],
            ["rg pocket.sqlite src | tee /tmp/out", repoDir],
            ["rg $(echo pocket.sqlite) src", repoDir],
            ["rg --pre cat pocket.sqlite src", repoDir],
        ] as const) {
            const judged = await lancet.judge("bash", { command }, cwd);

            assert.equal(judged?.decision.action, "ask", command);
            assert.equal(judged?.decision.source, "live-database", command);
        }
    });
});

test("live-DB guard exempts explicit offline backup paths outside dataDir while fencing live/symlink/glob paths", async () => {
    const dataDir = join(root, "live-data-backup");
    const repoDir = join(root, "repo-backup");
    const offlineDir = join(root, "offline-backups");
    const symlinkDir = join(root, "sym-to-live");
    const symlinkDb = join(offlineDir, "link-dir");

    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(symlinkDb, { recursive: true });
    writeFileSync(join(dataDir, "pocket.sqlite"), "live");
    writeFileSync(join(offlineDir, "pocket.sqlite"), "backup");
    symlinkSync(dataDir, symlinkDir);
    symlinkSync(join(dataDir, "pocket.sqlite"), join(symlinkDb, "pocket.sqlite"));

    await withGuardOff(async () => {
        const lancet = new LancetGuard(dataDir);

        for (const command of [
            `sqlite3 ${join(offlineDir, "pocket.sqlite")} "SELECT * FROM entries WHERE id > 1"`,
            `sqlite3 ${join(offlineDir, "pocket.sqlite")} "SELECT count(*) FROM entries" | head -n 5`,
        ]) {
            assert.equal(await lancet.judge("bash", { command }, repoDir), undefined, command);
        }

        // write/edit on pocket.sqlite or sidecars are NEVER exempted, even outside dataDir.
        for (const [tool, target] of [
            ["write", "pocket.sqlite"],
            ["write", join(offlineDir, "pocket.sqlite")],
            ["edit", join(offlineDir, "pocket.sqlite-wal")],
            ["write", join(dataDir, "pocket.sqlite")],
            ["write", join(symlinkDir, "pocket.sqlite")],
            ["write", join(symlinkDb, "pocket.sqlite")],
            ["write", join(root, "missing-dir", "pocket.sqlite")],
        ] as const) {
            const judged = await lancet.judge(tool, { path: target }, repoDir);

            assert.equal(judged?.decision.action, "ask", `${tool} ${target}`);
            assert.equal(judged?.decision.source, "live-database", `${tool} ${target}`);
        }

        for (const command of [
            "cp pocket.sqlite /tmp/bak",
            `sqlite3 ${join(dataDir, "pocket.sqlite")} "SELECT 1"`,
            `cp ~/.nadi/pocket.sqlite ${join(offlineDir, "pocket.sqlite")}`,
            `sqlite3 ${join(symlinkDir, "pocket.sqlite")} "SELECT 1"`,
            `sqlite3 ${join(symlinkDb, "pocket.sqlite")} "SELECT 1"`,
            'sqlite3 "$DIR/pocket.sqlite" "SELECT 1"',
            `sqlite3 ${offlineDir}*/pocket.sqlite "SELECT 1"`,
            `sqlite3 ${join(root, "missing-dir", "pocket.sqlite")} "SELECT 1"`,
        ]) {
            const judged = await lancet.judge("bash", { command }, repoDir);

            assert.equal(judged?.decision.action, "ask", command);
            assert.equal(judged?.decision.source, "live-database", command);
        }
    });
});
