/** A fresh conversation of a bot; its original conversation remains the address for bot mail. */
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
    AgentDoc,
    type AgentState,
    configure,
    type Conversation,
    type ConversationId,
    type SubmissionId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../../app.ts";
import type { User } from "../../../runtime/config.ts";
import {
    ScheduleDoc,
    type SessionMeta,
    type SessionsCatalogue,
    SessionsDoc,
} from "../../../storage/docs.ts";
import { HttpError } from "../../../runtime/errors.ts";
import {
    checkedSpeed,
    saveSpeed,
    type RequestSpeed,
} from "../../../models/providers/request-speed.ts";
import { agentInfo } from "../../../models/providers/models.ts";
import { sameRoutineModel, type RoutineModelSnapshot } from "../../../triggers/routine-model.ts";
import { modelConfiguration } from "../../../sessions/submissions/commands.ts";
import { ownRequest } from "../../../sessions/submissions/requests.ts";
import {
    assertNoPendingOmPlacementInTx,
    requireNoPendingOmPlacement,
} from "../../computer/host-cutover.ts";
import { requireOwner } from "../owner.ts";
import { agentFileModel, checkAgentFileFolder } from "../../agent-files/agent-files.ts";
import {
    computerFallbackNotice,
    freshProfileCwd,
    noticeComputerFallback,
    profileStartCwd,
} from "../bot-workspaces.ts";
import { resolveTaskFolder } from "./worker-context.ts";
import {
    profileModelChoice,
    sameDelegationSelector,
    type DelegationPick,
    type DelegationSelector,
} from "../profile-model.ts";

const validAttempt = (value: unknown): value is string =>
    typeof value === "string" && /^[\w-]{1,128}$/.test(value);

export type StartOrigin = "delegation" | "routine-run";

type StartedProfile = { id: ConversationId; delegationPick?: DelegationPick; samskaraOff?: true };

export function checkedSamskaraOff(value: unknown): boolean {
    if (value !== undefined && typeof value !== "boolean") {
        throw new HttpError(400, "Start without Samskara must be true or false.");
    }

    return value === true;
}

class AlreadyStarted extends Error {
    readonly started: StartedProfile;

    constructor(started: StartedProfile) {
        super("This chat was already started.");
        this.started = started;
    }
}

function previousStart(
    items: Readonly<Record<string, SessionMeta>>,
    key: string,
    anchor: number,
    samskaraOff: boolean,
    choice?: { selector?: DelegationSelector; folder?: string; draftChoiceHash?: string },
): StartedProfile | undefined {
    const found = Object.entries(items).find(([, meta]) => meta.profileSession?.requestKey === key);

    if (found === undefined) {
        return undefined;
    }

    const [id, meta] = found;

    if (meta.profileSession?.anchor !== anchor) {
        throw new HttpError(409, "That request already started a chat with another bot.");
    }

    if ((meta.samskaraOff === true) !== samskaraOff) {
        throw new HttpError(409, "Retry with the original Samskara choice.");
    }

    if (meta.profileSession.draftChoiceHash !== choice?.draftChoiceHash) {
        throw new HttpError(409, "Retry with the original draft model choice.");
    }

    const pick = meta.profileSession.delegationPick;

    if (!sameDelegationSelector(choice?.selector, pick?.requested)) {
        throw new HttpError(409, "This delegation already started with a different model choice.");
    }

    if (meta.profileSession.workFolder !== choice?.folder) {
        throw new HttpError(409, "This delegation already started in a different folder.");
    }

    return {
        id: Number(id) as unknown as ConversationId,
        ...(meta.samskaraOff === true ? { samskaraOff: true } : {}),
        ...(pick === undefined ? {} : { delegationPick: pick }),
    };
}

function currentOwner(app: NadiApp, user: User): User {
    requireOwner(user, "Only the owner starts a new chat with a bot.");
    const current = app.config.userById(user.id);

    if (
        current?.role !== "owner" ||
        user.sessions !== undefined ||
        current.sessions !== undefined
    ) {
        throw new HttpError(403, "Only the owner starts a new chat with a bot.");
    }

    return current;
}

