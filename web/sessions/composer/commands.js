// Slash commands in the message box ("/compact", "/model sonnet", …). They run here in the app and are never sent to Pi.
import { browserAvailable, openInBrowser, toggleBrowser } from "../../browser/browser.js";
import { filesAvailable, toggleFiles } from "../../files/files-panel.js";
import { buildRenamePatch, planTagCommand } from "../list/session-kind.js";
import { branchAvailable } from "../settings/branch.js";
import { matchesModel } from "../../models/model-picker.js";
import { chatSpeedAvailable, FAST_UNAVAILABLE } from "../../models/fast.js";
import { memoryAvailable, remember } from "../context/memory.js";
import { startUrlDownload } from "../../shell/downloads.js";
import { togglePeeks } from "../../shell/peeks.js";
import { askMainBot, mainBot, toMainBot } from "../../extensions/nadi.js";
import {
    actions,
    collab,
    navigate,
    notify,
    openSettings,
    openSheet,
    openShelf,
    scoped,
    store,
    uiOf,
} from "../stream/store.js";
import {
    BASE_LOOK,
    BASE_LOOK_NAME,
    chooseLook,
    chooseTheme,
    folderPaletteIds,
    lookIds,
    paletteOf,
    THEMES,
} from "../../appearance/theme.js";
import { trustAvailable } from "../../access/trust.js";
import {
    copyText,
    formatTokens,
    formatWhen,
    modelLabel,
    replyText,
    shortPath,
} from "../../shell/ui.js";

const agent = () => store.state.view.agent;
const isSession = () => store.state.view.conversation?.kind === "session";

/** Scheduled messages need their extension, which the owner can turn off, and a session; so do goals. */
export const schedulesAvailable = () =>
    isSession() && store.state.server?.extensions?.includes("pocket-schedules") === true;
const goalsAvailable = () =>
    isSession() && store.state.server?.extensions?.includes("pocket-goals") === true;

/** Webhooks need the triggers extension; so does watching a PR. */
export const triggersOn = () =>
    store.state.server?.extensions?.includes("pocket-triggers") === true;
export const watchAvailable = () => isSession() && triggersOn();

/** Watch this session's pull request (its branch's, or `pr`), and say what that means. */
export async function watchPr(pr) {
    const { number } = await actions.watchPr(pr);

    notify(
        "info",
        `Watching PR #${number}: Pi hears when its checks fail, it has conflicts, or reviewers comment, until it is merged.`,
    );
}

/** How long a list of prompt templates is used before it is fetched again: someone may be writing one. */
const TEMPLATES_FOR_MS = 30_000;

/**
 * Fetch Pi's prompt templates for this conversation, unless a fresh list is here. Call when someone types a command. A
 * list is for a folder too: the session moved (`/cwd`, a worktree) has another project's templates and skills.
 */
export function loadTemplates() {
    const id = store.state.conversationId;
    const cwd = store.state.view.agent?.cwd;
    const cached = store.state.templates;
    const same = cached?.conversationId === id && cached?.cwd === cwd;

    if (id === null || (same && Date.now() - cached.at < TEMPLATES_FOR_MS)) {
        return;
    }

    const loading = { conversationId: id, cwd, at: Date.now(), list: same ? cached.list : [] };

    store.set({ templates: loading });
    actions.prompts().then(
        (list) =>
            store.state.templates === loading && store.set({ templates: { ...loading, list } }),
        (error) => {
            if (store.state.templates === loading) {
                store.set({ templates: null });

                if (
                    error.status === 503 &&
                    store.state.conversationId === id &&
                    store.state.view.agent?.cwd === cwd
                ) {
                    notify("warning", error.message);
                }
            }
        },
    );
}

/** The prompt templates and skills (`skill:name`) known for this conversation, as entries like the app's commands. */
function templates() {
    const cached = store.state.templates;

    if (
        cached?.conversationId !== store.state.conversationId ||
        cached.cwd !== store.state.view.agent?.cwd
    ) {
        return [];
    }

    return cached.list.map((template) => ({
        name: template.name,
        args: template.argumentHint ?? "",
        description: template.description,
        template: true,
        skill: template.skill === true,
    }));
}

/** A path as the conversation means it: absolute, `~/…`, or relative to its working directory. */
function pathFrom(arg) {
    if (arg.startsWith("/") || arg.startsWith("~")) {
        return arg;
    }

    const cwd = agent()?.cwd ?? store.state.server?.defaultCwd ?? "~";

    return `${cwd.replace(/\/$/, "")}/${arg}`;
}

