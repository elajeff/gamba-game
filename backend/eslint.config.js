import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import globals from "globals";

// Paths are relative to the repository root, where the lint script runs ESLint.
export default defineConfig(
  { ignores: ["**/.wrangler/"] },
  js.configs.recommended,
  { files: ["*.js"], languageOptions: { globals: globals.browser } },
  { files: ["backend/src/**"], languageOptions: { globals: { ...globals.worker, WebSocketPair: "readonly" } } },
  { files: ["backend/eslint.config.js", "backend/test/**", "tests/**", "tools/**"], languageOptions: { globals: globals.node } },
  { files: ["backend/test-browser/**"], languageOptions: { globals: { ...globals.node, ...globals.browser } } }
);