function activeAnchor(meta: SessionMeta | undefined, origin?: StartOrigin) {
    const bot = meta?.bot;

    if (
        meta === undefined ||
        bot === undefined ||
        (bot.main === true && origin !== undefined) ||
        meta.archived === true
    ) {
        throw new HttpError(404, "There is no bot you can start a fresh chat with here.");
    }

    return { bot, anchorCwd: meta.cwd };
}

/** What a fresh chat takes from its anchor: instructions, and Om's own model pick. */
type AnchorAgent = Partial<Pick<AgentState, "instructions" | "model" | "thinkingLevel">>;

async function definition(
    app: NadiApp,
    meta: SessionMeta | undefined,
    readAnchor: () => Promise<AnchorAgent | undefined>,
    origin?: StartOrigin,
    pendingSource?: ConversationId,
) {
    const { bot, anchorCwd } = activeAnchor(meta, origin);

    if (pendingSource !== undefined) {
        await requireNoPendingOmPlacement(app, pendingSource);
    }

    // Om's tool policy is owned by Nadi even when its instructions come from a file.
    if (bot.file === undefined || bot.main === true) {
        const anchor = await readAnchor();
        // Om's model lives in its main chat: its new chats start on that pick, not the global default.
        const profileModel =
            bot.main === true && anchor?.model !== undefined
                ? { model: anchor.model, thinkingLevel: anchor.thinkingLevel }
                : undefined;

        return { bot, anchorCwd, instructions: anchor?.instructions, profileModel };
    }

    const file = app.bots.boundAgentFile(bot);

    if (file === undefined) {
        throw new HttpError(409, "The agent file is missing or could not be read.");
    }

    checkAgentFileFolder(file, bot.kind, anchorCwd);

    return {
        bot,
        anchorCwd,
        instructions: file.instructions || undefined,
        computerFolder: file.computerFolder,
        tools: file.toolSelection,
        profileModel: agentFileModel(file),
    };
}

/** The agent file called `name`, in lower case. A live bot's own file is read without a look at every other one. */
export function namedAgentFile(bots: NadiApp["bots"], name: string) {
    const isNamed = (each: { name: string }) => each.name.toLowerCase() === name;
    const named = bots.list().find(({ bot }) => bot.main !== true && isNamed(bot));
    const file = named && bots.boundAgentFile(named.bot);

    return file !== undefined && isNamed(file) ? file : bots.agentFiles().find(isNamed);
}

/** The same placement (including a Computer override or a volume fallback) a run will reserve. */
export async function effectiveProfileCwd(app: NadiApp, anchor: ConversationId) {
    const spec = await definition(
        app,
        app.sessionMeta(anchor),
        async () => undefined,
        "routine-run",
    );

    return freshProfileCwd(app, spec.bot, spec.anchorCwd, spec.computerFolder);
}

function interactiveSpeed(
    app: NadiApp,
    bot: NonNullable<SessionMeta["bot"]>,
    override?: RequestSpeed,
) {
    return override ?? bot.defaultSpeed ?? app.config.defaultModel?.speed ?? "normal";
}

/** Read only: both possible Computer placements use global model resolution, so do not allocate one. */
export async function previewProfileSession(app: NadiApp, user: User, source: ConversationId) {
    app.requireSee(currentOwner(app, user), source);
    const spec = await definition(app, app.sessionMeta(source), () => app.agentState(source));
    const cwd = app.workspace.prepareFolder(profileStartCwd(app, spec.bot, spec.anchorCwd));
    const fallback = () => app.commands.defaultModel(app.claims(cwd) ? undefined : cwd);
    const choice =
        spec.profileModel === undefined
            ? fallback()
            : profileModelChoice(app, spec.profileModel, fallback);
    const { cwd: ignored, ...preview } = agentInfo(
        app.models,
        choice,
        cwd,
        app.signInNeeded,
        interactiveSpeed(app, spec.bot),
    );

    return preview;
}

