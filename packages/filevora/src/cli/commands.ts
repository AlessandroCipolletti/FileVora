/** Public CLI surface. Help text and the capability manifest both use this list. */
export const CLI_COMMANDS = [
  'capabilities --json',
  'manifest --json',
  'config validate --json',
  'doctor --json',
  'mcp',
  'migrate',
  'cleanup [--dry-run] [--json]',
  'trash purge-expired [--dry-run] [--json]',
  'trash stats --json',
  'usage --tenant <id> [--owner <id>] [--json]',
  'usage --all [--json]',
  'init [--framework express|fastify|hono|next|node] [--database-url url] [--dry-run] [--json]',
  'init --profile local-s3',
  'worker [--once] [--max-jobs=N] [--max-idle-ms=M] [--config=path]',
  '--help',
  '--version',
] as const;
