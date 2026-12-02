export interface ProcessingJobData {
  fileId: string;
  tenantId: string;
  type: string;
  payload: Record<string, unknown>;
  schemaVersion: number;
}