function profileStartKey(
    owner: string,
    requestId: unknown,
    origin?: StartOrigin,
    selector?: DelegationSelector,
) {
    if (!validAttempt(requestId)) {
        throw new HttpError(400, "Give this start a request id.");
    }

    if (selector !== undefined && origin === undefined) {
        throw new HttpError(400, "A model choice requires a fresh delegated or routine session.");
    }

    // A browser's start key cannot claim a chat reserved by a delegation tool task or a routine run.
    const scope = origin === undefined ? "profile" : `profile-${origin}`;

    return `${scope}:${owner}:${requestId}`;
}

type RoutineStart = NonNullable<SessionMeta["routineRun"]> & {
    reserve?: RoutineModelSnapshot & { requestId: string; gateRevision?: number };
};

async function bindRoutineStart(tx: Tx, meta: SessionMeta, id: ConversationId, run: RoutineStart) {
    const { home, schedule, key, reserve } = run;

    if (reserve !== undefined) {
        const item = (await tx.doc(ScheduleDoc, home as unknown as ConversationId)).items[schedule];

        if (
            item?.perRun === undefined ||
            item.ended !== undefined ||
            item.gateRevision !== reserve.gateRevision ||
            !sameRoutineModel(item, reserve)
        ) {
            throw new HttpError(409, "Where this routine runs changed before its chat was ready.");
        }

        item.runAllocation = { requestId: reserve.requestId, chat: Number(id) };
    }

    meta.routine = schedule;
    meta.routineRun = { home, schedule, key };
}

/** A fresh chat's folder: a hand-off's task folder, placed on the profile's side, else the bot's own. */
async function startPlace(
    app: NadiApp,
    spec: Awaited<ReturnType<typeof definition>>,
    folder: string | undefined,
) {
    if (folder === undefined) {
        return { cwd: await freshProfileCwd(app, spec.bot, spec.anchorCwd, spec.computerFolder) };
    }

    const placement = await resolveTaskFolder(app, spec.bot, spec.anchorCwd, folder);

    return { cwd: placement.folder, placement };
}

export async function startProfileSession(
    app: NadiApp,
    user: User,
    source: ConversationId,
    requestId: unknown,
    {
        origin,
        selector,
        folder,
        samskaraOff = false,
        routineRun,
        interactiveDraft,
    }: {
        origin?: StartOrigin;
        interactiveDraft?: DraftModelInput;
        selector?: DelegationSelector;
        /** A project folder to start a delegated chat in, checked on the profile's side (`resolveTaskFolder`). */
        folder?: string;
        samskaraOff?: boolean;
        /** Marks the chat and binds a scheduled occurrence in the create commit. */
        routineRun?: RoutineStart;
    } = {},
): Promise<StartedProfile> {
    const actor = currentOwner(app, user);

    app.requireSee(actor, source);

    const key = profileStartKey(actor.id, requestId, origin, selector);
    const visibility = origin === "routine-run" ? { reservedRoutineRun: true as const } : undefined;
    const anchor = Number(source);
    const choice = checkedDraftModel(interactiveDraft ?? {});
    const draftChoiceHash = hasDraftChoice(choice) ? firstSendHash("", false, choice) : undefined;
    const previous = (items: Readonly<Record<string, SessionMeta>>) =>
        previousStart(items, key, anchor, samskaraOff, { selector, folder, draftChoiceHash });
    const existing = previous(app.sessionCatalogue());

    if (existing !== undefined) {
        app.requireSee(actor, existing.id, visibility);

        return existing;
    }

    const readAnchor = () => app.agentState(source);
    const spec = await definition(app, app.sessionMeta(source), readAnchor, origin, source);
    const { cwd, placement } = await startPlace(app, spec, folder);
    let delegationPick: DelegationPick | undefined;

    try {
        const created = await app.commands.createSession(
            currentOwner(app, actor),
            { cwd, title: spec.bot.name },
            {
                placement,
                instructions: spec.instructions,
                profileModel: spec.profileModel,
                delegationSelector: selector,
                extensions: app.bots.sessionExtensions(spec.bot, true),
                init: async (tx, id) => {
                    app.requireSee(currentOwner(app, actor), source);
                    const { items } = await tx.doc(SessionsDoc);
                    const prior = previous(items);

                    if (prior !== undefined) {
                        // Cancel this create transaction, not the one that already finished.
                        throw new AlreadyStarted(prior);
                    }

                    await requireSameAnchor(app, tx, source, items[String(source)], spec);
                    delegationPick = await createdDelegationPick(tx, id, selector);
                    const binding = {
                        anchor,
                        requestKey: key,
                        ...(delegationPick === undefined ? {} : { delegationPick }),
                        ...(folder === undefined ? {} : { workFolder: folder }),
                        ...(draftChoiceHash === undefined ? {} : { draftChoiceHash }),
                    };

                    await stampProfileStart(app, tx, id, spec, binding, {
                        samskaraOff,
                        routineRun,
                        choice: interactiveDraft && choice,
                    });
                },
            },
        );

        noticeComputerFallback(app, spec.bot, cwd);

        return {
            ...created,
            ...(samskaraOff ? { samskaraOff: true } : {}),
            ...(delegationPick === undefined ? {} : { delegationPick }),
        };
    } catch (error) {
        if (error instanceof AlreadyStarted) {
            app.requireSee(currentOwner(app, actor), error.started.id, visibility);

            return error.started;
        }

        throw error;
    }
}

