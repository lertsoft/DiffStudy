import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import reactPlugin from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const typescriptRules = tsPlugin.configs['recommended-type-checked']?.rules ?? {};
const reactRules = {
    ...reactPlugin.configs.recommended.rules,
    ...reactHooks.configs.recommended.rules,
};

export default [
    {
        ignores: ['dist/**', 'packages/*/dist/**', 'node_modules/**', 'skills/**', 'go-source/**'],
    },
    {
        files: ['**/*.{ts,tsx}'],
        languageOptions: {
            parser: tsParser,
            parserOptions: {
                project: './tsconfig.eslint.json',
                tsconfigRootDir: __dirname,
                ecmaVersion: 'latest',
                sourceType: 'module',
                ecmaFeatures: { jsx: true },
            },
            globals: {
                Bun: 'readonly',
                console: 'readonly',
                process: 'readonly',
                Buffer: 'readonly',
                fetch: 'readonly',
                Request: 'readonly',
                Response: 'readonly',
                Headers: 'readonly',
                FormData: 'readonly',
                TextEncoder: 'readonly',
                TextDecoder: 'readonly',
                setTimeout: 'readonly',
                clearTimeout: 'readonly',
                setInterval: 'readonly',
                clearInterval: 'readonly',
                setImmediate: 'readonly',
                clearImmediate: 'readonly',
                __dirname: 'readonly',
                __filename: 'readonly',
            },
        },
        plugins: {
            '@typescript-eslint': tsPlugin,
            react: reactPlugin,
            'react-hooks': reactHooks,
        },
        settings: {
            react: { version: 'detect' },
        },
        rules: {
            ...typescriptRules,
            ...reactRules,
            'no-undef': 'off',
            'react/react-in-jsx-scope': 'off',
            'react/prop-types': 'off',
            'react/no-unescaped-entities': 'off',
            '@typescript-eslint/no-floating-promises': ['warn', { ignoreVoid: true }],
            '@typescript-eslint/no-misused-promises': ['warn', { checksVoidReturn: false }],
            '@typescript-eslint/require-await': 'off',
            '@typescript-eslint/no-unused-vars': [
                'warn',
                { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }
            ],
            '@typescript-eslint/no-unsafe-assignment': 'off',
            '@typescript-eslint/no-unsafe-call': 'off',
            '@typescript-eslint/no-unsafe-member-access': 'off',
            '@typescript-eslint/no-unsafe-return': 'off',
            '@typescript-eslint/no-unsafe-argument': 'off',
            '@typescript-eslint/restrict-template-expressions': 'off',
        },
    },
    {
        files: ['packages/local/src/api/**/*.ts'],
        rules: {
            'no-restricted-syntax': [
                'error',
                {
                    selector: "VariableDeclaration[kind='let'] > VariableDeclarator[id.name='git']",
                    message: 'Do not keep a mutable shared `git` extractor; resolve a request-local `const git` per call.',
                },
                {
                    selector: "CallExpression[callee.property.name='switchBranch']:not(CallExpression[callee.name='withRepoMutationLock'] CallExpression[callee.property.name='switchBranch'])",
                    message: 'Wrap `git.switchBranch(...)` inside `withRepoMutationLock(repoDir, ...)` to prevent concurrent checkout/stash races.',
                },
            ],
        },
    },
    {
        files: ['packages/hosted/src/server.ts'],
        rules: {
            'no-restricted-syntax': [
                'error',
                {
                    selector: "CallExpression[callee.name='verifyState']:not(FunctionDeclaration[id.name='consumeVerifiedOAuthState'] CallExpression[callee.name='verifyState'])",
                    message: 'Call `verifyState` only inside `consumeVerifiedOAuthState(c)` so missing/unbound OAuth state is always rejected.',
                },
            ],
        },
    },
    {
        files: ['packages/*/tests/**/*.{ts,tsx}', 'tests/**/*.{ts,tsx}'],
        rules: {
            '@typescript-eslint/await-thenable': 'off',
            '@typescript-eslint/no-explicit-any': 'off',
            '@typescript-eslint/no-unsafe-assignment': 'off',
            '@typescript-eslint/no-unsafe-call': 'off',
            '@typescript-eslint/no-unsafe-member-access': 'off',
            '@typescript-eslint/no-unsafe-return': 'off',
            '@typescript-eslint/no-unsafe-argument': 'off',
        },
    },
];
