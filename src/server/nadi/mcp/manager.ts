import {
    BACKGROUND_CONTEXT as background,
    withAbortSignal,
    type Context,
} from "@earendil-works/chord/context";
import type {
    ConversationId,
    Extension,
    Harness,
    Registry,
    ToolExecutionApi,
    Tx,
} from "@earendil-works/pi-durable";
import { createMcpToolName, mcpNamespace } from "@earendil-works/pi-mcp";
import { McpCatalogDoc, McpServersDoc } from "../../storage/docs.ts";
import { HttpError } from "../../runtime/errors.ts";
import { programReader, beginMcpAction } from "../../triggers/program-access.ts";
import { normalizeEmptyOptionalArgs } from "../../runtime/optional-args.ts";
import type { Approvals } from "../../extension-runtime/host.ts";
import { MAX_SERVERS, mcpBindings, validateServer, type McpServer } from "./config.ts";
import {
    boundToken,
    deniedCall,
    McpDiscoveryConnection,
    McpExecConnection,
    type McpCatalog,
} from "./connections.ts";
import { deniesMcpTool, exposureForTool, matchMcpGrants, type McpCatalogTool } from "./grants.ts";
import { accessClassifierForServer } from "./subgroups.ts";
import {
    confirmMcpCall,
    mcpExtensionName,
    serverExtension,
    targetGranted,
    toolResult,
    type McpTarget,
} from "./tools.ts";

type Input = Readonly<Record<string, unknown>>;
const stale = () =>
    new HttpError(409, "MCP settings changed or discovery stopped. Reload and try again.");

function current(servers: McpServer[], body: Input) {
    const found = servers.find((server) => server.name === body.name);

    if (found?.generation !== body.generation) {
        throw stale();
    }

    return found;
}

type ManagerOptions = {
    harness: () => Harness;
    registry: () => Registry;
    enabled: () => boolean;
    codemodeEnabled: () => boolean;
    onCatalogChanged: (tx: Tx) => Promise<void>;
    toolsAllowed: (id: ConversationId, ctx: Context) => Promise<(name: string) => boolean>;
    approvals: Approvals;
};

type Registration = { extension: Extension; signature: string };

export type EvalMcpToolInfo = {
    name: string;
    server: string;
    generation: number;
    digest: string;
    description: string;
    parameters: Record<string, unknown>;
    requireApproval: boolean;
};

export type EvalMcpPin = { generation: number; digest: string };

type EvalTarget = {
    name: string;
    server: McpServer;
    row: NonNullable<McpCatalog["tools"]>[number];
};

const validGrant = (grant: string) => /^[A-Za-z0-9_-]+(?::[^:\s]+)?$/.test(grant);
const matchesGrant = (grant: string, { server, row }: EvalTarget) =>
    validGrant(grant) && matchMcpGrants([grant], server.name, row.name);

function evalToolInfo({ name, server, row }: EvalTarget): EvalMcpToolInfo {
    return {
        name,
        server: server.name,
        generation: server.generation,
        digest: row.digest,
        description: row.description,
        parameters: row.inputSchema,
        requireApproval: server.requireApproval === true,
    };
}

// Tools outlive the transaction; never capture a Durable overlay in a registration.
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function actionAllowed(binding: McpServer, row: McpCatalogTool) {
    return (
        binding.enabled &&
        !binding.requireApproval &&
        !row.destructiveHint &&
        binding.toolAccess?.[row.name] === "write"
    );
}

function observationAllowed(binding: McpServer, row: McpCatalogTool) {
    if (!binding.enabled || binding.requireApproval || row.destructiveHint) {
        return false;
    }

    return (
        binding.toolAccess?.[row.name] === "read" ||
        (row.readOnlyHint && accessClassifierForServer(binding)(row) === "read")
    );
}

