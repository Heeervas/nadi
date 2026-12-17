/** `/api/c/:id`: one conversation's routes, for people the API has checked may see it. */
import { randomUUID } from "node:crypto";
import { createWriteStream, rmSync } from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ConversationId } from "@earendil-works/pi-durable";
import { outcome } from "../sessions/runs/background.ts";
import type { Attachment, SubmitRequest } from "../sessions/submissions/commands.ts";
import { HttpError } from "../runtime/errors.ts";
import { returnFromFork } from "../sessions/lifecycle/fork-return.ts";
import type { CommandRequest } from "../extension-runtime/extension-commands.ts";
import { serveImage, serveRemoteImage, serveVideo, TYPES, videoType } from "./assets.ts";
import { type ApiRequest, json, readJson, send } from "./io.ts";
import {
    editRoutineRoute,
    moveRoutineRoute,
    routineTimeRoute,
    testRoutineRoute,
    recoverRoutineRoute,
    setScheduleGateRoute,
    setScheduleRunInRoute,
} from "./routine-routes.ts";

const MAX_UPLOAD = 50 * 1024 * 1024;
const subagentActions = new Set(["dismiss", "dismiss-failed", "hidden"]);
const sessionActions = new Set(["fork", "return", "resend", "resend-preview", "reload"]);

const ENTRY_IMAGE_TYPES = new Set([
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/bmp",
]);

async function routeSessionAction(
    api: ApiRequest,
    id: ConversationId,
    action: string | undefined,
    subpath: string | undefined,
): Promise<boolean> {
    const { app, request, response, user } = api;

    if (action === "scratch") {
        if (request.method === "POST" && subpath === "discard") {
            await app.scratch.discard(id, user);
            json(response, 200, { ok: true });
        } else if (request.method === "POST" && subpath === undefined) {
            json(response, 200, { id: await app.scratch.open(id, user) });
        } else if ((request.method ?? "GET") === "GET" && subpath === undefined) {
            json(response, 200, await app.scratch.status(id, user));
        } else {
            return false;
        }

        return true;
    }

    if (request.method !== "POST" || action === undefined || !sessionActions.has(action)) {
        return false;
    }

    await sessionAction(api, id, action);

    return true;
}

async function sessionAction(
    { app, request, response, user }: ApiRequest,
    id: ConversationId,
    action: string,
) {
    if (action === "reload") {
        return json(response, 200, await app.bots.reload(user, id));
    }

    if (action === "return") {
        return json(response, 200, await returnFromFork(app, id, user));
    }

    const body = await readJson<{ entryId?: unknown; worktree?: unknown }>(request);

    if (action === "resend-preview") {
        return json(response, 200, await app.commands.resendPreview(id, user, body.entryId));
    }

    const result =
        action === "fork"
            ? await app.commands.fork(id, user, body)
            : await app.commands.resend(id, user, body);

    return json(response, 200, result);
}

/** Visibility and failure acknowledgment for subagent rows. */
async function subagentAction(
    { app, request, response, user }: ApiRequest,
    id: ConversationId,
    action: string,
): Promise<void> {
    const body = await readJson<{ at?: unknown; before?: unknown; hidden?: unknown }>(request);
    const visibility = app.openVisibility(id);

    if (action === "hidden") {
        return json(
            response,
            200,
            await app.commands.hideSubagent(id, user, body.hidden, body.at, visibility),
        );
    }

    if (action === "dismiss") {
        return json(
            response,
            200,
            await app.commands.dismissSubagent(id, user, body.at, visibility),
        );
    }

    return json(
        response,
        200,
        await app.commands.dismissFailedSubagents(id, user, body.before, visibility),
    );
}

function safeName(name: string): string {
    const base = basename(name)
        .replace(/[^\w.\- ()]+/g, "_")
        .trim();

    return base === "" || base.startsWith(".") ? `upload${base}` : base.slice(0, 120);
}

