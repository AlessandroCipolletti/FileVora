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
    ([, state]) => state === 'tested' || state === 'experimental',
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

/**
 * Each integration capability id lists the tested features it covers. A feature can cover several ids.
 * Keep this table in sync with filevora.integration.json. The test below fails on any gap.
 */
const CAPABILITY_FEATURES: Record<string, string[]> = {
  resumable_uploads: ['resumableUpload', 'uploadHistory'],
  direct_upload: ['directUpload'],
  upload_progress: ['uploadProgress'],
  processing_progress: ['processingProgress'],
  http_api: ['httpUpload'],
  framework_helpers: ['frameworkHelpers'],
  background_worker: ['durableQueue', 'embeddedWorker'],
  image_processing: ['imageProcessing', 'heicIngest'],
  video_processing: ['videoProcessing', 'videoThumbnails', 'audioOnlyWebm'],
  hls_output: ['hlsOutput'],
  audio_processing: ['audioProcessing', 'audioTools'],
  pdf_processing: ['pdfExtraction', 'pdfPageThumbnails', 'pdfTools'],
  tabular_extraction: ['tabularNormalization'],
  transform: ['transform'],
  presets: ['namedPresets', 'mediaLibraryPreset'],
  url_import: ['urlImport'],
  malware_scan: ['malwareScan'],
  exif_strip: ['exifStrip'],
  s3_storage: ['s3Storage'],
  metadata_databases: ['sqliteMetadata', 'postgresMetadata', 'metadataModes'],
  signed_delivery: ['signedDelivery', 'deliveryUrlCache'],
  access_control: ['storageProxy', 'downloadTickets'],
  retention: ['retention'],
  trash: ['trash'],
  dedup: ['contentDedup'],
  tenant_usage: ['tenantUsage'],
  jobs: ['jobManagement'],
  event_log: ['eventLog'],
  webhooks: ['webhooks'],
  diagnostics: ['doctor', 'aiDiagnostics'],
  asset_descriptions: ['assetDescriptions'],
  semantic_search: ['semanticSearch'],
  list_filters: ['assetListFilters'],
  host_fields: [
    'hostAttrs',
    'manualTags',
    'textAssets',
    'favorites',
    'libraryHidden',
  ],
  library_methods: ['libraryMethods'],
  test_helpers: ['testHelpers'],
  mcp: ['mcpServer', 'mcpDataTools'],
  observability: ['observability'],
  bulk: ['bulkOperations'],
  archives: ['zipArchives'],
  placeholders: ['placeholders'],
  folders: ['folders'],
  smart_crop: ['smartCrop'],
};

/** Tested features that describe the package's own behavior, not a capability an agent chooses. Keep this short. */
const INTERNAL_FEATURES = new Set([
  'configValidation',
  'errorCatalog',
  'browserServerSplit',
]);

test('integration capabilities and tested features map to each other', () => {
  const manifest = JSON.parse(
    readFileSync(path.join(root, 'docs/agents/capabilities.json'), 'utf8'),
  ) as { features: Record<string, string> };
  const integration = JSON.parse(
    readFileSync(path.join(root, 'filevora.integration.json'), 'utf8'),
  ) as {
    capabilities: string[];
    capability_requirements?: Record<string, string[]>;
  };

  assert.deepEqual(
    [...integration.capabilities].sort(),
    Object.keys(CAPABILITY_FEATURES).sort(),
    'every integration capability needs a feature mapping, and the mapping may not list extras',
  );

  for (const [id, features] of Object.entries(CAPABILITY_FEATURES)) {
    assert.ok(features.length > 0, `${id} maps to no features`);
    for (const feature of features) {
      assert.ok(
        manifest.features[feature] === 'tested' ||
          manifest.features[feature] === 'experimental',
        `${id} maps to ${feature}, which is neither tested nor experimental in capabilities.json`,
      );
    }
  }

  const mapped = new Set(Object.values(CAPABILITY_FEATURES).flat());
  for (const [feature, status] of Object.entries(manifest.features)) {
    if (status !== 'tested' && status !== 'experimental') continue;
    assert.ok(
      mapped.has(feature) || INTERNAL_FEATURES.has(feature),
      `shipped feature ${feature} (${status}) is neither an integration capability nor internal`,
    );
  }
  for (const feature of INTERNAL_FEATURES) {
    assert.equal(
      manifest.features[feature],
      'tested',
      `${feature} is internal but not tested`,
    );
  }
  assert.ok(INTERNAL_FEATURES.size <= 5, 'keep the internal allowlist short');

  const allowedRequirements = new Set([
    'ffmpeg',
    'pdftoppm',
    'soffice',
    'clamav',
    'gemini_api_key',
  ]);
  for (const [id, requirements] of Object.entries(
    integration.capability_requirements ?? {},
  )) {
    assert.ok(
      integration.capabilities.includes(id),
      `capability_requirements key ${id} is not an integration capability`,
    );
    for (const requirement of requirements) {
      assert.ok(
        allowedRequirements.has(requirement),
        `${id} requires unknown ${requirement}`,
      );
    }
  }
});
