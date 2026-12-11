# nestjs-minimal

A Nest-style controller around the Filevora HTTP handler, with the same host wiring as the other examples.

This example does not install the Nest runtime. That keeps the repo's dependencies small. The `FilesController.files()` method is the body a `@Controller()` method would have: Nest passes the Web `Request`, and the method returns the `Response` from the Filevora handler. To use it in a Nest app, decorate the class with `@Controller()` and the method with `@All('api/files/*path')`, and keep `filevora/http` as the handler.

## Recipe check (no services)

```bash
node --experimental-strip-types examples/nestjs-minimal/main.ts --check
```

Prints `{"ok":true,"recipe":"nestjs-minimal"}` after an HTTP upload round trip. Without `--check`, the server listens on `PORT` and reads the same environment as `examples/node-minimal`.