async function conversationMedia(api: ApiRequest, id: ConversationId): Promise<void> {
    const { app, request, response, url, user } = api;
    const requested = url.searchParams.get("path")?.trim() ?? "";

    if (requested === "") {
        throw new HttpError(400, "path is required");
    }

    if (!app.onHost(id)) {
        if (videoType(requested) !== undefined) {
            throw new HttpError(415, "Video playback is available for Host files only");
        }

        return serveRemoteImage(
            request,
            response,
            await app.workspace.remoteImage(id, user, requested),
        );
    }

    // Videos expose the whole file, not just an image preview. Keep the download route's private-root guard.
    if (videoType(requested) !== undefined) {
        return serveVideo(request, response, app.workspace.readableFile(user, id, requested));
    }

    return serveImage(request, response, app.workspace.conversationFile(user, id, requested));
}

/** Earlier rows for a tab that initially got only the newest context entries. */
async function conversationContext(api: ApiRequest, id: ConversationId): Promise<void> {
    const { app, url, user, response } = api;

    const number = (name: string) => {
        const value = url.searchParams.get(name);

        return value === null ? undefined : Number(value);
    };

    const before = number("before");
    const rows = number("rows");
    const from = number("from");

    if (
        before === undefined ||
        ![before, rows ?? 1, from ?? 1].every((value) => Number.isSafeInteger(value) && value > 0)
    ) {
        throw new HttpError(
            400,
            "before (an entry id), and rows or from, if given, must be positive whole numbers",
        );
    }

    const room = await app.room(id);

    try {
        return json(
            response,
            200,
            room.entriesBefore(before, { rows, from, ownerDiagnostics: user.role === "owner" }),
        );
    } finally {
        app.releaseRoom(room);
    }
}