async function stampProfileStart(
    app: NadiApp,
    tx: Tx,
    id: ConversationId,
    spec: StartSpec,
    binding: Omit<NonNullable<SessionMeta["profileSession"]>, "tools">,
    {
        samskaraOff,
        routineRun,
        choice,
    }: { samskaraOff: boolean; routineRun?: RoutineStart; choice?: DraftModelOverride },
) {
    const meta = (await tx.doc(SessionsDoc)).items[String(id)]!;

    if (routineRun !== undefined) {
        await bindRoutineStart(tx, meta, id, routineRun);
    }

    if (samskaraOff) {
        meta.samskaraOff = true;
    }

    meta.autoTitle = "seeded";
    meta.profileSession = await freshProfile(app, tx, id, spec, binding);

    if (!choice) {
        return;
    }

    if (choice.model !== undefined || choice.thinkingLevel !== undefined) {
        const agent = await tx.doc(AgentDoc, id);
        const { ref, thinkingLevel } = modelConfiguration(app.models, choice, agent);

        await configure(tx, id, { model: ref, thinkingLevel });
        meta.modelSource = "override";
    }

    await saveSpeed(tx, id, interactiveSpeed(app, spec.bot, choice.speed));
}

async function requireSameAnchor(
    app: NadiApp,
    tx: Tx,
    source: ConversationId,
    current: SessionMeta | undefined,
    spec: StartSpec,
) {
    const { bot, anchorCwd } = spec;

    await assertNoPendingOmPlacementInTx(app, tx, source);

    if (
        current?.bot?.id !== bot.id ||
        current.bot.file !== bot.file ||
        current.bot.kind !== bot.kind ||
        current.bot.workspacePath !== bot.workspacePath ||
        current.cwd !== anchorCwd ||
        current.archived === true
    ) {
        throw new HttpError(409, "The bot changed. Open its sheet and try again.");
    }

    if (bot.workspacePath !== undefined) {
        profileStartCwd(app, current.bot, current.cwd);
    }
}

async function createdDelegationPick(
    tx: Tx,
    id: ConversationId,
    requested?: DelegationSelector,
): Promise<DelegationPick | undefined> {
    if (requested === undefined) {
        return undefined;
    }

    const { model, thinkingLevel } = await tx.doc(AgentDoc, id);

    if (model === undefined || thinkingLevel === undefined) {
        throw new Error("The delegated session did not receive its selected model and thinking.");
    }

    return { requested, model: { ...model }, thinkingLevel };
}

