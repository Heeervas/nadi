import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const noop = "() => {}";
const storeStub = `
const state = { me: { id: "owner", role: "owner" }, onboarding: {}, notices: [] };
export const dismiss = (id) => { state.notices = state.notices.filter((n) => n.id !== id); };
export const store = {
    get state() { return state; },
    set(fn) { Object.assign(state, typeof fn === "function" ? fn(state) : fn); },
    subscribe() { return () => {}; },
};
export const api = (...args) => globalThis.__onbApi(...args);
export const attempt = ${noop}, closeSettings = ${noop}, navigate = ${noop}, notify = ${noop}, restartServer = ${noop};
`;
const STUBS: Record<string, string> = {
    "preact/hooks": `export const useEffect = ${noop}, useRef = (v) => ({ current: v }), useState = (v) => [v, ${noop}];`,
    "../sessions/stream/store.js": storeStub,
    "../extensions/nadi.js":
        'export const mainBot = () => ({ id: "session", bot: { id: "main-bot" } });',
    "../shell/back.js": `export const useBack = ${noop};`,
    "../shell/ui.js": `export const composing = ${noop}, html = ${noop}, Icon = ${noop}, Loader = ${noop}, scrimPress = ${noop};`,
    "./reminder.js": "export const OmPlacementBanner = 0;",
    "./steps.js":
        "export const BackgroundCamofoxBar = 0, ErrorRetry = 0, modelSpecKey = 0, StepBrowser = 0, StepDone = 0, StepMemory = 0, StepModel = 0, StepOm = 0, StepPhone = 0, StepWhere = 0;",
};

registerHooks({
    resolve(specifier, context, next) {
        const stub = STUBS[specifier];
        const parent = context.parentURL ?? "";

        return stub &&
            (parent.endsWith("/web/onboarding/onboarding.js") ||
                parent.endsWith("/web/onboarding/state.js"))
            ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
            : next(specifier, context);
    },
});

