// Preload (`node --import`) that makes `@opentelemetry/*` unresolvable, which
// simulates a host that did not install the optional peer. `loadOtelApi()`
// uses CommonJS resolution (createRequire), blocked through
// `Module._resolveFilename`. ESM `import` of the package is blocked too (a
// resolve hook), so a future static or dynamic import in `dist` cannot slip
// past the API-absent test.
import Module from 'node:module';

const blocked = (request) =>
  typeof request === 'string' &&
  (request === '@opentelemetry/api' || request.startsWith('@opentelemetry/'));

const notFound = (request) => {
  const error = new Error(`Cannot find module '${request}'`);
  error.code = 'MODULE_NOT_FOUND';
  return error;
};

const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (blocked(request)) throw notFound(request);
  return resolve.call(this, request, ...rest);
};

if (typeof Module.registerHooks === 'function') {
  // In-thread hooks (Node >= 22.15): cover `import` and `require`.
  Module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (blocked(specifier)) {
        const error = notFound(specifier);
        error.code = 'ERR_MODULE_NOT_FOUND';
        throw error;
      }
      return nextResolve(specifier, context);
    },
  });
} else {
  Module.register(
    `data:text/javascript,${encodeURIComponent(`
      export async function resolve(specifier, context, next) {
        if (specifier === '@opentelemetry/api' || specifier.startsWith('@opentelemetry/')) {
          const error = new Error("Cannot find module '" + specifier + "'");
          error.code = 'ERR_MODULE_NOT_FOUND';
          throw error;
        }
        return next(specifier, context);
      }
    `)}`,
  );
}
