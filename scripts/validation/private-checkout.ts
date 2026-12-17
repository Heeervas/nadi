import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Whether `root` is the private maintainer checkout rather than the public export: judged by its
 * landing config, which `scripts/export-public` leaves out, never by the absence of an owner-only test.
 */
export const isPrivateCheckout = (root = ".") => existsSync(join(root, "wheelsdown.toml"));
