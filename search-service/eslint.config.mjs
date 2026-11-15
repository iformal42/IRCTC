import js from "@eslint/js";
import globals from "globals";
import prettier from "eslint-config-prettier";

export default [
  {
    ignores: ["node_modules/", "generated/", "dist/", "coverage/", "logs/"],
  },
  js.configs.recommended,
  {
    files: ["**/*.{js,mjs,cjs}"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: globals.node,
    },
    rules: {
      "no-unused-vars": [
        "warn",
        {
          // Express error handlers must declare all 4 params (err, req, res, next)
          args: "none",
          varsIgnorePattern: "^_",
          caughtErrors: "none",
        },
      ],
      "no-console": "warn",
      eqeqeq: ["error", "always"],
      "prefer-const": "error",
      "no-var": "error",
      "no-return-await": "off",
      "require-await": "off",
    },
  },
  // Must be last: turns off ESLint rules that conflict with Prettier.
  prettier,
];
