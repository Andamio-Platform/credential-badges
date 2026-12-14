import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    // archive/ is the retired OB 3.0 spike, kept for reference; it is not linted or type-checked.
    ignores: ["archive/**", "**/node_modules/"],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ["**/*.{js,ts}"],
    rules: {
      "no-empty": ["error", { allowEmptyCatch: false }],
      // The typescript-eslint rule below replaces it, with the `_` exceptions.
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      // Off: JSON response bodies and untyped third-party modules (JSON-LD,
      // @digitalbazaar/*) are handled as `any` at the boundary; typing each one is a
      // refactor beyond the type-check and lint gate.
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  // Node: the build, signing, issuer and tooling packages.
  {
    files: ["imaging/**", "issuer-service/**", "tools/**", "signing/**", "keys/**"],
    languageOptions: { globals: globals.node },
  },
  // Browser: the <andamio-badge> web component runs in a page.
  {
    files: ["web-component/**"],
    languageOptions: { globals: globals.browser },
  },
);
