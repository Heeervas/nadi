import {
    arr,
    bool,
    compile,
    int,
    map,
    obj,
    oneOf,
    opt,
    str,
    union,
    unknown,
    type ParseResult,
    type Static,
    type Schema,
} from "@earendil-works/pi-schema";
import { isDeepStrictEqual } from "node:util";
import { parseDocument } from "yaml";
import { evaluatorPaths, excludedPath, protectedInput } from "./inputs.ts";
import { CODEMODE_HINT, validateAnswerChecks } from "./config.ts";
import { recallSchema, sourceSchema } from "./trial-recall.ts";
import { HISTORY_MESSAGE_UNITS } from "./trial-stubs.ts";
import { evalError, evalName, evalPath, evalSkillName, sha256 } from "./shared.ts";
import type { Template } from "./run-record.ts";
import { limitRow } from "../../runtime/limits.ts";

export type JsonValue =
    string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

const label = str({ pattern: "^[a-z0-9][a-z0-9_-]{0,47}$" });
const text = str({ minLength: 1, maxLength: 32768 });
const positive = int({ minimum: 1, maximum: 100000000 });
const files = map(str({ maxLength: 131072 }));
const skillName = str({ minLength: 1, maxLength: 256, pattern: "^(?!.*\\.\\.)[^/\\\\*\\s]+$" });
const thinking = oneOf(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Reject settings without an isolated executor; do not record unapplied variables as effective. */
const json = unknown() as Schema<JsonValue>;

const inline = limitRow("codemodeInlineTokens");
const botSettings = {
    toolSearch: opt(bool()),
    codemodeInlineTokens: opt(int({ minimum: inline.min, maximum: inline.max })),
    visionMode: opt(oneOf(["describe", "native", "on-demand"])),
    classifyModel: opt(text),
};

export const trialConfigurationSchema = obj({
    harness: opt(oneOf(["minimal", "bot"])),
    profile: opt(str({ minLength: 1, maxLength: 256 })),
    model: opt(text),
    thinking: opt(thinking),
    fast: opt(bool()),
    skills: opt(
        obj({
            replace: opt(files),
            add: opt(files),
            remove: opt(arr(skillName)),
            include: opt(arr(skillName)),
            preload: opt(arr(skillName, { maxItems: limitRow("evalPreloadCount").max })),
        }),
    ),
    instructions: opt(obj({ files: opt(files), profilePrompt: opt(str()), prompt: opt(str()) })),
    settings: opt(
        obj({
            ...botSettings,
            codemode: opt(bool()),
            approvals: opt(obj({ mode: oneOf(["off", "manual"]) })),
            compaction: opt(bool()),
        }),
    ),
    network: opt(oneOf(["allow", "deny"])),
    sandbox: opt(
        obj({
            memoryMax: opt(int({ minimum: 1, maximum: 64 * 1024 ** 3 })),
            cpuQuota: opt(int({ minimum: 1, maximum: 10000 })),
            timeoutSeconds: opt(int({ minimum: 1, maximum: 86400 })),
        }),
    ),
    tools: opt(
        obj({ declarations: opt(text), agent: opt(arr(label)), descriptions: opt(map(text)) }),
    ),
    mcp: opt(arr(text)),
    memory: opt(
        union([oneOf(["none"]), obj({ cards: arr(str({ maxLength: 32768 }), { maxItems: 100 }) })]),
    ),
    limits: opt(
        obj({
            preset: opt(oneOf(["quick", "standard", "deep"])),
            maxTokens: opt(positive),
            maxOutputTokens: opt(positive),
            maxRounds: opt(positive),
            maxSeconds: opt(positive),
        }),
    ),
    plugins: opt(arr(json, { maxItems: 0 })),
    subagents: opt(
        obj({
            profiles: opt(arr(str({ minLength: 1, maxLength: 256 }), { maxItems: 20 })),
        }),
    ),
});

export type TrialConfiguration = Static<typeof trialConfigurationSchema>;

const answerCheckSchema = arr(
    union([
        obj({ regex: text, flags: opt(str()) }),
        obj({ schema: map(json) }),
        obj({ contains: text }),
    ]),
    { maxItems: 50 },
);

export const deterministicCheckFields = {
    checks: opt(
        arr(obj({ command: text, seconds: opt(int({ minimum: 1, maximum: 900 })) }), {
            maxItems: 20,
        }),
    ),
    assertions: opt(
        arr(obj({ path: text, contains: opt(str()), exists: opt(bool()) }), { maxItems: 50 }),
    ),
    answerChecks: opt(answerCheckSchema),
};

const traceKind = opt(oneOf(["text", "image", "error"]));
const traceTarget = { tool: str({ minLength: 1, maxLength: 256 }), resultKind: traceKind };
const traceBound = opt(int({ minimum: 0 }));
const traceArgs = union([obj({ contains: text }), obj({ regex: text })]);
const traceStep = obj({ ...traceTarget, args: opt(traceArgs) });

export type TraceStep = Static<typeof traceStep>;

const rawSchema = obj({
    subject: text,
    base: trialConfigurationSchema,
    baseline: opt(label),
    arms: opt(
        arr(obj({ name: label, overrides: trialConfigurationSchema, baseline: opt(bool()) }), {
            minItems: 1,
            maxItems: 64,
        }),
    ),
    vary: opt(map(arr(json, { minItems: 1, maxItems: 20 }))),
    exclude: opt(arr(map(json), { maxItems: 100 })),
    runs: int({ minimum: 1, maximum: 20 }),
    cases: arr(
        obj({
            name: label,
            task: text,
            image: opt(text),
            recall: opt(recallSchema),
            // Oldest first, synthetic messages only. Long tool records need paged retrieval.
            history: opt(
                arr(obj({ role: oneOf(["user", "assistant"]), text }), {
                    minItems: 1,
                    maxItems: 100,
                }),
            ),
            start: opt(
                union([obj({ fixture: text }), obj({ repo: text, ref: text }), obj({ files })]),
            ),
            requirements: opt(trialConfigurationSchema),
            expectedFailure: opt(text),
            answerChecks: opt(answerCheckSchema),
        }),
        { minItems: 1, maxItems: 20 },
    ),
    ...deterministicCheckFields,
    traceChecks: opt(
        arr(
            union([
                obj({ source: sourceSchema }),
                obj({ ...traceTarget, min: traceBound, max: traceBound }),
                obj({ order: arr(traceStep, { minItems: 2, maxItems: 10 }) }),
            ]),
            { maxItems: 50 },
        ),
    ),
    evaluatorOnly: opt(arr(text, { maxItems: 50 })),
    artifacts: opt(
        obj({
            paths: opt(arr(text, { maxItems: 100 })),
            includeChanged: opt(bool()),
            bundle: opt(bool()),
        }),
    ),
    judge: opt(obj({ rubric: text, config: opt(map(json)) })),
});

type RawSpec = Static<typeof rawSchema>;

export type EvalSpec = Omit<RawSpec, "arms" | "baseline"> & {
    arms: { name: string; overrides: TrialConfiguration; dimensions: Record<string, JsonValue> }[];
    baseline: string;
};

const validator = compile(rawSchema);
const configuration = compile(trialConfigurationSchema);

function isNonArrayObject(value: unknown) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function mergeConfiguration(
    base: TrialConfiguration,
    patch: TrialConfiguration,
): TrialConfiguration {
    const merge = (current: any, override: any): any => {
        if (!isNonArrayObject(override)) {
            return structuredClone(override);
        }

        const currentKeys = Object.keys(current && typeof current === "object" ? current : {});
        const keys = new Set([...currentKeys, ...Object.keys(override)]);

        const entries = [...keys].map((key) => {
            const value = Object.hasOwn(override, key)
                ? merge(current?.[key], override[key])
                : current[key];

            return [key, value];
        });

        return Object.fromEntries(entries);
    };

    return merge(base, patch);
}

function validateInputPath(path: string, exclusions: string[]) {
    evalPath(path);
    const conflict = excludedPath(exclusions, path, true);

    if (conflict) {
        evalError(`Input path ${path} overlaps evaluator-only path ${conflict}.`);
    }

    if (protectedInput(path)) {
        evalError(`Protected input path: ${path}`);
    }
}

function validateConfiguration(config: TrialConfiguration, exclusions: string[]) {
    validated(configuration.validate(config));

    const { replace, add, remove = [], include = [], preload = [] } = config.skills ?? {};

    for (const name of [
        ...Object.keys({ ...replace, ...add }),
        ...remove,
        ...include,
        ...preload,
    ]) {
        evalSkillName(name);
    }

    for (const path of Object.keys(config.instructions?.files ?? {})) {
        validateInputPath(path, exclusions);

        if (!(path === "AGENTS.md" || path.endsWith("/AGENTS.md"))) {
            evalError("Instruction files must be AGENTS.md");
        }
    }
}

function setDimension(target: any, path: string, value: unknown) {
    const parts = path.split(".");

    const invalidPart = parts.some(
        (part) =>
            !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(part) ||
            ["__proto__", "constructor", "prototype"].includes(part),
    );

    if (invalidPart || parts[0] === "harness") {
        evalError("Invalid dimension path");
    }

    let row = target;

    for (const part of parts.slice(0, -1)) {
        row[part] ??= {};

        if (!isNonArrayObject(row[part])) {
            evalError("Overlapping matrix dimensions");
        }

        row = row[part];
    }

    row[parts.at(-1)!] = value;
}

export function dimensionValue(c: TrialConfiguration, path: string): unknown {
    return path.split(".").reduce((value: any, part) => value?.[part], c);
}

const EVAL_FENCE = "nadi-eval";
const LEGACY_EVAL_FENCE = "noid-eval";
const EVAL_FENCES = new Set([EVAL_FENCE, LEGACY_EVAL_FENCE]);

/** A real Markdown fence, not a regexp accepting a JSON block nested in another fence. */
function readEvalBlock(source: string) {
    let fence = "";
    let language = "";
    let selected = false;
    const blocks: { json: string; language: string }[] = [];
    let body: string[] = [];

    for (const line of source.split(/\r?\n/)) {
        const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);

        if (!fence && match) {
            fence = match[1]!;

            language = match[2]!.trim();
            selected = EVAL_FENCES.has(language);

            body = [];
        } else if (
            fence &&
            match &&
            match[1]![0] === fence[0] &&
            match[1]!.length >= fence.length &&
            !match[2]!.trim()
        ) {
            if (selected) {
                blocks.push({ json: body.join("\n"), language });
            }

            fence = "";

            selected = false;
        } else if (selected) {
            body.push(line);
        }
    }

    if ((fence && selected) || blocks.length !== 1) {
        return evalError("Expected exactly one closed nadi-eval JSON block");
    }

    return blocks[0]!;
}

