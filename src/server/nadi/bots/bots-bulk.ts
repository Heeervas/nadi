/**
 * Settings → Bots (`/api/bots/settings`): read the bots' common settings, and change the same setting on several bots
 * with one Save. Every write goes through that setting's existing owner, bot after bot: not one transaction, and one
 * bot's failure never stops the others. The route checks the unscoped owner; each bot is checked here again.
 */
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationId, ModelRef } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { modelInfo } from "../../models/providers/models.ts";
import type { RequestSpeed } from "../../models/providers/request-speed.ts";
import type { User } from "../../runtime/config.ts";
import { describe, HttpError } from "../../runtime/errors.ts";
import { BotPoliciesDoc, RequestSpeedDoc } from "../../storage/docs.ts";
import { readAgentFileForEdit, readAgentMemorySetting } from "../agent-files/agent-file-edit.ts";
import { storedDelegates } from "../tools/tool-policy.ts";
import type { BotProfile } from "./bots.ts";
import { parseProfileModel } from "./profile-model.ts";

export type BulkField = "model" | "thinking" | "speed" | "proactivity" | "samskara" | "delegates";
/** A model as agent files write it: `provider/modelId`. */
export type ModelSpec = string;
/** Where the model comes from: the file (`nadi:` key, shared top-level key, linked key), the default, or the chat (Om). */
export type ModelSource = "nadi" | "shared" | "linked" | "inherit" | "chat";
/** The main chat's own pick; `file` when it follows the agent file, `override` when picked in the chat. */
export type ChatModel = {
    model: ModelSpec | null;
    thinking: string | null;
    source: "file" | "override";
};
/** The owner's stored shape (`BotProfile.proactivity`); `{}` when never set. */
export type StoredProactivity = Partial<NonNullable<BotProfile["proactivity"]>>;
/** `names` lists the recipients only for `selected`. */
export type Delegates = { mode: "all" | "nobody" | "selected"; names: string[] };

export type BotSettingsRow = {
    /** The bot's main chat (anchor) conversation id. */
    id: number;
    main: boolean;
    model: { value: ModelSpec | null; effective: ModelSpec | null; source: ModelSource };
    thinking: { value: string | null; levels: string[] };
    chat: ChatModel;
    /** Om: its main chat's speed. Others: the speed new chats start with; null follows the default. */
    speed: RequestSpeed | null;
    proactivity: StoredProactivity;
    samskara: boolean;
    delegates: Delegates;
    /** Fields this bot cannot take, with the reason. */
    locked: Partial<Record<BulkField, string>>;
};

export type BotSettingsList = { samskaraOptOut: true; bots: BotSettingsRow[] };

/** Omitted keeps a field; null goes back to the default (model, thinking, speed — Om refuses those; proactivity allows it). */
export type BotSettingsPatch = {
    model?: ModelSpec | null;
    thinking?: string | null;
    speed?: RequestSpeed | null;
    proactivity?: {
        pulse?: boolean;
        trust?: string;
        model?: ModelSpec | null;
        thinking?: ModelThinkingLevel | null;
        speed?: RequestSpeed | null;
    };
    samskara?: boolean;
    /** A list is Selected (names, as Edit bot saves them); `[]` is Nobody. */
    delegates?: "all" | "nobody" | string[];
};

export type BotSettingsRequest = { changes: { id: number; patch: BotSettingsPatch }[] };

/** Model and Thinking: the file's value (Om: its chat's) and the main chat's pick. */
export type ModelValue = { value: string | null; chat: ChatModel };

type Outcome<F extends BulkField, V> = {
    id: number;
    field: F;
    /** About the value: `unchanged` when it already was the one asked (and Model's main chat already matched). */
    status: "applied" | "unchanged" | "failed";
    before?: V;
    after?: V;
    reason?: string;
};

/** `chat`: the main chat `followed` the file, `kept` its own model (Thinking only), or `failed` (see `reason`). Not for Om. */
export type ModelOutcome = Outcome<"model" | "thinking", ModelValue> & {
    chat?: "followed" | "kept" | "failed";
};

export type BotSettingsOutcome =
    | ModelOutcome
    | Outcome<"speed", RequestSpeed | null>
    | Outcome<"proactivity", StoredProactivity>
    | Outcome<"samskara", boolean>
    | Outcome<"delegates", Delegates>;

/** What a patch may change. Each owner checks its value; delegates here only by shape (the policy owner checks names). */
const FIELDS = new Set(["model", "thinking", "speed", "proactivity", "samskara", "delegates"]);
const MODEL_FIELDS = ["model", "thinking"] as const;
const OM_NO_DEFAULT =
    "Om's model, thinking and speed live in its chat: pick a value, not the default.";

