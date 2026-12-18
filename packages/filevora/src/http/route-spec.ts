import type { FileOperation } from '../types/index.js';

export interface HttpRouteSpec {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  name: string;
  operation: FileOperation;
  auth: 'principal' | 'token';
  experimental?: boolean;
  request: Record<string, unknown>;
  response: Record<string, unknown>;
}
