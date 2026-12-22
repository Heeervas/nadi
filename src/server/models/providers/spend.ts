/**
 * What Pi costs, and limits on it. A conversation's spend is its `pi.usage` total; a session's is its own and its
 * subagents'. Spend is also counted per person: work goes to whoever asked for it, the person Pi works for there when
 * the work's usage is committed. The owner can limit a session or a person. Past a limit, new messages are refused,
 * and a run that crosses it is stopped; the model request that crossed it still counts.
 */
import { copyJson } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { type ConversationId, UsageDoc, type UsageState } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import type { User } from "../../runtime/config.ts";
import { type Schedule, SessionsDoc, SpendDoc, type SpendState } from "../../storage/docs.ts";
import { describe, HttpError } from "../../runtime/errors.ts";
import { type UsageNumbers, usageCost } from "../../sessions/records/projection.ts";

const context = BACKGROUND_CONTEXT;

/** Spend stored for people a little after it happens: a run commits its usage with every response. */
const COUNT_AFTER_MS = 250;

export const dollars = (amount: number) => `$${amount.toFixed(2)}`;
export const formatTokens = (tokens: number) => `${tokens.toLocaleString("en-US")} token`;

export type ActiveBudgetStatus = {
    kind: "session" | "routine";
    unit: "cost" | "tokens";
    spent: number;
    limit: number;
};

function usageTokens(usage: UsageState | undefined): number {
    let total = 0;

    for (const value of Object.values(usage?.models ?? {}) as (UsageNumbers & {
        totalTokens?: number;
    })[]) {
        const sum =
            (value.input ?? 0) +
            (value.output ?? 0) +
            (value.cacheRead ?? 0) +
            (value.cacheWrite ?? 0);

        total += Math.max(value.totalTokens ?? 0, sum);
    }

    return total;
}

/** Usage added in conversations and not stored yet, until the next count. */
type Owed = {
    /** Cost per conversation and person. */
    costs: Map<ConversationId, Map<string, number>>;
    tokens: Map<ConversationId, number>;
    /** What routines' runs spent in other chats, by the routine's own chat. */
    routines: Map<ConversationId, { cost: number; tokens: number }>;
};

const nothingOwed = (): Owed => ({ costs: new Map(), tokens: new Map(), routines: new Map() });

/** The limit a session reached, as a message names it. */
function limitAmount(reached: { budget?: number; tokenBudget?: number }): string {
    return reached.tokenBudget !== undefined
        ? `${formatTokens(reached.tokenBudget)} spend limit`
        : `${dollars(reached.budget!)} spend limit`;
}

/** Put what is owed into the spend document: each dollar and token once, with the conversation it came from. */
function storeOwed(doc: SpendState, owed: Owed): void {
    for (const [id, payers] of owed.costs) {
        for (const [payer, added] of payers) {
            doc.counted[String(id)] = (doc.counted[String(id)] ?? 0) + added;
            doc.people[payer] = (doc.people[payer] ?? 0) + added;
        }
    }

    // A draft copies what is assigned to it: each map is read back from the draft before it changes.
    doc.tokensCounted ??= {};

    for (const [id, added] of owed.tokens) {
        doc.tokensCounted[String(id)] = (doc.tokensCounted[String(id)] ?? 0) + added;
    }

    doc.routines ??= {};

    for (const [home, added] of owed.routines) {
        const use = doc.routines[String(home)] ?? { cost: 0, tokens: 0 };

        doc.routines[String(home)] = {
            cost: use.cost + added.cost,
            tokens: use.tokens + added.tokens,
        };
    }
}

export type SpendSummary = {
    /** Everything Pi spent on this server; only the owner sees it. */
    total?: number;
    sessions: { id: number; title: string; spent: number; budget?: number }[];
    /** Everyone for the owner; others see themselves. */
    people: { id: string; name: string; spent: number; budget?: number }[];
    /** Every model's responses on this server (`provider/modelId`), most spent first; only the owner sees them. */
    models?: { model: string; spent: number; input: number; output: number }[];
};

/** Totals in the same insertion order as #costs, including floating-point rounding at a budget boundary. */
class CostTotals {
    readonly #groups = new Map<
        ConversationId,
        { total: number; costs: Map<ConversationId, number> }
    >();