function matrixArms(
    vary: NonNullable<RawSpec["vary"]>,
    exclude: RawSpec["exclude"],
): EvalSpec["arms"] {
    let cells: { config: TrialConfiguration; dimensions: Record<string, JsonValue> }[] = [
        { config: {}, dimensions: {} },
    ];

    const paths = Object.keys(vary);

    if (paths.length === 0 || paths.length > 16) {
        evalError("A matrix requires 1 to 16 dimensions");
    }

    if (paths.some((path) => paths.some((other) => other.startsWith(`${path}.`)))) {
        evalError("Overlapping matrix dimensions");
    }

    for (const [path, choices] of Object.entries(vary)) {
        if (cells.length * choices.length > 64) {
            evalError("Matrix exceeds 64 cells");
        }

        cells = cells.flatMap((cell) =>
            choices.map((choice) => {
                const config = structuredClone(cell.config);

                setDimension(config, path, choice);

                const dimensions = { ...cell.dimensions, [path]: choice };

                return { config, dimensions };
            }),
        );
    }

    const exclusions = exclude ?? [];

    for (const exclusion of exclusions) {
        const paths = Object.keys(exclusion);

        if (!paths.length || paths.some((path) => !Object.hasOwn(vary, path))) {
            evalError("Exclude must match varied dimension values");
        }
    }

    const includedCells = cells.filter((cell) => {
        const matchesExclusion = exclusions.some((exclusion) =>
            Object.entries(exclusion).every(
                ([path, choice]) =>
                    JSON.stringify(cell.dimensions[path]) === JSON.stringify(choice),
            ),
        );

        return !matchesExclusion;
    });

    return includedCells.map((cell, index) => ({
        name: `cell-${index + 1}`,
        overrides: cell.config,
        dimensions: cell.dimensions,
    }));
}