type StartSpec = Awaited<ReturnType<typeof definition>>;

async function freshProfile(
    app: NadiApp,
    tx: Tx,
    id: ConversationId,
    spec: StartSpec,
    binding: Omit<NonNullable<SessionMeta["profileSession"]>, "tools">,
) {
    return { ...binding, tools: await app.toolPolicies.applyFresh(tx, id, spec.bot, spec.tools) };
}

type DraftModelOverride = {
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
    speed?: RequestSpeed;
};

type FirstSend = {
    source: ConversationId;
    key: string;
    requestId: string;
    text: string;
    textHash: string;
    samskaraOff: boolean;
    override: DraftModelOverride;
};

type Receipt = { id: ConversationId; submissionId: SubmissionId; requestId: string };

type DraftModelInput = { model?: unknown; thinkingLevel?: unknown; speed?: unknown };

function checkedDraftModel(body: DraftModelInput): DraftModelOverride {
    let model: { provider: string; modelId: string } | undefined;

    if (body.model !== undefined) {
        const raw = body.model as Record<string, unknown> | null;

        if (
            typeof raw !== "object" ||
            raw === null ||
            typeof raw.provider !== "string" ||
            raw.provider.trim() === "" ||
            typeof raw.modelId !== "string" ||
            raw.modelId.trim() === ""
        ) {
            throw new HttpError(400, "Give model provider and modelId.");
        }

        model = { provider: raw.provider, modelId: raw.modelId };
    }

    if (body.thinkingLevel !== undefined && typeof body.thinkingLevel !== "string") {
        throw new HttpError(400, "Give a thinkingLevel string.");
    }

    return {
        model,
        thinkingLevel: body.thinkingLevel as string | undefined,
        speed: checkedSpeed(body.speed),
    };
}

function hasDraftChoice(choice: DraftModelOverride) {
    return Object.values(choice).some((value) => value !== undefined);
}

function firstSendHash(text: string, samskaraOff: boolean, override: DraftModelOverride): string {
    const hash = createHash("sha256")
        .update(text, "utf16le")
        .update(samskaraOff ? "\x01" : "");

    if (hasDraftChoice(override)) {
        hash.update("\x02").update(JSON.stringify(override));
    }

    return hash.digest("hex");
}

function firstSend(
    source: ConversationId,
    owner: User,
    attempt: unknown,
    text: unknown,
    samskaraOff: boolean,
    override: DraftModelOverride,
): FirstSend {
    if (!validAttempt(attempt) || typeof text !== "string" || text.trim() === "") {
        throw new HttpError(400, "Give this first message text and a request id.");
    }

    return {
        source,
        key: `profile-first:${owner.id}:${attempt}`,
        requestId: ownRequest(owner.id, `first:${attempt}`),
        text: text.trim(),
        // Preserve the receipt hash of older ordinary drafts. Bind incognito and model overrides to this attempt.
        textHash: firstSendHash(text, samskaraOff, override),
        samskaraOff,
        override,
    };
}

async function publishedReceipt(
    tx: Tx,
    items: SessionsCatalogue["items"],
    send: FirstSend,
): Promise<Receipt | undefined> {
    const { source, key, requestId, textHash, samskaraOff } = send;
    const id = previousStart(items, key, Number(source), samskaraOff)?.id;

    if (id === undefined) {
        return undefined;
    }

    const bot = items[String(source)]?.bot;

    if (bot === undefined) {
        throw new HttpError(404, "This receipt does not belong to that bot.");
    }

    if (items[String(id)]?.profileSession?.firstTextHash !== textHash) {
        throw new HttpError(409, "Retry with the original first message.");
    }

    const receipt = await tx.submissionByRequest(id, requestId);

    if (receipt?.type !== "input") {
        throw new Error("A published first send has no native receipt.");
    }

    return { id, submissionId: receipt.id, requestId };
}

