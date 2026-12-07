import { builtinModules } from 'node:module';
import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

// Client code must not reach the local runtime or Node. Files are client code when
// they sit in a client folder, are named *.client.*, or start with 'use client'.
const SERVER_ONLY_MESSAGE =
  'Client code must not import node:* modules, Node built-ins or src/lib/local/. Call the API instead.';

const nodeBuiltins = builtinModules.filter((name) => !name.startsWith('_'));

const restrictedImports = {
  paths: nodeBuiltins.map((name) => ({ name, message: SERVER_ONLY_MESSAGE })),
  patterns: [
    { group: ['node:*'], message: SERVER_ONLY_MESSAGE },
    { group: ['**/lib/local', '**/lib/local/**', '@/lib/local', '@/lib/local/**'], message: SERVER_ONLY_MESSAGE },
  ],
};

const useClientRule = {
  meta: { type: 'problem', schema: [], messages: { server: SERVER_ONLY_MESSAGE } },
  create(context) {
    let isClient = false;
    const check = (node) => {
      if (!isClient) return;
      const source = node.source?.value;
      if (typeof source !== 'string') return;
      const bare = source.replace(/^node:/, '');
      if (source.startsWith('node:') || nodeBuiltins.includes(bare) || /(^|\/)lib\/local(\/|$)/.test(source)) {
        context.report({ node, messageId: 'server' });
      }
    };
    return {
      Program(program) {
        isClient = program.body.some(
          (s) => s.type === 'ExpressionStatement' && s.directive === 'use client',
        );
      },
      ImportDeclaration: check,
      ExportAllDeclaration: check,
      ExportNamedDeclaration: check,
    };
  },
};

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ['**/*.{ts,tsx,mjs}'],
    plugins: { readnest: { rules: { 'no-server-imports-in-client': useClientRule } } },
    rules: { 'readnest/no-server-imports-in-client': 'error' },
  },
  {
    files: [
      'src/components/**/*.{ts,tsx}',
      'src/hooks/**/*.{ts,tsx}',
      'src/lib/client/**/*.{ts,tsx}',
      'src/lib/contracts.ts',
      '**/*.client.{ts,tsx}',
    ],
    rules: { 'no-restricted-imports': ['error', restrictedImports] },
  },
  globalIgnores(['.next/**', 'out/**', 'node_modules/**', 'next-env.d.ts', 'tests/fixtures/**']),
]);
