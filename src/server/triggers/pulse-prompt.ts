/**
 * The one generic Proactivity prompt (plan §4). Never per bot: each bot's own Instructions, memory, skills, tools and
 * workspace come with its real pulse chat, so bots diverge on their own. Also reads the outcome tag a pulse ends with.
 */
import type { ProactivityLevel } from "./attention.ts";
import {
    type BotPulseState,
    coolingTopics,
    isTrackedAutoOffer,
    type PulseEntry,
    pulseLocalDay,
    type PulseOutcome,
    recentEngagement,
} from "./pulse-log.ts";

export const QUIET_TAG = "[PULSE_QUIET]";
const SPOKE_TAG = "[PULSE_SPOKE]";

export const RADAR_TAG = "[PULSE_RADAR]";
const ESCALATE = /\[ESCALATE_DELIVERABLE:\s*([^\]]{1,600})\]/;
const TOPIC = /\[TOPIC:\s*([\w.-]{1,60})\]/;
const TAGS =
    /\[(?:PULSE_QUIET|PULSE_SPOKE|PULSE_RADAR|ESCALATE_DELIVERABLE:[^\]]*|TOPIC:[^\]]*)\]/g;

const SCOPE: Record<Exclude<ProactivityLevel, "off">, string> = {
    low: "PROACTIVITY LEVEL: LOW — Conservative. Speak only for an imminent deadline, a real risk of dropping a ball, or one brief follow-up on something clearly left hanging. Prefer staying quiet otherwise.",
    medium: "PROACTIVITY LEVEL: MEDIUM — Attentive teammate and Chief of Staff. Actively look for concrete ways to help on the owner's active work over the next 3-4 days: prepare an actionable Radar checklist for upcoming milestones with loose ends, check live tools/APIs/web to see if deliverables you prepared (>=24h ago) are still sitting unused and nudge briefly, or surface a real new change. Stay quiet only when active work is already covered, verified on track, or already handled in your pulse log.",
    high: "PROACTIVITY LEVEL: HIGH — Proactive right-hand partner. Do everything in Medium, plus actively spot gaps or opportunities across active projects, verify live state across tools/APIs/web, and bring a ready-to-approve draft, checklist, or concrete deliverable.",
};

const ESCALATE_RULE = {
    tiered: "7. Ask for escalation only when a substantial deliverable truly needs your full default model: end with [ESCALATE_DELIVERABLE: <one-line brief>] instead of doing it half-way.",
    single: "7. You already run on your full model: when a substantial deliverable is truly worth it, make it now, once and concisely.",
};

const rules = (
    tiered: boolean,
) => `How to run this pulse (you are a proactive Chief of Staff, NOT just an outage/incident monitor):
1. Read your pulse log below first. Never repeat a check, finding or dismissed offer without a material change. Owner feedback is binding: "Not today" waits until tomorrow, "Stop these" mutes that topic for good, "Useful" means more like it. Never touch a muted or snoozed topic. Skip cooling-down topics unless something materially changed. Check your engagement summary: if most recent proactive offers were ignored or dismissed, raise your bar sharply and avoid repeating similar angles even if one item got engagement. Unsolicited offers are a ceiling, not a daily quota; quiet days are normal.
2. Check \`GOALS.md\` at your workspace root first (if present) and advance or update active multi-day goals; if a recent chat opened a multi-day owner outcome not yet recorded there, register it in \`GOALS.md\` (keep <=5-8 active, prune closed >14d, never create a polling routine per goal). Also scan the owner's real active work (today + next 3-4 days): check your recent/open conversations with the owner (use session_read with mode "list", limit 8, then mode "page" with from "end" or mode "head_tail" on the latest active threads), plus your memory, active tasks and workspace. Do not ignore open recent chats in favor of stale files.
3. Look for the gap between committed and done — act on any of these three high-value patterns (calibrated to your PROACTIVITY LEVEL above):
   - Upcoming milestone or near-term work with loose ends (e.g. a demo, deadline, or pending weekend tasks): anticipate it by publishing one actionable Radar card (a clear checklist of remaining tasks and open decisions) so nothing slips.
   - Deliverable you already prepared (>=24h ago) that may still be sitting unused (drafts, zips, posts, proposals): check live state first with your connected tools, MCPs, APIs or browser (never ask the owner for a screenshot or manual check you can verify yourself). If you see it is still unpublished/unsent or hanging, send a brief, helpful nudge with one concrete next step.
   - Real change, blocker, or opportunity in connected sources: surface verified facts plus a prepared next step.
4. High usefulness bar, zero vanity slop: every Radar card must help the owner act, decide, or remember (checklist, action plan, draft, or verified alert with next step). Never build decorative charts or dashboards that merely restate numbers without changing a decision. Start with lightweight checks to see what matters; go deeper when you found something genuinely actionable.
5. Stay quiet (${QUIET_TAG} + one short reason) ONLY when you actually checked active threads and nothing upcoming, hanging, or actionable needs prep or a nudge right now (or it is already covered in your pulse log). Never send empty greetings or "anything new?" check-ins; a source you could not reach is a failed check, never "nothing new".
6. Pick the surface (one high-signal outcome per pulse; merge related items): an actionable checklist, plan, research result or deliverable becomes one Radar card (when you have the Radar tool, with a specific topic) and ends with ${RADAR_TAG}. A brief timely nudge or reminder is your answer here, ending with ${SPOKE_TAG}.
${ESCALATE_RULE[tiered ? "tiered" : "single"]}
8. Prepare, never act externally unasked: no sending messages, publishing, spending or creating recurring routines. Say "prepared" only if the draft or checklist actually exists.
Add [TOPIC: <short.dotted.topic>] when you spoke or published a card. Keep the whole answer short.`;

