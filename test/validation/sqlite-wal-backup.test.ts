import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";

const script = fileURLToPath(new URL("../../scripts/sqlite-wal-backup.py", import.meta.url));
const exec = promisify(execFile);

type Receipt = {
    generation: string;
    age_seconds: number;
    verified_count: number;
    size_bytes: number;
};

const windows = process.platform === "win32";
const published = windows ? [".lock", "generations", "latest"] : ["generations", "latest"];

function latestTarget(path: string) {
    return windows ? readFileSync(path, "utf8").trim() : readlinkSync(path);
}

function fixture() {
    const root = mkdtempSync(join(tmpdir(), "EH0-test."));
    const suffix = windows ? " #" : " ? #";
    const dest = join(root, "backup" + suffix);
    const db = join(root, "state" + suffix + ".db");
    const args = [script, "--dest", dest, "--json", "--min-free-mb", "0"];
    const source = ["--source", `state=${db}`];

    return {
        root,
        dest,
        db,
        args,
        source,
        run: (...extra: string[]) =>
            spawnSync("python3", [...args, ...extra], { encoding: "utf8", timeout: 20_000 }),
        generations: () => readdirSync(join(dest, "generations")).sort(),
        close: () => rmSync(root, { recursive: true, force: true }),
    };
}

function seed(path: string) {
    const db = new DatabaseSync(path);

    db.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE entries (value INTEGER); INSERT INTO entries VALUES (1)",
    );
    db.close();
}

const writer = `
const { DatabaseSync } = require("node:sqlite");
const { parentPort, workerData } = require("node:worker_threads");
const db = new DatabaseSync(workerData);
db.exec(\`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE entries (id INTEGER PRIMARY KEY, payload BLOB);
    CREATE VIRTUAL TABLE search USING fts5(body);
    INSERT INTO search(rowid, body) VALUES (1, 'head zero');
\`);
const add = db.prepare("INSERT INTO entries VALUES (?, zeroblob(4096))");
const index = db.prepare("INSERT INTO search(rowid, body) VALUES (?, 'committed')");
const head = db.prepare("UPDATE search SET body = ? WHERE rowid = 1");
let committed = 0;
function write() {
    db.exec("BEGIN");
    add.run(++committed);
    index.run(committed + 1);
    head.run('head ' + committed);
    db.exec("COMMIT");
}
for (let i = 0; i < 128; ++i) write();
const timer = setInterval(write, 2);
parentPort.once("message", () => {
    clearInterval(timer);
    db.close();
    parentPort.postMessage(committed);
    parentPort.close();
});
parentPort.postMessage(committed);
`;

function verifySnapshot(path: string, seeded: number, committed: number) {
    const db = new DatabaseSync(path, { readOnly: true });

    try {
        const rows = db.prepare("SELECT id FROM entries ORDER BY id").all();
        const indexed = db
            .prepare("SELECT rowid FROM search WHERE search MATCH 'committed' ORDER BY rowid")
            .all();

        assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
        assert.ok(rows.length > seeded && rows.length <= committed);
        assert.deepEqual(
            rows.map((row) => row.id),
            Array.from({ length: rows.length }, (_, i) => i + 1),
        );
        assert.deepEqual(
            indexed.map((row) => row.rowid),
            rows.map((row) => Number(row.id) + 1),
        );
        assert.equal(
            db.prepare("SELECT body FROM search WHERE rowid = 1").get()?.body,
            `head ${rows.length}`,
        );
    } finally {
        db.close();
    }
}

test("backs up an active WAL writer's committed prefix including its FTS5 state", async () => {
    const f = fixture();
    const worker = new Worker(writer, { eval: true, workerData: f.db });
    const exited = once(worker, "exit");
    const commits: number[] = [];

    worker.on("message", (count: number) => commits.push(count));
    // Observe errors even if the writer fails while the CLI is still running.
    void exited.catch(() => {});

    try {
        await once(worker, "message");
        const { stdout } = await exec("python3", [...f.args, ...f.source], { timeout: 20_000 });
        const result = JSON.parse(stdout) as Receipt;

        worker.postMessage("stop");
        assert.deepEqual(await exited, [0]);
        assert.equal(commits.length, 2);
        const latest = join(f.dest, latestTarget(join(f.dest, "latest")));
        const manifest = JSON.parse(readFileSync(join(latest, "manifest.json"), "utf8"));
        const [entry] = manifest.databases;
        const snapshot = join(latest, entry.file);
        const contents = readFileSync(snapshot);

        assert.equal(result.verified_count, 1);
        assert.equal(result.size_bytes, contents.length);
        assert.equal(entry.label, "state");
        assert.equal(entry.status, "verified");
        assert.equal(entry.size_bytes, contents.length);
        assert.equal(entry.sha256, createHash("sha256").update(contents).digest("hex"));
        assert.deepEqual(readdirSync(latest).sort(), [entry.file, "manifest.json"].sort());
        verifySnapshot(snapshot, commits[0]!, commits[1]!);
    } finally {
        await worker.terminate();
        f.close();
    }
});