const {
    advanceOnboarding,
    closeOnboardingDone,
    connectHistory,
    connectSkillFolders,
    emptyOnboarding,
    isReadOnlyStarter,
    saveOmPlacement,
    setOnboardingOmPlacement,
    setWorkPlacement,
    syncOnboarding,
    uniqueBrowserBots,
} = (await import(new URL("../../../web/onboarding/state.js", import.meta.url).href)) as {
    advanceOnboarding: (step: string, action: string) => Promise<Record<string, unknown>>;
    closeOnboardingDone: () => void;
    connectHistory: (candidates: object[]) => Promise<boolean>;
    connectSkillFolders: (candidates: object[]) => Promise<boolean>;
    emptyOnboarding: () => Record<string, unknown>;
    isReadOnlyStarter: (bot: { name?: string }) => boolean;
    saveOmPlacement: (placement: string) => Promise<Record<string, unknown>>;
    setOnboardingOmPlacement: (placement: Record<string, unknown> | null) => void;
    setWorkPlacement: (placement: string | null) => void;
    syncOnboarding: (opts?: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
    uniqueBrowserBots: (
        packs: { bots: { name: string; requiresBrowser?: boolean }[] }[],
    ) => string[];
};
const { store } = (await import(`data:text/javascript,${encodeURIComponent(storeStub)}`)) as {
    store: {
        state: {
            me: Record<string, unknown>;
            onboarding: Record<string, unknown>;
            notices: { id: number; level: string; message: string }[];
        };
    };
};

const {
    buildFunctionModelUpdates,
    isContinueBlocked,
    placementToSubmit,
    resolveInitialPlacement,
    resolveOnboardingThinking,
    resolveWorkerPlacement,
} = (await import(new URL("../../../web/onboarding/onboarding.js", import.meta.url).href)) as {
    buildFunctionModelUpdates: (args: Record<string, string>) => Record<string, unknown>[];
    isContinueBlocked: (args: Record<string, unknown>) => boolean;
    placementToSubmit: (args: {
        omPlacement: { current: string | null; pending: string | null; changeable: boolean };
        selected: string | null;
    }) => string | null;
    resolveInitialPlacement: (args: {
        dockerReady: boolean;
        omPlacement: { current: string | null; pending: string | null };
    }) => string | null;
    resolveOnboardingThinking: (
        model: { reasoning?: boolean; levels?: string[] } | undefined,
        preferred?: string,
    ) => string;
    resolveWorkerPlacement: (args: {
        workPlacement: string | null;
        dockerReady: boolean;
        omPlacement: { current: string | null; pending: string | null };
    }) => string;
};

test("resolveOnboardingThinking picks preferred supported level or medium default for reasoning models", () => {
    const reasoning = { reasoning: true, levels: ["low", "medium", "high"] };

    assert.equal(resolveOnboardingThinking(reasoning, "high"), "high");
    assert.equal(resolveOnboardingThinking(reasoning, "off"), "medium");
    assert.equal(resolveOnboardingThinking({ reasoning: false, levels: ["off"] }, "high"), "off");
});

test("buildFunctionModelUpdates configures title, compaction, and vision without classify", () => {
    const defaults = buildFunctionModelUpdates({
        defaultSpec: "openai/gpt-6.2-sol",
        titleModelSpec: "",
        compactionModelSpec: "",
        compactionThinking: "",
        visionModelSpec: "",
    });

    assert.deepEqual(defaults, [
        { titleModel: "openai/gpt-6.2-sol" },
        { compactionModel: null },
        { visionModel: null },
    ]);

    const custom = buildFunctionModelUpdates({
        defaultSpec: "openai/gpt-6.2-sol",
        titleModelSpec: "__off__",
        compactionModelSpec: "openai/gpt-6.1-terra",
        compactionThinking: "low",
        visionModelSpec: "openai/gpt-6.2-astra",
    });

    assert.deepEqual(custom, [
        { titleModel: null },
        { compactionModel: "openai/gpt-6.1-terra" },
        { compactionThinking: "low" },
        { visionModel: "openai/gpt-6.2-astra" },
    ]);
    assert.equal(
        custom.some((entry) => "classifyModel" in entry),
        false,
    );

    // The image model is sent only when it changed: a stale saved one never blocks setup.
    const image = (imageModelSpec: string, savedImageModel?: string) =>
        buildFunctionModelUpdates({
            defaultSpec: "openai/gpt-6.2-sol",
            titleModelSpec: "",
            compactionModelSpec: "",
            compactionThinking: "",
            visionModelSpec: "",
            imageModelSpec,
            ...(savedImageModel === undefined ? {} : { savedImageModel }),
        }).filter((entry) => "imageModel" in entry);

    assert.deepEqual(image("openai/gpt-image-2"), [{ imageModel: "openai/gpt-image-2" }]);
    assert.deepEqual(image("openai/gpt-image-2", "openai/gpt-image-2"), []);
    assert.deepEqual(image("", "openai/gpt-image-1"), [{ imageModel: null }]);
    assert.deepEqual(image(""), []);
});

test("isContinueBlocked blocks memory and where Continue until capabilities and an explicit choice load", () => {
    const base = {
        busy: null,
        savedState: { step: "memory" },
        usableModelsCount: 1,
        selectedModelKey: "m",
        omSessionId: 1,
    };

    assert.equal(isContinueBlocked({ ...base, stepId: "om", packs: null }), true);
    assert.equal(isContinueBlocked({ ...base, stepId: "om", packs: [] }), false);
    assert.equal(isContinueBlocked({ ...base, stepId: "memory", capabilities: null }), true);
    assert.equal(isContinueBlocked({ ...base, stepId: "memory", capabilities: {} }), false);
    assert.equal(isContinueBlocked({ ...base, stepId: "where", capabilities: null }), true);
    assert.equal(
        isContinueBlocked({
            ...base,
            stepId: "where",
            capabilities: { where: { linuxEngineReachable: false } },
            workPlacement: null,
        }),
        true,
    );
    assert.equal(
        isContinueBlocked({
            ...base,
            stepId: "where",
            capabilities: { where: { linuxEngineReachable: false } },
            workPlacement: "docker",
        }),
        true,
    );
    assert.equal(
        isContinueBlocked({
            ...base,
            stepId: "where",
            capabilities: { where: { linuxEngineReachable: false } },
            workPlacement: "host",
        }),
        false,
    );
});

test("placement helpers never assume Host without Docker or on Skip, and allow cancelling stale pending", () => {
    const dockerVirgin = { current: "docker", pending: null, changeable: true };

    assert.equal(
        resolveInitialPlacement({
            dockerReady: false,
            omPlacement: dockerVirgin,
        }),
        null,
    );
    assert.equal(
        resolveWorkerPlacement({
            workPlacement: null,
            dockerReady: false,
            omPlacement: dockerVirgin,
        }),
        "docker",
    );
    assert.equal(
        resolveWorkerPlacement({
            workPlacement: "host",
            dockerReady: false,
            omPlacement: { current: "docker", pending: "host" },
        }),
        "host",
    );
    assert.equal(
        resolveWorkerPlacement({
            workPlacement: "docker",
            dockerReady: false,
            omPlacement: { current: "host", pending: null },
        }),
        "docker",
    );
    assert.equal(
        placementToSubmit({
            omPlacement: { current: "docker", pending: "host", changeable: false },
            selected: "docker",
        }),
        "docker",
    );
    assert.equal(
        placementToSubmit({
            omPlacement: { current: "docker", pending: null, changeable: false },
            selected: "host",
        }),
        null,
    );
});

function withStorage(initial: Record<string, string> = {}) {
    const map = new Map(Object.entries(initial));
    const storage = {
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => map.set(key, String(value)),
        removeItem: (key: string) => map.delete(key),
    };

    Object.defineProperty(globalThis, "sessionStorage", {
        value: storage,
        configurable: true,
        writable: true,
    });

    return storage;
}

test("cancelling a pending Om move clears stale sessionStorage placement in both directions without erasing a used Om choice", async () => {
    const storage = withStorage({ "nadi.onboarding.placement": "host" });
    const g = globalThis as unknown as {
        __onbApi: (path: string, body?: unknown) => Promise<unknown>;
    };

    store.state.onboarding = emptyOnboarding();
    const unrelated = { id: 2, level: "error", message: "Session tools are turned off." };

    store.state.notices = [
        { id: 1, level: "error", message: "Om is waiting to move to Host at the next restart." },
        unrelated,
    ];
    g.__onbApi = async () => ({ current: "docker", changeable: true, pending: null });
    const cancelledHost = await saveOmPlacement("docker");

    assert.deepEqual(store.state.notices, [unrelated]);

    assert.equal(storage.getItem("nadi.onboarding.placement"), null);
    assert.equal(
        resolveWorkerPlacement({
            workPlacement: storage.getItem("nadi.onboarding.placement"),
            dockerReady: true,
            omPlacement: cancelledHost as { current: string | null; pending: string | null },
        }),
        "docker",
    );

    // Opposite direction: Host Om with pending Docker move cancelled via Keep Host.
    storage.setItem("nadi.onboarding.placement", "docker");
    g.__onbApi = async () => ({ current: "host", changeable: true, pending: null });
    const cancelledDocker = await saveOmPlacement("host");

    assert.equal(storage.getItem("nadi.onboarding.placement"), null);
    assert.equal(
        resolveWorkerPlacement({
            workPlacement: storage.getItem("nadi.onboarding.placement"),
            dockerReady: true,
            omPlacement: cancelledDocker as { current: string | null; pending: string | null },
        }),
        "host",
    );

    // Used Om (changeable: false): clearing a stale blocked Om move preserves an independent Host worker choice.
    storage.setItem("nadi.onboarding.placement", "host");
    g.__onbApi = async () => ({ current: "docker", changeable: false, pending: null });
    await saveOmPlacement("docker");
    assert.equal(storage.getItem("nadi.onboarding.placement"), "host");
});

test("syncOnboarding reads omPlacement from GET onboarding alone, clears stale pending, and never overwrites a newer cancel", async () => {
    withStorage();
    const calls: string[] = [];
    const g = globalThis as unknown as {
        __onbApi: (path: string, body?: unknown) => Promise<unknown>;
    };

    store.state.onboarding = emptyOnboarding();
    setOnboardingOmPlacement({ current: "docker", changeable: true, pending: "host" });

    g.__onbApi = async (path) => {
        calls.push(path);

        return { show: false, showReminder: true, state: null, omSessionId: 1, omModel: null };
    };

    await syncOnboarding({ autoOpen: false });
    assert.deepEqual(calls, ["onboarding"]);
    assert.equal(store.state.onboarding.omPlacement, null);

    // Late GET onboarding started before a cancellation must not restore the stale pending banner.
    let resolveLate!: (value: unknown) => void;

    g.__onbApi = (path) => {
        if (path === "onboarding") {
            return new Promise((resolve) => {
                resolveLate = resolve;
            });
        }

        return Promise.resolve({ current: "docker", changeable: true, pending: null });
    };

    const pendingSync = syncOnboarding({ autoOpen: false });

    await saveOmPlacement("docker");
    resolveLate({
        show: false,
        showReminder: true,
        state: null,
        omSessionId: 1,
        omModel: null,
        omPlacement: { current: "docker", changeable: true, pending: "host" },
    });
    await pendingSync;
    assert.equal(
        (store.state.onboarding.omPlacement as { pending: string | null } | null)?.pending ?? null,
        null,
    );
});

test("finishing the last step preserves worker placement for StepDone and clears it on Done close", async () => {
    const storage = withStorage();
    const g = globalThis as unknown as {
        __onbApi: (path: string, body?: unknown) => Promise<unknown>;
    };

    store.state.onboarding = emptyOnboarding();
    setWorkPlacement("host");
    assert.equal(storage.getItem("nadi.onboarding.placement"), "host");
    g.__onbApi = async () => ({
        show: false,
        showReminder: false,
        state: {
            step: "phone",
            done: ["model", "where", "om", "phone"],
            skipped: [],
            finished: true,
        },
        omSessionId: 1,
    });

    await advanceOnboarding("phone", "continue");
    assert.equal(storage.getItem("nadi.onboarding.placement"), null);
    assert.equal(store.state.onboarding.doneScreen, true);
    assert.equal(store.state.onboarding.workPlacement, "host");
    assert.equal(
        resolveWorkerPlacement({
            workPlacement: store.state.onboarding.workPlacement as string | null,
            dockerReady: true,
            omPlacement: { current: "docker", pending: null },
        }),
        "host",
    );

    closeOnboardingDone();
    assert.equal(store.state.onboarding.workPlacement, null);
});

test("starter pack helpers deduplicate shared browser bots and mark Scout/Reviewer read-only", () => {
    assert.deepEqual(
        uniqueBrowserBots([
            { bots: [{ name: "Scout" }, { name: "Researcher", requiresBrowser: true }] },
            { bots: [{ name: "Researcher", requiresBrowser: true }, { name: "Writer" }] },
        ]),
        ["Researcher"],
    );
    assert.equal(isReadOnlyStarter({ name: "Scout" }), true);
    assert.equal(isReadOnlyStarter({ name: "Reviewer" }), true);
    assert.equal(isReadOnlyStarter({ name: "Builder" }), false);
});

test("Memory connects only new selections, preserves verified grants and never grants a colliding ID", async () => {
    const candidate = {
        id: "pi",
        path: "/pi",
        harness: "pi-jsonl",
        checked: true,
        status: "ready",
    };
    const existing = { sourceId: "prior", pathDigest: "keep" };
    const sources = [
        { id: "prior", pathDigest: "keep" },
        { id: "changed", pathDigest: "new" },
        { id: "collision", path: "/other", pathDigest: "never" },
    ];
    const writes: unknown[] = [];
    let extensionEnabled = false;

    Object.assign(globalThis, {
        __onbApi: async (path: string, body?: typeof candidate, options?: { method: string }) => {
            if (path === "extensions/nadi-external-history.ts") {
                assert.deepEqual(body, { enabled: true });
                extensionEnabled = true;

                return {};
            }

            if (path === "external-history/sources") {
                if (!body) {
                    return { sources, extensionEnabled };
                }

                assert.ok(extensionEnabled);

                if (sources.some((s) => s.id === body.id)) {
                    throw Object.assign(new Error("duplicate"), { status: 409 });
                }

                const source = { ...body, mode: "live", pathDigest: "fresh" };

                sources.push(source);

                return { source };
            }

            assert.equal(path, "external-history/bots/main-bot/grants");

            if (body) {
                assert.equal(options?.method, "PUT");
                writes.push(body);

                return body;
            }

            return { grants: [existing, { sourceId: "changed", pathDigest: "stale" }] };
        },
    });
    assert.equal(
        await connectHistory([
            { ...candidate, checked: false },
            { ...candidate, alreadyConfigured: true },
            { ...candidate, status: "needs_snapshot" },
        ]),
        false,
    );
    assert.equal(extensionEnabled, false);
    assert.equal(await connectHistory([candidate, { ...candidate, id: "collision" }]), true);
    assert.equal(await connectHistory([candidate]), true);
    const expected = { grants: [existing, { sourceId: "pi", pathDigest: "fresh" }] };

    assert.deepEqual(writes, [expected, expected]);
});

test("Om step connects only checked non-builtin skill folders via PUT /api/skill-folders", async () => {
    const writes: unknown[] = [];

    Object.assign(globalThis, {
        __onbApi: async (path: string, body?: unknown, options?: { method?: string }) => {
            assert.equal(path, "skill-folders");

            if (options?.method === "PUT") {
                writes.push(body);

                return body;
            }

            return { revision: 3, folders: [{ path: "~/existing" }], limits: { max: 16 } };
        },
    });

    assert.equal(
        await connectSkillFolders([
            { path: "~/.agents/skills", builtin: true, alreadyConfigured: true, checked: true },
            { path: "~/.claude/skills", builtin: false, alreadyConfigured: true, checked: true },
            { path: "~/.codex/skills", builtin: false, alreadyConfigured: false, checked: false },
        ]),
        false,
    );
    assert.equal(writes.length, 0);

    assert.equal(
        await connectSkillFolders([
            { path: "~/.agents/skills", builtin: true, alreadyConfigured: true, checked: true },
            { path: "~/.hermes/skills", builtin: false, alreadyConfigured: false, checked: true },
        ]),
        true,
    );
    assert.deepEqual(writes, [{ revision: 3, folders: ["~/existing", "~/.hermes/skills"] }]);
});
