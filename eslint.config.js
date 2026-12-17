import stylistic from "@stylistic/eslint-plugin";
import prettier from "eslint-config-prettier/flat";
import tseslint from "typescript-eslint";

// Prettier handles layout. Check structural limits and browser assertions here.
export default [
    {
        ignores: [
            "node_modules/**",
            "docs-site/dist/**",
            "docs-site/.astro/**",
            ".worktrees/**",
            ".scratch/**",
            // Coordination files and labs, as in .prettierignore
            "tasks/**",
            "result/**",
            "result-*/**",
        ],
    },
    {
        files: ["**/*.{ts,tsx}"],
        languageOptions: {
            parser: tseslint.parser,
        },
    },
    {
        files: ["test/**/*.test.ts"],
        rules: {
            "no-restricted-syntax": [
                "error",
                {
                    selector:
                        'ExpressionStatement > AwaitExpression > CallExpression[callee.property.name="waitFor"] > ObjectExpression > Property[key.name=/^(selector|text)$/]',
                    message:
                        "BrowserPage.waitFor returns false on timeout. Assert the result or handle it explicitly.",
                },
                {
                    selector:
                        ':matches(CallExpression[callee.name="Boolean"], CallExpression[callee.object.name="assert"][callee.property.name="ok"]) > AwaitExpression > CallExpression[callee.property.name="evaluate"]',
                    message:
                        'BrowserPage.evaluate returns strings, including "false". Compare the result or parse JSON.',
                },
            ],
        },
    },
    prettier,
    {
        files: ["**/*.{js,mjs,cjs,ts,tsx}"],
        plugins: {
            "@stylistic": stylistic,
        },
        rules: {
            curly: ["error", "all"],
            // Size limits for new code; existing cases live in eslint-suppressions.json.
            "max-depth": ["error", 4],
            "max-params": ["error", 6],
            "max-nested-callbacks": ["error", 3],
            "@stylistic/padding-line-between-statements": [
                "error",
                { blankLine: "always", prev: "directive", next: "*" },
                { blankLine: "any", prev: "directive", next: "directive" },
                { blankLine: "always", prev: ["const", "let", "var"], next: "*" },
                {
                    blankLine: "any",
                    prev: ["const", "let", "var"],
                    next: ["const", "let", "var"],
                },
                {
                    blankLine: "always",
                    prev: "*",
                    next: ["block-like", "return", "throw"],
                },
                { blankLine: "always", prev: "block-like", next: "*" },
            ],
        },
    },
];
