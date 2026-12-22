/**
 * What people ask of Pi: start and rename sessions, send messages (steer or queue), stop, withdraw, and change the
 * model, thinking level, or folder of a conversation; compact or reset its context and set its instructions; fork it,
 * or send a message again; set a goal or scheduled messages; and remove a session's worktree. Every command checks
 * who may do it, and changes others should know about become activity lines in the session's chat.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, extname, join, posix } from "node:path";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
    clampThinkingLevel,
    type ImageContent,
    type ModelThinkingLevel,
    type TextContent,
} from "@earendil-works/pi-ai";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import {
    type AgentChange,
    AgentDoc,
    type AgentState,
    configure as configureAgent,
    type ConversationCreateOptions,
    type Tx,
    type ConversationId,
    defineTask,
    type EntryId,
    type EntryRecord,
    type InputEntry,
    InboxDoc,
    type InboxItem,
    LiveDoc,
    type ModelRef,
    type SettledSubmissionRecord,
    type SubmissionId,
    type InputSubmissionDraft,
    type Task,
    type TaskRuntime,
    type UserInput,
} from "@earendil-works/pi-durable";
import type { NadiApp, SessionVisibility } from "../../app.ts";
import { GroupsDoc } from "../../nadi/bots/coordination/group-docs.ts";
import {
    assertNoPendingOmPlacementInTx,
    requireNoPendingOmPlacement,
} from "../../nadi/computer/host-cutover.ts";
import type { User } from "../../runtime/config.ts";
import {
    EFFORT_BY_KEY,
    EFFORT_KEY_OF,
    formatNamingTitle,
    type EffortKey,
    type NamingState,
    type NamingStatus,
    stripTitleMarker,
    TITLE_MARKERS,
} from "../lifecycle/titles.ts";
import {
    AuthorsDoc,
    chatIsArchived,
    ChatDoc,
    HeldDoc,
    type HeldMessage,
    heldRequest,
    type Notes,
    NotesDoc,
    PinsDoc,
    RequestSpeedDoc,
    type Schedule,
    type SessionMeta,
    SessionsDoc,
    STOPPED,
    type SubagentRecord,
    SubagentsDoc,
    TurnsDoc,
} from "../../storage/docs.ts";
import {
    ATTACHMENTS_HEADING,
    FILE_BLOCK,
    FROM_PREFIX,
    NOTE_ENTRY,
    splitAttachments,
} from "../records/entry-format.ts";
import { describe, HttpError, optionalText } from "../../runtime/errors.ts";
import { homePath } from "../../runtime/paths.ts";
import { mentionedPaths, viewFile } from "../../work/files/files.ts";
import type { BotProfile } from "../../nadi/bots/bots.ts";
import { assertNotComputerWorkspace } from "../../nadi/bots/bot-workspaces.ts";
import {
    profileStartModelSource,
    resolveDelegationPick,
    resolveProfileModel,
    setProfileModelSource,
    type DelegationSelector,
    type ProfileModel,
} from "../../nadi/bots/profile-model.ts";
import type { Extension } from "@earendil-works/pi-durable";
import { inComputerWorkspaces, normalFolder } from "../../nadi/computer/computer.ts";
import { isDelegationEntry } from "../../nadi/bots/coordination/delegation-entries.ts";
import {
    functionModelsFor,
    tracksVisionAttachments,
} from "../../nadi/function-models/function-models.ts";
import { attachmentImage } from "../../models/functions/tool-vision.ts";
import { viewFileIn } from "../../work/files/env-files.ts";
import { isThinkingLevel, THINKING_LEVELS } from "../../models/providers/models.ts";
import {
    checkedSpeed,
    type RequestSpeed,
    saveSpeed,
} from "../../models/providers/request-speed.ts";
import { writePiSession } from "../records/pi-sessions.ts";
import { snippet } from "../records/projection.ts";
import { globalModelSettings, projectModelDefault } from "../../models/providers/project-model.ts";
import { COMPUTER_SKILLS_UNAVAILABLE } from "../../nadi/skills/computer-skills.ts";
import type { HostFolders } from "../../nadi/skills/skill-folders.ts";
import { filterSkills, fitsSkillList, type SkillList } from "../../nadi/skills/skills.ts";
import {
    parseComputerSkill,
    readSkillIn,
    withinResourceDeadline,
} from "../../work/files/env-files.ts";
import {
    expandPromptTemplate,
    expandSkillCommand,
    parseSkillCommand,
    recoverSkillCommand,
    skillMessage,
} from "../../models/functions/prompts.ts";
import { clientKey, ownRequest, requestFor, requestPerson } from "./requests.ts";
import {
    type Resend,
    type ResendRequest,
    beforeMessage,
    resendContent,
    resendReceipt,
    resendRequest,
    resendSelection,
    resendSource,
    userContent,
} from "./resend.ts";
import { newestOf, reportingOf } from "../room.ts";
import { whyUnanswered } from "../runs/subagent-runs.ts";
import type { RunOutcome } from "../../triggers/schedules.ts";
import { describeMoment, describeRepeat, knownZone } from "../../runtime/when.ts";
import { inheritedPlacement } from "../../nadi/bots/coordination/worker-context.ts";
import {
    createWorktree,
    discardWorktree,
    releaseSessionWorktree,
    requireAvailableFolder,
    type Worktree,
} from "../../work/code/worktrees.ts";
import { windowChars } from "../../runtime/window-fit.ts";

const context = BACKGROUND_CONTEXT;

export type Attachment = { path: string; name: string; mime: string; size: number };

const computerUploadFolder = (cwd: string) =>
    posix.join(cwd, inComputerWorkspaces(cwd) ? ".cache/uploads" : "uploads");

function heldUpload(path: string, uploads: string, computerUploads?: string): string | undefined {
    const file = basename(path);
    const local = join(uploads, file);

    if (
        path !== local &&
        (computerUploads === undefined || path !== posix.join(computerUploads, file))
    ) {
        return undefined;
    }

    try {
        return lstatSync(local, { throwIfNoEntry: false })?.isFile() ? local : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The attachment a message's line names (`- <path> (<name>, <type>, <size> bytes)`, as `submit` writes it), when its
 * file is this conversation's upload: a held message taken back into the box keeps its files (Pi Pocket 53f1a942).
 */
function attachedFile(line: string, uploads: string, computerUploads?: string): Attachment[] {
    const tail = /, ([^,]+), (\d+) bytes\)(?: \[Image: .*)?$/.exec(line);

    if (!line.startsWith("- ") || tail === null) {
        return [];
    }

    const head = line.slice(2, tail.index);

    for (let at = head.indexOf(" ("); at !== -1; at = head.indexOf(" (", at + 1)) {
        const written = head.slice(0, at);
        const name = head.slice(at + 2);

        if (!written.endsWith(`-${name}`)) {
            continue;
        }

        const path = heldUpload(written, uploads, computerUploads);

        if (path !== undefined) {
            const mime = tail[1] === "unknown type" ? "" : tail[1]!;

            return [{ path, name, mime, size: Number(tail[2]) }];
        }
    }

    return [];
}

export interface SubmitRequest {
    text: string;
    attachments?: Attachment[];
    /** `steer` joins the running work after its current tool round; anything else queues a follow-up while busy. */
    mode?: "steer" | "followUp";
    /** Client-generated, so a retried POST does not submit twice. */
    requestId: string;
    /** Send the files the message mentions with `@` along with it, so Pi need not read them first. */
    inlineFiles?: boolean;
}

/** Attached images that also go to the model itself, when it takes images. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_INLINE_IMAGE = 5 * 1024 * 1024;
/** How many `@` mentioned files are looked at for one message. */
const MAX_MENTIONED = 10;
const IMAGE_MIME: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
};
const MAX_TITLE = 120;
/** A title as stored: one line, so it cannot pass for more lines where it is quoted (the main bot's lists, reports). */
const oneLine = (title: string): string => title.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE);
/**
 * What a subagent's name drops where it is quoted, to keep its letters, marks, and digits, in every script ("हिन्दी",
 * "サーバー"), its spaces, and ". _ -": no mark of its own then closes the quotes. Every quote mark goes, and every other
 * sign or symbol ("″", "´"); every control, those that turn the text around, hide, or end its isolate too; and the
 * modifier letters that are quote marks or apostrophes in form ("ʺ", "ʼ", "ˮ", the Greek "ʹ", NKo's "ߴ", the saltillo
 * "ꞌ").
 */
const UNQUOTED = /[^\p{L}\p{M}\p{N}\s._-]|[\u02B0-\u02FF\u0374\u07F4\u07F5\uA78B\uA78C]/gu;
/** A mark with no letter or digit under it (first, or after a space), which would sit on the quote beside it. */
const UNBORNE = /(?<![\p{L}\p{M}\p{N}])\p{M}+/gu;

/**
 * A person's activity line when they dealt with a subagent's failure, in its parent session: Pi named it, so quoted, and
 * isolated (U+2068 … U+2069), so a name that ends in right-to-left letters keeps the closing quote and what follows (the
 * line's clock) after it. It cannot end the isolate itself: such controls are among what it drops.
 */
export const dealtWith = (name: string): string => {
    const shown = snippet(name.replace(UNQUOTED, "").replace(UNBORNE, ""), 60);

    return `dealt with the failure of subagent “\u2068${shown}\u2069”`;
};

/** What dismissing a subagent's failure came to: `newer` when it failed again since the failure seen. */
type Dismissal = { dismissed: boolean; newer?: true };
type Hiding = { hidden: boolean; newer?: true };

/** An unresolved failure is identified by its time; older failures without a time use zero. */
function pendingSubagentFailure(record: SubagentRecord | undefined): number | undefined {
    if (record?.failed !== true || record.error === STOPPED) {
        return undefined;
    }

    const at = record.answeredAt ?? 0;

    return record.dealtAt === at ? undefined : at;
}

/** Longest handoff note for a new context, and longest instructions for Pi. */

export class StoredModelUnavailable extends HttpError {
    constructor(message: string) {
        super(409, message);
    }
}

/** Where a new session works: a folder, and the worktree it is in when the session has one of its own. */
type Place = { cwd: string; worktree?: Worktree; skipped: string[] };
type ResendOptions = { speed?: RequestSpeed; receipt?: SessionMeta["resendReceipt"] };
type PlacedFork = {
    at: number | undefined;
    title: string;
    sourceTitle: string;
    agent?: AgentChange;
    place: Place;
    resend?: Resend & ResendOptions;
};
type ForkOptions = { quiet?: boolean; metaPatch?: Pick<SessionMeta, "scratch"> };

/** What an internal caller adds to a new session (`createSession`). */
type NewSessionOptions = {
    projectDefaults?: boolean;
    /** The session tools' call that starts it (`SessionMeta.startedBy`). */
    startedBy?: string;
    bot?: BotProfile;
    instructions?: string;
    /** extensions this session selects besides the host's (a bot's own tools). */
    extensions?: Extension[];
    toolSelection?: import("../../nadi/tools/policy-types.ts").ToolSelection;
    profileModel?: ProfileModel;
    delegationSelector?: DelegationSelector;
    /** A task folder already checked on its side (`resolveTaskFolder`), persisted with the session. */
    placement?: SessionMeta["placement"];
    init?: ConversationCreateOptions["init"];
};

/** An entry id from a request, or a 400. */
/**
 * Worktrees are made on the side a folder's path is on (`worktrees.ts`). A chat placed on the other side (a Computer
 * bind at a path Host has too) gets none, rather than a checkout of the other side's folder.
 */
function requireWorktreeSide(app: NadiApp, cwd: string, onHost: boolean): void {
    if (onHost === app.claims(cwd)) {
        throw new HttpError(
            400,
            `This folder is placed on ${onHost ? "Host" : "the Computer"}, but its path would make the worktree on the other side: start it from a folder in ${onHost ? "a Host repository" : "the Computer's home"}.`,
        );
    }
}

function entryIdOf(value: unknown): number {
    const id = Number(value);

    if (!Number.isInteger(id) || id < 0) {
        throw new HttpError(400, "entryId must be a message id");
    }

    return id;
}

/**
 * An image file for the model, at most 2000 pixels a side as Pi's read tool sends images: models refuse bigger ones once
 * a conversation holds many, and then every request fails until they leave its context.
 */
async function modelImage(path: string, mimeType: string): Promise<ImageContent> {
    return modelImageOf(await readFile(path), mimeType);
}

/** As `modelImage`, for an image already read (noid: one from the shared computer). */
async function modelImageOf(bytes: Buffer, mimeType: string): Promise<ImageContent> {
    const image = await resizeImage(bytes, mimeType);

    if (image === null) {
        throw new Error("it could not be made small enough for the model");
    }

    return { type: "image", mimeType: image.mimeType, data: image.data };
}

/** A request's model, when it names one, must name a provider and a model id. */
function checkModel(asked: unknown): asserts asked is ModelRef | undefined {
    if (
        asked !== undefined &&
        (typeof asked !== "object" ||
            asked === null ||
            !("provider" in asked) ||
            !("modelId" in asked) ||
            typeof asked.provider !== "string" ||
            typeof asked.modelId !== "string")
    ) {
        throw new HttpError(400, "model must name a provider and a model id");
    }
}

function checkedThinkingLevel(level: unknown): ModelThinkingLevel | undefined {
    const text = optionalText(level, "thinkingLevel");

    if (text !== undefined && !isThinkingLevel(text)) {
        throw new HttpError(400, `thinkingLevel must be one of ${THINKING_LEVELS.join(", ")}`);
    }

    return text;
}

/** Validate a conversation's model pick without granting visibility or remembering it as the default. */
export function modelConfiguration(
    models: NadiApp["models"],
    request: { model?: unknown; thinkingLevel?: unknown },
    current?: Pick<AgentState, "model" | "thinkingLevel">,
) {
    const { model: asked, thinkingLevel: level } = request;

    checkModel(asked);
    const thinking = checkedThinkingLevel(level);
    const ref =
        asked === undefined ? current?.model : { provider: asked.provider, modelId: asked.modelId };
    const model = ref === undefined ? undefined : models.getModel(ref.provider, ref.modelId);

    if (asked !== undefined && model === undefined) {
        throw new HttpError(400, `Unknown model ${asked.provider}/${asked.modelId}`);
    }

    const wanted = thinking ?? current?.thinkingLevel ?? "off";
    const thinkingLevel = model === undefined ? wanted : clampThinkingLevel(model, wanted);

    return { ref, model, thinkingLevel };
}

