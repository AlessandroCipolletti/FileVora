import type { FilesHandlerOptions } from './handler-options.js';
import type { RequestContext } from '../server/request-context.js';
import type { Telemetry } from '../telemetry/index.js';
import type { Principal } from '../types/index.js';
import type { MatchedRoute } from './route-table.js';

export interface DispatchContext {
  options: FilesHandlerOptions;
  request: Request;
  principal: Principal;
  route: MatchedRoute;
  basePath: string;
  origin: string;
  requestId: string;
  tel: Telemetry;
  ctx: RequestContext;
}
