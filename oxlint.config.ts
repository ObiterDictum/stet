import { defineConfig } from 'oxlint'

export default defineConfig({
  plugins: ['typescript', 'unicorn', 'oxc', 'import'],
  categories: {
    correctness: 'error',
  },
  rules: {
    'import/no-cycle': ['error', { ignoreTypes: true }],
    'no-debugger': 'error',
    'no-eval': 'error',
    'no-self-compare': 'error',
    'no-template-curly-in-string': 'error',
    'no-unused-vars': 'error',
    'no-useless-rename': 'error',
    'no-var': 'error',
    'typescript/no-empty-object-type': 'error',
    'typescript/no-explicit-any': 'error',
    'typescript/no-unnecessary-type-constraint': 'error',
  },
  env: {
    builtin: true,
  },
  ignorePatterns: [
    'dist/',
    'build/',
    'out/',
    'release/',
    'coverage/',
    '**/*.gen.ts',
    '**/*.gen.tsx',
    'bun.lock',
    '.agent/**',
    '.agents/**',
    '.claude/**',
    '.codex/**',
    '.continue/**',
    '.cursor/**',
    '.gemini/**',
    '.opencode/**',
    '.pi/**',
    '.roo/**',
    '.windsurf/**',
  ],
  overrides: [
    {
      files: ['scripts/test/vitest-compat.ts'],
      rules: {
        'typescript/no-explicit-any': 'off',
      },
    },
    {
      files: ['packages/ooxml/src/**', 'packages/core/src/**'],
      rules: {
        'import/no-cycle': 'off',
      },
    },
  ],
})
