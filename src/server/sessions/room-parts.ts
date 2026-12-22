/**
 * The parts of a room's view (`room.ts`): which documents each shows, so an update looks again only at what changed, and
 * what tabs get of each document.
 */
import type { ConversationView, LiveState } from "@earendil-works/pi-durable";
import {
    type ArtifactMeta,
    ArtifactsDoc,
    AuthorsDoc,
    DecisionsDoc,
    type Goal,
    GoalDoc,
    HeldDoc,
    type HeldMessage,
    PinsDoc,
    type PrWatch,
    ReactionsDoc,
    RequestSpeedDoc,
    type Schedule,
    ScheduleDoc,
    SubagentsDoc,
    TurnsDoc,
    WatchDoc,
} from "../storage/docs.ts";
import { skipView } from "../triggers/schedule-skip.ts";
import { ownerDeliveryView } from "../triggers/routine-delivery.ts";
import { describeRepeat } from "../runtime/when.ts";
import type { Client } from "./room.ts";
import type { ClientEntry } from "./records/projection.ts";
import { fingerprint, prefixKey } from "../../../web/text-hash.js";

/**
 * How much of a waiting message the queue gets: its row shows one line. A long paste or a batch of subagents' reports
 * can be megabytes, which every open tab would download each time the queue changes.
 */
const QUEUED_TEXT = 500;

/** The view's fields that an update leaves out when the tab already has them, in the order they are sent. */
export type ViewField =
    | "inbox"
    | "artifacts"
    | "delegations"
    | "subagents"
    | "subagentsHeld"
    | "preloadedSkills"
    | "authors"
    | "reactions"
    | "pins"
    | "turns"
    | "decisions"
    | "schedules"
    | "scratches"
    | "held"
    | "branch"
    | "goal"
    | "watch";
/** What `Room.schedule` may name as changed. `live` is what every update carries anyway: the run, entries, and stats. */
export type ViewPart = ViewField | "agent" | "live";
/** The parts an update looks at again: those named since the last one, or all of them. */
export type Dirty = ReadonlySet<ViewPart> | "all";
/** One field for one person. `from`: the document it is made of alone, the same for everyone; made again when replaced. */
export type FieldSource = { from?: object; view: () => unknown };
/** The parts each document shows in. One not named here (`pi.agent`, say) may show anywhere. */
const DOC_PARTS = new Map<string, readonly ViewPart[]>([
    ["pi.live", ["live"]],
    ["pi.usage", ["live"]],
    ["pi.provider", ["live"]],
    ["pi.inbox", ["inbox"]],
    [ArtifactsDoc.definition.kind, ["artifacts"]],
    [AuthorsDoc.definition.kind, ["authors"]],
    [ReactionsDoc.definition.kind, ["reactions"]],
    [PinsDoc.definition.kind, ["pins"]],
    [TurnsDoc.definition.kind, ["turns"]],
    [DecisionsDoc.definition.kind, ["decisions"]],
    [ScheduleDoc.definition.kind, ["schedules"]],
    [HeldDoc.definition.kind, ["held"]],
    [GoalDoc.definition.kind, ["goal"]],
    [WatchDoc.definition.kind, ["watch"]],
    [SubagentsDoc.definition.kind, ["subagents", "subagentsHeld"]],
    [RequestSpeedDoc.definition.kind, ["agent"]],
]);

/** What to name to `Room.schedule` when this document changes; nothing, for all of it. */
export const partsOf = (kind: string): readonly ViewPart[] => DOC_PARTS.get(kind) ?? [];

/**
 * What a waiting message says: its own text, which comes first, not the files it mentions (text parts after it) or the
 * images it carries. A message of images alone says how many.
 */
export function queuedText(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }

    if (!Array.isArray(content)) {
        return "";
    }

    const parts = content as ({ type?: unknown; text?: unknown } | null)[];
    const text = parts.find((part) => part?.type === "text" && typeof part.text === "string")
        ?.text as string | undefined;
    const images = parts.filter((part) => part?.type === "image").length;

    // A blank text says nothing: a message of it and images says how many.
    if (text?.trim() || images === 0) {
        return text ?? "";
    }

    return images === 1 ? "1 image" : `${images} images`;
}

/** The start of `text`, at most `QUEUED_TEXT` characters, ending with "…" when it is cut, and never inside a character. */
export function cutQueued(text: string): string {
    if (text.length <= QUEUED_TEXT) {
        return text;
    }

    const end = /[\uD800-\uDBFF]/.test(text[QUEUED_TEXT - 1] ?? "") ? QUEUED_TEXT - 1 : QUEUED_TEXT;

    return `${text.slice(0, end)}…`;
}

/**
 * The subagents a message of reports carries (`extensions/subagents.ts` joins those that arrive together into one), or
 * undefined for any other message. Read from the whole text: the queue gets only its start.
 */
