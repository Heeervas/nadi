import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const directory = (path) => statSync(path, { throwIfNoEntry: false })?.isDirectory();

export function findWebKitRuntime(env = process.env) {
    const dir = env.NADI_WEBKIT_DIR;

    if (dir && directory(join(dir, "node_modules/playwright-core"))) {
        return { kind: "native", dir };
    }

    const image = env.NADI_WEBKIT_IMAGE || "nadi-webkit:local";
    const cacheDir = resolve(
        env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), ".cache/ms-playwright"),
    );

    if (!directory(cacheDir)) {
        return null;
    }

    const probe = spawnSync("docker", ["image", "inspect", image], {
        stdio: "ignore",
        timeout: 5000,
    });

    return probe.status === 0 ? { kind: "docker", image, cacheDir } : null;
}

/** Keep the event loop free to serve the app. The script writes one JSON result to stdout. */
export async function runWebKitScript(runtime, scriptSource, env = {}) {
    const name = `nadi-webkit-${randomUUID()}`;
    const options = { env: { ...process.env, ...env }, timeout: 45000, killSignal: "SIGKILL" };
    const node = ["--input-type=commonjs", "-e", scriptSource];
    let output;

    try {
        if (runtime.kind === "native") {
            output = await run(process.execPath, node, { ...options, cwd: runtime.dir });
        } else {
            const args = [
                "run",
                "--rm",
                "--name",
                name,
                "--ipc=host",
                "--network=host",
                "-v",
                `${runtime.cacheDir}:/root/.cache/ms-playwright:ro`,
                ...Object.keys(env).flatMap((key) => ["-e", key]),
                runtime.image,
                "node",
                ...node,
            ];

            output = await run("docker", args, options);
        }

        return JSON.parse(output.stdout);
    } catch (error) {
        // Killing the Docker client on timeout does not stop its container.
        if (runtime.kind === "docker" && error.killed) {
            await run("docker", ["rm", "-f", name], { timeout: 5000 });
        }

        throw new Error(`WebKit script failed: ${error.stderr || output?.stderr || error.message}`);
    }
}