/**
 * The request id `Commands.submit` gives a message: a person's own, or, sent `via` an assistant, one sent for them.
 * Code that sends once (a replayed tool call, a restarted round) looks for this id before it sends.
 */
export function submittedRequest(userId: string, key: string, via?: string): string {
    return via === undefined
        ? ownRequest(userId, clientKey(key))
        : requestFor(userId, clientKey(key));
}

/** A person's message to a failed subagent (`subagent`, its conversation), followed to its end; `failure`, its own then. */
type Followed = { subagent: number; requestId: string; failure: number; by: string };

/**
 * What a person's run of subagent `id` came to, on its record in its parent's `doc`, kept as its reports keep what Pi's
 * work came to: answered, it is done and needs nobody; unanswered, it failed again (or was stopped), which is its
 * failure now, and needs someone even if the one before was dismissed. Not while its record holds a failure newer than
 * `failure`, the one they wrote to: nobody saw that one. The subagent's name when this cleared its failure.
 */
function settle(
    doc: { agents: Record<string, SubagentRecord> },
    id: ConversationId,
    failure: number,
    result: { status: string; reason?: string; detail?: unknown },
): string | undefined {
    const name = Object.keys(doc.agents).find((each) => doc.agents[each]!.conversationId === id);
    const record = name === undefined ? undefined : doc.agents[name]!;

    if (record === undefined || (record.failed === true && (record.answeredAt ?? 0) !== failure)) {
        return undefined;
    }

    const cleared = record.failed === true && result.status !== "unanswered" ? name : undefined;

    record.answeredAt = Date.now();
    record.failed = result.status === "unanswered";

    if (result.status === "unanswered") {
        record.error = whyUnanswered(result.reason ?? "", result.detail);
    } else {
        delete record.error;
    }

    return cleared;
}

/**
 * What a person's message (`requestId`) to subagent `id` came to; undefined when it is not there, or is left in the
 * subagent's queue with no run to take it. Pi Durable leaves a failed run's queue alone, so a message sent while a run
 * went on, which then failed, waits for the next one someone sends, if anyone does: its follow ends then, and the
 * message stays where it is. Its known request id gives back the message sent, as it is now: nothing is sent again.
 */
export async function followed<I, S>(
    runtime: TaskRuntime<I, S, null, object>,
    id: ConversationId,
    requestId: string,
    context: Context,
): Promise<SettledSubmissionRecord | undefined> {
    // Where it is: gone, left (queued with no run), or sent. One commit reads both, and writes nothing.
    const where = async () => {
        let found = "gone" as "gone" | "left" | "sent";

        await runtime.commit(async (tx) => {
            const record = await tx.submissionByRequest(id, requestId);

            if (record !== undefined) {
                found =
                    record.status === "queued" && (await tx.doc(LiveDoc, id)).run === undefined
                        ? "left"
                        : "sent";
            }
        }, context);

        return found;
    };

    if ((await where()) !== "sent") {
        return undefined;
    }

    const submission = await (
        await runtime.conversation(id, context)
    )?.submit({ type: "input", content: "", requestId }, context);
    const watch = await runtime.watchDoc(LiveDoc, id, context);
    let leave!: () => void;
    const left = new Promise<undefined>((resolve) => {
        leave = () => resolve(undefined);
    });
    // The look under way, if any: one the watch started may still be going when it stops.
    let looking: Promise<void> = Promise.resolve();

    // Each time the subagent has no run, a look at whether this message is left behind. A failed one is reported.
    const look = (live: { run?: unknown } | null) => {
        if (live !== null && live.run === undefined) {
            looking = where().then(
                (found) => (found === "left" ? leave() : undefined),
                (error: unknown) => runtime.report(error),
            );
        }

        return looking;
    };

    if (submission === undefined) {
        await watch?.stop();

        return undefined;
    }

    try {
        if (watch !== undefined) {
            // A listener is never called inline, so the value it started on is this one's to look at.
            await look(watch.value);
            watch.start((call) => (call.kind === "value" ? look(call.value) : looking));
        }

        return await Promise.race([submission.wait(context), left]);
    } finally {
        // On every way out, so no watch outlives the phase, nor a look its commit.
        await watch?.stop();
        await looking;
    }
}

function holdMessage(
    item: Exclude<InboxItem, { mode: "write" }>,
    first: string | undefined,
    now: number,
): HeldMessage {
    const person = requestPerson(first);

    return {
        key: String(item.id),
        content: copyJson(item.content) as JsonValue,
        mode: item.mode,
        // Keep who wrote the original message and whose work it is.
        requestId:
            first === undefined ? `held-${String(item.id)}` : heldRequest(first, Number(item.id)),
        ...(item.entry === undefined ? {} : { entry: copyJson(item.entry) as JsonValue }),
        ...(person?.wrote === true ? { by: person.userId } : {}),
        heldAt: now,
    };
}

function setChatArchive(meta: SessionMeta, archived: boolean, now: number): void {
    if (meta.bot === undefined) {
        if (!archived && meta.archived === true && meta.routineRun !== undefined) {
            meta.updatedAt = now;
        }

        meta.archived = archived;
    } else if (meta.bot.main === true && archived) {
        throw new HttpError(400, "The main bot stays.");
    } else if (meta.archived === true) {
        throw new HttpError(409, "Restore the retired bot in Edit bot first.");
    } else if (archived) {
        meta.chatArchived = true;
    } else {
        delete meta.chatArchived;
    }
}

export class Commands {
    readonly #app: NadiApp;
    /**
     * Follows a person's message to a failed subagent to its end and settles the failure by it (`settle`): a task of the
     * parent's, beside its work, so a restart before the run ends still settles it, as the subagent's reports do Pi's
     * work. It finds the message by its request id, and never sends one (`followed`). Answered, the parent's activity
     * says who dealt with the failure. A message left in the queue by a run that failed ends it, settling nothing.
     */
    readonly followTask: Task<Followed, { phase: "wait" }, null, object>;

    constructor(app: NadiApp) {
        this.#app = app;
        this.followTask = defineTask<Followed, { phase: "wait" }, null>({
            name: "pocket.follow-failure",
            version: 1,
            initial: () => ({ phase: "wait" }),
            phases: {
                wait: async (task, runtime, context) => {
                    const { subagent, requestId, failure, by } = task.input;
                    const id = subagent as unknown as ConversationId;
                    const settled = await followed(runtime, id, requestId, context);
                    let cleared: string | undefined;

                    await runtime.commit(async (tx) => {
                        if (settled !== undefined) {
                            cleared = settle(
                                await tx.doc(SubagentsDoc, runtime.conversationId),
                                id,
                                failure,
                                settled,
                            );
                        }

                        return {
                            status: "terminal",
                            outcome: { status: "completed", result: null },
                        };
                    }, context);

                    const user = app.config.userById(by);

                    if (cleared !== undefined && user !== undefined) {
                        await app.collab.activity(runtime.conversationId, user, dealtWith(cleared));
                    }
                },
            },
            abort: (_task, runtime, context) =>
                runtime.commit(
                    () => ({ status: "terminal", outcome: { status: "aborted" } }),
                    context,
                ),
        });
    }

    /** Start a session in a folder; with `worktree`, in a git worktree of its own made from that folder. */
    createInteractiveSession(
        user: User,
        request: { cwd?: string; title?: string; worktree?: unknown },
    ) {
        const { config } = this.#app;

        return this.createSession(user, request, {
            init: async (tx, id) => {
                const speed = config.defaultModel?.speed;

                if (
                    speed === "fast" &&
                    user.role === "owner" &&
                    config.userById(user.id)?.role === "owner"
                ) {
                    await saveSpeed(tx, id, speed);
                }
            },
        });
    }

    async createSession(
        user: User,
        request: { cwd?: string; title?: string; worktree?: unknown },
        {
            projectDefaults = true,
            bot,
            instructions,
            extensions,
            startedBy,
            toolSelection,
            profileModel,
            delegationSelector,
            placement,
            init,
        }: NewSessionOptions = {},
    ): Promise<{ id: ConversationId }> {
        const app = this.#app;

        app.requireSteer(user);

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session and cannot start new ones.");
        }

        const given = optionalText(request.title, "title");
        const title = (given === undefined ? undefined : oneLine(given)) || undefined;
        const requested = optionalText(request.cwd, "cwd") ?? app.defaultCwd;
        const { folder, remote } = this.#sessionFolder(user, requested, request, placement);
        const now = Date.now();

        return this.#inPlace(
            folder,
            request.worktree === true,
            title ?? basename(folder),
            async ({ cwd, worktree }) => {
                // An internal caller about to apply a person's explicit model keeps its previous starting pair.
                const initial = await this.sessionStartModel(
                    projectDefaults && !remote ? cwd : undefined,
                    profileModel,
                    delegationSelector,
                );
                const conversation = await app.harness.createConversation(
                    {
                        ownership: { kind: "ownerless" },
                        agent: {
                            ...initial,
                            cwd,
                            instructions,
                            extensions: extensions === undefined ? undefined : { add: extensions },
                        },
                        init: async (tx, id) => {
                            await this.#saveNewSession(
                                tx,
                                id,
                                {
                                    cwd,
                                    createdAt: now,
                                    updatedAt: now,
                                    createdBy: user.id,
                                    ...(title === undefined ? {} : { title }),
                                    ...(worktree === undefined ? {} : { worktree }),
                                    ...(placement === undefined ? {} : { placement }),
                                    ...(bot === undefined ? {} : { bot }),
                                    ...(startedBy === undefined ? {} : { startedBy }),
                                    ...profileStartModelSource(profileModel, delegationSelector),
                                },
                                toolSelection,
                            );
                            await init?.(tx, id);
                        },
                    },
                    context,
                );