export async function conversationRoutes(
    api: ApiRequest,
    id: ConversationId,
    parts: string[],
): Promise<void> {
    const { app, request, response, url, user } = api;
    const method = request.method ?? "GET";
    const [, , third, fourth] = parts;

    if (third === "submit" && method === "POST") {
        const body = await readJson<SubmitRequest>(request);

        if (typeof body.text !== "string" || typeof body.requestId !== "string") {
            throw new HttpError(400, "text and requestId are required");
        }

        if (body.attachments !== undefined && !Array.isArray(body.attachments)) {
            throw new HttpError(400, "attachments must be a list");
        }

        const attachments = (body.attachments ?? []).filter((file): file is Attachment => {
            // Only files this server stored for this conversation.
            return (
                typeof file?.path === "string" &&
                resolve(file.path).startsWith(app.workspace.uploadDirectory(id) + sep)
            );
        });

        return json(
            response,
            200,
            await app.commands.submit(
                id,
                user,
                { ...body, attachments },
                undefined,
                undefined,
                app.openVisibility(id),
            ),
        );
    }

    if (third === "extension-commands" && fourth === undefined && method === "POST") {
        const body = await readJson<CommandRequest>(request);
        const gone = new AbortController();

        // The browser stopped waiting: so does this request. The run goes on, and a retry finds it.
        response.on("close", () => gone.abort());

        return json(response, 200, await app.extensionCommands.run(id, user, body, gone.signal));
    }

    if (third === "extension-commands" && parts[4] === "stop" && method === "POST") {
        await app.extensionCommands.stop(id, user, Number(fourth));

        return json(response, 200, { ok: true });
    }

    if (third === "chat" && method === "POST") {
        const body = await readJson<{
            text?: unknown;
            requestId?: unknown;
            quote?: { entryId?: unknown };
        }>(request);

        if (typeof body.text !== "string" || typeof body.requestId !== "string") {
            throw new HttpError(400, "text and requestId are required");
        }

        const quote =
            typeof body.quote === "object" && body.quote !== null
                ? { entryId: body.quote.entryId }
                : undefined;

        return json(
            response,
            200,
            await app.collab.postChat(id, user, {
                text: body.text,
                requestId: body.requestId,
                ...(quote === undefined ? {} : { quote }),
            }),
        );
    }

    if (third === "react" && method === "POST") {
        const body = await readJson<{ entryId?: unknown; emoji?: unknown }>(request);

        await app.collab.react(id, user, Number(body.entryId), String(body.emoji ?? ""));

        return json(response, 200, { ok: true });
    }

    if (third === "pin" && method === "POST") {
        return json(response, 200, await app.collab.pin(id, user, await readJson(request)));
    }

    if (third === "notes" && method === "POST") {
        const body = await readJson<{ text?: unknown; rev?: unknown }>(request);

        if (typeof body.text !== "string" || typeof body.rev !== "number") {
            throw new HttpError(400, "text and rev are required");
        }

        return json(response, 200, await app.collab.saveNotes(id, user, body.text, body.rev));
    }

    if (third === "turns" && method === "POST") {
        await app.collab.turns(id, user, await readJson(request));

        return json(response, 200, { ok: true });
    }

    if (third === "typing" && method === "POST") {
        const body = await readJson<{ where?: unknown }>(request);

        app.collab.setTyping(id, user, body.where);

        return json(response, 200, { ok: true });
    }

    if (third === "abort" && method === "POST") {
        await app.commands.abort(id, user, app.openVisibility(id));

        return json(response, 200, { ok: true });
    }

    if (method === "POST" && subagentActions.has(third ?? "")) {
        return subagentAction(api, id, third!);
    }

    // What a Stop held: `send` them all, or `drop` or `edit` one, by its `key`.
    if (third === "held" && method === "POST") {
        const body = await readJson<{ action?: unknown; key?: unknown }>(request);
        const key = String(body.key ?? "");

        if (body.action === "send") {
            return json(response, 200, { sent: await app.commands.sendHeld(id, user) });
        }

        if (body.action === "drop") {
            await app.commands.dropHeld(id, user, key);

            return json(response, 200, { ok: true });
        }

        if (body.action === "edit") {
            return json(response, 200, await app.commands.editHeld(id, user, key));
        }

        throw new HttpError(400, "Say send, drop, or edit.");
    }

    if (third === "withdraw" && method === "POST") {
        const body = await readJson<{ submissionId?: number }>(request);

        return json(response, 200, {
            result: await app.commands.withdraw(
                id,
                user,
                Number(body.submissionId),
                app.openVisibility(id),
            ),
        });
    }

    if (third === "configure" && method === "POST") {
        await app.commands.configure(id, user, await readJson(request));

        return json(response, 200, { ok: true });
    }

    if (third === "reset" && method === "POST") {
        const body = await readJson<{ note?: unknown }>(request);

        await app.commands.reset(id, user, body.note);

        return json(response, 200, { ok: true });
    }

    if (third === "instructions" && method === "POST") {
        const body = await readJson<{ text?: unknown }>(request);

        await app.commands.setInstructions(id, user, body.text);

        return json(response, 200, { ok: true });
    }

    if (third === "schedules") {
        return scheduleConversationRoutes(api, id, fourth, parts[4], parts[5], method);
    }

    if (third === "watch" && method === "POST") {
        const body = await readJson<{ pr?: unknown; stop?: unknown }>(request);

        if (body.stop === true) {
            await app.commands.unwatchPr(id, user);

            return json(response, 200, { ok: true });
        }

        return json(response, 200, await app.commands.watchPr(id, user, body.pr));
    }

    // Memory normally applies here. The owner's pending queue reviews all projects, but never adds or edits: `Memory`
    // checks who may use it, and what it may do with a lesson.
    const pendingMemory = third === "memory" && url.searchParams.get("pending") === "all";

    if (third === "memory" && fourth === undefined) {
        if (method === "GET") {
            return json(response, 200, await app.memory.view(id, user, pendingMemory));
        }

        if (method === "POST") {
            // Saving takes no queue: it would save a lesson as usual.
            if (pendingMemory) {
                throw new HttpError(400, "The pending queue only approves or discards lessons.");
            }

            return json(
                response,
                200,
                await app.memory.remember(id, user, await readJson(request)),
            );
        }
    }

    if (third === "memory" && fourth !== undefined && method === "POST") {
        const action = parts[4];
        const change =
            action === "remove" || action === "approve" || action === "discard"
                ? action
                : action === undefined
                  ? { text: (await readJson<{ text?: unknown }>(request)).text }
                  : undefined;

        // An approval says what the person saw: it holds only if that is still what waits.
        if (change === "approve") {
            const seen = await readJson<{ text?: unknown; forget?: unknown }>(request);

            return json(
                response,
                200,
                await app.memory.edit(
                    id,
                    user,
                    fourth,
                    change,
                    {
                        text: typeof seen.text === "string" ? seen.text : undefined,
                        forget: seen.forget === true,
                    },
                    pendingMemory,
                ),
            );
        }

        if (change !== undefined) {
            return json(
                response,
                200,
                await app.memory.edit(id, user, fourth, change, undefined, pendingMemory),
            );
        }
    }

    if (third === "goal" && method === "POST") {
        const body = await readJson<{ command?: unknown; clear?: unknown }>(request);

        if (body.clear === true) {
            await app.commands.clearGoal(id, user);
        } else {
            await app.commands.setGoal(id, user, body.command);
        }

        return json(response, 200, { ok: true });
    }

    if (third === "worktree" && method === "POST") {
        const body = await readJson<{ remove?: unknown }>(request);

        if (body.remove !== true) {
            throw new HttpError(400, "Only removing a worktree is asked for here");
        }

        await app.commands.removeWorktree(id, user);

        return json(response, 200, { ok: true });
    }

    // Whether Pi trusts the session's project, which its own skills wait for; only the owner answers.
    if (third === "trust" && method === "GET") {
        return json(response, 200, app.projectTrust(id, user));
    }

    if (third === "trust" && method === "POST") {
        const body = await readJson<{ choice?: unknown }>(request);

        if (
            body.choice !== "trust" &&
            body.choice !== "trust-parent" &&
            body.choice !== "distrust"
        ) {
            throw new HttpError(400, "choice must be trust, trust-parent, or distrust");
        }

        return json(response, 200, app.setProjectTrust(id, user, body.choice));
    }

    if (await routeSessionAction(api, id, third, fourth)) {
        return;
    }

    if (third === "compact" && method === "POST") {
        const body = await readJson<{ instructions?: unknown }>(request);

        if (
            body.instructions !== undefined &&
            body.instructions !== null &&
            typeof body.instructions !== "string"
        ) {
            throw new HttpError(400, "instructions must be text");
        }

        await app.commands.compact(
            id,
            user,
            (body.instructions as string | null | undefined)?.trim() || undefined,
        );

        return json(response, 200, { ok: true });
    }

    if (third === "image" && fourth !== undefined && method === "GET") {
        const image = await app.transcripts.entryImage(id, Number(fourth), Number(parts[4] ?? 0));

        if (image === undefined || !ENTRY_IMAGE_TYPES.has(image.mimeType)) {
            throw new HttpError(404, "No such image");
        }

        // Stored entries never change.
        return send(response, 200, image.data, image.mimeType, {
            "cache-control": "private, max-age=31536000, immutable",
        });
    }

    if (third === "file" && method === "GET") {
        return conversationMedia(api, id);
    }

    if (third === "entry" && fourth !== undefined && method === "GET") {
        const entry = await app.transcripts.fullEntry(id, Number(fourth), user.role === "owner");

        if (entry === undefined) {
            throw new HttpError(404, "No such entry");
        }

        return json(response, 200, entry);
    }

    if (third === "export" && method === "GET") {
        const { filename, markdown } = await app.transcripts.exportMarkdown(id, user);

        return send(response, 200, markdown, "text/markdown; charset=utf-8", {
            "content-disposition": `attachment; filename="${filename}"`,
        });
    }

    if (third === "changes" && fourth === undefined && method === "GET") {
        return json(response, 200, await app.workspace.changes(id, user));
    }

    if (third === "changes" && fourth === "diff" && method === "GET") {
        return send(
            response,
            200,
            await app.workspace.changeDiff(id, user, url.searchParams.get("path") ?? ""),
            "text/plain; charset=utf-8",
        );
    }

    // The folder's files for `@` mentions. A browser that has the newest list says so with `since` and gets only
    // that; a whole list goes compressed when the browser takes it so.
    if (third === "files" && method === "GET") {
        const listing = await app.workspace.fileList(id, user);

        if (url.searchParams.get("since") === listing.version) {
            return json(response, 200, { version: listing.version, same: true });
        }

        if (!/\bgzip\b/.test(String(request.headers["accept-encoding"] ?? ""))) {
            return send(response, 200, listing.json, "application/json");
        }

        return send(response, 200, await listing.gzipped(), "application/json", {
            "content-encoding": "gzip",
            vary: "accept-encoding",
        });
    }

    // Prompt templates and skills, for the message box's slash commands.
    if (third === "prompts" && method === "GET") {
        const templates = app.promptTemplates(id).map(({ name, description, argumentHint }) => ({
            name,
            description,
            ...(argumentHint === undefined ? {} : { argumentHint }),
        }));
        const catalogue = await app.skillCatalogue(id);
        const skills = catalogue.map(({ name, description }) => ({
            name: `skill:${name}`,
            description,
            argumentHint: "[what to do]",
            skill: true,
        }));

        return json(response, 200, [...templates, ...skills]);
    }

    if (third === "view" && method === "GET") {
        const requested = url.searchParams.get("path") ?? "";

        if (requested.trim() === "") {
            throw new HttpError(400, "path is required");
        }

        return json(response, 200, await app.workspace.viewFile(id, user, requested));
    }

    // A file of the session saved to the person's own machine: sent as bytes to save, never as a page to open.
    if (third === "download" && method === "GET") {
        const requested = url.searchParams.get("path") ?? "";

        if (requested.trim() === "") {
            throw new HttpError(400, "path is required");
        }

        const download = await app.workspace.downloadFile(id, user, requested);
        const fallback = download.name.replace(/[^\x20-\x7e]|["\\]/g, "_");
        const encoded = encodeURIComponent(download.name).replace(
            /['()*]/g,
            (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
        );

        response.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(download.size),
            "content-disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
            "x-content-type-options": "nosniff",
            "cache-control": "private, no-store",
        });

        // Cut off part way (the file went away, or the person stopped it): the browser sees the download fail.
        return pipeline(Readable.from(download.chunks), response).catch(() => {
            response.destroy();
        });
    }

    if (third === "changes" && fourth === "revert" && method === "POST") {
        const body = await readJson<{ path?: unknown }>(request);

        if (typeof body.path !== "string" || body.path === "") {
            throw new HttpError(400, "path is required");
        }

        await app.workspace.revertChange(id, user, body.path);

        return json(response, 200, { ok: true });
    }

    if (third === "branches" && fourth === undefined && method === "GET") {
        return json(response, 200, await app.workspace.branches(id, user));
    }

    if (third === "branch" && fourth === undefined && method === "POST") {
        return json(
            response,
            200,
            await app.workspace.switchBranch(id, user, (await readJson(request)) ?? {}),
        );
    }

    if (third === "shell" && fourth === undefined && method === "POST") {
        return json(response, 200, await app.shell.start(id, user, await readJson(request)));
    }

    if (third === "shell" && fourth !== undefined && parts[4] === "stop" && method === "POST") {
        await app.shell.stop(id, user, Number(fourth));

        return json(response, 200, { ok: true });
    }

    if (third === "background" && fourth === undefined && method === "GET") {
        app.requireSee(user, id);

        return json(response, 200, {
            tasks: (await app.background.list(id, { user })).map((item) => ({
                id: item.id,
                taskId: item.taskId,
                command: item.command,
                cwd: item.cwd,
                status: item.status,
                outcome: outcome(item),
                code: item.code ?? null,
                notify: item.notify,
                startedAt: item.startedAt,
                endedAt: item.endedAt ?? null,
                // The module that started it, from its key (`antigravity:…`): the app opens that module's own view.
                source: /^([a-z][a-z0-9-]*):/.exec(item.key ?? "")?.[1] ?? null,
            })),
        });
    }

    if (third === "background" && fourth === "jobs" && parts.length === 4 && method === "GET") {
        app.requireSee(user, id);
        const page = await app.background.jobs(id, { user });
        const now = app.now();
        const decorate = (item: (typeof page.jobs)[number]) => ({
            worker: "self",
            ...item,
            processFreshness:
                item.processObservedAt === undefined || item.processAlive === undefined
                    ? "unknown"
                    : now - item.processObservedAt > 60_000
                      ? "stale"
                      : "fresh",
        });

        return json(response, 200, {
            current: page.jobs.map(decorate),
            failures: page.recentAdverse.map(decorate),
            truncated: page.truncated,
        });
    }

    if (
        third === "background" &&
        fourth !== undefined &&
        parts[4] === "output" &&
        method === "GET"
    ) {
        app.requireSee(user, id);
        const from = Number(url.searchParams.get("from"));
        const chars = Number(url.searchParams.get("chars"));
        const read = await app.background.output(
            id,
            fourth,
            {
                ...(url.searchParams.has("from") && Number.isFinite(from) ? { from } : {}),
                ...(Number.isFinite(chars) && chars > 0 ? { chars } : {}),
            },
            { user },
        );

        if (read === undefined) {
            throw new HttpError(404, "No such background task here.");
        }

        return json(response, 200, {
            text: read.text,
            from: read.from,
            to: read.to,
            skipped: read.skipped,
            item: {
                id: read.item.id,
                status: read.item.status,
                outcome: outcome(read.item),
                code: read.item.code ?? null,
                startedAt: read.item.startedAt,
                endedAt: read.item.endedAt ?? null,
            },
        });
    }

    if (
        third === "background" &&
        fourth !== undefined &&
        parts[4] === "stop" &&
        method === "POST"
    ) {
        app.requireSee(user, id);
        app.requireSteer(user);
        const item = await app.background.byTask(id, fourth, { user });

        if (item === undefined) {
            throw new HttpError(404, "No such background task here.");
        }

        await app.background.stop(id, item.id, "person", { user });

        return json(response, 200, { ok: true });
    }

    if (third === "history" && method === "GET") {
        return json(
            response,
            200,
            await app.transcripts.history(
                id,
                Number(url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER),
                undefined,
                user.role === "owner",
            ),
        );
    }

    if (third === "context" && method === "GET") {
        return conversationContext(api, id);
    }

    if (third === "upload" && method === "POST") {
        app.requireSteer(user);

        if (Number(request.headers["content-length"] ?? 0) > MAX_UPLOAD) {
            throw new HttpError(413, "Files can be up to 50 MB");
        }

        await app.conversation(id);
        const upload = app.registerUpload(id);
        const name = safeName(url.searchParams.get("name") ?? "upload");
        let file: string | undefined;
        let size = 0;

        try {
            const directory = app.workspace.uploadDirectory(id);

            // Unique, and never written over: pasted images all arrive as image.png, often at once.
            file = join(
                directory,
                `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}-${name}`,
            );

            request.on("data", (chunk: Buffer) => {
                size += chunk.length;

                if (size > MAX_UPLOAD) {
                    request.destroy(new HttpError(413, "Files can be up to 50 MB"));
                }
            });

            try {
                await pipeline(request, createWriteStream(file, { mode: 0o600, flags: "wx" }), {
                    signal: upload.controller.signal,
                });
            } catch (error) {
                // A cut-off, aborted, or oversized upload leaves nothing behind (and a name already taken was never this upload's).
                if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
                    rmSync(file, { force: true });
                }

                if (upload.controller.signal.aborted) {
                    const reason = upload.controller.signal.reason;

                    throw reason instanceof HttpError
                        ? reason
                        : new HttpError(409, "This session was removed.");
                }

                if (error instanceof HttpError || request.complete) {
                    throw error;
                }

                throw new HttpError(400, "The upload stopped before it finished");
            }

            // Final durable tombstone check before issuing the upload descriptor: if tombstoned right as the stream ended, unlink it.
            try {
                await app.assertNotDeleted(id);
            } catch {
                rmSync(file, { force: true });

                throw new HttpError(409, "This session was removed.");
            }
        } finally {
            upload.finish();
        }

        const mime =
            String(request.headers["content-type"] ?? "") ||
            TYPES[extname(name).toLowerCase()] ||
            "application/octet-stream";
        const attachment: Attachment = {
            path: file,
            name,
            mime: mime.split(";")[0]!.trim(),
            size,
        };

        return json(response, 200, attachment);
    }

    throw new HttpError(404, "Unknown API route");
}

async function scheduleItemAction(
    api: ApiRequest,
    id: ConversationId,
    scheduleId: string,
    action: string | undefined,
    method: string,
): Promise<void> {
    if (action === "cancel" && method === "POST") {
        await api.app.commands.cancelSchedule(id, api.user, scheduleId);

        return json(api.response, 200, { ok: true });
    }

    if (action === "run" && method === "POST") {
        const ran = await api.app.commands.runSchedule(
            id,
            api.user,
            scheduleId,
            undefined,
            api.request.headers["idempotency-key"],
        );

        return json(api.response, 200, { ok: true, ...(ran === undefined ? {} : { ran }) });
    }

    if (action === "gate" && method === "PUT") {
        return setScheduleGateRoute(api, id, scheduleId);
    }

    if (action === "run-in" && method === "PUT") {
        return setScheduleRunInRoute(api, id, scheduleId);
    }

    if (action === undefined && method === "PATCH") {
        return editRoutineRoute(api, id, scheduleId);
    }

    if ((action === "pause" || action === "skip" || action === "run-early") && method === "POST") {
        return routineTimeRoute(api, id, scheduleId, action);
    }

    if (action === "move" && method === "POST") {
        return moveRoutineRoute(api, id, scheduleId);
    }

    throw new HttpError(404, "Unknown API route");
}

async function scheduleConversationRoutes(
    api: ApiRequest,
    id: ConversationId,
    fourth: string | undefined,
    fifth: string | undefined,
    sixth: string | undefined,
    method: string,
): Promise<void> {
    const { app, request, response, user } = api;

    if (fourth === undefined && method === "POST") {
        return json(response, 200, await app.commands.schedule(id, user, await readJson(request)));
    }

    if (fourth === "runs" && fifth === undefined && method === "GET") {
        const runs = await app.commands.scheduleRuns(id, user);
        const owner = user.role === "owner" && user.sessions === undefined;
        const gateLogs = owner ? await app.schedules.gateLogs(id) : undefined;

        return json(response, 200, { runs, ...(gateLogs === undefined ? {} : { gateLogs }) });
    }

    if (fourth !== undefined && sixth === undefined) {
        if (fifth === "recover" && method === "POST") {
            return recoverRoutineRoute(api, id, fourth);
        }

        if (fifth === "test" && method === "POST") {
            return testRoutineRoute(api, id, fourth);
        }

        return scheduleItemAction(api, id, fourth, fifth, method);
    }

    throw new HttpError(404, "Unknown API route");
}
