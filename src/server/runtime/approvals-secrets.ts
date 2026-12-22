import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, type Registry } from "@earendil-works/pi-durable";
import { isPrivateOwnerChat, ownerForkStillPrivate } from "../nadi/tools/turn-origin.ts";
import type { User } from "./config.ts";
import { ArtifactBodyDoc, type ArtifactMeta, ArtifactsDoc, DecisionsDoc } from "../storage/docs.ts";
import { describe, HttpError } from "./errors.ts";
import type { ApprovalRequest } from "../extension-runtime/host.ts";
import { NOT_SHOWN } from "../nadi/tools/approvals.ts";
import { PI_BOT, valueProblem, VaultUncertain } from "../access/secrets.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import { checkValues } from "../sessions/submissions/asks.ts";
import { snippet } from "../sessions/records/projection.ts";
import type { ClientConnections } from "./client-connections.ts";
import type { NadiApp, AccessInfo } from "../app.ts";

const context = BACKGROUND_CONTEXT;

type ApprovalsSecretsHost = {
    connections: ClientConnections;
    registry: () => Registry | undefined;
};

export class ApprovalsSecrets {
    readonly #app: NadiApp;
    readonly #host: ApprovalsSecretsHost;

    constructor(app: NadiApp, host: ApprovalsSecretsHost) {
        this.#app = app;
        this.#host = host;
    }

