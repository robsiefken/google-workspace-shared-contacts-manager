import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

export function parseVarsFile(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const index = line.indexOf('=');
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    vars[key] = value;
  }
  return vars;
}

/** Read `.dev.vars` from the project root, then overlay process environment values. */
export function loadVars(): Record<string, string> {
  const file = join(ROOT, '.dev.vars');
  const vars = existsSync(file) ? parseVarsFile(readFileSync(file, 'utf8')) : {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) vars[key] = value;
  }
  return vars;
}

export function resolveDatabasePath(vars: Record<string, string | undefined>): string {
  return resolve(ROOT, vars.DATABASE_PATH || 'data/contacts.sqlite');
}

export function parsePort(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return 8787;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`APP_PORT must be a whole number from 1 to 65535 (got "${value}").`);
  }
  return port;
}
