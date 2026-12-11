import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);

test('every tested feature in capabilities.json is backed by test files', () => {
  const manifest = JSON.parse(
    readFileSync(path.join(root, 'docs/agents/capabilities.json'), 'utf8'),
  ) as {
    features: Record<string, string>;
  };

  const testDir = path.join(root, 'packages/filevora/test');
  const testFiles = readdirSync(testDir).filter((f) => f.endsWith('.test.ts'));
  assert.ok(
    testFiles.length >= 10,
    'Expected full test suite under packages/filevora/test',
  );

  const testedFeatures = Object.entries(manifest.features).filter(
    ([, state]) => state === 'tested',
  );
  assert.ok(testedFeatures.length > 0, 'Expected at least one tested feature');

  const foundations = readFileSync(
    path.join(testDir, 'foundations.test.ts'),
    'utf8',
  );
  for (const [feature] of testedFeatures) {
    assert.ok(
      foundations.includes(`'${feature}'`) ||
        foundations.includes(`"${feature}"`),
      `Feature "${feature}" is marked tested in capabilities.json but not allowlisted in foundations.test.ts`,
    );
  }
});

test('every recipe in filevora.integration.json exists and has a runnable entrypoint', () => {
  const integration = JSON.parse(
    readFileSync(path.join(root, 'filevora.integration.json'), 'utf8'),
  ) as {
    recipes: Array<{ id: string; path: string; description: string }>;
  };

  assert.ok(
    integration.recipes.length > 0,
    'Expected recipes in filevora.integration.json',
  );

  for (const recipe of integration.recipes) {
    const dir = path.join(root, recipe.path);
    assert.ok(existsSync(dir), `Recipe directory missing: ${recipe.path}`);
    const entrypoints = [
      'server.ts',
      'src/server.ts',
      'run.ts',
      'src/run.ts',
      'main.ts',
      'route.ts',
      'index.ts',
      'src/index.ts',
    ];
    const hasEntry = entrypoints.some((ep) => existsSync(path.join(dir, ep)));
    assert.ok(
      hasEntry,
      `Recipe ${recipe.id} (${recipe.path}) has no runnable entrypoint (${entrypoints.join(', ')})`,
    );
  }
});

test('capabilities.json and schemas/ are identical between root and packages/filevora', () => {
  const rootCap = readFileSync(
    path.join(root, 'docs/agents/capabilities.json'),
    'utf8',
  );
  const pkgCap = readFileSync(
    path.join(root, 'packages/filevora/capabilities.json'),
    'utf8',
  );
  assert.equal(
    rootCap,
    pkgCap,
    'capabilities.json differs between root and package',
  );

  const rootSchemas = readdirSync(path.join(root, 'schemas')).sort();
  const pkgSchemas = readdirSync(
    path.join(root, 'packages/filevora/schemas'),
  ).sort();
  assert.deepEqual(
    rootSchemas,
    pkgSchemas,
    'schemas/ file list differs between root and packages/filevora/schemas/',
  );

  for (const name of rootSchemas) {
    const a = readFileSync(path.join(root, 'schemas', name), 'utf8');
    const b = readFileSync(
      path.join(root, 'packages/filevora/schemas', name),
      'utf8',
    );
    assert.equal(a, b, `Schema ${name} differs between root and package`);
  }
});

test('capabilities.json and filevora.integration.json satisfy their schema contracts', () => {
  const capSchema = JSON.parse(
    readFileSync(path.join(root, 'schemas/capabilities.schema.json'), 'utf8'),
  ) as { required: string[] };
  const cap = JSON.parse(
    readFileSync(path.join(root, 'docs/agents/capabilities.json'), 'utf8'),
  ) as Record<string, unknown>;

  for (const key of capSchema.required) {
    assert.ok(
      key in cap,
      `capabilities.json is missing required schema property "${key}"`,
    );
  }

  const intSchema = JSON.parse(
    readFileSync(path.join(root, 'schemas/integration.schema.json'), 'utf8'),
  ) as { required: string[] };
  const integration = JSON.parse(
    readFileSync(path.join(root, 'filevora.integration.json'), 'utf8'),
  ) as Record<string, unknown>;

  for (const key of intSchema.required) {
    assert.ok(
      key in integration,
      `filevora.integration.json is missing required schema property "${key}"`,
    );
  }

  const pkgIntegration = readFileSync(
    path.join(root, 'packages/filevora/filevora.integration.json'),
    'utf8',
  );
  const rootIntegration = readFileSync(
    path.join(root, 'filevora.integration.json'),
    'utf8',
  );
  assert.equal(
    pkgIntegration,
    rootIntegration,
    'packages/filevora/filevora.integration.json differs from root',
  );
});
