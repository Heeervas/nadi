import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { getAgentDir, type Skill } from "@earendil-works/pi-coding-agent";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { HttpAuth } from "../browser/backend.ts";
import { isPrivateOwnerChat } from "../nadi/tools/turn-origin.ts";
import { APP_ROOT, type User } from "./config.ts";
import { HttpError } from "./errors.ts";
import type { NadiHost } from "../extension-runtime/host.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import { onComputer } from "../nadi/computer/computer.ts";
import {
    type Bind,
    checkFolderList,
    FOLDER_LIMITS,
    type FolderPlaces,
    type HostFolders,
    realpathOr,
    usableFolders,
} from "../nadi/skills/skill-folders.ts";
import {
    bindSelfWorker,
    type WorkerPromptHost,
    workerWorkspaceSection,
} from "../nadi/bots/coordination/worker-context.ts";
import { COMPUTER_SKILLS_UNAVAILABLE, ComputerSkills } from "../nadi/skills/computer-skills.ts";
import {
    loadGlobalPromptTemplates,
    loadPromptTemplates,
    type PromptTemplate,
    type SkillCommand,
} from "../models/functions/prompts.ts";
import type { Client } from "../sessions/room.ts";
import {
    filterSkills,
    loadSessionSkills,
    projectDistrusted,
    type ProjectTrust,
    readProjectTrust,
    saveProjectTrust,
    skillCategoryRoots,
    type SkillSources,
    type TrustChoice,
} from "../nadi/skills/skills.ts";
import type { NadiApp } from "../app.ts";
import type { ConversationEnv } from "./conversation-env.ts";
import type { PreloadedSkill } from "../nadi/skills/warm-trunk.ts";

const context = BACKGROUND_CONTEXT;

/** How long a read of Pi's settings serves skills and trust before it is read again. */
const SETTINGS_STALE_MS = 30_000;

export class SkillsService {
    readonly #app: NadiApp;
    readonly #env: ConversationEnv;

    /** When a remembered sign-in last answered a conversation's page for a site, by `id site`. */
    readonly #autoSignIns = new Map<string, number>();
    readonly #computerSkills = new ComputerSkills(() => this.computerSkillBinds());

    /** When Pi's settings were last read: Pi's CLI, or a person, can change them while Nadi runs. */
    #settingsReadAt = Date.now();

    /** Absence means no prompt has tried the preload in this process. An empty list means none loaded. */
    readonly #preloaded = new Map<ConversationId, readonly PreloadedSkill[]>();

    constructor(app: NadiApp, env: ConversationEnv) {
        this.#app = app;
        this.#env = env;
    }

    clearComputerSkills(): void {
        this.#computerSkills.clear();
    }

    /** The catalogue is filtered per conversation, including ordinary forks and linked sessions. */
    invalidateSkillPickers(): void {
        for (const client of this.#app.clients) {
            this.invalidateSkillPicker(client);
        }
    }

