import type { ResolvedConfig } from '../../config/load.js';
import { openBackend } from '../../metadata/backend.js';
import { parseDetectorList } from '../../smart-crop/detectors/chain.js';
import { countImagesMissingSmartVersions } from '../../smart-crop/missing.js';
import { described, type DoctorCheck } from '../check.js';

export async function dedupChecks(
  config: ResolvedConfig,
  deep: boolean,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const { collectDedupDoctorData } =
    await import('../../cli/dedup-backfill.js');
  try {
    const data = await collectDedupDoctorData(config, deep);
    const { settings } = data;
    const coveragePct = Math.round(settings.contentIdCoverage * 1000) / 10;
    checks.push(
      described({
        id: 'dedup',
        status: 'pass',
        required: false,
        message: `dedup.mode=${settings.mode}, scope=${settings.scope}, instantUpload=${settings.instantUpload}, discloseToUploader=${settings.discloseToUploader}, reuseDescriptions=${settings.reuseDescriptions}. contentIdCoverage=${coveragePct}% (${deep ? 'deep' : 'sampled'} refcount).`,
        code: 'OK',
        explanation:
          'Content deduplication defaults keep 1.6 store-only behavior until dedup.mode is share or return-existing.',
        fix: 'See docs/dedup.md and adr/0039-content-dedup.md.',
      }),
    );
    const badSet = new Set([
      ...data.refcountMismatchIds,
      ...data.orphanContentIds,
      ...data.zeroRefActiveIds,
    ]);
    const badIds = [...badSet];
    if (badIds.length === 0) {
      checks.push(
        described({
          id: 'dedup-refcount',
          status: 'pass',
          required: false,
          message: deep
            ? 'Every content ref_count matches non-tombstone files.'
            : 'Sampled up to 20 content rows; ref_count matches the file table.',
          code: 'OK',
          explanation:
            'ref_count counts live and trashed files (deleted_at IS NULL) pointing at each content row.',
          fix: 'No change is required.',
        }),
      );
    } else {
      checks.push(
        described({
          id: 'dedup-refcount',
          status: 'fail',
          required: true,
          message: `Content reference integrity failed for: ${badIds.slice(0, 10).join(', ')}${badIds.length > 10 ? ` (+${badIds.length - 10} more)` : ''}.`,
          code: 'DOCTOR_DEDUP_REFCOUNT',
          explanation:
            'ref_count must equal the number of non-tombstone files with that content_id. A content row with ref_count 0 and purge_state active is orphaned.',
          fix: 'Run filevora dedup backfill, inspect the listed content ids, or repair ref_count to match the file table.',
        }),
      );
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'query failed';
    checks.push(
      described({
        id: 'dedup',
        status: 'warn',
        required: false,
        message: 'Dedup checks could not query the content tables.',
        code: 'DOCTOR_DEDUP_UNAVAILABLE',
        explanation: detail,
        fix: 'Run npx filevora migrate and retry the doctor.',
      }),
    );
  }
  return checks;
}

export async function placeholdersChecks(
  config: ResolvedConfig,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const { collectPlaceholdersDoctorData } =
    await import('../../cli/placeholders-backfill.js');
  try {
    const data = await collectPlaceholdersDoctorData(config);
    if (!data.enabled) {
      checks.push(
        described({
          id: 'placeholders',
          status: 'pass',
          required: false,
          message:
            'Placeholders are disabled (FILEVORA_PLACEHOLDERS_ENABLED=false or formats empty).',
          code: 'OK',
          explanation:
            'Blurred placeholders and dominant color are optional; enable placeholders.* when you want them on FileRecords.',
          fix: 'Set FILEVORA_PLACEHOLDERS_ENABLED=true or placeholders.enabled in config.',
        }),
      );
      return checks;
    }
    const { missing } = data;
    if (missing.total === 0) {
      checks.push(
        described({
          id: 'placeholders',
          status: 'pass',
          required: false,
          message:
            'All image, video, and PDF content rows have placeholder_json set.',
          code: 'OK',
          explanation:
            'Placeholder metadata is stored on deduplicated content rows and reused across files.',
          fix: 'No change is required.',
        }),
      );
      return checks;
    }
    const parts: string[] = [];
    if (missing.image > 0) parts.push(`${missing.image} image`);
    if (missing.video > 0) parts.push(`${missing.video} video`);
    if (missing.pdf > 0) parts.push(`${missing.pdf} pdf`);
    checks.push(
      described({
        id: 'placeholders',
        status: 'warn',
        required: false,
        message: `Missing placeholders on ${missing.total} content row(s) (${parts.join(', ')}).`,
        code: 'DOCTOR_PLACEHOLDERS_MISSING',
        explanation:
          'Older uploads or rows created before 1.9 may lack placeholder_json. Backfill reads thumbnail WebP or poster variants when possible.',
        fix: 'Run filevora placeholders backfill [--tenant <id>] [--dry-run] or reprocessFile({ placeholdersOnly: true }) per file.',
      }),
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'query failed';
    checks.push(
      described({
        id: 'placeholders',
        status: 'warn',
        required: false,
        message: 'Placeholder checks could not query content tables.',
        code: 'DOCTOR_PLACEHOLDERS_UNAVAILABLE',
        explanation: detail,
        fix: 'Run npx filevora migrate and retry the doctor.',
      }),
    );
  }
  return checks;
}

export async function smartCropCheck(
  config: ResolvedConfig,
): Promise<DoctorCheck> {
  const crop = config.smartCrop;
  if (!crop.enabled) {
    return described({
      id: 'smart-crop',
      status: 'pass',
      required: false,
      message: 'Smart crop is off.',
      code: 'OK',
      explanation:
        'Smart versions are not analyzed or written while smartCrop.enabled is false.',
      fix: 'Set FILEVORA_SMART_CROP_ENABLED=true after filevora migrate when you want -smart twins.',
    });
  }
  const summary = `Smart crop is on. Ratio set ${crop.ratioSet}, minTrim ${crop.minTrim}, detectors ${crop.detector}.`;
  const faces =
    parseDetectorList(crop.detector).includes('faces') && !crop.hostDetector;
  let missing: number;
  try {
    const sql = await openBackend(config);
    try {
      missing = await countImagesMissingSmartVersions(sql, crop.versions);
    } finally {
      await sql.close();
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'query failed';
    return described({
      id: 'smart-crop',
      status: 'warn',
      required: false,
      message: `${summary} Smart crop checks could not count image rows.`,
      code: 'DOCTOR_SMART_CROP_UNAVAILABLE',
      explanation: detail,
      fix: 'Run npx filevora migrate and retry the doctor.',
    });
  }
  const facesNote = faces
    ? ' No face model ships in the package; a host detector is required.'
    : '';
  const missingNote =
    missing > 0 ? ` ${missing} ready image(s) lack a ready smart version.` : '';
  const fixes: string[] = [];
  if (faces) {
    fixes.push('Register a host detector. No face model ships in the package.');
  }
  if (missing > 0) fixes.push('Run `filevora smart-crop backfill`.');
  const warn = faces || missing > 0;
  return described({
    id: 'smart-crop',
    status: warn ? 'warn' : 'pass',
    required: false,
    message: `${summary}${facesNote}${missingNote}`,
    code: faces
      ? 'DOCTOR_SMART_CROP_FACES'
      : missing > 0
        ? 'DOCTOR_SMART_CROP_MISSING'
        : 'OK',
    explanation: faces
      ? 'The faces token is in the detector list, and this package does not ship a face model.'
      : missing > 0
        ? 'Images that were ready before smart crop was enabled have no -smart twin yet.'
        : 'Configured image presets have a ready smart version for each counterpart, or there are no such images.',
    fix: fixes.length > 0 ? fixes.join(' ') : 'No change is required.',
  });
}
