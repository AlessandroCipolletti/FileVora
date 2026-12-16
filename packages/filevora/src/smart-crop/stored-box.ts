/**
 * Subject box already stored on the asset description. This never calls Gemini.
 * A missing column, a missing value, or an invalid box is a miss.
 */
import { hasDescriptionSubjectColumn } from '../metadata/description-subject-column.js';
import type { Sql } from '../metadata/sqlite.js';
import { parseSubjectBox, type SubjectBox } from './subject-box.js';
import type { FocusDetector } from './types.js';

async function readStoredSubjectBox(
  sql: Sql,
  fileId: string,
): Promise<SubjectBox | null> {
  if (!(await hasDescriptionSubjectColumn(sql))) return null;
  const row = await sql.get<{ description_subject_json: string | null }>(
    'SELECT description_subject_json FROM files WHERE id = ?',
    [fileId],
  );
  const raw = row?.description_subject_json;
  if (!raw) return null;
  try {
    return parseSubjectBox(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Focus source `descriptions`. The point is the center of the stored box. */
export function createStoredDescriptionDetector(
  sql: Sql,
  fileId: string,
): FocusDetector {
  return async () => {
    const box = await readStoredSubjectBox(sql, fileId);
    if (!box) return null;
    return {
      x: box.x + box.width / 2,
      y: box.y + box.height / 2,
      box,
      source: 'descriptions',
    };
  };
}