function reservedSession(
    catalogue: SessionsCatalogue,
    send: FirstSend,
): ConversationId | undefined {
    const found = catalogue.pendingProfileSessions?.[send.key];

    if (found === undefined) {
        return undefined;
    }

    if (found.anchor !== Number(send.source) || found.textHash !== send.textHash) {
        throw new HttpError(409, "Retry with the original bot and first message.");
    }

    return found.id as unknown as ConversationId;
}

async function prepareFirstSend(
    app: NadiApp,
    tx: Tx,
    meta: SessionMeta | undefined,
    send: FirstSend,
) {
    const spec = await definition(app, meta, () => tx.doc(AgentDoc, send.source));
    const cwd = app.workspace.prepareFolder(
        await freshProfileCwd(app, spec.bot, spec.anchorCwd, spec.computerFolder),
    );
    const base = await app.commands.sessionStartModel(
        app.claims(cwd) ? undefined : cwd,
        spec.profileModel,
    );
    const { model: pickedModel, thinkingLevel: pickedLevel } = send.override;
    const initial =
        pickedModel !== undefined || pickedLevel !== undefined
            ? (() => {
                  const resolved = modelConfiguration(
                      app.models,
                      { model: pickedModel, thinkingLevel: pickedLevel },
                      base,
                  );

                  return { model: resolved.ref, thinkingLevel: resolved.thinkingLevel };
              })()
            : base;

    if (initial.model === undefined) {
        throw new HttpError(409, "Pick an available default model or set the bot's model first.");
    }

    const problem = await app.providers.problem(initial.model);

    if (problem !== undefined) {
        throw new HttpError(409, `Cannot send: ${problem}.`);
    }

    return { spec, cwd, initial };
}

/** Native create cannot admit input in its init (the conversation table has already been written). */
async function reserveFirstSend(
    app: NadiApp,
    actor: User,
    send: FirstSend,
): Promise<ConversationId> {
    try {
        const conversation = await app.harness.createConversation(
            {
                ownership: { kind: "ownerless" },
                init: async (tx, id) => {
                    app.requireSee(currentOwner(app, actor), send.source);
                    const catalogue = await tx.doc(SessionsDoc);
                    const anchor = Number(send.source);
                    const existing =
                        previousStart(catalogue.items, send.key, anchor, send.samskaraOff)?.id ??
                        reservedSession(catalogue, send);

                    if (existing !== undefined) {
                        throw new AlreadyStarted({ id: existing });
                    }

                    activeAnchor(catalogue.items[String(anchor)]);
                    await assertNoPendingOmPlacementInTx(app, tx, send.source);
                    catalogue.pendingProfileSessions ??= {};
                    catalogue.pendingProfileSessions[send.key] = {
                        id: Number(id),
                        anchor,
                        textHash: send.textHash,
                    };
                },
            },
            context,
        );

        return conversation.id;
    } catch (error) {
        if (error instanceof AlreadyStarted) {
            return error.started.id;
        }

        throw error;
    }
}