/** Exact ids and names win; if only the provider is ambiguous keep the target's provider. */
function matchingModels(query, provider) {
    const needle = query.toLowerCase();
    const { models } = store.state;
    const exact = models.filter((model) =>
        [`${model.provider}/${model.id}`, model.id, model.name].some(
            (each) => each.toLowerCase() === needle,
        ),
    );
    const found = exact.length ? exact : models.filter((model) => matchesModel(model, query));

    if (found.length > 1 && found.every((model) => model.id === found[0].id)) {
        const current = found.find((model) => model.provider === provider);

        if (current) {
            return [current];
        }
    }

    return found;
}

function modelCommand(arg, { agent: selected, open, configure }) {
    if (arg === "") {
        return open();
    }

    const found = matchingModels(arg, selected?.model?.provider);

    if (found.length !== 1) {
        if (found.length === 0) {
            notify("info", `No model matches “${arg}”.`);
        }

        return open(found.length ? arg : "");
    }

    return configure({ model: { provider: found[0].provider, modelId: found[0].id } });
}

function thinkingCommand(arg, { agent: selected, open, configure }) {
    if (arg === "") {
        return open();
    }

    const levels = selected?.levels ?? ["off"];
    const level = arg.toLowerCase();

    if (!levels.includes(level)) {
        throw new Error(
            levels.length > 1
                ? `Thinking can be ${levels.join(", ")}.`
                : `${modelLabel(selected)} does not think.`,
        );
    }

    return configure({ thinkingLevel: level });
}

async function fastCommand(arg, { agent: selected, fastAllowed, configure }) {
    const choice = arg.toLowerCase();

    if (!["", "on", "off"].includes(choice)) {
        throw new Error("Use /fast, /fast on, or /fast off.");
    }

    if (!fastAllowed) {
        throw new Error("Fast is not available in this chat.");
    }

    const next =
        choice === "on" || (choice === "" && selected?.speed !== "fast") ? "fast" : "normal";

    if (next === "fast" && !selected?.fastSupported) {
        throw new Error(FAST_UNAVAILABLE);
    }

    await configure({ speed: next });
}

const selectionCommands = { model: modelCommand, thinking: thinkingCommand, fast: fastCommand };

export function draftSelectionCommand(text) {
    const match = /^\/(model|thinking|fast)(?:\s+([\s\S]*))?$/i.exec(text.trim());

    if (!match) {
        return null;
    }

    const run = selectionCommands[match[1].toLowerCase()];

    return (target) => run((match[2] ?? "").trim(), target);
}

function roomSelectionCommand(name) {
    return (arg, _requestId, act = actions, id = store.state.conversationId) => {
        if (store.state.sessions.some((session) => session.id === id && session.groupRoom)) {
            throw new Error("This Group picks the model.");
        }

        return selectionCommands[name](arg, {
            agent: uiOf(id).view.agent,
            fastAllowed: chatSpeedAvailable(id),
            open: (query) => openSheet({ type: "model", conversationId: id, query }),
            configure: act.configure,
        });
    };
}

async function newSession(arg) {
    const cwd = arg === "" ? agent()?.cwd : pathFrom(arg);
    const created = await actions.createSession(cwd);

    navigate(created.id);
}

function currentSession() {
    const conversation = store.state.view.conversation;

    if (!conversation) {
        return null;
    }

    return store.state.sessions?.find((each) => each.id === conversation.id) ?? conversation;
}

async function renameSession(arg) {
    if (arg === "") {
        return openSheet({ type: "rename" });
    }

    await actions.updateSession(
        store.state.view.conversation.id,
        buildRenamePatch(arg, currentSession()),
    );
}

async function tagSession(arg) {
    const plan = planTagCommand(arg, currentSession());

    if (plan.type === "open-rename") {
        return openSheet({ type: "rename" });
    }

    if (plan.type === "needs-title") {
        openSheet({ type: "rename" });
        notify("info", plan.message);

        return;
    }

    await actions.updateSession(store.state.view.conversation.id, plan.patch);
    notify("info", plan.message);
}

async function copyLast() {
    const { view } = store.state;

    for (let index = view.order.length - 1; index >= 0; index--) {
        const entry = view.entries.get(view.order[index]);

        if (entry?.kind !== "assistant") {
            continue;
        }

        const text = replyText(entry).trim();

        if (text === "") {
            continue;
        }

        await copyText(text);

        return notify("info", "Copied Pi’s last reply.");
    }

    notify("info", "Pi has not replied yet.");
}

