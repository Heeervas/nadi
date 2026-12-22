import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { posix } from "node:path";
import { parseArgs } from "node:util";
import { Minimatch } from "minimatch";
import { checkNodeVersion, checkTmpdir } from "../tmpdir-check.ts";
import { isPrivateCheckout } from "./private-checkout.ts";
import { coverageSummary } from "./test-classify.ts";

type Policy = {
    baseline: string[];
    critical: string[];
    full: string[];
    /** Tests of owner-only tooling: registered, but absent from the public export (required in the private checkout). */
    ownerOnly?: string[];
    groups: Record<string, { paths: string[]; tests: string[]; additive?: boolean }>;
};

const require = createRequire(import.meta.url);
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
const isTest = (path: string) => /^test\/(?:[^/]+\/)*[^/]+\.test\.ts$/.test(path);
const compile = (patterns: string[]) =>
    patterns.map((pattern) => new Minimatch(pattern, { dot: true }));

// A group covers indirect and browser journeys. Direct imports are additional evidence,
// never a substitute for a group or the full fallback. Scan only, don't execute tests.
function addImporters(
    tests: string[],
    changes: Map<string, string>,
    add: (files: string[], reason: string) => void,
) {
    const inputs = [...changes.keys()].filter((file) => /\.[cm]?[jt]s$/.test(file));
    const names = inputs.map((file) => posix.basename(file));

    if (!names.length) {
        return;
    }

    for (const test of tests) {
        const source = readFileSync(test, "utf8");

        if (!names.some((name) => source.includes(name))) {
            continue;
        }

        // Avoid loading the compiler for test-only, documentation and full runs.
        const ts: typeof import("typescript") = require("typescript");

        for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
            const path = posix.join(posix.dirname(test), fileName);

            if (fileName.startsWith(".") && changes.has(path)) {
                add([test], `import:${path}`);
            }
        }
    }
}

/** Compare the checkout to the given commit, including not-yet-staged additions. */
function changedPaths(base: string) {
    const commit = git("rev-parse", "--verify", "--end-of-options", `${base}^{commit}`).trim();
    // No renames: both the old (deleted) and the new (added) paths must count.
    const fields = git("diff", "--no-renames", "--name-status", "-z", commit, "--").split("\0");
    const changes = new Map<string, string>();

    for (let i = 0; i < fields.length - 1; i += 2) {
        changes.set(fields[i + 1]!, fields[i]!);
    }

    for (const path of git("ls-files", "--others", "--exclude-standard", "-z").split("\0")) {
        if (path) {
            changes.set(path, "A");
        }
    }

    return changes;
}

function inventory() {
    return readdirSync("test", { recursive: true, encoding: "utf8" })
        .map((name) => `test/${name}`)
        .filter(isTest)
        .sort();
}

function select(policy: Policy, changes: Map<string, string>, tests: string[]) {
    const reasons = new Map<string, Set<string>>();
    const full: string[] = [];

    const add = (files: string[], reason: string) => {
        for (const file of files) {
            const why = reasons.get(file) ?? new Set<string>();

            why.add(reason);
            reasons.set(file, why);
        }
    };

    add(policy.baseline, "baseline");
    add(policy.critical, "critical");

    const alwaysFull = compile(policy.full);
    const groups = Object.entries(policy.groups).map(([name, group]) => ({
        name,
        ...group,
        paths: compile(group.paths),
    }));

    for (const [path, status] of changes) {
        const affected = groups.filter((group) =>
            group.paths.some((pattern) => pattern.match(path)),
        );

        const mapped = affected.some((group) => group.additive !== true);

        if (alwaysFull.some((pattern) => pattern.match(path)) || (!mapped && !isTest(path))) {
            full.push(path);
        }

        for (const group of affected) {
            add(group.tests, `group:${group.name}`);
        }

        if (isTest(path) && status !== "D") {
            add([path], "changed-test");
        }
    }

    if (!full.length) {
        addImporters(tests, changes, add);
    }

    for (const path of full) {
        add(tests, `full:${path}`);
    }

    return { reasons, full: full.length > 0 };
}

function printSelection(
    reasons: Map<string, Set<string>>,
    changes: Map<string, string>,
    tests: string[],
    ownerOnly: string[],
) {
    const available = new Set(tests);
    const deleted = (file: string) => changes.get(file) === "D";

    for (const [file] of changes) {
        if (deleted(file) && isTest(file)) {
            console.log(`Deleted test (skipped): ${file}`);
        }
    }

    for (const file of reasons.keys()) {
        if (!available.has(file) && !deleted(file)) {
            if (ownerOnly.includes(file) && !isPrivateCheckout()) {
                console.log(`Owner-only test not in this tree (skipped): ${file}`);
                continue;
            }

            throw new Error(`Selected test not found: ${file}`);
        }
    }

    const files = tests.filter((file) => reasons.has(file) && !deleted(file));

    if (files.length === 0) {
        throw new Error("No tests selected");
    }

    for (const file of files) {
        console.log(`${file}\t${[...reasons.get(file)!].join(", ")}`);
    }

    return files;
}

function runTests(files: string[], full: boolean) {
    checkNodeVersion();
    checkTmpdir();
    const runner = full
        ? (process.env.NADI_FULL_SUITE ?? process.env.NOID_FULL_SUITE)
        : process.execPath;

    if (!runner) {
        throw new Error("Full suite required; set NADI_FULL_SUITE=./scripts/full-suite");
    }

    // Full runs must use the coordinator's machine-wide lock, never the scoped runner.
    const args = full ? [] : ["scripts/validation/run-tiered.mjs", "--", ...files];
    // Node's compile cache: each test file's process compiles the whole server again, about twice as fast with it.
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE ?? "/tmp/nadi-node-compile-cache",
    };

    if (full) {
        console.log(coverageSummary(files, "full"));
        env.NADI_FULL_COVERAGE_REPORTED = "1";
    }

    const result = spawnSync(runner, args, { stdio: "inherit", env });

    if (result.error) {
        throw result.error;
    }

    process.exitCode = result.status ?? 1;
}

const { values } = parseArgs({ options: { base: { type: "string" }, run: { type: "boolean" } } });

if (!values.base) {
    throw new Error("Usage: node scripts/validation/test-select.ts --base <rev> [--run]");
}

const changes = changedPaths(values.base);
const policy = JSON.parse(readFileSync(".agents/test-groups.json", "utf8")) as Policy;
const tests = inventory();
const { reasons, full } = select(policy, changes, tests);
const files = printSelection(reasons, changes, tests, policy.ownerOnly ?? []);

if (values.run) {
    console.log("[test-head]", git("rev-parse", "HEAD").trim());
    runTests(files, full);
}
