import { readFileSync } from "node:fs";
import { findBrowser } from "../../src/server/browser/discovery.ts";

const CHROME_PATTERN = /\b(?:uiFixture|new Browsers|openBrowser)\b/;

export const isE2eFile = (file: string) => file.startsWith("test/e2e/");
export const isDockerFile = (file: string) => file.endsWith(".docker.test.ts");

export function isHeavyFile(file: string) {
    if (isE2eFile(file) || isDockerFile(file)) {
        return true;
    }

    try {
        return CHROME_PATTERN.test(readFileSync(file, "utf8"));
    } catch {
        return false;
    }
}

export function coverageSummary(
    files: string[],
    mode: "full" | "scoped",
    env: NodeJS.ProcessEnv = process.env,
    heavy = files.filter(isHeavyFile).length,
) {
    const e2e = files.filter(isE2eFile).length;
    const docker = files.filter(isDockerFile).length;
    const fields = [
        `[test-coverage] mode=${mode} selected=${files.length} e2e=${e2e} heavy=${heavy} docker=${docker}`,
    ];

    if (heavy) {
        fields.push(findBrowser(env) ? "browser=chromium" : "browser=UNVERIFIED(no-chromium)");
    }

    if (docker) {
        fields.push(env.NADI_TEST_DOCKER ? "docker=enabled" : "docker=UNVERIFIED(opt-in-unset)");
    }

    return fields.join(" ");
}
