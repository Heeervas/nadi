/**
 * Nadi's desktop: a second display on the shared computer (`:100`, 1280×800) where bots run programs with windows and
 * drive them by mouse and keyboard (xdotool), seeing it through screenshots (scrot). The browser has a display of its
 * own, driven over CDP, so the two never get in each other's way. One display has one mouse: whoever acts on it holds
 * a lease (rakazo's screen lease), and another bot is told to wait. A lease ends with a release, two minutes after its
 * holder last acted (its run ending frees it too), or after ten minutes in a row when another bot wants it. The
 * programs a holder opened stay while it may come back to them, and close when it releases the desktop or another
 * holder takes it, so the next holder starts on a clear screen. They carry their holder in their environment, so they
 * are found again after the server restarts. The owner can watch it in the app and take it over; the owner's
 * lease wins. Calls run one at a time, and one cut off by a restart is never run again (pi-durable's default for a tool
 * that does not say it is safe to replay): a click may or may not have happened.
 */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { type ConversationId, defineExtension, section } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { NadiApp } from "../../../app.ts";
import type { User } from "../../../runtime/config.ts";
import { hasExposedTool } from "../../../extension-runtime/host.ts";
import { HttpError } from "../../../runtime/errors.ts";
import { ownerOf, requireOwner } from "../../bots/owner.ts";
import { normalizeUrl } from "../../../browser/urls.ts";
import { COMPUTER_HOME, onComputer } from "../computer.ts";
import {
    connectHostChrome,
    copySignIn,
    openInHostChrome,
    windowsPowerShell,
} from "./host-chrome.ts";
import { DESKTOP_EXTENSION } from "../../tools/policy-types.ts";
import {
    type Lesson,
    LessonDoc,
    playbook,
    skillSlug,
    type TaughtStep,
    Teaching,
} from "../../bots/teach.ts";
import { commandFor, onDisplay, screenshot } from "./desktop-commands.ts";
import { DesktopObservations } from "./desktop-observation.ts";
import { createDesktopTool, DESKTOP_GUIDE } from "./desktop-tool.ts";
import { DesktopTree } from "./desktop-tree.ts";

export { DESKTOP_EXTENSION } from "../../tools/policy-types.ts";
export { commandFor, DESKTOP_DISPLAY, DESKTOP_SIZE, screenshot } from "./desktop-commands.ts";
/** How long a lease lasts after its holder last acted. */
export const LEASE_MS = 2 * 60_000;
/** How long the owner keeps it while showing a task, without acting: a lesson is not cut by a pause to think. */
const LESSON_MS = 60 * 60_000;

/** How long one holder may keep it in a row while another bot is waiting for it. */
export const MAX_HOLD_MS = 10 * 60_000;

/** Who holds the desktop: a bot's conversation, or the owner. */
export type Holder = { id: string; name: string };

/** What an owner's action says back: where a sign-in opened, and how many cookies a sign-in brought. */
type Acted = { where?: "desktop" | "chrome" | "bring"; copied?: number };

/** The site the owner names to sign in to, as an address: a web one only. */
function siteUrl(address: string): string {
    const url = normalizeUrl(address, { trusted: false });

    if (url === undefined || !/^https?:/.test(url)) {
        throw new HttpError(400, "Say which site, such as x.com.");
    }

    return url;
}

type Held = Holder & { until: number; since: number; owner: boolean };

/** One display, one mouse: the lease, kept in memory (a restart frees the desktop). */
export class DesktopLease {
    #holder: Held | undefined;
    readonly #now: () => number;
    readonly #onExpire?: (holder: Held) => void;

    constructor(now: () => number = Date.now, onExpire?: (holder: Held) => void) {
        this.#now = now;
        this.#onExpire = onExpire;
    }

    /** Who holds it now; undefined when nobody does. */
    get holder(): Held | undefined {
        if (this.#holder !== undefined && this.#holder.until <= this.#now()) {
            const expired = this.#holder;

            this.#holder = undefined;
            this.#onExpire?.(expired);
        }

        return this.#holder;
    }