const TEMPLATE_HINT = 'See eval_get({ templateId: "skill-text-ab" }).';

function jsonSyntaxReason(error: SyntaxError): string {
    // V8 sometimes includes a quoted excerpt (even the whole input) in its error.
    const reason =
        /^(?:Unexpected end of JSON input|[^"\r\n]+ at position \d+ \(line \d+ column \d+\))$/.exec(
            error.message,
        );

    return reason?.[0]?.slice(0, 160) ?? "Unexpected token or invalid value";
}

function fieldPath(pointer: string): string {
    const parts = pointer.slice(1).split("/");
    let path = "";

    for (const part of parts) {
        const key = part.replaceAll("~1", "/").replaceAll("~0", "~");

        if (/^\d+$/.test(key)) {
            path += `[${key}]`;
        } else if (/^[a-zA-Z_]\w*$/.test(key)) {
            path += path ? `.${key}` : key;
        } else {
            path += `[${JSON.stringify(key)}]`;
        }
    }

    return pointer ? path.slice(0, 100) : "<root>";
}

function checkJsonKeys(json: string): void {
    const { errors } = parseDocument(json, { uniqueKeys: true });
    const error = errors.find(({ code }) => code === "DUPLICATE_KEY") ?? errors[0];

    if (error === undefined) {
        return;
    }

    const line = error.linePos?.[0];
    const location = line ? `line ${line.line}, column ${line.col}` : `offset ${error.pos[0]}`;
    const issue = error.code === "DUPLICATE_KEY" ? "duplicate key" : "could not check keys";

    evalError(`Invalid nadi-eval JSON: ${issue} at ${location}. ${TEMPLATE_HINT}`);
}

function readSpec(source: string, allowLegacyFence: boolean): RawSpec {
    if (Buffer.byteLength(source) > 1280 * 1024) {
        return evalError("Eval Markdown exceeds 1.25 MiB");
    }

    const { json, language } = readEvalBlock(source);

    if (!allowLegacyFence && language === LEGACY_EVAL_FENCE) {
        return evalError("Use a nadi-eval JSON block when saving a template");
    }

    let value: unknown;

    try {
        value = JSON.parse(json);
    } catch (error) {
        if (!(error instanceof SyntaxError)) {
            throw error;
        }

        return evalError(`Invalid nadi-eval JSON: ${jsonSyntaxReason(error)}. ${TEMPLATE_HINT}`);
    }

    checkJsonDepth(value);
    checkJsonKeys(json);

    return validated(validator.validate(value));
}

function validated<T>(result: ParseResult<T>): T {
    if (!result.ok) {
        const issues = result.errors.slice(0, 3).map(({ path, keyword, message }) => {
            const field = fieldPath(path);

            return keyword === "required"
                ? `${field} is required`
                : `${field}: ${message.slice(0, 80)}`;
        });

        return evalError(`Invalid nadi-eval fields: ${issues.join("; ")}. ${TEMPLATE_HINT}`);
    }

    return result.value;
}

function checkJsonDepth(value: unknown, depth = 0): void {
    if (depth > 24) {
        evalError("Eval JSON is nested too deeply");
    }

    if (value !== null && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) {
            if (key === "__proto__" || key === "constructor" || key === "prototype") {
                evalError(`Reserved eval field: ${key}`);
            }

            checkJsonDepth(child, depth + 1);
        }
    } else if (typeof value === "number" && !Number.isFinite(value)) {
        evalError("Non-finite JSON number");
    }
}

