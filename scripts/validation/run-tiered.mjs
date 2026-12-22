// Tiered concurrent test runner: runs Chrome/heavy E2E files (bounded concurrency) alongside pure-Node
// server/web/validation files (higher concurrency), both ordered longest-first to shrink tail latency.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { globSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { fixtureTmpdir } from "../tmpdir-check.ts";
import { coverageSummary, isHeavyFile } from "./test-classify.ts";

process.env.TMPDIR = fixtureTmpdir();
const ordered = fileURLToPath(new URL("./run-ordered.mjs", import.meta.url));

const SLOW_FIRST = [
    "test/server/runtime/launcher-update.test.ts",
    "test/e2e/tools/nadi-tool-groups-ui.test.ts",
    "test/server/runtime/launcher-recovery.test.ts",
    "test/server/tools/nadi-tool-policy.test.ts",
    "test/server/extension-runtime/antigravity.test.ts",
    "test/server/bots/coordination/nadi-delegations.test.ts",
    "test/e2e/shell/mobile-ui.test.ts",
    "test/e2e/sessions/session-cache-ui.test.ts",
    "test/e2e/subagents/subagents-ui.test.ts",
    "test/e2e/shell/launcher-ui.test.ts",
    "test/e2e/workspace/nadi-routines-ui.test.ts",
    "test/server/browser/browser.test.ts",
    "test/e2e/bots/nadi-bot-sidebar.test.ts",
    "test/e2e/bots/nadi-chat-ui.test.ts",
    "test/e2e/bots/nadi-grp2-rich-ui.test.ts",
    "test/e2e/bots/nadi-samskara-ui.test.ts",
    "test/server/extension-runtime/nadi-evals.test.ts",
    "test/server/bots/coordination/nadi-profile-sessions.test.ts",
    "test/e2e/sessions/event-stream-ui.test.ts",
    "test/e2e/shell/voice-draft-ui.test.ts",
];
const SLOW_RANK = new Map(SLOW_FIRST.map((file, index) => [file, index]));

function parseArgs(argv) {
    const flags = [];
    const files = [];
    let afterSeparator = false;

    for (const arg of argv) {
        if (!afterSeparator && arg === "--") {
            afterSeparator = true;
            continue;
        }

        if (!afterSeparator && arg.startsWith("-")) {
            flags.push(arg);
        } else {
            files.push(arg);
        }
    }

    return { flags, files };
}

function sortLongestFirst(files) {
    const sizes = new Map(
        files.map((file) => {
            try {
                return [file, statSync(file).size];
            } catch {
                return [file, 0];
            }
        }),
    );

    return [...files].sort((a, b) => {
        const rankA = SLOW_RANK.get(a) ?? Number.MAX_SAFE_INTEGER;
        const rankB = SLOW_RANK.get(b) ?? Number.MAX_SAFE_INTEGER;

        if (rankA !== rankB) {
            return rankA - rankB;
        }

        const sizeDiff = (sizes.get(b) ?? 0) - (sizes.get(a) ?? 0);

        return sizeDiff !== 0 ? sizeDiff : a.localeCompare(b);
    });
}

async function runPool(files, concurrency, flags, buffered) {
    if (files.length === 0) {
        return { code: 0, output: "" };
    }

    // Keep native flag semantics for custom reporters, filters, coverage and globs.
    const cli = flags.length || files.some((file) => file.includes("*"));
    const args = cli
        ? [
              "--test",
              `--test-concurrency=${concurrency}`,
              "--test-timeout=120000",
              ...flags,
              ...files,
          ]
        : [ordered, String(concurrency), ...files];
    const child = spawn(process.execPath, args, {
        stdio: buffered ? ["ignore", "pipe", "inherit"] : "inherit",
        env: process.env,
    });
    const chunks = [];

    if (buffered) {
        child.stdout.on("data", (chunk) => chunks.push(chunk));
    }

    const [code] = await once(child, "close");

    return {
        code: code ?? 1,
        output: buffered ? Buffer.concat(chunks).toString("utf8") : "",
    };
}

const { flags, files: inputFiles } = parseArgs(process.argv.slice(2));
const rawFiles = inputFiles.length > 0 ? inputFiles : globSync("test/**/*.test.ts").sort();
const files = sortLongestFirst([...new Set(rawFiles)]);
const explicitConcurrency =
    process.env.NADI_TEST_CONCURRENCY || process.env.NOID_TEST_CONCURRENCY || "";
const singlePool =
    explicitConcurrency !== "" ||
    flags.some(
        (flag) => flag.startsWith("--test-concurrency") || flag === "--experimental-test-coverage",
    );

const { heavy = [], light = [] } = Object.groupBy(files, (file) =>
    isHeavyFile(file) ? "heavy" : "light",
);

// The selector reports full runs itself, including when a custom locked runner is used.
if (process.env.NADI_FULL_COVERAGE_REPORTED !== "1") {
    const mode = inputFiles.length ? "scoped" : "full";
    // Expand globs for counts only; leave native runner arguments and pool routing intact.
    const summary = files.some((file) => file.includes("*"))
        ? coverageSummary(globSync(files), mode)
        : coverageSummary(files, mode, process.env, heavy.length);

    console.log(summary);
}

delete process.env.NADI_FULL_COVERAGE_REPORTED;

if (singlePool || files.length <= 4) {
    const concurrency = explicitConcurrency || "4";
    const { code } = await runPool(files, concurrency, flags, false);

    process.exitCode = code;
} else {
    const cpus = Math.max(4, availableParallelism());
    // Cap combined workers near physical cores (~cpus/2 + 1) so heavy Chrome E2E tests and light Node
    // suites overlap cleanly without CPU-starving short timing assertions.
    const budget = Math.min(8, Math.max(4, Math.floor(cpus / 2) + 1));
    const heavyConc = Math.min(3, Math.max(2, Math.floor(budget / 2)));
    const lightConc = Math.max(2, budget - heavyConc);

    if (heavy.length === 0) {
        const { code } = await runPool(
            light,
            Math.min(6, Math.max(4, Math.floor(cpus / 2))),
            flags,
            false,
        );

        process.exitCode = code;
    } else if (light.length === 0) {
        const { code } = await runPool(heavy, Math.min(4, cpus), flags, false);

        process.exitCode = code;
    } else {
        const [heavyRes, lightRes] = await Promise.all([
            runPool(heavy, heavyConc, flags, false),
            runPool(light, lightConc, flags, true),
        ]);

        if (lightRes.output) {
            process.stdout.write(lightRes.output);
        }

        process.exitCode = heavyRes.code !== 0 ? heavyRes.code : lightRes.code;
    }
}
