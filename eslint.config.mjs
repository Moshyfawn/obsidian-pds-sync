import { defineConfig, globalIgnores } from "eslint/config";
import esX from "eslint-plugin-es-x";
import obsidianmd from "eslint-plugin-obsidianmd";
import oxlint from "eslint-plugin-oxlint";

export default defineConfig([
  globalIgnores(["main.js", "*.config.mjs", "**/*.test.ts"]),
  ...obsidianmd.configs.recommended,
  { languageOptions: { parserOptions: { projectService: true } } },
  {
    files: ["src/**/*.ts"],
    extends: [
      esX.configs["flat/restrict-to-es2022"],
      esX.configs["flat/restrict-to-es2022-intl-api"],
    ],
  },
  ...(await oxlint.buildFromConfigFile("./.oxlintrc.json")),
]);
