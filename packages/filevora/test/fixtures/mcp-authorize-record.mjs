// `filevora mcp --authorize` fixture (test/mcp-auth.test.ts). Appends every
// authorize input as one JSON line to FILEVORA_TEST_AUTHORIZE_LOG and denies
// the operations listed in FILEVORA_TEST_AUTHORIZE_DENY (comma-separated).
// FILEVORA_TEST_AUTHORIZE_LOADS gets one line per module evaluation.
// Default-export form, with a policy, to cover `export default { authorize, policy }`.
import { appendFileSync } from 'node:fs';
import process from 'node:process';

// Module evaluation: the server must load the module exactly once.
if (process.env.FILEVORA_TEST_AUTHORIZE_LOADS) {
  appendFileSync(process.env.FILEVORA_TEST_AUTHORIZE_LOADS, 'loaded\n');
}

const deny = new Set(
  (process.env.FILEVORA_TEST_AUTHORIZE_DENY ?? '').split(',').filter(Boolean),
);

export default {
  authorize(input) {
    const log = process.env.FILEVORA_TEST_AUTHORIZE_LOG;
    if (log) {
      appendFileSync(
        log,
        `${JSON.stringify({
          operation: input.operation,
          tool: input.tool,
          via: input.via,
          file: input.file,
          principal: input.principal,
        })}\n`,
      );
    }
    return !deny.has(input.operation);
  },
  policy() {
    return {};
  },
};