    /** Notify connected tabs on this conversation (and its derived chats) to refresh `/skill:`. */
    invalidateSkillPickerFor(id: ConversationId): void {
        for (const client of this.#app.clients) {
            const current = client.conversationId;

            if (
                current === id ||
                (current !== undefined && this.#app.bots.toolOrigin(current)?.id === id)
            ) {
                this.invalidateSkillPicker(client);
            }
        }
    }

    invalidateSkillPicker(client: Client): void {
        const id = client.conversationId;

        if (
            id !== undefined &&
            this.#app.canSee(client.user, id) &&
            this.#app.bots.toolOrigin(id) !== undefined
        ) {
            client.send("skill-policy", { conversationId: id });
        }
    }

    /**
     * A page asks for a sign-in the owner remembered: answer it, at most once in ten minutes for that site and
     * conversation (a refused or busy answer shows the card instead), and only where nobody but the owner sees the
     * page that opens.
     */
    signInFromVault(id: ConversationId, auth: HttpAuth): void {
        const key = `${id} ${auth.origin} ${auth.scheme} ${auth.realm}`;
        const last = this.#autoSignIns.get(key) ?? 0;
        const owner = ownerOf(this.#app);

        if (
            Date.now() - last < 10 * 60_000 ||
            owner === undefined ||
            !isPrivateOwnerChat(this.#app, owner, id) ||
            // An invite not yet redeemed could open the page to someone else later.
            ![id, this.#app.rootOf(id)].every((each) =>
                this.#app.isOwnerPrivateSession(owner, each),
            )
        ) {
            return;
        }

        let login;

        try {
            login = this.#app.browserLogins.find(auth);
        } catch {
            return; // The vault cannot be read: the card asks instead.
        }

        const page = this.#app.browsers.page(Number(id));

        if (login === undefined || page === undefined) {
            return;
        }

        if (this.#autoSignIns.size >= 200) {
            this.#autoSignIns.clear();
        }

        this.#autoSignIns.set(key, Date.now());
        // Taken: the next request (a new browser) may answer at once. Refused or unknown: the card asks.
        void page.authenticate(login).then(
            (accepted) => accepted && this.#autoSignIns.delete(key),
            () => {},
        );
    }

    /**
     * What says where Pi's skills are, besides a session's folder: Pi's folder and settings, and the home folder. Pi's
     * settings are read again when the copy is older than `SETTINGS_STALE_MS`, in the background: a change (such as
     * `defaultProjectTrust`) counts from the request after.
     */
    skillSources(): SkillSources {
        if (Date.now() - this.#settingsReadAt >= SETTINGS_STALE_MS) {
            this.#settingsReadAt = Date.now();
            this.#app.settings.reload().catch(() => {
                // Unreadable now: the last good settings stay.
            });
        }

        let settingsPaths: string[] = [];
        let defaultProjectTrust: SkillSources["defaultProjectTrust"] = "ask";

        try {
            settingsPaths = this.#app.settings.getSkillPaths();
            defaultProjectTrust = this.#app.settings.getDefaultProjectTrust();
        } catch {
            // Unreadable settings: the default folders still count, and no project is trusted unasked.
        }

        return {
            agentDir: getAgentDir(),
            home: this.#app.home,
            settingsPaths,
            defaultProjectTrust,
            builtInDirs: [join(APP_ROOT, "skills")],
        };
    }

    async #essentialsSummary(
        id: ConversationId,
        cwd: string,
        target: "host" | "computer",
        ctx: Context,
    ) {
        if (!this.#app.essentials || !(await this.#app.toolPolicies.allows(id, ctx))("bash")) {
            return undefined;
        }

        if (cwd !== this.#app.cwdOf(id) || this.#app.isEvalConversation(id)) {
            return undefined;
        }

        const matches = target === "host" ? this.#app.onHost(id) : onComputer(cwd);

        return matches ? this.#app.essentials.summary(target) : undefined;
    }