                return { id: conversation.id };
            },
        );
    }

    #sessionFolder(
        user: User,
        requested: string,
        { worktree }: { worktree?: unknown },
        placement?: SessionMeta["placement"],
    ) {
        const app = this.#app;
        const remote =
            placement === undefined
                ? app.claims(normalFolder(requested))
                : placement.env === "computer";

        // The shared computer keeps the owner's logins.
        if (remote && user.role !== "owner") {
            throw new HttpError(403, "Only the owner works on the shared computer.");
        }

        // A placed Computer folder was checked there, without making it: never look for it on this machine.
        const folder =
            placement?.env === "computer"
                ? normalFolder(requested)
                : app.workspace.prepareFolder(requested);

        if (worktree === true && placement !== undefined) {
            requireWorktreeSide(app, folder, placement.env === "host");
        }

        return { folder, remote };
    }

    async #saveNewSession(
        tx: Tx,
        id: ConversationId,
        meta: import("../../storage/docs.ts").SessionMeta,
        toolSelection?: import("../../nadi/tools/policy-types.ts").ToolSelection,
    ): Promise<void> {
        // A fresh Om may already have Pi's startup fallback before setup chooses a default.
        if (meta.bot?.main && this.#app.config.onboarding === "new") {
            meta.setupModel = true;
        }

        if (meta.bot !== undefined && toolSelection !== undefined) {
            await this.#app.toolPolicies.apply(
                tx,
                id,
                meta.bot,
                meta.bot.file === undefined
                    ? {
                          override: toolSelection,
                          local: {
                              ...(toolSelection.defaultTools === true
                                  ? { defaultTools: true as const }
                                  : {}),
                              ...(toolSelection.tools === undefined
                                  ? {}
                                  : { tools: toolSelection.tools }),
                              ...(toolSelection.toolGroups === undefined
                                  ? {}
                                  : { toolGroups: toolSelection.toolGroups }),
                              ...(toolSelection.excludeTools === undefined
                                  ? {}
                                  : { excludeTools: toolSelection.excludeTools }),
                          },
                      }
                    : { file: toolSelection },
            );
        }

        const { items } = await tx.doc(SessionsDoc);

        requireAvailableFolder(items, meta.cwd);
        items[String(id)] = meta;
    }

    /**
     * Continue one of Pi's sessions from the terminal here: a new session with its history, in its folder, with its model
     * when that one is signed in here (`pi-sessions.ts`). The owner's, as Pi's own files are.
     */
    async continuePiSession(user: User, path: string): Promise<{ id: ConversationId }> {
        const app = this.#app;
        const session = await app.piSessions.read(user, path);
        let cwd: string;

        try {
            cwd = app.workspace.checkDirectory(session.cwd);
        } catch {
            throw new HttpError(
                400,
                `The folder this Pi session worked in is not there anymore: ${session.cwd}`,
            );
        }

        const start = this.#defaultModel(session);
        const title = session.title.slice(0, MAX_TITLE);
        const now = Date.now();
        const conversation = await app.harness.createConversation(
            {
                ownership: { kind: "ownerless" },
                agent: {
                    cwd,
                    ...(start.model === undefined ? {} : { model: start.model }),
                    ...(start.thinkingLevel === undefined
                        ? {}
                        : { thinkingLevel: start.thinkingLevel }),
                },
                init: async (tx, id) => {
                    (await tx.doc(SessionsDoc)).items[String(id)] = {
                        cwd,
                        title,
                        createdAt: now,
                        updatedAt: now,
                        createdBy: user.id,
                        fromPi: { session: session.id, count: session.count },
                    };
                    await writePiSession(tx, id, session, {
                        session: session.id,
                        title: session.title,
                        file: path,
                    });
                },
            },
            context,
        );

        return { id: conversation.id };
    }

    /**
     * Run `create` with the folder a new session works in: `cwd` itself, or, when `isolated`, the matching folder in a
     * new git worktree made from it, named after `label`. A worktree whose session `create` did not make is discarded.
     */
    async #inPlace<T>(
        cwd: string,
        isolated: boolean,
        label: string,
        create: (place: Place) => Promise<T>,
    ): Promise<T> {
        if (!isolated) {
            return create({ cwd, skipped: [] });
        }

        const made = await createWorktree(this.#app, cwd, label);

        try {
            return await create(made);
        } catch (error) {
            await discardWorktree(this.#app, made.worktree).catch((cleanup: unknown) =>
                this.#app.log(`worktree ${made.worktree.path} left behind: ${describe(cleanup)}`),
            );

            throw error;
        }
    }

    /** Legacy force requests never bypass release checks. */
    async removeWorktree(id: ConversationId, user: User, _force?: unknown): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        const branch = await releaseSessionWorktree(app, id);

        await app.collab.activity(
            id,
            user,
            `released the worktree; the branch ${branch} stays and this session is read-only`,
        );
    }

    /** Resolve the same starting pair for an explicit session or a first-send reservation. */
    async sessionStartModel(
        cwd: string | undefined,
        profile?: ProfileModel,
        selector?: DelegationSelector,
    ): Promise<ProfileModel> {
        const fallback = () => this.defaultModel(cwd);

        if (selector !== undefined) {
            return resolveDelegationPick(this.#app, profile, fallback, selector);
        }

        return profile === undefined
            ? fallback()
            : resolveProfileModel(this.#app, profile, fallback);
    }

    /** The model and thinking level a new session starts with now. */
    defaultModel(cwd?: string): { model?: ModelRef; thinkingLevel?: ModelThinkingLevel } {
        return this.#defaultModel(undefined, cwd);
    }

    /**
     * The model a new session starts with, always one a person chose: `prefer` (with its thinking level) when it is
     * signed in here, or else the owner's default, even when it is not signed in now: the session then shows that, and
     * its first message fails in sight, where another model would spend on what nobody chose for it. Without an owner's
     * default, ordinary sessions consult trusted project defaults in their final cwd, then the last picked model,
     * then Pi's global default. A no-cwd caller (imports, bot naming) keeps the legacy default selection. Never
     * the first model there is: with none chosen, the session starts without a model, and someone picks one.
     */
    #defaultModel(
        prefer?: {
            model: { provider: string; modelId: string } | null;
            thinkingLevel: string;
        },
        cwd?: string,
    ): {
        model?: ModelRef;
        thinkingLevel?: ModelThinkingLevel;
    } {
        const picked = this.#availableModel(prefer?.model?.provider, prefer?.model?.modelId);
        const { model, thinkingLevel } =
            picked === undefined
                ? this.#startupDefault(cwd)
                : { model: picked, thinkingLevel: prefer?.thinkingLevel };

        if (model === undefined) {
            return {};
        }

        return {
            model: { provider: model.provider, modelId: model.id },
            thinkingLevel: clampThinkingLevel(
                model,
                (thinkingLevel ?? "off") as ModelThinkingLevel,
            ),
        };
    }

    #availableModel(provider?: string, id?: string) {
        if (provider === undefined || id === undefined) {
            return undefined;
        }

        return this.#app.models
            .getAvailableSnapshot()
            .find((model) => model.provider === provider && model.id === id);
    }

    #startupDefault(cwd?: string) {
        const { models, config, settings } = this.#app;
        const chosen = config.defaultModel;

        if (chosen !== undefined) {
            return {
                model: models.getModel(chosen.provider, chosen.modelId),
                thinkingLevel: chosen.thinkingLevel,
            };
        }

        const defaults = cwd === undefined ? settings : globalModelSettings(cwd);
        const project = cwd === undefined ? undefined : projectModelDefault(cwd, defaults, models);

        if (project !== undefined) {
            return project;
        }

        const last = config.lastModel;
        const lastPicked = this.#availableModel(last?.provider, last?.modelId);

        if (lastPicked !== undefined) {
            return { model: lastPicked, thinkingLevel: last?.thinkingLevel };
        }

        // A new session uses its own project, not the server's starting folder. Imports keep the old default.
        if (cwd === undefined) {
            return {
                model: this.#availableModel(
                    settings.getDefaultProvider(),
                    settings.getDefaultModel(),
                ),
                thinkingLevel: settings.getDefaultThinkingLevel(),
            };
        }

        const global = defaults.getGlobalSettings();

        return {
            model: this.#availableModel(global?.defaultProvider, global?.defaultModel),
            thinkingLevel: global?.defaultThinkingLevel,
        };
    }

    async updateSession(
        id: ConversationId,
        user: User,
        patch: {
            title?: string;
            archived?: boolean;
            naming?: { status?: NamingStatus; effort?: EffortKey | null };
        },
    ): Promise<{ repeating: number }> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);
        optionalText(patch.title, "title");

        if (patch.archived !== undefined && typeof patch.archived !== "boolean") {
            throw new HttpError(400, "archived must be true or false");
        }

        if (patch.naming !== undefined) {
            if (
                typeof patch.naming !== "object" ||
                patch.naming === null ||
                Array.isArray(patch.naming)
            ) {
                throw new HttpError(400, "naming must be an object");
            }

            if (
                patch.naming.status !== undefined &&
                (typeof patch.naming.status !== "string" ||
                    !Object.hasOwn(TITLE_MARKERS, patch.naming.status))
            ) {
                throw new HttpError(
                    400,
                    "naming.status must be open, close, later, waiting or drop",
                );
            }

            if (
                patch.naming.effort !== undefined &&
                patch.naming.effort !== null &&
                (typeof patch.naming.effort !== "string" ||
                    !Object.hasOwn(EFFORT_BY_KEY, patch.naming.effort))
            ) {
                throw new HttpError(400, "naming.effort must be small, medium, large or null");
            }
        }

        const before = app.sessionMeta(id);
        let savedTitle: string | undefined;

        await app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);
            const meta = sessions.items[String(id)];

            if (meta === undefined) {
                throw new HttpError(404, "Not a session");
            }

            // A rename moves the session up the list. Archiving does not: brought back, or undone, it returns to where it was.
            if (patch.naming !== undefined) {
                const rawBody =
                    patch.title !== undefined
                        ? oneLine(patch.title)
                        : (meta.naming?.body ?? stripTitleMarker(meta.title ?? ""));

                if (rawBody === "") {
                    delete meta.title;
                    delete meta.naming;
                } else {
                    const status: NamingStatus =
                        patch.naming.status ?? meta.naming?.status ?? "open";
                    const effortInput: EffortKey | null =
                        patch.naming.effort !== undefined
                            ? patch.naming.effort
                            : meta.naming?.effort !== undefined
                              ? EFFORT_KEY_OF[meta.naming.effort]
                              : null;

                    if (effortInput === null && status === "open") {
                        meta.title = rawBody;
                        delete meta.naming;
                    } else {
                        const effortEmoji =
                            effortInput !== null ? EFFORT_BY_KEY[effortInput] : undefined;
                        const nextNaming: NamingState = {
                            body: rawBody,
                            status,
                            ...(effortEmoji === undefined ? {} : { effort: effortEmoji }),
                        };
                        const formatted = formatNamingTitle(nextNaming);

                        meta.naming = {
                            body: formatted.body,
                            status,
                            ...(effortEmoji === undefined ? {} : { effort: effortEmoji }),
                        };
                        meta.title = formatted.title;
                    }
                }

                savedTitle = meta.title;
                meta.titleRevision = (meta.titleRevision ?? 0) + 1;
                meta.autoTitle = "manual";
                meta.updatedAt = Date.now();
            } else if (patch.title !== undefined) {
                meta.title = oneLine(patch.title) || undefined;
                savedTitle = meta.title;
                meta.titleRevision = (meta.titleRevision ?? 0) + 1;
                meta.autoTitle = "manual";
                delete meta.naming;
                meta.updatedAt = Date.now();
            }

            if (patch.archived !== undefined) {
                setChatArchive(meta, patch.archived, app.now());
            }
        }, context);
        const title = savedTitle ?? (patch.title === undefined ? undefined : oneLine(patch.title));

        if (title !== undefined && title !== "" && title !== before?.title) {
            await app.collab.activity(id, user, `renamed the session to “${title}”`);
        }

        if (patch.archived !== undefined && patch.archived !== chatIsArchived(before)) {
            await app.collab.activity(
                id,
                user,
                patch.archived
                    ? "archived the session"
                    : "brought the session back from the archive",
            );
        }

        // Archiving leaves its repeating schedules running: the person is told how many.
        const repeating =
            patch.archived === true
                ? (await app.schedules.list(id)).filter((item) => item.every !== undefined).length
                : 0;

        return { repeating };
    }

    async #computerSkillMessage(
        cwd: string,
        text: string,
        selected: SkillList,
        folders: HostFolders,
    ): Promise<string> {
        const command = parseSkillCommand(text);

        if (command === undefined) {
            throw new HttpError(400, "Name a computer skill with /skill:name.");
        }

        try {
            return await withinResourceDeadline(async (ctx) => {
                const resources = this.#app.computerResources(cwd, folders);
                const skill = filterSkills(await resources.skills(ctx), selected).find(
                    ({ name }) => name === command.name,
                );

                if (skill === undefined) {
                    throw new HttpError(400, "That skill was not found on the computer.");
                }

                const path = skill.filePath;

                const source = await readSkillIn(resources.env, path, ctx).catch(() => undefined);
                const current =
                    source === undefined
                        ? undefined
                        : parseComputerSkill(path, source, skill.fallbackName);

                if (source === undefined || current?.name !== command.name) {
                    throw new HttpError(
                        409,
                        "Could not read that skill on the computer. It may have changed, be missing, unreadable, or larger than 256 KB.",
                    );
                }

                return skillMessage({ ...current, path }, source, command.request);
            }, context);
        } catch (error) {
            throw error instanceof HttpError
                ? error
                : new HttpError(503, COMPUTER_SKILLS_UNAVAILABLE);
        }
    }

    async #skillSelection(id: ConversationId, text: string) {
        const selected = await this.#app.toolPolicies.selectedSkills(id, context);

        if (!fitsSkillList([parseSkillCommand(text)?.name ?? ""], selected)) {
            throw new HttpError(403, "That skill is not on this profile's list.");
        }

        return selected;
    }

    async #recheckSkillSelection(id: ConversationId, text: string, expanded: boolean) {
        if ((await this.#skillSelection(id, text)) !== undefined && !expanded) {
            throw new HttpError(409, "That skill was not found or could not be read here.");
        }
    }

    async #expandSlash(
        id: ConversationId,
        typed: string,
        location: { cwd: string; onHost: boolean },
    ) {
        if (!typed.startsWith("/skill:")) {
            return expandPromptTemplate(typed, this.#app.promptTemplates(id)) ?? typed;
        }

        const selected = await this.#skillSelection(id, typed);
        const folders = await this.#app.skillFoldersOf(id);

        if (!location.onHost) {
            return this.#computerSkillMessage(location.cwd, typed, selected, folders);
        }

        const expanded = expandSkillCommand(
            typed,
            filterSkills(this.#app.skillCommands(id, location.cwd, folders), selected),
        );

        if (expanded === undefined && selected !== undefined) {
            throw new HttpError(409, "That skill was not found or could not be read here.");
        }

        return expanded ?? typed;
    }

    /** A new admission of old or edited text must resolve the skill again, not reuse the embedded body. */
    async #refreshSkillText(id: ConversationId, text: string, recover: boolean): Promise<string> {
        const wrapped = recover && text.startsWith('<skill name="');
        const invocation = wrapped ? recoverSkillCommand(text) : text;

        if (invocation === undefined) {
            throw new HttpError(409, "Could not identify the skill in that message.");
        }

        if (!invocation.startsWith("/skill:")) {
            return text;
        }

        const [written] = splitAttachments(invocation);
        const typed = written.trim();
        const app = this.#app;
        const location = { cwd: app.cwdOf(id), onHost: app.onHost(id) };
        const expanded = await this.#expandSlash(id, typed, location);

        await this.#recheckSkillSelection(id, typed, expanded !== typed);

        if (app.cwdOf(id) !== location.cwd || app.onHost(id) !== location.onHost) {
            throw new HttpError(409, "The session changed while its skill loaded; send it again.");
        }

        if (wrapped && expanded === typed) {
            throw new HttpError(409, "That skill was not found or could not be read here.");
        }

        return expanded + invocation.slice(written.length);
    }

    async #heldContent(id: ConversationId, item: HeldMessage): Promise<UserInput> {
        const content = item.content as unknown as UserInput;
        const first = typeof content === "string" ? undefined : content[0];
        const text =
            typeof content === "string" ? content : first?.type === "text" ? first.text : undefined;

        if (text === undefined) {
            return content;
        }

        const speaker = FROM_PREFIX.exec(text)?.[0] ?? "";
        const via = /^\[via [^\]\n]+\] /.exec(text.slice(speaker.length))?.[0] ?? "";
        const prefix = speaker + via;
        const refreshed =
            prefix + (await this.#refreshSkillText(id, text.slice(prefix.length), true));

        if (refreshed === text) {
            return content;
        }

        return typeof content === "string"
            ? refreshed
            : [{ ...first, type: "text", text: refreshed }, ...content.slice(1)];
    }

    async #recheckSlashSession(
        id: ConversationId,
        user: User,
        location: { cwd: string; onHost: boolean },
        skill: boolean,
        visibility?: SessionVisibility,
    ): Promise<void> {
        const app = this.#app;

        try {
            const sender = app.config.userById(user.id);

            if (sender === undefined) {
                throw new Error("Sender no longer exists");
            }

            await app.requireDriver(id, sender);
            app.requireSteer(sender);
            app.requireSee(sender, id, visibility);

            if (
                app.config.userById(user.id) === sender &&
                app.onHost(id) === location.onHost &&
                app.cwdOf(id) === location.cwd
            ) {
                return;
            }
        } catch {
            // The sender no longer has the same access to this session.
        }

        throw new HttpError(
            409,
            `The session changed while its ${skill ? "skill" : "template"} loaded; send it again.`,
        );
    }

    /** Refuse known unavailability without refreshing credentials or substituting another model. */
    async storedModelForAdmission(id: ConversationId, tx?: Tx) {
        const app = this.#app;
        const ref = (tx === undefined ? await app.agentState(id) : await tx.doc(AgentDoc, id))
            ?.model;

        if (ref === undefined) {
            return undefined;
        }

        const model = app.models.getModel(ref.provider, ref.modelId);

        if (model === undefined || !app.models.hasConfiguredAuth(ref.provider)) {
            const bot = app.bots.of(id);
            const subject = bot === undefined ? "This chat's" : `${bot.name}'s`;

            throw new StoredModelUnavailable(
                `${subject} model ${ref.provider}/${ref.modelId} is unavailable: sign in or pick another model.`,
            );
        }

        return model;
    }

    async #checkCanSubmit(
        id: ConversationId,
        user: User,
        visibility?: SessionVisibility,
    ): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id, visibility);
        await app.requireDriver(id, user);

        // The main bot with its session tools off takes nothing, from its person either: it would run without its rules, and
        // be compacted without its own summary (`nadi/context/compaction.ts`). What else goes to it (reports, schedules, watches)
        // waits meanwhile.
        if (app.sessionTools.ownerOf(id) !== undefined && !app.sessionTools.available(user)) {
            throw new HttpError(409, "The main bot's session tools are turned off in Extensions.");
        }

        await requireNoPendingOmPlacement(app, id);
    }

    /**
     * Send a message to Pi as `user`. With `via`, a bot sends it for them: it is marked as sent through
     * it, and is theirs to pay for and steer, but not their own words (`requestFor`). Only server code passes `via`.
     */
    async submit(
        id: ConversationId,
        user: User,
        request: SubmitRequest,
        via?: string,
        admission?: {
            beforeSubmit(): Promise<{ user: User; context: Context }>;
            afterSubmit(): void;
        },
        /** Only a person's own route passes one (`NadiApp.openVisibility`): bots' tools never do. */
        visibility?: SessionVisibility,
    ): Promise<{ submissionId: SubmissionId; requestId: string }> {
        const app = this.#app;

        await this.#checkCanSubmit(id, user, visibility);

        const conversation = await app.conversation(id);
        const typed = request.text.trim();
        const skill = typed.startsWith("/skill:");
        const location = typed.startsWith("/")
            ? { cwd: app.cwdOf(id), onHost: app.onHost(id) }
            : undefined;
        const text = location === undefined ? typed : await this.#expandSlash(id, typed, location);
        const expansion = text === typed ? undefined : location;
        const attachments = request.attachments ?? [];

        if (text === "" && attachments.length === 0) {
            throw new HttpError(400, "Nothing to send");
        }

        const model = await this.storedModelForAdmission(id);

        if (model === undefined) {
            throw new HttpError(409, "Pick a model for this conversation first.");
        }

        app.spend.check(user, id);

        if (expansion !== undefined) {
            await this.#recheckSlashSession(id, user, expansion, skill, visibility);
        }

        const where = app.onHost(id)
            ? attachments.map((file) => file.path)
            : await this.#copyToComputer(id, attachments);
        const lines = attachments.map(
            (file, index) =>
                `- ${where[index]} (${file.name}, ${file.mime || "unknown type"}, ${file.size} bytes)`,
        );
        // The heading whole, with files alone too: what reads the message splits it there.
        const written =
            lines.length === 0 ? text : `${text}${ATTACHMENTS_HEADING}${lines.join("\n")}`;
        const body = this.messageText(
            user,
            via === undefined ? written : `[via ${via}] ${written}`,
        );
        const mentioned =
            request.inlineFiles === true
                ? await this.#mentionedFiles(id, user, typed, model.input.includes("image"))
                : [];
        const images = await this.#attachmentImages(id, attachments, where, {
            botAcceptsImages: model.input.includes("image"),
            fromOwner: via === undefined && user.role === "owner",
        });
        const parts: (TextContent | ImageContent)[] = [
            { type: "text", text: body },
            ...mentioned,
            ...images,
        ];
        const content = parts.length === 1 ? body : parts;
        const requestId = this.#messageRequest(id, user, request.requestId, via);
        // Never allow a private browser send in a Group room to steer into an active Group round and share its published answer.
        const whenBusy = request.mode === "steer" && !visibility?.groupRoom ? "steer" : "followUp";
        const draft = { type: "input", content, whenBusy, requestId } as const;
        // A failed subagent's failure as the person writes to it: what their message comes to settles it.
        const failure = await this.#failureOf(id);

        let submitContext = context;

        // Human extension starts acquire a short policy lease after preparation. Its context checks policy again
        // when durable admission reaches the mutation line, not just before it joins the queue.
        if (admission !== undefined) {
            const accepted = await admission.beforeSubmit();

            user = accepted.user;
            submitContext = accepted.context;
        }

        let submission;

        try {
            if (expansion !== undefined) {
                await this.#recheckSlashSession(id, user, expansion, skill, visibility);
            }

            if (skill) {
                await this.#recheckSkillSelection(id, typed, expansion !== undefined);
            }

            submitContext.abortSignal?.throwIfAborted();
            submission = await this.#admitMessage(
                conversation,
                user,
                draft,
                via,
                submitContext,
                visibility,
            );
        } finally {
            admission?.afterSubmit();
        }

        app.collab.setTyping(id, user, null);
        await this.#touched(id, typed);

        // A person's own words: bots may message each other again (`nadi/bots/coordination/intercom.ts`).
        if (via === undefined) {
            await app.botMail.personWrote(id);
        }

        this.reportUnanswered(id, submission.wait(context));

        if (failure !== undefined) {
            await this.#followFailure(id, user, failure, requestId);
        }

        return { submissionId: submission.id, requestId };
    }

    #messageRequest(id: ConversationId, user: User, key: string, via: string | undefined): string {
        const app = this.#app;

        // A client key cannot contain the extra separator. Schedules and bot mail have their own request ids.
        if (
            via === undefined &&
            user.role === "owner" &&
            app.sessionMeta(id)?.bot?.kind === "host" &&
            app.sessionTools.isMainBotSession(id)
        ) {
            return ownRequest(user.id, `host-owner:${clientKey(key)}`);
        }

        return submittedRequest(user.id, key, via);
    }

    async #admitMessage(
        conversation: Awaited<ReturnType<NadiApp["conversation"]>>,
        user: User,
        draft: InputSubmissionDraft & { requestId: string },
        via: string | undefined,
        ctx: Context,
        visibility?: SessionVisibility,
    ) {
        const app = this.#app;

        if (visibility?.groupRoom === true) {
            const id = await app.harness.commit(async (tx) => {
                await app.assertNotDeletedInTx(tx, conversation.id);
                const binding = app.sessionMeta(conversation.id)?.groupRoom;
                const group = binding
                    ? (await tx.doc(GroupsDoc)).groups[binding.groupId]
                    : undefined;

                if (
                    binding === undefined ||
                    group === undefined ||
                    !group.members.includes(binding.botId) ||
                    group.rooms?.[binding.botId] !== Number(conversation.id)
                ) {
                    throw new HttpError(404, "This Group room is no longer active.");
                }

                return conversation.admit(tx, draft);
            }, ctx);

            return (await app.harness.submission(id, ctx))!;
        }

        const root = app.rootOf(conversation.id);
        const scratch = app.sessionMeta(root)?.scratch;
        const mainOriginal = app.sessionTools.isMainBotSession(conversation.id);
        const ownerBot =
            via === undefined && user.role === "owner" && app.sessionTools.isBot(conversation.id);

        if (!ownerBot && scratch === undefined && !mainOriginal) {
            return conversation.submit(draft, ctx);
        }

        const id = await app.harness.commit(async (tx) => {
            if (mainOriginal) {
                await assertNoPendingOmPlacementInTx(app, tx, conversation.id);
            }

            if (scratch !== undefined) {
                const live = (await tx.doc(SessionsDoc)).items[String(root)]?.scratch;

                if (live === undefined || live.ended !== undefined) {
                    throw new HttpError(404, "Scratch has ended.");
                }
            }

            return ownerBot
                ? this.admitOwnerBotInput(tx, conversation, draft)
                : conversation.admit(tx, draft);
        }, ctx);

        return (await app.harness.submission(id, ctx))!;
    }

    /** A person's input to a bot resets its automatic delegation allowance only on a new request. */
    async admitOwnerBotInput(
        tx: Tx,
        conversation: Awaited<ReturnType<NadiApp["conversation"]>>,
        draft: InputSubmissionDraft & { requestId: string },
    ): Promise<SubmissionId> {
        await this.#app.assertNotDeletedInTx(tx, conversation.id);
        await this.#app.bots.delegations.resetAutomatic(tx, conversation.id, draft.requestId);

        return conversation.admit(tx, draft);
    }

    /** When a subagent (`id`, its conversation) failed, if it is failed now (not stopped); undefined otherwise. */
    async #failureOf(id: ConversationId): Promise<number | undefined> {
        const parent = this.#app.parentOf(id);

        if (parent === undefined) {
            return undefined;
        }

        const agents = (await this.#app.harness.snapshot(SubagentsDoc, parent, context))?.agents;
        const record = Object.values(agents ?? {}).find((each) => each.conversationId === id);

        return record?.failed === true && record.error !== STOPPED
            ? (record.answeredAt ?? 0)
            : undefined;
    }

    /**
     * Follow a person's message (`requestId`) to failed subagent `id` to its end, in a task of its parent's (`followTask`).
     * The message went: a failure to start following it is logged, not answered.
     */
    async #followFailure(
        id: ConversationId,
        user: User,
        failure: number,
        requestId: string,
    ): Promise<void> {
        const app = this.#app;
        const parent = app.parentOf(id);

        if (parent === undefined) {
            return;
        }

        try {
            await app.harness.commit(async (tx) => {
                await tx.createTask(
                    this.followTask,
                    { subagent: Number(id), requestId, failure, by: user.id },
                    {
                        ownership: { kind: "conversation" },
                        background: true,
                        conversationId: parent,
                    },
                );
            }, context);
        } catch (error) {
            app.log(`not following a message to ${String(id)}: ${describe(error)}`);
        }
    }

    /**
     * A person dealt with a failed subagent (`id`, its conversation): seen or dismissed, it needs nobody now, on the
     * board, the rail, or the session list, until it fails again. `at` is the failure they saw (its `answeredAt`): a
     * newer one still needs them, and `newer` says so. Not dismissed either when it has no failure, or someone dealt
     * with it already.
     */
    async dismissSubagent(
        id: ConversationId,
        user: User,
        at: unknown,
        visibility?: SessionVisibility,
    ): Promise<Dismissal> {
        const app = this.#app;

        app.requireSee(user, id, visibility);
        app.requireSteer(user);

        if (typeof at !== "number" || !Number.isFinite(at)) {
            throw new HttpError(400, "at must be the time of the failure seen");
        }

        if (app.parentOf(id) === undefined) {
            throw new HttpError(404, "Not a subagent");
        }

        return this.#dismissFailure(id, user, at);
    }

    /** Hide the finished row for everyone, or show it again when someone opens it. */
    async hideSubagent(
        id: ConversationId,
        user: User,
        hidden: unknown,
        at: unknown,
        visibility?: SessionVisibility,
    ): Promise<Hiding> {
        const app = this.#app;

        app.requireSee(user, id, visibility);
        app.requireSteer(user);

        if (typeof hidden !== "boolean") {
            throw new HttpError(400, "hidden must be true or false");
        }

        if (hidden && (typeof at !== "number" || !Number.isFinite(at))) {
            throw new HttpError(400, "at must be the time of the newest thing seen");
        }

        const parent = app.parentOf(id);

        if (parent === undefined) {
            throw new HttpError(404, "Not a subagent");
        }

        const { dealt, ...answer } = await app.harness.commit(
            async (tx): Promise<Hiding & { dealt?: string }> => {
                const doc = await tx.doc(SubagentsDoc, parent);
                const found = Object.entries(doc.agents).find(
                    ([, record]) => record.conversationId === id,
                );

                if (found === undefined) {
                    return { hidden: false };
                }

                const [name, record] = found;

                if (!hidden) {
                    delete record.hiddenAt;

                    return { hidden: false };
                }

                const latest = newestOf(record);

                if (at !== latest) {
                    return { hidden: false, newer: true };
                }

                if ((await tx.doc(LiveDoc, id)).run !== undefined || reportingOf(doc).has(name)) {
                    return { hidden: false };
                }

                record.hiddenAt = latest;
                const failure = pendingSubagentFailure(record);

                if (failure !== undefined) {
                    record.dealtAt = failure;

                    return { hidden: true, dealt: name };
                }

                return { hidden: true };
            },
            context,
        );

        if (dealt !== undefined) {
            await app.collab.activity(parent, user, dealtWith(dealt));
        }

        return answer;
    }

    /**
     * Every failed subagent of a session (`id`) that nobody dealt with, as one Dismiss on its row: those that failed by
     * `before`, the newest failure the person saw. One that failed since still needs them.
     */
    async dismissFailedSubagents(
        id: ConversationId,
        user: User,
        before: unknown,
        visibility?: SessionVisibility,
    ): Promise<{ dismissed: number }> {
        const app = this.#app;

        app.requireSee(user, id, visibility);
        app.requireSteer(user);

        if (typeof before !== "number" || !Number.isFinite(before)) {
            throw new HttpError(400, "before must be the time of the newest failure seen");
        }

        let dismissed = 0;

        for (const agent of app.failedSubagentsOf(id).filter((each) => each.at <= before)) {
            const answer = await this.#dismissFailure(
                agent.conversationId as unknown as ConversationId,
                user,
                agent.at,
            );

            dismissed += answer.dismissed ? 1 : 0;
        }

        return { dismissed };
    }

    /**
     * Mark a subagent's failure, the one at `at`, dealt with by `user`, as the parent's activity says: as
     * `dismissSubagent` answers.
     */
    async #dismissFailure(id: ConversationId, user: User, at: number): Promise<Dismissal> {
        const parent = this.#app.parentOf(id);
        let name: string | undefined;

        if (parent === undefined) {
            return { dismissed: false };
        }

        const answer = await this.#app.harness.commit(async (tx): Promise<Dismissal> => {
            const agents = (await tx.doc(SubagentsDoc, parent)).agents;

            name = Object.keys(agents).find((each) => agents[each]!.conversationId === id);
            const record = name === undefined ? undefined : agents[name]!;
            const failure = pendingSubagentFailure(record);

            if (record === undefined || failure === undefined) {
                return { dismissed: false };
            }

            if (at !== failure) {
                return { dismissed: false, newer: true };
            }

            record.dealtAt = failure;

            return { dismissed: true };
        }, context);

        if (answer.dismissed && name !== undefined) {
            await this.#app.collab.activity(parent, user, dealtWith(name));
        }

        return answer;
    }

    /** How much of mentioned files one message takes: the owner's limit, within the model's window. */
    async #mentionedMost(id: ConversationId): Promise<number> {
        const model = await this.storedModelForAdmission(id).catch(() => undefined);

        return Math.min(this.#app.config.limit("mentionedTotalChars"), windowChars(model));
    }

    /** A mentioned text file as a `<file>` block, or undefined when the whole of it does not fit in `room`. */
    #fileBlock(
        file: string,
        view: { text: string; truncated: boolean },
        room: number,
    ): TextContent | undefined {
        const fits =
            !view.truncated &&
            view.text.length <= Math.min(this.#app.config.limit("mentionedFileChars"), room);

        return fits
            ? { type: "text", text: `${FILE_BLOCK}${file}">\n${view.text}\n</file>` }
            : undefined;
    }

    /** The parts, and one line for the mentions left out: a file is never cut, it stays a mention Pi can read. */
    async #withNote(
        id: ConversationId,
        parts: (TextContent | ImageContent)[],
        left: readonly string[],
        past: number,
    ): Promise<(TextContent | ImageContent)[]> {
        const notes: string[] = [];

        if (left.length > 0) {
            const canRead = await this.#app.toolPolicies
                .allows(id, context)
                .then((allowed) => allowed("read"))
                .catch(() => false);
            const what = left.join(", ");

            notes.push(
                canRead
                    ? `${what}: over the size limits, so left as a mention and not attached; read it with the read tool`
                    : `${what}: over the size limits, so not attached, and the read tool is off here`,
            );
        }

        if (past > 0) {
            notes.push(
                `${past} more @mention${past === 1 ? "" : "s"} past the ${MAX_MENTIONED}-file limit not looked at`,
            );
        }

        return notes.length === 0
            ? parts
            : [...parts, { type: "text", text: `[${notes.join("; ")}.]` }];
    }

    /**
     * The files a message mentions with `@`, for Pi: text files as `<file>` blocks, as Pi's terminal app sends files
     * given on its command line, and images as images when the model takes them. Only files this person may load
     * through the session. A text file that does not fit the limits, whole, stays a mention with one line saying so,
     * for Pi to read itself; anything else stays a mention too.
     */
    async #mentionedFiles(
        id: ConversationId,
        user: User,
        text: string,
        images: boolean,
    ): Promise<(TextContent | ImageContent)[]> {
        const app = this.#app;
        const parts: (TextContent | ImageContent)[] = [];
        const left: string[] = [];
        const mentions = mentionedPaths(text);
        let total = 0;
        const most = await this.#mentionedMost(id);

        // a session on the shared computer reads the files there, never this machine's of the same name.
        if (!app.onHost(id)) {
            return this.#mentionedRemoteFiles(id, user, text, images);
        }

        for (const mention of mentions.slice(0, MAX_MENTIONED)) {
            let file: string | undefined;

            for (const candidate of mention.candidates) {
                try {
                    const resolved = app.workspace.readableFile(user, id, candidate);

                    if (statSync(resolved).isFile()) {
                        file = resolved;
                        break;
                    }
                } catch {
                    // Not there, or not this person's to load.
                }
            }

            if (file === undefined) {
                continue;
            }

            try {
                const mime = IMAGE_MIME[extname(file).toLowerCase()];

                if (mime !== undefined) {
                    if (images && statSync(file).size <= MAX_INLINE_IMAGE) {
                        parts.push(await modelImage(file, mime));
                    }

                    continue;
                }

                const view = await viewFile(file);

                if (view.kind !== "text") {
                    continue;
                }

                const block = this.#fileBlock(file, view, most - total);

                if (block === undefined) {
                    left.push(file);
                    continue;
                }

                total += view.text.length;
                parts.push(block);
            } catch (error) {
                app.notice("warning", `Could not send ${mention.written}: ${describe(error)}`, id);
            }
        }

        return this.#withNote(id, parts, left, mentions.length - MAX_MENTIONED);
    }

    /** `#mentionedFiles` for a session on the shared computer, read through its environment. */
    async #mentionedRemoteFiles(
        id: ConversationId,
        user: User,
        text: string,
        images: boolean,
    ): Promise<(TextContent | ImageContent)[]> {
        const app = this.#app;
        const env = app.envFor(id);
        const parts: (TextContent | ImageContent)[] = [];
        const left: string[] = [];
        const mentions = mentionedPaths(text);
        let total = 0;
        const most = await this.#mentionedMost(id);

        for (const mention of mentions.slice(0, MAX_MENTIONED)) {
            let file: string | undefined;
            let size = 0;

            for (const candidate of mention.candidates) {
                try {
                    const resolved = await app.workspace.remotePath(id, user, candidate);
                    const info = await env.fileInfo(resolved, context);

                    if (info.ok && info.value.kind === "file") {
                        file = resolved;
                        size = info.value.size;
                        break;
                    }
                } catch {
                    // Not there, or not this person's to load.
                }
            }

            if (file === undefined) {
                continue;
            }

            try {
                const mime = IMAGE_MIME[extname(file).toLowerCase()];

                if (mime !== undefined) {
                    if (images && size <= MAX_INLINE_IMAGE) {
                        const bytes = await env.readBinaryFile(file, context);

                        if (bytes.ok) {
                            parts.push(await modelImageOf(Buffer.from(bytes.value), mime));
                        }
                    }

                    continue;
                }

                const view = await viewFileIn(env, file, context);

                if (view.kind !== "text") {
                    continue;
                }

                const block = this.#fileBlock(file, view, most - total);

                if (block === undefined) {
                    left.push(file);
                    continue;
                }

                total += view.text.length;
                parts.push(block);
            } catch (error) {
                app.notice("warning", `Could not send ${mention.written}: ${describe(error)}`, id);
            }
        }

        return this.#withNote(id, parts, left, mentions.length - MAX_MENTIONED);
    }

    /** Keep the same resized pixels for the transcript and for either model route. */
    async #attachmentImages(
        id: ConversationId,
        files: readonly Attachment[],
        paths: readonly string[],
        { botAcceptsImages, fromOwner }: { botAcceptsImages: boolean; fromOwner: boolean },
    ): Promise<ImageContent[]> {
        if (files.length === 0) {
            return [];
        }

        const { visionMode } = functionModelsFor(this.#app, id);
        const trackAttachments = fromOwner && tracksVisionAttachments(visionMode);

        if (!botAcceptsImages && !trackAttachments) {
            return [];
        }

        const images: ImageContent[] = [];

        for (const [index, file] of files.entries()) {
            if (!IMAGE_TYPES.has(file.mime) || file.size > MAX_INLINE_IMAGE) {
                continue;
            }

            try {
                const image = await modelImage(file.path, file.mime);
                const path = trackAttachments ? paths[index] : undefined;

                images.push(path === undefined ? image : attachmentImage(image, path));
            } catch (error) {
                this.#app.notice(
                    "warning",
                    `Could not attach ${file.name}: ${describe(error)}`,
                    id,
                );
            }
        }

        return images;
    }

    /**
     * uploads arrive on this machine; a session on the shared computer gets copies in its folder's `uploads/`,
     * or `.cache/uploads/` for a mounted workspace. Returns where each one is on the Computer.
     */
    async #copyToComputer(
        id: ConversationId,
        attachments: readonly Attachment[],
    ): Promise<string[]> {
        const env = this.#app.envFor(id);
        const folder = computerUploadFolder(this.#app.cwdOf(id));

        await env.createDir(folder, { recursive: true }, context);

        // One at a time, read without blocking: uploads run to 50 MB each, and all of them at once would sit in memory.
        const targets: string[] = [];

        for (const file of attachments) {
            const target = posix.join(folder, basename(file.path));
            const written = await env.writeFile(target, await readFile(file.path), context);

            if (!written.ok) {
                throw new HttpError(
                    409,
                    `Could not copy ${file.name} to the computer: ${written.error.message}`,
                );
            }

            targets.push(target);
        }

        return targets;
    }

    /** A message to Pi as the model gets it: with more than one person on this server, it says who is talking. */
    messageText(user: Pick<User, "name">, text: string): string {
        return this.#app.config.users.length > 1
            ? `[from: ${user.name.replace(/[[\]]/g, "")}] ${text}`
            : text;
    }

    /** Move the session up the list and give it a temporary label until its answer. */
    async #touched(id: ConversationId, text: string): Promise<void> {
        if (this.#app.sessionMeta(id) === undefined) {
            return;
        }

        await this.#app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(id)];

            if (meta === undefined) {
                return;
            }

            meta.updatedAt = Date.now();

            if (meta.title === undefined && meta.autoTitle === undefined && text !== "") {
                meta.title = text.replace(/\s+/g, " ").slice(0, 80);
                meta.autoTitle = "seeded";
            }
        }, context);
    }

    /**
     * A line in the transcript about something a person did that Pi should know about, such as undoing a file's
     * changes. Pi gets it too, with its next message; while Pi works, it waits for a place in the conversation.
     */
    async note(id: ConversationId, user: User, text: string): Promise<void> {
        const conversation = await this.#app.conversation(id);
        const model = [
            {
                role: "user" as const,
                content: [{ type: "text" as const, text: `[note] ${user.name} ${text}` }],
                timestamp: Date.now(),
            },
        ];

        // The person's, as their messages are: Pi works for them from there.
        await conversation.submit(
            {
                type: "write",
                entry: { kind: NOTE_ENTRY, data: { text, by: user.id, name: user.name }, model },
                requestId: ownRequest(user.id, `note-${randomUUID()}`),
            },
            context,
        );
    }

    /** A message Pi could not answer, other than one someone stopped, shows as an error to the people there. */
    reportUnanswered(
        id: ConversationId,
        settled: Promise<{ status: string; reason?: string; detail?: unknown }>,
    ): void {
        const app = this.#app;

        void settled.then(
            (result) => {
                if (result.status === "unanswered" && result.reason !== "aborted") {
                    const detail =
                        result.detail === undefined
                            ? ""
                            : `: ${JSON.stringify(result.detail).slice(0, 400)}`;

                    app.notice("error", `No answer (${result.reason})${detail}`, id);
                }
            },
            (error: unknown) => app.notice("error", describe(error), id),
        );
    }

    /** Stop the run. Anyone who can steer may, even while someone else drives: stopping is the safe direction. */
    async abort(id: ConversationId, user: User, options?: SessionVisibility): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id, options);
        app.requireSteer(user);
        const conversation = await app.conversation(id);

        // A group turn is not a direct-chat message to hold for later. Withdraw it and wait until it stops.
        if (app.sessionMeta(id)?.groupRoom !== undefined) {
            await conversation.abort(context);

            return;
        }

        const busy = app.isBusy(id);
        // People's waiting messages are held, before the stop can withdraw them: they wait until someone sends them
        // (Pi Pocket 53f1a942). The main bot's chat is a session like the others, with the same message box, so there too.
        const held = await this.#hold(id);

        // Subagents' reports go: a person meant the work stopped. Preserve delegated ones as display-only notes first.
        await this.#discardReports(id, undefined, true);
        await this.#stoppedByPerson(id);
        void conversation
            .abort(context)
            .catch((error: unknown) => app.notice("error", `Abort failed: ${describe(error)}`, id));

        if (busy || held > 0) {
            await app.collab.activity(
                id,
                user,
                held === 0
                    ? "stopped the run"
                    : `stopped the run; ${held} queued ${held === 1 ? "message waits" : "messages wait"} to be sent`,
            );
        }
    }

    /** A subagent a person stops: its report to its parent says a person did, not that it failed (Pi Pocket e3aa23d1). */
    async #stoppedByPerson(id: ConversationId): Promise<void> {
        const parent = this.#app.parentOf(id);

        if (parent === undefined || !this.#app.isBusy(id)) {
            return;
        }

        await this.#app.harness.commit(async (tx) => {
            const agents = (await tx.doc(SubagentsDoc, parent)).agents;
            const name = Object.keys(agents).find((each) => agents[each]!.conversationId === id);

            if (name !== undefined) {
                agents[name]!.stoppedBy = { by: "person", at: Date.now() };
            }
        }, context);
    }

    /**
     * Take the queue's messages out of it into `HeldDoc`, in one commit, so the stop that follows cannot withdraw them.
     * Writes stay queued, and a batch of subagents' reports goes back to its courier. How many were held.
     */
    async #hold(id: ConversationId): Promise<number> {
        const app = this.#app;
        // Request ids of the queued messages, from Pi Durable's records: a commit cannot read a submission by its id.
        const requests = new Map<number, string | undefined>();

        for (let attempt = 0; ; attempt++) {
            const queued = (await app.harness.snapshot(InboxDoc, id, context))?.items ?? [];

            for (const item of queued) {
                if (item.mode !== "write" && !requests.has(Number(item.id))) {
                    const record = await (
                        await app.harness.submission(item.id, context)
                    )?.status(context);

                    requests.set(Number(item.id), record?.requestId);
                }
            }

            const held = await app.harness.commit(async (tx) => {
                const items = (await tx.doc(InboxDoc, id)).items;
                // Every table read comes before the commit's first table write.
                const subagents = await tx.doc(SubagentsDoc, id);
                const batch =
                    subagents.sending === undefined
                        ? undefined
                        : await tx.submissionByRequest(id, subagents.sending.request);
                const now = app.now();
                const taken = new Set<SubmissionId>();
                const adding: HeldMessage[] = [];

                for (const item of items) {
                    // Let native Stop cancel tracked briefs: a held resend would lose their submission ID.
                    if (
                        item.mode === "write" ||
                        item.id === batch?.id ||
                        isDelegationEntry(item.entry)
                    ) {
                        continue;
                    }

                    if (!requests.has(Number(item.id))) {
                        // Queued since the requests were read. Stop must not fail: after a few tries, it goes.
                        if (attempt < 3) {
                            return "again";
                        }

                        continue;
                    }

                    taken.add(item.id);
                    adding.push(holdMessage(item, requests.get(Number(item.id)), now));
                }

                if (taken.size === 0) {
                    return 0;
                }

                for (let at = items.length - 1; at >= 0; at--) {
                    if (taken.has(items[at]!.id)) {
                        items.splice(at, 1);
                    }
                }

                for (const item of taken) {
                    tx.settleSubmission(item, { status: "unanswered", reason: "aborted" });
                }

                (await tx.doc(HeldDoc, id)).items.push(...adding);

                return taken.size;
            }, context);

            if (held !== "again") {
                return held;
            }
        }
    }

    /**
     * Send the messages a Stop held, in their order, each as it was queued: they go to Pi as the people who wrote them.
     * Sending them is sending to Pi: it takes the wheel and the spend limit, as a message does. Each keeps its request
     * id, so a retry after a failure sends none twice.
     */
    async sendHeld(id: ConversationId, user: User): Promise<number> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);
        await app.requireDriver(id, user);

        // As in `submit`, the main bot takes no messages while its session tools are off.
        if (app.sessionTools.ownerOf(id) !== undefined && !app.sessionTools.available(user)) {
            throw new HttpError(409, "The main bot's session tools are turned off in Extensions.");
        }

        app.spend.check(user, id);
        const conversation = await app.conversation(id);
        const held = (await app.harness.snapshot(HeldDoc, id, context))?.items ?? [];
        let sent = 0;

        for (const saved of held) {
            const content = await this.#heldContent(id, saved);
            const { key } = saved;

            // Each goes in the commit that takes it from the list: one withdrawn meanwhile is not there to send.
            const went = await app.harness.commit(async (tx) => {
                await app.assertNotDeletedInTx(tx, id);
                const doc = await tx.doc(HeldDoc, id);
                const item = doc.items.find((each) => each.key === key);

                if (item === undefined) {
                    return false;
                }

                const heldResult =
                    item.requestId === undefined
                        ? undefined
                        : await app.bots.delegations.prepareHeldResult(tx, id, item.requestId);

                if (heldResult === "display" && item.entry !== undefined) {
                    await conversation.admit(tx, {
                        type: "write",
                        requestId: item.requestId,
                        entry: item.entry as unknown as InputEntry,
                    });
                } else {
                    const submission = await conversation.admit(tx, {
                        type: "input",
                        content,
                        whenBusy: item.mode,
                        requestId: item.requestId,
                        ...(heldResult && heldResult !== "display" && heldResult.notify
                            ? { notify: heldResult.notify }
                            : {}),
                        ...(item.entry === undefined
                            ? {}
                            : { entry: item.entry as unknown as InputEntry }),
                    });

                    if (item.requestId !== undefined) {
                        await app.bots.delegations.rebindHeldResult(
                            tx,
                            id,
                            item.requestId,
                            submission,
                        );
                    }
                }

                doc.items = doc.items.filter((each) => each.key !== key);

                return true;
            }, context);

            sent += went ? 1 : 0;
        }

        if (sent > 0) {
            await app.collab.activity(
                id,
                user,
                `sent the ${sent === 1 ? "held message" : `${sent} held messages`}`,
            );
        }

        return sent;
    }

    /** Take a held message away for good. Anyone may their own; someone else's needs the right to drive, as in the queue. */
    async dropHeld(id: ConversationId, user: User, key: string): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);
        const item = await this.#heldItem(id, key);

        if (item.by !== user.id) {
            await app.requireDriver(id, user);
        }

        await this.#unhold(id, key);

        if (item.by !== undefined && item.by !== user.id) {
            const author = app.config.userById(item.by)?.name ?? "someone";

            await app.collab.activity(id, user, `withdrew ${author}’s held message`);
        }
    }

    /** Take one's own held message back into the message box, as Edit does for a queued one. */
    async editHeld(
        id: ConversationId,
        user: User,
        key: string,
    ): Promise<{ text: string; attachments: Attachment[] }> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);
        const item = await this.#heldItem(id, key);

        if (item.by !== user.id) {
            throw new HttpError(403, "Only its sender can edit a held message.");
        }

        await this.#unhold(id, key);
        const [written, files] = splitAttachments(
            userContent({ content: item.content as unknown as UserInput }).text.replace(
                FROM_PREFIX,
                "",
            ),
        );
        const uploads = app.workspace.uploadDirectory(id);
        const computerUploads = app.onHost(id) ? undefined : computerUploadFolder(app.cwdOf(id));
        const text = written.startsWith('<skill name="') ? recoverSkillCommand(written) : written;

        return {
            text: text ?? written,
            attachments: (files ?? "")
                .split("\n")
                .flatMap((line) => attachedFile(line, uploads, computerUploads)),
        };
    }

    async #heldItem(id: ConversationId, key: string): Promise<HeldMessage> {
        const item = (await this.#app.harness.snapshot(HeldDoc, id, context))?.items.find(
            (each) => each.key === key,
        );

        if (item === undefined) {
            throw new HttpError(409, "That message is no longer held.");
        }

        return item;
    }

    async #unhold(id: ConversationId, key: string): Promise<void> {
        const gone = await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(HeldDoc, id);
            const index = doc.items.findIndex((item) => item.key === key);
            const item = doc.items[index];

            if (item === undefined) {
                return false;
            }

            await this.#app.bots.delegations.discardHeldForkResult(tx, id, item.requestId);
            doc.items.splice(index, 1);

            return true;
        }, context);

        if (!gone) {
            throw new HttpError(409, "That message is no longer held.");
        }
    }

    /**
     * Mark the batch of subagents' reports in `id`'s queue (or, given `submissionId`, only if that is it) as a person's
     * to withdraw: the courier then lets it go instead of sending it again, as it does with one a spend limit's stop
     * withdrew.
     */
    async #discardReports(
        id: ConversationId,
        submissionId?: number,
        preserveDelegated = false,
    ): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const state = await tx.doc(SubagentsDoc, id);
            const sending = state.sending;

            if (sending === undefined || sending.discarded === true) {
                return;
            }

            if (submissionId !== undefined) {
                const record = await tx.submissionByRequest(id, sending.request);

                if (record === undefined || Number(record.id) !== submissionId) {
                    return;
                }
            } else if (preserveDelegated) {
                await this.#app.bots.delegations.preserveStoppedSendingBatch(tx, id);
            }

            state.sending = { ...sending, discarded: true };
        }, context);
    }

    /** Take back a queued message. Anyone may take back their own; someone else's needs the right to drive. */
    async withdraw(
        id: ConversationId,
        user: User,
        submissionId: number,
        visibility?: SessionVisibility,
    ): Promise<string> {
        const app = this.#app;

        app.requireSee(user, id, visibility);
        app.requireSteer(user);
        const by = app.attribution.knownSubmitter(submissionId);

        if (by !== user.id) {
            await app.requireDriver(id, user);
        }

        await this.#discardReports(id, submissionId);
        const result = await app.harness.abortSubmission(
            submissionId as unknown as SubmissionId,
            context,
            id,
        );

        if (by !== undefined && by !== user.id) {
            const author = app.config.userById(by)?.name ?? "someone";

            await app.collab.activity(id, user, `withdrew ${author}’s queued message`);
        }

        return result;
    }

    async configure(
        id: ConversationId,
        user: User,
        request: {
            model?: { provider: string; modelId: string };
            thinkingLevel?: string;
            cwd?: string;
            speed?: unknown;
        },
        options?: { rememberModel: false },
    ): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);

        const folder = this.#checkedFolder(user, request.cwd);
        const speed = checkedSpeed(request.speed);

        if (speed !== undefined) {
            if (user.role !== "owner") {
                throw new HttpError(403, "Only the owner can change Fast.");
            }

            if (app.sessionMeta(id)?.groupRoom !== undefined) {
                throw new HttpError(403, "Fast is not available in a Group room.");
            }
        }

        await app.conversation(id);
        const modelPicked = request.model !== undefined || request.thinkingLevel !== undefined;

        if (speed !== undefined && !modelPicked && folder === undefined) {
            await this.#saveConfiguration(id, undefined, false, speed);

            return;
        }

        const current = await app.agentState(id);
        const { ref, model, thinkingLevel } = modelConfiguration(app.models, request, current);
        const cwd = this.#configuredFolder(id, user, folder);
        const change = {
            ...(request.model === undefined ? {} : { model: ref }),
            thinkingLevel,
            ...(cwd === undefined ? {} : { cwd }),
        };

        await this.#saveConfiguration(id, change, modelPicked, speed);

        this.#rememberModelPick(ref, thinkingLevel, options?.rememberModel);

        const changes: string[] = [];
        const modelChanged =
            request.model !== undefined &&
            (request.model.provider !== current?.model?.provider ||
                request.model.modelId !== current?.model?.modelId);

        if (modelChanged) {
            changes.push(`switched the model to ${model?.name ?? request.model!.modelId}`);
        }

        if (
            request.thinkingLevel !== undefined &&
            thinkingLevel !== (current?.thinkingLevel ?? "off")
        ) {
            changes.push(`set thinking to ${thinkingLevel}`);
        }

        if (cwd !== undefined && cwd !== current?.cwd) {
            changes.push(`moved the session to ${homePath(cwd)}`);
        }

        if (changes.length > 0) {
            await app.collab.activity(id, user, changes.join(" and "));
        }
    }

    #checkedFolder(user: User, value: unknown): string | undefined {
        const folder = optionalText(value, "cwd");

        // Someone invited to one session sees files in its folder only: moving it would move what they see.
        if (folder !== undefined && user.sessions !== undefined) {
            throw new HttpError(
                403,
                "You were invited to one session and cannot move it to another folder.",
            );
        }

        return folder;
    }

    #configuredFolder(id: ConversationId, user: User, folder: string | undefined) {
        if (folder === undefined) {
            return;
        }

        const app = this.#app;
        const claimed = app.claims(normalFolder(folder));
        const bot = app.bots.of(id);

        if (claimed && user.role !== "owner") {
            throw new HttpError(403, "Only the owner works on the shared computer.");
        }

        if (bot !== undefined && !claimed) {
            assertNotComputerWorkspace(app, folder);
        }

        const cwd = app.workspace.prepareFolder(folder);

        if (bot !== undefined && !app.claims(cwd)) {
            assertNotComputerWorkspace(app, cwd);
        }

        return cwd;
    }

    #rememberModelPick(
        ref: ModelRef | undefined,
        thinkingLevel: ModelThinkingLevel,
        remember = true,
    ) {
        if (remember && ref !== undefined) {
            this.#app.config.lastModel = {
                provider: ref.provider,
                modelId: ref.modelId,
                thinkingLevel,
            };
        }
    }

    async #saveConfiguration(
        id: ConversationId,
        change: AgentChange | undefined,
        modelPicked: boolean,
        speed: RequestSpeed | undefined,
    ) {
        await this.#app.harness.commit(async (tx) => {
            if (speed !== undefined) {
                await saveSpeed(tx, id, speed);
            }

            await this.#app.assertNotDeletedInTx(tx, id);

            if (change !== undefined) {
                await configureAgent(tx, id, change);
            }

            if (speed !== undefined || modelPicked) {
                const meta = (await tx.doc(SessionsDoc)).items[String(id)];

                if (meta?.bot?.main) {
                    if (modelPicked) {
                        delete meta.setupModel;
                    }

                    if (speed !== undefined) {
                        meta.omSpeedPicked = true;
                    }
                }
            }

            if (modelPicked) {
                await setProfileModelSource(tx, id, "override");
            }

            if (typeof change?.cwd === "string") {
                const meta = (await tx.doc(SessionsDoc)).items[String(id)];

                if (meta !== undefined) {
                    requireAvailableFolder((await tx.doc(SessionsDoc)).items, change.cwd);
                    meta.cwd = change.cwd;
                }
            }
        }, context);
    }

    /** Start a new context: Pi no longer sees what came before, though everyone still can. An optional note carries over. */
    async reset(id: ConversationId, user: User, note: unknown): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        const handoff = optionalText(note, "note")?.trim() || undefined;

        const maxHandoff = app.config.limit("handoffNoteChars");

        if (handoff !== undefined && handoff.length > maxHandoff) {
            throw new HttpError(413, `Handoff notes are limited to ${maxHandoff} characters`);
        }

        await (await app.conversation(id)).reset(handoff, context);
        await app.collab.activity(
            id,
            user,
            handoff === undefined
                ? "started a new context"
                : "started a new context with a handoff note",
        );
    }

    /**
     * Set what Pi is told in every request of a session, after its own system prompt: ground rules everyone here shares.
     * Empty text clears them. Subagents keep theirs: they say who the subagent is.
     */
    async setInstructions(id: ConversationId, user: User, text: unknown): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);

        if (app.sessionMeta(id) === undefined) {
            throw new HttpError(400, "Only sessions have instructions for Pi");
        }

        const instructions = (optionalText(text, "instructions") ?? "").trim();

        const maxInstructions = app.config.limit("sessionInstructionsChars");

        if (instructions.length > maxInstructions) {
            throw new HttpError(413, `Instructions are limited to ${maxInstructions} characters`);
        }

        const before = (await app.agentState(id))?.instructions ?? "";

        if (instructions === before) {
            return;
        }

        // a bot from an agent file is what its file says (`agent-files.ts`).
        const meta = app.sessionMeta(id);
        const file = meta?.profileSession === undefined ? meta?.bot?.file : app.bots.of(id)?.file;

        if (file !== undefined) {
            throw new HttpError(409, `This bot's instructions are its file's: edit ${file}.`);
        }

        await (
            await app.conversation(id)
        ).configure({ instructions: instructions === "" ? null : instructions }, context);
        await app.collab.activity(
            id,
            user,
            instructions === ""
                ? "cleared the instructions for Pi"
                : "changed the instructions for Pi",
        );
    }

    /** Set up a message to Pi for later, or on repeat: `when` is when, then what it says (`in 2h check the deploy`). */
    async schedule(
        id: ConversationId,
        user: User,
        request: { when?: unknown; zone?: unknown; [key: string]: unknown },
    ): Promise<Schedule> {
        const app = this.#app;

        if (Object.keys(request).some((key) => key.startsWith("gate"))) {
            throw new HttpError(
                user.role === "owner" && user.sessions === undefined ? 400 : 403,
                "Attach gates through PUT /api/c/:id/schedules/:scheduleId/gate or POST /api/routines.",
            );
        }

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        const zone = optionalText(request.zone, "zone");

        if (zone !== undefined && !knownZone(zone)) {
            throw new HttpError(400, `Unknown time zone ${zone}`);
        }

        app.spend.check(user, id);
        const schedule = await app.schedules.add(id, {
            when: optionalText(request.when, "when") ?? "",
            by: user,
            ...(zone === undefined ? {} : { zone }),
        });
        const when =
            schedule.every === undefined
                ? `for ${describeMoment(schedule.next, schedule.zone)}`
                : describeRepeat(schedule.every);

        await app.collab.activity(id, user, `scheduled “${snippet(schedule.text, 60)}” ${when}`);

        return schedule;
    }

    async cancelSchedule(id: ConversationId, user: User, scheduleId: string): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        const existing = (await app.schedules.list(id)).find((item) => item.id === scheduleId);

        if (
            (existing?.gate !== undefined || existing?.program !== undefined) &&
            (user.role !== "owner" || user.sessions !== undefined)
        ) {
            throw new HttpError(403, "Only the owner can cancel a gated schedule.");
        }

        const schedule = await app.schedules.cancel(id, scheduleId);

        if (schedule === undefined) {
            throw new HttpError(404, "No such scheduled message");
        }

        await app.collab.activity(
            id,
            user,
            `cancelled the scheduled “${snippet(schedule.text, 60)}”`,
        );
    }

    /** Send a scheduled message now, without moving its next time: to try a routine, or run it once more. */
    async runSchedule(
        id: ConversationId,
        user: User,
        scheduleId: string,
        replaces?: number,
        key?: unknown,
    ) {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        const due = (await app.schedules.list(id)).find((item) => item.id === scheduleId);

        // A script-only routine runs no model, so no spend limit holds it.
        if (due?.script !== true && !due?.program) {
            app.spend.check(user, id);
        }

        if (
            due?.program &&
            key !== undefined &&
            (typeof key !== "string" || !/^[\w-]{1,128}$/.test(key))
        ) {
            throw new HttpError(400, "Invalid program occurrence key");
        }

        const schedule = await app.schedules.runNow(id, scheduleId, {
            ...(typeof key === "string" ? { attempt: "manual-" + key } : {}),
            owner: user.role === "owner" && user.sessions === undefined,
            ...(replaces === undefined ? {} : { replaces }),
        });

        if (schedule === undefined) {
            throw new HttpError(404, "No such scheduled message");
        }

        await app.collab.activity(
            id,
            user,
            `ran the scheduled “${snippet(schedule.text, 60)}” now`,
        );

        return schedule.ran;
    }

    /** What came of the latest sendings of each of the session's scheduled messages, newest first, by schedule id. */
    async scheduleRuns(id: ConversationId, user: User): Promise<Record<string, RunOutcome[]>> {
        this.#app.requireSee(user, id);

        return this.#app.schedules.outcomes(id);
    }

    /** Watch the session's pull request (its branch's, or `pr`): Pi hears of failed checks, conflicts, and reviews. */
    async watchPr(id: ConversationId, user: User, pr: unknown): Promise<{ number: number }> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        app.spend.check(user, id);
        const asked = optionalText(pr, "pr");
        const watch = await app.watches.start(
            id,
            user.id,
            asked === undefined ? {} : { pr: asked },
        );

        await app.collab.activity(
            id,
            user,
            `started watching PR #${watch.number} “${snippet(watch.title, 60)}”`,
        );

        return { number: watch.number };
    }

    /** Stop watching the session's pull request, or clear a watch that ended. */
    async unwatchPr(id: ConversationId, user: User): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        const watch = await app.watches.stop(id);

        if (watch?.status === "watching") {
            await app.collab.activity(id, user, `stopped watching PR #${watch.number}`);
        }
    }

    /**
     * The webhooks a person may manage, each with where it sends (a session's title), and the address other services
     * reach this server at, when it has a public one.
     */
    async hooks(user: User) {
        const app = this.#app;
        const hooks = (await app.hooks.list(user)).map((hook) => {
            const target = hook.target as unknown as ConversationId;
            const meta = app.sessionMeta(target);

            return {
                ...hook,
                // A session the person can no longer open keeps its title to itself.
                targetTitle: app.canSee(user, target)
                    ? (meta?.title ?? "New session")
                    : "a session you cannot open",
            };
        });

        // Repository watches (`repo-watches.ts`), which bots set up: shown with the hooks, to see and remove.
        const repoWatches = (await app.repoWatches.list(user)).map((watch) => {
            const target = watch.target as unknown as ConversationId;
            const meta = app.sessionMeta(target);

            return {
                ...watch,
                targetTitle: app.canSee(user, target)
                    ? (meta?.title ?? "New session")
                    : "a session you cannot open",
            };
        });

        return { hooks, repoWatches, base: app.access?.url ?? null };
    }

    /** Make a webhook that messages a session (or the main bot) for this person. */
    async addHook(
        user: User,
        body: {
            target?: unknown;
            name?: unknown;
            instructions?: unknown;
            signed?: unknown;
            anyone?: unknown;
            gate?: unknown;
        },
    ) {
        const app = this.#app;
        const id = this.#hookTarget(user, body.target);
        const hook = await app.hooks.add(user, id, body);

        await app.collab.activity(id, user, `made the webhook “${snippet(hook.name, 60)}”`);

        return hook;
    }

    /** A hook's name, instructions or chat changed; a new chat is told, from posts from now on. */
    async editHook(
        user: User,
        hookId: string,
        body: { target?: unknown; name?: unknown; instructions?: unknown },
    ) {
        const app = this.#app;
        const target = body.target === undefined ? undefined : this.#hookTarget(user, body.target);
        const before = (await app.hooks.list(user)).find((each) => each.id === hookId)?.target;
        const hook = await app.hooks.edit(user, hookId, {
            name: body.name,
            instructions: body.instructions,
            ...(target === undefined ? {} : { target }),
        });

        if (target !== undefined && before !== Number(target)) {
            await app.collab.activity(
                target,
                user,
                `pointed the webhook “${snippet(hook.name, 60)}” here`,
            );
        }

        return hook;
    }

    /**
     * Where a hook posts: a session number, `{ bot }` (a bot's id, name or session: its main chat), or `main` / `noid`,
     * both wire spellings of the main bot's role.
     */
    #hookTarget(user: User, raw: unknown): ConversationId {
        const app = this.#app;

        const main =
            (raw === "main" || raw === "noid") && app.sessionTools.available(user)
                ? app.sessionTools.mainBotSession()
                : undefined;

        if (main !== undefined) {
            return main;
        }

        if (typeof raw === "object" && raw !== null && "bot" in raw) {
            const ref = (raw as { bot: unknown }).bot;
            const needle = typeof ref === "string" ? ref.trim().toLowerCase() : undefined;
            const found = Object.entries(app.sessionCatalogue()).find(
                ([id, meta]) =>
                    meta.bot !== undefined &&
                    meta.archived !== true &&
                    (id === String(ref) ||
                        meta.bot.id === ref ||
                        meta.bot.name.toLowerCase() === needle),
            );

            if (found === undefined) {
                throw new HttpError(404, "No such bot.");
            }

            return Number(found[0]) as unknown as ConversationId;
        }

        const target = Number(raw);

        if (!Number.isSafeInteger(target) || target < 0) {
            throw new HttpError(400, "Say which session the webhook messages.");
        }

        return target as unknown as ConversationId;
    }

    async removeHook(user: User, hookId: string): Promise<void> {
        const app = this.#app;
        const hook = await app.hooks.remove(user, hookId);
        const target = hook.target as unknown as ConversationId;

        // No line where the remover can no longer go.
        if (app.sessionMeta(target) !== undefined && app.canSee(user, target)) {
            await app.collab.activity(
                target,
                user,
                `removed the webhook “${snippet(hook.name, 60)}”`,
            );
        }
    }

    /** Pi keeps working until `command` passes, checked after each of its answers. */
    async setGoal(id: ConversationId, user: User, command: unknown): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);

        if (app.sessionMeta(id) === undefined) {
            throw new HttpError(400, "Only sessions can have a goal");
        }

        const goal = await app.goals.set(id, user.id, optionalText(command, "command") ?? "");

        await app.collab.activity(
            id,
            user,
            `set a goal: keep going until \`${snippet(goal.command, 80)}\` passes`,
        );
    }

    /** Drop the goal: Pi stops checking. Anyone who can steer may, as with stopping a run. */
    async clearGoal(id: ConversationId, user: User): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);
        const goal = await app.goals.get(id);

        if (!(await app.goals.clear(id)) || goal === undefined) {
            return;
        }

        if (goal.status === "working") {
            await app.collab.activity(
                id,
                user,
                `dropped the goal \`${snippet(goal.command, 80)}\``,
            );
        }
    }

    /** A new session with this session's history through `entryId`, which then goes its own way. */
    async fork(
        id: ConversationId,
        user: User,
        request: { entryId?: unknown; worktree?: unknown },
    ): Promise<{ id: ConversationId }> {
        this.#requireForkable(id, user);
        const entryId = entryIdOf(request.entryId);
        const entry = await this.#app.transcripts.visibleEntry(id, entryId);

        if (entry === undefined) {
            throw new HttpError(404, "No such message");
        }

        // A fork goes on from one of Pi's replies. One that called tools would leave the fork waiting for their results.
        const reply = entry.model?.[0];

        if (
            entry.kind !== "pi.assistant" ||
            (reply?.role === "assistant" && reply.stopReason === "toolUse")
        ) {
            throw new HttpError(400, "Fork from one of Pi's finished replies.");
        }

        return {
            id: await this.#branch(id, user, {
                at: entryId,
                label: "fork",
                worktree: request.worktree === true,
            }),
        };
    }

    async #resendEntry(id: ConversationId, entryId: number) {
        const entry = await this.#app.transcripts.visibleEntry(id, entryId);

        if (entry?.kind !== "pi.user") {
            throw new HttpError(404, "No such message to Pi");
        }

        return { entry, author: await this.#resendAuthor(entry) };
    }

    #canChangeResendSpeed(id: ConversationId, user: User) {
        return user.role === "owner" && !this.#app.sessionMeta(id)?.groupRoom;
    }

    async resendPreview(id: ConversationId, user: User, value: unknown) {
        this.#requireForkable(id, user, "resend");
        const { entry } = await this.#resendEntry(id, entryIdOf(value));

        return resendSelection(this.#app, id, entry.id, this.#canChangeResendSpeed(id, user));
    }

    // Share concurrent HTTP retries before even creating a worktree. After commit the fork owns the receipt.
    readonly #resending = new Map<
        string,
        { hash: string; result: Promise<{ id: ConversationId }> }
    >();

    #checkResendSpeed(id: ConversationId, user: User, speed?: RequestSpeed) {
        if (speed !== undefined && !this.#canChangeResendSpeed(id, user)) {
            throw new HttpError(403, "Only the owner can change Fast in a private chat.");
        }
    }

    async resend(id: ConversationId, user: User, request: ResendRequest) {
        this.#requireForkable(id, user, "resend");
        checkModel(request.model);
        const speed = checkedSpeed(request.speed);

        this.#checkResendSpeed(id, user, speed);

        const receipt = resendReceipt(id, user.id, request);

        if (!receipt) {
            return this.#sendInFork(id, user, request, { speed });
        }

        const { key, hash } = receipt;
        const pending = this.#resending.get(key);

        if (pending) {
            if (pending.hash !== hash) {
                throw new HttpError(409, "Retry with the original resend choices.");
            }

            return pending.result;
        }

        const result = this.#sendInFork(id, user, request, { speed, receipt });

        this.#resending.set(key, { hash, result });

        try {
            return await result;
        } finally {
            this.#resending.delete(key);
        }
    }

    #resendMessage(entry: EntryRecord, user: User, edited?: string) {
        const original = userContent(entry.model?.[0]);
        // Who sent it comes first, then the heading, whole or (from before 0.14.0) without its blank line.
        const [written, files] = splitAttachments(original.text.replace(FROM_PREFIX, ""));
        // An edit that changes nothing is the same as sending the message again.
        const edit = edited !== undefined && edited !== written.trim() ? edited : undefined;

        if (edit === "" && files === undefined) {
            throw new HttpError(400, "Nothing to send");
        }

        const body = edit ?? written.trim();

        const sourceEntry = entry.id;
        const resend: Resend = {
            text: this.messageText(
                user,
                files === undefined ? body : `${body}${ATTACHMENTS_HEADING}${files}`,
            ),
            by: user.id,
            sourceEntry,
            ...(original.images.length === 0 ? {} : { images: { entry: sourceEntry } }),
        };

        return { resend, body, edit };
    }

    async #sendInFork(
        id: ConversationId,
        user: User,
        request: ResendRequest,
        options: ResendOptions,
    ) {
        const app = this.#app;
        const entryId = entryIdOf(request.entryId);
        const edited = optionalText(request.text, "text")?.trim();
        const { entry, author } = await this.#resendEntry(id, entryId);
        const { resend, body, edit } = this.#resendMessage(entry, user, edited);
        const prior = this.#previousResend(user, options.receipt);

        if (prior !== undefined) {
            await this.#sendResend(prior, resend, context);

            return { id: prior };
        }

        app.spend.check(user, id);
        const { model, agent } = await this.#resendModel(id, request);

        await this.#refreshSkillText(id, body, true);
        const previous = await beforeMessage(app, id, entryId);
        const retry = request.model === undefined ? "retry" : model.name;
        const label = edit !== undefined ? "edit" : retry;
        const forked = await this.#branch(id, user, {
            at: previous as unknown as number | undefined,
            label,
            agent,
            worktree: request.worktree === true,
            resend: { ...resend, ...options },
        });
        const submission = await this.#sendResend(forked, resend, context);
        const whose =
            author === user.id
                ? "a message"
                : `${app.config.userById(author)?.name ?? "someone"}’s message`;
        let line = `sent ${whose} again`;

        if (edit !== undefined) {
            line = "edited a message and sent it again";
        } else if (request.model !== undefined) {
            line += ` to ${model.name}`;
        }

        await app.collab.activity(forked, user, line, false);

        const handle = await app.harness.submission(submission, context);

        if (handle !== undefined) {
            this.reportUnanswered(forked, handle.wait(context));
        }

        return { id: forked };
    }

    #previousResend(user: User, receipt: ResendOptions["receipt"]) {
        if (!receipt) {
            return undefined;
        }

        for (const [key, meta] of Object.entries(this.#app.sessionCatalogue())) {
            if (meta.resendReceipt?.key !== receipt.key) {
                continue;
            }

            const id = Number(key) as ConversationId;

            this.#app.requireSee(user, id);

            if (meta.resendReceipt.hash !== receipt.hash) {
                throw new HttpError(409, "Retry with the original resend choices.");
            }

            return id;
        }

        return undefined;
    }

    async #resendModel(id: ConversationId, request: ResendRequest) {
        const app = this.#app;
        const { ref, model, thinkingLevel } = modelConfiguration(
            app.models,
            request,
            await app.agentState(id),
        );

        if (ref === undefined) {
            throw new HttpError(400, "Pick a model first.");
        }

        if (model === undefined) {
            throw new HttpError(400, `Unknown model ${ref.provider}/${ref.modelId}`);
        }

        if (!app.models.hasConfiguredAuth(ref.provider) || app.signInNeeded(ref.provider)) {
            throw new StoredModelUnavailable(
                `Model ${ref.provider}/${ref.modelId} is unavailable: sign in or pick another model.`,
            );
        }

        const agent: AgentChange = { model: ref, thinkingLevel };

        return { model, agent };
    }

    readonly resendTask = defineTask<Resend, { phase: "send" }, null>({
        name: "pocket.resend",
        version: 1,
        initial: () => ({ phase: "send" }),
        phases: {
            send: async (task, runtime, ctx) => {
                await this.#sendResend(runtime.conversationId, task.input, ctx);
                await runtime.commit(
                    () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
                    ctx,
                );
            },
        },
        abort: (_task, runtime, ctx) =>
            runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
    });

    async #resendAuthor(entry: EntryRecord) {
        const authors = await this.#app.harness.snapshot(AuthorsDoc, entry.conversationId, context);
        const author = authors?.entries[String(entry.id)];
        const text = userContent(entry.model?.[0]).text.replace(FROM_PREFIX, "");

        if (entry.kind !== "pi.user" || !author || /^\[(?:scheduled\]|via )/.test(text)) {
            throw new HttpError(403, "Only a person's own message can be sent again.");
        }

        return author;
    }

    /** Both the HTTP request and the restart task use the same receipt and destination admission. */
    async #sendResend(id: ConversationId, resend: Resend, ctx: Context): Promise<SubmissionId> {
        const app = this.#app;
        const requestId = resendRequest(resend);
        const receipt = await app.harness.commit(
            (tx) => tx.submissionByRequest(id, requestId),
            ctx,
        );

        if (receipt !== undefined) {
            return receipt.id;
        }

        const user = app.config.userById(resend.by);
        const fork = app.sessionMeta(id)?.forkedFrom;

        if (!user || user.sessions !== undefined || !fork) {
            throw new HttpError(403, "The sender can no longer send this message again.");
        }

        const origin = fork.id as unknown as ConversationId;

        this.#requireForkable(origin, user, "resend");
        app.requireSee(user, id);
        await app.requireDriver(id, user);
        const entry = await resendSource(app, origin, fork.entryId ?? 0, resend, ctx);

        if (entry === undefined) {
            throw new HttpError(409, "The original message could not be verified.");
        }

        await this.#resendAuthor(entry);
        const model = await this.storedModelForAdmission(id);

        if (model === undefined) {
            throw new HttpError(409, "Pick a model for this session first.");
        }

        const cwd = app.cwdOf(id);
        const onHost = app.onHost(id);
        const body = await this.#refreshSkillText(id, resend.text.replace(FROM_PREFIX, ""), true);
        const images =
            resend.images?.entry === entry.id && model.input.includes("image")
                ? userContent(entry.model?.[0]).images
                : [];
        const destination = await app.conversation(id);

        return app.harness.commit(async (tx) => {
            await app.assertNotDeletedInTx(tx, id);
            const prior = await tx.submissionByRequest(id, requestId);

            if (prior !== undefined) {
                return prior.id;
            }

            const selected = (await tx.doc(AgentDoc, id)).model;
            const turns = await tx.doc(TurnsDoc, id);

            if (turns.on && turns.driver !== user.id) {
                throw new HttpError(409, "Take turns is on: take the wheel first.");
            }

            if (
                app.config.userById(user.id) !== user ||
                app.cwdOf(id) !== cwd ||
                app.onHost(id) !== onHost ||
                selected?.provider !== model.provider ||
                selected.modelId !== model.id ||
                !app.models.hasConfiguredAuth(model.provider)
            ) {
                throw new HttpError(
                    409,
                    "The sender, folder or model changed before sending again.",
                );
            }

            app.requireSee(user, id);
            app.requireSee(user, origin, app.openVisibility(origin));
            app.spend.check(user, id);

            return destination.admit(tx, {
                type: "input",
                requestId,
                content: resendContent(this.messageText(user, body), images),
            });
        }, ctx);
    }

    async openScratch(id: ConversationId, user: User, at: EntryId): Promise<ConversationId> {
        this.#requireForkable(id, user);
        const meta = this.#app.sessionMeta(id)!;
        const sourceTitle = meta.title ?? "New session";
        const title = `${sourceTitle} · Scratch`.slice(0, MAX_TITLE);

        return this.#forkInPlace(
            id,
            user,
            {
                at: Number(at),
                title,
                sourceTitle,
                place: { cwd: this.#app.cwdOf(id), skipped: [] },
            },
            { quiet: true, metaPatch: { scratch: { of: Number(id), at: Number(at) } } },
        );
    }

    /** Forks are new sessions: who may start one may fork, from a session they can see. */
    #requireForkable(id: ConversationId, user: User, action?: "resend"): void {
        const app = this.#app;

        app.requireSee(user, id, action === "resend" ? app.openVisibility(id) : undefined);
        app.requireWritable(id);
        app.requireSteer(user);

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session and cannot start new ones.");
        }

        if (app.sessionMeta(id) === undefined) {
            throw new HttpError(400, "Only sessions can be forked");
        }

        if (app.sessionMeta(app.rootOf(id))?.scratch !== undefined) {
            throw new HttpError(409, "A Scratch cannot be forked.");
        }

        if (app.bots.isFresh(id) && user.role !== "owner") {
            throw new HttpError(403, "Only the owner may fork a fresh session.");
        }
    }

    /**
     * Start a session from this one's history through entry `at`, or from none of it, named after this one with
     * `label`; in a git worktree of its own when asked.
     */
    async #branch(
        id: ConversationId,
        user: User,
        branch: {
            at: number | undefined;
            label: string;
            agent?: AgentChange;
            worktree: boolean;
            resend?: Resend & ResendOptions;
        },
    ): Promise<ConversationId> {
        const app = this.#app;
        const meta = app.sessionMeta(id)!;
        const source = await app.agentState(id);
        const sourceTitle = meta.title ?? "New session";
        const title = `${sourceTitle} · ${branch.label}`.slice(0, MAX_TITLE);

        // Placement is inherited through links and forks.
        if (branch.worktree) {
            requireWorktreeSide(app, source?.cwd ?? meta.cwd, app.onHost(id));
        }

        return this.#inPlace(source?.cwd ?? meta.cwd, branch.worktree, title, (place) =>
            this.#forkInPlace(id, user, { ...branch, title, sourceTitle, place }),
        );
    }

    async #trimForkHistory(tx: Tx, forked: ConversationId, at: number): Promise<void> {
        // A fork copies its parent's documents. The chat is the parent's conversation, not this one's.
        const chat = await tx.doc(ChatDoc, forked);

        chat.messages.splice(0);
        const pins = await tx.doc(PinsDoc, forked);

        for (let index = pins.items.length - 1; index >= 0; index--) {
            const pin = pins.items[index]!;

            if (pin.entryId === undefined || pin.entryId > at) {
                pins.items.splice(index, 1);
            }
        }

        // Authors of the parent's later messages did not take part here.
        const authors = await tx.doc(AuthorsDoc, forked);

        for (const entryId of Object.keys(authors.entries)) {
            if (Number(entryId) > at) {
                delete authors.entries[entryId];
            }
        }
    }

    #ownerBotFork(
        id: ConversationId,
        user: User,
        sessions: Awaited<ReturnType<NadiApp["sessionCatalogue"]>>,
    ) {
        const app = this.#app;
        const owner = app.config.userById(user.id);

        if (
            owner?.role !== "owner" ||
            owner.sessions !== undefined ||
            user.role !== "owner" ||
            user.sessions !== undefined ||
            app.rootOf(id) !== id ||
            app.parentOf(id) !== undefined ||
            app.cwdOf(id).startsWith("eval://") ||
            !app.isOwnerPrivateSession(owner, id)
        ) {
            return undefined;
        }

        return app.bots.ownerForkSource(sessions, id);
    }

    async #forkInit(
        id: ConversationId,
        user: User,
        fork: PlacedFork,
        { metaPatch }: ForkOptions,
    ): Promise<NonNullable<ConversationCreateOptions["init"]>> {
        const app = this.#app;
        const { at, title, place } = fork;
        const now = Date.now();
        // A new session rather than a fork gets the notes by hand.
        const notes =
            at === undefined ? await app.harness.snapshot(NotesDoc, id, context) : undefined;

        return async (tx, forked) => {
            const { items } = await tx.doc(SessionsDoc);

            app.requireWritable(id, items);
            requireAvailableFolder(items, place.cwd);
            const ownerBot = this.#ownerBotFork(id, user, items);

            if (ownerBot === undefined) {
                await app.toolPolicies.derive(tx, id, forked);
            } else {
                await app.toolPolicies.projectOwnerFork(tx, id, forked, ownerBot.anchor);
            }

            items[String(forked)] = {
                cwd: place.cwd,
                title,
                createdAt: now,
                updatedAt: now,
                createdBy: user.id,
                autoTitle: "seeded",
                forkedFrom: {
                    id: Number(id),
                    ...(at === undefined ? {} : { entryId: at }),
                    ...(ownerBot === undefined ? {} : { ownerBot }),
                },
                ...(items[String(id)]?.samskaraOff === true ? { samskaraOff: true } : {}),
                ...(place.worktree === undefined ? {} : { worktree: place.worktree }),
                ...inheritedPlacement(items, app, id, place.cwd),
                ...metaPatch,
            };

            if (at === undefined) {
                await this.#copyEmptyForkSettings(tx, id, forked, notes);
            } else {
                await this.#trimForkHistory(tx, forked, at);
            }

            if (fork.resend) {
                const { speed, receipt, ...task } = fork.resend;

                const sender = app.config.userById(user.id);

                if (!sender) {
                    throw new HttpError(403, "The sender changed before sending again.");
                }

                this.#requireForkable(id, sender, "resend");
                this.#checkResendSpeed(id, sender, speed);

                if (receipt) {
                    items[String(forked)]!.resendReceipt = receipt;
                }

                if (speed !== undefined) {
                    await saveSpeed(tx, forked, speed);
                }

                await tx.createTask(this.resendTask, task, {
                    ownership: { kind: "conversation" },
                    background: true,
                    conversationId: forked,
                });
            }
        };
    }

    async #copyEmptyForkSettings(
        tx: Tx,
        source: ConversationId,
        forked: ConversationId,
        notes: Readonly<Notes> | undefined,
    ) {
        if (notes !== undefined) {
            Object.assign(await tx.doc(NotesDoc, forked), structuredClone(notes));
        }

        if ((await tx.doc(RequestSpeedDoc, source)).speed === "fast") {
            await saveSpeed(tx, forked, "fast");
        }
    }

    /**
     * Make the fork in `place`. It starts its own chat, with the pins of messages it inherited; both sessions get an
     * activity line about it. With `resend`, the fork comes with the task that sends that message.
     */
    async #forkInPlace(
        id: ConversationId,
        user: User,
        fork: PlacedFork,
        options: ForkOptions = {},
    ): Promise<ConversationId> {
        const app = this.#app;
        const source = await app.agentState(id);
        const { at, title, place } = fork;
        // Durable restores historical settings at the fork point; the folder must be the one just selected.
        const agent: AgentChange = { ...fork.agent, cwd: place.cwd };
        const init = await this.#forkInit(id, user, fork, options);
        const ownership = { kind: "ownerless" } as const;
        const forked =
            at === undefined
                ? // Before the first message there is nothing to fork: a new session that runs like this one.
                  await app.harness.createConversation(
                      {
                          ownership,
                          agent: {
                              model: source?.model,
                              thinkingLevel: source?.thinkingLevel,
                              instructions: source?.instructions,
                              ...agent,
                          },
                          init,
                      },
                      context,
                  )
                : await (
                      await app.conversation(id)
                  ).fork(at as unknown as EntryId, { ownership, agent, init }, context);

        if (options.quiet) {
            return forked.id;
        }

        const where =
            place.worktree === undefined
                ? ""
                : ` into a worktree on ${place.worktree.branch}${place.skipped.length === 0 ? "" : ` (${place.skipped.length} big new files were not copied)`}`;

        await app.collab.activity(
            forked.id,
            user,
            `forked this from “${fork.sourceTitle}”${where}`,
            false,
        );
        await app.collab.activity(id, user, `forked “${title}” from this session${where}`, false);

        return forked.id;
    }

    async compact(id: ConversationId, user: User, instructions: string | undefined): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        // A bot's summaries are its own (`nadi/context/compaction.ts`), written by the approvals' hook with outside text left out,
        // and one that cannot be written says why.
        const bot = app.sessionTools.isBot(id) ? (app.bots.of(id)?.name ?? "the bot") : undefined;

        // The main bot takes nothing while its session tools are off, a compaction neither.
        if (app.sessionTools.ownerOf(id) !== undefined && !app.sessionTools.available(user)) {
            throw new HttpError(409, "The main bot's session tools are turned off in Extensions.");
        }

        // Compacting asks the model for a summary, which costs like any other request.
        app.spend.check(user, id);
        const conversation = await app.conversation(id);
        const taskId = await conversation.compact(instructions, context);
        const done = bot === undefined ? "Compacted." : `${bot}'s context compacted.`;

        app.notice("info", bot === undefined ? "Compacting…" : `Compacting ${bot}'s context…`, id);
        await app.collab.activity(id, user, "started compacting the context", false);
        void app.harness.waitForTask(taskId, context).then(
            (receipt) => {
                const outcome = receipt.state.outcome;

                if (outcome.status === "completed") {
                    const { entryId, submissionId } = outcome.result;
                    // The main bot's own summary could not be written: it declined, rather than let Pi Durable write one.
                    const failed =
                        bot === undefined ? undefined : app.nadiCompaction.failure(Number(taskId));

                    if (failed !== undefined) {
                        app.notice("error", `${bot}'s context was not compacted: ${failed}`, id);
                    } else {
                        app.notice(
                            "info",
                            entryId === undefined && submissionId === undefined
                                ? "Nothing to compact: the context fits in the recent window."
                                : done,
                            id,
                        );
                    }
                } else if (outcome.status === "aborted") {
                    app.notice("info", "Compaction aborted.", id);
                } else {
                    const why = "error" in outcome ? outcome.error?.message : undefined;

                    app.notice("error", `Compaction ${outcome.status}${why ? `: ${why}` : ""}`, id);
                }
            },
            (error: unknown) => app.notice("error", describe(error), id),
        );
    }
}
