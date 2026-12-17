// Antigravity: OFF_BY_DEFAULT, direct-owner private Host turn only, owner-only Settings/Models routes,
// strict resume binding to this Nadi conversation, owner-only approval card + post-approval recheck,
// Codemode refusal, and fake `agy` execution (NEVER runs real `agy` or reads `~/.agy_*`).
import {
    type App,
    cleanUp,
    context,
    home,
    lastText,
    loadTools,
    modelTexts,
    newSession,
    openApp,
    owner,
    quickTimers,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    AgentDoc,
    type ConversationId,
    LiveDoc,
    type SubmissionId,
} from "@earendil-works/pi-durable";
import type { User } from "../../../src/server/runtime/config.ts";
import { BackgroundDoc, SessionsDoc } from "../../../src/server/storage/docs.ts";
import {
    agyCommand,
    autoCompactValue,
    conversationIdFromStreamJson,
    DEFAULT_ANTIGRAVITY_SETTINGS,
    fileDiff,
    findAgy,
    formatAgyParsed,
    installWorker,
    isOrchestratorModel,
    modelHasBakedEffort,
    parseAgyAgents,
    parseAgyModels,
    parseAgyStream,
    secretKinds,
    shellQuote,
    summarizeAgyEnd,
} from "../../../src/server/extensions/antigravity.ts";
import { approvalView } from "../../../src/server/extension-runtime/host.ts";
import {
    ownsRun,
    resolveResumeTarget,
    keptFileFor,
    authorizeLaunch,
    DEFAULT_DELEGATED_AUTO,
    rememberCandidate,
} from "../../../src/server/extensions/antigravity/launch-auth.ts";
import { GroupsDoc } from "../../../src/server/nadi/bots/coordination/groups.ts";
import { DelegationsDoc } from "../../../src/server/nadi/bots/coordination/delegations.ts";
import { createHandler } from "../../../src/server/http.ts";
import { COMPUTER_HOME } from "../../../src/server/nadi/computer/computer.ts";
import { ownRequest, requestFor } from "../../../src/server/sessions/submissions/requests.ts";
import { Browsers } from "../../../src/server/browser.ts";
import { findBrowser } from "../../../src/server/browser/discovery.ts";

const skip = existsSync("/proc/self/stat") ? false : "no /proc on this machine";

quickTimers({ "background.ts": [2_000], "subagents.ts": [2_000] }, 100);

/** Pi calls antigravity (`ag <json>`), background (`bg <json>`), team (`sa <json>`), codemode (`cm <code>`), or tool_search (`ts <query>`). */
const route: FauxResponseStep = async (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool said: ${text}`)]);
    }

    const bg = /^(?:\[from: [^\]]+\] )?bg (\{.*\})$/s.exec(text)?.[1];

    if (bg !== undefined) {
        return fauxAssistantMessage([fauxToolCall("background", JSON.parse(bg))], {
            stopReason: "toolUse",
        });
    }

    const sa = /^(?:\[from: [^\]]+\] )?sa (\{.*\})$/s.exec(text)?.[1];

    if (sa !== undefined) {
        return fauxAssistantMessage([fauxToolCall("team", JSON.parse(sa))], {
            stopReason: "toolUse",
        });
    }

    // Real wake completion hook for provenance tests: call antigravity list when a wake report carries this token.
    if (
        (text.includes("[background]") || text.includes("[subagent ")) &&
        text.includes("AGY_AFTER_WAKE")
    ) {
        return fauxAssistantMessage([fauxToolCall("antigravity", { action: "list" })], {
            stopReason: "toolUse",
        });
    }

    const cm = /^(?:\[from: [^\]]+\] )?cm (.+)$/s.exec(text)?.[1];

    if (cm !== undefined) {
        return fauxAssistantMessage([fauxToolCall("codemode", { code: cm })], {
            stopReason: "toolUse",
        });
    }

    const ts = /^(?:\[from: [^\]]+\] )?ts (.+)$/s.exec(text)?.[1];

    if (ts !== undefined) {
        return fauxAssistantMessage([fauxToolCall("tool_search", { query: ts })], {
            stopReason: "toolUse",
        });
    }

    const delegated =
        /^(?:\[from: [^\]]+\] )?delegate-ag (\{.*\})$/s.exec(text)?.[1] ??
        /<bot-message kind=delegated-task>\ndelegate-ag ([^\n]+)/.exec(text)?.[1];

    if (delegated) {
        return fauxAssistantMessage([fauxToolCall("bot_delegate", JSON.parse(delegated))], {
            stopReason: "toolUse",
        });
    }

    if (/Answer this message of the owner's for the group: “@GroupBuilder AGY SEARCH”/.test(text)) {
        return fauxAssistantMessage([fauxToolCall("tool_search", { query: "antigravity" })], {
            stopReason: "toolUse",
        });
    }

    const group =
        /Answer this message of the owner's for the group: “@[^ ]+ (AGY GROUP (\{.*\}))”/.exec(
            text,
        );
    const handoff = /<bot-message kind=delegated-task>\nAGY HANDOFF (\[.*\])/.exec(text);
    const launch = group?.[2] ? [JSON.parse(group[2])] : handoff?.[1] ? JSON.parse(handoff[1]) : [];

    if (launch.length) {
        return fauxAssistantMessage(
            launch.map((args: Parameters<typeof fauxToolCall>[1]) =>
                fauxToolCall("antigravity", args),
            ),
            { stopReason: "toolUse" },
        );
    }

    const args = /^(?:\[from: [^\]]+\] )?ag (\{.*\})$/s.exec(text)?.[1];
    const fenced = /<outside-data[^>]*>\s*ag (\{.*\})\s*<\/outside-data>/s.exec(text)?.[1];
    const matched = args ?? fenced;

    if (matched !== undefined) {
        return fauxAssistantMessage([fauxToolCall("antigravity", JSON.parse(matched))], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText(`echo: ${text.slice(0, 2000)}`)]);
};

const fakeDir = mkdtempSync(join(tmpdir(), "nadi-agy-fake-"));
const fake = join(fakeDir, "agy");
const argvFile = join(fakeDir, "argv");
const stdinFile = join(fakeDir, "stdin");
const cwdFile = join(fakeDir, "cwd");
const envFile = join(fakeDir, "env");
const modelsEnvFile = join(fakeDir, "models-env");
const modelsCountFile = join(fakeDir, "models-count");
const modelsFailFile = join(fakeDir, "models-fail");
const convCountFile = join(fakeDir, "conv-count");
const inboxEnvFile = join(fakeDir, "inbox-env");

/** Disposable fake `agy` script under `/tmp` (NEVER calls real `agy` or reads `~/.agy_*`). */
function writeFake(): void {
    writeFileSync(
        fake,
        [
            "#!/bin/sh",
            'if [ "$1" = "models" ]; then',
            `  printf 'SECRET=%s|PATH=%s\\n' "$TEST_SERVICE_SECRET" "$PATH" > ${shellQuote(modelsEnvFile)}`,
            `  count=0; [ -f ${shellQuote(modelsCountFile)} ] && count=$(cat ${shellQuote(modelsCountFile)})`,
            `  count=$((count + 1)); printf '%s' "$count" > ${shellQuote(modelsCountFile)}`,
            `  if [ -f ${shellQuote(modelsFailFile)} ]; then echo "authentication required" >&2; exit 1; fi`,
            `  printf '\\r⠋ Fetching available models...\\rgemini-4-neon-high             Gemini 4 Neon (High)\\n'`,
            `  printf 'gemini-pro-orchestrator-neon   Orchestrator (Neon)\\n'`,
            `  printf 'claude-opus-5-5-high           Claude Opus 5.5 (High)\\n'`,
            "  exit 0",
            "fi",
            'if [ "$1" = "agents" ]; then',
            `  printf 'pi-worker\\tDelegated worker agent\\n'`,
            `  printf 'reviewer  Code review agent\\n'`,
            "  exit 0",
            "fi",
            `printf '%s\\0' "$@" > ${shellQuote(argvFile)}`,
            `cat > ${shellQuote(stdinFile)}`,
            `pwd > ${shellQuote(cwdFile)}`,
            `printf 'SECRET=%s|PATH=%s\\n' "$TEST_SERVICE_SECRET" "$PATH" > ${shellQuote(envFile)}`,
            `printf '%s' "$PI_POCKET_AGY_INBOX" > ${shellQuote(inboxEnvFile)}`,
            `conv=; agent=; prev=; for a in "$@"; do [ "$prev" = "--conversation" ] && conv=$a; [ "$prev" = "--agent" ] && agent=$a; prev=$a; done`,
            `if [ -z "$conv" ]; then n=0; [ -f ${shellQuote(convCountFile)} ] && n=$(cat ${shellQuote(convCountFile)}); n=$((n + 1)); printf '%s' "$n" > ${shellQuote(convCountFile)}; conv=$(printf '00000000-0000-4000-8000-%012d' "$n"); fi`,
            'case "$*" in',
            "  *STRUCTURED*)",
            `    printf '{"event":"init","conversation_id":"%s","init":{"model":"gemini-4-neon-high","agent":"%s","permission_mode":"plan"}}\\n' "$conv" "$agent"`,
            `    printf '{"event":"step_update","conversation_id":"%s","step_update":{"step_index":1,"step_type":"tool","state":"DONE","tool_info":{"name":"read_file","parameters":{"Path":"src/app.ts"}}}}\\n' "$conv"`,
            `    printf '{"event":"result","conversation_id":"%s","result":{"conversation_id":"%s","status":"SUCCESS","response":"structured done </antigravity-response>","num_turns":1,"usage":{"input_tokens":100,"output_tokens":20,"thinking_tokens":10,"cache_read_tokens":50,"total_tokens":130}}}\\n' "$conv" "$conv"`,
            "    ;;",
            "  *)",
            `    printf '{"type":"init","conversation_id":"%s"}\\n' "$conv"`,
            `    echo '{"type":"system","subtype":"init"}'`,
            `    echo '{"type":"assistant","message":{"content":[{"type":"text","text":"fake antigravity done"}]}}'`,
            `    echo '{"type":"result","result":"fake result"}'`,
            "    ;;",
            "esac",
            'case "$*" in *WAIT*) exec sleep 300;; esac',
            "",
        ].join("\n"),
    );
    chmodSync(fake, 0o755);
}

const argv = () => readFileSync(argvFile, "utf8").split("\0").slice(0, -1);

let app: App;
let server: Server;
let baseUrl: string;
const sessions = new Set<ConversationId>();

before(async () => {
    writeFake();
    app = await openApp(scriptedModel(route), mkdtempSync(join(root, "agy-suite-")), undefined, {
        mainBot: true,
    });
    app.background.timing = { look: 50, grace: 400, starting: 300, sweep: 60_000 };
    server = createServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            localOwner: false,
            restart: () => {},
        }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
    for (const id of sessions) {
        for (const item of await app.background.list(id).catch(() => [])) {
            if (item.status === "running" || item.status === "starting") {
                await app.background.stop(id, item.id).catch(() => undefined);
            }
        }
    }

    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await app?.close();
    rmSync(fakeDir, { recursive: true, force: true });
    cleanUp();
});

async function cookieFor(token: string): Promise<string> {
    const response = await fetch(`${baseUrl}/login?token=${encodeURIComponent(token)}`, {
        redirect: "manual",
    });
    const setCookie = response.headers.get("set-cookie") ?? "";

    return setCookie.split(";")[0] ?? "";
}

async function apiSettings(
    method: "GET" | "PUT" | "PATCH",
    token = app.config.ownerToken,
    body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
    const response = await fetch(`${baseUrl}/api/x/antigravity/settings`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            "X-Pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;

    return { status: response.status, data };
}

async function setSettings(patch: Record<string, unknown>): Promise<void> {
    const res = await apiSettings("PUT", app.config.ownerToken, patch);

    assert.equal(res.status, 200, JSON.stringify(res.data));
}

async function session(): Promise<ConversationId> {
    const id = await newSession(app);

    await loadTools(app, id, "antigravity");
    sessions.add(id);

    return id;
}

async function sayAs(id: ConversationId, text: string, by: User = owner(app)): Promise<void> {
    const { submissionId } = await app.commands.submit(id, by, {
        text,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
}

async function admitWithRequestId(
    id: ConversationId,
    text: string,
    requestId: string,
): Promise<void> {
    const conv = await app.conversation(id);
    const submissionId = await app.harness.commit(
        (tx) =>
            conv.admit(tx, {
                type: "input",
                content: text,
                whenBusy: "followUp",
                requestId,
            }),
        context,
    );

    await (await app.harness.submission(submissionId, context))!.wait(context);
}

async function waitIdle(id: ConversationId): Promise<void> {
    await until(async () => {
        const items = await runs(id);

        if (
            items.some(
                (item) =>
                    item.status !== "running" && item.status !== "starting" && item.untold === true,
            )
        ) {
            return false;
        }

        const live = await app.harness.snapshot(LiveDoc, id, context);

        return live?.run === undefined;
    }, "session idle after background notice");
}

async function latestAnswer(id: ConversationId): Promise<string> {
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        200,
        undefined,
        context,
    );
    const newest = page.items.find(
        (entry) =>
            entry.kind === "pi.assistant" && JSON.stringify(entry.model).includes("tool said:"),
    );

    return newest === undefined ? "" : JSON.stringify(newest.model);
}

const runs = async (id: ConversationId) =>
    Object.values((await app.harness.snapshot(BackgroundDoc, id, context))?.items ?? {});

test("agyCommand quotes every word, puts all flags before -p, and handles orchestrator effort", () => {
    const command = agyCommand({
        binary: "/opt/agy dir/agy",
        taskFile: "/data/antigravity/1/task.md",
        folder: "/work/it's here",
        mode: "plan",
        model: "",
        effort: "",
        sandbox: true,
        timeLimitMinutes: 30,
    });

    assert.equal(
        command,
        `cd -- '/work/it'\\''s here' && exec '/opt/agy dir/agy' '--output-format' 'stream-json' '--disable-slash-commands' '--mode' 'plan' '--sandbox' '--print-timeout' '30m' -p "$(cat -- '/data/antigravity/1/task.md')" < /dev/null`,
    );
    assert.doesNotMatch(command, /dangerously/);

    const loose = agyCommand({
        binary: "agy",
        taskFile: "t",
        folder: "f",
        mode: "skip-permissions",
        model: "gemini-x",
        effort: "high",
        sandbox: false,
        timeLimitMinutes: 0,
        conversation: "8E1AD00B-415D-4E4E-908A-4A716AF02342",
    });

    assert.match(loose, /'--dangerously-skip-permissions'/);
    assert.match(loose, /'--model' 'gemini-x' '--effort' 'high'/);
    assert.match(loose, /'--conversation' '8e1ad00b-415d-4e4e-908a-4a716af02342' -p/);
    assert.doesNotMatch(loose, /'--mode'|'--sandbox'|'--print-timeout'/);

    assert.match(
        agyCommand({
            binary: "agy",
            taskFile: "t",
            folder: "f",
            mode: "anything else",
            model: "",
            effort: "",
            sandbox: false,
            timeLimitMinutes: 0,
        }),
        /'--mode' 'plan'/,
        "an unknown mode falls back to plan",
    );

    const orch = agyCommand({
        binary: "agy",
        taskFile: "t",
        folder: "f",
        mode: "plan",
        model: "gemini-pro-orchestrator-neon",
        effort: "high",
        sandbox: true,
        timeLimitMinutes: 30,
    });

    assert.match(orch, /'--model' 'gemini-pro-orchestrator-neon'/);
    assert.doesNotMatch(orch, /'--effort'/);
    assert.equal(isOrchestratorModel("gemini-pro-orchestrator"), true);
    assert.equal(isOrchestratorModel("Orchestrator (Carbon)"), true);
    assert.equal(isOrchestratorModel("gemini-4-neon-high"), false);
    assert.equal(modelHasBakedEffort("gemini-4-neon-high"), true);
    assert.equal(modelHasBakedEffort("gemini-4-neon"), false);
    assert.doesNotMatch(
        agyCommand({
            binary: "agy",
            taskFile: "t",
            folder: "f",
            mode: "plan",
            model: "gemini-4-neon-high",
            effort: "high",
            sandbox: false,
            timeLimitMinutes: 0,
            agent: "pi-worker",
            env: { PI_POCKET_AGY_INBOX: "/data/it's here", "bad name": "x" },
        }),
        /'--effort'|bad name/,
    );
    assert.match(
        agyCommand({
            binary: "/bin/agy",
            taskFile: "t",
            folder: "f",
            mode: "plan",
            model: "",
            effort: "",
            agent: "pi-worker",
            sandbox: false,
            timeLimitMinutes: 0,
            env: { PI_POCKET_AGY_INBOX: "/data/it's here" },
        }),
        /exec 'env' 'PI_POCKET_AGY_INBOX=\/data\/it'\\''s here' '\/bin\/agy'.*'--agent' 'pi-worker'/,
    );
});

