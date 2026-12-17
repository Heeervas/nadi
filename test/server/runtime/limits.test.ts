// The owner's limits (src/server/runtime/limits.ts): stored values that cannot be used read as defaults, writes are
// checked whole, compaction limits are clamped so compaction keeps working, and tools without output limits get the
// owner's.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { createRegistry, defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { withOutputLimits } from "../../../src/server/extension-runtime/output-limits.ts";
import { ConfigStore } from "../../../src/server/runtime/config.ts";
import { claimTtlFor, runGate } from "../../../src/server/access/gates.ts";
import {
    defaultLimit,
    type LimitKey,
    parseLimitChanges,
} from "../../../src/server/runtime/limits.ts";
import { payloadText } from "../../../src/server/triggers/hooks.ts";
import {
    COMPACTION_MARGIN,
    type CompactionLimits,
    compactionReader,
    policyFor,
} from "../../../src/server/sessions/lifecycle/compaction.ts";
import { fitTexts, windowChars } from "../../../src/server/runtime/window-fit.ts";

const dirs: string[] = [];

after(() => {
    for (const dir of dirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function storeWith(limits: unknown): ConfigStore {
    const dir = mkdtempSync(join(tmpdir(), "nadi-limits-"));

    dirs.push(dir);
    writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
            version: 1,
            ownerToken: "t",
            users: [],
            ...(limits === undefined ? {} : { limits }),
        }),
    );

    return new ConfigStore(dir);
}

test("stored limits that cannot be used read as defaults, and writes are checked whole", () => {
    // An old file without limits loads unchanged.
    const old = storeWith(undefined);

    assert.equal(old.limit("toolOutputMaxBytes"), 100 * 1024);
    assert.equal(old.limitSet("toolOutputMaxBytes"), false);
    assert.equal(JSON.parse(readFileSync(old.file, "utf8")).limits, undefined);

    const odd = storeWith({
        toolOutputMaxLines: 5, // below its minimum
        toolSearchMatches: "8", // not a number
        codemodeTimeoutSeconds: 90.5, // not whole
        compactionReserveTokens: 0, // automatic is a value of its own
        somethingNew: 7, // unknown: kept, unused
    });

    assert.equal(odd.limit("toolOutputMaxLines"), 4000);
    assert.equal(odd.limit("toolSearchMatches"), 2);
    assert.equal(odd.limit("codemodeTimeoutSeconds"), 180);
    assert.equal(odd.limitSet("compactionReserveTokens"), true);

    assert.throws(() => parseLimitChanges({ toolSearchMatches: 0 }), /from 1 to 20/);
    assert.throws(() => parseLimitChanges({ claudeCodeWindow: 100_000 }), /from 150000 to 1000000/);
    assert.throws(() => parseLimitChanges({ nope: 1 }), /Unknown limit/);
    assert.throws(() => parseLimitChanges([1]), /must be an object/);
    assert.deepEqual(parseLimitChanges({ claudeCodeWindow: 0 }), { claudeCodeWindow: 0 });
    assert.deepEqual(parseLimitChanges({ claudeCodeWindow: 500_000 }), {
        claudeCodeWindow: 500_000,
    });

    odd.setLimits(parseLimitChanges({ toolSearchMatches: 8, toolOutputMaxLines: null }));
    assert.equal(odd.limit("toolSearchMatches"), 8);
    assert.deepEqual(JSON.parse(readFileSync(odd.file, "utf8")).limits, {
        toolSearchMatches: 8,
        codemodeTimeoutSeconds: 90.5,
        compactionReserveTokens: 0,
        somethingNew: 7,
    });
});

const model = (id: string, contextWindow: number) => ({
    provider: "p",
    id,
    contextWindow,
    maxTokens: 32_768,
});

function policies(limits: CompactionLimits, pi: object = {}) {
    const models = [
        model("tiny", 32_000),
        model("small", 128_000),
        model("big", 1_000_000),
        model("unknown", 0),
    ];
    const read = compactionReader(
        SettingsManager.inMemory(pi),
        () => {},
        () => models,
        Date.now,
        () => limits,
    )();

    const at = (each: (typeof models)[number]) => ({
        ...policyFor(read, each),
        window: each.contextWindow,
    });

    return Object.fromEntries(models.map((each) => [each.id, at(each)])) as Record<
        "tiny" | "small" | "big" | "unknown",
        ReturnType<typeof at>
    >;
}