export function reportNames(text: string): string[] | undefined {
    // Only a message that starts with a report is one: a person's own may begin "[subagent " too.
    if (!/^\[subagent \S+ (?:answered|failed)/.test(text)) {
        return undefined;
    }

    return [
        ...new Set(
            [...text.matchAll(/\[subagent (\S+) (?:answered|failed)/g)].map((match) => match[1]!),
        ),
    ];
}

export function scheduleView(schedule: Schedule, isOwner: boolean) {
    const {
        id,
        text,
        next,
        every,
        by,
        runs,
        admissionError,
        gate,
        gateLog,
        script,
        runIn,
        perRun,
        ended,
    } = schedule;

    return {
        id,
        text,
        next,
        runs,
        ...(every === undefined ? {} : { repeat: describeRepeat(every) }),
        ...(by === undefined ? {} : { by }),
        ...skipView(schedule),
        ...(admissionError === undefined ? {} : { admissionError }),
        ...(isOwner && gate !== undefined ? { gate } : {}),
        ...(script === undefined ? {} : { script }),
        ...(ended === undefined ? {} : { ended }),
        ...(isOwner ? ownerDeliveryView({ runIn, perRun }) : {}),
        ...(isOwner && gateLog !== undefined && gateLog.length > 0
            ? { gateLog: [...gateLog].reverse() }
            : {}),
    };
}

export const artifactsView = (artifacts: Record<string, ArtifactMeta>) =>
    Object.entries(artifacts).map(([id, meta]) => ({
        id,
        title: meta.title,
        type: meta.type,
        versions: meta.versions.map((version) => ({
            version: version.version,
            size: version.size,
            createdAt: version.createdAt,
        })),
    }));

/** What a Stop held: each message's start and who wrote it, as the queue shows them. */
export const heldView = (held: readonly HeldMessage[]) =>
    held.map((item) => ({
        key: item.key,
        mode: item.mode,
        ...(item.by === undefined ? {} : { by: item.by }),
        text: cutQueued(queuedText(item.content)),
    }));

export const goalView = (goal: Goal | undefined) =>
    goal === undefined
        ? null
        : {
              command: goal.command,
              by: goal.by,
              status: goal.status,
              tries: goal.tries,
              max: goal.max,
              ...(goal.last === undefined ? {} : { last: goal.last }),
          };

/** The session's PR watch, as its bar shows it. */
export const watchView = (watch: PrWatch | undefined) =>
    watch === undefined
        ? null
        : {
              number: watch.number,
              url: watch.url,
              title: watch.title,
              status: watch.status,
              checks: watch.checks ?? null,
              sent: watch.sent,
              max: watch.max,
              note: watch.note ?? null,
              // A note with no failed looks says why it waits (someone else drives).
              errors: watch.errors,
              by: watch.by,
              // Only the owner's comments count: gh cannot push to the repository.
              ...(watch.unchecked === true ? { unchecked: true } : {}),
          };

/** The parts that differ between two values of Pi Durable's view, whose unchanged documents stay the same objects. */
export function changedParts(
    before: ConversationView["docs"],
    after: ConversationView["docs"],
): ViewPart[] | "all" {
    const works = (docs: ConversationView["docs"]) =>
        (docs["pi.live"] as LiveState | undefined)?.run !== undefined;

    // No update may follow the end of a run: it brings everything.
    if (works(before) !== works(after)) {
        return "all";
    }

    const parts: ViewPart[] = ["live"];

    for (const kind of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (before[kind] === after[kind]) {
            continue;
        }

        const shown = DOC_PARTS.get(kind);

        if (shown === undefined) {
            return "all";
        }

        parts.push(...shown);
    }

    return parts;
}

/**
 * How many entries of the order's start a tab kept (`Client.have`): 0 when it kept nothing this server would send it
 * now. Protocol 7 names their content (`prefixKey`), so they count whichever run of the server sent them, and any edit,
 * compaction, or reused id does not. Protocol 6 names only ids, which mean the same entries in this `build` alone.
 */
function keptCount(
    client: Pick<Client, "have" | "protocol">,
    build: string,
    { order, entries }: { order: readonly number[]; entries: readonly ClientEntry[] },
): number {
    const { have, protocol = 1 } = client;

    if (
        have === undefined ||
        protocol < 6 ||
        have.count <= 0 ||
        have.count > order.length ||
        have.from > have.count
    ) {
        return 0;
    }

    const key =
        protocol >= 7
            ? prefixKey(order, have.from, have.count, (index) => entries[index])
            : have.build === build && fingerprint(order.slice(0, have.count).join(","));

    return key === have.key ? have.count : 0;
}

/**
 * Use what a tab says it kept, once, for its full view: how much of the order's start that is (`keptCount`), its entries
 * from `have.from` on then counting as sent. For protocol 7 the view says which naming `holds`: a tab keeps that alone
 * of what another run of the server sent it.
 */
export function takeKept(
    client: Pick<Client, "have" | "protocol" | "sentEntries">,
    full: boolean,
    build: string,
    projection: { order: readonly number[]; entries: readonly ClientEntry[] },
) {
    const { have, protocol = 1 } = client;
    const count = full ? keptCount(client, build, projection) : 0;

    if (full) {
        client.have = undefined;
    }

    if (have === undefined || count === 0) {
        return { count, holds: {} };
    }

    for (const id of projection.order.slice(have.from, count)) {
        client.sentEntries.add(id);
    }

    return { count, holds: protocol >= 7 ? { kept: { from: have.from, key: have.key } } : {} };
}

/**
 * What it runs with, for one tab. Protocol 7 keeps the instructions an update leaves out: they go with a full view and
 * when they change (null once cleared, as a missing field says "unchanged"). An older tab gets them each time.
 */
export function agentUpdate(
    client: Pick<Client, "protocol" | "sentInstructions">,
    full: boolean,
    info: { instructions?: string },
): object {
    if ((client.protocol ?? 1) < 7) {
        return info;
    }

    const { instructions = null, ...rest } = info;
    const unchanged = !full && client.sentInstructions === instructions;

    client.sentInstructions = instructions;

    return unchanged ? rest : { ...rest, instructions };
}