test("parseAgyModels, findAgy, and strict init-only conversationIdFromStreamJson parse cleanly", async () => {
    const raw = [
        "\r⠋ Fetching available models...\r\u001b[32mgemini-4-neon-high\u001b[0m             Gemini 4 Neon (High)",
        "gemini-4-neon-high             Gemini 4 Neon (High)",
        "gemini-pro-orchestrator-neon   Orchestrator (Neon)",
        "claude-opus-5-5-high           Claude Opus 5.5 (High)",
        "---",
        "",
    ].join("\n");

    assert.deepEqual(parseAgyModels(raw), [
        {
            id: "gemini-4-neon-high",
            label: "Gemini 4 Neon (High)",
            family: "Gemini 4 Neon",
            variant: "High",
            orchestrator: false,
            bakedEffort: true,
        },
        {
            id: "gemini-pro-orchestrator-neon",
            label: "Orchestrator (Neon)",
            family: "Orchestrator",
            variant: "Neon",
            orchestrator: true,
            bakedEffort: true,
        },
        {
            id: "claude-opus-5-5-high",
            label: "Claude Opus 5.5 (High)",
            family: "Claude Opus 5.5",
            variant: "High",
            orchestrator: false,
            bakedEffort: true,
        },
    ]);
    assert.deepEqual(
        parseAgyAgents("pi-worker\tDelegated worker\nreviewer  Code review\nbare-agent\n"),
        [
            { id: "pi-worker", description: "Delegated worker" },
            { id: "reviewer", description: "Code review" },
            { id: "bare-agent", description: "" },
        ],
    );

    await assert.rejects(findAgy("", "/nonexistent-a:/nonexistent-b"), /not on the server's PATH/);
    await assert.rejects(findAgy("/nonexistent/agy"), /not at \/nonexistent\/agy/);
    await assert.rejects(findAgy("relative/agy"), /must be absolute/);
    assert.equal(await findAgy("", `/nonexistent:${fakeDir}`), fake);

    const uuid = "8e1ad00b-415d-4e4e-908a-4a716af02342";

    assert.equal(
        conversationIdFromStreamJson(`{"type":"init","conversation_id":"${uuid}"}\n`),
        uuid,
    );
    assert.equal(conversationIdFromStreamJson(`{"type":"init","session_id":"${uuid}"}\n`), uuid);
    assert.equal(
        conversationIdFromStreamJson(`{"event":"init","conversation_id":"${uuid}","init":{}}\n`),
        uuid,
    );
    assert.equal(
        conversationIdFromStreamJson(`{"conversation_id":"${uuid}"}\n`),
        undefined,
        "untyped JSON line with conversation_id is ignored",
    );
    assert.equal(
        conversationIdFromStreamJson(`{"type":"assistant","conversation_id":"${uuid}"}\n`),
        undefined,
        "non-init typed JSON line is ignored",
    );
    assert.equal(
        conversationIdFromStreamJson(
            `noise\n{"event":"step_update","step_update":{"conversation_id":"${uuid}"}}`,
        ),
        undefined,
        "step_update line is ignored",
    );
    assert.equal(
        conversationIdFromStreamJson('{"type":"init","conversation_id":"not-a-uuid"}'),
        undefined,
    );
    assert.equal(conversationIdFromStreamJson(""), undefined);
});

test("OFF_BY_DEFAULT, explicit-only tool-groups, settings defaults/validation, and owner-only routes", async () => {
    const listed = (await app.extensions(owner(app))).modules.find(
        (module) => module.file === "antigravity.ts",
    );

    assert.equal(listed?.title, "Antigravity");
    assert.equal(listed?.enabled, false);
    assert.equal(
        app.registeredTools().some(({ tool }) => tool.name === "antigravity"),
        false,
        "antigravity tool is not registered while OFF_BY_DEFAULT",
    );

    // Enable only inside this isolated test fixture (never live ~/.noid).
    await app.setExtensionEnabled(owner(app), "antigravity.ts", true);

    // Host bots do NOT receive `antigravity` unless explicitly granted.
    const { id: botId } = await app.bots.create(owner(app), {
        name: "HostAgyWorker",
        role: "Host worker",
        kind: "host",
        folder: work,
    });

    assert.equal((await app.toolPolicies.allows(botId, context))("antigravity"), false);
    await app.toolPolicies.save(owner(app), botId, { tools: ["antigravity"] });
    assert.equal((await app.toolPolicies.allows(botId, context))("antigravity"), true);

    // Guest cannot access settings, models, or the browser module.
    const addedGuest = app.config.addUser("Gale", "guest");
    const ownerCookie = await cookieFor(app.config.ownerToken);

    try {
        const guestCookie = await cookieFor(addedGuest.token);

        assert.equal((await apiSettings("GET", addedGuest.token)).status, 404);
        assert.equal((await apiSettings("PUT", addedGuest.token, { approve: "auto" })).status, 404);
        assert.equal(
            (
                await fetch(`${baseUrl}/api/x/antigravity/models`, {
                    headers: { cookie: guestCookie, "X-Pocket": "1" },
                })
            ).status,
            404,
        );

        const ownerClients = app.webs.clients(owner(app));
        const guestClients = app.webs.clients(addedGuest.user);
        const entry = ownerClients.find((client) => client.module === "antigravity");

        assert.ok(entry !== undefined, "owner sees the antigravity browser module");
        assert.equal(
            guestClients.find((client) => client.module === "antigravity"),
            undefined,
            "guest does not see the antigravity browser module",
        );
        assert.equal(
            (await fetch(`${baseUrl}${entry.url}`, { headers: { cookie: guestCookie } })).status,
            404,
        );

        const ownerClient = await fetch(`${baseUrl}${entry.url}`, {
            headers: { cookie: ownerCookie },
        });

        assert.equal(ownerClient.status, 200);
        const clientSource = await ownerClient.text();

        assert.match(clientSource, /export const nadiApi = 1/);
        assert.match(clientSource, /nadi\.settingsPage\(/);
    } finally {
        app.config.removeUser(addedGuest.user.id);
    }

    // Settings defaults and strict validation.
    const initial = await apiSettings("GET");

    assert.equal(initial.status, 200);
    assert.deepEqual(initial.data, DEFAULT_ANTIGRAVITY_SETTINGS);
    assert.equal(DEFAULT_ANTIGRAVITY_SETTINGS.timeLimitMinutes, 0);
    assert.equal(DEFAULT_ANTIGRAVITY_SETTINGS.idleTimeoutMinutes, 20);

    for (const invalid of [
        { unknownKey: 1 },
        { binary: "relative/agy" },
        { mode: "root" },
        { sandbox: "yes" },
        { approve: true },
        { effort: "turbo" },
        { timeLimitMinutes: -1 },
        { timeLimitMinutes: 9999 },
        { idleTimeoutMinutes: -1 },
        { idleTimeoutMinutes: 121 },
    ]) {
        assert.equal((await apiSettings("PUT", app.config.ownerToken, invalid)).status, 400);
    }

    // Legacy persisted settings keep an explicit timeLimitMinutes while defaulting idleTimeoutMinutes.
    const settingsPath = join(app.dataDir, "antigravity-settings.json");

    writeFileSync(settingsPath, JSON.stringify({ timeLimitMinutes: 30 }), { mode: 0o600 });
    const legacy = await apiSettings("GET");

    assert.equal(legacy.data.timeLimitMinutes, 30);
    assert.equal(legacy.data.idleTimeoutMinutes, 20);

    await setSettings({
        binary: fake,
        approve: "auto",
        timeLimitMinutes: 0,
        idleTimeoutMinutes: 20,
    });

    assert.equal(statSync(settingsPath).mode & 0o777, 0o600, "settings file is 0600");

    // `agy models` uses minimal sanitized env (never leaks service secrets), caches, refreshes, and handles failure.
    const prevSecret = process.env.TEST_SERVICE_SECRET;

    process.env.TEST_SERVICE_SECRET = "agy-models-secret-token";

    try {
        const first = await fetch(`${baseUrl}/api/x/antigravity/models`, {
            headers: { cookie: ownerCookie, "X-Pocket": "1" },
        });

        assert.equal(first.status, 200);
        const firstBody = (await first.json()) as {
            models: { id: string; label: string; orchestrator: boolean }[];
            binary: string;
            error?: string;
        };

        assert.equal(firstBody.binary, fake);
        assert.equal(firstBody.error, undefined);
        assert.equal(firstBody.models.length, 3);
        const modelsEnv = readFileSync(modelsEnvFile, "utf8");

        assert.match(modelsEnv, /^SECRET=\|PATH=.+/);
        assert.equal(modelsEnv.includes("agy-models-secret-token"), false);

        const callsAfterFirst = Number(readFileSync(modelsCountFile, "utf8"));

        await fetch(`${baseUrl}/api/x/antigravity/models`, {
            headers: { cookie: ownerCookie, "X-Pocket": "1" },
        });
        assert.equal(Number(readFileSync(modelsCountFile, "utf8")), callsAfterFirst, "cached");

        await fetch(`${baseUrl}/api/x/antigravity/models?refresh=1`, {
            headers: { cookie: ownerCookie, "X-Pocket": "1" },
        });
        assert.equal(
            Number(readFileSync(modelsCountFile, "utf8")),
            callsAfterFirst + 1,
            "refreshed",
        );

        writeFileSync(modelsFailFile, "1");
        const failed = await fetch(`${baseUrl}/api/x/antigravity/models?refresh=1`, {
            headers: { cookie: ownerCookie, "X-Pocket": "1" },
        });

        assert.equal(failed.status, 200);
        const failedBody = (await failed.json()) as { models: unknown[]; error?: string };

        assert.deepEqual(failedBody.models, []);
        assert.match(failedBody.error ?? "", /authentication required/);
        rmSync(modelsFailFile, { force: true });
    } finally {
        if (prevSecret === undefined) {
            delete process.env.TEST_SERVICE_SECRET;
        } else {
            process.env.TEST_SERVICE_SECRET = prevSecret;
        }
    }
});

test(
    "quoting, flags-before--p, leading-dash task prefix, minimal env, output, list, and stop",
    { skip },
    async () => {
        await setSettings({ binary: fake, approve: "auto", mode: "plan", sandbox: true });
        const id = await session();
        const prevSecret = process.env.TEST_SERVICE_SECRET;

        process.env.TEST_SERVICE_SECRET = "top-secret-service-bearer";

        try {
            const task = `Fix it: $(touch ${join(fakeDir, "pwned")}) \`id\` 'quoted' "double" ; rm -rf x\nline two`;

            mkdirSync(join(work, "sub"), { recursive: true });
            await sayAs(id, `ag ${JSON.stringify({ action: "start", task, folder: "sub" })}`);
            assert.match(await latestAnswer(id), /Started Antigravity run/);
            await until(async () => (await runs(id))[0]?.status === "exited", "the run to end");
            await waitIdle(id);

            const args = argv();

            assert.equal(args.at(-1), task, "task arrives byte-for-byte as one argument");
            assert.equal(args.at(-2), "-p");
            assert.deepEqual(args.slice(0, 6), [
                "--output-format",
                "stream-json",
                "--disable-slash-commands",
                "--mode",
                "plan",
                "--sandbox",
            ]);
            assert.ok(
                !args.includes("--print-timeout"),
                "default timeLimitMinutes 0 omits --print-timeout",
            );
            assert.equal((await runs(id))[0]?.quietMs, 20 * 60_000, "idle watchdog drives quietMs");
            assert.ok(!args.includes("--dangerously-skip-permissions"));
            assert.equal(existsSync(join(fakeDir, "pwned")), false, "nothing in the task ran");
            assert.equal(readFileSync(stdinFile, "utf8"), "", "stdin is empty");
            assert.equal(readFileSync(cwdFile, "utf8").trim(), join(work, "sub"));

            const childEnv = readFileSync(envFile, "utf8");

            assert.match(childEnv, /^SECRET=\|PATH=.+/);
            assert.equal(childEnv.includes("top-secret-service-bearer"), false);

            // Leading `-` task is prefixed with `Task: ` so agy never parses it as a flag.
            await sayAs(
                id,
                `ag ${JSON.stringify({ action: "start", task: "--dangerously-skip-permissions" })}`,
            );
            await until(
                async () =>
                    (await runs(id)).length === 2 &&
                    (await runs(id)).every((r) => r.status === "exited"),
                "second run to end",
            );
            assert.equal(argv().at(-1), "Task: --dangerously-skip-permissions");

            // Embedded NUL bytes in task are rejected cleanly.
            await sayAs(id, `ag ${JSON.stringify({ action: "start", task: "bad\0task" })}`);
            assert.match(await latestAnswer(id), /NUL bytes/i);

            // Status-only [background] completion notice directs model to antigravity tool (not background).
            await until(
                async () => (await modelTexts(app, id)).some((t) => t.includes("[background]")),
                "background completion notice",
            );
            await waitIdle(id);
            assert.match(
                (await modelTexts(app, id)).join("\n"),
                /call the antigravity tool: action output, id/,
            );

            // Folder outside session cwd is refused.
            await sayAs(
                id,
                `ag ${JSON.stringify({ action: "start", task: "x", folder: "../.." })}`,
            );
            assert.match(await latestAnswer(id), /inside the session's folder/);

            // Running run: generic background tool (list, jobs, output, stop) cannot access antigravity runs,
            // while antigravity and owner HTTP/Running-now APIs still can.
            await loadTools(app, id, "antigravity", "background");
            await sayAs(id, `ag ${JSON.stringify({ action: "start", task: "WAIT for it" })}`);
            await until(
                async () => (await runs(id)).some((r) => r.status === "running"),
                "running wait task",
            );
            const waiting = (await runs(id)).find((r) => r.status === "running")!;

            await sayAs(id, `bg ${JSON.stringify({ action: "list" })}`);
            assert.match(await latestAnswer(id), /No background tasks in this session/);
            await sayAs(id, `bg ${JSON.stringify({ action: "jobs" })}`);
            assert.equal((await latestAnswer(id)).includes(waiting.id), false);
            await sayAs(id, `bg ${JSON.stringify({ action: "output", id: waiting.id })}`);
            assert.match(
                await latestAnswer(id),
                /belongs to Antigravity; use the antigravity tool/,
            );
            await sayAs(id, `bg ${JSON.stringify({ action: "stop", id: waiting.id })}`);
            assert.match(
                await latestAnswer(id),
                /belongs to Antigravity; use the antigravity tool/,
            );
            assert.equal(
                (await runs(id)).find((r) => r.id === waiting.id)?.status,
                "running",
                "background stop did not stop the antigravity run",
            );

            // Owner's direct background.list (used by Running now / HTTP) still sees the run.
            assert.ok(
                (await app.background.list(id)).some((r) => r.id === waiting.id),
                "owner background.list still sees antigravity run",
            );

            await until(async () => {
                await sayAs(id, `ag ${JSON.stringify({ action: "output", id: waiting.id })}`);

                return (await latestAnswer(id)).includes("fake antigravity done");
            }, "streaming output");
            await sayAs(id, `ag ${JSON.stringify({ action: "list" })}`);
            assert.match(await latestAnswer(id), new RegExp(`${waiting.id}: running`));
            await sayAs(id, `ag ${JSON.stringify({ action: "stop", id: waiting.id })}`);
            assert.match(await latestAnswer(id), /Stopped Antigravity run/);
            assert.equal((await runs(id)).find((r) => r.id === waiting.id)?.status, "stopped");
        } finally {
            if (prevSecret === undefined) {
                delete process.env.TEST_SERVICE_SECRET;
            } else {
                process.env.TEST_SERVICE_SECRET = prevSecret;
            }
        }
    },
);

test(
    "guest, invited/shared session, hook-relay taint, non-direct automation/routine turns, and Computer are ALL refused on start/output/list/stop",
    { skip },
    async () => {
        await setSettings({ binary: fake, approve: "auto" });
        const id = await session();

        // Start one valid run first so output/stop have a real run id to target.
        await sayAs(id, `ag ${JSON.stringify({ action: "start", task: "WAIT auth target" })}`);
        await until(async () => (await runs(id))[0]?.status === "running", "target run running");
        const target = (await runs(id))[0]!;

        const allActions = [
            { action: "start", task: "blocked" },
            { action: "output", id: target.id },
            { action: "list" },
            { action: "stop", id: target.id },
        ];

        // 1. Guest user refused on all 4 actions.
        const addedGuest = app.config.addUser("Gale", "guest");

        try {
            for (const payload of allActions) {
                await sayAs(id, `ag ${JSON.stringify(payload)}`, addedGuest.user);
                assert.match(
                    await latestAnswer(id),
                    /Only the owner|private owner|direct private owner/i,
                );
            }
        } finally {
            app.config.removeUser(addedGuest.user.id);
        }

        // 2. Shared / invited session refused on all 4 actions.
        app.config.addInvite("agy-invite-test", {
            role: "guest",
            session: String(id),
            expiresAt: app.now() + 3_600_000,
            createdBy: owner(app).id,
        });

        try {
            for (const payload of allActions) {
                await sayAs(id, `ag ${JSON.stringify(payload)}`);
                assert.match(await latestAnswer(id), /private owner (?:sessions|turn)/i);
            }
        } finally {
            app.config.removeInvite("agy-invite-test");
        }

        // 3. Multi-hop `hook-relay-` external taint refused on all 4 actions.
        for (const [idx, payload] of allActions.entries()) {
            await admitWithRequestId(
                id,
                `ag ${JSON.stringify(payload)}`,
                requestFor(owner(app).id, `hook-relay-agy-${idx}`),
            );
            assert.match(
                await latestAnswer(id),
                /private owner turn|webhook\/watch\/relay|direct private owner/i,
            );
        }

        // 4. Non-direct automation / delegation (`p:...`), unverified wakes, and routines refused on all 4 actions!
        const nonDirectRequestIds = [
            requestFor(owner(app).id, "delegation-agy-1"),
            requestFor(owner(app).id, "botmail-agy-1"),
            requestFor(owner(app).id, "background-batch-unverified"),
            "subagent-reports:999:1",
            ownRequest(owner(app).id, "schedule-42-run1"),
            requestFor(owner(app).id, "schedule-42-run2"),
            requestFor("other-user-id", "owner-background-batch-1"),
        ];

        for (const [rIdx, baseReqId] of nonDirectRequestIds.entries()) {
            for (const [aIdx, payload] of allActions.entries()) {
                await admitWithRequestId(
                    id,
                    `ag ${JSON.stringify(payload)}`,
                    `${baseReqId}-${rIdx}-${aIdx}`,
                );
                assert.match(
                    await latestAnswer(id),
                    /Only a direct private owner turn on Host can use Antigravity|Background tasks require a private owner turn/i,
                );
            }
        }

        // 4b. Provenance-verified owner-direct Host wakes (`owner-background-batch-` and `owner-subagent-reports:`)
        // ARE allowed on Host so Om can read Antigravity reports or chain follow-up runs after owner work.
        await admitWithRequestId(
            id,
            `ag ${JSON.stringify({ action: "output", id: target.id })}`,
            requestFor(owner(app).id, `owner-background-batch-${target.id}`),
        );
        assert.doesNotMatch(
            await latestAnswer(id),
            /Only a direct private owner turn on Host can use Antigravity/i,
        );

        await admitWithRequestId(
            id,
            `ag ${JSON.stringify({ action: "list" })}`,
            requestFor(owner(app).id, "owner-subagent-reports:99:1"),
        );
        assert.match(await latestAnswer(id), new RegExp(target.id));

        await admitWithRequestId(
            id,
            `ag ${JSON.stringify({ action: "stop", id: target.id })}`,
            requestFor(owner(app).id, `owner-background-batch-${target.id}+999`),
        );
        assert.match(await latestAnswer(id), /Stopped Antigravity run/);

        // Restart and stop from a verified background wake too.
        await admitWithRequestId(
            id,
            `ag ${JSON.stringify({ action: "start", task: "WAIT follow-up after background" })}`,
            requestFor(owner(app).id, "owner-background-batch-follow"),
        );
        assert.match(await latestAnswer(id), /Started Antigravity/);
        await until(
            async () =>
                (await runs(id)).some((item) => item.id !== target.id && item.status === "running"),
            "follow-up run running",
        );
        const followUp = (await runs(id)).find((item) => item.id !== target.id)!;

        await sayAs(id, `ag ${JSON.stringify({ action: "stop", id: followUp.id })}`);
        assert.match(await latestAnswer(id), /Stopped Antigravity run/);

        // 4c. Real end-to-end provenance: owner-direct background & subagent wakes PASS;
        // delegated background & webhook-triggered subagent wakes FAIL.
        await loadTools(app, id, "antigravity", "background", "team");

        // Direct owner background task -> `owner-background-batch-` -> antigravity allowed.
        const beforeOwnerBg = (await modelTexts(app, id)).length;

        await sayAs(
            id,
            `bg ${JSON.stringify({ action: "start", command: "echo AGY_AFTER_WAKE" })}`,
        );
        await until(
            async () =>
                (await modelTexts(app, id)).slice(beforeOwnerBg).some((t) => t.includes(target.id)),
            "owner-direct background wake allowed antigravity list",
        );

        // Delegated background task -> plain `background-batch-` -> antigravity REFUSED.
        const beforeDelegBg = (await modelTexts(app, id)).length;

        await admitWithRequestId(
            id,
            `bg ${JSON.stringify({ action: "start", command: "echo AGY_AFTER_WAKE" })}`,
            requestFor(owner(app).id, "delegation-bg-provenance"),
        );
        await until(
            async () =>
                (await modelTexts(app, id))
                    .slice(beforeDelegBg)
                    .some((t) =>
                        /Only a direct private owner turn on Host can use Antigravity/i.test(t),
                    ),
            "delegated background wake refused antigravity",
        );

        // Direct owner Host subagent -> real Courier `owner-subagent-reports:` -> antigravity allowed.
        const beforeOwnerSub = (await modelTexts(app, id)).length;

        await sayAs(
            id,
            `sa ${JSON.stringify({ action: "start", mode: "quick", name: "owner-worker", message: "AGY_AFTER_WAKE" })}`,
        );
        await until(
            async () =>
                (await modelTexts(app, id))
                    .slice(beforeOwnerSub)
                    .some((t) => t.includes(target.id)),
            "owner-direct subagent courier wake allowed antigravity list",
        );

        // Webhook-triggered Host subagent -> real Courier plain `subagent-reports:` -> antigravity REFUSED.
        const beforeHookSub = (await modelTexts(app, id)).length;

        await admitWithRequestId(
            id,
            `sa ${JSON.stringify({ action: "start", mode: "quick", name: "hook-worker", message: "AGY_AFTER_WAKE" })}`,
            requestFor(owner(app).id, "hook-subagent-provenance"),
        );
        await until(
            async () =>
                (await modelTexts(app, id))
                    .slice(beforeHookSub)
                    .some((t) =>
                        /Only a direct private owner turn on Host can use Antigravity/i.test(t),
                    ),
            "webhook-triggered subagent courier wake refused antigravity",
        );

        // 4d. Linked child session (`linkedFrom !== undefined`) refused even on direct owner input.
        const linkedId = await newSession(app);

        await loadTools(app, linkedId, "antigravity");
        await app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);

            sessions.items[String(linkedId)] = {
                ...sessions.items[String(linkedId)]!,
                linkedFrom: { id: Number(id) },
            };
        }, context);
        await sayAs(linkedId, `ag ${JSON.stringify({ action: "list" })}`);
        assert.match(await latestAnswer(linkedId), /Antigravity runs only in a Host session/i);

        // 5. Computer (`/home/noid`) session refused on all 4 actions!
        const computerId = await newSession(app);

        await loadTools(app, computerId, "antigravity");
        await app.harness.commit(async (tx) => {
            const agent = await tx.doc(AgentDoc, computerId);

            agent.cwd = COMPUTER_HOME;
        }, context);
        assert.equal(app.onHost(computerId), false, "session is off-Host (Computer)");

        for (const payload of [
            { action: "start", task: "escape attempt" },
            { action: "output", id: "1000000" },
            { action: "list" },
            { action: "stop", id: "1000000" },
        ]) {
            await sayAs(computerId, `ag ${JSON.stringify(payload)}`);
            assert.match(
                await latestAnswer(computerId),
                /Host sessions|not Computer|Antigravity runs only in a Host session/i,
            );
        }
    },
);

