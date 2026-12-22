/**
 * The system prompt: who the agent is, how to behave on a phone-sized screen, where Nadi's documentation is, the
 * project's AGENTS.md files, Pi's skills, and the working directory. Sections render before every request; only
 * changed sections are sent again, so everything here is stable between requests unless a file on disk changed.
 *
 * Edit freely: saving this file reloads it into the running server.
 */
import { promptDay } from "./nadi-evals/trial-runtime.ts";
import { statSync } from "node:fs";
import type { Context } from "@earendil-works/chord/context";
import { basename, dirname, join, posix, resolve } from "node:path";
import { getDocsPath, type Skill } from "@earendil-works/pi-coding-agent";
import {
    defineExtension,
    LiveDoc,
    type PromptInput,
    type PromptSection,
    section,
} from "@earendil-works/pi-durable";
import { APP_ROOT } from "../runtime/config.ts";
import { hasExposedTool, type NadiHost } from "../extension-runtime/host.ts";
import { filterSkills } from "../nadi/skills/skills.ts";
import type { BotProfile } from "../nadi/bots/bots.ts";
import type { WorkerPromptHost } from "../nadi/bots/coordination/worker-context.ts";
import {
    COMPUTER_HOME,
    COMPUTER_LOCAL_SHARED,
    inComputerWorkspaces,
} from "../nadi/computer/computer.ts";
import { COMPUTER_SKILLS_UNAVAILABLE } from "../nadi/skills/computer-skills.ts";
import {
    awaitResource,
    contextFilesIn,
    contextSourcesOnHost,
    withinResourceDeadline,
} from "../work/files/env-files.ts";
import { warmTrunk } from "../nadi/skills/warm-trunk.ts";
import type { HostFolders } from "../nadi/skills/skill-folders.ts";
import { isSharedPromptCacheEligible } from "../models/providers/shared-prompt-cache.ts";
import { relativeToCwd } from "../runtime/paths.ts";
import { perfStats, type WakeStage } from "../runtime/timing.ts";

const DURABILITY =
    'Work is durable across restarts. A tool call that is not safe to repeat and gets cut off by a restart returns an "interrupted" error; check what happened before retrying.';

const PREAMBLE = `You are Pi, a coding agent in Nadi (a durable, multiplayer web app on Pi Durable), often used from a phone. On multi-user servers, messages start with [from: Name].

Work in the conversation's directory with your given tools. ${DURABILITY}`;

/**
 * what the shared computer already has and how to add more, so a bot does not probe for it or reach for apt
 * and pip first (rakazo 20e9e989f). Keep it in step with computer/Dockerfile.
 */
export const COMPUTER_TOOLS =
    "The Computer is Debian Bookworm: no sudo, cron, Docker or systemd. Already there: Node.js/npm, git, gh, ssh, curl, jq, rg, unzip, file, build-essential, ffmpeg, ImageMagick, pandoc, pdftotext (poppler), python3 with openpyxl, and Chromium. For trusted shared CLIs, when available use nadi-packages install npm <name[@version]>, nadi-packages install uv <name[==version]>, or nadi-packages install brew <formula>. npm scripts are off; Python wheels and core Brew bottles must work without runtime dependencies installed by the helper. The owner can see base, owner-image and supported shared installs and managed results. For project-local tools use npm install in the project, a venv, or uv run --with <package>; those are not in the shared inventory.";

function botPlace(cwd: string, computer: boolean, shared: string): string {
    const uploads = inComputerWorkspaces(cwd) ? ".cache/uploads/" : "uploads/";

    return computer
        ? `You work on the shared computer (shared Linux container). Your home there is ${cwd} (relative paths and shell commands start here); chat uploads go to ${uploads}. Share cross-bot files under ${shared}; leave other bots' workspaces alone. ${COMPUTER_TOOLS} Skills are folders with SKILL.md (front-matter name and description): shared under ${COMPUTER_HOME}/.agents/skills or /opt/skills, local under .agents/skills here; your catalogue lists offered skills. For owner-requested app publishing on Computer, read noid-app-publishing first. Never run Docker, edit Caddy, publish Host ports, or join a network.`
        : `You work on the owner's own machine, in ${cwd}. Use installed tools directly; for project packages, use a local venv, uv run --with <package>, or npm install in the project. Ordinary work runs directly; destructive or irreversible actions may require owner approval.`;
}

