import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { computePlaceholder } from '../dist/placeholders/compute.js';

const baseConfig = {
  enabled: true,
  formats: ['thumbhash'] as Array<'thumbhash' | 'blurhash'>,
  dominantColor: false,
  palette: false,
  pdf: 'existing' as const,
  inlineMaxBytes: 5_242_880,
};

function pagePdf(): Buffer {
  const stream = 'BT /F1 24 Tf 20 100 Td (Hello Filevora) Tj ET\n';
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(body));
    body += object;
  }
  const xref = Buffer.byteLength(body);
  let table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index < offsets.length; index += 1) {
    table += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`;
  }
  body += `${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}

test('audio mime yields null placeholder', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-audio-'));
  const sourcePath = path.join(dir, 'tone.bin');
  try {
    writeFileSync(sourcePath, Buffer.from([0]));
    const placeholder = await computePlaceholder({
      placeholders: baseConfig,
      maxPixels: 40_000_000,
      mime: 'audio/mpeg',
      sourcePath,
    });
    assert.equal(placeholder, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pdf existing mode uses page-1 png without rendering', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-pdf-'));
  const sourcePath = path.join(dir, 'doc.pdf');
  try {
    writeFileSync(sourcePath, pagePdf());
    const page1 = await sharp({
      create: {
        width: 200,
        height: 200,
        channels: 3,
        background: { r: 10, g: 140, b: 220 },
      },
    })
      .png()
      .toBuffer();
    const placeholder = await computePlaceholder({
      placeholders: baseConfig,
      maxPixels: 40_000_000,
      mime: 'application/pdf',
      sourcePath,
      existingPage1Png: page1,
    });
    assert.ok(placeholder);
    assert.equal(placeholder!.width, 200);
    assert.equal(placeholder!.height, 200);
    assert.equal(placeholder!.source, 'pdf-page');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pdf off skips placeholder computation', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-pdf-off-'));
  const sourcePath = path.join(dir, 'doc.pdf');
  try {
    writeFileSync(sourcePath, pagePdf());
    const placeholder = await computePlaceholder({
      placeholders: { ...baseConfig, pdf: 'off' },
      maxPixels: 40_000_000,
      mime: 'application/pdf',
      sourcePath,
    });
    assert.equal(placeholder, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pdf existing without page-1 preview returns null', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-pdf-miss-'));
  const sourcePath = path.join(dir, 'doc.pdf');
  try {
    writeFileSync(sourcePath, pagePdf());
    const placeholder = await computePlaceholder({
      placeholders: baseConfig,
      maxPixels: 40_000_000,
      mime: 'application/pdf',
      sourcePath,
    });
    assert.equal(placeholder, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
