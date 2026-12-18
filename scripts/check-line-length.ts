/**
 * Fails when a hand-written TypeScript file under packages/filevora or scripts
 * is longer than 1,000 lines. Generated output under dist/ is not counted.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LIMIT = 1000;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const roots = ['packages/filevora', 'scripts'];
const skip = new Set(['node_modules', 'dist', 'coverage']);

function lineCount(text: string): number {
  if (text.length === 0) return 0;
  const lines = text.split('\n');
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
      continue;
    }
    if (
      entry.isFile() &&
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(full);
    }
  }
}

const files: string[] = [];
for (const rel of roots) {
  const dir = path.join(root, rel);
  if (statSync(dir).isDirectory()) walk(dir, files);
}

const over = files
  .map((file) => ({ file, lines: lineCount(readFileSync(file, 'utf8')) }))
  .filter((item) => item.lines > LIMIT)
  .sort((a, b) => b.lines - a.lines);

if (over.length > 0) {
  for (const item of over) {
    console.error(
      `${path.relative(root, item.file)} ${item.lines} lines (limit ${LIMIT})`,
    );
  }
  console.error(`${over.length} TypeScript file(s) exceed ${LIMIT} lines.`);
  process.exit(1);
}
