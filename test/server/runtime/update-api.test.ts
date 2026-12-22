// Updates from Settings → Server: the owner-only API, and the launcher that installs one after the server's exit 76.
import { cleanUp, openApp, root, scriptedModel, until } from "../../helpers.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
    chmodSync,
    cpSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { delimiter, join, resolve } from "node:path";
import { after, test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { refuseNewerDataVersion, stampDataVersion } from "../../../src/data-version.ts";
import { checkForUpdate } from "../../../src/launcher/recovery/update-git.ts";
import { createHandler } from "../../../src/server/http.ts";
import {
    customBotAdvisoryFor,
    type UpdateHost,
    type UpdateRequest,
} from "../../../src/server/nadi/updates.ts";

after(cleanUp);

const repo = resolve(import.meta.dirname, "../../..");
const unix = { skip: process.platform === "win32" };
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function git(cwd: string, ...args: string[]): string {
    const author = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];

    return execFileSync("git", [...author, ...args], { cwd, env: gitEnv, encoding: "utf8" }).trim();
}

/** What a real Nadi needs, without the owner's own files, Docker or browser. */
const isolated = (home: string) => ({
    HOME: home,
    PATH: process.env.PATH,
    PI_CODING_AGENT_DIR: join(home, "agent"),
    AGENTS_HOME: join(home, ".agents"),
    NADI_GUARD: "off",
    NADI_DOCKER: "false",
    NADI_BROWSER_PATH: process.execPath,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
});

async function freePort(): Promise<number> {
    const probe = createServer().listen(0, "127.0.0.1");

    await once(probe, "listening");
    const { port } = probe.address() as AddressInfo;

    probe.close();

    return port;
}

/** A bare remote, a seed to publish from, and a clone: what is installed. */
function checkouts(name: string, fill: (seed: string) => void) {
    const parent = join(root, name);
    const [remote, seed, checkout] = ["remote.git", "seed", "checkout"].map((each) =>
        join(parent, each),
    ) as [string, string, string];

    mkdirSync(seed, { recursive: true });
    git(parent, "init", "-q", "--bare", "-b", "main", remote);
    git(seed, "init", "-q", "-b", "main");
    git(seed, "remote", "add", "origin", remote);
    fill(seed);

    const publish = () => {
        git(seed, "add", "-A");
        git(seed, "commit", "-qm", "change");
        git(seed, "push", "-q", "origin", "main");

        return git(seed, "rev-parse", "HEAD");
    };

    const first = publish();

    git(parent, "clone", "-q", remote, checkout);

    return { parent, seed, checkout, first, publish };
}

