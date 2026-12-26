import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import { createNodeResolver } from "eslint-plugin-import-x/node-resolver";
import noCycle from "eslint-plugin-import-x/rules/no-cycle";
import globals from "globals";
import ts from "typescript-eslint";

import { plugins, sourceRules, toolingRules } from "./eslint.config.base.mjs";

// WORKAROUND: typescript-eslint needs the TypeScript 6 API, which TypeScript 7 does not ship
// (https://github.com/typescript-eslint/typescript-eslint/issues/10940). `typescript` aliases
// @typescript/typescript6 for it, and the type checks run tsc from the `typescript-7` alias.

const TS_FILES = ["**/*.ts"];
const TOOLING_FILES = ["**/*.mjs", "test/**/*.ts"];
const TEST_FILES = ["test/**/*.ts"];

export default defineConfig(
  {
    ignores: [".git/", ".worktrees/", "coverage/", "dist/", "node_modules/"],
  },
  js.configs.recommended,
  ts.configs.recommended,
  {
    files: TS_FILES,
    languageOptions: {
      globals: { ...globals.node },
      sourceType: "module",
    },
    plugins,
    rules: {
      ...sourceRules,
      "@typescript-eslint/no-import-type-side-effects": "error",
      "@typescript-eslint/no-extraneous-class": "error",
      "@typescript-eslint/no-useless-constructor": "error",
      "@typescript-eslint/no-useless-empty-export": "error",
      // A leading underscore marks a parameter that a signature requires.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/prefer-literal-enum-member": "error",
      "@typescript-eslint/prefer-function-type": "error",
      "@typescript-eslint/no-invalid-void-type": "error",
      "@typescript-eslint/adjacent-overload-signatures": "error",
      "@typescript-eslint/no-use-before-define": [
        "error",
        { functions: false, classes: false, variables: false, typedefs: false },
      ],
      "no-sequences": "error",
      "no-extra-label": "error",
      "no-lone-blocks": "error",
      "no-unneeded-ternary": "error",
      "no-undef-init": "error",
      "prefer-numeric-literals": "error",
      "prefer-regex-literals": "error",
      "no-inner-declarations": "error",
      "no-eval": "error",
      "no-script-url": "error",
      "prefer-exponentiation-operator": "error",
      "no-labels": "error",
      "no-label-var": "error",
      "no-octal-escape": "error",
      "no-proto": "error",
      "no-restricted-globals": [
        "error",
        { name: "isFinite", message: "Use Number.isFinite instead." },
      ],
      // Schema declarations, contracts and printed reports give these keys meaning.
      "sort-keys": "off",
    },
  },
  {
    files: ["**/*.ts", "**/*.mjs"],
    plugins: { "import-x": { rules: { "no-cycle": noCycle } } },
    rules: { "import-x/no-cycle": "error" },
    settings: {
      "import-x/extensions": [".ts", ".mjs", ".js"],
      "import-x/resolver-next": [
        createNodeResolver({ extensions: [".ts", ".mjs", ".js"] }),
      ],
    },
  },
  {
    files: TOOLING_FILES,
    languageOptions: {
      globals: { ...globals.node },
      sourceType: "module",
    },
    plugins,
    rules: toolingRules,
  },
  {
    files: TEST_FILES,
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
);