test("no stored compaction limit can stop compaction from working or make it loop", () => {
    const huge = { keepRecentTokens: 400_000 };
    // With Pi's own values too large as well: one model's, and the general ones.
    const piOverrides = { compaction: { modelOverrides: { "p/small": huge, "p/tiny": huge } } };
    const piGeneral = { compaction: { reserveTokens: 900_000, keepRecentTokens: 400_000 } };
    const extremes: [CompactionLimits, object][] = [
        [{ reserveTokens: 1_000_000 }, {}],
        [{ keepRecentTokens: 500_000 }, {}],
        [{ backgroundTokens: 1_000_000 }, {}],
        [{ reserveTokens: 1_000_000, keepRecentTokens: 500_000, backgroundTokens: 1_000_000 }, {}],
        [{ reserveTokens: 1_000_000 }, piOverrides],
        [{ keepRecentTokens: 500_000 }, piGeneral],
    ];

    for (const [limits, pi] of extremes) {
        for (const [id, policy] of Object.entries(policies(limits, pi))) {
            if (policy.window === 0) {
                continue;
            }

            const blocking = policy.window - policy.reserveTokens;
            const afterCompaction =
                policy.keepRecentTokens +
                Math.ceil(0.8 * policy.reserveTokens) +
                Math.min(COMPACTION_MARGIN, Math.floor(policy.window / 8));
            const where = `${id} with ${JSON.stringify([limits, pi])}`;

            assert.ok(policy.reserveTokens <= policy.window / 2, where);
            assert.ok(afterCompaction <= blocking - policy.backgroundTokens, where);
        }
    }

    // In bounds, the owner's values stand over Pi's own and the automatic ones; an unknown window keeps the defaults.
    const set = policies(
        { reserveTokens: 40_000, keepRecentTokens: 30_000, backgroundTokens: 50_000 },
        {
            compaction: {
                reserveTokens: 20_000,
                modelOverrides: { "p/big": { keepRecentTokens: 9_000 } },
            },
        },
    );

    assert.deepEqual(
        [set.big.reserveTokens, set.big.keepRecentTokens, set.big.backgroundTokens],
        [40_000, 30_000, 50_000],
    );
    assert.equal(set.unknown.reserveTokens, 20_000);
    assert.equal(set.unknown.keepRecentTokens, 20_000);
});

test("tools without output limits of their own get the owner's, read at each call", () => {
    let owner = { maxBytes: 100 * 1024, maxLines: 4000 };
    const bare = { name: "bare", outputLimits: undefined } as unknown as ToolRegistration;
    const tail = { name: "tail", outputLimits: { retain: "tail" } } as unknown as ToolRegistration;
    const own = {
        name: "own",
        outputLimits: { maxBytes: 10, maxLines: 1 },
    } as unknown as ToolRegistration;
    const registry = createRegistry();
    const extension = defineExtension({ name: "x", tools: [bare, tail, own] });

    registry.install(extension);

    const reader = withOutputLimits(registry, () => owner);
    const tools = new Map(
        reader
            .snapshot()
            .tools()
            .map(({ tool }) => [tool.name, tool]),
    );

    assert.deepEqual(tools.get("bare")?.outputLimits, { maxBytes: 102_400, maxLines: 4000 });
    owner = { maxBytes: 4096, maxLines: 100 };
    assert.deepEqual(tools.get("tail")?.outputLimits, {
        retain: "tail",
        maxBytes: 4096,
        maxLines: 100,
    });
    assert.equal(tools.get("own"), own);
    // The app's registry keeps what was installed.
    assert.equal(registry.snapshot().extension("x"), extension);
    assert.equal(reader.snapshot(), reader.snapshot());
});

test("small automatic policies fit, and a Pi model override is merged before clamping", () => {
    const automatic = policies({}).tiny;

    assert.ok(automatic.reserveTokens + automatic.keepRecentTokens < automatic.window);

    const limits = { backgroundTokens: 1_024 };
    const pi = {
        compaction: {
            reserveTokens: 900_000,
            modelOverrides: { "p/small": { reserveTokens: 16_384 } },
        },
    };

    assert.equal(policies(limits, pi).small.keepRecentTokens, 20_000);
});

test("the gate's derived bounds follow its limits, and a large state still reaches the script", async () => {
    // A webhook claim always outlasts the gate it covers.
    assert.equal(claimTtlFor(5_000), 60_000);
    assert.equal(claimTtlFor(3_600_000), 3_630_000);

    const dir = mkdtempSync(join(tmpdir(), "nadi-limit-gate-"));

    dirs.push(dir);
    mkdirSync(join(dir, "gates"), { mode: 0o700 });
    writeFileSync(
        join(dir, "gates", "echo"),
        `#!/usr/bin/env node
const { state } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify({ wake: true, context: String(state?.pad.length) }));`,
        { mode: 0o700 },
    );
    const run = (stateBytes: number) =>
        runGate({
            dataDir: dir,
            name: "echo",
            state: { pad: "a".repeat(stateBytes) },
            event: { kind: "schedule", name: "x", at: 1, payload: "p".repeat(100_000) },
        });
    const result = await run(200_000);

    assert.equal(result.outcome, "woke");
    assert.equal(result.outcome === "woke" && result.context, "200000");
});

test("text limits read the value in force where the text is cut", () => {
    const small = (key: LimitKey) => (key === "webhookPayloadChars" ? 20 : defaultLimit(key));
    const raw = "z".repeat(50_000);

    assert.ok(payloadText({ raw }, small).length < 100);
    assert.equal(payloadText({ raw }), raw);
});

test("additions to a request fit the receiving model's window; a large window leaves a full wake whole", () => {
    const wake = ["g".repeat(200_000), "p".repeat(100_000)];

    assert.deepEqual(fitTexts(wake, windowChars({ contextWindow: 200_000 })), wake);
    const max = windowChars({ contextWindow: 32_000 });
    const [gate, short] = fitTexts([`START${"g".repeat(200_000)}END`, "kept whole"], max);

    assert.equal(short, "kept whole");
    assert.ok(gate!.length + short!.length <= max);
    assert.match(gate!, /^START[\s\S]*Cut to fit this model's context window[\s\S]*END$/);
});