function namedArms(arms: NonNullable<RawSpec["arms"]>, baseline?: string) {
    const marked = arms.filter((arm) => arm.baseline);

    if (marked.length > 1 || (baseline && marked[0] && marked[0].name !== baseline)) {
        evalError("Ambiguous baseline");
    }

    return {
        arms: arms.map((arm) => ({ ...arm, dimensions: {} })),
        baseline: baseline ?? marked[0]?.name ?? (arms.length === 1 ? arms[0]?.name : undefined),
    };
}

function selectArms(value: RawSpec) {
    if (!!value.arms === !!value.vary || (value.exclude && !value.vary)) {
        return evalError("Choose named arms OR vary matrix with optional exclude");
    }

    if (value.arms) {
        return namedArms(value.arms, value.baseline);
    }

    const arms = matrixArms(value.vary!, value.exclude);

    return { arms, baseline: value.baseline ?? arms[0]?.name };
}

export function parseEval(source: string, { allowLegacyFence = true } = {}): EvalSpec {
    const value = readSpec(source, allowLegacyFence);
    const { arms, baseline } = selectArms(value);

    if (arms.length * value.cases.length * value.runs > 256) {
        evalError("Eval exceeds 256 trials; split the experiment before approval");
    }

    if (
        arms.length === 0 ||
        new Set(arms.map((arm) => arm.name)).size !== arms.length ||
        !arms.some((arm) => arm.name === baseline) ||
        new Set(value.cases.map((evalCase) => evalCase.name)).size !== value.cases.length
    ) {
        evalError("Unique names, at least one arm and a valid baseline required");
    }

    const spec = { ...value, arms, baseline: baseline! };

    validateSuiteInputs(spec);

    return spec;
}

