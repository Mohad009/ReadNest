import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const TOKENS = [
  'background',
  'surface',
  'surface-muted',
  'text',
  'text-muted',
  'border',
  'control-border',
  'accent',
  'on-accent',
  'focus',
  'danger',
  'warning',
  'success',
];

test('package.json keeps the D-025 pins and the scripts the workflow runs', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.engines.node, '>=24.11 <25');
  assert.equal(pkg.dependencies.next, '16.4.6');
  assert.equal(pkg.dependencies.react, '19.2.9');
  assert.equal(pkg.dependencies['react-dom'], '19.2.9');
  assert.equal(pkg.devDependencies.tailwindcss, '4.3.3');
  assert.equal(pkg.devDependencies['@tailwindcss/postcss'], '4.3.3');
  assert.equal(pkg.devDependencies.typescript, '5.9.3');
  assert.equal(pkg.devDependencies['eslint-config-next'], '16.4.6');
  for (const script of ['dev', 'build', 'start', 'open', 'lint', 'typecheck', 'test']) {
    assert.equal(typeof pkg.scripts[script], 'string', `script ${script}`);
  }
  assert.equal(pkg.scripts.start, 'node server.ts');
  assert.equal(pkg.scripts.open, 'node scripts/open.ts');
});

test('every DESIGN.md semantic token is defined for light and dark', () => {
  const css = read('src/styles/tokens.css');
  const darkBlock = css.slice(css.indexOf("[data-app-theme='dark']"));
  for (const token of TOKENS) {
    const source = String.raw`--color-${token}:\s*#[0-9a-f]{6};`;
    assert.ok((css.match(new RegExp(source, 'g')) ?? []).length >= 3, `light, dark and system-dark values of ${token}`);
    assert.match(darkBlock, new RegExp(source), `dark value of ${token}`);
  }
});