/** Owned by the app (not a reloadable module). SQLite is authoritative; the pool is disposable. */
export class McpManager {
    readonly #discovering = new Map<string, McpDiscoveryConnection>();
    readonly #execPool = new Map<string, McpExecConnection>();
    readonly #retiring = new Set<Promise<void>>();
    readonly #bindings = mcpBindings(
        process.env.NADI_MCP_ALLOWED_HOSTS ?? process.env.NOID_MCP_ALLOWED_HOSTS,
    );
    readonly #options: ManagerOptions;
    readonly #installed = new Map<string, Registration>();
    #targets = new Map<string, McpTarget>();
    #closed = false;

    constructor(options: ManagerOptions) {
        this.#options = options;
    }

    isEnabled() {
        return !this.#closed && this.#options.enabled();
    }

    #check() {
        if (!this.isEnabled()) {
            throw stale();
        }
    }

    async list() {
        const harness = this.#options.harness();
        const [settings, catalog] = await Promise.all([
            harness.snapshot(McpServersDoc, background),
            harness.snapshot(McpCatalogDoc, background),
        ]);

        return {
            codemodeOff: !this.#options.codemodeEnabled(),
            servers: (settings?.servers ?? []).map((server) => {
                const entry = catalog?.entries.find(
                    ({ generation }) => generation === server.generation,
                );

                const classifyAccess = accessClassifierForServer(server);

                return {
                    ...server,
                    discovery: entry?.discovery,
                    summary: entry?.summary,
                    tools: entry?.tools?.map((tool) => ({
                        name: tool.name,
                        exposure: exposureForTool(server, tool.name),
                        access: classifyAccess(tool),
                        ...(tool.readOnlyHint === undefined
                            ? {}
                            : { readOnlyHint: tool.readOnlyHint }),
                        ...(tool.destructiveHint === undefined
                            ? {}
                            : { destructiveHint: tool.destructiveHint }),
                    })),
                };
            }),
        };
    }

    readonly eval = {
        isEnabled: () => this.isEnabled(),
        list: async (grants: readonly string[]) => {
            const targets = await this.#evalTargets(background);
            const matched = targets.filter((target) =>
                grants.some((grant) => matchesGrant(grant, target)),
            );

            return {
                tools: matched
                    .filter(({ server }) => server.requireApproval !== true)
                    .map(evalToolInfo),
                blockedApproval: matched
                    .filter(({ server }) => server.requireApproval === true)
                    .map(({ name }) => name),
                missing: grants.filter(
                    (grant) => !matched.some((target) => matchesGrant(grant, target)),
                ),
            };
        },
        call: (
            grants: readonly string[],
            name: string,
            args: Record<string, unknown>,
            api: ToolExecutionApi,
            ctx: Context,
            pin?: EvalMcpPin,
        ) => this.#callEval(grants, name, args, api, ctx, pin),
    };

    async #evalTargets(ctx: Context): Promise<EvalTarget[]> {
        if (!this.isEnabled()) {
            return [];
        }

        const harness = this.#options.harness();
        const [settings, catalog] = await Promise.all([
            harness.snapshot(McpServersDoc, ctx),
            harness.snapshot(McpCatalogDoc, ctx),
        ]);
        const taken = new Set<string>();

        return (settings?.servers ?? [])
            .filter(({ enabled }) => enabled)
            .flatMap((server) => {
                const entry = catalog?.entries.find(
                    ({ generation, discovery }) =>
                        generation === server.generation && discovery.state === "discovered",
                );

                return (entry?.tools ?? [])
                    .filter((row) => exposureForTool(server, row.name) !== "hidden")
                    .map((row) => {
                        const name = createMcpToolName(server.name, row.name, (candidate) =>
                            taken.has(candidate),
                        );

                        taken.add(name);

                        return { name, server, row };
                    });
            });
    }

    async #callEval(
        grants: readonly string[],
        name: string,
        args: Record<string, unknown>,
        api: ToolExecutionApi,
        ctx: Context,
        pin?: EvalMcpPin,
    ) {
        const resolve = async (scope: Context) => {
            const allowed = await this.#options.toolsAllowed(api.conversationId, scope);
            const target = (await this.#evalTargets(scope)).find(
                (target) =>
                    target.name === name && grants.some((grant) => matchesGrant(grant, target)),
            );

            if (
                !this.isEnabled() ||
                !allowed("eval_mcp") ||
                !target ||
                target.server.requireApproval === true ||
                (pin !== undefined &&
                    (target.server.generation !== pin.generation ||
                        target.row.digest !== pin.digest))
            ) {
                throw deniedCall();
            }

            return target;
        };

        const { server, row } = await resolve(ctx);
        const { result, secrets } = await this.#connection(server).call(
            row.name,
            normalizeEmptyOptionalArgs(args, row.inputSchema),
            ctx.abortSignal,
            async (signal) => {
                const target = await resolve(withAbortSignal(signal, ctx));

                if (
                    target.server.generation !== server.generation ||
                    target.row.digest !== row.digest
                ) {
                    throw deniedCall();
                }
            },
        );

        return toolResult(result, secrets);
    }

    /** Hidden grants are not registered; use their cached schemas for the owner-only estimate. */
    async hiddenTools(grants: string[]) {
        return this.hiddenToolsAll(grants.length === 0 ? [] : [grants]);
    }

    /** Hidden tools matched by every grant set in the conjunction. */
    async hiddenToolsAll(grantSets: readonly string[][]) {
        if (
            !this.isEnabled() ||
            grantSets.length === 0 ||
            grantSets.some((grants) => grants.length === 0)
        ) {
            return [];
        }

        const harness = this.#options.harness();
        const [settings, catalog] = await Promise.all([
            harness.snapshot(McpServersDoc, background),
            harness.snapshot(McpCatalogDoc, background),
        ]);

        return (settings?.servers ?? [])
            .filter(({ enabled }) => enabled)
            .flatMap((server) => {
                const tools =
                    catalog?.entries.find(
                        ({ generation, discovery }) =>
                            generation === server.generation && discovery.state === "discovered",
                    )?.tools ?? [];

                return tools
                    .filter(
                        ({ name }) =>
                            exposureForTool(server, name) === "hidden" &&
                            grantSets.every((grants) => matchMcpGrants(grants, server.name, name)),
                    )
                    .map(({ name, description, inputSchema }) => ({
                        name: createMcpToolName(server.name, name),
                        description,
                        parameters: inputSchema,
                    }));
            });
    }

    /** Identify an exact deny without returning any catalog metadata to the caller. */
    excluded(entries: readonly string[] = [], name: string) {
        const target = this.#targets.get(name);

        if (target !== undefined && !target.unavailable) {
            return deniesMcpTool(entries, target.serverName, target.rawToolName);
        }

        // Also recognize stored exact denies while their tool is out of the catalog.
        return entries.some((entry) => {
            if (!entry.startsWith("!")) {
                return false;
            }

            const [server, tool] = entry.slice(1).split(":");

            return (
                tool !== undefined &&
                (name === tool ||
                    name === entry.slice(1) ||
                    name === createMcpToolName(server!, tool))
            );
        });
    }

    /** Observation pins never infer read access from an operation's name. */
    #readCatalogDocs(ctx: Context, tx?: Tx) {
        const h = this.#options.harness();

        return tx !== undefined
            ? Promise.all([tx.doc(McpServersDoc), tx.doc(McpCatalogDoc)])
            : Promise.all([h.snapshot(McpServersDoc, ctx), h.snapshot(McpCatalogDoc, ctx)]);
    }

    async programRead(tool: string, ctx: Context, write = false, tx?: Tx) {
        const [settings, catalog] = await this.#readCatalogDocs(ctx, tx);
        const target = this.#targets.get(tool);

        if (!this.isEnabled() || !target || target.unavailable) {
            return;
        }

        const { serverName: server, rawToolName: operation, generation, digest } = target;
        const binding = settings?.servers.find(
            (s) => s.generation === generation && s.name === server,
        );
        const entry = catalog?.entries.find((row) => row.generation === generation);
        const row = entry?.tools?.find((item) => item.name === operation && item.digest === digest);

        if (
            !binding ||
            entry?.discovery.state !== "discovered" ||
            !row ||
            !(write ? actionAllowed(binding, row) : observationAllowed(binding, row))
        ) {
            return;
        }

        return { tool, server, operation, generation, digest };
    }

    allows(entries: string[] | undefined, name: string) {
        const target = this.#targets.get(name);

        return target !== undefined && this.isEnabled() && targetGranted(entries, target);
    }

    allowsAll(grantSets: readonly string[][], name: string) {
        return grantSets.length > 0 && grantSets.every((entries) => this.allows(entries, name));
    }

    selection(entries: string[] | undefined) {
        return this.selectionAll(entries === undefined ? [] : [entries]);
    }

    selectionAll(grantSets: readonly string[][]) {
        const granted: string[] = [];
        const denied: string[] = [];
        const extensions = new Set<string>();

        for (const [name, target] of this.#targets) {
            if (this.allowsAll(grantSets, name)) {
                granted.push(name);
                extensions.add(target.extension);
            } else {
                denied.push(name);
            }
        }

        return { granted, denied, extensions: [...extensions] };
    }

    async syncExtensions() {
        const registry = this.#options.registry();
        const { targets, registrations } = await this.#options.harness().commit(async (tx) => {
            const { servers } = await tx.doc(McpServersDoc);
            const { entries } = await tx.doc(McpCatalogDoc);
            const targets = new Map<string, McpTarget>();
            const registrations = this.isEnabled()
                ? this.#build(plain(servers), plain(entries), targets)
                : [];
            const signatures = new Set(registrations.map(({ signature }) => signature));

            this.#uninstall((item) => !signatures.has(item.signature));
            this.#targets = targets;
            await this.#options.onCatalogChanged(tx);

            return { targets, registrations };
        }, background);

        // Add new declarations only after their exact allow/remove projections have committed.
        if (this.isEnabled() && this.#targets === targets) {
            for (const item of registrations) {
                if (!this.#installed.has(item.extension.name)) {
                    registry.install(item.extension);
                    this.#installed.set(item.extension.name, item);
                }
            }
        }
    }

    #build(
        servers: McpServer[],
        catalogs: (McpCatalog & { generation: number })[],
        targets: Map<string, McpTarget>,
    ): Registration[] {
        const taken = new Set(
            this.#options
                .registry()
                .snapshot()
                .tools()
                .filter(({ extension }) => !mcpExtensionName(extension.name))
                .map(({ tool }) => tool.name),
        );

        return [...servers]
            .sort((a, b) => a.name.localeCompare(b.name, "en"))
            .filter(({ enabled }) => enabled)
            .map((server) => {
                const catalog = catalogs.find(({ generation }) => generation === server.generation);
                const extension = serverExtension(
                    server,
                    catalog,
                    targets,
                    taken,
                    (name, target, args, api, ctx) =>
                        this.#execute(server, name, target, args, api, ctx),
                );
                const tools = extension.tools?.map(({ name }) => [name, targets.get(name)?.digest]);

                return {
                    extension,
                    signature: JSON.stringify([server.generation, extension.namespace, tools]),
                };
            });
    }

    #uninstall(remove: (item: Registration) => boolean) {
        for (const [name, item] of this.#installed) {
            if (remove(item)) {
                this.#options.registry().uninstall(item.extension);
                this.#installed.delete(name);
            }
        }
    }

    async save(body: Input, signal: AbortSignal) {
        await this.#edit(body, signal, validateServer(body, this.#bindings));
    }

    async remove(body: Input, signal: AbortSignal) {
        await this.#edit(body, signal);
    }

    async #edit(body: Input, signal: AbortSignal, replacement?: Omit<McpServer, "generation">) {
        const previous = await this.#options.harness().commit(
            async (tx) => {
                const config = await tx.doc(McpServersDoc);
                const catalog = await tx.doc(McpCatalogDoc);

                this.#check();
                signal.throwIfAborted();

                const old = current(config.servers, body);
                const others = config.servers.filter((server) => server.name !== old?.name);

                if (replacement !== undefined) {
                    validateSlot(others, replacement.name);
                    others.push({ ...replacement, generation: ++config.generation });
                } else if (old === undefined) {
                    throw stale();
                }

                config.servers = others;
                catalog.entries = catalog.entries.filter(
                    (entry) => entry.generation !== old?.generation,
                );

                return old === undefined
                    ? undefined
                    : { name: old.name, generation: old.generation };
            },
            withAbortSignal(signal, background),
        );

        if (previous !== undefined) {
            await this.#retireGeneration(previous);
        }

        await this.syncExtensions();
    }

    async #retireGeneration(previous: Pick<McpServer, "name" | "generation">) {
        const discovery = this.#discovering.get(previous.name);
        const exec = this.#execPool.get(previous.name);
        const closing = [];

        if (discovery?.server.generation === previous.generation) {
            closing.push(this.#retire(discovery));
        }

        if (exec?.server.generation === previous.generation) {
            this.#execPool.delete(previous.name);
            closing.push(exec.retire());
        }

        await Promise.all(closing);
    }

    #admit(body: Input, signal: AbortSignal) {
        return this.#options.harness().commit(
            async (tx) => {
                const { servers } = await tx.doc(McpServersDoc);
                const server = current(servers, body);

                this.#check();
                signal.throwIfAborted();

                if (!server?.enabled) {
                    throw stale();
                }

                const prior = this.#discovering.get(server.name);

                if (prior?.server.generation === server.generation) {
                    throw new HttpError(409, "Discovery is already running for this server.");
                }

                if (prior !== undefined) {
                    void this.#retire(prior);
                }

                const connection = new McpDiscoveryConnection(plain(server), this.#bindings);

                this.#discovering.set(server.name, connection);

                return connection;
            },
            withAbortSignal(signal, background),
        );
    }

    async connect(body: Input, signal: AbortSignal) {
        const connection = await this.#admit(body, signal);
        const active = AbortSignal.any([signal, connection.lifetime.signal]);

        try {
            const catalog = await connection.discover(signal);

            await this.#publish(connection.server, catalog, active);
            await this.syncExtensions();
        } catch (error) {
            if (active.aborted) {
                throw stale();
            }

            throw error;
        } finally {
            await this.#retire(connection);
        }
    }

    #publish(server: McpServer, catalogEntry: McpCatalog, signal: AbortSignal) {
        return this.#options.harness().commit(
            async (tx) => {
                const { servers } = await tx.doc(McpServersDoc);
                const catalog = await tx.doc(McpCatalogDoc);

                this.#check();
                signal.throwIfAborted();
                current(servers, server);
                catalog.entries = catalog.entries.filter(
                    (entry) => entry.generation !== server.generation,
                );
                catalog.entries.push({ generation: server.generation, ...catalogEntry });
            },
            withAbortSignal(signal, background),
        );
    }

    #retire(connection: McpDiscoveryConnection) {
        if (this.#discovering.get(connection.server.name) === connection) {
            this.#discovering.delete(connection.server.name);
        }

        const closing = connection.close();
        const forget = () => this.#retiring.delete(closing);

        this.#retiring.add(closing);
        void closing.then(forget, forget);

        return closing;
    }

    async #execute(
        server: McpServer,
        name: string,
        target: McpTarget,
        args: Record<string, unknown>,
        api: ToolExecutionApi,
        ctx: Context,
    ) {
        const authorize = async (signal?: AbortSignal) => {
            const scope = signal === undefined ? ctx : withAbortSignal(signal, ctx);
            const config = await this.#options.harness().snapshot(McpServersDoc, scope);
            const allow = await this.#options.toolsAllowed(api.conversationId, scope);
            const live = this.#targets.get(name);
            const active = config?.servers.some(
                (row) => row.enabled && row.generation === server.generation,
            );

            if (
                !active ||
                live?.generation !== target.generation ||
                live.digest !== target.digest ||
                !allow(name)
            ) {
                throw deniedCall();
            }

            if (signal) {
                await beginMcpAction(api.env, scope);
            }
        };

        await authorize();

        if (target.unavailable) {
            throw new Error("MCP catalog unavailable. Connect in Settings → MCP Servers.");
        }

        if (server.requireApproval === true) {
            if (programReader(api.env)) {
                throw deniedCall();
            }

            const token = boundToken(server, this.#bindings);

            await confirmMcpCall(
                this.#options.approvals,
                target,
                args,
                token ? [token] : [],
                api,
                ctx,
            );
            await authorize();
        }

        const connection = this.#connection(server);
        const { result, secrets } = await connection.call(
            target.rawToolName,
            args,
            ctx.abortSignal,
            authorize,
        );

        if (programReader(api.env)) {
            await authorize();
        }

        return toolResult(result, secrets);
    }

    #connection(server: McpServer) {
        const current = this.#execPool.get(server.name);

        if (current?.server.generation === server.generation && !current.lifetime.signal.aborted) {
            return current;
        }

        void current?.retire();
        const connection = new McpExecConnection(server, this.#bindings);

        this.#execPool.set(server.name, connection);

        return connection;
    }

    async extensionChoiceChanged(enabled: boolean) {
        if (!enabled) {
            await this.#stopAll();
        }

        await this.syncExtensions();
    }

    async #stopAll() {
        this.#uninstall(() => true);
        this.#targets = new Map();

        for (const connection of this.#discovering.values()) {
            void this.#retire(connection);
        }

        const closing = [...this.#execPool.values()].map((connection) => connection.retire());

        this.#execPool.clear();
        await Promise.all([...this.#retiring, ...closing]);
    }

    close() {
        this.#closed = true;

        return this.#stopAll();
    }
}

function validateSlot(others: McpServer[], name: string) {
    if (others.length >= MAX_SERVERS) {
        throw new HttpError(409, `You can keep up to ${MAX_SERVERS} MCP servers.`);
    }

    if (others.some((server) => mcpNamespace(server.name) === mcpNamespace(name))) {
        throw new HttpError(409, "That MCP server name shares a namespace with another server.");
    }
}