    extensionSkillAccess(): Pick<
        NadiHost,
        | "skills"
        | "selectedSkills"
        | "computerResources"
        | "setPreloadedSkills"
        | "skillFolders"
        | "skillFolderSources"
        | "promptWorkspace"
        | "promptHome"
        | "sharedPromptCache"
        | "essentialsSummary"
        | "bindSelfWorker"
    > &
        WorkerPromptHost {
        return {
            skills: (cwd, folders) => this.skills(cwd, folders),
            selectedSkills: this.#app.toolPolicies.selectedSkills.bind(this.#app.toolPolicies),
            setPreloadedSkills: (id, items) => this.#recordPreloadedSkills(id, items),
            computerResources: (cwd, env, folders, id) =>
                env === undefined
                    ? this.computerResources(cwd, folders, id)
                    : this.#computerSkills.resources(env, cwd, folders),
            skillFolders: (id, ctx) => this.skillFoldersOf(id, ctx),
            skillFolderSources: () => this.#skillFolderSources(),
            promptWorkspace: (id, ctx) => this.#app.workspace.promptWorkspace(id, ctx),
            promptHome: (id, ctx) => this.#app.workspace.promptHome(id, ctx),
            workerWorkspaceSection: (id) => workerWorkspaceSection(this.#app, id),
            bindSelfWorker: (tx, source, child, memory) =>
                bindSelfWorker(this.#app, tx, source, child, memory),
            sharedPromptCache: () => this.#app.config.sharedPromptCache,
            essentialsSummary: this.#essentialsSummary.bind(this),
        };
    }

    preloadedSkills(id: ConversationId) {
        return this.#preloaded.get(id);
    }

    #recordPreloadedSkills(id: ConversationId, items: readonly PreloadedSkill[]) {
        if (JSON.stringify(this.#preloaded.get(id)) === JSON.stringify(items)) {
            return;
        }

        this.#preloaded.set(id, items);
        void this.#app.openRoom(id)?.then(
            (room) => room.schedule(),
            () => {},
        );
    }

    resetPreloadedSkills(id: ConversationId): void {
        this.#preloaded.delete(id);
        void this.#app
            .openRoom(id)
            ?.then((room) => room.refreshConfiguredPreloads())
            .catch(() => {});
    }

    /** Pi's skills for a session working in `cwd`, from the places Pi looks (`skills.ts`), with extra folders. */
    skills(cwd: string, folders?: HostFolders): Skill[] {
        return loadSessionSkills(cwd, {
            ...this.skillSources(),
            botFolders: folders?.bot,
            globalFolders: folders?.global,
        });
    }

    /** the folders an extra skill folder may not be: Nadi's data, Pi's folder and the home folder. */
    skillFolderPlaces(): FolderPlaces {
        return { home: this.#app.home, dataDir: this.#app.dataDir, agentDir: getAgentDir() };
    }

    /** Pi's own skill places on this machine, not a project's: a folder at or inside one is already loaded. */
    defaultSkillDirs(): string[] {
        return skillCategoryRoots(this.#app.home, this.skillSources())
            .filter(({ project }) => project !== true)
            .map(({ dir }) => dir);
    }

    /**
     * the Computer's mounted binds, workspaces included, for translating skill folders: never a saved draft, which
     * mounts only on Recreate. None when the Computer is missing; this never wakes it.
     */
    async computerSkillBinds(): Promise<Bind[]> {
        const mounts = await this.#app.computer.activeBindMounts().catch(() => []);

        return mounts.map(({ source, target }) => ({ source: realpathOr(source), target }));
    }

    /** extra skill folders, as Computer paths, that the last running-Computer scan could not read. */
    computerSkillsUnreadable(): ReadonlySet<string> {
        return this.#computerSkills.unreadable;
    }

    /** the extra skill folders a conversation loads, as host paths: its bot's own, and the owner's global ones. */
    async skillFoldersOf(id: ConversationId, ctx: Context = context): Promise<HostFolders> {
        const places = this.skillFolderPlaces();
        const bot = await this.#app.toolPolicies.botSkillFolders(id, ctx);

        return {
            bot: usableFolders(bot, places, FOLDER_LIMITS.bot),
            global: usableFolders(
                this.#app.config.skillFolders.folders,
                places,
                FOLDER_LIMITS.global,
            ),
        };
    }

    /** the owner's global skill folders and every bot's own, with the bot's name, for Organize's roots. */
    async #skillFolderSources() {
        const places = this.skillFolderPlaces();
        const global = usableFolders(
            this.#app.config.skillFolders.folders,
            places,
            FOLDER_LIMITS.global,
        );
        const bots = this.#app.bots.list().flatMap(({ bot }) => {
            let typed: string[] | undefined;

            try {
                typed =
                    bot.file === undefined
                        ? undefined
                        : this.#app.bots.boundAgentFile(bot)?.skillFolders;
            } catch {
                typed = undefined;
            }

            return usableFolders(typed, places, FOLDER_LIMITS.bot).map((path) => ({
                path,
                source: "bot" as const,
                bot: bot.name,
            }));
        });

        return {
            extras: [...global.map((path) => ({ path, source: "global" as const })), ...bots],
            binds: await this.computerSkillBinds(),
        };
    }

