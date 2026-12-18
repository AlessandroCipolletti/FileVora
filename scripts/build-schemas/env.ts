import {
  ENV_OPTION_MAP,
  type EnvVarKey,
} from '../../packages/filevora/dist/config/schema.js';

export function renderEnvTable(): string {
  const keys = Object.keys(ENV_OPTION_MAP) as EnvVarKey[];
  const rows = keys.map((key) => {
    const entry = ENV_OPTION_MAP[key];
    const def = entry.default === null ? '—' : `\`${String(entry.default)}\``;
    const stability = entry.experimental ? '`experimental`' : '`stable`';
    return `| \`${key}\` | \`${entry.option}\` | ${def} | ${stability} |`;
  });
  return [
    '| Environment variable | `FilesOptions` path | Default | Stability |',
    '| --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
}
