import { redactString } from '../redact.js';
import { parseSubjectBox, type SubjectBox } from '../smart-crop/subject-box.js';
import { type TelemetrySpan, traceStep } from '../telemetry/index.js';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const INLINE_GEMINI_BYTES = 15 * 1024 * 1024;

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    description_long: { type: 'string' },
    description_short: { type: 'string' },
    tags: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          category: { type: 'string' },
          tag: { type: 'string' },
        },
        required: ['category', 'tag'],
      },
    },
  },
  required: ['description_long', 'description_short', 'tags'],
};

export interface GeminiTag {
  category: string;
  tag: string;
}

export interface GeminiDescription {
  descriptionLong: string;
  descriptionShort: string;
  tags: GeminiTag[];
  /** Present only when a subject box was requested and the value was valid. */
  subject?: SubjectBox;
}

export interface GeminiRequest {
  apiKey: string;
  model: string;
  mimeType: string;
  bytes: Uint8Array;
  prompt: string;
  /**
   * When true, the same generateContent call may return a normalized subject
   * box. The schema and prompt stay unchanged when this is omitted or false.
   */
  subjectBox?: boolean;
  inlineMaxBytes?: number;
  timeoutMs?: number;
  retryDelayMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Telemetry (ADR 0037): one CLIENT span `filevora.ai.describe` around the
 * upload (if any), the generateContent call with its retries, and the file
 * delete. Records the model, inline vs uploaded, and the token counts Gemini
 * reports; never the prompt, the response, the file URI, the key, or the URL.
 */
export function askGemini(input: GeminiRequest): Promise<GeminiDescription> {
  return traceStep(
    'gemini',
    'filevora.ai.describe',
    () => ({
      'gen_ai.operation.name': 'generate_content',
      'gen_ai.request.model': input.model,
      'filevora.ai.inline':
        input.bytes.byteLength <= (input.inlineMaxBytes ?? INLINE_GEMINI_BYTES),
    }),
    (span) => describeWithGemini(input, span),
    { kind: 'client' },
  );
}

async function describeWithGemini(
  input: GeminiRequest,
  span: TelemetrySpan,
): Promise<GeminiDescription> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const inlineMax = input.inlineMaxBytes ?? INLINE_GEMINI_BYTES;
  const uploaded =
    input.bytes.byteLength > inlineMax
      ? await uploadFile(input, fetchImpl)
      : undefined;
  try {
    const { text, usage } = await generate(input, fetchImpl, uploaded?.uri);
    if (span.recording && usage) {
      span.set({
        'gen_ai.usage.input_tokens': usage.promptTokenCount,
        'gen_ai.usage.output_tokens': usage.candidatesTokenCount,
      });
    }
    return parseDescription(text, input.subjectBox === true);
  } finally {
    if (uploaded) await deleteFile(input, fetchImpl, uploaded.name);
  }
}

/** Token counts from `usageMetadata`; non-numbers are dropped by the attribute rules. */
interface GeminiUsage {
  promptTokenCount?: unknown;
  candidatesTokenCount?: unknown;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

async function generate(
  input: GeminiRequest,
  fetchImpl: typeof fetch,
  fileUri: string | undefined,
): Promise<{
  text: string;
  usage?: { promptTokenCount?: number; candidatesTokenCount?: number };
}> {
  const part = fileUri
    ? { fileData: { mimeType: input.mimeType, fileUri } }
    : {
        inlineData: {
          mimeType: input.mimeType,
          data: Buffer.from(input.bytes).toString('base64'),
        },
      };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(input.model)}:generateContent`;
  const response = await withRetry(input, () =>
    fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': input.apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: input.prompt }, part] }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseJsonSchema: responseSchema(input.subjectBox === true),
        },
      }),
      signal: AbortSignal.timeout(input.timeoutMs ?? 60_000),
    }),
  );
  const body = (await response.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    usageMetadata?: GeminiUsage;
  };
  const text = body.candidates?.[0]?.content?.parts?.find(
    (part) => part.text,
  )?.text;
  if (!text) {
    throw new Error('Gemini returned no description text.');
  }
  const usage = body.usageMetadata;
  return {
    text,
    ...(usage && typeof usage === 'object'
      ? {
          usage: {
            promptTokenCount: numberOrUndefined(usage.promptTokenCount),
            candidatesTokenCount: numberOrUndefined(usage.candidatesTokenCount),
          },
        }
      : {}),
  };
}

async function uploadFile(
  input: GeminiRequest,
  fetchImpl: typeof fetch,
): Promise<{ name: string; uri: string }> {
  const boundary = `filevora-${Date.now().toString(16)}`;
  const head = Buffer.from(
    `--${boundary}\r\ncontent-type: application/json; charset=utf-8\r\n\r\n${JSON.stringify({ file: { displayName: 'filevora-asset' } })}\r\n--${boundary}\r\ncontent-type: ${input.mimeType}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const response = await withRetry(input, () =>
    fetchImpl('https://generativelanguage.googleapis.com/upload/v1beta/files', {
      method: 'POST',
      headers: {
        'content-type': `multipart/related; boundary=${boundary}`,
        'x-goog-api-key': input.apiKey,
        'x-goog-upload-protocol': 'multipart',
      },
      body: Buffer.concat([head, Buffer.from(input.bytes), tail]),
      signal: AbortSignal.timeout(input.timeoutMs ?? 60_000),
    }),
  );
  const body = (await response.json()) as {
    file?: { name?: string; uri?: string };
  };
  if (!body.file?.name || !body.file.uri) {
    throw new Error('Gemini did not return an uploaded file.');
  }
  return { name: body.file.name, uri: body.file.uri };
}

