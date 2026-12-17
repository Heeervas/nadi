import { cleanUp, home, openApp, root, scriptedModel } from "../../../helpers.ts";
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import fs, { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { createHandler } from "../../../../src/server/http.ts";
import { detectHistory } from "../../../../src/server/nadi/external-history/detect.ts";
import { putSource } from "../../../../src/server/nadi/external-history/connectors/registry.ts";

after(cleanUp);

if (process.platform === "win32") {
    process.env.LOCALAPPDATA = join(root, "local");
}

function directory(...parts: string[]) {
    const path = join(...parts);

    mkdirSync(path, { recursive: true });

    return path;
}

test("only an unrestricted owner can detect default chat roots, even with the extension off", async (t) => {
    const app = await openApp(scriptedModel(), mkdtempSync(join(root, "data-")));
    const server = createServer(
        createHandler({
            app,
            localOwner: false,
            listen: { host: "127.0.0.1", port: 0 },
            restart() {},
        }),
    );

    t.after(async () => {
        server.close();
        await app.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const get = (token = app.config.ownerToken) =>
        fetch(`http://127.0.0.1:${port}/api/external-history/detect`, {
            headers: { authorization: `Bearer ${token}`, connection: "close" },
        });
    const claude = directory(home, ".claude/projects");
    const codex = directory(home, ".codex/sessions");
    const pi = directory(home, ".pi/agent/sessions");
    const gemini = directory(home, ".gemini/antigravity-cli/brain");

    directory(home, "unrelated/sessions");
    putSource(app.config, app.dataDir, {
        id: "custom",
        enabled: true,
        harness: "pi-jsonl",
        path: pi,
    });
    const response = await get();

    assert.equal(response.status, 200);
    const { candidates, extensionEnabled } = await response.json();

    assert.equal(extensionEnabled, false);
    assert.deepEqual(
        candidates.map(
            ({ harness, path, status, alreadyConfigured, existingId }: Record<string, unknown>) => [
                harness,
                path,
                status,
                alreadyConfigured,
                existingId,
            ],
        ),
        [
            ["claude-jsonl", claude, "ready", false, undefined],
            ["codex-jsonl", codex, "ready", false, undefined],
            ["pi-jsonl", pi, "ready", true, "custom"],
            ["gemini-jsonl", gemini, "ready", false, undefined],
        ],
    );

    for (const user of [
        app.config.addUser("Guest", "guest"),
        app.config.addUser("Scoped", "owner", ["1"]),
    ]) {
        assert.equal((await get(user.token)).status, 403);
    }
});

function fixture() {
    const base = mkdtempSync(join(root, "detect-"));
    const home = directory(base, "home");
    const config = { externalHistory: { sources: [], grants: {} } };
    const detect = (dataDir = directory(base, "data")) => detectHistory({ home, dataDir, config });

    return { base, home, detect };
}

const unix = { skip: process.platform === "win32" };

test("links at the harness, root, profile and file boundaries are not followed", unix, (t) => {
    const { base, home, detect } = fixture();
    const target = directory(base, "elsewhere");

    directory(target, "projects");
    writeFileSync(join(target, "state.db"), "");
    symlinkSync(target, join(home, ".claude"));
    symlinkSync(target, join(directory(home, ".codex"), "sessions"));
    symlinkSync(target, join(directory(home, ".hermes/profiles"), "linked"));
    symlinkSync(join(target, "state.db"), join(home, ".hermes/state.db"));
    const resolve = t.mock.method(fs, "realpathSync");

    syncBuiltinESMExports();

    try {
        assert.deepEqual(detect(), []);
        const paths = resolve.mock.calls.map(({ arguments: args }) => args[0]);

        assert.ok(paths.includes(join(home, ".hermes/profiles")));
        assert.ok(!paths.includes(join(home, ".claude/projects")));
        assert.ok(!paths.includes(join(home, ".codex/sessions")));
        assert.ok(!paths.includes(join(home, ".hermes/state.db")));
    } finally {
        resolve.mock.restore();
        syncBuiltinESMExports();
    }
});

test("exclude secret names and data roots in either direction", () => {
    const { home, detect } = fixture();

    for (const name of [".env", ".env.local", "auth.json"]) {
        writeFileSync(join(directory(home, ".hermes/profiles", name), "state.db"), "");
    }

    const path = directory(home, ".claude/projects");

    assert.equal(detect().length, 1);
    assert.deepEqual(detect(home), []);
    assert.deepEqual(detect(directory(path, "data")), []);
});

test("writable Hermes needs a snapshot even with an empty backup folder; profiles are bounded", () => {
    const { home, detect } = fixture();
    const path = join(directory(home, ".hermes"), "state.db");

    writeFileSync(path, "");
    directory(home, "hermes-db-backups");

    for (let i = 0; i < 21; i++) {
        writeFileSync(join(directory(home, ".hermes/profiles", String(i)), "lcm.db"), "");
    }

    const candidates = detect();

    assert.equal(candidates.length, 21);

    for (const c of candidates) {
        assert.equal(c.harness, "hermes-sqlite");
        assert.equal(c.status, "needs_snapshot");
        assert.ok("prompt" in c && c.prompt);
        assert.ok(c.prompt.includes(JSON.stringify(c.path)));
        assert.match(c.prompt, /docs\/ops\/sqlite-backup.md/);
        assert.match(
            c.prompt,
            /search for where Hermes stores its state.db\/lcm.db and ask me for confirmation before reading or setting up anything/,
        );
    }
});

test("Windows distinguishes both Hermes roots", { skip: process.platform !== "win32" }, (t) => {
    const { base, home, detect } = fixture();

    process.env.LOCALAPPDATA = directory(base, "local");
    t.after(() => {
        process.env.LOCALAPPDATA = join(root, "local");
    });

    for (const dir of [directory(home, ".hermes"), directory(base, "local/hermes")]) {
        writeFileSync(join(dir, "state.db"), "");
    }

    const found = detect();

    assert.equal(found.length, 2);
    assert.notEqual(found[0]!.id, found[1]!.id);

    for (const item of found) {
        assert.ok("prompt" in item && item.prompt?.includes("snapshotDir"));
    }
});

test("a symlinked home resolves cleanly while symlinks under home are still rejected", () => {
    const base = mkdtempSync(join(root, "symlink-home-"));
    const realHome = directory(base, "var-home", "user");
    const linkHome = join(base, "home-user");
    const dataDir = directory(base, "data");
    const target = directory(base, "outside-codex");

    symlinkSync(realHome, linkHome, "junction");
    const claude = directory(realHome, ".claude/projects");

    symlinkSync(target, join(realHome, ".codex"), "junction");

    const found = detectHistory({
        home: linkHome,
        dataDir,
        config: { externalHistory: { sources: [], grants: {} } },
    });

    assert.deepEqual(
        found.map((c) => ({ harness: c.harness, path: c.path, status: c.status })),
        [{ harness: "claude-jsonl", path: claude, status: "ready" }],
    );
});