function validateStart(start: RawSpec["cases"][number]["start"], exclusions: string[]) {
    if (start && "fixture" in start) {
        evalPath(start.fixture);
    }

    if (start && "files" in start) {
        for (const path of Object.keys(start.files)) {
            validateInputPath(path, exclusions);
        }
    }
}

function validateHistory(spec: EvalSpec, testCase: EvalSpec["cases"][number]) {
    if (!testCase.history) {
        return;
    }

    // Schema maxLength counts code points, but chat_search excerpts count UTF-16 units.
    if (testCase.history.some(({ text }) => text.length > HISTORY_MESSAGE_UNITS)) {
        evalError(
            `Case ${testCase.name}: history messages cannot exceed ${HISTORY_MESSAGE_UNITS} UTF-16 units.`,
        );
    }

    for (const arm of spec.arms) {
        if (caseConfiguration(spec, arm, testCase).config.harness !== "bot") {
            evalError(
                `Case ${testCase.name}: history requires the bot harness on arm ${arm.name}.`,
            );
        }
    }
}

function recallTool(spec: EvalSpec, testCase: EvalSpec["cases"][number]) {
    const { recall, history, image, answerChecks } = testCase;
    const sources = (spec.traceChecks ?? []).flatMap((r) => ("source" in r ? [r.source.tool] : []));
    const tool = sources[0];
    const rows = { chat_search: "chat", session_read: "sessions", bot_delegate: "receipts" };
    const matches =
        tool && recall && rows[tool] in recall && sources.every((name) => name === tool);
    const answers = answerChecks?.length || spec.answerChecks?.length;

    if ((tool || recall) && (!matches || history || image || !answers)) {
        evalError("Recall requires matching sources and answers without history or image.");
    }

    return tool;
}

