import type { FileSdkError } from '../errors/error.js';
import { redactValue } from '../redact.js';

interface Explanation {
  suggestion: string;
}

/**
 * Host-supplied in-process error explainer hook for {@link explainError}.
 * Filevora does not ship a built-in OpenAI, Anthropic, or Gemini diagnostics client.
 *
 * @experimental Shipped and tested, but excluded from the 1.0 semver stability promise.
 */
export interface Explainer {
  explain(report: Record<string, unknown>): Promise<Explanation | null>;
}

/**
 * Ask an optional in-process explainer for a suggestion. The returned code is
 * always the original error code. A failing explainer leaves the error unchanged.
 *
 * @experimental Shipped and tested, but excluded from the 1.0 semver stability promise.
 */
export async function explainError(
  error: FileSdkError,
  explainer?: Explainer,
): Promise<Record<string, unknown>> {
  const report = redactValue(error.toJSON()) as Record<string, unknown>;
  let suggestion: string | undefined;
  if (explainer) {
    try {
      const extra = await explainer.explain(report);
      suggestion = extra?.suggestion;
    } catch {
      suggestion = undefined;
    }
  }
  return { ...report, code: error.code, ...(suggestion ? { suggestion } : {}) };
}