test("publishes each generation and keeps only the two most recent", () => {
    const f = fixture();

    try {
        seed(f.db);
        const history: string[] = [];

        for (let i = 0; i < 4; i++) {
            const run = f.run(...f.source, "--keep", "2");

            assert.equal(run.status, 0, run.stderr || run.stdout);
            const { generation } = JSON.parse(run.stdout) as Receipt;

            history.push(generation);
            assert.equal(latestTarget(join(f.dest, "latest")), `generations/${generation}`);
            assert.deepEqual(f.generations(), history.slice(-2));
        }
    } finally {
        f.close();
    }
});

test("Windows text publication rotates and a failed replace preserves the last good snapshot", (t) => {
    const f = fixture();

    t.after(f.close);
    seed(f.db);
    // Exercise the exporter on POSIX too, substituting only the Windows lock primitive.
    const driver = `
import os, runpy, sys, types
fail = sys.argv.pop(1) == "fail"
sys.argv.pop(0)
main = runpy.run_path(sys.argv[0])["main"]
if os.name != "nt":
    import fcntl
    main.__globals__.update(IS_WINDOWS=True, msvcrt=types.SimpleNamespace(
        locking=fcntl.lockf, LK_NBLCK=fcntl.LOCK_EX | fcntl.LOCK_NB))
replace = os.replace
def publish(src, dst):
    if fail and src.name == "latest":
        raise PermissionError("pointer busy")
    replace(src, dst)
os.replace = publish
sys.exit(main())
`;
    const run = (action: string) =>
        spawnSync("python3", ["-c", driver, action, ...f.args, ...f.source], {
            encoding: "utf8",
            timeout: 20000,
        });
    const latest = join(f.dest, "latest");

    for (let i = 0; i < 2; i++) {
        const result = run("publish");

        assert.equal(result.status, 0, result.stderr || result.stdout);
        const { generation } = JSON.parse(result.stdout);

        assert.equal(readFileSync(latest, "utf8"), "generations/" + generation + "\n");
        assert.equal(JSON.parse(f.run("--status").stdout).generation, generation);
    }

    const before = f.generations();

    assert.equal(before.length, 2);
    const manifest = join(f.dest, "generations", before[1]!, "manifest.json");
    const [entry] = JSON.parse(readFileSync(manifest, "utf8")).databases;

    assert.equal(
        entry.source_path_sha256,
        createHash("sha256").update(realpathSync.native(f.db).toLowerCase()).digest("hex"),
    );
    const failed = run("fail");

    assert.equal(failed.status, 1, failed.stderr);
    assert.match(JSON.parse(failed.stdout).error, /pointer busy/);
    assert.deepEqual(f.generations(), before);
    assert.equal(JSON.parse(f.run("--status").stdout).generation, before.at(-1));
});

test("a partial multi-DB failure or insufficient space preserves both prior generations", () => {
    const f = fixture();

    try {
        seed(f.db);

        for (let i = 0; i < 2; i++) {
            const run = f.run(...f.source);

            assert.equal(run.status, 0, run.stderr || run.stdout);
        }

        const before = f.generations();
        const bad = join(f.root, "bad.db");

        writeFileSync(bad, "not SQLite".repeat(500));
        const partial = f.run(...f.source, "--source", `bad=${bad}`);
        const full = f.run(...f.source, "--min-free-mb", "1000000000000");

        assert.equal(partial.status, 1, partial.stderr || partial.stdout);
        assert.match(JSON.parse(partial.stdout).error, /bad.*not a database/i);
        assert.equal(full.status, 1, full.stderr || full.stdout);
        assert.match(JSON.parse(full.stdout).error, /insufficient free space/i);
        assert.deepEqual(f.generations(), before);
        assert.deepEqual(readdirSync(f.dest).sort(), published);
        const status = f.run("--status");
        const receipt = JSON.parse(status.stdout) as Receipt;

        assert.equal(status.status, 0, status.stderr || status.stdout);
        assert.equal(receipt.generation, before.at(-1));
        assert.equal(receipt.verified_count, 1);
        assert.ok(Number.isInteger(receipt.age_seconds) && receipt.age_seconds >= 0);
        assert.equal(JSON.parse(partial.stdout).last_good.generation, receipt.generation);
    } finally {
        f.close();
    }
});