/** One bot of a request, with who asks. */
type Target = { app: NadiApp; user: User; id: ConversationId; bot: BotProfile };

type ModelSettings = Pick<
    Awaited<ReturnType<NadiApp["bots"]["modelSettings"]>>,
    "model" | "thinkingLevel" | "source" | "file"
>;

function specOf(ref: ModelRef | undefined): ModelSpec | null {
    return ref === undefined ? null : `${ref.provider}/${ref.modelId}`;
}

function has(patch: BotSettingsPatch, key: BulkField): boolean {
    return Object.hasOwn(patch, key);
}

/** The model settings; a bot without an agent file has only its chat's. */
async function modelSettingsOf({ app, user, id, bot }: Target): Promise<ModelSettings> {
    if (bot.file !== undefined) {
        return app.bots.modelSettings(user, id);
    }

    const agent = await app.agentState(id);

    return {
        model: agent?.model,
        thinkingLevel: agent?.thinkingLevel,
        source: app.sessionMeta(id)?.modelSource ?? "override",
        file: undefined,
    };
}

/** The file's value, or the chat's for Om and a bot without a readable file. */
function modelValue(bot: BotProfile, settings: ModelSettings, field: "model" | "thinking") {
    const chat: ChatModel = {
        model: specOf(settings.model),
        thinking: settings.thinkingLevel ?? null,
        source: settings.source,
    };
    const file = bot.main === true ? undefined : settings.file;

    if (file === undefined) {
        return { value: field === "model" ? chat.model : chat.thinking, chat };
    }

    // A literal `model: inherit` follows the default, as an absent pin does.
    return { value: file[field] === "inherit" ? null : file[field], chat };
}

function modelColumn(app: NadiApp, bot: BotProfile, settings: ModelSettings) {
    const { value, chat } = modelValue(bot, settings, "model");
    const file = bot.main === true ? undefined : settings.file;
    const effective = file === undefined ? value : (value ?? specOf(file.inheritedModel));
    let source: ModelSource = "chat";

    if (file !== undefined) {
        source = value === null ? "inherit" : file.fileKeys.model;
    }

    const levels = effective === null ? undefined : modelInfo(app.models, effective);

    return {
        model: { value, effective, source },
        thinking: {
            value: modelValue(bot, settings, "thinking").value,
            levels: levels?.thinkingLevels ?? [],
        },
        chat,
    };
}

function lockedOf(bot: BotProfile, settings: ModelSettings): BotSettingsRow["locked"] {
    if (bot.main !== true && bot.file === undefined) {
        const why = "This bot has no agent file: its model lives in its chat.";

        return { model: why, thinking: why };
    }

    if (bot.main !== true && settings.file === undefined) {
        const why = "The agent file cannot be read.";

        return { model: why, thinking: why, speed: why, samskara: why, delegates: why };
    }

    return {};
}

function samskaraOf(bot: BotProfile): boolean {
    const setting = bot.file === undefined ? undefined : readAgentMemorySetting(bot.file);

    return setting?.memoryInjection ?? bot.memoryInjection !== false;
}

async function delegatesOf(app: NadiApp, bot: BotProfile): Promise<Delegates> {
    const policies = await app.harness.snapshot(BotPoliciesDoc, context);
    const list = app.bots.delegatesOf(bot, storedDelegates(bot, policies?.bots[bot.id]));

    if (list === "all") {
        return { mode: "all", names: [] };
    }

    if (list === undefined || list.length === 0) {
        return { mode: "nobody", names: [] };
    }

    return { mode: "selected", names: [...list] };
}

function delegatesWanted(delegates: NonNullable<BotSettingsPatch["delegates"]>): Delegates {
    if (!Array.isArray(delegates)) {
        return { mode: delegates, names: [] };
    }

    return { mode: delegates.length === 0 ? "nobody" : "selected", names: delegates };
}

const sameDelegates = (was: Delegates, wanted: Delegates) => {
    const names = new Set(wanted.names);

    return (
        was.mode === wanted.mode &&
        was.names.length === names.size &&
        was.names.every((name) => names.has(name))
    );
};

async function speedOf(app: NadiApp, id: ConversationId, bot: BotProfile) {
    if (bot.main !== true) {
        return bot.defaultSpeed ?? null;
    }

    return (await app.harness.snapshot(RequestSpeedDoc, id, context))?.speed ?? "normal";
}

