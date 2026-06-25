import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
    },
    rules: {
      // Pure helpers and context hooks are intentionally colocated with the
      // components (and unit tests) that use them. Splitting every file just to
      // satisfy Fast Refresh ergonomics isn't worth it here.
      'react-refresh/only-export-components': 'off',

      // Reading the current time during render is deliberate for the live
      // timelines/cards — the "impurity" the rule warns about is the point.
      'react-hooks/purity': 'off',

      // Synchronous setState inside data-sync/guard effects is the established
      // pattern in this app; the recommended rule is stricter than we need.
      'react-hooks/set-state-in-effect': 'off',

      // Honor the underscore-prefix convention for intentionally-unused bindings.
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
      }],

      // Best-effort localStorage reads use empty catch blocks on purpose.
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // Playwright e2e files aren't React. The fixture callback's `use` parameter
    // (e.g. `async ({ page }, use) => { await use(value) }`) trips
    // react-hooks/rules-of-hooks as though it were React's `use` hook.
    files: ['e2e/**/*.{ts,tsx}'],
    rules: {
      'react-hooks/rules-of-hooks': 'off',
    },
  },
])