    /**
     * Why this person may not allow a call, or undefined when they may. With the "others" rule, a guest cannot allow a
     * call their own message led to; the owner always can. Denying is open to anyone who can steer.
     */
    cannotAllow(user: User, request: ApprovalRequest): string | undefined {
        if (user.role === "viewer") {
            return "You can view this session but not steer Pi.";
        }

        // Part of it is not on the card: nobody says yes to what they could not read.
        if (NOT_SHOWN.test(request.subject)) {
            return "This call is too long to show whole: deny it, and ask for it in smaller parts.";
        }

        if (request.ownerOnly && (user.role !== "owner" || user.sessions !== undefined)) {
            return "Only the owner can allow this call.";
        }

        // A question (Pi's `ask`) is answered by the person Pi works for: it asks what they want. With nobody known (a
        // bot's run, say), the owner answers it. Anyone who can steer can decline it.
        if (request.form !== undefined) {
            return (request.requestedBy ?? ownerOf(this.#app)?.id) === user.id
                ? undefined
                : "Only the person Pi works for here can answer this.";
        }

        if (this.#app.config.approvalRule !== "others" || user.role === "owner") {
            return undefined;
        }

        // Not knowing who asked is not knowing that it was someone else.
        if (request.requestedBy === undefined) {
            return "Nobody is known to have asked for this call, so only the owner can allow it.";
        }

        return request.requestedBy === user.id
            ? "Someone else has to allow a call that your message led to."
            : undefined;
    }

    async answerApproval(
        id: string,
        allow: boolean,
        user: User,
        _always = false,
        values?: unknown,
        groupCard?: { nonce?: unknown },
    ): Promise<boolean> {
        this.#app.requireSteer(user);
        const request = this.#app.approvals.all().find((each) => each.id === id);

        if (
            request === undefined ||
            (request.hostLaunch && (user.role !== "owner" || user.sessions !== undefined))
        ) {
            return false;
        }

        const answer = () => this.#resolveApproval(request, allow, user, values);
        let answered: boolean | undefined;

        if (
            this.#app.canSee(user, request.conversationId) ||
            (request.bubbleTo !== undefined &&
                user.role === "owner" &&
                user.sessions === undefined &&
                this.#app.canSee(user, request.bubbleTo))
        ) {
            answered = answer();
        } else if (groupCard !== undefined) {
            // Only the HTTP route opts in. A new Secret box after restart must not accept an old Skip.
            answered = await this.#app.groups.answerCard(request, user, () => {
                if (
                    !allow &&
                    request.secret !== undefined &&
                    groupCard.nonce !== request.secret.nonce
                ) {
                    return false;
                }

                return answer();
            });

            // No live Group card: the owner's own message in the room asked, and its card shows only there.
            if (
                answered === undefined &&
                request.secret === undefined &&
                this.#app.canOpen(user, request.conversationId)
            ) {
                answered = answer();
            }
        }

        if (!answered) {
            return false;
        }

        await this.#recordAnswer(request, allow, user);

        return true;
    }

    #resolveApproval(request: ApprovalRequest, allow: boolean, user: User, values: unknown) {
        const refused = allow ? this.#app.cannotAllow(user, request) : undefined;

        if (refused !== undefined) {
            throw new HttpError(403, refused);
        }

        // A secret is stored on its own route (`answerSecret`): an Allow here would say Stored with nothing stored.
        if (allow && request.secret !== undefined) {
            throw new HttpError(400, "Save a secret on its card.");
        }

        let given: Record<string, string> | undefined;

        // A question's answer is what was chosen, for each question: a plain Allow (from a notification, say) is not one.
        if (allow && request.form !== undefined) {
            try {
                given = checkValues(request.form.fields, values);
            } catch (error) {
                throw new HttpError(400, describe(error));
            }
        } else if (
            allow &&
            request.hostLaunch &&
            request.hostRemember !== undefined &&
            typeof values === "object" &&
            values !== null &&
            (values as { remember?: unknown }).remember === true
        ) {
            given = { remember: "1" };
        }

        return this.#app.approvals.answer(request.id, {
            allow,
            by: user.name,
            ...(given === undefined ? {} : { values: given }),
        });
    }

    /** Who said yes or no to a waiting call, on its card and in the session's activity. */
    async #recordAnswer(request: ApprovalRequest, allow: boolean, user: User): Promise<void> {
        const conversationId = request.conversationId;

        if (request.callId !== undefined) {
            const callId = request.callId;

            await this.#app.harness
                .commit(async (tx) => {
                    (await tx.doc(DecisionsDoc, conversationId)).calls[callId] = {
                        allow,
                        by: user.name,
                        userId: user.id,
                        at: Date.now(),
                        ...(request.form === undefined && request.secret === undefined
                            ? {}
                            : { ask: true as const }),
                    };
                }, context)
                .catch((error: unknown) =>
                    this.#app.log(`decision not recorded: ${describe(error)}`),
                );
        }

        // A question is answered or declined, and named by what it asks.
        const what =
            request.form === undefined && request.secret === undefined
                ? `${allow ? "allowed" : "denied"} the ${request.tool} call: ${request.subject}`
                : `${allow ? "answered" : "declined"}: ${request.reason}`;

        await this.#app.collab.activity(conversationId, user, snippet(what, 160));
    }

    /** A group box offers only its requester. Ordinary boxes offer active bots and Pi. */
    secretBotChoices(room?: ConversationId): { id: string; name: string }[] {
        const bots = this.#app.bots.list().map(({ bot }) => ({ id: bot.id, name: bot.name }));
        const groupBot =
            room === undefined ? undefined : this.#app.sessionMeta(room)?.groupRoom?.botId;

        return groupBot === undefined
            ? [...bots, { id: PI_BOT, name: "Pi" }]
            : bots.filter(({ id }) => id === groupBot);
    }

    /** Validate the requester and selected recipients against the live bot roster, not the card's snapshot. */
    #secretRecipients(requester: string, selection: unknown): string[] {
        const known = new Set(this.secretBotChoices().map((each) => each.id));

        if (!known.has(requester)) {
            throw new HttpError(409, "This bot is retired. Restore it before requesting a secret.");
        }

        const bots = Array.isArray(selection) ? [...new Set(selection)] : [];

        if (bots.length === 0) {
            throw new HttpError(400, "Tick at least one bot that may use it.");
        }

        if (!bots.every((bot) => typeof bot === "string" && known.has(bot))) {
            throw new HttpError(
                400,
                "One of the selected bots was retired or removed; untick it and try again.",
            );
        }

        return bots;
    }

    /**
     * The owner saves a Secret box: `value` goes to the vault, and the card is answered `{allow, by}` with no value.
     * Everything from the pending check to the answer is synchronous, so a Skip, an expiry or a second Save cannot come
     * in between: whichever runs first wins, and the vault is written only while this card still waits.
     */
    answerSecret(
        id: string,
        body: { nonce?: unknown; value?: unknown; bots?: unknown },
        user: User,
    ) {
        this.#app.requireSteer(user);
        const problem = valueProblem(body.value);

        if (problem !== undefined) {
            throw new HttpError(400, problem);
        }

        const request = this.#app.approvals.all().find((each) => each.id === id);

        if (request?.secret === undefined || body.nonce !== request.secret.nonce) {
            throw new HttpError(404, "That Secret box is no longer waiting.");
        }

        const save = (botId?: string) =>
            this.#saveSecret(request, body.value as string, body.bots, user, botId);

        if (this.#app.canSee(user, request.conversationId)) {
            return this.#finishSecret(request, user, save());
        }

        return this.#app.groups.answerCard(request, user, save).then((outcome) => {
            if (outcome === undefined) {
                throw new HttpError(404, "That Secret box is no longer waiting.");
            }

            this.#finishSecret(request, user, outcome);
        });
    }

    #saveSecret(
        request: ApprovalRequest,
        value: string,
        selection: unknown,
        user: User,
        groupBot?: string,
    ) {
        const refused = this.#app.cannotAllow(user, request);

        if (refused !== undefined) {
            throw new HttpError(403, refused);
        }

        const room = request.conversationId;

        if (
            !ownerForkStillPrivate(this.#app, room, user) ||
            (groupBot !== undefined &&
                (ownerOf(this.#app)?.id !== user.id || !isPrivateOwnerChat(this.#app, user, room)))
        ) {
            throw new HttpError(403, "This Secret box requires a private owner bot session.");
        }

        const bots = this.#secretRecipients(request.secret!.bot, selection);

        if (groupBot !== undefined && (bots.length !== 1 || bots[0] !== groupBot)) {
            throw new HttpError(
                400,
                "A group Secret box can only give the secret to the requesting bot.",
            );
        }

        // Secrets turned off: nothing may be stored from a card it left behind. Skip still answers it.
        if (this.#host.registry()?.snapshot().extension("noid-secrets") === undefined) {
            throw new HttpError(409, "Secrets are turned off: skip this box.");
        }

        let outcome: "stored" | "exists" | "env-conflict" | "uncertain";

        try {
            outcome = this.#app.secretVault.create(request.secret!.name, {
                value,
                bots,
                by: "box",
                call: request.id,
            });
        } catch (error) {
            // Fs and vault errors name paths, never the value.
            this.#app.log(`secret not stored: ${describe(error)}`);

            if (!(error instanceof VaultUncertain)) {
                throw new HttpError(500, "The secret could not be stored. Nothing was saved.");
            }

            // In place, but maybe not on disk: the tool reads the vault and reports what it finds.
            outcome = "uncertain";
        }

        // `exists` too: the tool reads the vault, sees another call's entry, and says so.
        this.#app.approvals.answer(request.id, { allow: true, by: user.name });

        return outcome;
    }

    #finishSecret(
        request: ApprovalRequest,
        user: User,
        outcome: "stored" | "exists" | "env-conflict" | "uncertain",
    ) {
        void this.#recordAnswer(request, true, user).catch((error: unknown) =>
            this.#app.log(`secret answer not recorded: ${describe(error)}`),
        );

        if (outcome === "uncertain") {
            throw new HttpError(
                500,
                "It may have been stored: ask the bot to run list_secrets before pasting it again.",
            );
        }

        if (outcome === "exists") {
            throw new HttpError(
                409,
                `${request.secret!.name} is already stored: ask the bot to run list_secrets.`,
            );
        }

        if (outcome === "env-conflict") {
            throw new HttpError(409, "That name is already held by a workspace env variable.");
        }
    }

    /** The owner changes what someone may do: their role, or which session they may open. */
    setAccess(owner: User, userId: string, patch: { role?: unknown; sessions?: unknown }): void {
        if (owner.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const target = this.#app.config.userById(userId);

        if (target === undefined) {
            throw new HttpError(404, "No such person");
        }

        if (target.role === "owner") {
            throw new HttpError(400, "The owner can do everything");
        }

        const change: { role?: "guest" | "viewer"; sessions?: string[] | undefined } = {};

        if (patch.role !== undefined) {
            if (patch.role !== "guest" && patch.role !== "viewer") {
                throw new HttpError(400, "role must be guest or viewer");
            }

            change.role = patch.role;
        }

        if (patch.sessions !== undefined) {
            if (patch.sessions === null) {
                change.sessions = undefined;
            } else if (
                Array.isArray(patch.sessions) &&
                patch.sessions.every(
                    (each) => this.#app.sessionCatalogue()[String(each)] !== undefined,
                )
            ) {
                change.sessions = patch.sessions.map(String);
            } else {
                throw new HttpError(400, "sessions must be null or a list of session ids");
            }
        }

        this.#app.config.updateUser(userId, change);
        const updated = this.#app.config.userById(userId);

        for (const client of [...this.#app.clients]) {
            if (client.user.id !== userId || updated === undefined) {
                continue;
            }

            this.#host.connections.pruneWatches([client]);

            if (
                client.conversationId !== undefined &&
                !this.#app.canOpen(updated, client.conversationId)
            ) {
                this.#host.connections.evict(client, "This session is no longer shared with you.");
            }

            for (const id of client.peeks ?? []) {
                if (!this.#app.canOpen(updated, id)) {
                    client.peeks?.delete(id);
                    this.#host.connections.unpeek(client, id);
                }
            }
        }

        void this.#host.connections
            .refreshUser(userId)
            .catch((error: unknown) => this.#host.connections.refreshFailed(error));
        this.#host.connections.peopleChanged();
    }

    removeUser(owner: User, userId: string): void {
        if (owner.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (this.#app.config.userById(userId)?.role === "owner") {
            throw new HttpError(400, "The owner cannot be removed");
        }

        this.#forget(userId);
    }

    /**
     * How other devices reach this server, from the launcher. People who signed in through another Cloudflare quick
     * tunnel can never sign in again (its address is gone, and their cookie works only there), so they are removed.
     */
    setReach(access: AccessInfo | undefined): void {
        this.#app.access = access;
        let current: string | undefined;

        try {
            current = access?.url === undefined ? undefined : new URL(access.url).host;
        } catch {}

        for (const user of [...this.#app.config.users]) {
            if (user.role !== "owner" && user.tunnel !== undefined && user.tunnel !== current) {
                this.#forget(user.id);
            }
        }
    }

    #forget(userId: string): void {
        this.#app.config.removeUser(userId);
        this.#app.pushStore?.removeUser(userId);

        // Their open tabs end now; reconnecting fails, so they land on the sign-in screen.
        for (const client of [...this.#app.clients]) {
            if (client.user.id !== userId) {
                continue;
            }

            client.send("closing", {});
            this.#app.detach(client);
            client.close?.();
        }

        this.#host.connections.peopleChanged();
    }

    async artifactBody(id: ConversationId, artifact: string, version: number | undefined) {
        const index = await this.#app.harness.snapshot(ArtifactsDoc, id, context);
        const meta = index?.items[artifact] as ArtifactMeta | undefined;

        if (meta === undefined) {
            throw new HttpError(404, "No such artifact");
        }

        const chosen =
            version === undefined
                ? meta.versions.at(-1)
                : meta.versions.find((each) => each.version === version);

        if (chosen === undefined) {
            throw new HttpError(404, "No such version");
        }

        const body = await this.#app.harness.snapshot(
            ArtifactBodyDoc,
            id,
            `${artifact}@${chosen.version}`,
            context,
        );

        if (body === undefined) {
            throw new HttpError(404, "Artifact content is missing");
        }

        return { meta, version: chosen.version, content: body.content };
    }
}