/**
 * a bot's preamble: who it is, what it is for, and where it works: where its folder is now, as approvals decide,
 * not the kind it was made as (a folder can move).
 */
function botPreamble(
    bot: Pick<BotProfile, "name" | "role">,
    cwd: string,
    computer: boolean,
    shared: string,
    splitWorkplace = false,
): string {
    const role = bot.role === "" ? "" : ` Your role: ${bot.role}.`;
    const intro = `You are ${bot.name}, one of the owner's bots in Nadi: a persistent teammate with one continuous conversation, your own memory, and routines.${role} Often used from a phone; on multi-user servers, messages start with [from: Name].`;

    if (splitWorkplace) {
        return `${intro}\n\n${DURABILITY}`;
    }

    return `${intro}\n\n${botPlace(cwd, computer, shared)}\n\n${DURABILITY}`;
}

const FILE_GUIDELINES = {
    read: "Use read to look at files instead of cat or sed.",
    edit: "Use edit for precise changes.",
    write: "Use write for new files or full rewrites.",
};

function guidelines({ agent }: PromptInput, isBot = false): string {
    const offered = new Set(agent.tools.map(({ name }) => name));
    const files = Object.entries(FILE_GUIDELINES)
        .filter(([name]) => offered.has(name))
        .map(([, advice]) => `\n- ${advice}`)
        .join("");
    const secrets = hasExposedTool(agent, "request_secret")
        ? "\n- API keys, passwords, tokens: use request_secret, never chat or ask."
        : "";
    const workspaceFiles = isBot
        ? "\n- Workspace root files (loaded when present): AGENTS.md (role, folder map, boundaries) and GOALS.md (multi-day owner outcomes: status active|paused|done|abandoned, outcome, done when, state, next step, updated; keep <=5-8 active, prune closed >14d, never create a polling routine per goal). Create/update GOALS.md beside AGENTS.md when a multi-day goal arises."
        : "";

    return `- Write for a small screen: lead with the answer; keep chat replies concise with short paragraphs, lists, and small code blocks. Put long tables, inventories, or reports (over 30 lines) in a file or artifact and link it. Be specific (name exact files, options, numbers, ideas); never trade clarity for brevity.${files}
- Show file paths clearly. When relaying a teammate's Markdown link of the form /s/<id>?file=…, keep the whole link verbatim, including the source session, encoded path and line. Do not turn another chat's file into a local path.
- Embed local images as ![short description](/absolute/or/relative/path.png). User attachments are saved on the server with paths in the message.
- State what destructive or irreversible actions will do before running them. A guard may require human approval; if blocked, never bypass it.
- When asked to act, own the authorized outcome: keep going while an authorized step can advance or verify it. Stop at verified delivery, a real blocker, or a human decision. Advice, reviews, and plans stop at delivery.
- Verify work against every requirement before calling it done. If partial, name what is missing; never present a subset as complete.
- Prefer dedicated tools or granted connectors; use structured browser for web, desktop for native UI or pages the browser cannot load. Never evade denial or broken auth.
- Before saying Nadi cannot do something, check your available tools and help; never invent UI controls.
- When stuck, check authorized memory first; keep local paths, internal/Tailscale URLs, and secrets out of external searches, or skip the query.${workspaceFiles}${secrets}`;
}

/**
 * Where Nadi's documentation for agents is, as Pi's prompt says where Pi's is: to read only when it is
 * needed.
 */
function docs(dataDir: string): string {
    const code = resolve(APP_ROOT);
    const folder = join(code, "docs");

    // docs/index.md routes each kind of question to its page: the prompt names only the way in (pp 1c3bc2b2).
    return `Nadi's docs, only for questions about Nadi itself (how it works, changing how you behave in it, extending it, changing its code): start at ${join(folder, "index.md")}, an index (follow only the links your task needs), and read a doc completely before changing anything.
- Code: ${code}. Data: ${dataDir}; change it through the app, never by editing its files, except extensions/ (drop-ins) and themes/.
- Pi's own docs (skills, prompt templates, models, providers, settings): ${getDocsPath()}`;
}

/**
 * The skills the model may pick, one line each. Pi's own format (XML, a location per skill) costs about 150
 * characters more for each; here a folder that holds several skills as `<folder>/<name>/SKILL.md` is named once.
 * Skills that ask not to be picked by the model (`disable-model-invocation`) stay out, as in Pi (pp 3d2e96b4).
 */
