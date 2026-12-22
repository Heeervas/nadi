import type { ConversationId } from "@earendil-works/pi-durable";
import type { DelegatedChat, Receipt } from "./delegation-provenance.ts";

export type DisplayReceipt = Pick<
    Receipt,
    | "source"
    | "route"
    | "group"
    | "submission"
    | "queued"
    | "outcome"
    | "delivery"
    | "stoppedBy"
    | "selectionRefusal"
    | "startedAt"
    | "settledAt"
    | "deadline"
>;

type DisplayCandidate = { source: number; tier: number; at: number; order: number };

/** What the owner's receipt says. Only an answer that reached whoever asked counts as Returned. */
export function receiptState(item: DisplayReceipt): string {
    if (item.stoppedBy !== undefined) {
        return "Stopped";
    }

    if (item.delivery === "held") {
        return "Held";
    }

    if (item.outcome === undefined) {
        return item.submission === undefined || item.queued === true ? "Queued" : "Running";
    }

    if (item.outcome === "Completed") {
        return item.delivery === "placed" ? "Returned" : "Running";
    }

    return item.outcome;
}

/** Refused before it ran: no work to show. A queued task the owner stopped was not refused. */
export function isRefusedReceipt(item: DisplayReceipt): boolean {
    return (
        item.selectionRefusal !== undefined ||
        (item.outcome === "Not admitted" && item.stoppedBy === undefined)
    );
}

function displayCandidate(
    item: DisplayReceipt,
    order: number,
    admissionMs: number,
): { target: string; candidate: DisplayCandidate } | undefined {
    if (
        isRefusedReceipt(item) ||
        item.group !== undefined ||
        item.submission === undefined ||
        item.queued === true
    ) {
        return undefined;
    }

    const source = Number(item.source);
    const target = Number(item.route.target);

    if (source === target) {
        return undefined;
    }

    const state = receiptState(item);

    if (state === "Queued") {
        return undefined;
    }

    const tier = state === "Running" ? 0 : 1;
    const at = item.settledAt ?? item.startedAt ?? item.deadline - admissionMs;

    return { target: String(target), candidate: { source, tier, at, order } };
}

/** Precompute ordered display-parent candidates per target: running first, then newest admitted. */
export function indexDisplaySources(
    receipts: Readonly<Record<string, DisplayReceipt>>,
    admissionMs: number,
): ReadonlyMap<string, readonly number[]> {
    const grouped = new Map<string, DisplayCandidate[]>();
    let order = 0;

    for (const item of Object.values(receipts)) {
        const entry = displayCandidate(item, order++, admissionMs);

        if (entry === undefined) {
            continue;
        }

        const list = grouped.get(entry.target);

        if (list === undefined) {
            grouped.set(entry.target, [entry.candidate]);
        } else {
            list.push(entry.candidate);
        }
    }

    const ordered = new Map<string, readonly number[]>();

    for (const [target, list] of grouped) {
        list.sort((a, b) => a.tier - b.tier || b.at - a.at || b.order - a.order);
        const unique: number[] = [];

        for (const { source } of list) {
            if (!unique.includes(source)) {
                unique.push(source);
            }
        }

        ordered.set(target, unique);
    }

    return ordered;
}

function firstDisplaySource(
    id: number,
    displaySources: ReadonlyMap<string, readonly number[]>,
    chats: Readonly<Record<string, DelegatedChat>>,
    isEligible: (source: number) => boolean,
): number | undefined {
    const origin = chats[String(id)]?.source;

    if (origin === undefined) {
        return undefined;
    }

    const candidates = displaySources.get(String(id));

    if (candidates !== undefined) {
        for (const source of candidates) {
            if (isEligible(source)) {
                return source;
            }
        }
    }

    return isEligible(origin) ? origin : undefined;
}

