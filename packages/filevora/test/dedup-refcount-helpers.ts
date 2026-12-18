import { readAll } from '../dist/storage/stage.js';
import type { StorageDriver } from '../dist/types/index.js';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const TENANT = principal.tenantId;

async function readObject(
  storage: StorageDriver,
  key: string,
): Promise<Buffer | null> {
  if (!(await storage.headObject(key))) return null;
  return Buffer.from(await readAll(await storage.getObject(key)));
}

export { TENANT, principal, readObject };
