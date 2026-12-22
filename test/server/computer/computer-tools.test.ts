// What the bot preamble says the shared computer has must be what computer/Dockerfile installs (rakazo 20e9e989f).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { COMPUTER_TOOLS } from "../../../src/server/extensions/prompt.ts";
import { planImage } from "../../../src/server/nadi/computer/computer-image.ts";
import { EMPTY_PACKAGES } from "../../../src/server/nadi/computer/computer-packages.ts";

const dockerfile = readFileSync(new URL("../../../computer/Dockerfile", import.meta.url), "utf8");

test("every tool the preamble names is in the computer image", () => {
    // name in the preamble → what the Dockerfile installs it as
    const packages: Record<string, string> = {
        git: "git",
        ssh: "openssh-client",
        curl: "curl",
        jq: "jq",
        unzip: "unzip",
        file: "file",
        "build-essential": "build-essential",
        ffmpeg: "ffmpeg",
        ImageMagick: "imagemagick",
        pandoc: "pandoc",
        poppler: "poppler-utils",
        openpyxl: "python3-openpyxl",
        python3: "python3",
        Chromium: "chromium",
    };

    for (const [named, pkg] of Object.entries(packages)) {
        assert.ok(COMPUTER_TOOLS.includes(named), `preamble names ${named}`);
        assert.match(
            dockerfile,
            new RegExp(`^\\s+${pkg} \\\\$`, "m"),
            `Dockerfile installs ${pkg}`,
        );
    }

    assert.match(dockerfile, /uv-\$\{uv_arch\}/, "uv is installed");
    assert.match(dockerfile, /gh_/, "gh is installed");
    assert.match(dockerfile, /^USER 1000:1000$/m, "runs unprivileged");
    assert.doesNotMatch(dockerfile, /^\s+(sudo|python3-pip) \\$/m, "no sudo, no pip");
});

test("the fresh image ships the advertised commands without renaming the stored publishing skill key", () => {
    const skill = readFileSync(
        new URL("../../../computer/app-skills/nadi-app-publishing/SKILL.md", import.meta.url),
        "utf8",
    );
    const bridge = readFileSync(
        new URL("../../../computer/cdp-bridge.py", import.meta.url),
        "utf8",
    );

    assert.match(dockerfile, /^COPY --chmod=755 nadi-browser \/usr\/local\/bin\/nadi-browser$/m);
    assert.match(dockerfile, /^COPY --chmod=755 desktop-tree\.py \/opt\/nadi\/desktop-tree\.py$/m);
    assert.match(dockerfile, /^\s+at-spi2-core \\$/m);
    assert.match(dockerfile, /^\s+python3-pyatspi \\$/m);
    assert.match(dockerfile, /^\s+libatk-adaptor \\$/m);
    assert.match(dockerfile, /^\s+x11-utils \\$/m);
    assert.match(dockerfile, /^COPY --chmod=755 nadi-packages\.py \/opt\/nadi\/nadi-packages$/m);
    assert.match(dockerfile, /^COPY --chown=0:0 app-skills\/ \/opt\/nadi-app-skills\/$/m);
    assert.match(dockerfile, /^COPY --chown=0:0 nadi-skills\/ \/opt\/nadi-skills\/$/m);
    assert.match(COMPUTER_TOOLS, /\bnadi-packages install npm\b/);
    assert.match(bridge, /^\s*\["nadi-browser"\],$/m);
    assert.match(skill, /^name: noid-app-publishing$/m);
    assert.doesNotMatch(skill, /\/opt\/noid\b|\/home\/noid\b/);
});

test("the fresh image bundles the built-in om skill and its references into /opt/nadi-skills", () => {
    const omSkill = readFileSync(new URL("../../../skills/om/SKILL.md", import.meta.url), "utf8");
    const plan = planImage(
        fileURLToPath(new URL("../../../computer", import.meta.url)),
        "linux/amd64",
        EMPTY_PACKAGES,
    );
    const names = new Set(plan.files.map(({ name }) => name));

    assert.match(omSkill, /^name: om$/m);
    assert.ok(names.has("desktop-tree.py"), "planImage includes desktop-tree.py");
    assert.ok(names.has("nadi-skills/om/SKILL.md"));
    assert.ok(names.has("nadi-skills/om/references/bots-and-orchestration.md"));
    assert.ok(names.has("nadi-skills/om/references/bot-staffing.md"));
    assert.ok(names.has("nadi-skills/om/references/tools-and-mcp.md"));
    assert.ok(names.has("nadi-skills/om/references/routines-and-triggers.md"));
    assert.ok(names.has("nadi-skills/om/references/computer-and-workspaces.md"));
    assert.ok(names.has("nadi-skills/om/references/customizing-and-extending.md"));
    assert.ok(names.has("nadi-skills/om/references/troubleshooting.md"));

    for (const skill of [
        "agent-team-orchestration",
        "skill-optimizer",
        "workspace-organization",
        "systematic-debugging",
        "code-review-and-change-brief",
        "source-backed-research",
        "channel-copywriting",
        "web-monitoring",
        "radar-design",
    ]) {
        assert.ok(names.has(`nadi-skills/${skill}/SKILL.md`), `expected bundled skill ${skill}`);
    }
});