function showSession() {
    const { view, server } = store.state;
    const stats = view.stats ?? {};
    const window = view.agent?.contextWindow;
    const level =
        view.agent?.reasoning && view.agent.thinkingLevel !== "off"
            ? ` (${view.agent.thinkingLevel})`
            : "";
    const parts = [`${modelLabel(view.agent)}${level}`];

    if (window) {
        parts.push(
            `context ${Math.round(((stats.contextTokens ?? 0) / window) * 100)}% of ${formatTokens(window)}`,
        );
    }

    parts.push(`$${(stats.cost ?? 0).toFixed(2)}`, shortPath(view.agent?.cwd, server?.home));
    notify("info", parts.join(" · "));
}

/**
 * `args` in brackets is optional. `available` hides a command where it does not apply. Keep the names the same as
 * `BUILT_IN_COMMANDS` in `src/server/extension-runtime/extension-web.ts`, which keeps them from extensions' commands.
 */
const COMMANDS = [
    {
        name: "reload",
        description: "Reload the agent file for this chat only",
        available: () => store.state.me?.role === "owner" && !scoped() && isSession(),
        run: () => actions.reloadAgentFile(),
    },
    {
        name: "return",
        description: "Write a summary into the fork's private origin and open it",
        available: () =>
            store.state.me?.role === "owner" &&
            !scoped() &&
            store.state.view.conversation?.forkedFrom !== undefined,
        run: async () => {
            const { id } = await actions.returnFromFork();

            navigate(id);
        },
    },
    {
        name: "compact",
        args: "[what to keep]",
        description: "Summarize older messages to free up context",
        run: (arg) => actions.compact(arg || undefined),
    },
    {
        name: "reset",
        args: "[handoff note]",
        description: "Start a new context: Pi starts fresh, history stays",
        run: (arg) => actions.reset(arg || undefined),
    },
    {
        name: "clear",
        description: "Clear Pi's context: a new context with no handoff note, history stays",
        run: async () => {
            await actions.reset();
            notify("info", "Context cleared. Pi starts fresh from the next message.");
        },
    },
    {
        name: "instructions",
        args: "[text]",
        description: "Set what Pi is told with every message here",
        available: isSession,
        run: (arg) =>
            arg === "" ? openSheet({ type: "instructions" }) : actions.setInstructions(arg),
    },
    {
        name: "model",
        args: "[name]",
        description: "Switch the model",
        run: roomSelectionCommand("model"),
    },
    {
        name: "thinking",
        args: "[level]",
        description: "Set the thinking level",
        run: roomSelectionCommand("thinking"),
    },
    {
        name: "fast",
        args: "[on|off]",
        description: "Toggle Fast for this chat",
        available: chatSpeedAvailable,
        run: roomSelectionCommand("fast"),
    },
    {
        name: "new",
        args: "[folder]",
        description: "Start a new session in this folder",
        available: () => !scoped(),
        run: newSession,
    },
    {
        name: "name",
        args: "[title]",
        description: "Rename this session",
        available: isSession,
        run: renameSession,
    },
    {
        name: "tag",
        args: "[s|m|l|-] [open|done|later|wait|drop]",
        description: "Set session effort or status, or open Rename",
        available: isSession,
        run: tagSession,
    },
    {
        name: "cwd",
        args: "[folder]",
        description: "Change the working directory",
        run: (arg) =>
            arg === ""
                ? openSheet({ type: "cwd", mode: "change" })
                : actions.configure({ cwd: pathFrom(arg) }),
    },
    {
        name: "schedule",
        args: "<when> <message>",
        description:
            "Send Pi a message later or on repeat: in 2h …, tomorrow 9:00 …, every weekday 8:00 …",
        available: schedulesAvailable,
        run: async (arg) => {
            if (arg === "") {
                return openSheet({ type: "schedules" });
            }

            const added = await actions.schedule(arg);

            notify("info", `Scheduled for ${formatWhen(added.next)}.`);
        },
    },
    {
        name: "remember",
        args: "<lesson>",
        description: "Keep a lesson for Pi in every session of this project",
        available: () => memoryAvailable() && store.state.me?.role !== "viewer",
        run: async (arg) => {
            if (arg === "") {
                return openSheet({ type: "memory" });
            }

            const lesson = await remember(arg);

            notify(
                "info",
                lesson.pending
                    ? "Remembered. Pi uses it once the owner approves it."
                    : "Remembered. Pi gets it from its next message.",
            );
        },
    },
    {
        name: "until",
        args: "<command>",
        description: "Pi keeps going until a check passes, such as npm test (5 checks at most)",
        available: goalsAvailable,
        run: async (arg) => {
            if (arg === "") {
                throw new Error("Say which command has to pass, such as /until npm test.");
            }

            await actions.setGoal(arg);
            notify("info", `Pi keeps going until ${arg} passes, checked after each answer.`);
        },
    },
    {
        name: "watch",
        args: "[PR number or URL]",
        description:
            "Watch this session's pull request: Pi fixes failed checks and answers reviews until it is merged",
        available: watchAvailable,
        run: (arg) => watchPr(arg),
    },
    { name: "stop", description: "Stop the current run", run: () => actions.abort() },
    { name: "copy", description: "Copy Pi’s last reply", run: copyLast },
    {
        name: "find",
        args: "[text]",
        description: "Find in this session’s messages",
        run: (arg) => openSheet({ type: "find", query: arg }),
    },
    { name: "session", description: "Show the model, context use, and cost", run: showSession },
    {
        name: "export",
        description: "Download this conversation as Markdown",
        run: () => {
            void startUrlDownload({
                url: `/api/c/${store.state.view.conversation.id}/export`,
                filename: "conversation.md",
                copyable: true,
            });
        },
    },
    {
        name: "resume",
        description: "Switch to another session",
        run: () => store.set({ drawer: true }),
    },
    {
        name: "chat",
        description: "Open the people chat",
        available: collab,
        run: () => openSheet({ type: "chat" }),
    },
    {
        name: "browser",
        args: "[address]",
        description: "Open the browser Pi uses, or an address in it, such as localhost:5173",
        available: browserAvailable,
        run: (arg) => (arg === "" ? toggleBrowser() : openInBrowser(arg)),
    },
    {
        name: "files",
        description: "Show or hide the Files tile: the folder's files, and what changed",
        available: filesAvailable,
        run: () => toggleFiles("files"),
    },
    {
        name: "changes",
        description: "Review the folder's uncommitted changes, file by file",
        available: filesAvailable,
        run: () => toggleFiles("changes"),
    },
    {
        name: "branch",
        args: "[name]",
        description: "Switch the folder to another git branch, or make one",
        available: branchAvailable,
        run: (arg) => openSheet({ type: "branch", query: arg }),
    },
    {
        name: "om",
        args: "[message]",
        description: "Go to your main bot or send it something from here",
        available: () =>
            mainBot() !== undefined &&
            !templates().some((item) => item.name.toLowerCase() === "om") &&
            !store.state.server?.extensionCommands?.some((item) => item.name === "om"),
        run: (arg) => (arg === "" ? toMainBot() : askMainBot(arg)),
    },
    {
        name: "peek",
        description: "Show or hide peek tiles: other sessions' live work beside this one",
        available: () => store.state.server?.peeks === true,
        run: () => togglePeeks(),
    },
    {
        name: "artifacts",
        description: "Show artifacts",
        run: () => openShelf({ tab: "artifacts" }),
    },
    {
        name: "login",
        description: "Sign in to a model provider",
        run: () => openSheet({ type: "providers" }),
    },
    { name: "settings", description: "Open Settings", run: () => openSettings() },
    {
        name: "trust",
        description: "Whether Pi trusts this project, for its own skills",
        available: trustAvailable,
        run: () => openSheet({ type: "trust" }),
    },
    {
        name: "theme",
        args: "[name]",
        description:
            "Change the theme or the colors: a theme, an Omarchy palette, or desktop to follow yours",
        run: setTheme,
    },
];