test(
    "approval card (ownerOnly) binds exact parameters, blocks denial, and rechecks privacy/placement after approval",
    { skip },
    async () => {
        await setSettings({
            binary: fake,
            approve: "ask",
            mode: "plan",
            sandbox: true,
            model: "gemini-4-neon",
            effort: "high",
        });
        const id = await session();

        const runApproval = async (taskText: string, action: (cardId: string) => Promise<void>) => {
            const { submissionId } = await app.commands.submit(id, owner(app), {
                text: `ag ${JSON.stringify({ action: "start", task: taskText })}`,
                requestId: crypto.randomUUID(),
            });

            await until(() => app.approvals.forConversation(id).length === 1, "the approval card");
            const card = app.approvals.forConversation(id)[0]!;

            assert.equal(card.tool, "antigravity");
            assert.equal(card.ownerOnly, true);
            assert.match(
                card.id,
                /^\d+:.+:[0-9a-f]{16}$/,
                "approval request id includes parameter digest",
            );
            assert.match(
                card.subject,
                new RegExp(`Binary: ${fake.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
            );
            assert.match(card.subject, /Timeout: none · Idle watchdog: 20m/);
            assert.ok(
                card.subject.includes(taskText),
                "full effective task is shown without 400-char truncation",
            );
            assert.match(card.subject, /Operation: start/);
            assert.match(
                card.subject,
                /Mode: plan · Sandbox: on · Timeout: none · Idle watchdog: 20m/,
            );
            assert.match(card.subject, /Model: gemini-4-neon · Effort: high/);
            assert.match(card.reason, /Lancet Guard:/);

            const nonOwner: User = {
                id: "guest-check-user",
                name: "Gale",
                role: "guest",
                tokenHash: "unused",
                createdAt: Date.now(),
                sessions: [String(id)],
            };

            await assert.rejects(
                app.answerApproval(card.id, true, nonOwner),
                /Only the owner can allow this call/,
            );

            await action(card.id);
            await (await app.harness.submission(submissionId, context))!.wait(context);
        };

        // 1. Owner denies: nothing starts.
        await runApproval("deny me", async (cardId) => {
            assert.equal(await app.answerApproval(cardId, false, owner(app)), true);
        });
        assert.match(await latestAnswer(id), /did not allow this Antigravity run/);
        assert.equal((await runs(id)).length, 0);

        // 2. Post-approval privacy loss: invite added while waiting on card -> approving STILL blocks spawn!
        await runApproval("privacy lost", async (cardId) => {
            app.config.addInvite("agy-post-approve-invite", {
                role: "guest",
                session: String(id),
                expiresAt: app.now() + 3_600_000,
                createdBy: owner(app).id,
            });
            assert.equal(await app.answerApproval(cardId, true, owner(app)), true);
        });
        app.config.removeInvite("agy-post-approve-invite");
        assert.match(await latestAnswer(id), /private owner (?:sessions|turn)/i);
        assert.equal((await runs(id)).length, 0, "no run started after post-approval privacy loss");

        // 3. Post-approval placement loss: cwd moved to Computer while waiting on card -> approving STILL blocks spawn!
        const placedId = await session();
        const { submissionId: movedSub } = await app.commands.submit(placedId, owner(app), {
            text: `ag ${JSON.stringify({ action: "start", task: "placement lost" })}`,
            requestId: crypto.randomUUID(),
        });

        await until(
            () => app.approvals.forConversation(placedId).length === 1,
            "placement approval card",
        );
        const movedCard = app.approvals.forConversation(placedId)[0]!;

        await app.harness.commit(async (tx) => {
            const agent = await tx.doc(AgentDoc, placedId);

            agent.cwd = COMPUTER_HOME;
        }, context);
        assert.equal(await app.answerApproval(movedCard.id, true, owner(app)), true);
        await (await app.harness.submission(movedSub, context))!.wait(context);
        assert.match(await latestAnswer(placedId), /Host sessions|placement|not Computer/i);
        assert.equal((await runs(placedId)).length, 0, "no run started after placement loss");

        // 4. Clean owner approval starts the run, showing full >600-char task on card.
        const longTask = `approve me clean ${"x".repeat(600)} TAIL_SENTINEL`;

        await runApproval(longTask, async (cardId) => {
            assert.equal(await app.answerApproval(cardId, true, owner(app)), true);
        });
        assert.match(await latestAnswer(id), /Started Antigravity run/);
        await until(async () => (await runs(id))[0]?.status === "exited", "approved run ends");
        const args = argv();

        assert.equal(args[args.indexOf("--model") + 1], "gemini-4-neon");
        assert.equal(args[args.indexOf("--effort") + 1], "high");
        assert.equal(args.at(-1), longTask);

        // 5. Post-approval revocation: revoking bot tool grant while approval is pending blocks spawn!
        const { id: botId } = await app.bots.create(owner(app), {
            name: "RevokeAgyBot",
            role: "Host worker",
            kind: "host",
            folder: work,
        });

        sessions.add(botId);
        await app.toolPolicies.save(owner(app), botId, { tools: ["antigravity"] });
        await loadTools(app, botId, "antigravity");
        const { submissionId: revokeSub } = await app.commands.submit(botId, owner(app), {
            text: `ag ${JSON.stringify({ action: "start", task: "revoke grant while pending" })}`,
            requestId: crypto.randomUUID(),
        });

        await until(() => app.approvals.forConversation(botId).length === 1, "bot approval card");
        const revokeCard = app.approvals.forConversation(botId)[0]!;

        await app.toolPolicies.save(owner(app), botId, { tools: [] });
        assert.equal(await app.answerApproval(revokeCard.id, true, owner(app)), true);
        await (await app.harness.submission(revokeSub, context))!.wait(context);
        assert.match(await latestAnswer(botId), /turned off for this session while waiting/i);
        assert.equal((await runs(botId)).length, 0, "no run started after tool grant revoked");

        // 6. Post-approval extension disable: disabling antigravity.ts while approval is pending blocks spawn!
        const disableId = await session();
        const { submissionId: disableSub } = await app.commands.submit(disableId, owner(app), {
            text: `ag ${JSON.stringify({ action: "start", task: "disable ext while pending" })}`,
            requestId: crypto.randomUUID(),
        });

        await until(
            () => app.approvals.forConversation(disableId).length === 1,
            "disable ext approval card",
        );
        const disableCard = app.approvals.forConversation(disableId)[0]!;

        await app.setExtensionEnabled(owner(app), "antigravity.ts", false);
        assert.equal(await app.answerApproval(disableCard.id, true, owner(app)), true);
        await (await app.harness.submission(disableSub, context))!.wait(context);
        assert.match(await latestAnswer(disableId), /Antigravity was turned off while waiting/i);
        assert.equal((await runs(disableId)).length, 0, "no run started after extension disabled");
        await app.setExtensionEnabled(owner(app), "antigravity.ts", true);

        await setSettings({ approve: "auto", model: "", effort: "" });
    },
);

test(
    "resume works by run id and matching conversation UUID (even after log trim), and REFUSES arbitrary external or cross-session UUIDs",
    { skip },
    async () => {
        await setSettings({ binary: fake, approve: "auto" });
        const other = await session();
        const id = await session();

        // Start a run in `other` session and capture its UUID.
        await sayAs(other, `ag ${JSON.stringify({ action: "start", task: "other session run" })}`);
        await until(async () => (await runs(other))[0]?.status === "exited", "other run ends");
        const otherRun = (await runs(other))[0]!;
        const otherUuid = `00000000-0000-4000-8000-${readFileSync(convCountFile, "utf8").padStart(12, "0")}`;

        // Start a run in `id` session and capture its UUID.
        await sayAs(id, `ag ${JSON.stringify({ action: "start", task: "first round" })}`);
        await until(async () => (await runs(id))[0]?.status === "exited", "first run ends");
        await waitIdle(id);
        const first = (await runs(id))[0]!;
        const convCount = readFileSync(convCountFile, "utf8");
        const uuid = `00000000-0000-4000-8000-${convCount.padStart(12, "0")}`;

        assert.ok(!argv().includes("--conversation"), "fresh run has no --conversation");

        // Output & list discover and persist `.conversation` atomically.
        await sayAs(id, `ag ${JSON.stringify({ action: "output", id: first.id })}`);
        assert.match(await latestAnswer(id), new RegExp(`conversation ${uuid}`));
        await sayAs(id, `ag ${JSON.stringify({ action: "list" })}`);
        assert.match(
            await latestAnswer(id),
            new RegExp(`${first.id}: exited.* · conversation ${uuid}`),
        );

        // 1. Resume by run id works.
        await sayAs(
            id,
            `ag ${JSON.stringify({ action: "start", task: "second round", resume: first.id })}`,
        );
        assert.match(await latestAnswer(id), new RegExp(`continuing conversation ${uuid}`));
        await until(
            async () =>
                (await runs(id)).length === 2 &&
                (await runs(id)).every((r) => r.status === "exited"),
            "second run ends",
        );
        await waitIdle(id);
        const args2 = argv();

        assert.ok(
            args2.indexOf("--conversation") >= 0 &&
                args2.indexOf("--conversation") < args2.indexOf("-p"),
        );
        assert.equal(args2[args2.indexOf("--conversation") + 1], uuid);
        assert.equal(readFileSync(convCountFile, "utf8"), convCount, "same conversation continued");

        // 2. Simulate oldest log segment trimmed (`background.head` returns undefined):
        // persisted `.conversation` STILL allows resume by BOTH run id AND matching conversation UUID!
        const origHead = app.background.head;

        app.background.head = async () => undefined;

        try {
            await sayAs(
                id,
                `ag ${JSON.stringify({ action: "start", task: "third round by uuid", resume: uuid })}`,
            );
            assert.match(await latestAnswer(id), new RegExp(`continuing conversation ${uuid}`));
            await until(
                async () =>
                    (await runs(id)).length === 3 &&
                    (await runs(id)).every((r) => r.status === "exited"),
                "third run ends",
            );
            await waitIdle(id);
            assert.equal(argv()[argv().indexOf("--conversation") + 1], uuid);
        } finally {
            app.background.head = origHead;
        }

        // 3. Arbitrary external UUID AND cross-session UUID are BOTH REFUSED!
        const beforeArgv = readFileSync(argvFile);
        const externalUuid = "8e1ad00b-415d-4e4e-908a-4a716af02342";

        for (const foreignUuid of [externalUuid, otherUuid]) {
            await sayAs(
                id,
                `ag ${JSON.stringify({ action: "start", task: "hijack", resume: foreignUuid })}`,
            );
            assert.match(
                await latestAnswer(id),
                /does not belong to any Antigravity run in this session/i,
            );
        }

        // 4. Plain non-Antigravity background task id in this session & unknown/foreign run ids are REFUSED!
        const plain = await app.background.start(id, {
            command: "echo plain",
            notify: false,
            requestedBy: owner(app).id,
        });

        await until(
            async () => (await runs(id)).find((r) => r.id === plain.id)?.status === "exited",
            "plain task ends",
        );

        for (const badId of [
            plain.id,
            "ffffff",
            otherRun.id === first.id ? "1000099" : otherRun.id,
        ]) {
            await sayAs(id, `ag ${JSON.stringify({ action: "start", task: "no", resume: badId })}`);
            assert.match(
                await latestAnswer(id),
                new RegExp(`There is no Antigravity run ${badId}`),
            );
        }

        // 5. Malformed / injection resume inputs are REFUSED!
        for (const bad of [
            "$(touch pwned)",
            `${uuid}; touch pwned`,
            `${uuid}\n--mode auto`,
            "--dangerously-skip-permissions",
            "zzzzzz",
        ]) {
            await sayAs(id, `ag ${JSON.stringify({ action: "start", task: "bad", resume: bad })}`);
            assert.match(await latestAnswer(id), /resume must be a run id of this session/i);
        }

        assert.deepEqual(
            readFileSync(argvFile),
            beforeArgv,
            "agy never ran for any rejected resume",
        );
    },
);

test("Codemode cannot call antigravity, and tool_search loads antigravity directly even on non-native models", async () => {
    const id = await newSession(app);

    sessions.add(id);

    // 1. Before search, antigravity is deferred (not offered directly) and NEVER in agent.callable (Codemode).
    const beforeAgent = await (await app.conversation(id)).agent(context);

    assert.equal(
        beforeAgent.tools.some((t) => t.name === "antigravity"),
        false,
        "antigravity starts deferred",
    );
    assert.equal(
        beforeAgent.deferred.some((t) => t.name === "antigravity"),
        true,
        "antigravity is searchable via tool_search",
    );
    assert.equal(
        beforeAgent.callable.some((t) => t.name === "antigravity"),
        false,
        "antigravity is NEVER callable from Codemode (callers: ['model'])",
    );

    // 2. Attempting to invoke tools.antigravity inside Codemode fails.
    await sayAs(id, 'cm return await tools.antigravity({ action: "list" })');
    assert.match(await latestAnswer(id), /not a function|undefined|antigravity/i);

    // 3. tool_search("antigravity") on a non-native model (faux-1, where throughCodemode is true)
    // STILL loads antigravity directly into offered tools instead of routing through Codemode!
    await sayAs(id, "ts antigravity");
    assert.match(await latestAnswer(id), /Loaded antigravity/);
    assert.doesNotMatch(await latestAnswer(id), /Use these through codemode/);

    const afterAgent = await (await app.conversation(id)).agent(context);

    assert.equal(
        afterAgent.tools.some((t) => t.name === "antigravity"),
        true,
        "antigravity is now offered directly to the model",
    );
    assert.equal(
        afterAgent.callable.some((t) => t.name === "antigravity"),
        false,
        "antigravity remains excluded from Codemode after loading",
    );
});

const pick = { provider: "faux", modelId: "faux-1" };

async function hostBot(name: string) {
    const bot = await app.bots.create(owner(app), { name, kind: "host", folder: work });

    sessions.add(bot.id);
    await app.commands.configure(bot.id, owner(app), { model: pick, thinkingLevel: "off" });
    await app.toolPolicies.save(owner(app), bot.id, { tools: ["tool_search", "antigravity"] });

    return bot;
}

async function externalHost(name: string, project: string) {
    const { id, bot } = await hostBot(name);
    const folder = join(fakeDir, project);

    mkdirSync(folder);
    await app.setExtensionEnabled(owner(app), "antigravity.ts", true);
    await setSettings({ binary: fake, approve: "auto", worker: false, agent: "pi-worker" });
    await loadTools(app, id, "antigravity");

    return { id, bot, folder };
}

const startAgy = (id: ConversationId, args: object) =>
    sayAs(id, `ag ${JSON.stringify({ action: "start", task: "direct external", ...args })}`);

async function externalCard(id: ConversationId, done: Promise<void>) {
    const request = () => app.approvals.forConversation(id)[0];

    await Promise.race([done, until(() => request() !== undefined, "external Host card", 3_000)]);
    assert.ok(request()?.hostLaunch, "a direct start in Auto still shows a Host card");

    return request()!;
}

async function checkExternalDiff(id: ConversationId, run: string, folder: string) {
    const url = `${baseUrl}/api/x/antigravity/runs/${id}/${run}/diff?path=`;
    const diff = (path: string) =>
        fetch(url + encodeURIComponent(path), {
            headers: { authorization: `Bearer ${app.config.ownerToken}`, "X-Pocket": "1" },
        });

    assert.equal(spawnSync("git", ["init", "-q"], { cwd: folder }).status, 0);
    writeFileSync(join(folder, "README.md"), "external change\n");
    const response = await diff("README.md");

    assert.equal(response.status, 200);
    assert.match(((await response.json()) as { diff: string }).diff, /[+]external change/);
    assert.equal((await diff("../cwd")).status, 403);
    symlinkSync(work, join(folder, "escape"), "dir");
    assert.equal((await diff("escape/README.md")).status, 403);
    renameSync(folder, folder + ".original");

    try {
        assert.equal((await diff("README.md")).status, 403);
        symlinkSync(work, folder, "dir");
        assert.equal((await diff("README.md")).status, 403);
    } finally {
        rmSync(folder);
        renameSync(folder + ".original", folder);
    }
}

test(
    "external start, steer and resume bind the original folder, even after pruning",
    { skip },
    async () => {
        const user = owner(app);
        const { id, folder } = await externalHost("Direct Dev Coordinator", "external project");

        const once = startAgy(id, { folder, task: "WAIT for a steer" });
        const first = await externalCard(id, once);

        assert.match(first.subject, /external project/);
        assert.deepEqual(await runs(id), [], "no launch before approval");
        assert.equal(await app.answerApproval(first.id, true, user), true);
        await once;
        const [original] = await runs(id);

        assert.equal(readFileSync(cwdFile, "utf8").trim(), folder);
        assert.equal(app.cwdOf(id), work);
        const steering = sayAs(
            id,
            `ag ${JSON.stringify({ action: "steer", id: original!.id, message: "direct update" })}`,
        );
        const steerCard = await externalCard(id, steering);

        assert.match(steerCard.subject, /Operation: steer\nFolder: .*external project/);
        assert.equal(await app.answerApproval(steerCard.id, true, user), true);
        await steering;
        assert.match(await latestAnswer(id), /Queued for Antigravity run/);
        await app.background.stop(id, original!.id, "pi");
        await waitIdle(id);
        const uuid = `00000000-0000-4000-8000-${readFileSync(convCountFile, "utf8").padStart(12, "0")}`;
        const resume = startAgy(id, { resume: original!.id });
        const second = await externalCard(id, resume);

        assert.match(second.subject, /Operation: resume\nFolder: .*external project/);
        assert.equal(await app.answerApproval(second.id, true, user), true);
        await resume;
        await until(
            async () =>
                (await runs(id)).some((run) => run.id !== original!.id && run.status === "exited"),
            "first resume exits",
        );
        // Drain this completion notice before the next scripted turn can pick it up as input.
        await waitIdle(id);
        assert.equal(readFileSync(cwdFile, "utf8").trim(), folder);
        await startAgy(id, { resume: original!.id, folder: work });
        assert.match(await latestAnswer(id), /original folder/);
        assert.equal((await runs(id)).length, 2);

        await checkExternalDiff(id, original!.id, folder);
        await app.harness.commit(async (tx) => {
            delete (await tx.doc(BackgroundDoc, id)).items[original!.id];
        }, context);
        const priorIds = new Set((await runs(id)).map((run) => run.id));
        const task = "retained external resume";
        const retained = startAgy(id, { resume: original!.id, task });
        const retainedCard = await externalCard(id, retained);

        assert.match(retainedCard.subject, /Operation: resume\nFolder: .*external project/);
        assert.equal(await app.answerApproval(retainedCard.id, true, user), true);
        await retained;
        await until(
            async () =>
                (await runs(id)).some((run) => !priorIds.has(run.id) && run.status === "exited"),
            "retained resume launches and exits",
        );
        assert.equal((await runs(id)).length, priorIds.size + 1);
        const args = argv();
        const flag = args.indexOf("--conversation");

        assert.deepEqual(args.slice(flag, flag + 2), ["--conversation", uuid]);
        assert.equal(args.at(-1), task, "the latest argv and cwd belong to the retained launch");
        assert.equal(readFileSync(cwdFile, "utf8").trim(), folder, "retained run keeps its folder");
    },
);

test("a failed Host grant save warns the owner without failing the run", { skip }, async (t) => {
    const { id, folder } = await externalHost("Save failure", "unsaved project");
    const ask = startAgy(id, { folder });
    const card = await externalCard(id, ask);
    const notice = t.mock.method(app, "ownerNotice");
    const rename = fs.rename;

    const failSave: typeof rename = async (from, to) => {
        if (to === join(app.dataDir, "antigravity-settings.json")) {
            throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
        }

        return rename(from, to);
    };

    const save = t.mock.method(fs, "rename", failSave);

    syncBuiltinESMExports();

    try {
        assert.ok(await app.answerApproval(card.id, true, owner(app), false, { remember: true }));
        await ask;
    } finally {
        save.mock.restore();
        syncBuiltinESMExports();
    }

    assert.equal((await runs(id)).length, 1);
    const warnings = notice.mock.calls.filter((call) => call.arguments[0] === "warning");

    assert.ok(warnings.some((call) => /Antigravity.*remember.*ENOSPC/.test(call.arguments[1])));
});

test(
    "a remembered direct folder is per bot and can be revoked before spawn",
    { skip },
    async () => {
        const user = owner(app);
        const { id, bot, folder } = await externalHost(
            "Remember Dev Coordinator",
            "remembered project",
        );
        const other = await hostBot("Other Host");

        mkdirSync(join(folder, "child"));
        await loadTools(app, other.id, "antigravity");
        const ask = startAgy(id, { folder });
        const card = await externalCard(id, ask);

        assert.equal(
            await app.answerApproval(card.id, true, user, false, { remember: true }),
            true,
        );
        await ask;
        await startAgy(id, { folder: join(folder, "child") });
        assert.equal(readFileSync(cwdFile, "utf8").trim(), join(folder, "child"));
        assert.equal((await runs(id)).length, 2, "remembered direct grant includes subfolders");
        const otherCall = startAgy(other.id, { folder });

        assert.equal(
            await app.answerApproval((await externalCard(other.id, otherCall)).id, false, user),
            true,
        );
        await otherCall;
        assert.deepEqual(await runs(other.id), []);
        await until(async () => (await runs(id)).every((r) => r.status === "exited"), "runs exit");
        await waitIdle(id);

        const launched = readFileSync(convCountFile, "utf8");
        let beforeSpawn = false;

        app.background.beforeSpawn = async () => {
            beforeSpawn = true;
            await setSettings({ revokeHostFolders: [{ mode: "direct", bot: bot.id, folder }] });
        };

        try {
            await startAgy(id, { folder });
        } finally {
            app.background.beforeSpawn = undefined;
        }

        assert.equal(beforeSpawn, true, "the remembered launch reached the last-mile recheck");
        assert.match((await modelTexts(app, id)).join("\n"), /permission was revoked/);
        assert.equal(
            readFileSync(convCountFile, "utf8"),
            launched,
            "recheck stops the effect after revocation",
        );
        const revoked = startAgy(id, { folder });

        assert.equal(
            await app.answerApproval((await externalCard(id, revoked)).id, false, user),
            true,
        );
        await revoked;
        assert.equal((await runs(id)).length, 2, "revocation reinstates approval");
    },
);

const chrome = findBrowser();

async function delegatedRouteFixture(t: TestContext) {
    const user = owner(app);
    const names = ["Route Lead", "Route Middle", "Route Worker"];
    const profiles = join(home, ".agents", "agents");

    mkdirSync(profiles, { recursive: true });

    for (const [index, name] of names.entries()) {
        const path = join(profiles, `${name}.md`);

        writeFileSync(
            path,
            `---\nname: ${name}\nnoidFolder: ${work}\nmodel: faux/faux-1\ntools: [antigravity, bot_delegate, tool_search]\ndelegates: ${JSON.stringify(names.slice(index + 1, index + 2))}\n---\nFixture.\n`,
        );
        t.after(() => rmSync(path, { force: true }));
    }

    await app.bots.syncAgentFiles();
    const bots = names.map((name) => app.bots.list().find(({ bot }) => bot.name === name)!);
    const [lead, middle, leaf] = bots.map(({ conversationId }) => conversationId);

    for (const id of bots.map(({ conversationId }) => conversationId)) {
        sessions.add(id);
        await app.commands.configure(id, user, { model: pick, thinkingLevel: "off" });
    }

    await app.setExtensionEnabled(user, "antigravity.ts", true);
    await setSettings({ binary: fake, approve: "auto", worker: false, agent: "" });
    await loadTools(app, lead!, "bot_delegate");
    await loadTools(app, middle!, "bot_delegate");
    await loadTools(app, leaf!, "antigravity");
    const project = join(fakeDir, "route-project");

    mkdirSync(project);
    const browser = new Browsers({
        dataDir: join(fakeDir, "route-browser"),
        executable: chrome!,
    });

    t.after(() => browser.closeAll({ final: true }));
    const page = await browser.open(1);

    app.config.saveOnboarding({ step: "phone", done: [], skipped: [], finished: true });
    await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
    await page.navigate(`${baseUrl}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${baseUrl}/s/${lead}`);

    return { user, names, lead: lead!, middle: middle!, leaf: leaf!, project, page };
}

test(
    "a non-main origin answers a two-hop Host launch in its own transcript",
    { skip: skip || !chrome },
    async (t) => {
        const { user, names, lead, middle, leaf, project, page } = await delegatedRouteFixture(t);

        const delegate = (profile: string, chat: ConversationId, brief: string) =>
            `delegate-ag ${JSON.stringify({ profile, chat: String(chat), brief, reason: "fixture" })}`;
        const task = `AGY HANDOFF ${JSON.stringify([{ action: "start", task: "nested route", folder: project }])}`;

        await app.commands.submit(lead!, user, {
            text: delegate(names[1]!, middle!, delegate(names[2]!, leaf!, task)),
            requestId: crypto.randomUUID(),
        });
        await until(
            () => app.approvals.forConversation(lead!).length === 1,
            "native approval routed to lead",
            8_000,
        ).catch(async (error: unknown) => {
            const traces = await Promise.all(
                [lead!, middle!, leaf!].map((id) => modelTexts(app, id)),
            );

            throw new Error(JSON.stringify(traces), { cause: error });
        });
        const [card] = app.approvals.forConversation(lead!);

        assert.equal(card!.conversationId, leaf);
        assert.equal(card!.bubbleTo, lead);
        assert.equal(card!.hostRemember, undefined, "delegation may not create direct permissions");
        assert.equal(app.approvals.forConversation(middle!).length, 0);
        assert.equal(
            app.sessions(user).find((row) => row.id === lead)?.approval?.conversationId,
            lead,
        );
        assert.equal(await app.sessionTools.deny(lead!, card!.id), false);
        const guest = app.config.addUser("Route Guest", "guest");

        assert.equal(await app.answerApproval(card!.id, true, guest.user), false);
        app.config.removeUser(guest.user.id);
        assert.deepEqual(await runs(leaf!), []);
        assert.ok(await page.waitFor({ selector: ".approval button.primary" }));
        assert.match(
            await page.evaluate('document.querySelector(".approval").innerText'),
            /Bot: Route Worker/,
        );

        for (const [width, height] of [
            [1280, 800],
            [390, 844],
        ] as const) {
            await page.setViewport({ width, height, scale: 1, mobile: width === 390 });

            for (const theme of ["flexoki-light", "violet"]) {
                await page.evaluate(
                    `(await import('/appearance/theme.js')).setPrefs({ theme: '${theme}', motion: 'reduced' })`,
                );
                assert.equal(
                    await page.evaluate(`
                    const button = document.querySelector('.approval button.primary');
                    const { left, right, height } = button.getBoundingClientRect();
                    left >= 0 && right <= innerWidth && height > 0;
                `),
                    "true",
                );
            }
        }

        await page.click({ selector: ".approval button.primary" });
        await until(
            async () => (await runs(leaf!))[0]?.status === "exited",
            "only leaf runs fake AGY",
        );
        assert.equal((await runs(leaf!)).length, 1);
        assert.deepEqual(await runs(lead!), []);
        assert.equal(readFileSync(cwdFile, "utf8").trim(), project);
    },
);

test(
    "Group Host cards execute only in the private anchor and never inherit the owner's runs",
    { skip },
    async (t) => {
        const user = owner(app);

        await app.setExtensionEnabled(user, "antigravity.ts", true);
        const builder = await hostBot("GroupBuilder");
        const main = app.bots.list().find(({ bot }) => bot.main)!;

        await setSettings({
            binary: fake,
            approve: "auto",
            worker: false,
            agent: "pi-worker",
            delegatedAuto: {
                enabled: true,
                bots: [builder.bot.id],
                allowedFolders: [work],
                maxRunsPerRoot: 3,
            },
        });
        const team = await app.groups.create(user, {
            name: "Host launches",
            members: [main.bot.id, builder.bot.id],
        });
        const view = () => app.groups.get(user, team.id);

        const send = async (args: object) => {
            await app.groups.send(user, team.id, {
                text: `@GroupBuilder AGY GROUP ${JSON.stringify(args)}`,
            });
        };

        const room = async () =>
            (await app.harness.snapshot(GroupsDoc, context))!.groups[team.id]!.rooms![
                builder.bot.id
            ] as ConversationId;

        const result = async () => {
            await until(async () => !(await view()).answering, "Group round done");

            return (
                (await app.transcripts.allEntries(await room(), true))
                    .filter((entry) => entry.kind === "toolResult")
                    .at(-1)?.text ?? ""
            );
        };

        const card = async (operation: string, text: string) => {
            await until(
                async () => (await view()).pendingCards.length === 1,
                `Host chip for ${operation}`,
            );
            const shown = (await view()).pendingCards[0]!;

            assert.equal(shown.tool, "antigravity");
            assert.match(shown.subject, new RegExp(`Operation: ${operation}`));
            assert.match(shown.subject, /Mode: plan · Sandbox: on · Timeout:/);
            assert.ok(shown.subject.endsWith(text));
            assert.match(shown.reason, /Lancet Guard:/);

            return shown;
        };

        await app.groups.send(user, team.id, { text: "@GroupBuilder AGY SEARCH" });
        assert.match(await result(), /Loaded antigravity/);
        await sayAs(builder.id, "ts antigravity");
        await sayAs(builder.id, 'ag {"action":"start","task":"WAIT private owner run"}');
        const privateRun = (await runs(builder.id))[0]!;
        const long = `WAIT STRUCTURED Group task ${"full text ".repeat(90)}tail`;

        await send({ action: "start", task: long });
        const first = await card("start", long);

        assert.ok(first.subject.includes(`Folder: ${work}`));
        assert.equal(
            (await runs(builder.id)).length,
            1,
            "even a matching auto policy cannot launch a Group proposal",
        );
        const hiddenRoom = await room();

        await assert.rejects(
            app.background.start(hiddenRoom, { command: "exit 1" }),
            /private owner session/,
        );
        const guest = app.config.addUser("Group outsider", "guest");

        assert.equal(
            await app.answerApproval(first.id, true, guest.user, false, undefined, {}),
            false,
        );
        app.config.removeUser(guest.user.id);
        const start = app.background.start.bind(app.background);
        const replay = t.mock.method(
            app.background,
            "start",
            async (...args: Parameters<typeof start>) => {
                const original = await start(...args);

                assert.equal((await start(...args)).id, original.id);

                return original;
            },
        );

        assert.equal(await app.answerApproval(first.id, true, user, false, undefined, {}), true);
        assert.match(await result(), /Started Antigravity run/);
        assert.equal(replay.mock.callCount(), 1);
        replay.mock.restore();
        assert.equal((await runs(builder.id)).length, 2);
        const scoped = (await runs(builder.id)).find(
            (item) => item.antigravity?.scope?.kind === "group",
        )!;

        assert.equal(scoped.antigravity?.scope?.source, hiddenRoom);
        assert.deepEqual(await runs(hiddenRoom), []);
        assert.equal((await view()).tasks.find((task) => task.kind === "host")?.target, undefined);

        for (const action of ["output", "stop", "steer", "start"]) {
            await send({
                action,
                id: privateRun.id,
                resume: privateRun.id,
                task: "do not resume",
                message: "do not steer",
            });
            assert.match(await result(), /There is no Antigravity run/);
        }

        await send({ action: "list" });
        const list = await result();

        assert.match(list, new RegExp(`^${scoped.id}:`, "m"));
        assert.doesNotMatch(list, new RegExp(`^${privateRun.id}:`, "m"));
        await send({ action: "output", id: scoped.id });
        assert.match(await result(), /structured done/);

        const steer = `Steer ${"full message ".repeat(60)}tail`;

        await send({ action: "steer", id: scoped.id, message: steer });
        const steering = await card("steer", steer);

        assert.ok(steering.subject.includes(`Run: ${scoped.id}`));
        assert.equal(await app.answerApproval(steering.id, true, user, false, undefined, {}), true);
        assert.match(await result(), /Queued for Antigravity run/);

        await send({ action: "stop", id: scoped.id });
        assert.match(await result(), /Stopped Antigravity run/);
        assert.equal(
            (await runs(builder.id)).find((item) => item.id === privateRun.id)?.status,
            "running",
        );
        await app.background.stop(builder.id, privateRun.id, "pi");

        await send({ action: "start", resume: scoped.id, task: "Group continuation" });
        const resume = await card("resume", "Group continuation");

        assert.match(resume.subject, /Conversation: [0-9a-f-]{36}/);
        assert.equal(await app.answerApproval(resume.id, true, user, false, undefined, {}), true);
        assert.match(await result(), /continuing conversation/);
        await until(
            async () =>
                (await runs(builder.id)).some(
                    (item) => item.id !== scoped.id && item.status === "exited",
                ),
            "continuation ends",
        );
        const launches = readFileSync(convCountFile, "utf8");

        await send({ action: "start", task: "must not spawn after the grant is revoked" });
        const late = await card("start", "must not spawn after the grant is revoked");

        app.background.beforeSpawn = async () => {
            await app.toolPolicies.save(user, builder.id, { tools: [] });
        };

        try {
            assert.equal(await app.answerApproval(late.id, true, user, false, undefined, {}), true);
            assert.match(await result(), /turned off for this session/);
            assert.equal(readFileSync(convCountFile, "utf8"), launches);
        } finally {
            app.background.beforeSpawn = undefined;
        }
    },
);

test(
    "verified Om → Builder autonomy debits its owner root, honors the folder boundary and Guard",
    { skip },
    async (t) => {
        const user = owner(app);

        await app.setExtensionEnabled(user, "antigravity.ts", true);
        const file = join(home, ".agents", "agents", "builder.md");

        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(
            file,
            `---\nname: Builder\nnoidFolder: ${work}\ntools: [antigravity]\n---\nA Host test worker.\n`,
        );
        await app.bots.syncAgentFiles();
        const profile = app.bots.list().find(({ bot }) => bot.file === file)!;
        const builder = { id: profile.conversationId, bot: profile.bot };

        sessions.add(builder.id);
        await app.commands.configure(builder.id, user, { model: pick, thinkingLevel: "off" });
        await loadTools(app, builder.id, "antigravity");
        const main = app.bots.list().find(({ bot }) => bot.main)!;
        const om = main.conversationId;
        const allowed = join(fakeDir, "delegated-agy-allowed");
        const other = await hostBot("Other Allowed Worker");

        await loadTools(app, other.id, "antigravity");
        mkdirSync(allowed, { recursive: true });
        const delegatedAuto = {
            ...DEFAULT_ANTIGRAVITY_SETTINGS.delegatedAuto,
            bots: [...DEFAULT_DELEGATED_AUTO.bots, other.bot.id],
            allowedFolders: [allowed],
            maxRunsPerRoot: 1,
        };
        const escaping = join(allowed, "escape");

        symlinkSync(work, escaping, "dir");
        assert.equal(
            (
                await apiSettings("PATCH", app.config.ownerToken, {
                    binary: fake,
                    agent: "",
                    delegatedAuto,
                })
            ).status,
            200,
        );
        await app.commands.configure(om, user, { model: pick, thinkingLevel: "off" });
        await loadTools(app, om, "bot_delegate");

        const handoffTo = async (target: typeof builder, ...calls: object[]) => {
            const { submissionId } = await app.commands.submit(om, user, {
                text: `delegate-ag ${JSON.stringify({ profile: target.bot.name, chat: String(target.id), brief: `AGY HANDOFF ${JSON.stringify(calls)}`, reason: "independent check" })}`,
                requestId: crypto.randomUUID(),
            });

            await until(
                async () =>
                    Object.values(
                        (await app.harness.snapshot(DelegationsDoc, context))?.items ?? {},
                    ).some((item) => item.input === submissionId && item.submission !== undefined),
                "handoff admitted",
            ).catch(async (error: unknown) => {
                throw new Error(await latestAnswer(om), { cause: error });
            });

            return submissionId;
        };

        const handoff = (...calls: object[]) => handoffTo(builder, ...calls);
        const call = (task: string, folder = allowed) => ({ action: "start", task, folder });
        const results = async () =>
            (await app.transcripts.allEntries(builder.id, true))
                .filter((entry) => entry.kind === "toolResult")
                .map((entry) => entry.text)
                .join("\n");
        const rootInput = await handoff(call("auto first"), call("auto over cap"));

        await until(
            async () => (await results()).includes("reached its limit of 1"),
            "enforced durable cap",
        );
        await until(
            async () => (await runs(builder.id))[0]?.status === "exited",
            "autonomous run completes",
        );
        assert.equal(app.approvals.forConversation(builder.id).length, 0);
        assert.equal((await runs(builder.id)).length, 1);
        const first = (await runs(builder.id))[0]!;

        assert.equal(first.explicitNotify, true);
        assert.equal(first.cleanDelegationWake, true);
        const receipt = async () =>
            (await app.harness.snapshot(DelegationsDoc, context))!.items[first.delegation!]!;

        await until(async () => !!(await receipt()).delivery, "delegated synthesis");
        assert.equal((await receipt()).childWakes?.length, 1);
        assert.equal((await receipt()).outcome, "Completed");
        assert.equal(
            (await app.harness.snapshot(BackgroundDoc, om, context))?.antigravityBudget?.[
                String(rootInput)
            ]?.length,
            1,
        );

        await handoff(call("manual outside boundary", escaping));
        await until(
            () => app.approvals.forConversation(builder.id).length === 1,
            "outside folder chip",
        );
        let pending = app.approvals.forConversation(builder.id)[0]!;

        assert.ok(pending.hostLaunch && pending.subject.endsWith("manual outside boundary"));
        const delegatesOf = app.bots.delegatesOf.bind(app.bots);
        const revoke: typeof delegatesOf = (bot, ...args) =>
            bot?.id === main.bot.id ? [] : delegatesOf(bot, ...args);
        const revoked = t.mock.method(app.bots, "delegatesOf", revoke);

        try {
            assert.equal(await app.answerApproval(pending.id, true, user), true);
            await until(() => !app.isBusy(builder.id), "revoked delegation settles");
            assert.match(await results(), /may no longer delegate it/);
            assert.equal((await runs(builder.id)).length, 1);
        } finally {
            revoked.mock.restore();
        }

        const realJudge = app.guard.judge;
        const realSpend = app.spend.check;
        let spendCap = false;

        try {
            await app.setExtensionEnabled(user, "guard.ts", true);

            app.guard.judge = async (tool, args) => {
                assert.notEqual(tool, "bash", "prompt prose is not a shell command");
                spendCap ||= tool === "antigravity" && args.message === "auto capped spend";

                if (tool === "antigravity" && args.message === "guard ask") {
                    return {
                        subject: "guard ask",
                        decision: { action: "ask", reason: "needs review", source: "fixture" },
                    };
                }

                if (tool === "antigravity" && args.message === "guard block") {
                    return {
                        subject: "guard block",
                        decision: {
                            action: "block",
                            reason: "blocked by fixture",
                            source: "fixture",
                            terminate: false,
                        },
                    };
                }

                return undefined;
            };

            await handoff(call("guard ask"));
            await until(
                () => app.approvals.forConversation(builder.id).length === 1,
                "Guard asks even with autonomy",
            );
            pending = app.approvals.forConversation(builder.id)[0]!;
            assert.match(pending.reason, /needs review/);
            await app.answerApproval(pending.id, false, user);
            await handoff(call("guard block"));
            await until(
                async () => (await results()).includes("Lancet Guard blocked this start"),
                "Guard blocks",
            );

            app.spend.check = (person, id) => {
                if (spendCap && id === builder.id) {
                    throw new Error("fixture execution spend cap");
                }

                return realSpend.call(app.spend, person, id);
            };

            await handoff(call("auto capped spend"));
            await until(
                async () => (await results()).includes("fixture execution spend cap"),
                "execution spend cap blocks",
            );
            assert.equal((await runs(builder.id)).length, 1);

            spendCap = false;
            const remembered = join(fakeDir, "delegated-card-remember");
            const unremembered = join(fakeDir, "delegated-card-once");

            mkdirSync(remembered, { recursive: true });
            mkdirSync(unremembered, { recursive: true });
            const manualInput = await handoff(call("remember this folder", remembered));

            await until(
                () => app.approvals.forConversation(builder.id).length === 1,
                "rememberable folder chip",
            );
            pending = app.approvals.forConversation(builder.id)[0]!;
            const grant = { mode: "delegated", bot: builder.bot.id, folder: remembered };

            assert.deepEqual(pending.hostRemember, grant);
            assert.equal("hostRemember" in approvalView(pending, 120, 120), false);
            assert.equal(
                await app.answerApproval(pending.id, true, user, false, { remember: true }),
                true,
            );
            await until(async () => (await runs(builder.id)).length === 2, "remembered run starts");
            await until(
                async () => (await runs(builder.id)).every((item) => item.status === "exited"),
                "remembered run exits",
            );
            const afterRemember = (await apiSettings("GET", app.config.ownerToken)).data;

            assert.deepEqual(afterRemember.delegatedAuto, delegatedAuto);
            assert.deepEqual(afterRemember.hostFolders, [grant]);
            assert.equal(
                (await app.harness.snapshot(BackgroundDoc, om, context))?.antigravityBudget?.[
                    String(manualInput)
                ],
                undefined,
                "checking eligibility to remember did not debit the autonomous budget",
            );
            const rememberedInput = await handoff(call("auto in remembered folder", remembered));

            await until(
                async () => (await runs(builder.id)).length === 3,
                "future run is autonomous",
            );
            assert.equal(app.approvals.forConversation(builder.id).length, 0);
            await until(
                async () => (await runs(builder.id)).every((item) => item.status === "exited"),
                "autonomous run exits",
            );
            assert.equal(
                (await app.harness.snapshot(BackgroundDoc, om, context))?.antigravityBudget?.[
                    String(rememberedInput)
                ]?.length,
                1,
                "paired autonomy still debits the Om budget",
            );

            await handoffTo(other, call("another allowed bot must ask", remembered));
            await until(
                () => app.approvals.forConversation(other.id).length === 1,
                "second bot asks",
            );
            assert.deepEqual(await runs(other.id), []);
            assert.equal(
                await app.answerApproval(
                    app.approvals.forConversation(other.id)[0]!.id,
                    false,
                    user,
                ),
                true,
            );

            const direct = sayAs(
                builder.id,
                `ag ${JSON.stringify(call("no delegated grant for direct work", remembered))}`,
            );
            const directCard = await externalCard(builder.id, direct);

            assert.deepEqual(directCard.hostRemember, { ...grant, mode: "direct" });
            assert.equal(await app.answerApproval(directCard.id, false, user), true);
            await direct;

            app.background.beforeSpawn = () => setSettings({ revokeHostFolders: [grant] });

            try {
                await handoff(call("pair removed before spawning", remembered));
                await until(
                    async () => (await results()).includes("autonomous Host policy changed"),
                    "last-mile grant revocation",
                );
                assert.equal((await runs(builder.id)).length, 3);
            } finally {
                app.background.beforeSpawn = undefined;
            }

            await handoff(call("allow once only", unremembered));
            await until(
                () => app.approvals.forConversation(builder.id).length === 1,
                "allow-once folder chip",
            );
            pending = app.approvals.forConversation(builder.id)[0]!;
            assert.equal(await app.answerApproval(pending.id, true, user), true);
            await until(async () => (await runs(builder.id)).length === 4, "allow-once run starts");
            await until(
                async () => (await runs(builder.id)).every((item) => item.status === "exited"),
                "allow-once run exits",
            );
            const afterOnce = (await apiSettings("GET", app.config.ownerToken)).data;

            assert.deepEqual(afterOnce.delegatedAuto, delegatedAuto);
            assert.deepEqual(afterOnce.hostFolders, []);
        } finally {
            app.guard.judge = realJudge;
            app.spend.check = realSpend;
            await app.setExtensionEnabled(user, "guard.ts", false);
            await setSettings({ delegatedAuto: DEFAULT_ANTIGRAVITY_SETTINGS.delegatedAuto });
        }
    },
);

test("a replayed steer cannot borrow the approval or effect of another payload", async () => {
    type Options = Parameters<typeof authorizeLaunch>[0];
    const memos = new Map<string, unknown>();
    const ids: string[] = [];
    const api = {
        conversationId: 1,
        taskId: 2,
        callId: "steer",
        memo: async (key: string, value: unknown, ctx?: unknown) => {
            if (ctx !== undefined && !memos.has(key)) {
                memos.set(key, value);
            }

            return memos.get(key);
        },
    } as unknown as Options["api"];
    const host = {
        hasExtension: () => false,
        approvals: {
            request: async ({ id }: { id: string }) => {
                ids.push(id);

                return { allow: true, by: "owner" };
            },
        },
    } as unknown as Options["host"];
    const turn = {
        execution: api.conversationId,
        scope: { kind: "delegated" as const, source: api.conversationId, receipt: "delegation-1" },
    };
    const state: Options["state"] = {
        payload: {
            operation: "steer",
            id: "1000000",
            text: "original full message",
            run: {
                folder: work,
                binary: fake,
                mode: "plan",
                model: "",
                sandbox: true,
                agent: "pi-worker",
                effort: "",
                autoCompact: "",
                timeLimitMinutes: 30,
            },
        },
        settings: { delegatedAuto: DEFAULT_DELEGATED_AUTO },
        guardCwd: work,
    };
    const check = () =>
        authorizeLaunch({
            host,
            api,
            context,
            turn,
            state,
            key: "steer",
            askDirect: false,
            refresh: async () => ({ turn, state }),
        });
    const original = await check();

    await original.recheck!();
    // Adding a remembered folder to delegatedAuto does not break replay binding or re-ask.
    state.settings = {
        delegatedAuto: { ...DEFAULT_DELEGATED_AUTO, allowedFolders: [work] },
    };
    await (
        await check()
    ).recheck!();
    assert.equal(
        ids.length,
        1,
        "same content reuses approval on replay even after delegatedAuto update",
    );
    state.payload.text += " tampered";
    const changed = await check();

    assert.equal(ids.length, 2, "changed text asks instead of borrowing the approval");
    assert.notEqual(ids[0], ids[1]);
    await assert.rejects(changed.recheck!(), /already prepared another Antigravity effect/);
});

test("rememberCandidate allows delegated bots (including dev-coordinator) and refuses Groups/disabled/caps", async () => {
    assert.ok(DEFAULT_DELEGATED_AUTO.bots.includes("builder"));
    assert.ok(DEFAULT_DELEGATED_AUTO.bots.includes("dev-coordinator"));

    const target = join(work, "remember-unit-folder");

    mkdirSync(target, { recursive: true });
    const baseRun = {
        folder: target,
        binary: fake,
        mode: "plan",
        model: "",
        sandbox: true,
        agent: "pi-worker",
        effort: "",
        autoCompact: "",
        timeLimitMinutes: 30,
    };
    const payload = { operation: "start" as const, run: baseRun, text: "do work" };
    const delegated = {
        execution: 1 as ConversationId,
        mainRoot: { source: 99 as ConversationId, input: 1 as SubmissionId },
        botId: "bot-uuid-1",
        profileId: "dev-coordinator",
        scope: { kind: "delegated" as const, source: 1 as ConversationId, receipt: "r1" },
    };

    assert.deepEqual(await rememberCandidate(delegated, DEFAULT_DELEGATED_AUTO, payload), {
        folder: target,
        addFolder: true,
    });
    assert.deepEqual(
        await rememberCandidate(
            { ...delegated, profileId: "custom-dev" },
            { ...DEFAULT_DELEGATED_AUTO, allowedFolders: [target] },
            payload,
        ),
        { folder: target, addFolder: false, botId: "custom-dev" },
    );
    assert.equal(
        await rememberCandidate(
            delegated,
            { ...DEFAULT_DELEGATED_AUTO, allowedFolders: [target] },
            payload,
        ),
        undefined,
    );
    assert.equal(
        await rememberCandidate(
            {
                ...delegated,
                scope: {
                    kind: "group",
                    source: 1 as ConversationId,
                    groupId: "g1",
                    request: "req-1",
                    audience: "a1",
                },
            },
            DEFAULT_DELEGATED_AUTO,
            payload,
        ),
        undefined,
    );
    assert.equal(
        await rememberCandidate(delegated, { ...DEFAULT_DELEGATED_AUTO, enabled: false }, payload),
        undefined,
    );
    assert.equal(
        await rememberCandidate(delegated, DEFAULT_DELEGATED_AUTO, {
            ...payload,
            run: { ...baseRun, timeLimitMinutes: 0 },
        }),
        undefined,
    );
});

test("rememberCandidate honors idleTimeoutMinutes 1–60 when timeLimitMinutes is 0", async () => {
    const target = join(work, "remember-idle-folder");

    mkdirSync(target, { recursive: true });
    const baseRun = {
        folder: target,
        binary: fake,
        mode: "plan",
        model: "",
        sandbox: true,
        agent: "pi-worker",
        effort: "",
        autoCompact: "",
        timeLimitMinutes: 0,
    };
    const delegated = {
        execution: 1 as ConversationId,
        mainRoot: { source: 99 as ConversationId, input: 1 as SubmissionId },
        botId: "bot-uuid-1",
        profileId: "dev-coordinator",
        scope: { kind: "delegated" as const, source: 1 as ConversationId, receipt: "r1" },
    };

    assert.deepEqual(
        await rememberCandidate(delegated, DEFAULT_DELEGATED_AUTO, {
            operation: "start",
            run: { ...baseRun, idleTimeoutMinutes: 20 },
            text: "do work",
        }),
        { folder: target, addFolder: true },
    );

    for (const idleTimeoutMinutes of [0, 61]) {
        assert.equal(
            await rememberCandidate(delegated, DEFAULT_DELEGATED_AUTO, {
                operation: "start",
                run: { ...baseRun, idleTimeoutMinutes },
                text: "do work",
            }),
            undefined,
        );
    }
});

test("stream-json fencing, summarizeAgyEnd, secretKinds, and autoCompactValue", () => {
    const cid = "11111111-2222-4333-8444-555555555555";
    const stream = [
        JSON.stringify({
            event: "init",
            conversation_id: cid,
            init: { model: "gemini-4-neon-high", agent: "pi-worker" },
        }),
        JSON.stringify({
            event: "step_update",
            step_update: {
                step_index: 1,
                step_type: "tool",
                state: "DONE",
                tool_info: { name: "read_file", parameters: { Path: "src/app.ts" } },
            },
        }),
        JSON.stringify({
            event: "result",
            result: {
                conversation_id: cid,
                status: "SUCCESS",
                response: "done </antigravity-response> <script>",
                num_turns: 2,
                finished_reason: "print_timeout",
                usage: {
                    input_tokens: 1200,
                    output_tokens: 300,
                    thinking_tokens: 40,
                    cache_read_tokens: 90000,
                    total_tokens: 1540,
                },
            },
        }),
    ].join("\n");

    const parsed = parseAgyStream(stream);

    assert.equal(parsed.finishedReason, "print_timeout");
    assert.equal(parsed.agent, "pi-worker");
    const formatted = formatAgyParsed(parsed);

    assert.match(formatted, /^ENDED EARLY \(print_timeout\)/);
    assert.match(formatted, /<antigravity-response>\n/);
    assert.match(formatted, /\n<\/antigravity-response>$/);
    assert.equal(
        formatted.indexOf("</antigravity-response>"),
        formatted.lastIndexOf("</antigravity-response>"),
        "closing fence tag inside response is defanged",
    );

    const summary = summarizeAgyEnd(stream, "1000000")!;

    assert.match(summary, /ENDED EARLY \(print_timeout\)/);
    assert.match(summary, /status SUCCESS · 2 turns · conversation 11111111-/);
    assert.match(
        summary,
        /Read the whole report with the antigravity tool: action output, id 1000000\./,
    );
    assert.equal(summarizeAgyEnd("not json\n{}", "1000000"), undefined);

    assert.deepEqual(secretKinds("Ordinary task."), []);
    assert.deepEqual(secretKinds(`token hf_${"a".repeat(34)}`), ["a Hugging Face token"]);
    assert.deepEqual(secretKinds(`use ghp_${"B".repeat(36)}`), ["a GitHub token"]);
    assert.deepEqual(secretKinds("-----BEGIN OPENSSH PRIVATE KEY-----"), ["a private key"]);
    assert.deepEqual(secretKinds(`sk-ant-${"c".repeat(30)}`), ["an API key"]);

    assert.equal(autoCompactValue(""), undefined);
    assert.equal(autoCompactValue("250K"), "250K");
    assert.equal(autoCompactValue("40%"), "40%");
    assert.throws(() => autoCompactValue("5000"), /at least 100K/);
    assert.throws(() => autoCompactValue("10%"), /at least 20%/);
});

const workerDir = join(
    dirname(fileURLToPath(import.meta.url)),
    "../../..",
    "src/server/extensions/antigravity/pi-worker",
);

function runWorkerHook(
    scriptName: string,
    stdinPayload: unknown,
    envOverrides: Record<string, string | undefined> = {},
) {
    const input = typeof stdinPayload === "string" ? stdinPayload : JSON.stringify(stdinPayload);
    const env: NodeJS.ProcessEnv = { ...process.env };

    delete env.PI_POCKET_AGY_INBOX;

    for (const [key, value] of Object.entries(envOverrides)) {
        if (value === undefined) {
            delete env[key];
        } else {
            env[key] = value;
        }
    }

    const result = spawnSync(process.execPath, [join(workerDir, scriptName)], {
        cwd: workerDir,
        input,
        env,
        encoding: "utf8",
        timeout: 5_000,
    });

    assert.equal(result.status, 0, `${scriptName} exited ${result.status}: ${result.stderr}`);
    const trimmed = result.stdout.trim();

    return trimmed === "" ? null : (JSON.parse(trimmed) as Record<string, unknown>);
}

test("pi-worker hooks, installWorker (serialized & foreign-safe)", async () => {
    const hooks = JSON.parse(readFileSync(join(workerDir, "hooks.json"), "utf8")) as {
        "pi-worker-steering": { PreInvocation: unknown[]; Stop: unknown[] };
        "pi-worker-guards": { PreToolUse: { matcher: string }[] };
    };

    assert.equal(hooks["pi-worker-steering"].PreInvocation.length, 1);
    assert.equal(hooks["pi-worker-steering"].Stop.length, 1);
    assert.equal(hooks["pi-worker-guards"].PreToolUse[0]?.matcher, "run_command");

    const cid = "11111111-2222-3333-4444-555555555555";
    const inbox = mkdtempSync(join(root, "worker-inbox-"));
    const convDir = join(inbox, cid);

    mkdirSync(convDir, { recursive: true });
    writeFileSync(join(inbox, "stray.json"), JSON.stringify({ from: "Pi", message: "stray" }));
    writeFileSync(
        join(convDir, "0001.json"),
        JSON.stringify({ ts: 1, from: "the owner, in the run viewer", message: "Focus on tests." }),
    );

    const injected = runWorkerHook(
        "pre-invocation.mjs",
        { conversationId: cid },
        { PI_POCKET_AGY_INBOX: inbox },
    ) as { injectSteps: { userMessage: string }[] };

    assert.match(
        injected.injectSteps[0]!.userMessage,
        /\[Mid-run update from the owner\]:\nFocus on tests\./,
    );
    assert.equal(existsSync(join(convDir, "delivered", "0001.json")), true);
    assert.equal(existsSync(join(inbox, "stray.json")), true);

    writeFileSync(
        join(convDir, "0002.json"),
        JSON.stringify({ ts: 2, from: "Pi", message: "Wait before stopping." }),
    );
    assert.deepEqual(
        runWorkerHook(
            "stop.mjs",
            { conversationId: cid, continuationActive: true },
            { PI_POCKET_AGY_INBOX: inbox },
        ),
        {},
    );
    const cont = runWorkerHook(
        "stop.mjs",
        { conversationId: cid, continuationActive: false },
        { PI_POCKET_AGY_INBOX: inbox },
    ) as { decision: string; reason: string };

    assert.equal(cont.decision, "continue");
    assert.match(cont.reason, /arrived before exit/);

    // A message queued over 30 days ago is neither delivered nor deleted.
    const stale = join(convDir, "0003.json");
    const old = new Date(Date.now() - 35 * 24 * 60 * 60 * 1000);

    writeFileSync(stale, JSON.stringify({ ts: 3, from: "Pi", message: "Too late." }));
    utimesSync(stale, old, old);
    runWorkerHook("pre-invocation.mjs", { conversationId: cid }, { PI_POCKET_AGY_INBOX: inbox });
    assert.equal(existsSync(stale), true);

    const denied = runWorkerHook("pre-tool-use.mjs", {
        toolCall: { name: "run_command", args: { CommandLine: "nohup node server.js &" } },
    });

    assert.equal(denied?.decision, "deny");
    assert.equal(
        runWorkerHook("pre-tool-use.mjs", {
            toolCall: { name: "run_command", args: { CommandLine: 'grep "setsid" src/app.ts' } },
        }),
        null,
    );

    // installWorker installs once, updates its own copy, leaves foreign copies alone, and serializes races.
    const agents = mkdtempSync(join(root, "agy-agents-"));

    assert.deepEqual(await Promise.all([installWorker(agents), installWorker(agents)]), [
        "installed",
        "current",
    ]);
    writeFileSync(join(agents, "pi-worker", "agent.md"), "tampered");
    assert.equal(await installWorker(agents), "installed");

    const foreign = mkdtempSync(join(root, "agy-foreign-"));

    mkdirSync(join(foreign, "pi-worker"), { recursive: true });
    writeFileSync(join(foreign, "pi-worker", "agent.md"), "owner custom");
    assert.equal(await installWorker(foreign), "foreign");
    assert.equal(readFileSync(join(foreign, "pi-worker", "agent.md"), "utf8"), "owner custom");
});

test(
    "resume sidecar survives background eviction, steer works for pi-worker, and owner-only viewer/diff routes work",
    { skip },
    async () => {
        await setSettings({ binary: fake, approve: "auto", agent: "", worker: false });
        const id = await session();
        const ownerCookie = await cookieFor(app.config.ownerToken);

        // 1. Structured run: stream-json output fencing, summary end notice, and evicted resume sidecar.
        await sayAs(id, `ag ${JSON.stringify({ action: "start", task: "STRUCTURED run one" })}`);
        await until(async () => (await runs(id))[0]?.status === "exited", "structured run ends");
        await waitIdle(id);
        const first = (await runs(id))[0]!;

        assert.equal(readFileSync(inboxEnvFile, "utf8"), "");
        const firstUuid = `00000000-0000-4000-8000-${readFileSync(convCountFile, "utf8").padStart(12, "0")}`;

        await sayAs(id, `ag ${JSON.stringify({ action: "output", id: first.id })}`);
        const outAnswer = await latestAnswer(id);

        assert.match(outAnswer, /<antigravity-response>/);
        assert.match(outAnswer, /structured done/);
        assert.match(
            (await modelTexts(app, id)).join("\n"),
            new RegExp(
                `Read the whole report with the antigravity tool: action output, id ${first.id}`,
            ),
        );

        // Simulate eviction from the 20-task BackgroundDoc: the sidecar still lets this session resume by run id.
        await app.harness.commit(async (tx) => {
            const doc = await tx.doc(BackgroundDoc, id);

            delete doc.items[first.id];
        }, context);
        assert.equal((await runs(id)).length, 0, "run evicted from BackgroundDoc");

        await sayAs(
            id,
            `ag ${JSON.stringify({ action: "start", task: "STRUCTURED resumed after eviction", resume: first.id })}`,
        );
        assert.match(await latestAnswer(id), new RegExp(`continuing conversation ${firstUuid}`));
        await until(async () => (await runs(id))[0]?.status === "exited", "evicted resume ends");
        await waitIdle(id);

        // 2. Steer: refused for non-pi-worker, accepted for pi-worker, and owner-only HTTP viewer/steer/diff routes.
        await setSettings({ agent: "pi-worker" });
        await sayAs(
            id,
            `ag ${JSON.stringify({ action: "start", task: "STRUCTURED WAIT worker" })}`,
        );
        await until(
            async () => (await runs(id)).some((r) => r.status === "running"),
            "worker running",
        );
        const workerRun = (await runs(id)).find((r) => r.status === "running")!;

        assert.match(readFileSync(inboxEnvFile, "utf8"), /antigravity\/inbox$/);
        // Missing sidecar after restart: the durable binding is enough for steer and the viewer.
        rmSync(join(app.dataDir, "antigravity", String(id), workerRun.id + ".agent"), {
            force: true,
        });

        // Refuse secrets in steer.
        await sayAs(
            id,
            `ag ${JSON.stringify({ action: "steer", id: workerRun.id, message: `secret hf_${"z".repeat(34)}` })}`,
        );
        assert.match(await latestAnswer(id), /Hugging Face token/);

        // Queue steer via tool.
        await until(async () => {
            await sayAs(
                id,
                `ag ${JSON.stringify({ action: "steer", id: workerRun.id, message: "Keep it lean." })}`,
            );

            return /Queued for Antigravity run/.test(await latestAnswer(id));
        }, "steer queued");

        // Owner HTTP routes: agents, runs, steps (incremental), steer, diff, and background source.
        const agentsRes = await fetch(`${baseUrl}/api/x/antigravity/agents`, {
            headers: { cookie: ownerCookie, "X-Nadi": "1" },
        });

        assert.equal(agentsRes.status, 200);
        const agentsData = (await agentsRes.json()) as { agents: { id: string }[] };

        assert.ok(agentsData.agents.some((a) => a.id === "pi-worker"));

        const bgRes = await fetch(`${baseUrl}/api/c/${id}/background`, {
            headers: { cookie: ownerCookie, "X-Nadi": "1" },
        });
        const bgData = (await bgRes.json()) as { tasks: { id: string; source: string | null }[] };

        assert.equal(bgData.tasks.find((t) => t.id === workerRun.id)?.source, "antigravity");

        const stepsRes = await fetch(
            `${baseUrl}/api/x/antigravity/runs/${id}/${workerRun.id}/steps?since=0&tail=300`,
            { headers: { cookie: ownerCookie, "X-Nadi": "1" } },
        );

        assert.equal(stepsRes.status, 200);
        const stepsData = (await stepsRes.json()) as {
            gen: string;
            rev: number;
            steer: { can: boolean };
            steers: { message: string }[];
            meta: { agent?: string };
        };

        assert.equal(stepsData.meta.agent, "pi-worker");
        assert.equal(stepsData.steer.can, true);
        assert.ok(stepsData.steers.some((s) => s.message === "Keep it lean."));

        const viewerSteer = await fetch(
            `${baseUrl}/api/x/antigravity/runs/${id}/${workerRun.id}/steer`,
            {
                method: "POST",
                headers: {
                    cookie: ownerCookie,
                    "X-Nadi": "1",
                    "content-type": "application/json",
                },
                body: JSON.stringify({ message: "Owner steer from viewer" }),
            },
        );

        assert.equal(viewerSteer.status, 200);

        // Guest and session-scoped tokens CANNOT access any new Antigravity viewer / steer / diff / agents routes.
        const addedGuest = app.config.addUser("ViewerGuest", "guest");
        const addedScoped = app.config.addUser("ScopedViewer", "guest", [String(id)]);

        try {
            const guestCookie = await cookieFor(addedGuest.token);
            const scopedCookie = await cookieFor(addedScoped.token);

            for (const [label, cookie] of [
                ["guest", guestCookie],
                ["scoped", scopedCookie],
            ] as const) {
                for (const [method, path] of [
                    ["GET", "/api/x/antigravity/agents"],
                    ["GET", `/api/x/antigravity/runs/${id}`],
                    ["GET", `/api/x/antigravity/runs/${id}/${workerRun.id}/steps`],
                    ["POST", `/api/x/antigravity/runs/${id}/${workerRun.id}/steer`],
                    ["POST", `/api/x/antigravity/runs/${id}/${workerRun.id}/stop`],
                    ["GET", `/api/x/antigravity/runs/${id}/${workerRun.id}/diff?path=foo.txt`],
                ] as const) {
                    const denied = await fetch(`${baseUrl}${path}`, {
                        method,
                        headers: {
                            cookie,
                            "X-Nadi": "1",
                            ...(method === "POST" ? { "content-type": "application/json" } : {}),
                        },
                        ...(method === "POST" ? { body: JSON.stringify({ message: "hi" }) } : {}),
                    });

                    assert.equal(denied.status, 404, `${label} denied on ${method} ${path}`);
                }
            }
        } finally {
            app.config.removeUser(addedGuest.user.id);
            app.config.removeUser(addedScoped.user.id);
        }

        // Stop via owner viewer route.
        const stopRes = await fetch(
            `${baseUrl}/api/x/antigravity/runs/${id}/${workerRun.id}/stop`,
            {
                method: "POST",
                headers: { cookie: ownerCookie, "X-Nadi": "1", "content-type": "application/json" },
                body: "{}",
            },
        );

        assert.equal(stopRes.status, 200);
        assert.equal(((await stopRes.json()) as { status: string }).status, "stopped");
        await setSettings({ agent: "" });
    },
);

test("fileDiff handles staged file in a new git repo with no HEAD (#483) and refuses outside paths", async () => {
    const repo = mkdtempSync(join(root, "agy-new-repo-"));

    assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo }).status, 0);
    writeFileSync(join(repo, "staged.txt"), "hello\nworld\n");
    assert.equal(spawnSync("git", ["add", "staged.txt"], { cwd: repo }).status, 0);

    const diff = await fileDiff(repo, "staged.txt");

    assert.equal(diff.state, "modified");
    assert.equal(diff.added, 2);
    assert.equal(diff.removed, 0);
    assert.match(diff.diff, /\+hello/);

    await assert.rejects(fileDiff(repo, "../outside.txt"), /not inside the session's folder/i);
});

test("private run continuity needs the same owner, requester and chat; direct resume never guesses Group scope", async () => {
    const source = 12 as ConversationId;
    const scope = {
        kind: "delegated" as const,
        receipt: "r1",
        source,
        requesterChat: 11 as ConversationId,
        requesterBot: "om",
    };
    const turn = { ownerId: "owner", execution: source, scope: { ...scope, receipt: "r2" } };
    const item = {
        id: "123abcd",
        requestedBy: "owner",
        antigravity: { scope, folder: work },
    } as Parameters<typeof ownsRun>[1];

    assert.ok(ownsRun(turn, item));

    for (const change of [
        { requesterBot: "other-bot" },
        { requesterChat: 10 as ConversationId },
        { source: 13 as ConversationId },
    ]) {
        assert.ok(!ownsRun({ ...turn, scope: { ...turn.scope, ...change } }, item));
    }

    assert.ok(!ownsRun(turn, { ...item, requestedBy: "guest" }));
    const dir = mkdtempSync(join(root, "resume-scope-"));
    const conversation = "00000000-0000-4000-8000-000000000022";
    const file = keptFileFor(dir, item.id, true);
    const read = async () => conversation;
    const group = { ...item, antigravity: { scope: { kind: "group" } } } as typeof item;

    for (const key of [item.id, conversation]) {
        const target = { conversation, folder: work };

        for (const scoped of [true, false]) {
            assert.deepEqual(await resolveResumeTarget(key, dir, [item], read, scoped), target);
        }

        for (const data of [conversation, JSON.stringify({ ...target, scopeKind: "group" })]) {
            writeFileSync(file, data);
            await assert.rejects(resolveResumeTarget(key, dir, [group], read, false));
        }

        writeFileSync(file, JSON.stringify({ ...target, scopeKind: "delegated" }));
        assert.deepEqual(await resolveResumeTarget(key, dir, [], read, false), target);
    }
});
