import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fail } from '../errors/error.js';
import { traceStep } from '../telemetry/index.js';

export async function loadSharp() {
  try {
    const imported = await import('sharp');
    return imported.default;
  } catch {
    throw fail('PROCESSOR_UNAVAILABLE', {
      message:
        'Image processing needs the optional sharp package. Install it with npm install sharp.',
    });
  }
}

/** HEIC/HEIF becomes PNG before the image ladder. Other files are unchanged. */
export async function pngFromHeic(
  sharp: Awaited<ReturnType<typeof loadSharp>>,
  input: string,
): Promise<{ path: string; cleanup: () => void }> {
  let format: string | undefined;
  try {
    format = (await sharp(input).metadata()).format;
  } catch {
    return { path: input, cleanup: () => undefined };
  }
  if (format !== 'heif') return { path: input, cleanup: () => undefined };
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-heic-'));
  const png = path.join(dir, 'source.png');
  try {
    await traceStep('sharp', 'filevora.processing.sharp', {}, () =>
      sharp(input).rotate().png().toFile(png),
    );
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw fail('PROCESSOR_UNAVAILABLE', {
      message:
        error instanceof Error
          ? error.message
          : 'HEIC/HEIF conversion needs Sharp built with HEIF support.',
    });
  }
  return {
    path: png,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