/**
 * `/theme lantern` (a theme folder), `/theme gruvbox`, `/theme rose`, `/theme desktop` (colors); without a name, the
 * Appearance sheet. A theme's name wins over colors' of the same name.
 */
function setTheme(arg) {
    if (arg === "") {
        return openSheet({ type: "appearance" });
    }

    const needle = arg.toLowerCase().replace(/\s+/g, "-");
    const words = arg.toLowerCase();
    // Skip broken themes: selecting one would leave the app on Nadi's built-in theme.
    const looks = lookIds().flatMap((id) => {
        const listed = store.state.themeList?.find((each) => each.id === id);

        return id === BASE_LOOK || listed?.usable
            ? [{ id, name: id === BASE_LOOK ? BASE_LOOK_NAME : (listed?.name ?? id) }]
            : [];
    });
    // Offer the desktop's colors only where the server has a desktop.
    const desktop = paletteOf("desktop").desktop === true;
    const palettes = [
        ...(desktop ? ["desktop"] : []),
        ...Object.keys(THEMES),
        ...folderPaletteIds(),
    ].map((id) => ({
        id,
        name: id === "desktop" ? "desktop" : paletteOf(id).name,
    }));
    const find = (list) =>
        list.find((each) => each.id === needle) ??
        list.find(
            (each) => each.id.startsWith(needle) || each.name.toLowerCase().startsWith(words),
        );
    const look = find(looks);

    if (look) {
        chooseLook(look.id);
        notify("info", `Theme: ${look.name}.`);

        return;
    }

    const palette = find(palettes);

    if (!palette) {
        const some = [
            "pocket",
            ...Object.keys(THEMES).slice(0, 3),
            ...(desktop ? ["desktop"] : []),
        ];

        throw new Error(
            `No theme or colors called “${arg}”. Try ${some.slice(0, -1).join(", ")}, or ${some.at(-1)}.`,
        );
    }

    chooseTheme(palette.id);
    notify("info", `Colors: ${palette.id === "desktop" ? "follow your desktop" : palette.name}.`);
}