async function api(t: TestContext, name: string, host: UpdateHost) {
    const data = join(root, name, "data");
    const app = await openApp(scriptedModel(), data);
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart() {}, ...host }),
    );

    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    t.after(async () => {
        server.close();
        await app.close();
    });
    const { port } = server.address() as AddressInfo;

    const call = async (
        method: string,
        path = "",
        body?: object | Uint8Array,
        { token = app.config.ownerToken, header = true, filename = "nadi.zip" } = {},
    ) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/update${path}`, {
            method,
            headers: {
                ...(token ? { authorization: `Bearer ${token}` } : {}),
                ...(header ? { "x-nadi": "1" } : {}),
                "x-filename": filename,
            },
            body: body instanceof Uint8Array ? new Uint8Array(body) : body && JSON.stringify(body),
        });

        return { status: response.status, body: await response.json() };
    };

    const state = () => {
        const file = join(data, "update.json");

        return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
    };

    return { app, data, call, state };
}

async function refuseWithoutNpm(
    t: TestContext,
    dir: string,
    apply: () => Promise<{ status: number; body: { error: string } }>,
) {
    const path = join(dir, "git-only");
    const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();

    mkdirSync(path);
    symlinkSync(git, join(path, "git"));
    const env = t.mock.property(process, "env", { ...process.env, PATH: path });
    const node = t.mock.property(process, "execPath", join(path, "node"));

    try {
        const refused = await apply();

        assert.equal(refused.status, 409);
        assert.match(refused.body.error, /Could not find npm/);
    } finally {
        node.mock.restore();
        env.mock.restore();
    }
}

test("ZIP upload previews only a valid release and confirms by ID and hash", unix, async (t) => {
    const requests: UpdateRequest[] = [];
    const nonGitCheckout = join(root, "zip-checkout");

    mkdirSync(nonGitCheckout, { recursive: true });
    const { call, data } = await api(t, "zip-api", {
        updateCheckout: nonGitCheckout,
        launcherUpdate: true,
        requestUpdate: async (request) => {
            requests.push(request);
        },
    });
    const source = join(data, "..", "source");

    mkdirSync(join(source, "bin"), { recursive: true });
    mkdirSync(join(source, "src", "server"), { recursive: true });
    mkdirSync(join(source, "src", "launcher"), { recursive: true });
    writeFileSync(join(source, "bin/nadi.js"), "");
    writeFileSync(join(source, "src/server/main.ts"), "");
    writeFileSync(join(source, "src/launcher/main.ts"), "");
    writeFileSync(join(source, "src/data-version.ts"), "export const NADI_DATA_VERSION = 2;");
    writeFileSync(join(source, "package-lock.json"), "{}");
    writeFileSync(
        join(source, "package.json"),
        JSON.stringify({
            name: "nadi",
            version: "0.99.0",
            dependencies: { "@earendil-works/pi-durable": "^1.8.0" },
        }),
    );

    const archive = (name: string, ...paths: string[]) => {
        const path = join(source, "..", name);

        execFileSync("zip", ["-qr", path, ...paths], { cwd: source });

        return readFileSync(path);
    };

    const valid = archive("valid.zip", ".");
    const incomplete = archive(
        "incomplete.zip",
        "bin",
        "src/data-version.ts",
        "package.json",
        "package-lock.json",
    );
    const traversal = archive("traversal.zip", ".", "../valid.zip");

    writeFileSync(join(source, "package.json"), '{"name":"other","version":"0.99.0"}');
    const wrongPackage = archive("wrong-package.zip", ".");

    stampDataVersion(data);
    writeFileSync(
        join(source, "package.json"),
        JSON.stringify({
            name: "nadi",
            version: "0.99.0",
            dependencies: { "@earendil-works/pi-durable": "1.7.0" },
        }),
    );
    const oldDurable = archive("old-durable.zip", ".");

    writeFileSync(join(source, "package.json"), '{"name":"nadi","version":"0.99.0"}');
    const downgrade = archive(
        "old.zip",
        "bin",
        "src/server/main.ts",
        "src/launcher/main.ts",
        "package.json",
        "package-lock.json",
    );

    assert.equal((await call("GET")).body.canApplyZip, true);
    assert.equal((await call("POST", "/upload", valid, { header: false })).status, 403);
    assert.equal((await call("POST", "/upload", valid, { filename: "nadi.txt" })).status, 400);
    assert.equal((await call("POST", "/upload", Buffer.from("not a zip"))).status, 409);
    const rejected = await call("POST", "/upload", traversal);

    assert.equal(rejected.status, 409);
    assert.match(rejected.body.error, /outside the release folder/);
    assert.match(
        (await call("POST", "/upload", incomplete)).body.error,
        /does not contain a Nadi checkout/,
    );
    assert.match(
        (await call("POST", "/upload", wrongPackage)).body.error,
        /does not contain a Nadi checkout/,
    );
    assert.match((await call("POST", "/upload", downgrade)).body.error, /Downgrade refused/);
    assert.match(
        (await call("POST", "/upload", oldDurable)).body.error,
        /chat database uses schema/,
    );
    assert.deepEqual(
        readdirSync(data).filter((name) => name.startsWith(".update-upload-")),
        [],
    );

    // Git checkouts also expose ZIP uploads, refusing apply only when tracked files are dirty.
    const gitFixture = checkouts("zip-git", (seed) => writeFileSync(join(seed, "a.txt"), "one"));
    const gitRequests: UpdateRequest[] = [];
    const gitApi = await api(t, "zip-api-git", {
        updateCheckout: gitFixture.checkout,
        launcherUpdate: true,
        requestUpdate: async (request) => {
            gitRequests.push(request);
        },
    });

    assert.equal((await gitApi.call("GET")).body.canApplyZip, true);
    const gitPreview = await gitApi.call("POST", "/upload", valid);

    assert.equal(gitPreview.status, 200);
    writeFileSync(join(gitFixture.checkout, "a.txt"), "dirty");
    const dirtyApply = await gitApi.call("POST", "/apply", {
        kind: "zip",
        uploadId: gitPreview.body.uploadId,
        sha256: gitPreview.body.sha256,
    });

    assert.equal(dirtyApply.status, 409);
    assert.match(dirtyApply.body.error, /commit or stash/i);
    assert.deepEqual(gitRequests, []);
    writeFileSync(join(gitFixture.checkout, "a.txt"), "one");
    assert.deepEqual(
        await gitApi.call("POST", "/apply", {
            kind: "zip",
            uploadId: gitPreview.body.uploadId,
            sha256: gitPreview.body.sha256,
        }),
        { status: 200, body: { ok: true } },
    );
    assert.equal(gitRequests.length, 1);

    const preview = await call("POST", "/upload", valid);

    assert.equal(preview.status, 200);
    const { uploadId, sha256, targetVersion, filename } = preview.body;

    assert.deepEqual(
        [sha256, targetVersion, filename],
        [createHash("sha256").update(valid).digest("hex"), "0.99.0", "nadi.zip"],
    );
    const confirmation = { kind: "zip", uploadId, sha256 };

    assert.equal(
        (await call("POST", "/apply", { ...confirmation, sha256: "0".repeat(64) })).status,
        409,
    );
    t.mock.property(process, "execPath", join(source, "node"));
    t.mock.property(process, "env", { ...process.env, PATH: "" });
    const missing = await call("POST", "/apply", confirmation);

    assert.equal(missing.status, 409);
    assert.match(missing.body.error, /Could not find npm/);
    assert.deepEqual(requests, []);
    writeFileSync(join(source, "npm"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    assert.deepEqual(await call("POST", "/apply", confirmation), {
        status: 200,
        body: { ok: true },
    });
    assert.deepEqual(requests, [
        {
            kind: "zip",
            sha256,
            uploadPath: join(data, `.update-upload-${uploadId}.zip`),
            targetVersion,
            targetRef: "v0.99.0",
        },
    ]);
});

test("only the owner reaches updates, and only apply asks the launcher", unix, async (t) => {
    const f = checkouts("api", (seed) => writeFileSync(join(seed, "a.txt"), "one"));
    const requests: UpdateRequest[] = [];
    let remoteChecks = 0;
    let stops = 0;
    let launcherAnswer: () => Promise<void> = () => Promise.resolve();
    const host: UpdateHost = {
        updateCheckout: f.checkout,
        launcherUpdate: true,
        checkForUpdate: (...args) => {
            remoteChecks++;

            return checkForUpdate(...args);
        },
        requestUpdate: (request) => {
            requests.push(request);

            return launcherAnswer();
        },
        update: () => void stops++,
    };
    const { app, call, state } = await api(t, "api", host);
    const guest = app.config.addUser("Guest", "guest").token;
    const viewer = app.config.addUser("Viewer", "viewer").token;

    for (const [method, path, body] of [
        ["GET", "", undefined],
        ["POST", "/check", {}],
        ["PUT", "/channel", { channel: "main" }],
        ["POST", "/apply", {}],
    ] as const) {
        assert.equal((await call(method, path, body, { token: "" })).status, 401);
        assert.equal((await call(method, path, body, { token: guest })).status, 403);
        assert.equal((await call(method, path, body, { token: viewer })).status, 403);

        if (method !== "GET") {
            assert.equal((await call(method, path, body, { header: false })).status, 403);
        }
    }

    assert.equal((await call("PUT", "/channel", { channel: "beta" })).status, 400);
    assert.equal(state(), undefined);

    const target = (writeFileSync(join(f.seed, "a.txt"), "two"), f.publish());
    const changed = await call("PUT", "/channel", { channel: "main" });
    const { body: before } = await call("GET");

    assert.deepEqual([changed.status, before.channel, before.sha], [200, "main", f.first]);
    assert.deepEqual([before.canApply, before.activeTurns, before.lastCheck], [true, 0, undefined]);
    assert.equal(remoteChecks, 0, "looking and choosing a channel never ask the remote");

    const { body: checked } = await call("POST", "/check");

    assert.equal(checked.lastCheck.targetSha, target);
    assert.deepEqual((await call("GET")).body.lastCheck, checked.lastCheck);

    writeFileSync(join(f.checkout, "a.txt"), "mine");
    const confirmed = { fromSha: f.first, toSha: target };
    const asked = remoteChecks;

    for (const body of [
        undefined,
        {},
        { fromSha: f.first },
        { toSha: target },
        { ...confirmed, toSha: "main" },
    ]) {
        assert.equal((await call("POST", "/apply", body)).status, 400);
    }

    const dirty = await call("POST", "/apply", confirmed);

    assert.deepEqual([dirty.status, dirty.body.error.includes("a.txt")], [409, true]);
    assert.equal(remoteChecks, asked, "neither refusal asks the remote");
    git(f.checkout, "checkout", "-q", "a.txt");
    assert.equal((await call("POST", "/apply", { ...confirmed, toSha: f.first })).status, 409);
    await refuseWithoutNpm(t, f.parent, () => call("POST", "/apply", confirmed));
    assert.deepEqual([requests, stops], [[], 0]);

    launcherAnswer = () => Promise.reject(new Error("busy at https://me:hunter2@host/x"));
    const refused = await call("POST", "/apply", confirmed);

    assert.deepEqual([refused.status, refused.body.error], [409, "busy at https://***@host/x"]);
    launcherAnswer = () => Promise.resolve();
    const move = { ...confirmed, targetRef: "main" };
    const applied = await call("POST", "/apply", confirmed);

    assert.deepEqual(applied.body, { ok: true, channel: "main", ...move });
    assert.deepEqual(requests.at(-1), { channel: "main", ...move });
    await sleep(200);
    assert.equal(stops, 1);
    assert.equal(git(f.checkout, "rev-parse", "HEAD"), f.first, "the server installs nothing");
});

test("a check for a channel the owner left is dropped; no launcher, no apply", unix, async (t) => {
    const f = checkouts("stale", (seed) => writeFileSync(join(seed, "a.txt"), "one"));
    const started = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const { call, data, state } = await api(t, "stale", {
        updateCheckout: f.checkout,
        checkForUpdate: async (checkout) => {
            started.resolve();
            await answer.promise;

            return { ...(await checkForUpdate(checkout, "main")), channel: "stable" };
        },
    });
    const checking = call("POST", "/check");

    await started.promise;
    await call("PUT", "/channel", { channel: "main" });
    answer.resolve();
    const { status, body } = await checking;

    assert.deepEqual([status, body.channel, body.lastCheck], [200, "main", undefined]);
    assert.deepEqual(state(), { channel: "main" });
    assert.equal(body.canApply, false);
    assert.equal((await call("POST", "/apply", { fromSha: f.first, toSha: f.first })).status, 409);

    // A Computer the updater could not start again stays visible in Settings.
    const computerDown = "c".repeat(64);

    writeFileSync(
        join(data, "update.json"),
        JSON.stringify({ lastUpdate: { ok: true, toSha: f.first, computerDown } }),
    );
    assert.deepEqual((await call("GET")).body.lastUpdate, {
        ok: true,
        toSha: f.first,
        computerDown,
    });
});

test("the data version is stamped once, and a newer or damaged one is refused", unix, () => {
    const data = join(root, "data-version");
    const file = join(data, "data-version.json");

    mkdirSync(data);
    refuseNewerDataVersion(data);
    stampDataVersion(data);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { version: 2 });
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
    writeFileSync(file, '{"version":99}');
    assert.throws(() => refuseNewerDataVersion(data), /version 99[^]*up to 2[^]*nadi restore/);
    stampDataVersion(data);
    assert.match(readFileSync(file, "utf8"), /99/, "a newer stamp is never lowered");
    const server = spawnSync(
        process.execPath,
        [join(repo, "src/server/main.ts"), "--data", data, "--port", "1"],
        { encoding: "utf8", timeout: 30_000 },
    );

    assert.match(server.stderr, /version 99/);
    assert.deepEqual([server.status, readdirSync(data)], [1, ["data-version.json"]]);
    writeFileSync(file, "{}");
    assert.throws(() => refuseNewerDataVersion(data), /no valid data version/);
    execFileSync("ln", ["-sf", "elsewhere", file]);
    assert.throws(() => refuseNewerDataVersion(data), /not a regular file/);
});

test("a data version that cannot be written stops the start", unix, async () => {
    const home = join(root, "unstamped");
    const data = join(home, "data");
    const preload = join(home, "full-disk.cjs");

    mkdirSync(home);
    writeFileSync(
        preload,
        `const fs = require("node:fs"), write = fs.writeFileSync;