function engagementTag(entry: PulseEntry): string {
    if (!isTrackedAutoOffer(entry)) {
        return "";
    }

    if (entry.engagement === "engaged") {
        return " (engaged)";
    }

    if (entry.engagement === "dismissed") {
        return " (dismissed)";
    }

    return " (ignored)";
}

function usefulTopics(state: BotPulseState | undefined): string[] {
    const seen = new Set<string>();
    const items = state?.feedback ?? [];

    for (let i = items.length - 1; i >= 0 && seen.size < 5; i -= 1) {
        const item = items[i]!;

        if (item.reaction === "useful" && item.topic !== undefined) {
            seen.add(item.topic);
        }
    }

    return [...seen];
}

function logLines(state: BotPulseState | undefined, now: number) {
    const recent = (state?.recent ?? []).filter((entry) => entry.outcome !== "deferred").slice(-6);
    const lines = recent.map((entry) => {
        const hours = Math.max(0, Math.round((now - entry.at) / 3_600_000));
        const topic = entry.topic === undefined ? "" : ` [${entry.topic}]`;
        const status = engagementTag(entry);

        return `- ${hours}h ago: ${entry.outcome}${status}${topic}${entry.summary ? ` — ${entry.summary}` : ""}`;
    });
    const snoozed = Object.entries(state?.snoozedUntil ?? {})
        .filter(([, until]) => until > now)
        .map(([topic]) => topic);
    const cooling = coolingTopics(state, now).map(
        ({ topic, until }) => `${topic} (until ${pulseLocalDay(until)})`,
    );
    const stats = recentEngagement(state);
    const engagementLine =
        stats.total > 0
            ? `Proactive engagement (last ${stats.total} offers): ${stats.engaged} engaged, ${stats.ignored} ignored${stats.dismissed > 0 ? `, ${stats.dismissed} dismissed` : ""}.`
            : "";
    const useful = usefulTopics(state);

    return [
        lines.length === 0 ? "- (no earlier pulses)" : lines.join("\n"),
        engagementLine,
        useful.length ? `Marked useful: ${useful.join(", ")}` : "",
        state?.mutedTopics?.length ? `Muted topics: ${state.mutedTopics.join(", ")}` : "",
        snoozed.length ? `Snoozed today: ${snoozed.join(", ")}` : "",
        cooling.length
            ? `Cooling down topics (skip unless something materially changed): ${cooling.join(", ")}`
            : "",
    ]
        .filter(Boolean)
        .join("\n");
}

/** What a Tier 1 pulse turn says. */
export function pulsePrompt(
    level: Exclude<ProactivityLevel, "off">,
    state: BotPulseState | undefined,
    now: number,
    tiered: boolean,
) {
    return `Background pulse. Nobody asked you anything: this is your own periodic check as the owner's proactive assistant, using your own instructions, memory, skills and tools.
${SCOPE[level]}
${rules(tiered)}

Your pulse log, newest last:
${logLines(state, now)}`;
}

/** What the one Tier 2 pass says, on the bot's default model. */
export function escalationPrompt(brief: string) {
    return `Escalated background pulse: produce the deliverable your previous pulse asked for, now on your full model. Brief: ${brief}
Do it once, completely and concisely. Prepare, never act externally unasked. Publish it as one Radar card when you have the Radar tool and end with ${RADAR_TAG}; otherwise answer with it here and end with ${SPOKE_TAG}.`;
}

/** Clip one-line text to `max` chars on a word boundary with `…`, never mid-word. */
export function clipSummary(text: string, max = 200): string {
    const flat = text.replace(/\s+/g, " ").trim();

    if (flat.length <= max) {
        return flat;
    }

    const cut = flat.slice(0, max - 1);
    const space = cut.lastIndexOf(" ");

    return `${(space > max * 0.5 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The outcome a pulse's answer ends with; an untagged answer counts as spoken. */
export function readPulse(text: string): {
    outcome: Exclude<PulseOutcome, "deferred" | "failed" | "escalated">;
    escalate?: string;
    topic?: string;
    summary: string;
} {
    const escalate = ESCALATE.exec(text)?.[1]?.trim();
    const topic =
        TOPIC.exec(text)?.[1]
            ?.toLowerCase()
            .replace(/^[-.]+|[-.]+$/g, "") || undefined;
    const summary = clipSummary(text.replace(TAGS, " "));
    const outcome = text.includes(QUIET_TAG)
        ? "quiet"
        : text.includes(RADAR_TAG)
          ? "radar"
          : "spoke";

    return {
        outcome: escalate === undefined ? outcome : "spoke",
        ...(escalate === undefined ? {} : { escalate }),
        ...(topic === undefined ? {} : { topic }),
        summary,
    };
}
