/** Treat whitespace-only placeholders as absent without changing the bytes of a real value. */
export function blankAsUndefined<T extends string>(value: T | undefined): T | undefined {
    return value?.trim() === "" ? undefined : value;
}

/** Pi Durable validates the result; remove blanks only from the named optional text fields. */
export function omitBlankArguments<T>(input: unknown, ...fields: string[]): T {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
        return input as T;
    }

    const args = { ...input } as Record<string, unknown>;

    for (const field of fields) {
        const value = args[field];

        if (typeof value === "string" && blankAsUndefined(value) === undefined) {
            delete args[field];
        }
    }

    return args as T;
}

type SchemaNode = {
    type?: string | readonly string[];
    const?: unknown;
    enum?: readonly unknown[];
    properties?: Readonly<Record<string, SchemaNode>>;
    required?: readonly string[];
    items?: SchemaNode | readonly SchemaNode[];
    anyOf?: readonly SchemaNode[];
    oneOf?: readonly SchemaNode[];
    allOf?: readonly SchemaNode[];
};
type PreserveMode = "all" | "with-null" | "whitespace";

const MODE_RANK: Record<PreserveMode, number> = { whitespace: 1, all: 2, "with-null": 3 };
const pickMode = (a?: PreserveMode, b?: PreserveMode) =>
    a === undefined || (b !== undefined && MODE_RANK[b] > MODE_RANK[a]) ? b : a;
const preserved = new WeakMap<object, PreserveMode>();
const isRecord = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);
const ownProp = (props: Readonly<Record<string, SchemaNode>>, key: string) =>
    Object.hasOwn(props, key) ? props[key] : undefined;
const hasPresent = (v: Record<string, unknown>, k: string) =>
    Object.hasOwn(v, k) && v[k] !== undefined;

/** An empty optional value as GPT-style models send it: `null`, blank text, `[]` or `{}`. */
export const isRawEmpty = (v: unknown): boolean =>
    v == null ||
    (typeof v === "string" && v.trim() === "") ||
    (Array.isArray(v) && v.length === 0) ||
    (isRecord(v) && Object.keys(v).length === 0);
const isPreservedEmpty = (v: unknown, mode: PreserveMode) =>
    v === undefined || (v === null && mode !== "with-null") || (mode === "whitespace" && v === "");

/** Opt an optional field schema (or `opt(schema)`) out of empty-value pruning (`"whitespace"` keeps `" "`, `"with-null"` also keeps `null`). */
export function preserveEmpty<T extends object>(schema: T, mode: PreserveMode = "all"): T {
    preserved.set("schema" in schema && isRecord(schema.schema) ? schema.schema : schema, mode);

    return schema;
}

const typeOf = (v: unknown) =>
    v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v;

const matchesType = (v: unknown, type: SchemaNode["type"]) =>
    type === undefined ||
    (Array.isArray(type) ? type : [type]).some(
        (t) => t === typeOf(v) || (Number.isInteger(v) && t === "number"),
    );

const matchesBranch = (value: unknown, branch: SchemaNode): boolean =>
    matchesType(value, branch.type) &&
    (!("const" in branch) || value === branch.const) &&
    (!Array.isArray(branch.enum) || branch.enum.includes(value)) &&
    (!isRecord(value) ||
        !isRecord(branch.properties) ||
        Object.entries(branch.properties).every(
            ([k, prop]) =>
                !hasPresent(value, k) ||
                (!branch.required?.includes(k) && isRawEmpty(value[k])) ||
                matchesBranch(value[k], prop),
        ));

const pickBranches = (value: Record<string, unknown>, branches?: readonly SchemaNode[]) => {
    const compatible = (Array.isArray(branches) ? branches : []).filter(
        (b) => isRecord(b) && matchesBranch(value, b),
    );
    const satisfied = compatible.filter(
        (b) => !Array.isArray(b.required) || b.required.every((k: string) => hasPresent(value, k)),
    );

    return satisfied.length > 0 ? satisfied : compatible;
};

function combineSchema(prev: SchemaNode | undefined, next: SchemaNode): SchemaNode {
    if (prev === undefined || prev === next) {
        return next;
    }

    const items =
        isRecord(prev.items) && isRecord(next.items)
            ? combineSchema(prev.items, next.items)
            : (next.items ?? prev.items);
    const combined: SchemaNode =
        items === undefined ? { allOf: [prev, next] } : { allOf: [prev, next], items };
    const mode = pickMode(preserved.get(prev), preserved.get(next));

    if (mode !== undefined) {
        preserved.set(combined, mode);
    }

    return combined;
}

function resolveObject(value: Record<string, unknown>, schema?: SchemaNode) {
    if (!isRecord(schema)) {
        return undefined;
    }

    let properties: Record<string, SchemaNode> | undefined;
    const required = new Set<string>();

    const visit = (node: SchemaNode) => {
        if (isRecord(node.properties)) {
            properties ??= Object.create(null) as Record<string, SchemaNode>;

            for (const [k, prop] of Object.entries(node.properties)) {
                properties[k] = combineSchema(ownProp(properties, k), prop);
            }
        }

        if (Array.isArray(node.required)) {
            node.required.forEach((k: string) => required.add(k));
        }

        [
            ...(Array.isArray(node.allOf) ? node.allOf : []),
            ...pickBranches(value, node.anyOf),
            ...pickBranches(value, node.oneOf),
        ].forEach((sub) => isRecord(sub) && visit(sub));
    };

    visit(schema);

    return properties === undefined ? undefined : { properties, required };
}

const isEmpty = (v: unknown, schema?: SchemaNode): boolean => {
    const props =
        isRecord(v) && Object.keys(v).length > 0 ? resolveObject(v, schema)?.properties : undefined;

    return isRecord(v) && Object.keys(v).length > 0
        ? props !== undefined &&
              Object.entries(v).every(([k, e]) => {
                  const p = ownProp(props, k);
                  const mode = p === undefined ? undefined : preserved.get(p);

                  return (
                      p !== undefined &&
                      (mode !== undefined ? isPreservedEmpty(e, mode) : isEmpty(e, p))
                  );
              })
        : isRawEmpty(v);
};

function normalizeObject(
    value: Record<string, unknown>,
    resolved: NonNullable<ReturnType<typeof resolveObject>>,
) {
    const out: Record<string, unknown> = {};

    for (const [key, raw] of Object.entries(value)) {
        const prop = ownProp(resolved.properties, key);
        const keep = prop === undefined || resolved.required.has(key);
        const mode = keep ? undefined : preserved.get(prop);
        const next = mode !== undefined ? raw : normalizeValue(raw, prop);

        if (keep || (mode !== undefined ? !isPreservedEmpty(raw, mode) : !isEmpty(next, prop))) {
            out[key] = next;
        }
    }

    return out;
}

function normalizeValue(value: unknown, schema?: SchemaNode): unknown {
    if (Array.isArray(value)) {
        const items = isRecord(schema) && isRecord(schema.items) ? schema.items : undefined;

        return items === undefined ? value : value.map((item) => normalizeValue(item, items));
    }

    const resolved = isRecord(value) ? resolveObject(value, schema) : undefined;

    return resolved !== undefined && isRecord(value) ? normalizeObject(value, resolved) : value;
}

/** Drop empty values (`null`, whitespace-only strings, `[]`, empty objects) on optional schema properties. */
export const normalizeEmptyOptionalArgs = <T>(input: T, schema: unknown): T =>
    isRecord(input) && isRecord(schema)
        ? (normalizeValue(input, schema as SchemaNode) as T)
        : input;
