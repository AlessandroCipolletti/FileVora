# Fixture app

The install check. It imports the built `filevora` package, constructs `createFiles`, and prints `provider=embedded` followed by `{"ok":true,"recipe":"fixture-app"}`. It does not upload a file. `packages/filevora/test/foundations.test.ts` runs it.

```bash
node --experimental-strip-types examples/fixture-app/src/run.ts
```
