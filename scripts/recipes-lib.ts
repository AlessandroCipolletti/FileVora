import { redisPreflight } from './docker-services.ts';

/** A recipe that runs longer than this is killed and reported as a timeout. */
export const RECIPE_TIMEOUT_MS = 240_000;

export const RECIPES_REDIS_HINT = [
  'pnpm run recipes reads REDIS_URL and needs Redis answering there, even for the examples that otherwise run in-process.',
  'Start the test services with pnpm services:up, then run: REDIS_URL=redis://127.0.0.1:16379 pnpm run recipes',
  'Or run the test suite with its services in Docker: pnpm test:docker (that runs pnpm test, not the recipes).',
].join('\n');

/** Returns an error message when the recipes cannot start, or undefined when Redis is reachable. */
export function recipesRedisProblem(
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs?: number,
): Promise<string | undefined> {
  // Only REDIS_URL: the examples read that variable and no other.
  return redisPreflight({ REDIS_URL: env.REDIS_URL }, timeoutMs, {
    subject: 'The recipes',
    hint: RECIPES_REDIS_HINT,
  });
}

export interface RecipeRun {
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
  stderr: string;
}

/** Names the cause of a failed recipe (exit code, signal, or timeout) and the last lines of stderr. */
export function describeRecipeFailure(
  id: string,
  run: RecipeRun,
  tailLines = 15,
): string {
  let cause: string;
  const code = (run.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ETIMEDOUT') {
    cause = `timed out after ${RECIPE_TIMEOUT_MS / 1000} seconds`;
  } else if (run.status === null) {
    cause = `killed by signal ${run.signal ?? 'unknown'}`;
  } else if (run.status === 0) {
    cause = 'exit code 0, but the success line did not match the recipe id';
  } else {
    cause = `exit code ${run.status}`;
  }
  const tail = run.stderr.trim().split('\n').filter(Boolean).slice(-tailLines);
  const lines = [`recipe ${id} failed: ${cause}`];
  if (tail.length > 0) {
    lines.push('last stderr lines:', ...tail.map((line) => `  ${line}`));
  }
  return lines.join('\n');
}