    /**
     * Take or keep the lease. The owner always gets it. A bot gets it when it is free, its own, or a bot has kept it
     * ten minutes in a row; never from the owner.
     */
    take(who: Holder, owner = false, ms = LEASE_MS): { ok: true } | { ok: false; holder: Held } {
        const holder = this.holder;
        const now = this.#now();

        if (holder !== undefined && holder.id !== who.id) {
            const overdue = !holder.owner && now - holder.since >= MAX_HOLD_MS;

            if (!owner && !overdue) {
                return { ok: false, holder };
            }

            this.#holder = undefined;
        }

        this.#holder = {
            ...who,
            owner,
            since: this.#holder?.id === who.id ? this.#holder.since : now,
            until: now + ms,
        };

        return { ok: true };
    }

    /** Nobody holds it: what the holder held is gone (the computer stopped). */
    clear(): void {
        this.#holder = undefined;
    }

    /** Put back a hold as it was (`holder`, read before a take that then came to nothing), or none. */
    restore(previous: Held | undefined): void {
        this.#holder = previous === undefined ? undefined : { ...previous };
    }

    /** Give it back; only its holder can. */
    release(who: Holder): void {
        if (this.#holder?.id === who.id) {
            this.#holder = undefined;
        }
    }
}

/**
 * The programs opened on the desktop, and what they started, by the holder in their environment: `only` one holder's
 * closed, all `except` one holder's closed, or one holder's listed (`list`). One grep reads every process's environment
 * (a fork per process took a fifth of a second), and says nothing of the ones that end meanwhile.
 */
const OPENED_BY = `mode=$1 id=$2
all=$(grep -lsz -e '^NADI_DESKTOP_HOLDER=' -e '^NOID_DESKTOP_HOLDER=' /proc/[0-9]*/environ)
mine=" $(grep -lszxF -e "NADI_DESKTOP_HOLDER=$id" -e "NOID_DESKTOP_HOLDER=$id" $all /dev/null | tr '\\n' ' ')"
for file in $all; do
    case "$mine" in *" $file "*) own=1 ;; *) own=0 ;; esac
    if [ "$mode" = except ]; then [ $own = 1 ] && continue; elif [ $own = 0 ]; then continue; fi
    pid=\${file#/proc/}; pid=\${pid%/environ}
    if [ "$mode" = list ]; then echo "$pid"; else kill -TERM "$pid" 2>/dev/null; fi
done
true`;

/** How long the owner's view trusts what it last found about the owner's programs. */
const OPENED_FOR_MS = 5_000;

/** The desktop, its lease, the bots' tool, and the owner's view. */
export class Desktop {
    readonly #app: NadiApp;
    readonly lease: DesktopLease;
    readonly #observations = new DesktopObservations();
    readonly #tree = new DesktopTree();
    readonly extension;
    /** The owner's demonstration under way, if any: its steps become a skill. */
    readonly teaching: Teaching;
    /** The owner's actions, one after another. */
    #ownerTurn: Promise<unknown> = Promise.resolve();
    /** PowerShell on Windows, found the first time it is asked for (null: not WSL). */
    #powershell: string | null | undefined;
    /** A lesson being started: a second start waits for none, it is refused. */
    #starting = false;

