import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../../src/server/http.ts";
import {
    type App,
    cleanUp,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "../../helpers.ts";

after(cleanUp);

const results: string[] = [];
// "CALL <tool> <json>" calls that tool with that JSON; its receipt is kept in `results`.
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const call = /CALL (\S+) (.*)$/s.exec(text);

    if (role === "user" && call) {
        return fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!))], {
            stopReason: "toolUse",
        });
    }

    if (role === "toolResult") {
        results.push(text);
    }

    return fauxAssistantMessage("Done.");
});

async function call(app: App, id: ConversationId, tool: string, args: object) {
    await say(app, id, `CALL ${tool} ${JSON.stringify(args)}`);

    return results.at(-1)!;
}

test("a widget card's route serves its chat's latest HTML artifact to the owner, and refuses non-HTML, others' chats and gone sources", async (t) => {
    const app = await openApp(model, join(root, "radar-widget"));
    const chat = await newSession(app);
    const other = await newSession(app);

    await loadTools(app, chat, "radar_card", "artifact");
    await loadTools(app, other, "artifact");

    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };

    const get = async (path: string, token = app.config.ownerToken) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/x/nadi-radar/${path}`, {
            headers: { authorization: `Bearer ${token}`, "x-nadi": "1" },
        });

        return { status: response.status, json: (await response.json()) as Record<string, any> };
    };

    const page = (title: string) => ({ id: "bolsa", title, content: `<h1>${title}</h1>` });

    await call(app, chat, "artifact", page("v1"));
    await call(app, other, "artifact", page("elsewhere"));
    await call(app, chat, "artifact", page("v2"));

    const { cardId } = JSON.parse(
        await call(app, chat, "radar_card", {
            op: "upsert",
            title: "Bolsa",
            renderMode: "widget",
            artifactId: "bolsa",
            data: { price: 42 },
        }),
    );
    const widget = `cards/${cardId}/widget/${chat}`;
    const served = await get(widget);

    // The latest version of the card's own chat's artifact, never the same id in another chat.
    assert.equal(served.status, 200);
    assert.deepEqual(
        { ...served.json, updatedAt: typeof served.json.updatedAt, chat: typeof served.json.chat },
        {
            artifactId: "bolsa",
            version: 2,
            html: "<h1>v2</h1>",
            updatedAt: "number",
            data: { price: 42 },
            chat: "string",
        },
    );
    assert.equal((await get(`cards/${cardId}/widget/${other}`)).status, 404);
    assert.equal((await get(`cards/rc-missing/widget/${chat}`)).status, 404);

    // A new version that is not HTML stops it on the next read.
    await call(app, chat, "artifact", { ...page("notes"), type: "markdown" });
    assert.deepEqual(await get(widget), { status: 409, json: { error: "not-html" } });
    await call(app, chat, "artifact", { ...page("v4"), type: "html" });
    assert.equal((await get(widget)).json.html, "<h1>v4</h1>");

    // A declarative card has no widget, and a card whose artifact is gone says so.
    const plain = JSON.parse(
        await call(app, chat, "radar_card", { op: "upsert", title: "Plain", artifactId: "bolsa" }),
    );

    assert.equal((await get(`cards/${plain.cardId}/widget/${chat}`)).status, 404);

    const ghost = JSON.parse(
        await call(app, chat, "radar_card", {
            op: "upsert",
            title: "Ghost",
            renderMode: "widget",
            artifactId: "never-made",
        }),
    );

    assert.deepEqual(await get(`cards/${ghost.cardId}/widget/${chat}`), {
        status: 404,
        json: { error: "missing" },
    });

    // A guest who may see the card's chat still never reads its widget: the route is the owner's alone.
    const guest = app.config.addUser(`Guest ${crypto.randomUUID()}`, "guest", [String(chat)]);

    assert.equal(app.canSee(guest.user, chat), true);
    assert.equal((await get(widget, guest.token)).status, 404);

    // Its source chat archived, the widget still runs; removed, the card stays but its widget does not run.
    await app.commands.updateSession(chat, owner(app), { archived: true });
    assert.equal((await get(widget)).json.html, "<h1>v4</h1>");
    assert.equal((await app.sessionCleanup.remove(owner(app).id, [Number(chat)]))[0]?.done, true);
    assert.equal((await get(`cards/${cardId}`)).status, 200);
    assert.equal((await get(widget)).status, 404);
});