/** Every active bot the user can see, with the settings Settings → Bots shows. */
export async function listBotSettings(app: NadiApp, user: User): Promise<BotSettingsList> {
    const bots: BotSettingsRow[] = [];

    for (const { conversationId: id, bot } of app.bots.list()) {
        if (bot.fileClaimReleased === true || !app.canSee(user, id)) {
            continue;
        }

        const settings = await modelSettingsOf({ app, user, id, bot });

        bots.push({
            id: Number(id),
            main: bot.main === true,
            ...modelColumn(app, bot, settings),
            speed: await speedOf(app, id, bot),
            proactivity: { ...bot.proactivity },
            samskara: samskaraOf(bot),
            delegates: await delegatesOf(app, bot),
            locked: lockedOf(bot, settings),
        });
    }

    return { samskaraOptOut: true, bots };
}

/** The whole request is checked before any write: a malformed one changes nothing. */
function checkedChanges(body: unknown): { id: ConversationId; patch: BotSettingsPatch }[] {
    const changes = (body as { changes?: unknown } | null)?.changes;

    if (!Array.isArray(changes)) {
        throw new HttpError(400, "Send {changes: [{id, patch}]}.");
    }

    return changes.map((change: { id?: unknown; patch?: unknown } | null) => {
        const id = Number(change?.id);
        const patch = change?.patch;

        if (!Number.isInteger(id) || id < 0 || typeof patch !== "object" || patch === null) {
            throw new HttpError(400, "Each change needs a bot id and a patch.");
        }

        for (const key of Object.keys(patch)) {
            if (!FIELDS.has(key)) {
                throw new HttpError(400, `Unknown setting ${key}.`);
            }
        }

        const { delegates } = patch as BotSettingsPatch;

        const list =
            Array.isArray(delegates) && delegates.every((name) => typeof name === "string");

        if (delegates !== undefined && delegates !== "all" && delegates !== "nobody" && !list) {
            throw new HttpError(400, "delegates must be all, nobody or a list of bot names.");
        }

        return { id: id as unknown as ConversationId, patch: patch as BotSettingsPatch };
    });
}

function failed(id: ConversationId, field: BulkField, error: unknown, before?: unknown) {
    return {
        id: Number(id),
        field,
        status: "failed",
        ...(before === undefined ? {} : { before }),
        reason: error instanceof HttpError ? error.message : describe(error),
    } as BotSettingsOutcome;
}

function done(
    id: ConversationId,
    field: BulkField,
    before: unknown,
    after: unknown,
    extra: { chat?: ModelOutcome["chat"]; reason?: string } = {},
) {
    const status = JSON.stringify(before) === JSON.stringify(after) ? "unchanged" : "applied";

    return { id: Number(id), field, status, before, after, ...extra } as BotSettingsOutcome;
}

/** Read the value, write through the owner, read it again; a failure keeps the value read before. */
async function step<V>(
    id: ConversationId,
    field: BulkField,
    read: () => V | Promise<V>,
    write: (before: V) => Promise<unknown> | undefined,
): Promise<BotSettingsOutcome> {
    let before: V | undefined;

    try {
        before = await read();
        await write(before);

        return done(id, field, before, await read());
    } catch (error) {
        return failed(id, field, error, before);
    }
}

/** An active bot the user can see. */
function activeBot(app: NadiApp, user: User, id: ConversationId): BotProfile {
    app.requireSee(user, id);
    const meta = app.sessionMeta(id);

    if (meta?.bot === undefined || meta.archived === true || meta.bot.fileClaimReleased === true) {
        throw new HttpError(404, "No active bot here.");
    }

    return meta.bot;
}

/** After the file: Model moves the main chat to the file; Thinking alone keeps a model picked in the chat. */
async function followMainChat(
    { app, user, id }: Target,
    patch: BotSettingsPatch,
    source: ChatModel["source"],
): Promise<{ chat: NonNullable<ModelOutcome["chat"]>; reason?: string }> {
    try {
        if (has(patch, "model") || source === "file") {
            await app.bots.followFileModel(user, id);

            return { chat: "followed" };
        }

        // Back to the default thinking leaves the chat's own pick as it is.
        if (typeof patch.thinking === "string") {
            const thinkingLevel = patch.thinking;

            await app.commands.configure(id, user, { thinkingLevel }, { rememberModel: false });
        }

        return { chat: "kept" };
    } catch (error) {
        return {
            chat: "failed",
            reason: error instanceof HttpError ? error.message : describe(error),
        };
    }
}

/**
 * Model and Thinking together. A file bot: one file write (the owner checks the pair), then its main chat. Om: one
 * `configure` of its main chat that leaves the global last pick alone.
 */
