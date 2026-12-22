import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Minimatch } from "minimatch";
import { isPrivateCheckout } from "../../scripts/validation/private-checkout.ts";
import { testCommand } from "../../scripts/validation/run-tests.ts";
import { coverageSummary, isE2eFile } from "../../scripts/validation/test-classify.ts";

const script = fileURLToPath(new URL("../../scripts/validation/test-select.ts", import.meta.url));

test("every suite file is reachable from a group, baseline, or critical list", () => {
    const { baseline, critical, groups, ownerOnly } = JSON.parse(
        readFileSync(new URL("../../.agents/test-groups.json", import.meta.url), "utf8"),
    ) as {
        baseline: string[];
        critical: string[];
        ownerOnly: string[];
        groups: Record<string, { tests: string[]; additive?: boolean }>;
    };
    // Tests of owner-only tooling are registered but are not in the public export; the private checkout needs them all.
    const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
    const registered = new Set(
        [
            ...baseline,
            ...critical,
            ...Object.values(groups)
                .filter((group) => !group.additive)
                .flatMap((group) => group.tests),
        ].filter(
            (file) =>
                !ownerOnly.includes(file) ||
                isPrivateCheckout(repoRoot) ||
                existsSync(new URL(`../../${file}`, import.meta.url)),
        ),
    );
    const files = readdirSync(new URL("../", import.meta.url), {
        recursive: true,
        encoding: "utf8",
    })
        .filter((file) => file.endsWith(".test.ts"))
        .map((file) => `test/${file}`);

    assert.deepEqual([...registered].sort(), files.sort());
});

test("keep each source group focused; split new journeys by responsibility", () => {
    const { groups } = JSON.parse(read(".agents/test-groups.json")) as {
        groups: Record<string, { tests: string[] }>;
    };

    for (const [name, { tests }] of Object.entries(groups)) {
        const e2e = tests.filter(isE2eFile);

        assert.ok(
            tests.length > 0 && tests.length <= 18 && e2e.length <= 8,
            `${name}: ${tests.length} files, ${e2e.length} E2E; use 1–18 files, at most 8 E2E`,
        );
    }
});

test("the CLI selects both sides of a rename, adds new tests, and falls back on unknown or full-impact paths", (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "nadi-test-select-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

    const put = (file: string, text = "") => {
        const path = join(cwd, file);

        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
    };

    const select = () =>
        execFileSync(process.execPath, [script, "--base", "HEAD"], { cwd, encoding: "utf8" });

    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    git("init", "--template=");
    put(
        ".agents/test-groups.json",
        JSON.stringify({
            baseline: ["test/smoke.test.ts"],
            critical: ["test/boundary.test.ts"],
            full: ["package*.json"],
            groups: {
                web: { paths: ["web/**"], tests: ["test/web.test.ts", "test/old.test.ts"] },
                server: { paths: ["src/to.js"], tests: ["test/server.test.ts"] },
                "tool-group-coverage": {
                    paths: ["src/server/extensions/*.ts"],
                    tests: ["test/web.test.ts"],
                    additive: true,
                },
            },
        }),
    );
    put("web/from.js");
    put("src/.gitkeep");

    for (const name of ["smoke", "boundary", "web", "old", "server", "unrelated"]) {
        put(`test/${name}.test.ts`);
    }

    put("test/web.test.ts", 'import "../src/to.js";');
    git("add", ".");
    git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@localhost",
        "commit",
        "--no-gpg-sign",
        "-m",
        "base",
    );
    put("test/web.test.ts", "// edit");
    const testOnly = select();

    assert.match(testOnly, /^test\/web\.test\.ts\tchanged-test$/m);
    assert.doesNotMatch(testOnly, /old\.test|group:/);
    put("test/web.test.ts", 'import "../src/to.js";');
    put("src/to.js");
    assert.match(select(), /^test\/web\.test\.ts\timport:src\/to\.js$/m);
    rmSync(join(cwd, "src/to.js"));

    git("mv", "web/from.js", "src/to.js");
    rmSync(join(cwd, "test/old.test.ts"));
    put("test/new case.test.ts");
    const scoped = select();

    assert.match(scoped, /^test\/web\.test\.ts\tgroup:web, import:src\/to\.js$/m);
    assert.match(scoped, /^test\/server\.test\.ts\tgroup:server$/m);
    assert.match(scoped, /^test\/new case\.test\.ts\tchanged-test$/m);
    assert.match(scoped, /^test\/smoke\.test\.ts\tbaseline$/m);
    assert.match(scoped, /^test\/boundary\.test\.ts\tcritical$/m);
    assert.match(scoped, /^Deleted test \(skipped\): test\/old\.test\.ts$/m);
    assert.doesNotMatch(scoped, /^test\/(?:old|unrelated)\.test\.ts/m);
    put("package.json", "{}");
    assert.match(select(), /^test\/unrelated\.test\.ts\tfull:package\.json$/m);
    rmSync(join(cwd, "package.json"));
    put("src/server/extensions/hypothetical.ts");
    const fallback = select();

    assert.match(
        fallback,
        /^test\/unrelated\.test\.ts\tfull:src\/server\/extensions\/hypothetical\.ts$/m,
    );
    assert.match(fallback, /^test\/web\.test\.ts\t.*group:tool-group-coverage/m);
});