test("Hermes discovery refuses an escaping source symlink and writes private allowlisted copies", () => {
    const f = fixture();
    const root = join(f.root, "source");
    const profile = join(root, "profiles", "example");
    const link = join(profile, "state.db");

    try {
        mkdirSync(profile, { recursive: true });

        if (!windows) {
            seed(f.db);
            symlinkSync(f.db, link);
            const refused = f.run("--hermes-root", root);

            assert.equal(refused.status, 1, refused.stderr || refused.stdout);
            assert.match(JSON.parse(refused.stdout).error, /symlink/i);
            assert.ok(!existsSync(f.dest));
            rmSync(link);
        }

        seed(join(root, "lcm.db"));
        seed(join(profile, "response_store.db"));
        writeFileSync(join(profile, "unlisted.db"), "not SQLite");
        const run = f.run("--hermes-root", root);

        assert.equal(run.status, 0, run.stderr || run.stdout);
        const latest = join(f.dest, latestTarget(join(f.dest, "latest")));
        const manifest = JSON.parse(readFileSync(join(latest, "manifest.json"), "utf8"));

        assert.deepEqual(
            manifest.databases.map((entry: { label: string }) => entry.label),
            ["lcm.db", "profiles/example/response_store.db"],
        );

        if (windows) {
            return;
        }

        for (const dir of [f.dest, join(f.dest, "generations"), latest]) {
            assert.equal(lstatSync(dir).mode & 0o777, 0o700, dir);
        }

        for (const file of readdirSync(latest)) {
            assert.equal(lstatSync(join(latest, file)).mode & 0o777, 0o600, file);
        }
    } finally {
        f.close();
    }
});

test("discovered labels can grow but cannot disappear without an explicit override", () => {
    const f = fixture();
    const root = join(f.root, "source");
    const old = join(root, "lcm.db");
    const source = ["--hermes-root", root];
    const latest = join(f.dest, "latest");

    try {
        mkdirSync(root);
        seed(old);
        assert.equal(f.run(...source).status, 0);
        seed(join(root, "state.db"));
        const added = f.run(...source);

        assert.equal(added.status, 0, added.stderr || added.stdout);
        assert.equal(JSON.parse(added.stdout).verified_count, 2);
        const before = f.generations();
        const pointer = latestTarget(latest);

        rmSync(old);
        const missing = f.run(...source);

        assert.equal(missing.status, 1, missing.stderr || missing.stdout);
        assert.match(JSON.parse(missing.stdout).error, /missing.*lcm\.db/i);
        assert.deepEqual(f.generations(), before);
        assert.equal(latestTarget(latest), pointer);
        const override = f.run(...source, "--allow-missing-sources");

        assert.equal(override.status, 0, override.stderr || override.stdout);
        assert.equal(JSON.parse(override.stdout).verified_count, 1);
        assert.notEqual(latestTarget(latest), pointer);
    } finally {
        f.close();
    }
});

test("a 72-hour publication interval skips a recent generation and allows an older one", () => {
    const f = fixture();
    const gated = [...f.source, "--min-interval-hours", "72"];
    const latest = join(f.dest, "latest");

    try {
        seed(f.db);
        const first = f.run(...gated);

        assert.equal(first.status, 0, first.stderr || first.stdout);
        const before = f.generations();
        const pointer = latestTarget(latest);
        const recent = f.run(...gated);

        assert.equal(recent.status, 0, recent.stderr || recent.stdout);
        assert.equal(JSON.parse(recent.stdout).skipped, true);
        assert.deepEqual(f.generations(), before);
        assert.equal(latestTarget(latest), pointer);

        // Age only the synthetic manifest; do not wait or change the host clock.
        const path = join(f.dest, pointer, "manifest.json");
        const manifest = JSON.parse(readFileSync(path, "utf8"));

        manifest.timestamp = new Date(Date.now() - 73 * 3_600_000).toISOString();
        writeFileSync(path, JSON.stringify(manifest));
        const due = f.run(...gated);

        assert.equal(due.status, 0, due.stderr || due.stdout);
        assert.notEqual(JSON.parse(due.stdout).skipped, true);
        assert.equal(f.generations().length, 2);
        assert.notEqual(latestTarget(latest), pointer);
    } finally {
        f.close();
    }
});

test("a zero-byte truncated source cannot displace either good generation", () => {
    const f = fixture();
    const latest = join(f.dest, "latest");

    try {
        seed(f.db);
        assert.equal(f.run(...f.source).status, 0);
        assert.equal(f.run(...f.source).status, 0);
        const before = f.generations();
        const pointer = latestTarget(latest);

        writeFileSync(f.db, "");
        const truncated = f.run(...f.source);

        assert.equal(truncated.status, 1, truncated.stderr || truncated.stdout);
        assert.match(JSON.parse(truncated.stdout).error, /state.*zero-byte/i);
        assert.deepEqual(f.generations(), before);
        assert.equal(latestTarget(latest), pointer);
        assert.deepEqual(readdirSync(f.dest).sort(), published);
    } finally {
        f.close();
    }
});

test("dry-run reports the source budget without creating a destination", () => {
    const f = fixture();

    try {
        seed(f.db);
        const run = f.run(...f.source, "--dry-run");

        assert.equal(run.status, 0, run.stderr || run.stdout);
        assert.ok(JSON.parse(run.stdout).incoming_bytes > 0);
        assert.ok(!existsSync(f.dest));
    } finally {
        f.close();
    }
});
