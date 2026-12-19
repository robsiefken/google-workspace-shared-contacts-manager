import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const MOCK_SCRIPT = fileURLToPath(new URL('../dev/mock-google.mjs', import.meta.url));

async function getFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('local Google mock', () => {
  it('starts with zero contacts before tests seed it', async () => {
    const port = await getFreePort();
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [MOCK_SCRIPT], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, MOCK_GOOGLE_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      let contacts: unknown = null;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        try {
          const response = await fetch(`${base}/__mock/state`, { signal: AbortSignal.timeout(1000) });
          if (response.ok) {
            contacts = ((await response.json()) as { contacts?: unknown }).contacts;
            break;
          }
        } catch {
          // The mock may still be starting.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(contacts).toEqual([]);
    } finally {
      if (child.exitCode === null) {
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        child.kill();
        await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 1500))]);
      }
    }
  });
});