test("a missing owner-only test is skipped only in the public export, never in the private checkout", (t) => {
    const fixture = (privateCheckout: boolean, present: boolean) => {
        const cwd = mkdtempSync(join(tmpdir(), "nadi-owner-only-"));

        const put = (file: string, text = "") => {
            mkdirSync(dirname(join(cwd, file)), { recursive: true });
            writeFileSync(join(cwd, file), text);
        };

        t.after(() => rmSync(cwd, { recursive: true, force: true }));
        put(
            ".agents/test-groups.json",
            JSON.stringify({
                baseline: ["test/smoke.test.ts", "test/owner.test.ts"],
                critical: [],
                full: [],
                ownerOnly: ["test/owner.test.ts"],
                groups: {},
            }),
        );
        put("test/smoke.test.ts");

        if (present) {
            put("test/owner.test.ts");
        }

        if (privateCheckout) {
            put("wheelsdown.toml");
        }

        execFileSync("git", ["init", "-q", "--template="], { cwd });
        execFileSync("git", ["add", "."], { cwd });
        execFileSync(
            "git",
            ["-c", "user.name=F", "-c", "user.email=f@localhost", "commit", "-qm", "base"],
            { cwd },
        );

        return spawnSync(process.execPath, [script, "--base", "HEAD"], { cwd, encoding: "utf8" });
    };

    const exported = fixture(false, false);
    const deleted = fixture(true, false);
    const kept = fixture(true, true);

    assert.equal(exported.status, 0, exported.stderr);
    assert.match(
        exported.stdout,
        /^Owner-only test not in this tree \(skipped\): test\/owner\.test\.ts$/m,
    );
    assert.notEqual(deleted.status, 0);
    assert.match(deleted.stderr, /Selected test not found: test\/owner\.test\.ts/);
    assert.equal(kept.status, 0, kept.stderr);
    assert.match(kept.stdout, /^test\/owner\.test\.ts\tbaseline$/m);
});

test("real test-groups policy closes the four A1 blind spots without triggering full or leaking into unrelated files", (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "nadi-test-select-a1-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

    const put = (file: string, text = "") => {
        mkdirSync(dirname(join(cwd, file)), { recursive: true });
        writeFileSync(join(cwd, file), text);
    };

    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    git("init", "--template=");
    put(".agents/test-groups.json", read(".agents/test-groups.json"));
    repoFiles().forEach((f) => f.startsWith("test/") && f.endsWith(".test.ts") && put(f));

    const groups: Array<[string[], string, string]> = [
        [
            ["src/server/nadi/tools/tool-policy.ts"],
            "test/server/sessions/runs/nadi-session-history.test.ts",
            "group:session-tools",
        ],
        [
            ["src/server/models/providers/endpoint-catalog.ts"],
            "test/server/models/functions/classify.test.ts",
            "group:function-models",
        ],
        [
            ["group-sheets", "groups", "bot-model"].map((f) => `web/bots/settings/${f}.js`),
            "test/e2e/sessions/fast-selector-ui.test.ts",
            "group:fast-selector-ui",
        ],
        [
            ["web/sessions/tabs/tabs.js"],
            "test/e2e/bots/nadi-samskara-ui.test.ts",
            "group:mobile-chat-tabs",
        ],
    ];
    const controls: Array<[string, string]> = [
        ["docs/product/routines.md", "test/server/extension-runtime/docs-examples.test.ts"],
        ["web/sessions/settings/artifact-target.js", "test/web/sessions/artifact-target.test.ts"],
    ];

    for (const source of [...groups.flatMap(([s]) => s), ...controls.map(([s]) => s)]) {
        put(source, "// base\n");
    }

    git("add", ".");
    git("-c", "user.name=F", "-c", "user.email=t@l", "commit", "--no-gpg-sign", "-m", "base");

    const selectFor = (source: string) => {
        put(source, "// changed\n");

        try {
            const out = execFileSync(process.execPath, [script, "--base", "HEAD"], {
                cwd,
                encoding: "utf8",
            });

            assert.doesNotMatch(out, /\tfull:/, `${source} must stay scoped`);
            const rows = out.trim().split("\n");

            return new Map(rows.map((line) => line.split("\t") as [string, string]));
        } finally {
            git("checkout", "--", source);
        }
    };

    for (const [sources, expectedTest, expectedGroup] of groups) {
        for (const source of sources) {
            assert.ok(selectFor(source).get(expectedTest)?.includes(expectedGroup), source);
        }
    }

    const targets = groups.map(([, testFile]) => testFile);

    for (const [source, ownTest] of controls) {
        const picked = selectFor(source);
        const leaked = targets.filter((target) => picked.has(target));

        assert.ok(picked.has(ownTest), `${source} selects ${ownTest}`);
        assert.deepEqual(leaked, [], `${source} must not select A1 targets`);
    }
});