fs.writeFileSync = (file, ...rest) => {
    if (String(file).includes(".data-version.json.")) throw new Error("ENOSPC: disk full");
    return write(file, ...rest);
};
require("node:module").syncBuiltinESMExports();`,
    );
    const port = String(await freePort());
    const server = spawnSync(
        process.execPath,
        ["--require", preload, join(repo, "src/server/main.ts"), "--data", data, "--port", port],
        { cwd: home, env: isolated(home), encoding: "utf8", timeout: 60_000 },
    );

    assert.match(
        server.stderr,
        /Could not record the data version[^]*disk full[^]*start Nadi again/,
    );
    assert.equal(server.status, 1);
    assert.doesNotMatch(server.stdout, /Nadi is running/);
    assert.ok(existsSync(join(data, "pocket.sqlite")), "the database was open by then");
    assert.equal(existsSync(join(data, "harness.lock")), false, "and closed cleanly");
});

/** Real packages behind a real folder: an update refuses a node_modules that is itself a link. */
function linkModules(target: string): void {
    const modules = realpathSync(join(repo, "node_modules"));

    mkdirSync(target);

    for (const name of readdirSync(modules)) {
        symlinkSync(join(modules, name), join(target, name));
    }
}

/** A real launcher with its server, on a checkout of its own. The fake npm does what files in the checkout say. */
async function launch(t: TestContext, name: string) {
    const f = checkouts(name, (seed) => {
        for (const part of ["bin", "src", "web", "skills", "prompts", "computer", "package.json"]) {
            cpSync(join(repo, part), join(seed, part), { recursive: true });
        }

        writeFileSync(join(seed, ".gitignore"), "node_modules\n");
    });
    const [home, fakes, data] = ["home", "fakes", "data"].map((each) => join(f.parent, each)) as [
        string,
        string,
        string,
    ];
    const modules = realpathSync(join(repo, "node_modules"));

    linkModules(join(f.checkout, "node_modules"));
    mkdirSync(home);
    mkdirSync(fakes);
    writeFileSync(
        join(fakes, "npm"),
        `#!/bin/sh\ntest -f npm-fails && exit 72\ntest -f npm-hangs && touch ${f.parent}/npm-runs && sleep 60\ntest -f npm-kills && { rm ${data}/update.json; mkdir ${data}/update.json; kill -9 $PPID; exit 1; }\nmkdir node_modules && ln -s ${modules}/* ${modules}/.[!.]* node_modules/\n`,
    );
    chmodSync(join(fakes, "npm"), 0o700);
    const port = await freePort();
    const args = ["--access", "local", "--port", String(port), "--data", data, "--cwd", home];
    const launcher = spawn(process.execPath, [join(f.checkout, "bin/nadi.js"), ...args], {
        cwd: home,
        env: { ...isolated(home), PATH: `${fakes}${delimiter}${process.env.PATH}` },
        stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";

    launcher.stdout.on("data", (text) => (output += text));
    launcher.stderr.on("data", (text) => (output += text));
    const exited = once(launcher, "exit");

    t.after(async () => {
        launcher.kill("SIGTERM");
        await exited;
    });

    const call = async (path: string, method = "GET", body?: object) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
            method,
            headers: { "x-nadi": "1" },
            body: body && JSON.stringify(body),
        });

        return { status: response.status, body: await response.json() };
    };

    /** The status from a server whose run differs from `last`: the one after a restart. */
    const started = async (last?: string) => {
        for (let attempt = 0; attempt < 600 && launcher.exitCode === null; attempt++) {
            const me = await call("me").catch(() => undefined);

            if (me?.status === 200 && me.body.server.build !== last) {
                return { build: me.body.server.build, ...(await call("update")).body };
            }

            await sleep(100);
        }

        throw new Error(`The server did not start:\n${output}`);
    };

    const apply = async () => {
        const { body } = await call("update/check", "POST", {});
        const { currentSha: fromSha, targetSha: toSha } = body.lastCheck;
        const answer = await call("update/apply", "POST", { fromSha, toSha });

        assert.equal(answer.status, 200, JSON.stringify(answer.body));
    };

    return { ...f, data, launcher, exited, output: () => output, call, started, apply };
}

