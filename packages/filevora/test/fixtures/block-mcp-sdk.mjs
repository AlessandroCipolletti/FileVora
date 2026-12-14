// Preload (`node --import`) that makes `@modelcontextprotocol/*` unresolvable,
// which simulates a host that did not install the optional MCP SDK peer.
// `loadMcpSdk()` uses CommonJS resolution (createRequire), blocked through
// `Module._resolveFilename`. ESM `import` of the package is blocked too (a
// resolve hook), so a future static or dynamic import in `dist` cannot slip
// past the SDK-absent test.
import Module from 'node:module';

const blocked = (request) =>
  typeof request === 'string' && request.startsWith('@modelcontextprotocol/');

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
        if (specifier.startsWith('@modelcontextprotocol/')) {
          const error = new Error("Cannot find module '" + specifier + "'");
          error.code = 'ERR_MODULE_NOT_FOUND';
          throw error;
        }
        return next(specifier, context);
      }
    `)}`,
  );
}