function validateAgentCodemode(config: TrialConfiguration) {
    if (
        config.tools?.agent?.includes("codemode") &&
        !(config.harness === "bot" && config.settings?.codemode)
    ) {
        evalError(CODEMODE_HINT);
    }
}

function validateBotInputs(spec: EvalSpec, testCase: EvalSpec["cases"][number]) {
    if (testCase.image) {
        evalPath(testCase.image);

        if (!testCase.start || !("fixture" in testCase.start)) {
            evalError("A case image requires start.fixture.");
        }
    }

    const tool = recallTool(spec, testCase);

    for (const arm of spec.arms) {
        const { config } = caseConfiguration(spec, arm, testCase);

        validateAgentCodemode(config);

        const { tools = {}, settings: flags = {}, subagents, profile, mcp = [], network } = config;
        const { codemode, toolSearch } = flags;
        const extra = [codemode, toolSearch, subagents, profile, mcp.length, network === "allow"];
        const single = isDeepStrictEqual(tools.agent, [tool]);

        if (tool && (config.harness !== "bot" || extra.some(Boolean) || !single)) {
            evalError("Recall requires only " + tool + " on a bot arm.");
        }

        const settings = Object.keys(flags);
        const botOnly = testCase.image || settings.some((key) => Object.hasOwn(botSettings, key));

        if (config.harness !== "bot" && botOnly) {
            evalError("Images and bot settings require the bot harness on arm " + arm.name);
        }
    }
}

function validateSuiteInputs(value: EvalSpec) {
    const exclusions = evaluatorPaths(value);

    validateConfiguration(value.base, exclusions);

    for (const arm of value.arms) {
        validateConfiguration(mergeConfiguration(value.base, arm.overrides), exclusions);
    }

    for (const evalCase of value.cases) {
        validateStart(evalCase.start, exclusions);
        validateHistory(value, evalCase);
        validateBotInputs(value, evalCase);

        if (evalCase.requirements) {
            validateConfiguration(evalCase.requirements, exclusions);
        }

        validateAnswerChecks([...(value.answerChecks ?? []), ...(evalCase.answerChecks ?? [])]);
    }

    value.traceChecks?.forEach(function validateTraceRule(rule) {
        if ("order" in rule) {
            validateAnswerChecks(rule.order.flatMap(({ args }) => (args ? [args] : [])));
        } else if (
            !("source" in rule) &&
            rule.min !== undefined &&
            (rule.max === undefined ? rule.min === 0 : rule.min > rule.max)
        ) {
            evalError("traceChecks requires max when min is 0, and min cannot exceed max.");
        }
    });

    const assertionPaths = value.assertions?.map((assertion) => assertion.path) ?? [];

    for (const path of [...exclusions, ...assertionPaths, ...(value.artifacts?.paths ?? [])]) {
        evalPath(path);
    }
}

function requirementConflicts(config: unknown, requirements: unknown = {}, prefix = ""): string[] {
    return Object.entries(requirements as Record<string, unknown>).flatMap(([key, value]) => {
        const path = prefix ? `${prefix}.${key}` : key;
        const actual = (config as any)?.[key];

        if (isNonArrayObject(value)) {
            return requirementConflicts(actual, value, path);
        }

        if (JSON.stringify(actual) === JSON.stringify(value)) {
            return [];
        }

        return [path];
    });
}