const OM_SKILL_HINT =
    "For Nadi workflows, tool routing, bot/session orchestration, configuration, or troubleshooting, read the `om` skill first instead of guessing.";

/** Om's pointer to its own skill, unless the warm trunk already holds it. */
function omHint(visible: readonly Skill[], mainBot?: boolean, preloaded?: ReadonlySet<string>) {
    return mainBot === true &&
        preloaded?.has("om") !== true &&
        visible.some(({ name }) => name === "om")
        ? `\n${OM_SKILL_HINT}`
        : "";
}

const preloadedNote = (name: string, preloaded?: ReadonlySet<string>) =>
    preloaded?.has(name) === true ? " (already preloaded above — do not re-read SKILL.md)" : "";

export function formatSkills(
    skills: readonly Skill[],
    options?: {
        mainBot?: boolean;
        relativeTo?: string;
        onComputer?: boolean;
        /** Skills whose text the prompt's warm trunk already holds. */
        preloaded?: ReadonlySet<string>;
    },
): string {
    const visible = skills.filter((skill) => !skill.disableModelInvocation);

    if (visible.length === 0) {
        return "";
    }

    // A description cannot close the block early.
    const oneLine = (text: string) =>
        text
            .replace(/\s+/g, " ")
            .replace(/<\/skills/gi, "&lt;/skills")
            .trim();
    const groups = new Map<string, string[]>();
    const others: string[] = [];
    const relativeTo = options?.relativeTo;
    const onComputer = options?.onComputer === true;
    const joinPath = onComputer ? posix.join : join;
    const preloaded = options?.preloaded;

    for (const skill of visible) {
        const note = preloadedNote(skill.name, preloaded);

        const folder = dirname(dirname(skill.filePath));
        const usual =
            basename(skill.filePath) === "SKILL.md" &&
            basename(dirname(skill.filePath)) === skill.name;

        if (usual) {
            const displayFolder =
                relativeTo === undefined ? folder : relativeToCwd(folder, relativeTo, onComputer);
            const lines = groups.get(displayFolder) ?? [];

            lines.push(`- ${skill.name}${note}: ${oneLine(skill.description)}`);
            groups.set(displayFolder, lines);
        } else {
            const displayPath =
                relativeTo === undefined
                    ? skill.filePath
                    : relativeToCwd(skill.filePath, relativeTo, onComputer);

            others.push(`- ${skill.name} (${displayPath})${note}: ${oneLine(skill.description)}`);
        }
    }

    const blocks = [...groups].map(([folder, lines]) => {
        const pattern =
            folder === "" ? joinPath("<name>", "SKILL.md") : joinPath(folder, "<name>", "SKILL.md");

        return `In ${pattern}:\n${lines.join("\n")}`;
    });

    if (others.length > 0) {
        blocks.push(`At their own paths:\n${others.join("\n")}`);
    }

    const hint = omHint(visible, options?.mainBot, preloaded);

    return `<skills>\nWhen a task matches a skill's description, read its SKILL.md with the read tool and follow it. Resolve a relative path in it against the skill's folder.${hint}\n\n${blocks.join("\n\n")}\n</skills>`;
}

const STALE_MS = 30_000;

type Resources = {
    at: number;
    trust: number;
    skills: readonly Skill[];
};

type Place = { cwd: string; onComputer: boolean; usable: boolean; isEval: boolean };

function promptBot(host: NadiHost, id: PromptInput["conversationId"], isEval: boolean) {
    return isEval ? host.trialBotContext?.(id) : host.botOf(id);
}

async function sessionPreamble(
    host: NadiHost,
    input: PromptInput,
    { cwd, onComputer, usable, isEval }: Place,
    splitWorkplace: boolean,
): Promise<string> {
    const bot = promptBot(host, input.conversationId, isEval);

    if (bot === undefined || !usable) {
        return PREAMBLE;
    }

    // A linked session works with the bot's tools and place, as a session of its own: never as the bot.
    const linked = !isEval && host.isLinkedSession?.(input.conversationId) === true;

    if (linked && splitWorkplace) {
        return PREAMBLE;
    }

    // Only a live Computer session may wait for the shared-folder import; split, `sessionWorkplace` waits and names it.
    const shared =
        onComputer && !isEval && !splitWorkplace
            ? ((await host.computerSharedFolder?.()) ?? COMPUTER_LOCAL_SHARED)
            : COMPUTER_LOCAL_SHARED;

    return linked
        ? `${PREAMBLE}\n\n${botPlace(cwd, onComputer, shared)}`
        : botPreamble(bot, cwd, onComputer, shared, splitWorkplace);
}

