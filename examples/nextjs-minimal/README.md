# nextjs-minimal

Next.js App Router route for Filevora. The catch-all route is `app/api/files/[[...path]]/route.ts`. It exports `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, and `DELETE` built from `createNextHandlers` in `filevora/next`.

Next.js is not installed in this example. `server.ts` loads the same route module and serves it with Node's `http`, so the recipe runs without the Next build. Copy `app/api/files/[[...path]]/route.ts` into a Next app to use it as-is, and adjust the imports to your own `lib/` and `shared/` modules.

## Recipe check (no services)

```bash
node --experimental-strip-types examples/nextjs-minimal/server.ts --check
```

Prints `{"ok":true,"recipe":"nextjs-minimal"}` after an HTTP upload round trip.

## Run the stand-in server

```bash
node --experimental-strip-types examples/nextjs-minimal/server.ts
```

Without `--check` it reads the same environment as `examples/node-minimal`.