test(
    "the real launcher rolls back, installs, and undoes an update when it quits",
    unix,
    async (t) => {
        const f = await launch(t, "launcher");
        const { data, launcher, exited, output, call, started, apply } = f;
        const first = await started();

        assert.equal(first.canApply, true);
        assert.deepEqual(JSON.parse(readFileSync(join(data, "data-version.json"), "utf8")), {
            version: 2,
        });
        await call("update/channel", "PUT", { channel: "main" });

        writeFileSync(join(f.seed, "npm-fails"), "");
        f.publish();
        await apply();
        const second = await started(first.build);

        assert.deepEqual([second.sha, second.lastUpdate.ok], [f.first, false], output());
        assert.match(second.lastUpdate.error, /npm ci failed \(exit 72\)/);
        assert.equal(second.launcherRestartRecommended, false);

        const manifest = JSON.parse(readFileSync(join(f.seed, "package.json"), "utf8"));

        git(f.seed, "rm", "-q", "npm-fails");
        writeFileSync(
            join(f.seed, "package.json"),
            JSON.stringify({ ...manifest, version: "99.0.0" }),
        );
        writeFileSync(join(f.seed, "bin", "new.js"), "");
        const target = f.publish();

        await apply();
        const third = await started(second.build);

        assert.deepEqual([third.sha, third.version, third.lastUpdate.ok], [target, "99.0.0", true]);
        assert.equal(third.launcherRestartRecommended, true);
        assert.equal(launcher.exitCode, null, "the same launcher ran all three servers");

        writeFileSync(join(f.seed, "npm-hangs"), "");
        f.publish();
        await apply();

        await until(() => existsSync(join(f.parent, "npm-runs")), "npm to run", 30_000);

        const before = output().length;

        launcher.kill("SIGTERM");
        assert.deepEqual(await exited, [0, null]);
        assert.equal(git(f.checkout, "rev-parse", "HEAD"), target);
        assert.ok(existsSync(join(f.checkout, "node_modules", "preact")));
        assert.match(output().slice(before), /interrupted \(Nadi is quitting\)[^]*Rolled back/);
        assert.doesNotMatch(output().slice(before), /Starting the server/);
    },
);