    constructor(app: NadiApp) {
        this.#app = app;
        this.lease = new DesktopLease(Date.now, (expired) => this.#observations.clear(expired.id));
        // The computer stopped, or was made again: its programs, and their process ids, are gone. Ids kept from before
        // would name other processes in the new one; and the next look checks again that it has the desktop.
        app.computer.onStop(() => {
            this.lease.clear();
            this.#ready = undefined;
            this.#opened.clear();
            this.#observations.clearAll();
            this.#tree.reset();
        });
        this.teaching = new Teaching((lesson) =>
            app.harness.commit(async (tx) => {
                const doc = await tx.doc(LessonDoc);

                if (lesson === undefined) {
                    delete doc.lesson;
                } else {
                    doc.lesson = JSON.parse(JSON.stringify(lesson)) as Lesson;
                }
            }, BACKGROUND_CONTEXT),
        );
        this.extension = defineExtension({
            name: DESKTOP_EXTENSION,
            tools: [this.#tool()],
            sections: [
                section("desktop", ({ agent }) =>
                    hasExposedTool(agent, "desktop") ? DESKTOP_GUIDE : undefined,
                ),
            ],
        });
    }

    /** What the owner's view last found about a holder's programs being open, and when. */
    readonly #opened = new Map<string, { open: boolean; at: number }>();

    get ownerProgramsOpen(): boolean {
        return [...this.#opened].some(([id, known]) => id.startsWith("owner:") && known.open);
    }

    /** Maintenance already knows the running container ID. This read must not wake the computer or renew a hold. */
    async refreshOwnerPrograms(exec: (argv: string[]) => Promise<string>): Promise<void> {
        const owner = ownerOf(this.#app);

        if (owner === undefined) {
            return;
        }

        const holder = `owner:${owner.id}`;
        const known = this.#opened.get(holder);

        if (known && this.#app.now() - known.at < OPENED_FOR_MS) {
            return;
        }

        const output = await exec(["sh", "-c", OPENED_BY, "list", "list", holder]);

        if (this.#opened.get(holder) === known) {
            this.#opened.set(holder, { open: output.trim() !== "", at: this.#app.now() });
        }
    }

    #env(): ExecutionEnv {
        return this.#app.computer.env(COMPUTER_HOME);
    }

    /**
     * Take the desktop for a holder. When it changes hands, the programs others opened close, so it starts on a clear
     * screen.
     */
    #take(who: Holder, owner = false, ms = LEASE_MS): ReturnType<DesktopLease["take"]> {
        const before = this.lease.holder?.id;
        const taken = this.lease.take(who, owner, ms);

        if (taken.ok && before !== who.id) {
            if (before !== undefined) {
                this.#observations.clearExcept(who.id);
            }

            this.#close("except", who.id);
        }

        return taken;
    }

    /** The last close under way: the next action waits for it, so a click never lands in a window that is closing. */
    #closing: Promise<unknown> = Promise.resolve();

    /** Close the programs one holder opened (`only`), or every other holder's (`except`). */
    #close(mode: "only" | "except", holderId: string): void {
        this.#closing = this.#env()
            .exec(["sh", "-c", OPENED_BY, "close", mode, holderId], undefined, BACKGROUND_CONTEXT)
            .then((result) => {
                if (result.ok && result.value.exitCode === 0) {
                    for (const id of this.#opened.keys()) {
                        if (mode === "only" ? id === holderId : id !== holderId) {
                            this.#opened.delete(id);
                        }
                    }
                }
            })
            .catch(() => undefined);
    }

    /**
     * Whether a holder has programs open on the desktop, for the owner's view: found again after a restart, which
     * forgets who held it, and looked up every few seconds at most, not at every picture.
     */
    async #hasOpened(holderId: string): Promise<boolean> {
        const known = this.#opened.get(holderId);

        if (known !== undefined && this.#app.now() - known.at < OPENED_FOR_MS) {
            return known.open;
        }

        let output = "";
        const found = await this.#env().exec(
            ["sh", "-c", OPENED_BY, "list", "list", holderId],
            {
                onOutput: (text) => {
                    output += text;
                },
            },
            BACKGROUND_CONTEXT,
        );

        if (!found.ok || found.value.exitCode !== 0) {
            return known?.open ?? false;
        }

        const open = output.trim() !== "";

        this.#opened.set(holderId, { open, at: this.#app.now() });