async function sessionWorkplace(
    host: NadiHost,
    input: PromptInput,
    { cwd, onComputer, usable, isEval }: Place,
    splitWorkplace: boolean,
): Promise<string | undefined> {
    if (!splitWorkplace) {
        return undefined;
    }

    const bot = promptBot(host, input.conversationId, isEval);

    if (bot === undefined || !usable) {
        return undefined;
    }

    const shared =
        onComputer && !isEval
            ? ((await host.computerSharedFolder?.()) ?? COMPUTER_LOCAL_SHARED)
            : COMPUTER_LOCAL_SHARED;

    return botPlace(cwd, onComputer, shared);
}

async function environment(host: NadiHost, input: PromptInput, place: Place, ctx: Context) {
    const { cwd, onComputer, usable, isEval } = place;
    const id = input.conversationId;
    const { today, zone } = host.trialRuntime?.(id) ?? promptDay();
    const target = onComputer ? "computer" : "host";
    const essentials =
        usable && !isEval && hasExposedTool(input.agent, "bash")
            ? await host.essentialsSummary?.(id, cwd, target, ctx)
            : undefined;
    const platform = !usable
        ? "unavailable"
        : onComputer
          ? "linux (the shared computer: a container that other bots use too)"
          : process.platform;
    const tools = essentials ? `${essentials}\n` : "";

    return `Working directory: ${cwd}\nPlatform: ${platform}\n${tools}Today: ${today}\nTime zone: ${zone}`;
}

function skillLoader(host: NadiHost) {
    // Skills load once per directory, and again when the copy is older than STALE_MS, or Pi's trust
    // store changed since: a project trusted now has skills it did not have, from the next request on. Only answers to
    // "trust this project?" show at once; other changes (a new skill, Pi's defaultProjectTrust) wait for STALE_MS, or
    // a request more (the app reads Pi's settings again in the background as often).
    const resources = new Map<string, Resources>();

    const trustChanged = () => {
        try {
            return statSync(join(host.agentDir, "trust.json")).mtimeMs;
        } catch {
            return 0;
        }
    };

    // the skills also depend on the extra skill folders, which differ between bots sharing a folder.
    return (cwd: string, folders?: HostFolders): Resources => {
        const key = JSON.stringify([cwd, folders?.bot ?? [], folders?.global ?? []]);
        const cached = resources.get(key);
        const trust = trustChanged();

        if (cached !== undefined && Date.now() - cached.at < STALE_MS && cached.trust === trust) {
            return cached;
        }

        let skills: readonly Skill[] = [];

        try {
            skills = host.skills(cwd, folders);
        } catch (error) {
            host.notice("warning", `Could not load skills for ${cwd}: ${String(error)}`);
        }

        const fresh = { at: Date.now(), trust, skills };

        resources.set(key, fresh);

        return fresh;
    };
}

function sharedCacheFor(host: NadiHost, input: PromptInput) {
    const frozen = host.trialRuntime?.(input.conversationId);

    return isSharedPromptCacheEligible({
        enabled: frozen?.sharedPromptCache ?? host.sharedPromptCache?.() === true,
        provider: input.agent.model?.provider,
        hasGuidelines: input.agent.sections.some((item) => item.key === "guidelines"),
    });
}

/** The warm trunk, never in an eval; it renders before the skills list, which marks what it holds. */
function liveWarmTrunk(
    host: NadiHost,
    isEval: (input: PromptInput) => boolean,
    hostSkills: Parameters<typeof warmTrunk>[1],
    sharedCache: (input: PromptInput) => boolean,
) {
    const preloaded = new Map<PromptInput["conversationId"], ReadonlySet<string>>();
    const render = warmTrunk(
        host,
        hostSkills,
        (id, items) => {
            preloaded.set(id, new Set(items.map(({ name }) => name)));
            host.setPreloadedSkills(id, items);
        },
        sharedCache,
    );

    return {
        render: (input: PromptInput, context: Context) =>
            isEval(input) ? undefined : render(input, context),
        preloadedIn: (id: PromptInput["conversationId"]) => preloaded.get(id),
    };
}