    set(group: ConversationId, id: ConversationId, cost: number): void {
        let bucket = this.#groups.get(group);

        if (bucket === undefined) {
            bucket = { total: 0, costs: new Map() };
            this.#groups.set(group, bucket);
        }

        const previous = bucket.costs.get(id);

        if (previous === cost) {
            return;
        }

        bucket.costs.set(id, cost);

        if (previous === undefined) {
            bucket.total += cost;
        } else {
            // Re-sum only this family in insertion order for exact floating-point parity with a full scan.
            bucket.total = 0;

            for (const value of bucket.costs.values()) {
                bucket.total += value;
            }
        }
    }

    get(group: ConversationId): number {
        return this.#groups.get(group)?.total ?? 0;
    }

    clear(): void {
        this.#groups.clear();
    }
}

export class Spend {
    readonly #app: NadiApp;
    /** Each conversation's spend so far. */
    readonly #costs = new Map<ConversationId, number>();
    readonly #sessionCosts = new CostTotals();
    readonly #teamCosts = new CostTotals();
    /** Each conversation's total model tokens so far. */
    readonly #tokens = new Map<ConversationId, number>();
    /** Each conversation's model responses, by model, as `pi.usage` has them. */
    readonly #models = new Map<ConversationId, UsageState["models"]>();
    /** Spend added but not stored yet. */
    #owed = nothingOwed();
    /** What each routine's runs spent in other chats than its own, by the routine's own chat (`SpendDoc.routines`). */
    readonly #routineUse = new Map<ConversationId, { cost: number; tokens: number }>();
    /** The schedule each task belongs to, and the chat it is in: a routine's runs are found by their task. */
    readonly #scheduleTasks = new Map<
        string,
        { home: ConversationId; id: string; program?: boolean }
    >();
    /** What `SpendDoc` says each person spent, as of the last count. */
    #people: Record<string, number> = {};
    /** Runs being stopped for a limit, until they end: each is stopped, and announced, once. */
    readonly #stopping = new Set<ConversationId>();
    #timer: NodeJS.Timeout | undefined;
    /** Told when the owner changes a limit: work held back by one may go now. */
    readonly #limits = new Set<() => void>();

    constructor(app: NadiApp) {
        this.#app = app;
    }

    /**
     * Start from what is stored: every conversation's spend, then count what a crash left uncounted. That goes to whoever
     * Pi works for there now, as whom it was for is not stored.
     */
    async load(ids: readonly ConversationId[]): Promise<void> {
        const harness = this.#app.harness;

        for (const id of ids) {
            const usage = await harness.snapshot(UsageDoc, id, context);

            this.#setCost(id, usageCost(usage));
            this.#tokens.set(id, usageTokens(usage));
            this.#models.set(id, usage?.models ?? {});
        }

        const firstUpgrade = await this.#startCounting();

        const stored = await harness.snapshot(SpendDoc, context);

        this.#people = { ...stored?.people };

        for (const [home, use] of Object.entries(stored?.routines ?? {})) {
            this.#routineUse.set(Number(home) as unknown as ConversationId, { ...use });
        }

        for (const id of ids) {
            this.#oweUncounted(id, stored, !firstUpgrade);
        }

        await this.#count();
        // The totals as stored now, then a limit they are past stops its run, though nothing was owed (Pi Pocket
        // `d6a03b8`): `#count` returns early then, and the people's totals arrive through `countedChanged`.
        const counted = await harness.snapshot(SpendDoc, context);

        this.#people = { ...counted?.people };
        this.#stopOverLimit();
    }

    /**
     * The first starts that count spend per person and tokens: what ran before is nobody's, and no routine's. Returns
     * whether this is the first start to count tokens: every routine's count begins then, so nothing a crash left
     * uncounted before is charged to one.
     */
    async #startCounting(): Promise<boolean> {
        const harness = this.#app.harness;

        if ((await harness.snapshot(SpendDoc, context)) === undefined) {
            // What was spent before is nobody's, rather than all of it going to whoever wrote last in each conversation.
            await harness.commit(async (tx) => {
                const doc = await tx.doc(SpendDoc);

                for (const [id, cost] of this.#costs) {
                    doc.counted[String(id)] = cost;
                }
            }, context);
        }

        if ((await harness.snapshot(SpendDoc, context))?.tokensCounted !== undefined) {
            return false;
        }