        return open;
    }

    /** Run an action for a holder (its arguments already checked); what `open` starts is marked as the holder's. */
    async #run(holder: Holder, argv: string[], env: ExecutionEnv, context: Context): Promise<void> {
        await this.#closing;

        if (this.lease.holder?.id !== holder.id) {
            throw new Error("The desktop lease changed hands before input ran.");
        }

        await onDisplay(env, argv[3] === "open" ? [...argv, holder.id] : argv, context);

        if (argv[3] === "open") {
            // Protect a newly opened program even without a screenshot; the next view checks it.
            this.#opened.set(holder.id, { open: true, at: -Infinity });
        }
    }

    /** Whether the running computer has the desktop: asked once per start of it, not on every look. */
    #ready: Promise<boolean> | undefined;

    /** Fails when the computer runs an image without the desktop: one made before it, still running. */
    async #require(env: ExecutionEnv, context: Context): Promise<void> {
        this.#ready ??= this.#hasDesktop(env, context);

        let ready: boolean;

        try {
            ready = await this.#ready;
        } catch (error) {
            this.#ready = undefined;

            throw error;
        }

        if (!ready) {
            this.#ready = undefined;

            throw new HttpError(
                409,
                "The computer runs an older image without the desktop. Restart it here to move to the new one.",
            );
        }
    }

    async #hasDesktop(env: ExecutionEnv, context: Context): Promise<boolean> {
        const found = await env.exec(
            ["sh", "-c", "command -v xdotool >/dev/null && command -v scrot >/dev/null"],
            undefined,
            context,
        );

        // The computer could not run it (Docker down, its start failed): that is what to say, not an old image.
        if (!found.ok) {
            throw found.error;
        }

        return found.value.exitCode === 0;
    }

    #tool() {
        return createDesktopTool({
            useComputer: (label, work) => this.#app.computer.use(label, work),
            botOf: (id) => this.#app.bots.of(id),
            onHost: (id) => this.#app.onHost(id),
            rootOf: (id) => this.#app.rootOf(id),
            defaultEnv: () => this.#env(),
            currentHolder: () => this.lease.holder,
            take: (who) => this.#take(who),
            release: (who) => {
                this.lease.release(who);
                this.#observations.clear(who.id);
                this.#close("only", who.id);
            },
            requireReady: (env, context) => this.#require(env, context),
            waitClosing: async () => {
                await this.#closing;
            },
            runCommand: (who, argv, env, context) => this.#run(who, argv, env, context),
            observations: this.#observations,
            tree: this.#tree,
        });
    }

    #owner(user: User): void {
        requireOwner(user, "Only the owner can see or use the desktop.");
    }

    /** The owner's view: the screen, who holds it, the demonstration under way, and whether their Chrome is there. */
    async view(user: User): Promise<{
        image: string;
        holder: string | null;
        yours: boolean;
        opened: boolean;
        teaching: { name: string; steps: number } | null;
        chrome: boolean;
        camofox: boolean;
        updatePending?: string;
    }> {
        this.#owner(user);

        if (this.#ready === undefined) {
            await this.#app.computer.start();
        }

        await this.#require(this.#env(), BACKGROUND_CONTEXT);
        const lesson = this.teaching.lesson;

        return {
            image: await screenshot(this.#env(), BACKGROUND_CONTEXT),
            holder: this.lease.holder?.name ?? null,
            yours: this.lease.holder?.id === `owner:${user.id}`,
            opened:
                this.#app.computerCamofox.manualOpen || (await this.#hasOpened(`owner:${user.id}`)),
            camofox: this.#app.computer.camofoxAvailable,
            teaching:
                lesson === undefined ? null : { name: lesson.name, steps: lesson.steps.length },
            // Sign in for the bots offers the owner's Chrome, to bring a sign-in from.
            chrome: this.#canBring(),
            updatePending: this.#app.computer.updatePending,
        };
    }

    /**
     * Start showing a task: for one bot on the computer (its folder's skills), or for every bot (the shared ones). What
     * the owner does on the desktop from now on is kept, with how the screen looks now.
     */
    async teach(
        user: User,
        request: { name?: unknown; goal?: unknown; bot?: unknown },
    ): Promise<void> {
        this.#owner(user);
        const name = typeof request.name === "string" ? request.name.trim().slice(0, 80) : "";
        const goal = typeof request.goal === "string" ? request.goal.trim().slice(0, 1000) : "";

        if (name === "" || goal === "") {
            throw new HttpError(400, "Say what the skill is called, and what it does.");
        }

        let base = `${COMPUTER_HOME}/.agents/skills`;

        if (request.bot !== undefined && request.bot !== null && request.bot !== "") {
            const bot = this.#app.bots.list().find((each) => each.bot.id === request.bot);
            const cwd = bot === undefined ? undefined : this.#app.cwdOf(bot.conversationId);

            if (bot === undefined || cwd === undefined || !onComputer(cwd)) {
                throw new HttpError(
                    400,
                    "Only a bot on the shared computer can learn from the desktop.",
                );
            }

            base = `${cwd}/.agents/skills`;
        }

        const folder = `${base}/${skillSlug(name)}`;

        await this.#require(this.#env(), BACKGROUND_CONTEXT);
        await this.#freeFolder(folder);

        if (this.teaching.lesson !== undefined) {
            throw new HttpError(409, `You are already showing “${this.teaching.lesson.name}”.`);
        }

        if (this.#starting) {
            throw new HttpError(409, "A lesson is starting already.");
        }

        // The owner holds the desktop for the whole lesson: no bot acts on it meanwhile, and what bots had open closes
        // now, so the screen before is the one the steps start from.
        const who = { id: `owner:${user.id}`, name: user.name };
        // The screen before, kept on the computer until the skill is saved (a lesson outlives a restart of the server).
        const start = `${COMPUTER_HOME}/.cache/nadi-lessons/${randomUUID()}.png`;
        const env = this.#env();

        // The owner may hold it already, using it before the lesson: a failed start leaves that as it was, to its end.
        const before = this.lease.holder;

        this.#starting = true;

        try {
            this.#take(who, true, LESSON_MS);
            await new Promise((resolve) => setTimeout(resolve, 300));

            const made = await env.createDir(
                `${COMPUTER_HOME}/.cache/nadi-lessons`,
                { recursive: true },
                BACKGROUND_CONTEXT,
            );
            const written = made.ok
                ? await env.writeFile(
                      start,
                      Buffer.from(await screenshot(env, BACKGROUND_CONTEXT), "base64"),
                      BACKGROUND_CONTEXT,
                  )
                : made;

            if (!written.ok) {
                throw new HttpError(500, `Could not keep the screen: ${written.error.message}`);
            }

            await this.teaching.begin(user, {
                name,
                goal,
                folder,
                startedAt: this.#app.now(),
                start,
            });
        } catch (error) {
            // No lesson: the desktop is free again for the hour the lesson would have held it.
            if (before?.id === who.id) {
                this.lease.restore(before);
            } else {
                this.lease.release(who);
            }

            await env.remove(start, { force: true }, BACKGROUND_CONTEXT).catch(() => undefined);

            throw error;
        } finally {
            this.#starting = false;
        }
    }

    /**
     * Refuse a skill folder that is there already (another skill of that name) or that goes through a link: bots have
     * a shell on the computer, and could have put one where the owner's skill is about to be written.
     */
    async #freeFolder(folder: string): Promise<void> {
        const env = this.#env();
        const skills = folder.slice(0, folder.lastIndexOf("/"));

        for (const path of [skills.slice(0, skills.lastIndexOf("/")), skills, folder]) {
            const info = await env.fileInfo(path, BACKGROUND_CONTEXT);

            if (info.ok && info.value.kind === "symlink") {
                throw new HttpError(409, `${path} is a link: the skill is not saved through it.`);
            }

            if (info.ok && path === folder) {
                throw new HttpError(
                    409,
                    `A skill is in ${folder} already: give this one another name.`,
                );
            }
        }
    }

    /** Finish showing: save it as a skill (with the screen before and after), or drop it. Where it went, when saved. */
    async learned(user: User, save: boolean): Promise<{ folder: string } | { dropped: true }> {
        this.#owner(user);
        const lesson = this.teaching.lesson;
        const who = { id: `owner:${user.id}`, name: user.name };

        if (lesson === undefined) {
            throw new HttpError(409, "Nothing is being shown.");
        }

        if (!save) {
            await this.teaching.end();
            this.lease.release(who);
            await this.#env().remove(lesson.start, { force: true }, BACKGROUND_CONTEXT);

            return { dropped: true };
        }

        // Kept until it is saved: a save that fails (the computer stopped) can be tried again.
        await this.#freeFolder(lesson.folder);

        const env = this.#env();

        const write = async (path: string, content: string | Uint8Array) => {
            const written = await env.writeFile(path, content, BACKGROUND_CONTEXT);

            if (!written.ok) {
                throw new HttpError(500, `Could not save the skill: ${written.error.message}`);
            }
        };

        const made = await env.createDir(lesson.folder, { recursive: true }, BACKGROUND_CONTEXT);

        if (!made.ok) {
            throw new HttpError(500, `Could not save the skill: ${made.error.message}`);
        }

        await write(
            `${lesson.folder}/SKILL.md`,
            playbook({
                name: lesson.name,
                goal: lesson.goal,
                steps: lesson.steps,
                at: lesson.startedAt,
            }),
        );
        const before = await env.readBinaryFile(lesson.start, BACKGROUND_CONTEXT);

        await write(`${lesson.folder}/start.png`, before.ok ? before.value : new Uint8Array());
        await write(
            `${lesson.folder}/end.png`,
            Buffer.from(await screenshot(env, BACKGROUND_CONTEXT), "base64"),
        );
        await this.teaching.end();
        this.lease.release(who);
        await env.remove(lesson.start, { force: true }, BACKGROUND_CONTEXT);

        return { folder: lesson.folder };
    }

    /**
     * The owner's own click, typing, or program: it takes the desktop from any bot, for the lease's time. Signing in
     * says where the site opened: on this desktop, or in the owner's own Chrome (when the bots use that, or when the
     * owner asked, for a site that refuses this desktop), and whether their Chrome is there to ask for. Bringing a
     * sign-in says how many cookies came.
     */
    act(user: User, input: Record<string, unknown>): Promise<Acted> {
        // One at a time, in the order they came: typing and the Enter after it must not overlap, and a lesson keeps
        // the steps in the order they were done.
        const turn = this.#ownerTurn.then(() => this.#act(user, input));

        this.#ownerTurn = turn.catch(() => undefined);

        return turn;
    }

    async #act(user: User, input: Record<string, unknown>): Promise<Acted> {
        this.#owner(user);
        const who = { id: `owner:${user.id}`, name: user.name };

        if (input.action === "release") {
            const warning = await this.#camofoxInput(() => this.#app.computerCamofox.closeManual());

            if (warning) {
                this.#app.ownerNotice("warning", warning);
            }

            this.lease.release(who);
            this.#observations.clear(who.id);
            this.#close("only", who.id);

            return {};
        }

        if (input.action === "camofox") {
            await this.#camofoxInput(() => this.#app.computerCamofox.openManual());
            this.#take(who, true);

            return {};
        }

        if (input.action === "signin") {
            return {
                where: await this.#signIn(user, String(input.url ?? ""), input.in === "chrome"),
            };
        }

        if (input.action === "bring") {
            return { copied: await this.#bring(user, String(input.url ?? "")) };
        }

        let argv: string[] | undefined;

        try {
            argv = commandFor(input);
        } catch (error) {
            throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }

        await this.#require(this.#env(), BACKGROUND_CONTEXT);
        this.#take(who, true, this.teaching.lesson?.by === user.id ? LESSON_MS : LEASE_MS);

        if (argv !== undefined) {
            await this.#run(who, argv, this.#env(), BACKGROUND_CONTEXT);
            // Parsed from JSON: a JSON value already.
            await this.teaching.record(user, input as TaughtStep);
        }

        return {};
    }

    async #camofoxInput<T>(work: () => Promise<T>): Promise<T> {
        try {
            return await work();
        } catch (error) {
            throw new HttpError(
                409,
                error instanceof Error ? error.message : "Computer Camofox did not answer.",
            );
        }
    }

    /**
     * The owner signs in to a site for the bots, by hand, as in any browser. The site opens in a tab of the desktop's
     * browser, at the front ("desktop"), or in the owner's own Chrome when the bots use that ("chrome"). Or, when the
     * owner asks (`inChrome`), in their Chrome to bring the sign-in here after ("bring"): some sites refuse a sign-in
     * in the desktop's browser (X does, from a container) but take one there.
     */
    async #signIn(
        user: User,
        address: string,
        inChrome: boolean,
    ): Promise<"desktop" | "chrome" | "bring"> {
        const url = siteUrl(address);

        if (this.#app.hostChrome !== undefined || inChrome) {
            await openInHostChrome(this.#chrome(inChrome), url).catch((error: unknown) => {
                throw new HttpError(409, error instanceof Error ? error.message : String(error));
            });

            return inChrome ? "bring" : "chrome";
        }

        await this.#open(user, url);

        return "desktop";
    }

    /**
     * Bring a site's sign-in from the owner's Chrome to the desktop's browser: its cookies, nothing else of theirs. Its
     * tabs open here load again, signed in, or it opens in one. Resolves to how many cookies came: none, when the owner
     * is not signed in there.
     */
    async #bring(user: User, address: string): Promise<number> {
        const url = siteUrl(address);
        const chrome = this.#chrome(true);

        // Opening it here would fail after the copy.
        if (this.teaching.lesson !== undefined) {
            throw new HttpError(409, "Finish the recording first.");
        }

        const { copied, reloaded } = await copySignIn(
            connectHostChrome(chrome),
            new URL(url).hostname,
            await this.#app.computer.connectBrowser(),
        ).catch((error: unknown) => {
            throw new HttpError(409, error instanceof Error ? error.message : String(error));
        });

        if (copied > 0 && reloaded === 0) {
            await this.#open(user, url);
        }

        return copied;
    }

    /**
     * Whether the owner's own Chrome is there to bring sign-ins from: Nadi in WSL (PowerShell on Windows is the way
     * there), with the bots on the desktop's browser (on that Chrome, they have its sign-ins already).
     */
    #canBring(): boolean {
        this.#powershell ??= windowsPowerShell() ?? null;

        return this.#app.hostChrome === undefined && this.#powershell !== null;
    }

    /** The way to the owner's Chrome: the bots' own, or (`bring`) the one to bring a sign-in from. */
    #chrome(bring: boolean): string {
        if (!bring) {
            return this.#app.hostChrome!;
        }

        if (!this.#canBring()) {
            throw new HttpError(
                409,
                this.#app.hostChrome === undefined
                    ? "Chrome on your computer is only reachable when Nadi runs in WSL on Windows."
                    : "The bots use your Chrome already: sign in there.",
            );
        }

        return this.#powershell!;
    }

    /** Open a site for the owner in a tab of this desktop's browser, at the front. */
    async #open(user: User, url: string): Promise<void> {
        const who = { id: `owner:${user.id}`, name: user.name };

        // A recording keeps what is typed, and a password does not belong in a skill.
        if (this.teaching.lesson !== undefined) {
            throw new HttpError(409, "Finish the recording first.");
        }

        const env = this.#env();

        await this.#require(env, BACKGROUND_CONTEXT);
        this.#take(who, true);
        // The browser is the computer's, not the owner's program: "I'm done" leaves it running (nadi-browser).
        await this.#run(
            who,
            commandFor({
                action: "open",
                command: `nadi-browser '${url.replaceAll("'", "'\\''")}'`,
            })!,
            env,
            BACKGROUND_CONTEXT,
        );
    }

    /** Pick up a lesson the server stopped in the middle of. */
    async restore(): Promise<void> {
        const lesson = (await this.#app.harness.snapshot(LessonDoc, BACKGROUND_CONTEXT))?.lesson;

        this.teaching.restore(lesson);

        // The owner held the desktop for it: still, so no bot acts on it in the middle of the lesson.
        if (lesson !== undefined) {
            const owner = this.#app.config.userById(lesson.by);

            this.lease.take(
                { id: `owner:${lesson.by}`, name: owner?.name ?? "the owner" },
                true,
                LESSON_MS,
            );
        }
    }

    /** A bot's own run ended (not a subagent's): the desktop is free again; what it opened stays until another takes it. */
    runEnded(id: ConversationId): void {
        const holder = this.lease.holder;

        if (holder !== undefined && this.#app.rootOf(id) === id && holder.id === String(id)) {
            this.lease.release(holder);
            this.#observations.clear(holder.id);
        }
    }
}