async function turnLimits(host: NadiHost, input: PromptInput, ctx: Context) {
    const id = input.conversationId;

    if (
        host.hasConversationEnv?.(id) === true ||
        host.cwdOf(id).startsWith("eval://") ||
        host.inspectTurnTools === undefined
    ) {
        return undefined;
    }

    const live = await input.read?.snapshot?.(LiveDoc, id, ctx);
    const taskId = live?.run?.taskId;

    if (taskId === undefined) {
        return undefined;
    }

    const candidates = [
        ...new Set([
            ...input.agent.tools.map(({ name }) => name),
            ...input.agent.callable.map(({ name }) => name),
            ...input.agent.deferred.map(({ name }) => name),
        ]),
    ];
    const { withheld } = await host.inspectTurnTools(id, taskId, "generation", candidates, ctx);

    return withheld.length === 0
        ? undefined
        : `Unavailable in this turn (do not call — calls will be refused): ${withheld.join(", ")}.`;
}

function environmentSection(host: NadiHost, place: (input: PromptInput) => Place) {
    return timedSection("environment", (input, ctx) => environment(host, input, place(input), ctx));
}

function nadiDocsSection(host: NadiHost, place: (input: PromptInput) => Place) {
    return section("nadi_docs", (input) => {
        const { onComputer, usable } = place(input);

        return usable && !onComputer ? docs(host.dataDir) : undefined;
    });
}

/** A worker away from its profile's home gets that home's AGENTS.md, read server-side for this turn only. */
function workerWorkspaceSection(host: NadiHost, place: (input: PromptInput) => Place) {
    const worker = host as NadiHost & WorkerPromptHost;

    return section("worker_workspace", (input) =>
        place(input).isEval ? undefined : worker.workerWorkspaceSection?.(input.conversationId),
    );
}

function turnLimitsSection(host: NadiHost) {
    return timedSection("turn_limits", (input, ctx) => turnLimits(host, input, ctx));
}

/** Load `AGENTS.md` (and `GOALS.md` for bots) for either Computer or Host placement. */
function loadContextFiles(
    host: NadiHost,
    input: PromptInput,
    {
        place,
        workspace,
        home,
        includeGoals,
        ctx,
    }: {
        place: Place;
        workspace: string | undefined;
        home: string | undefined;
        includeGoals: boolean;
        ctx: Context;
    },
) {
    if (place.onComputer) {
        const computerEnv = place.isEval ? input.env! : placedEnv(host, input, place.cwd);

        return contextFilesIn(computerEnv, place.cwd, ctx, workspace, includeGoals);
    }

    return contextSourcesOnHost(place.cwd, host.agentDir, ctx, workspace, home, includeGoals).then(
        (sources) => sources.files,
    );
}

/** The Computer environment a conversation's prompt reads its context files in: its placed folder's, else its claimed one. */
function placedEnv(host: NadiHost, input: PromptInput, cwd: string) {
    return host.computerResources(cwd, undefined, undefined, input.conversationId).env;
}

const UNAVAILABLE_CONTEXT = "The computer's project context is unavailable.";

function createProjectContext(
    host: NadiHost,
    place: (input: PromptInput) => Place,
    sharedCache: (input: PromptInput) => boolean,
) {
    // A context cache is separate from the skill catalogue: bots sharing cwd may have different workspace roots.
    const contexts = new Map<string, { at: number; text: Promise<string | undefined> }>();

    return (input: PromptInput, context: Context) => {
        const current = place(input);

        if (!current.usable) {
            return UNAVAILABLE_CONTEXT;
        }

        const { cwd, onComputer, isEval } = current;
        const relative = sharedCache(input);
        const includeGoals = !isEval && host.botOf(input.conversationId) !== undefined;

        return withinResourceDeadline(async (ctx) => {
            const workspace = isEval
                ? undefined
                : await host.promptWorkspace?.(input.conversationId, ctx);
            const home = isEval ? undefined : await host.promptHome?.(input.conversationId, ctx);
            const envKey = isEval ? [input.conversationId, input.env?.id] : input.env?.id;
            const key = JSON.stringify([
                cwd,
                workspace,
                home,
                onComputer,
                envKey,
                relative,
                includeGoals,
            ]);
            const cached = contexts.get(key);

            if (cached !== undefined && Date.now() - cached.at < STALE_MS) {
                return cached.text;
            }

            const text = awaitResource(async () => {
                const files = await loadContextFiles(host, input, {
                    place: current,
                    workspace,
                    home,
                    includeGoals,
                    ctx,
                });

                return files.length === 0
                    ? undefined
                    : files
                          .map(({ path, content }) => {
                              const displayPath = relative
                                  ? relativeToCwd(path, cwd, onComputer)
                                  : path;

                              return `<file path="${displayPath}">\n${content.trim()}\n</file>`;
                          })
                          .join("\n\n");
            }, ctx).catch((error: unknown) => {
                if (contexts.get(key)?.text === text) {
                    contexts.delete(key);
                }

                throw error;
            });

            contexts.set(key, { at: Date.now(), text });

            return text;
        }, context).catch(() => {
            if (onComputer) {
                return UNAVAILABLE_CONTEXT;
            }

            host.notice("warning", "Could not load Host project context.", "owner");

            return undefined;
        });
    };
}