export function caseConfiguration(
    spec: EvalSpec,
    arm: EvalSpec["arms"][number],
    c: EvalSpec["cases"][number],
) {
    const leafPaths = (value: any, prefix = ""): string[] =>
        Object.entries(value).flatMap(([key, child]) => {
            const path = prefix ? `${prefix}.${key}` : key;

            if (isNonArrayObject(child)) {
                return leafPaths(child, path);
            }

            return [path];
        });

    const matrix = spec.vary;
    let variedPaths: string[];

    if (matrix != null) {
        variedPaths = Object.keys(matrix);
    } else {
        const overridePaths = spec.arms.flatMap((arm) => leafPaths(arm.overrides));
        const uniqueOverridePaths = Object.fromEntries(overridePaths.map((path) => [path, true]));

        variedPaths = Object.keys(uniqueOverridePaths);
    }

    const isWithinVariation = (path: string) =>
        variedPaths.some((varied) => varied === path || path.startsWith(`${varied}.`));

    const overlapsVariation = (path: string) =>
        variedPaths.some(
            (varied) =>
                varied === path || path.startsWith(`${varied}.`) || varied.startsWith(`${path}.`),
        );

    // Object requirements can still fill unvaried children; a leaf must not replace varied children.
    const applyRequirements = (config: any, requirements: any, prefix = ""): any => {
        if (prefix && isWithinVariation(prefix)) {
            return config;
        }

        const next = isNonArrayObject(config) ? structuredClone(config) : {};

        for (const [key, value] of Object.entries(requirements)) {
            const path = prefix ? `${prefix}.${key}` : key;

            if (isNonArrayObject(value)) {
                next[key] = applyRequirements(next[key], value, path);
            } else if (!overlapsVariation(path)) {
                next[key] = value;
            }
        }

        return next;
    };

    const armConfig = mergeConfiguration(spec.base, arm.overrides);
    const config = applyRequirements(armConfig, c.requirements ?? {});
    const conflicts = requirementConflicts(config, c.requirements);
    let expected = c.expectedFailure ?? undefined;

    if (expected === undefined && conflicts.length) {
        expected = `Case requirements conflict with variation: ${conflicts.join(", ")}`;
    }

    return { config, expected };
}

// All fields not listed here require a different executor, even if their value is "deny" or false.
const ev1aFields = {
    model: true,
    thinking: true,
    memory: true,
    skills: ["add", "replace"],
    instructions: ["profilePrompt", "prompt"],
    limits: ["maxTokens", "maxOutputTokens", "maxSeconds", "maxRounds"],
} as const;

export function effectiveRequirements(config: TrialConfiguration): string[] {
    return Object.entries(config)
        .flatMap(([field, value]) => {
            const allowed = ev1aFields[field as keyof typeof ev1aFields];

            if (allowed === true) {
                return [];
            }

            if (allowed !== undefined) {
                return Object.keys(value)
                    .filter((key) => !(allowed as readonly string[]).includes(key))
                    .map((key) => `${field}.${key} requires EV1b`);
            }

            if (field === "plugins" && (value as unknown[]).length === 0) {
                return [];
            }

            if (
                field === "tools" &&
                config.tools?.declarations === undefined &&
                config.tools?.agent === undefined &&
                config.tools?.descriptions === undefined
            ) {
                return [];
            }

            return [`${field} requires EV1b`];
        })
        .concat((config.limits?.maxRounds ?? 1) > 1 ? ["Multiple rounds require EV1b"] : []);
}

export function templateRecord(name: string, markdown: string): Template {
    return {
        id: evalName(name),
        name,
        markdown,
        revision: sha256(markdown),
        updatedAt: Date.now(),
    };
}

export function prepareTemplate(name: string, markdown: string) {
    const template = templateRecord(name, markdown);
    const spec = parseEval(markdown, { allowLegacyFence: false });
    const requiresEV1b = detectEV1bRequirements(spec);

    if (!requiresEV1b.length && Buffer.byteLength(markdown) > 65536) {
        evalError("Prompt-only eval Markdown exceeds 64 KiB.");
    }

    return { template, requiresEV1b };
}