        await harness.commit(async (tx) => {
            const doc = await tx.doc(SpendDoc);

            doc.tokensCounted = {};

            for (const [id, tokens] of this.#tokens) {
                doc.tokensCounted[String(id)] = tokens;
            }
        }, context);

        return true;
    }

    /** Add new usage in a conversation to its payer and its routine, to be stored with the next count. */
    #oweUsage(id: ConversationId, cost: number, tokens: number, toRoutine = true): boolean {
        if (cost > 0) {
            this.#owe(id, this.payer(id), cost);
        }

        if (tokens > 0) {
            this.#oweTokens(id, tokens);
        }

        return toRoutine && this.#chargeRoutineOf(id, cost, tokens);
    }

    /** What a conversation spent that the stored counts miss, as after a crash: owed to its payer and its routine. */
    #oweUncounted(id: ConversationId, stored: SpendState | undefined, toRoutine: boolean): void {
        const cost = (this.#costs.get(id) ?? 0) - (stored?.counted[String(id)] ?? 0);
        const tokens = (this.#tokens.get(id) ?? 0) - (stored?.tokensCounted?.[String(id)] ?? 0);

        this.#oweUsage(id, cost, tokens, toRoutine);
    }

    /** Add spend in a conversation to a person, to be stored with the next count. */
    #owe(id: ConversationId, payer: string, added: number): void {
        const owed = this.#owed.costs.get(id) ?? new Map<string, number>();

        owed.set(payer, (owed.get(payer) ?? 0) + added);
        this.#owed.costs.set(id, owed);
    }

    #oweTokens(id: ConversationId, added: number): void {
        this.#owed.tokens.set(id, (this.#owed.tokens.get(id) ?? 0) + added);
    }

    #oweRoutine(home: ConversationId, cost: number, tokens: number): void {
        const owed = this.#owed.routines.get(home) ?? { cost: 0, tokens: 0 };

        this.#owed.routines.set(home, { cost: owed.cost + cost, tokens: owed.tokens + tokens });
    }

    /**
     * The routine whose run a conversation is working on is charged what it spent there, unless that is the routine's
     * own chat, which counts it as its own spend. Returns whether anything was charged.
     */
    #chargeRoutineOf(id: ConversationId, cost: number, tokens: number): boolean {
        const home = this.#routineHome(id);
        const added = { cost: Math.max(cost, 0), tokens: Math.max(tokens, 0) };

        if (home === undefined || (added.cost === 0 && added.tokens === 0)) {
            return false;
        }

        const use = this.#routineUse.get(home) ?? { cost: 0, tokens: 0 };

        this.#routineUse.set(home, {
            cost: use.cost + added.cost,
            tokens: use.tokens + added.tokens,
        });
        this.#oweRoutine(home, added.cost, added.tokens);

        return true;
    }

    /** The chat of the routine a conversation is working for, when that is another chat than its own. */
    #routineHome(id: ConversationId): ConversationId | undefined {
        const app = this.#app;
        const task = app.attribution.scheduleTaskOf(id);
        const schedule = task === undefined ? undefined : this.#scheduleTasks.get(task);

        if (
            schedule === undefined ||
            app.sessionMeta(schedule.home)?.routine !== schedule.id ||
            app.rootOf(id) === schedule.home
        ) {
            return undefined;
        }

        return schedule.home;
    }

    /** Learn which task each of a chat's schedules is, to find the routine a run belongs to. */
    noteSchedules(home: ConversationId, items: Record<string, Schedule>): void {
        for (const item of Object.values(items)) {
            this.#scheduleTasks.set(String(item.taskId), {
                home,
                id: item.id,
                ...(item.program !== undefined ? { program: true } : {}),
            });
        }
    }

    /** Originating schedule for a task id (`attribution.scheduleTaskOf`). */
    scheduleOf(task: string): { home: ConversationId; id: string; program?: boolean } | undefined {
        return this.#scheduleTasks.get(task);
    }

    /** The sessions over this one whose limit counts it: they show the team's spend, so they follow this usage. */
    teamsToRefresh(id: ConversationId): ConversationId[] {
        const root = this.#app.rootOf(id);

        return this.#teams(root).filter((top) => {
            const meta = this.#app.sessionMeta(top);

            return top !== root && (meta?.budget !== undefined || meta?.tokenBudget !== undefined);
        });
    }

    /**
     * A conversation's usage changed: called from the commit listener, when whom Pi works for is who asked for this
     * work. Storing it waits for a moment.
     */
    usageChanged(id: ConversationId, usage: UsageState | null, alreadyPaid = false): void {
        const cost = usageCost(usage ?? undefined);
        const tokens = usageTokens(usage ?? undefined);
        // An auxiliary request (a cache warm) pays all its usage in this commit. Do not infer another debt from rounded
        // totals.
        const added = alreadyPaid ? 0 : cost - (this.#costs.get(id) ?? 0);
        const tokensAdded = tokens - (this.#tokens.get(id) ?? 0);
        const tokensOwed = alreadyPaid ? 0 : tokensAdded;

        this.#setCost(id, cost);
        this.#tokens.set(id, tokens);
        this.#models.set(id, usage?.models ?? {});

        const routineCharged = this.#oweUsage(id, added, tokensOwed);

        if ((tokensAdded > 0 && added <= 0) || routineCharged) {
            this.#stopOverLimit();
        }

        this.#timer ??= setTimeout(() => {
            this.#timer = undefined;
            void this.#count().catch((error: unknown) =>
                this.#app.log(`spend not counted: ${describe(error)}`),
            );
        }, COUNT_AFTER_MS);
    }

    /** Follow stored spend, including auxiliary requests that pay their captured person atomically. */
    countedChanged(stored: { people: Record<string, number> }): void {
        this.#people = { ...stored.people };
    }

    /**
     * Record an auxiliary model request (a cache warm, `cache-keeper.ts`) with its captured payer, even if another run
     * has started since: its usage in the conversation's `pi.usage`, and its cost counted for that person, in one commit.
     */
    async recordModelUsage(
        id: ConversationId,
        payer: string,
        message: AssistantMessage,
    ): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const usageDoc = await tx.doc(UsageDoc, id);
            const tokensBefore = usageTokens(usageDoc);
            const models = usageDoc.models as Record<string, Usage>;
            const key = `${message.provider}/${message.model}`;
            const usage = message.usage;
            const total = Object.hasOwn(models, key) ? models[key] : undefined;

            if (total === undefined) {
                // The provider/model key contains a slash, so it cannot be a prototype setter.
                models[key] = copyJson(usage, {
                    omitUndefinedProperties: true,
                }) as unknown as Usage;
            } else {
                for (const field of [
                    "input",
                    "output",
                    "cacheRead",
                    "cacheWrite",
                    "totalTokens",
                ] as const) {
                    total[field] += usage[field];
                }

                for (const field of ["cacheWrite1h", "reasoning"] as const) {
                    if (usage[field] !== undefined) {
                        total[field] = (total[field] ?? 0) + usage[field];
                    }
                }

                for (const field of [
                    "input",
                    "output",
                    "cacheRead",
                    "cacheWrite",
                    "total",
                ] as const) {
                    total.cost[field] += usage.cost[field];
                }
            }

            // Atomic with usage: a restart cannot lose the payer or charge this request twice.
            const spend = await tx.doc(SpendDoc);

            spend.counted[String(id)] = (spend.counted[String(id)] ?? 0) + usage.cost.total;
            spend.people[payer] = (spend.people[payer] ?? 0) + usage.cost.total;
            spend.tokensCounted ??= {};
            spend.tokensCounted[String(id)] =
                (spend.tokensCounted[String(id)] ?? 0) + usageTokens(usageDoc) - tokensBefore;
        }, context);
        this.#stopOverLimit();
    }

    /** Who pays for a conversation's work: whoever asked for it, else whoever started the session, else the owner. */
    payer(id: ConversationId): string {
        const app = this.#app;

        return (
            app.attribution.requesterOf(id) ??
            app.sessionMeta(app.rootOf(id))?.createdBy ??
            app.config.users.find((user) => user.role === "owner")!.id
        );
    }

    /** Store the spend added to people, then stop work that went past a limit. */
    async #count(): Promise<void> {
        const owed = this.#owed;

        if (owed.costs.size + owed.tokens.size + owed.routines.size === 0) {
            return;
        }

        this.#owed = nothingOwed();

        try {
            // The people's totals follow through `countedChanged`, as the commit is published.
            await this.#app.harness.commit(async (tx) => {
                storeOwed(await tx.doc(SpendDoc), owed);
            }, context);
        } catch (error) {
            // Still owed: the next count stores it.
            for (const [id, payers] of owed.costs) {
                for (const [payer, added] of payers) {
                    this.#owe(id, payer, added);
                }
            }

            for (const [id, added] of owed.tokens) {
                this.#oweTokens(id, added);
            }

            for (const [home, added] of owed.routines) {
                this.#oweRoutine(home, added.cost, added.tokens);
            }

            throw error;
        }

        this.#stopOverLimit();
    }

    /** What one conversation spent, its subagents not counted: a subagent's own cost. */
    conversationSpent(id: ConversationId): number {
        return this.#costs.get(id) ?? 0;
    }

    #setCost(id: ConversationId, cost: number): void {
        this.#costs.set(id, cost);
        this.#indexCost(id, cost);
    }

    #indexCost(id: ConversationId, cost: number): void {
        const root = this.#app.rootOf(id);

        this.#sessionCosts.set(root, id, cost);

        for (const top of this.#teams(root)) {
            this.#teamCosts.set(top, id, cost);
        }
    }

    /** Ownership or linked ancestry changed; reassign existing costs before the next spend check or view. */
    reindexCosts(): void {
        this.#sessionCosts.clear();
        this.#teamCosts.clear();

        for (const [id, cost] of this.#costs) {
            this.#indexCost(id, cost);
        }
    }

    /** What a session spent: itself and its subagents. */
    sessionSpent(root: ConversationId): number {
        return this.#sessionCosts.get(root);
    }

    /** Tokens a session used: itself and its subagents. */
    sessionTokens(root: ConversationId): number {
        let used = 0;

        for (const [id, count] of this.#tokens) {
            if (this.#app.rootOf(id) === root) {
                used += count;
            }
        }

        return used;
    }

    /**
     * The session at the top of a linked family (`linked-sessions.ts`): the one that started this one, and so on up. A
     * session no link started is its own.
     */
    teamRoot(root: ConversationId): ConversationId {
        const seen = new Set<ConversationId>([root]);
        let at = root;

        for (;;) {
            const from = this.#app.sessionMeta(at)?.linkedFrom?.id as ConversationId | undefined;

            if (from === undefined || seen.has(from)) {
                return at;
            }

            seen.add(from);
            at = from;
        }
    }

    /** The session at the top of each family this one works for: its linked one, then the chat whose hand-off made that. */
    #teams(root: ConversationId): ConversationId[] {
        const tops: ConversationId[] = [];

        for (let at: ConversationId | undefined = root; at !== undefined;) {
            const top = this.teamRoot(at);

            if (tops.includes(top)) {
                break;
            }

            tops.push(top);
            at = this.#app.bots.delegations.sourceOf(top);
        }

        return tops;
    }

    /** What a family spent: its top session, every session linked under it, and chats their hand-offs made. */
    #teamSpent(top: ConversationId): number {
        return this.#teamCosts.get(top);
    }

    /** Tokens the same family used. */
    #teamTokens(top: ConversationId): number {
        let used = 0;

        for (const [id, count] of this.#tokens) {
            if (this.#teams(this.#app.rootOf(id)).includes(top)) {
                used += count;
            }
        }

        return used;
    }

    /**
     * What counts against a session's own limit, to show beside it: itself and its subagents, and, for a session that
     * started linked sessions, theirs too, as `#reached` counts it.
     */
    budgetSpent(root: ConversationId): number {
        // teamRoot returns root only when there is no first hop (or a self-link); it never revisits root.
        const from = this.#app.sessionMeta(root)?.linkedFrom?.id;

        return from === undefined || from === Number(root)
            ? this.#teamSpent(root)
            : this.sessionSpent(root);
    }

    personSpent(userId: string): number {
        return this.#people[userId] ?? 0;
    }

    #sessionLimitReached(
        root: ConversationId,
        { team = false, markTeam = false }: { team?: boolean; markTeam?: boolean } = {},
    ): { budget?: number; tokenBudget?: number; team?: true } | undefined {
        const meta = this.#app.sessionMeta(root);
        const spent = team ? this.#teamSpent(root) : this.sessionSpent(root);

        if (meta?.budget !== undefined && spent >= meta.budget) {
            return markTeam ? { budget: meta.budget, team: true } : { budget: meta.budget };
        }

        if (meta?.tokenBudget === undefined) {
            return undefined;
        }

        const tokens = team ? this.#teamTokens(root) : this.sessionTokens(root);

        if (tokens >= meta.tokenBudget) {
            return markTeam
                ? { tokenBudget: meta.tokenBudget, team: true }
                : { tokenBudget: meta.tokenBudget };
        }

        return undefined;
    }

    /** The limit work in a conversation reached when `userId` pays for it: the session's, or theirs. */
    #reached(
        id: ConversationId,
        userId: string,
    ): { budget?: number; tokenBudget?: number; person?: User; team?: true } | undefined {
        const app = this.#app;
        const root = app.rootOf(id);
        const own = this.#sessionLimitReached(root);

        if (own !== undefined) {
            return own;
        }

        // The budget of the session that started a team covers it all: what its linked sessions and hand-offs' new chats spend counts too.
        for (const top of this.#teams(root)) {
            const teamLimit = this.#sessionLimitReached(top, {
                team: true,
                markTeam: top !== root,
            });

            if (teamLimit !== undefined) {
                return teamLimit;
            }
        }

        const person = app.config.userById(userId);
        const limit = person === undefined || person.role === "owner" ? undefined : person.budget;

        if (limit !== undefined && this.personSpent(userId) >= limit) {
            return { budget: limit, person };
        }

        return undefined;
    }

    /** Throw unless this person may start more work in this session. */
    check(user: User, id: ConversationId): void {
        const reached = this.#reached(id, user.id);

        if (reached === undefined) {
            return;
        }

        const whose =
            reached.person !== undefined
                ? "You reached your"
                : reached.team
                  ? "The session that started this one reached its"
                  : "This session reached its";

        throw new HttpError(409, `${whose} ${limitAmount(reached)}. The owner can raise it.`);
    }

    /**
     * Why work Pi starts with nobody asking (a scheduled message, the next round toward a goal) may not start: a limit
     * the session or its payer reached. `userId` pays when given, else whoever asked last.
     */
    heldBack(id: ConversationId, userId = this.payer(id)): string | undefined {
        const reached = this.#reached(id, userId);

        if (reached === undefined) {
            return undefined;
        }

        const amount = limitAmount(reached);

        return reached.person !== undefined
            ? `${reached.person.name} reached their ${amount}`
            : reached.team
              ? `the session that started this one reached its ${amount}`
              : `this session reached its ${amount}`;
    }

    routineHeldBackFor(id: ConversationId): string | undefined {
        const home = this.#routineHome(id);

        return home === undefined ? undefined : this.routineHeldBack(home);
    }

    /** Notify listeners after a limit is set alongside another commit (e.g. routine creation). */
    notifyLimitsChanged(): void {
        this.#limitsChanged();
    }

    /** Call `listener` whenever the owner changes a session's or a person's limit; returns how to stop. */
    onLimitsChanged(listener: () => void): () => void {
        this.#limits.add(listener);

        return () => this.#limits.delete(listener);
    }

    #limitsChanged(): void {
        for (const listener of this.#limits) {
            listener();
        }
    }

    /** A conversation's run ended: a new one there is stopped again if it goes past a limit. */
    runEnded(id: ConversationId): void {
        this.#stopping.delete(id);
    }

    /** What a routine has spent against its cap: its own chat, and its runs in the chat it points at. */
    routineTotal(home: ConversationId): { cost: number; tokens: number } {
        const use = this.#routineUse.get(home);

        return {
            cost: this.sessionSpent(home) + (use?.cost ?? 0),
            tokens: this.sessionTokens(home) + (use?.tokens ?? 0),
        };
    }

    /** Current routine cap and spend for `home`, or undefined when that routine has no budget cap. */
    routineBudgetStatus(home: ConversationId): ActiveBudgetStatus | undefined {
        const meta = this.#app.sessionMeta(home);

        if (meta === undefined) {
            return undefined;
        }

        const total = this.routineTotal(home);

        if (meta.budget !== undefined) {
            return { kind: "routine", unit: "cost", spent: total.cost, limit: meta.budget };
        }

        if (meta.tokenBudget !== undefined) {
            return {
                kind: "routine",
                unit: "tokens",
                spent: total.tokens,
                limit: meta.tokenBudget,
            };
        }

        return undefined;
    }

    /** Active spend cap for `id` (its running routine, own session, or team ancestor), or undefined when uncapped. */
    activeBudgetStatus(id: ConversationId): ActiveBudgetStatus | undefined {
        const root = this.#app.rootOf(id);

        if (root === id) {
            const home = this.#routineHome(id);

            if (home !== undefined) {
                const routine = this.routineBudgetStatus(home);

                if (routine !== undefined) {
                    return routine;
                }
            }
        }

        const own = this.#app.sessionMeta(root);

        if (own?.budget !== undefined) {
            return {
                kind: "session",
                unit: "cost",
                spent: this.budgetSpent(root),
                limit: own.budget,
            };
        }

        if (own?.tokenBudget !== undefined) {
            return {
                kind: "session",
                unit: "tokens",
                spent: this.sessionTokens(root),
                limit: own.tokenBudget,
            };
        }

        for (const top of this.#teams(root)) {
            if (top === root) {
                continue;
            }

            const teamMeta = this.#app.sessionMeta(top);

            if (teamMeta?.budget !== undefined) {
                return {
                    kind: "session",
                    unit: "cost",
                    spent: this.#teamSpent(top),
                    limit: teamMeta.budget,
                };
            }

            if (teamMeta?.tokenBudget !== undefined) {
                return {
                    kind: "session",
                    unit: "tokens",
                    spent: this.#teamTokens(top),
                    limit: teamMeta.tokenBudget,
                };
            }
        }

        return undefined;
    }

    /**
     * A dedicated routine's own cap reached, counting its home chat and its runs elsewhere: the schedule holds (its due
     * times pass) instead of stopping. Undefined when it has no cap or is under it.
     */
    routineCapReached(home: ConversationId): string | undefined {
        const meta = this.#app.sessionMeta(home);

        if (meta?.routine === undefined) {
            return undefined;
        }

        const total = this.routineTotal(home);

        if (meta.budget !== undefined && total.cost >= meta.budget) {
            return `this routine reached its ${limitAmount({ budget: meta.budget })}`;
        }

        return meta.tokenBudget !== undefined && total.tokens >= meta.tokenBudget
            ? `this routine reached its ${limitAmount({ tokenBudget: meta.tokenBudget })}`
            : undefined;
    }

    /**
     * Why a routine may not go on: its cap, counting what its runs spent in another chat too. Only a routine's cap
     * counts that; the session's own limit, and the team's, count the chat alone.
     */
    routineHeldBack(home: ConversationId): string | undefined {
        const meta = this.#app.sessionMeta(home);
        const total = this.routineTotal(home);

        if (!this.#routineUse.has(home) || meta === undefined) {
            return undefined;
        }

        if (meta.budget !== undefined && total.cost >= meta.budget) {
            return `this routine reached its ${limitAmount({ budget: meta.budget })}`;
        }

        return meta.tokenBudget !== undefined && total.tokens >= meta.tokenBudget
            ? `this routine reached its ${limitAmount({ tokenBudget: meta.tokenBudget })}`
            : undefined;
    }

    /**
     * Stop every run that goes on past its session's limit or its payer's, or its routine's. A routine's cut stops only
     * that routine's run, and only while the conversation still works for it: it checks again where it stops, as the
     * answer that crossed the cap may place the owner's next message in the same commit. Aborting withdraws the messages
     * queued behind the run.
     */
    #stopOverLimit(): void {
        const app = this.#app;

        for (const id of app.busyConversations()) {
            if (this.#stopping.has(id)) {
                continue;
            }

            const own = this.heldBack(id);
            const home =
                own === undefined && app.rootOf(id) === id ? this.#routineHome(id) : undefined;
            const routine = home === undefined ? undefined : this.routineHeldBack(home);
            const why =
                own ??
                (routine === undefined
                    ? undefined
                    : `${routine}; messages queued behind its run are withdrawn`);

            if (why === undefined) {
                continue;
            }

            this.#stopping.add(id);

            if (routine === undefined) {
                app.notice("warning", `Pi stopped: ${why}.`, id);
            }

            void app
                .conversation(id)
                .then(async (conversation) => {
                    if (routine !== undefined) {
                        if (this.#routineHome(id) !== home) {
                            // Not that run anymore: the next message there is not the routine's to cut.
                            this.#stopping.delete(id);

                            return;
                        }

                        app.notice("warning", `Pi stopped: ${why}.`, id);
                    }

                    await conversation.abort(context);
                })
                .catch((error: unknown) => {
                    // The next count tries again.
                    this.#stopping.delete(id);
                    app.log(`could not stop ${String(id)}: ${describe(error)}`);
                });
        }
    }

    /** The owner limits what Pi may spend in a session (`null`: no limit). */
    async setSessionBudget(user: User, id: ConversationId, budget: unknown): Promise<void> {
        requireOwner(user);
        const amount = budgetOf(budget);

        await this.#app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(id)];

            if (meta === undefined) {
                throw new HttpError(404, "Not a session");
            }

            if (amount === undefined) {
                delete meta.budget;
            } else {
                meta.budget = amount;
            }
        }, context);
        this.#limitsChanged();
        await this.#app.collab.activity(
            id,
            user,
            amount === undefined
                ? "removed the spend limit"
                : `set a spend limit of ${dollars(amount)}`,
        );
    }

    /** The owner limits what Pi may spend for a person (`null`: no limit). */
    setPersonBudget(user: User, userId: string, budget: unknown): void {
        requireOwner(user);
        const person = this.#app.config.userById(userId);

        if (person === undefined) {
            throw new HttpError(404, "No such person");
        }

        if (person.role === "owner") {
            throw new HttpError(400, "The owner has no spend limit");
        }

        const amount = budgetOf(budget);

        this.#app.config.updateUser(userId, { budget: amount });
        this.#limitsChanged();
    }

    /** Spend as this person may see it: the owner sees everything, others their own sessions and themselves. */
    summary(user: User): SpendSummary {
        const app = this.#app;
        const owner = user.role === "owner";
        const sessions = app.sessions(user).map((session) => {
            const id = session.id as unknown as ConversationId;
            const budget = app.sessionMeta(id)?.budget;

            return {
                id: session.id,
                title: session.title ?? "New session",
                spent: budget === undefined ? this.sessionSpent(id) : this.budgetSpent(id),
                ...(budget === undefined ? {} : { budget }),
            };
        });

        const people = app.config.users
            .filter((person) => owner || person.id === user.id)
            .map((person) => ({
                id: person.id,
                name: person.name,
                spent: this.personSpent(person.id),
                ...(person.budget === undefined ? {} : { budget: person.budget }),
            }));
        const total = [...this.#costs.values()].reduce((sum, cost) => sum + cost, 0);

        return {
            ...(owner ? { total, models: this.#byModel() } : {}),
            sessions: sessions.sort((a, b) => b.spent - a.spent),
            people: people.sort((a, b) => b.spent - a.spent),
        };
    }

    /** What each model's responses cost and read and wrote, over every conversation; tools' spend has no model. */
    #byModel(): NonNullable<SpendSummary["models"]> {
        const rows = new Map<
            string,
            { model: string; spent: number; input: number; output: number }
        >();

        for (const models of this.#models.values()) {
            for (const [model, value] of Object.entries(models) as [string, UsageNumbers][]) {
                const row = rows.get(model) ?? { model, spent: 0, input: 0, output: 0 };

                row.spent += value.cost?.total ?? 0;
                row.input += (value.input ?? 0) + (value.cacheRead ?? 0) + (value.cacheWrite ?? 0);
                row.output += value.output ?? 0;
                rows.set(model, row);
            }
        }

        // A model that never answered (not signed in, say) has a row in `pi.usage` with nothing in it.
        return [...rows.values()]
            .filter((row) => row.spent > 0 || row.input > 0 || row.output > 0)
            .sort((a, b) => b.spent - a.spent || b.input - a.input);
    }

    close(): void {
        clearTimeout(this.#timer);
        this.#limits.clear();
    }
}

function requireOwner(user: User): void {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }
}

/** A limit from a request: dollars, or null for none. */
function budgetOf(value: unknown): number | undefined {
    if (value === null) {
        return undefined;
    }

    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1_000_000) {
        throw new HttpError(400, "budget must be an amount in dollars, or null for none");
    }

    return Math.round(value * 100) / 100;
}