/** A section whose reads and waits hold back the model request: how long they take is counted. */
function timedSection(
    key: WakeStage,
    render: PromptSection["render"],
    options?: { tag?: boolean },
) {
    return section(
        key,
        (input, ctx) => perfStats.time(`wake.${key}`, () => render(input, ctx)),
        options,
    );
}

export default function createPrompt(host: NadiHost) {
    const load = skillLoader(host);

    // Pi Durable passes the same input to each section. Keep its location decision even across async sections.
    const places = new WeakMap<PromptInput, Place>();

    const place = (input: PromptInput): Place => {
        const prior = places.get(input);

        if (prior !== undefined) {
            return prior;
        }

        const id = input.conversationId;
        const logicalCwd = host.cwdOf(id);
        const isEval = logicalCwd.startsWith("eval://") || host.hasConversationEnv?.(id) === true;
        const onComputer = isEval || !host.onHost(id);
        const cwd = input.env?.cwd ?? input.agent.cwd ?? process.cwd();
        const usable = isEval
            ? input.env !== undefined
            : cwd === logicalCwd && (!onComputer || input.env !== undefined);
        const captured = { cwd, onComputer, usable, isEval };

        places.set(input, captured);

        return captured;
    };

    const sharedCache = (input: PromptInput) => sharedCacheFor(host, input);
    const projectContext = createProjectContext(host, place, sharedCache);

    const trunk = liveWarmTrunk(
        host,
        (input) => place(input).isEval,
        (cwd, folders) => load(cwd, folders).skills,
        sharedCache,
    );

    const skillSection = async (input: PromptInput, context: Context) => {
        const { cwd, onComputer, usable, isEval } = place(input);

        if (isEval) {
            return undefined;
        }

        if (!usable) {
            return COMPUTER_SKILLS_UNAVAILABLE;
        }

        try {
            const id = input.conversationId;
            const folders = await host.skillFolders(id, context);
            const candidates = onComputer
                ? await host.computerResources(cwd, undefined, folders, id).skills(context)
                : load(cwd, folders).skills;
            const selected = await host.selectedSkills(id, context);

            if (host.cwdOf(id) !== cwd || host.onHost(id) === onComputer) {
                return COMPUTER_SKILLS_UNAVAILABLE;
            }

            const relative = sharedCache(input);

            return (
                formatSkills(filterSkills(candidates, selected), {
                    mainBot: host.botOf(id)?.main === true,
                    preloaded: trunk.preloadedIn(id),
                    ...(relative ? { relativeTo: cwd, onComputer } : {}),
                }) || undefined
            );
        } catch {
            return COMPUTER_SKILLS_UNAVAILABLE;
        }
    };

    return defineExtension({
        name: "pocket-prompt",
        sections: [
            timedSection(
                "preamble",
                (input) => sessionPreamble(host, input, place(input), sharedCache(input)),
                { tag: false },
            ),
            timedSection("warm_trunk", trunk.render),
            section("guidelines", (input) =>
                guidelines(
                    input,
                    !place(input).isEval && host.botOf(input.conversationId) !== undefined,
                ),
            ),
            // Nadi's docs and this machine's skills are files of this machine, which tools on the shared
            // computer cannot read; sessions there get the skills on the computer instead.
            nadiDocsSection(host, place),
            workerWorkspaceSection(host, place),
            timedSection("project_context", projectContext),
            timedSection("skills", skillSection, { tag: false }),
            timedSection("workplace", (input) =>
                sessionWorkplace(host, input, place(input), sharedCache(input)),
            ),
            environmentSection(host, place),
            turnLimitsSection(host),
        ],
    });
}
