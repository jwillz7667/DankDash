// @ts-check
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import importPlugin from 'eslint-plugin-import';
import unusedImports from 'eslint-plugin-unused-imports';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/**
 * Shared ESLint flat config for the DankDash monorepo.
 *
 * Per-package eslint.config.js files import this and may layer on
 * package-specific overrides. Do NOT loosen rules in package configs;
 * if a rule is wrong, fix it here so every package gets the change.
 *
 * Layout of the config blocks below (order matters):
 *   1. global ignores
 *   2. eslint:recommended + typescript-eslint strict+stylistic for TS files
 *   3. plain-JS block (eslint.config.js, prettier.config.js, scripts/*.js)
 *      with type-aware rules disabled — these files are not part of any TS
 *      project and would otherwise blow up the project service.
 *   4. test-file overrides
 *   5. config/script overrides
 *   6. prettier — must be last so it strips any conflicting style rules.
 */
export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/build/**',
      '**/.next/**',
      '**/.turbo/**',
      '**/coverage/**',
      '**/node_modules/**',
      '**/*.generated.ts',
      // Reference material checked in for AI/human readers. Not part of any
      // TypeScript project and not on the build path; treated as docs.
      'docs/**',
      // k6 load-test scripts run in k6's Goja runtime, not Node — they
      // depend on `__ENV`, the `k6/*` modules, and a separate JS dialect.
      // Lint there belongs to k6's own `k6 archive` validation.
      'loadtest/**',
    ],
  },
  // Type-aware rules for TypeScript source.
  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    extends: [
      js.configs.recommended,
      ...tseslint.configs.strictTypeChecked,
      ...tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node, ...globals.es2023 },
      parserOptions: {
        projectService: {
          allowDefaultProject: [],
        },
        tsconfigRootDir: process.cwd(),
      },
    },
    plugins: {
      import: importPlugin,
      'unused-imports': unusedImports,
    },
    rules: {
      // PII / production logging discipline — see CLAUDE.md and PHASES 0.8.
      'no-console': ['error', { allow: ['warn', 'error'] }],

      // Async correctness.
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/only-throw-error': 'error',

      // Type discipline — the rule "no `any` in TS" from the non-negotiables.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',

      // Style — accept both `readonly T[]` and `ReadonlyArray<T>`. The former is
      // shorter; the latter reads better in complex generic positions. Authors
      // choose; we do not nitpick.
      '@typescript-eslint/array-type': 'off',

      // Allow bracket access for `process.env.X` style — the strict TS rule
      // for index signatures already pushes authors toward dot notation where
      // it is safe; we don't need a second linter complaining.
      '@typescript-eslint/dot-notation': 'off',

      // Allow numbers (and string-typed enum-like values via booleans) in
      // template literals. The intent of the strict rule is to flag accidental
      // `${[]}` / `${{}}` interpolation; `${count}` is well-defined and
      // formatting-equivalent to `String(count)`.
      '@typescript-eslint/restrict-template-expressions': [
        'error',
        { allowNumber: true, allowBoolean: false, allowAny: false, allowNullish: false },
      ],

      // Type-only imports kept as type imports.
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],

      // No silent catches.
      '@typescript-eslint/no-unused-vars': 'off', // delegated to unused-imports
      'unused-imports/no-unused-imports': 'error',
      'unused-imports/no-unused-vars': [
        'error',
        {
          vars: 'all',
          varsIgnorePattern: '^_',
          args: 'after-used',
          argsIgnorePattern: '^_',
          caughtErrors: 'all',
          caughtErrorsIgnorePattern: '^_',
        },
      ],

      // Imports.
      'import/no-duplicates': 'error',
      'import/order': [
        'error',
        {
          groups: ['builtin', 'external', 'internal', 'parent', 'sibling', 'index', 'type'],
          'newlines-between': 'never',
          alphabetize: { order: 'asc', caseInsensitive: true },
        },
      ],

      // Style — let prettier own formatting; flag substance.
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      curly: ['error', 'multi-line'],
      'no-var': 'error',
      'prefer-const': 'error',
      'no-restricted-syntax': [
        'error',
        // Audit L-24: errors are typed per domain. Constructing a built-in
        // error anywhere in source (not just in a `throw`) and extending one
        // directly are both banned; DomainError in @dankdash/types is the one
        // sanctioned direct subclass and carries an inline disable.
        {
          selector:
            'NewExpression[callee.name=/^(Error|TypeError|RangeError|SyntaxError|ReferenceError|EvalError|URIError|AggregateError)$/]',
          message:
            'Use a DomainError subclass from @dankdash/types (ValidationError, InvariantError, ConfigError, RepositoryError, ...) instead of a built-in Error.',
        },
        {
          selector:
            'CallExpression[callee.name=/^(Error|TypeError|RangeError|SyntaxError|ReferenceError|EvalError|URIError|AggregateError)$/]',
          message:
            'Use a DomainError subclass from @dankdash/types instead of calling a built-in Error constructor.',
        },
        {
          selector:
            'ClassDeclaration[superClass.name=/^(Error|TypeError|RangeError|SyntaxError|ReferenceError|EvalError|URIError|AggregateError)$/]',
          message:
            'Extend DomainError (or one of its subclasses) from @dankdash/types, not a built-in Error.',
        },
        {
          // Audit M-18: interpolating a Restricted identifier into a log
          // message string bypasses pino's key-based redaction entirely
          // (redaction only sees structured fields). Log it as a structured
          // field, or log a fingerprint instead.
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.property.name=/^(trace|debug|info|log|warn|error|fatal|verbose)$/] TemplateLiteral Identifier[name=/(?:[Rr]ef|[Vv]erificationId|[Dd]ob|[Dd]ateOfBirth|[Ss]ecret|[Ss]ecretBase32|[Pp]assword|[Bb]ankAccountId|[Aa]ccountRef|[Ss]essionToken|[Rr]efreshToken|[Aa]ccessToken)$/]",
          message:
            'Do not interpolate Restricted identifiers (refs, verification ids, DOB, secrets, tokens) into log messages; pass them as structured fields so pino redaction applies, or log a fingerprint.',
        },
      ],
    },
    settings: {
      'import/resolver': {
        typescript: {
          alwaysTryTypes: true,
        },
        node: true,
      },
    },
  },
  // Plain JS files — eslint.config.js, prettier.config.js, root scripts.
  // These are not part of any TS project; disable type-aware rules so the
  // typescript-eslint project service does not try to resolve them.
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [js.configs.recommended, tseslint.configs.disableTypeChecked],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node, ...globals.es2023 },
    },
    rules: {
      'no-console': 'off',
    },
  },
  // Test files relax a few rules. Non-null assertions on the result of an
  // INSERT or a known-seeded read are idiomatic in tests — the assertion is
  // the test (if the row really were null, the test would fail loudly on
  // the next access). Same for explicit any when poking at internal state.
  //
  // The Vitest + jsdom layer ("portal tests, packages that ship React") adds
  // more legitimate patterns the production rules misread: `vi.fn(async () =>
  // new Response(...))` mocks that satisfy `Promise<Response>` without an
  // await; one-line arrow wrappers around void-returning APIs; type-only
  // imports grouped beside their value-import companions for legibility.
  // These all stay errors in production code.
  {
    files: ['**/test/**/*.{ts,tsx}', '**/*.test.{ts,tsx}', '**/*.spec.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      'no-console': 'off',
      // Async helpers — RTL's user-event API returns promises that consumers
      // legitimately fire-and-forget in setup; vitest spies are typed `any`.
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/no-misused-promises': 'off',
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/no-base-to-string': 'off',
      '@typescript-eslint/no-invalid-void-type': 'off',
      '@typescript-eslint/no-confusing-void-expression': 'off',
      // Tests deliberately assert on values across guards and `as`-cast
      // through opaque internals to exercise narrow code paths.
      '@typescript-eslint/no-unnecessary-condition': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      // `throw new Error("test scaffolding precondition")` is allowed in
      // test helpers — these never reach production and the typed
      // DomainError pattern only applies to real domain code.
      'no-restricted-syntax': 'off',
      // Type-only imports in tests are commonly grouped beside their
      // value-import companions for legibility.
      'import/order': 'off',
    },
  },
  // Config files in TS (vitest.config.ts, drizzle.config.ts) — relax type
  // discipline; they often need to construct loose options objects.
  {
    files: ['**/*.config.{ts,mts,cts}', '**/scripts/**/*.ts'],
    rules: {
      'no-console': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  // NestJS module classes are intentionally empty marker classes that exist
  // to attach @Module() metadata for the DI container. The no-extraneous-class
  // rule is wrong for them but valuable everywhere else.
  {
    files: ['**/*.module.ts'],
    rules: {
      '@typescript-eslint/no-extraneous-class': 'off',
    },
  },
  prettier,
);
