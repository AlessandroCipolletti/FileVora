export const ERROR_CATEGORIES = [
  'config',
  'auth',
  'upload',
  'storage',
  'processing',
  'quota',
  'internal',
] as const;

export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

export interface ErrorAction {
  id: string;
  description: string;
  command?: string;
  safeToAutomate: boolean;
}

export interface ErrorResolution {
  explanation: string;
  actions: ErrorAction[];
  documentationPath: string;
  verifyCommand?: string;
}

export interface ErrorSpec {
  httpStatus: number;
  category: ErrorCategory;
  retryable: boolean;
  message: string;
  resolution: ErrorResolution;
}

export const doctor = 'npx filevora doctor --json';

export function resolution(
  documentationPath: string,
  explanation: string,
  actions: ErrorAction[],
  verifyCommand?: string,
): ErrorResolution {
  return {
    explanation,
    actions,
    documentationPath,
    ...(verifyCommand ? { verifyCommand } : {}),
  };
}

export function action(
  id: string,
  description: string,
  command?: string,
): ErrorAction {
  return {
    id,
    description,
    safeToAutomate: false,
    ...(command ? { command } : {}),
  };
}