/** Extensions' commands this person may run (`hello` lists them). A prompt template of the same name keeps it. */
function extensionCommands() {
    const prompts = new Set(templates().map((template) => template.name));

    return (store.state.server?.extensionCommands ?? [])
        .filter((command) => !prompts.has(command.name))
        .map((command) => ({
            ...command,
            extension: true,
            run: async (args, requestId) => {
                const result = await actions.extensionCommand(command.id, args, requestId);

                if (result?.type === "toast") {
                    notify(result.level, result.message);
                }
            },
        }));
}

const available = () => [
    ...COMMANDS.filter((command) => command.available?.() ?? true),
    ...extensionCommands(),
];

/**
 * A room beside the open chat (a Scratch, a pane) offers only these: they act on its own chat (`act`). The others act
 * on the open chat, its folder, schedules or sharing, and are refused there.
 */
const ROOM_COMMANDS = [
    {
        name: "compact",
        args: "[what to keep]",
        description: "Summarize older messages to free up context",
        run: (arg, requestId, act) => act.compact(arg || undefined),
    },
    {
        name: "stop",
        description: "Stop the current run",
        run: (arg, requestId, act) => act.abort(),
    },
];

/**
 * The command a message runs, or null for a message to Pi (such as one starting with a path like /etc/hosts). In a
 * room (`room`), another of the app's commands is refused rather than sent to Pi as words.
 */
export function parseCommand(text, room = false) {
    const match = /^\/([a-z][\w-]*)(?:\s+([\s\S]*))?$/i.exec(text.trim());

    if (!match) {
        return null;
    }

    const name = match[1].toLowerCase();

    if (room) {
        const own =
            ROOM_COMMANDS.find((each) => each.name === name) ??
            (Object.hasOwn(selectionCommands, name)
                ? COMMANDS.find((each) => each.name === name)
                : undefined);
        const refused = {
            name,
            run: () => Promise.reject(new Error(`/${name} works in the main chat only.`)),
        };

        return own
            ? { command: own, arg: (match[2] ?? "").trim() }
            : available().some((each) => each.name === name) || name === "noid"
              ? { command: refused, arg: "" }
              : null;
    }

    const command =
        name === "noid" && mainBot() !== undefined
            ? COMMANDS.find((each) => each.name === "om")
            : available().find((each) => each.name === name);

    return command ? { command, arg: (match[2] ?? "").trim() } : null;
}

/** The prompt template a message to Pi starts with, or null. The app's own commands come first. */
export function parseTemplate(text) {
    const match = /^\/(\S+)(?:\s|$)/.exec(text.trim());

    if (!match || parseCommand(text)) {
        return null;
    }

    return templates().find((template) => template.name === match[1]) ?? null;
}

/** Commands to offer while someone types a command name: "/" lists them all, then Pi's prompt templates and skills. */
export function suggestCommands(text, room = false) {
    const match = /^\/([\w:-]*)$/.exec(text);

    if (!match) {
        return [];
    }

    const prefix = match[1].toLowerCase();
    const own = room ? ROOM_COMMANDS : available();
    const commands = [
        ...own,
        ...templates().filter((template) => !own.some((command) => command.name === template.name)),
    ];
    const starts = commands.filter((each) => each.name.startsWith(prefix));
    // Two letters or more also find names that contain them: "/py" finds /copy.
    const contains =
        prefix.length < 2
            ? []
            : commands.filter(
                  (each) => !each.name.startsWith(prefix) && each.name.includes(prefix),
              );

    return [...starts, ...contains];
}
