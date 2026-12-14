// Preload (`node --import`) that makes `@opentelemetry/*` unresolvable through
// CommonJS resolution, which is what `loadOtelApi()` uses (createRequire).
// Simulates a host that did not install the optional peer.
import Module from 'node:module';

const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (typeof request === 'string' && request.startsWith('@opentelemetry/')) {
    const error = new Error(`Cannot find module '${request}'`);
    error.code = 'MODULE_NOT_FOUND';
    throw error;
  }
  return resolve.call(this, request, ...rest);
};