test("an updater that dies without reporting leaves Nadi stopped", unix, async (t) => {
    const f = await launch(t, "unknown");

    await f.started();
    await f.call("update/channel", "PUT", { channel: "main" });
    // It also makes update.json unreadable, so nothing says how the update ended.
    writeFileSync(join(f.seed, "npm-kills"), "");
    f.publish();
    await f.apply();

    await until(() => f.launcher.exitCode !== null, "the launcher to quit", 60_000);
    // Not a failure code: a service manager would start the broken checkout again.
    assert.deepEqual(await f.exited, [0, null], f.output());
    assert.match(f.output(), /without saying whether the checkout can run, so Nadi stays stopped/);
    assert.doesNotMatch(f.output(), /Starting the server/);
});

test("customBotAdvisory tracks installed release and hides on failed updates", unix, async (t) => {
    assert.equal(customBotAdvisoryFor("0.15.9"), undefined);
    const advisory = customBotAdvisoryFor("0.16.0");

    assert.equal(advisory?.id, "orchestration-unification-0.16");
    assert.match(advisory?.prompt ?? "", /Nadi v0\.16\.0[^]*Do not edit/);
    assert.equal(customBotAdvisoryFor("0.16.0", { ok: false }), undefined);
    const v17 = customBotAdvisoryFor("0.17.0");

    assert.equal(v17?.id, "setup-review-0.17");
    assert.match(v17?.prompt ?? "", /Reply in your owner's language[^]*Proactivity v2/);

    const checkout = join(root, "advisory-checkout");

    mkdirSync(checkout, { recursive: true });
    const { call, data } = await api(t, "advisory-api", { updateCheckout: checkout });

    assert.equal((await call("GET")).body.customBotAdvisory?.id, "setup-review-0.17");
    writeFileSync(
        join(data, "update.json"),
        JSON.stringify({
            lastUpdate: { ok: false, fromSha: "", toSha: "1".repeat(40), targetRef: "main" },
        }),
    );
    assert.equal((await call("GET")).body.customBotAdvisory, undefined);
});