async function deleteFile(
  input: GeminiRequest,
  fetchImpl: typeof fetch,
  name: string,
): Promise<void> {
  const path = name.startsWith('files/') ? name : `files/${name}`;
  await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/${path}`, {
    method: 'DELETE',
    headers: { 'x-goog-api-key': input.apiKey },
    signal: AbortSignal.timeout(input.timeoutMs ?? 60_000),
  }).catch(() => undefined);
}

/** A non-2xx Gemini response, with the fields of Google's JSON error body when present. */
export class GeminiHttpError extends Error {
  readonly httpStatus: number;
  readonly googleStatus?: string;
  readonly googleMessage?: string;
  readonly googleReason?: string;

  constructor(init: {
    httpStatus: number;
    googleStatus?: string;
    googleMessage?: string;
    googleReason?: string;
  }) {
    super(`Gemini returned ${init.httpStatus}.`);
    this.name = 'GeminiHttpError';
    this.httpStatus = init.httpStatus;
    if (init.googleStatus) this.googleStatus = init.googleStatus;
    if (init.googleMessage) this.googleMessage = init.googleMessage;
    if (init.googleReason) this.googleReason = init.googleReason;
  }
}

/** Retries 429 and 5xx with backoff; any other non-2xx stops at once. */
export async function withRetry(
  input: { retryDelayMs?: number },
  send: () => Promise<Response>,
): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await send();
    if (response.ok) return response;
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt === 2) {
      throw await geminiHttpError(response);
    }
    await delay(input.retryDelayMs ?? 200 * 2 ** attempt);
  }
}

async function geminiHttpError(response: Response): Promise<GeminiHttpError> {
  let body: unknown;
  try {
    body = JSON.parse(await response.text());
  } catch {
    body = undefined;
  }
  const error = (body as { error?: Record<string, unknown> } | undefined)
    ?.error;
  const details = Array.isArray(error?.details) ? error.details : [];
  const reason = details
    .map((entry) => (entry as { reason?: unknown } | null)?.reason)
    .find((value): value is string => typeof value === 'string');
  return new GeminiHttpError({
    httpStatus: response.status,
    ...(typeof error?.status === 'string'
      ? { googleStatus: redactString(error.status) }
      : {}),
    ...(typeof error?.message === 'string'
      ? { googleMessage: redactString(error.message) }
      : {}),
    ...(reason ? { googleReason: redactString(reason) } : {}),
  });
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function responseSchema(subjectBox: boolean): object {
  if (!subjectBox) return RESPONSE_SCHEMA;
  return {
    type: 'object',
    properties: {
      ...RESPONSE_SCHEMA.properties,
      subject: {
        type: 'object',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          width: { type: 'number' },
          height: { type: 'number' },
        },
        required: ['x', 'y', 'width', 'height'],
      },
    },
    required: ['description_long', 'description_short', 'tags'],
  };
}

export function parseDescription(
  text: string,
  subjectBox = false,
): GeminiDescription {
  const parsed = JSON.parse(text) as {
    description_long?: unknown;
    description_short?: unknown;
    tags?: unknown;
    subject?: unknown;
  };
  if (
    typeof parsed.description_long !== 'string' ||
    typeof parsed.description_short !== 'string' ||
    !Array.isArray(parsed.tags)
  ) {
    throw new Error('Gemini JSON did not match the description schema.');
  }
  const tags: GeminiTag[] = [];
  for (const entry of parsed.tags) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as { category?: unknown; tag?: unknown };
    if (typeof record.category !== 'string' || typeof record.tag !== 'string') {
      continue;
    }
    tags.push({ category: record.category, tag: record.tag });
  }
  const subject = subjectBox ? parseSubjectBox(parsed.subject) : null;
  return {
    descriptionLong: parsed.description_long,
    descriptionShort: parsed.description_short,
    tags,
    ...(subject ? { subject } : {}),
  };
}