/** The catalogue entry, policy and first native input become visible in one commit. */
async function publishFirstSend(
    app: NadiApp,
    user: User,
    send: FirstSend,
    conversation: Conversation,
) {
    const id = conversation.id;

    return app.harness.commit(async (tx) => {
        const actor = currentOwner(app, user);

        app.requireSee(actor, send.source);
        const catalogue = await tx.doc(SessionsDoc);
        const { items } = catalogue;
        const receipt = await publishedReceipt(tx, items, send);

        if (receipt !== undefined) {
            app.requireSee(actor, receipt.id);

            return { receipt, admitted: false };
        }

        if (reservedSession(catalogue, send) !== id) {
            throw new Error("First send lost its reservation.");
        }

        const { spec, cwd, initial } = await prepareFirstSend(
            app,
            tx,
            items[String(send.source)],
            send,
        );
        const { bot, instructions, profileModel } = spec;

        app.spend.check(actor, id);
        await configure(tx, id, {
            ...initial,
            cwd,
            instructions,
            extensions: { add: app.bots.sessionExtensions(bot, true) },
        });

        await saveSpeed(tx, id, interactiveSpeed(app, bot, send.override.speed));

        const now = Date.now();
        const profileSession = await freshProfile(app, tx, id, spec, {
            anchor: Number(send.source),
            requestKey: send.key,
            firstTextHash: send.textHash,
        });
        const picked =
            send.override.model !== undefined || send.override.thinkingLevel !== undefined;

        items[String(id)] = {
            cwd,
            title: bot.name,
            createdAt: now,
            updatedAt: now,
            createdBy: actor.id,
            autoTitle: "seeded",
            profileSession,
            ...(send.samskaraOff ? { samskaraOff: true } : {}),
            ...(picked
                ? { modelSource: "override" as const }
                : profileModel === undefined
                  ? {}
                  : { modelSource: "file" as const }),
        };
        delete catalogue.pendingProfileSessions![send.key];
        await app.botMail.resetRelay(tx, bot.id);
        const sender = currentOwner(app, actor);

        app.requireSee(sender, send.source);
        const submissionId = await app.commands.admitOwnerBotInput(tx, conversation, {
            type: "input",
            content: app.commands.messageText(sender, send.text),
            whenBusy: "followUp",
            requestId: send.requestId,
        });

        return {
            receipt: { id, submissionId, requestId: send.requestId },
            admitted: true,
            fallback: computerFallbackNotice(bot, cwd),
        };
    }, context);
}

export async function submitProfileSession(
    app: NadiApp,
    user: User,
    source: ConversationId,
    body: {
        attempt?: unknown;
        text?: unknown;
        samskaraOff?: unknown;
        model?: unknown;
        thinkingLevel?: unknown;
        speed?: unknown;
    },
): Promise<Receipt> {
    const actor = currentOwner(app, user);
    const send = firstSend(
        source,
        actor,
        body.attempt,
        body.text,
        checkedSamskaraOff(body.samskaraOff),
        checkedDraftModel(body),
    );
    const found = await app.harness.commit(async (tx) => {
        app.requireSee(currentOwner(app, actor), source);
        const catalogue = await tx.doc(SessionsDoc);
        const receipt = await publishedReceipt(tx, catalogue.items, send);

        if (receipt !== undefined) {
            app.requireSee(currentOwner(app, actor), receipt.id);

            return { receipt };
        }

        const id = reservedSession(catalogue, send);

        if (id === undefined) {
            await assertNoPendingOmPlacementInTx(app, tx, source);
            await prepareFirstSend(app, tx, catalogue.items[String(source)], send);
        }

        return { id };
    }, context);

    if (found.receipt !== undefined) {
        return found.receipt;
    }

    const id = found.id ?? (await reserveFirstSend(app, actor, send));
    // Only this path can resolve the handle while it is outside the catalogue.
    const conversation = await app.harness.conversation(id, context);

    if (conversation === undefined) {
        throw new Error("First send reservation has no conversation.");
    }

    const published = await publishFirstSend(app, actor, send, conversation);
    const { receipt } = published;

    if (published.admitted) {
        if (published.fallback !== undefined) {
            app.ownerNotice("warning", published.fallback);
        }

        const submission = await app.harness.submission(receipt.submissionId, context);

        if (submission === undefined) {
            throw new Error("No handle for the committed first send.");
        }

        app.commands.reportUnanswered(id, submission.wait(context));
    }

    return receipt;
}

/** Room identity points to the live profile, not to another conversation's history. Includes the main bot. */
export function groupRoomProfile(items: Readonly<Record<string, SessionMeta>>, botId: string) {
    for (const [id, meta] of Object.entries(items)) {
        if (meta.bot?.id === botId && meta.archived !== true) {
            return { id: Number(id) as ConversationId, bot: meta.bot };
        }
    }

    return undefined;
}