    /**
     * check the global list, or the list of the bot `bot` works for, before it is saved (`checkFolderList`). A
     * Host bot's list may not repeat its project's skill places either.
     */
    checkSkillFolders(value: unknown, bot?: ConversationId): string[] {
        const project =
            bot !== undefined && this.#app.onHost(bot)
                ? skillCategoryRoots(this.#app.cwdOf(bot), this.skillSources())
                      .filter(({ project }) => project === true)
                      .map(({ dir }) => dir)
                : [];

        return checkFolderList(
            value,
            this.skillFolderPlaces(),
            [...this.defaultSkillDirs(), ...project],
            FOLDER_LIMITS[bot === undefined ? "global" : "bot"],
        );
    }

    /**
     * Whether Pi trusts the project a conversation works in, and the project skills that wait for it. The owner's: the
     * skills may be in folders above the session's, which someone invited to it cannot see.
     */
    projectTrust(id: ConversationId, user: User): ProjectTrust {
        if (!this.#app.onHost(id)) {
            throw new HttpError(409, "Project trust is for folders on this machine");
        }

        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner decides which projects Pi trusts.");
        }

        return readProjectTrust(this.#app.cwdOf(id), this.skillSources());
    }

    /** The owner's answer to "trust this project?", saved where Pi's CLI keeps its own, as its `/trust` does. */
    setProjectTrust(id: ConversationId, user: User, choice: TrustChoice): ProjectTrust {
        // Before anything is saved: only the owner may read it, or answer.
        const now = this.projectTrust(id, user);

        if (now.unreadable) {
            throw new HttpError(
                409,
                "Pi's trust store (~/.pi/agent/trust.json) cannot be read, so no answer can be saved. Mend or delete it first.",
            );
        }

        if (choice === "trust-parent" && now.parent === undefined) {
            throw new HttpError(400, "This folder has no folder above it.");
        }

        saveProjectTrust(this.#app.cwdOf(id), getAgentDir(), choice);

        return this.projectTrust(id, user);
    }

    /**
     * The claimed environment and its skill catalogue, never falling back to the host's filesystem. A conversation's
     * folder placed on the Computer comes first: checked there, never made or imported, under `/nadi` too.
     */
    computerResources(cwd: string, folders?: HostFolders, id?: ConversationId) {
        try {
            const env =
                id !== undefined && this.#env.placement(id, cwd) === "computer"
                    ? this.#app.computer.existingEnv(cwd)
                    : this.#env.providerOf(cwd)?.env(cwd);

            if (env !== undefined) {
                return this.#computerSkills.resources(env, cwd, folders);
            }
        } catch {
            // Do not report environment internals to people with access to the chat.
        }

        throw new HttpError(503, COMPUTER_SKILLS_UNAVAILABLE);
    }

    promptSources(id: ConversationId, user: User) {
        return this.#app.workspace.promptSources(id, user);
    }

    /** The skills offered to this conversation, without changing explicit-only skills. */
    async skillCatalogue(id: ConversationId, ctx: Context = context) {
        const cwd = this.#app.cwdOf(id);
        const onHost = this.#app.onHost(id);
        const folders = await this.skillFoldersOf(id, ctx);
        const catalogue = onHost
            ? this.skillCommands(id, cwd, folders)
            : (await this.computerResources(cwd, folders, id).skills(ctx)).map(
                  ({ name, description, filePath, baseDir }) => ({
                      name,
                      description,
                      path: filePath,
                      baseDir,
                  }),
              );
        const selected = await this.#app.toolPolicies.selectedSkills(id, ctx);

        if (this.#app.cwdOf(id) !== cwd || this.#app.onHost(id) !== onHost) {
            throw new HttpError(409, "The session moved while loading skills. Try again.");
        }

        return filterSkills(catalogue, selected);
    }

    /** Raw host command candidates; this does not consult a bot's policy. */
    skillCommands(
        id: ConversationId,
        cwd = this.#app.cwdOf(id),
        folders?: HostFolders,
    ): SkillCommand[] {
        try {
            return this.skills(cwd, folders).map((skill) => ({
                name: skill.name,
                description: skill.description,
                path: skill.filePath,
                baseDir: skill.baseDir,
            }));
        } catch {
            return [];
        }
    }

    /** Pi's prompt templates, as a conversation in its folder offers them. */
    promptTemplates(id: ConversationId): PromptTemplate[] {
        if (!this.#app.onHost(id)) {
            return loadGlobalPromptTemplates(getAgentDir());
        }

        let paths: string[] = [];

        try {
            paths = this.#app.settings.getPromptTemplatePaths();
        } catch {
            // Unreadable settings: the default folders still count.
        }

        const cwd = this.#app.cwdOf(id);

        // A project told "Don't trust" offers none of its own, as its .pi/skills.
        return loadPromptTemplates(cwd, getAgentDir(), paths, {
            project: !projectDistrusted(cwd, this.skillSources()),
        });
    }
}