async function writeModel(target: Target, patch: BotSettingsPatch, before: ModelSettings) {
    const { app, user, id, bot } = target;

    if (bot.main === true) {
        if (patch.model === null || patch.thinking === null) {
            throw new HttpError(400, OM_NO_DEFAULT);
        }

        const { model } = parseProfileModel(
            patch.model === undefined ? {} : { model: patch.model },
        );
        const thinking = patch.thinking === undefined ? {} : { thinkingLevel: patch.thinking };

        await app.commands.configure(id, user, { model, ...thinking }, { rememberModel: false });

        return {};
    }

    const file = before.file;

    if (file === undefined) {
        throw new HttpError(409, "This bot has no readable agent file.");
    }

    const wanted = MODEL_FIELDS.filter(
        (field) => has(patch, field) && patch[field] !== file[field],
    );

    if (wanted.length > 0) {
        await app.bots.saveModelDefaults(user, id, {
            revision: file.revision,
            ...Object.fromEntries(wanted.map((field) => [field, patch[field]])),
        });
    }

    return followMainChat(target, patch, before.source);
}

async function saveModel(target: Target, patch: BotSettingsPatch) {
    const { id, bot } = target;
    const fields = MODEL_FIELDS.filter((field) => has(patch, field));
    let before: ModelSettings | undefined;

    try {
        before = await modelSettingsOf(target);
        const chat = await writeModel(target, patch, before);
        const after = await modelSettingsOf(target);

        return fields.map((field) =>
            done(id, field, modelValue(bot, before!, field), modelValue(bot, after, field), chat),
        );
    } catch (error) {
        return fields.map((field) =>
            failed(id, field, error, before && modelValue(bot, before, field)),
        );
    }
}

async function writeSpeed({ app, user, id, bot }: Target, speed: RequestSpeed | null) {
    if (bot.main !== true) {
        return app.bots.saveProfileSpeed(user, id, speed);
    }

    if (speed === null) {
        throw new HttpError(400, OM_NO_DEFAULT);
    }

    return app.commands.configure(id, user, { speed }, { rememberModel: false });
}

/** The agent file's revision as it is now: one bot's successive file writes each read it again. */
function fileRevision(bot: BotProfile) {
    return bot.file === undefined ? {} : { revision: readAgentFileForEdit(bot.file).revision };
}

/** One bot in a fixed order: Model + Thinking and the main chat, speed, proactivity, Samskara, delegates. */
async function saveBot(
    app: NadiApp,
    user: User,
    id: ConversationId,
    patch: BotSettingsPatch,
): Promise<BotSettingsOutcome[]> {
    const bot = activeBot(app, user, id);
    const target = { app, user, id, bot };
    const current = () => activeBot(app, user, id);
    const { speed, proactivity, samskara, delegates } = patch;
    const outcomes: BotSettingsOutcome[] = [];

    // Not driving the main chat (Take turns) refuses the whole bot before anything is written.
    if (
        has(patch, "model") ||
        has(patch, "thinking") ||
        (bot.main === true && has(patch, "speed"))
    ) {
        await app.requireDriver(id, user);
    }

    if (has(patch, "model") || has(patch, "thinking")) {
        outcomes.push(...(await saveModel(target, patch)));
    }

    if (speed !== undefined) {
        outcomes.push(
            await step(
                id,
                "speed",
                () => speedOf(app, id, current()),
                () => writeSpeed(target, speed),
            ),
        );
    }

    if (proactivity !== undefined) {
        const read = () => ({ ...current().proactivity });

        outcomes.push(
            await step(id, "proactivity", read, () =>
                app.attention.botProactivity(user, id, proactivity),
            ),
        );
    }

    if (samskara !== undefined) {
        const write = (was: boolean) =>
            was === samskara
                ? undefined
                : app.bots.update(user, id, {
                      memoryInjection: samskara,
                      fileRevision: fileRevision(bot).revision,
                  });

        outcomes.push(await step(id, "samskara", () => samskaraOf(current()), write));
    }

    if (delegates !== undefined) {
        // The policy owner checks and stores the names; the same mode and set of names is not written again.
        const wanted = delegatesWanted(delegates);
        const write = (was: Delegates) =>
            sameDelegates(was, wanted)
                ? undefined
                : app.toolPolicies.save(user, id, {
                      delegates: wanted.mode === "all" ? "all" : wanted.names,
                      ...fileRevision(bot),
                  });

        outcomes.push(await step(id, "delegates", () => delegatesOf(app, current()), write));
    }

    return outcomes;
}

/** Apply each bot's patch through the settings' own owners; the outcome of every field of every bot. */
export async function saveBotSettings(
    app: NadiApp,
    user: User,
    body: unknown,
): Promise<{ outcomes: BotSettingsOutcome[] }> {
    const outcomes: BotSettingsOutcome[] = [];

    for (const { id, patch } of checkedChanges(body)) {
        try {
            outcomes.push(...(await saveBot(app, user, id, patch)));
        } catch (error) {
            // Nothing of this bot was written (not visible, not active, not driving); the others go on.
            outcomes.push(
                ...Object.keys(patch).map((field) => failed(id, field as BulkField, error)),
            );
        }
    }

    return { outcomes };
}