function createsDisplayCycle(
    id: number,
    candidate: number,
    displaySources: ReadonlyMap<string, readonly number[]>,
    chats: Readonly<Record<string, DelegatedChat>>,
    isEligible: (source: number) => boolean,
): boolean {
    const seen = new Set<number>([id]);
    let at: number | undefined = candidate;

    while (at !== undefined) {
        if (seen.has(at)) {
            return true;
        }

        seen.add(at);
        at = firstDisplaySource(at, displaySources, chats, isEligible);
    }

    return false;
}

/**
 * Presentation-only parent for a delegated chat: prefers the latest admitted running caller, then the latest
 * admitted settled caller, falling back to the creating chat (`chats`). Never changes spend or origin.
 */
export function resolveDisplaySource(
    target: number,
    displaySources: ReadonlyMap<string, readonly number[]>,
    chats: Readonly<Record<string, DelegatedChat>>,
    isEligible: (source: number) => boolean,
): number | undefined {
    const candidates = displaySources.get(String(target));

    if (candidates !== undefined) {
        for (const source of candidates) {
            if (
                isEligible(source) &&
                !createsDisplayCycle(target, source, displaySources, chats, isEligible)
            ) {
                return source;
            }
        }
    }

    return chats[String(target)]?.source;
}

/** Origin label relative to the calling chat for `bot_delegate list` rows. */
export function originLabel(origin: ConversationId | undefined, caller: ConversationId): string {
    if (origin === undefined) {
        return "";
    }

    return origin === caller ? " · created from this chat" : " · created from another chat";
}

function addGrouped<K, V>(map: Map<K, V[]>, key: K, value: V): void {
    const list = map.get(key);

    if (list === undefined) {
        map.set(key, [value]);
    } else {
        list.push(value);
    }
}

function alignDisplayParents(
    byId: ReadonlyMap<number, { delegatedFrom?: { id: number } }>,
    receiptsBySource: ReadonlyMap<number, readonly { target: number }[]>,
    parentByTarget: Map<number, number>,
): void {
    for (const target of parentByTarget.keys()) {
        const projected = byId.get(target)?.delegatedFrom?.id;

        if (projected === undefined || projected === target || !byId.has(projected)) {
            continue;
        }

        if (receiptsBySource.get(projected)?.some((receipt) => receipt.target === target)) {
            parentByTarget.set(target, projected);
        }
    }
}

/** Index visible lineage receipts and resolve each target's parent, preferring projected `delegatedFrom`. */
export function indexLineageReceipts<
    R extends { id: string; source: number; target: number; parent?: string; groupId?: string },
>(
    receipts: readonly R[],
    options: {
        ownerView: boolean;
        groupId: string | undefined;
        byId: ReadonlyMap<number, { delegatedFrom?: { id: number } }>;
        validLink: (receipt: R) => boolean;
    },
): {
    receiptsBySource: Map<number, R[]>;
    receiptsByParent: Map<string, R[]>;
    parentByTarget: Map<number, number>;
    receiptById: Map<string, R>;
} {
    const receiptsBySource = new Map<number, R[]>();
    const receiptsByParent = new Map<string, R[]>();
    const parentByTarget = new Map<number, number>();
    const receiptById = new Map<string, R>();

    if (!options.ownerView) {
        return { receiptsBySource, receiptsByParent, parentByTarget, receiptById };
    }

    for (const receipt of receipts) {
        if (
            !options.validLink(receipt) ||
            (options.groupId !== undefined && receipt.groupId !== options.groupId)
        ) {
            continue;
        }

        receiptById.set(receipt.id, receipt);
        addGrouped(receiptsBySource, receipt.source, receipt);

        if (receipt.parent !== undefined) {
            addGrouped(receiptsByParent, receipt.parent, receipt);
        }

        if (!parentByTarget.has(receipt.target)) {
            parentByTarget.set(receipt.target, receipt.source);
        }
    }

    if (options.groupId === undefined) {
        alignDisplayParents(options.byId, receiptsBySource, parentByTarget);
    }

    return { receiptsBySource, receiptsByParent, parentByTarget, receiptById };
}
