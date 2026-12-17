/** Owner-only simulation. The VM knows only these inert answers; there is no execution environment. */
import type { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import { HttpError } from "../runtime/errors.ts";
import { ProgramGrantDoc, type ProgramRead, type Schedule } from "../storage/docs.ts";
import { SCRIPT_CALLS } from "../nadi/tools/codemode-budget.ts";
import { MCP_RESULT_HEAD, MCP_RESULT_TAIL } from "../nadi/mcp/tools.ts";
import { defang } from "../sessions/runs/fence.ts";
import { hashProgram, matchesRead } from "./program-access.ts";
import { selectedActions } from "./program-actions.ts";
import { programSource } from "./program-config.ts";
import {
    checkProgramSize,
    MAX_PROGRAM_EVENT_BYTES,
    programBody,
    programEvent,
    parseDecision,
} from "./routine-program.ts";
import { simulateClassifier } from "./program-classify.ts";

export async function testInputs(app: NadiApp, item: Schedule | undefined) {
    const spec = item?.program;

    if (!spec) {
        throw new HttpError(404, "No program on this routine.");
    }

    const anchor = spec.anchor as ConversationId;
    const grant = (await app.harness.snapshot(ProgramGrantDoc, anchor, spec.id, ctx))?.grant;

    if (
        grant?.revision !== spec.revision ||
        hashProgram(JSON.stringify(grant)) !== spec.grantHash
    ) {
        throw new HttpError(409, "The program’s approval changed. Review it in chat.");
    }

    return { item, spec, grant };
}

function fixture(reads: ProgramRead[], values: unknown, classify?: true) {
    const inputs = classify && Array.isArray(values) ? values.slice(0, reads.length) : values;

    if (
        !Array.isArray(inputs) ||
        inputs.length !== reads.length ||
        !inputs.every((v) => typeof v === "string" && v.trim())
    ) {
        throw new HttpError(400, "Enter each simulated response.");
    }

    inputs.forEach((v, i) =>
        checkProgramSize(`simulated response ${i + 1}`, v, MAX_PROGRAM_EVENT_BYTES),
    );

    const lookup = (name: string, args: unknown) => {
        const index = reads.findIndex((read) => matchesRead(read, name, args));

        if (index < 0) {
            return;
        }

        const text = inputs[index] as string;

        return "path" in reads[index]! ? text : MCP_RESULT_HEAD + defang(text) + MCP_RESULT_TAIL;
    };

    return { lookup, extra: classify && Array.isArray(values) ? values[reads.length] : undefined };
}

export async function simulate(
    app: NadiApp,
    sandbox: CodemodeSandbox,
    home: ConversationId,
    id: string,
    body: Record<string, unknown>,
) {
    const current = (await app.schedules.list(home)).find((schedule) => schedule.id === id);
    const { item, spec, grant } = await testInputs(app, current);

    if (body.revision !== spec.revision) {
        throw new HttpError(409, "Program changed. Reload before testing.");
    }

    const { lookup, extra } = fixture(grant.reads, body.fixtures, grant.classify);
    const at = app.now();
    const event = programEvent(item, at, true, body.payload);
    const abort = new AbortController();
    let problem = "";
    let seq = 0;
    let source: string;

    try {
        source = programSource(app, spec);
    } catch {
        throw new HttpError(409, "Program file missing or changed. Review it in chat.");
    }

    const run = sandbox.start(programBody({ source, event, state: item.gateState ?? {} }), {
        tools: [...new Set(grant.reads.map((r) => r.tool))].map((name) => ({ name })),
        startedAt: at,
        seed: 0,
        timeoutMs: 5000,
        signal: abort.signal,
        onCall(call) {
            const value = lookup(call.name, call.args);

            if (value === undefined || ++seq > SCRIPT_CALLS) {
                problem =
                    value === undefined
                        ? "No simulated response matches this read."
                        : "Too many reads.";
                abort.abort();

                return;
            }

            run.deliver(seq, at, call.id, { ok: true, value });
        },
    });
    const result = await run.result;

    if (!result.ok) {
        throw new HttpError(400, problem || "Test failed. Check inputs or edit in chat.");
    }

    const [only] = result.output;
    const value = result.value ?? (only?.type === "text" && !only.console ? only.text : undefined);
    const raw = typeof value === "string" ? value : JSON.stringify(value);

    if (result.output.length + Number(result.value !== undefined) !== 1 || !raw) {
        throw new HttpError(400, "Invalid program decision: return one JSON object.");
    }

    return preview(parseDecision(raw), grant, extra);
}

function preview(
    decision: ReturnType<typeof parseDecision>,
    grant: Awaited<ReturnType<typeof testInputs>>["grant"],
    extra: unknown,
) {
    if (decision.kind === "error") {
        throw new HttpError(400, decision.reason);
    }

    if (decision.kind === "classify") {
        if (!grant.classify) {
            throw new HttpError(400, "Classification is not approved for this program.");
        }

        const chosen = simulateClassifier(decision, extra);

        if (!chosen) {
            throw new HttpError(
                400,
                "Enter a classifier fixture with a probability (0–1) for each question.",
            );
        }

        return { ...chosen, classified: true };
    }

    selectedActions(grant, decision);

    return decision;
}
