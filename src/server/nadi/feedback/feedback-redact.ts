const REDACTED = "[REDACTED]";
const SANITIZATION_ERROR = "Feedback sanitization failed; report was not saved.";
const HEADERS = "authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token";
const SECRET_KEYS = `api[_-]?key|(?:access|refresh|id)[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|pwd|secret|token|${HEADERS}`;

export const TOOL_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
// Providers join item IDs with `|` (e.g. `call_x|fc_y`); keep it literal, never a separator.
export const CALL_ID = /^[a-zA-Z0-9_.:|-]{1,256}(?:\/c[1-9]\d{0,2})?$/;

// Adapted from title redaction; tool diagnostics can include entire headers and URLs.
function redact(text: string): string {
    return text
        .replace(/\r\n?/g, "\n")
        .replace(
            /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
            (char) => (char === "\t" ? " " : ""),
        )
        .replace(
            /-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/gi,
            REDACTED,
        )
        .replace(
            new RegExp(
                `["']?\\b(?:${HEADERS})["']?\\s*:\\s*(?!\\[REDACTED\\])(?:\\[[\\s\\S]*?(?:\\]|$)|\\{[\\s\\S]*?(?:\\}|$))`,
                "gi",
            ),
            REDACTED,
        )
        .replace(
            new RegExp(`\\b(${HEADERS})[ \\f]*:[^\\n]*(?:\\n[ \\t]+[^\\n]*)*`, "gi"),
            `$1: ${REDACTED}`,
        )
        .replace(/\b(?:Bearer|Basic)\s+(?!\[REDACTED\](?:$|[\s,;"']))[^\s,;]+/gi, REDACTED)
        .replace(
            /\b(?:sk-|gh[op]_|github_pat_|xox[baprs]-|npm_|pypi-)[\w-]+|\bAIza[\w-]{20,}|\bAKIA[A-Z0-9]{16}/gi,
            REDACTED,
        )
        .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, REDACTED)
        .replace(/\b(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, `$1${REDACTED}@`)
        .replace(
            /([?&](?:token|api_key|apikey|key|secret|password|access_token|sig|signature)=)[^&\s#'"]+/gi,
            `$1${REDACTED}`,
        )
        .replace(
            new RegExp(
                `\\b(?:${SECRET_KEYS})["']?\\s*[:=]\\s*(?!\\s|\\[REDACTED\\](?:$|[\\s,;&}]))(?:"(?:\\\\.|[^"\\\\\\n])*(?:"|(?=\\n|$))|'(?:\\\\.|[^'\\\\\\n])*(?:'|(?=\\n|$))|[^\\s,;&}]+)`,
                "gi",
            ),
            REDACTED,
        );
}

function assertRedacted(text: string): void {
    const headerValue = new RegExp(
        `\\b(?:${HEADERS})["']?[^\\S\\n]*:[^\\S\\n]*(?![^\\S\\n]|\\[REDACTED\\][^\\S\\n]*(?:\\n|$))[^\\s]`,
        "i",
    );

    if (
        /-{3,}\s*BEGIN\s+[\w ]*PRIVATE\s+KEY\b/i.test(text) ||
        /\b(?:Bearer|Basic)\s+(?!\s|\[REDACTED\](?:$|[\s,;"']))\S/i.test(text) ||
        headerValue.test(text)
    ) {
        throw new Error(SANITIZATION_ERROR);
    }
}

export function sanitizeFeedbackText(text: string, limit: number): string {
    try {
        const clean = redact(text);

        assertRedacted(clean);

        if (clean.length <= limit) {
            return clean;
        }

        const suffix = "\n… [truncated]";
        let prefix = clean.slice(0, limit - suffix.length);

        // A cut can bisect a redaction marker or leave a partial auth/header/key expression.
        // Drop that last line rather than present an ambiguous redaction or alter the retained text.
        const marker = clean.lastIndexOf(REDACTED, prefix.length - 1);

        if (marker >= 0 && marker + REDACTED.length > prefix.length) {
            prefix = prefix.slice(0, marker);
        }

        if (redact(prefix) !== prefix) {
            prefix = prefix.slice(0, Math.max(0, prefix.lastIndexOf("\n")));
        }

        const clipped = prefix + suffix;

        assertRedacted(clipped);

        return clipped;
    } catch {
        throw new Error(SANITIZATION_ERROR);
    }
}

/** Identifiers must remain exact; omit or reject them, never save a redacted alias. */
export function safeFeedbackIdentifier(value: string, limit: number): boolean {
    try {
        return value.length <= limit && sanitizeFeedbackText(value, limit) === value;
    } catch {
        return false;
    }
}