export function detectEV1bRequirements(spec: EvalSpec): string[] {
    const reasons = new Set<string>();

    for (const [field, used] of [
        ["Command checks", spec.checks?.length],
        ["Trace checks", spec.traceChecks?.length],
        ["File assertions", spec.assertions?.length],
        ["Evaluator-only files", spec.evaluatorOnly?.length],
        ["Judge", spec.judge],
        ["Workspace starts", spec.cases.some((c) => c.start !== undefined)],
        ["Artifacts", spec.artifacts !== undefined],
    ] as const) {
        if (used) {
            reasons.add(`${field} require EV1b`);
        }
    }

    for (const c of spec.cases) {
        // Even a requirement that conflicts with a varied dimension must not be advertised as supported.
        for (const reason of effectiveRequirements(c.requirements ?? {})) {
            reasons.add(reason);
        }

        for (const arm of spec.arms) {
            for (const reason of effectiveRequirements(caseConfiguration(spec, arm, c).config)) {
                reasons.add(reason);
            }
        }
    }

    return [...reasons];
}

export function costCard(inputs: readonly { maxOutputTokens: number; perTrialSeconds: number }[]) {
    return {
        trials: inputs.length,
        maxCalls: inputs.length,
        maxOutputTokens: Math.max(...inputs.map((input) => input.maxOutputTokens)),
        perTrialSeconds: Math.max(...inputs.map((input) => input.perTrialSeconds)),
        estimatedCost: null,
        caveat: "Output token cap per call (not total tokens); input can also bill. A dispatched request may still bill after Stop or timeout.",
    };
}

export const evalMarkdown = (spec: unknown) =>
    `# Eval\n\n\`\`\`${EVAL_FENCE}\n${JSON.stringify(spec, null, 2)}\n\`\`\`\n`;

export const exampleMarkdown = evalMarkdown({
    subject: "Does a formatting skill improve ID extraction?",
    base: { limits: { maxTokens: 4096, maxSeconds: 120 } },
    baseline: "baseline",
    arms: [
        { name: "baseline", overrides: {} },
        {
            name: "skill",
            overrides: {
                skills: {
                    add: { formatting: 'Output only the extracted ID, as JSON: {"id":"<ID>"}.' },
                },
            },
        },
    ],
    runs: 1,
    cases: [
        {
            name: "shipment",
            task: "Extract the ID from this synthetic shipment note: “Queued item AX-17 for dispatch.”",
            answerChecks: [exactId("AX-17")],
        },
        {
            name: "ticket",
            task: "Extract the ID from this synthetic support note: “Closed ticket BX-42.”",
            answerChecks: [exactId("BX-42")],
        },
    ],
});

export const dockerExampleMarkdown = evalMarkdown({
    subject: "Does a formatting skill improve reproducible deliverables?",
    base: {
        network: "deny",
        tools: { agent: ["read", "write", "bash"] },
    },
    baseline: "baseline",
    arms: [
        { name: "baseline", overrides: {} },
        {
            name: "skill",
            overrides: {
                skills: {
                    add: {
                        "Deliverable.Format":
                            "Write valid, self-contained HTML and JSON. Preserve the exact ID from the input.",
                    },
                    preload: ["Deliverable.Format"],
                },
            },
        },
    ],
    runs: 1,
    cases: [
        {
            name: "shipment",
            task: "Read shipment.txt; write a standalone card.html and a result.json with its ID as the id field.",
            start: { files: { "shipment.txt": "Shipment ID AX-17\n" } },
        },
    ],
    checks: [
        {
            command: `python3 -c 'import json; assert json.load(open("result.json"))["id"] == "AX-17"'`,
        },
    ],
    assertions: [{ path: "card.html", contains: "AX-17" }],
    artifacts: { paths: ["card.html", "result.json"], includeChanged: true },
});

function exactId(id: string) {
    return {
        schema: {
            type: "object",
            required: ["id"],
            properties: { id: { const: id } },
            additionalProperties: false,
        },
    };
}
