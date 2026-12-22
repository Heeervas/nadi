/** Feedback reports let bots record actionable tool or environment failures in a private, redacted ledger. */
import { StringEnum } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import { type ExtensionWeb, type NadiHost, toolSection } from "../extension-runtime/host.ts";
import { feedbackStore, TURN_ERROR } from "../nadi/feedback/feedback-store.ts";
import { prepareFeedback } from "../nadi/feedback/feedback-verify.ts";

const NAME = "report_feedback";
const GUIDE = `File actionable tool failures, unattended environment/credential/silent-tool blockers, or owner requests—not discussion or quotes.
Report saved/updated IDs or failure reasons. Redact secrets BEFORE calling; no full args, outputs or transcripts.
Pass callId or attachRecentFailure: true for failed calls; omit both for manual or env reports.`;

const parameters = obj({
    tool: str({ description: "Failed tool name, or scope like environment, credentials, task" }),
    error: str({ description: "Redacted error or blocker summary" }),
    context: str({ description: "What you tried and what was blocked" }),
    callId: opt(
        str({
            description: "Direct ID, Codemode ID/cN, or sibling cN. Omit for manual/env reports.",
        }),
    ),
    attachRecentFailure: opt(
        bool({
            description:
                "Attach the unique recent failure (errors with callIds if multiple in the newest failing round)",
        }),
    ),
    route: opt(
        StringEnum(["direct", "codemode", "unknown"] as const, {
            description: "How the failed tool was called",
        }),
    ),
    fieldNames: opt(
        arr(str({ description: "Declared field name, never value." }), {
            description: "Argument names involved",
        }),
    ),
    sessionId: opt(str({ description: "Optional; omit for current session." })),
});

export default function feedbackExtension(host: NadiHost, web: ExtensionWeb) {
    const store = feedbackStore(host.dataDir);

    web.route(
        "GET",
        "reports",
        () => {
            try {
                return store.read();
            } catch {
                throw web.error(500, "Feedback store is unreadable or corrupt.");
            }
        },
        { access: "owner" },
    );

    return defineExtension({
        name: "noid-feedback",
        sections: [toolSection("feedback_reporting", NAME, () => GUIDE)],
        tools: [
            defineTool({
                name: NAME,
                description:
                    "File tool failures, unattended env/credential/silent blockers, or owner-requested feedback in private turns. Use one canonical tool name or scope per report, never a comma-separated list. Omit both attachRecentFailure and callId for manual/env reports or if that exact tool has not failed earlier in this session.",
                callers: ["model", "tools"],
                replay: "unsafe",
                parameters,
                async execute(args, api, context) {
                    const authorize = () =>
                        host.authorizeFeedbackTurn(api.conversationId, api.taskId);

                    if (!(await authorize())) {
                        throw new Error(TURN_ERROR);
                    }

                    const input = await prepareFeedback(host, api, args, context);
                    const { id, enriched } = await store.save(input, authorize);

                    return {
                        output: [
                            {
                                type: "text",
                                text: `${enriched ? "Updated" : "Saved"} feedback report ${id}.`,
                            },
                        ],
                    };
                },
            }),
        ],
    });
}
