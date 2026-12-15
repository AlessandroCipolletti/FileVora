/**
 * Host decision immediately before Gemini. The worker calls this in process.
 * It is not an environment variable and it is not a webhook.
 * Return `{ accept: false }` to skip Gemini. Return `{ accept: true, release }`
 * after reserving a slot; `release` runs only when the description does not finish.
 */
export interface DescriptionAdmission {
  tenantId: string;
  fileId: string;
}

export interface DescriptionDecision {
  accept: boolean;
  release?: () => void | Promise<void>;
}

export type AdmitDescription = (
  input: DescriptionAdmission,
) => Promise<DescriptionDecision | void> | DescriptionDecision | void;

let admit: AdmitDescription | undefined;

/** Install the gate for this process. Call it before `startWorker` or `createFiles`. */
export function setDescriptionAdmit(next: AdmitDescription | undefined): void {
  admit = next;
}

export function descriptionAdmit(): AdmitDescription | undefined {
  return admit;
}