test("coverage distinguishes E2E from heavy files and reports browser and Docker availability", () => {
    const files = ["test/e2e/ui.test.ts", "test/server/engine.docker.test.ts", "light.test.ts"];
    const missing = coverageSummary(files, "scoped", { NADI_BROWSER_PATH: "/nonexistent" });
    const enabled = coverageSummary(files, "full", {
        NADI_BROWSER_PATH: process.execPath,
        NADI_TEST_DOCKER: "docker",
    });

    assert.match(missing, /mode=scoped selected=3 e2e=1 heavy=2 docker=1/);
    assert.ok(missing.includes("browser=UNVERIFIED(no-chromium)"));
    assert.ok(missing.includes("docker=UNVERIFIED(opt-in-unset)"));
    assert.match(enabled, /browser=chromium docker=enabled/);
});

test("tiered runner starts the larger file first and returns its failure", (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "nadi-order-"));
    const runner = fileURLToPath(
        new URL("../../scripts/validation/run-tiered.mjs", import.meta.url),
    );
    const env: NodeJS.ProcessEnv = { ...process.env, NADI_TEST_CONCURRENCY: "1" };

    delete env.NODE_TEST_CONTEXT;
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q", "--template="], { cwd });
    const log = 'require("node:fs").appendFileSync("order", __filename.slice(-5));';

    writeFileSync(join(cwd, "a.cjs"), log);
    writeFileSync(join(cwd, "z.cjs"), log + 'throw Error("intentional failure");');
    const result = spawnSync(process.execPath, [runner, "--", "a.cjs", "z.cjs"], {
        cwd,
        env,
        encoding: "utf8",
    });

    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /^\[test-coverage\] mode=scoped selected=2/);
    assert.match(result.stdout, /intentional failure/);
    assert.equal(readFileSync(join(cwd, "order"), "utf8"), "z.cjsa.cjs");
});

const repo = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string) => readFileSync(join(repo, path), "utf8");
// Tracked and new files, without ignored ones; a deleted but unstaged file is skipped.
const repoFiles = () =>
    execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
        cwd: repo,
        encoding: "utf8",
    })
        .split("\n")
        .filter((path) => path && existsSync(join(repo, path)));

test("every built-in extension starts with its description comment", () => {
    const missing = repoFiles().filter(
        (path) =>
            /^src\/server\/extensions\/[^/]+\.ts$/.test(path) && !read(path).startsWith("/**"),
    );

    assert.deepEqual(missing, []);
});

test("every source file has a test group, and every Python test a Node wrapper", () => {
    const { full, groups } = JSON.parse(read(".agents/test-groups.json")) as {
        full: string[];
        groups: Record<string, { paths: string[]; tests: string[]; additive?: boolean }>;
    };
    const patterns = [
        ...full,
        ...Object.values(groups)
            .filter((group) => !group.additive)
            .flatMap((group) => [...group.paths, ...group.tests]),
    ].map((pattern) => new Minimatch(pattern, { dot: true }));
    const files = repoFiles();
    const unmapped = files.filter(
        (path) =>
            /^(src|web|scripts|contrib)\//.test(path) &&
            !patterns.some((pattern) => pattern.match(path)),
    );
    const wrappers = files.filter((path) => /^test\/.*\.test\.ts$/.test(path)).map(read);
    const unwrapped = files.filter((path) => {
        const name = /^(?:scripts|contrib)\/(?:.*\/)?(test_[^/]+\.py|[^/]+_test\.py)$/.exec(
            path,
        )?.[1];

        return name !== undefined && !wrappers.some((text) => text.includes(name));
    });

    assert.deepEqual({ unmapped, unwrapped }, { unmapped: [], unwrapped: [] });
});

test("file names cited by the maintaining docs exist", () => {
    // Files Nadi or Pi write at run time.
    const runtime = new Set([
        ".gallery.json",
        ".pi/settings.json",
        "config.json",
        "launcher.json",
        "push.json",
        "serve-mount.json",
    ]);
    const files = repoFiles();
    const missing: string[] = [];

    for (const doc of ["docs/maintaining/map.md", "docs/maintaining/architecture.md"]) {
        for (const [, name] of read(doc).matchAll(
            /`((?:[\w.-]+\/)*[\w.-]+\.(?:ts|js|mjs|css|json|sh|py))`/g,
        )) {
            if (!runtime.has(name!) && !files.some((path) => `/${path}`.endsWith(`/${name}`))) {
                missing.push(`${doc}: ${name}`);
            }
        }
    }

    assert.deepEqual(missing, []);
});

test("npm test goes through the full-suite wrapper where it can, and caps files elsewhere", () => {
    const linux = testCommand({ PATH: "/usr/bin" }, ["--x"], () => true);
    const ci = testCommand({ PATH: "/usr/bin", CI: "true" }, [], () => true);
    const bare = testCommand({ PATH: "/usr/bin" }, [], () => false);

    assert.deepEqual(linux, ["./scripts/full-suite", "--x"]);
    assert.equal(ci[2], "--test-concurrency=4");
    assert.deepEqual(bare, ci);
});
