/**
 * Lancet Guard for Nadi's tools. Before a bash, write, or edit call, the guard from the user's Pi install judges
 * it. Blocks become error results for the model. "Ask" verdicts wait for anyone in the conversation to approve or deny
 * the call in the app; on a bot's verified owner work they are advice, and on its other work they block. The answer is
 * stored in the call's memo, so a restart after the answer never asks twice.
 */
import type { Context } from "@earendil-works/chord/context";
import {
    AgentDoc,
    type ConversationId,
    defineExtension,
    hook,
    type TaskId,
    ToolTask,
} from "@earendil-works/pi-durable";
import { judgeLiveDatabase, type ToolJudgement } from "../access/lancet.ts";
import type { ApprovalAnswer, NadiHost } from "../extension-runtime/host.ts";
import { cutWhole } from "../sessions/records/cut.ts";

function oneLine(text: string, max = 200): string {
    const flat = text.trim().replace(/[\r\n]+/g, " ");

    return flat.length > max ? `${cutWhole(flat, max - 1)}…` : flat;
}

export type GuardHookHost = Pick<
    NadiHost,
    "approvals" | "botOf" | "toolsAllowed" | "isVerifiedOwnerWork" | "notice"
>;

export type GuardHookApi = {
    conversationId: ConversationId;
    taskId: TaskId;
    memo: {
        <T>(key: string, context: Context): Promise<T | undefined>;
        <T>(key: string, value: T, context: Context): Promise<T>;
    };
};

export async function enforceGuardJudgement(
    host: GuardHookHost,
    call: { id: string; name: string },
    api: GuardHookApi,
    context: Context,
    judged: ToolJudgement,
): Promise<{ block: string } | undefined> {
    const { decision, subject } = judged;
    const scored =
        typeof decision.score === "number" ? ` (score ${decision.score.toFixed(2)})` : "";
    const isLiveDb = decision.source === "live-database";

    if (decision.action === "allow") {
        return undefined;
    }

    if (decision.action === "block") {
        return {
            block: `Lancet Guard blocked this ${call.name} call: ${decision.reason}${scored}. Call: ${oneLine(subject)}`,
        };
    }

    if (host.botOf(api.conversationId) !== undefined) {
        // Only Lancet's own doubt is advice on the owner's verified work. The database fence never is.
        if (!isLiveDb && (await host.isVerifiedOwnerWork(api.conversationId, api.taskId))) {
            await api.memo<ApprovalAnswer>(
                "pocket.approval",
                { allow: true, by: "Lancet Guard advice" },
                context,
            );
            host.notice(
                "warning",
                `Lancet Guard had doubts about a ${call.name} call in your own work, and let it run: ${decision.reason}${scored}. Call: ${oneLine(subject)}`,
                api.conversationId,
            );

            return undefined;
        }

        const prefix = isLiveDb ? "Live-database guard blocked" : "Lancet Guard refused";

        return {
            block: `${prefix} this ${call.name} call without an approval card: ${decision.reason}${scored}. Call: ${oneLine(subject)}`,
        };
    }

    let answer = await api.memo<ApprovalAnswer>("pocket.approval", context);

    if (answer === undefined) {
        const asked = await host.approvals.request(
            {
                // The call, not just its task: a codemode script makes several calls in one task, maybe at once.
                id: `${api.taskId}:${call.id}`,
                conversationId: api.conversationId,
                taskId: api.taskId,
                callId: call.id,
                tool: call.name,
                subject,
                reason: `${decision.reason}${scored}`,
                ...(decision.score === undefined ? {} : { score: decision.score }),
                createdAt: Date.now(),
            },
            context,
        );

        answer = await api.memo<ApprovalAnswer>("pocket.approval", asked, context);
    }

    if (!answer.allow) {
        const after = isLiveDb ? "" : " after Lancet Guard asked";

        return {
            block: `${answer.by} denied this ${call.name} call${after} (${decision.reason}). Call: ${oneLine(subject)}`,
        };
    }

    const allowed = await host.toolsAllowed(api.conversationId, context);

    return allowed(call.name)
        ? undefined
        : { block: "This tool was turned off while it waited for approval." };
}

export default function createGuard(host: NadiHost) {
    return defineExtension({
        name: "pocket-guard",
        hooks: [
            hook(ToolTask, {
                beforeTool: async (call, api, context) => {
                    const agent = await api.snapshot(AgentDoc, api.conversationId, context);
                    const cwd = agent?.cwd ?? process.cwd();
                    const args = call.arguments as Record<string, unknown>;
                    const lancet = await host.guard.judge(call.name, args, cwd);
                    // The database fence is asked on its own: whatever Lancet answers, only a block comes before it.
                    const judged =
                        lancet?.decision.action === "block"
                            ? lancet
                            : (judgeLiveDatabase(call.name, args, cwd, host.dataDir) ?? lancet);

                    if (judged === undefined) {
                        return undefined;
                    }

                    return enforceGuardJudgement(host, call, api, context, judged);
                },
            }),
        ],
    });
}
