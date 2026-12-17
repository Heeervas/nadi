import { cleanUp, openApp, owner, scriptedModel } from "../../helpers.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { makeStrictJsonSchema } from "@earendil-works/pi-ai/api/constrained-sampling";
import { compile, obj, type Schema } from "@earendil-works/pi-schema";

after(cleanUp);

test("built-in tool enums are typed strings accepted by strict sampling and runtime validation", async (t) => {
    const app = await openApp(scriptedModel());

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "antigravity.ts", true);
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    const tools = new Map(app.registeredTools().map(({ tool }) => [tool.name, tool.parameters]));
    const fields = {
        team: ["action", "thinking"],
        bot_delegate: ["action"],
        antigravity: ["action"],
        background: ["action"],
        browser: ["action"],
        memory: ["action", "scope"],
        schedule: ["action"],
        gate: ["action", "eventKind"],
        routine: ["action", "budgetUnit"],
        watch_pr: ["action"],
        webhook: ["action"],
        computer_maintenance: ["action"],
    };

    for (const [tool, keys] of Object.entries(fields)) {
        const properties = (tools.get(tool) as { properties?: Record<string, Schema> } | undefined)
            ?.properties;

        for (const key of keys) {
            const field = properties?.[key];
            const label = `${tool}.${key}`;

            assert.ok(field, label);
            // Isolate each enum: other fields can intentionally use schemas outside the strict subset.
            assert.doesNotThrow(() => makeStrictJsonSchema(obj({ [key]: field })), label);
            assert.equal(field.type, "string", label);
            assert.ok(Array.isArray(field.enum) && field.enum.length > 0, label);
            assert.equal(field.anyOf, undefined, label);
            assert.ok(field.description, label);
            const check = compile(field).check;

            assert.ok(
                field.enum.every((value) => typeof value === "string" && check(value)),
                label,
            );
            assert.equal(check("__not_an_enum_member__"), false, label);
        }
    }
});
