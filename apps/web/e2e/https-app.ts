/**
 * A second instance of the production build for specs that need a browser session or an empty
 * database (first-run setup): its own database, started the way the container runs it, behind a
 * small TLS front.
 *
 * The app insists on an https public origin (Secure `__Host-` cookie, same-origin check on every
 * POST), which a plain-http listener cannot satisfy for a real browser. The front terminates TLS
 * with a throw-away certificate (use `ignoreHTTPSErrors`), keeps the public Host and adds the
 * `X-Forwarded-For` a reverse proxy would. Chromium resolves `zorma.test` to loopback via the
 * launch argument in playwright.config.ts.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { createServer as createHttpsServer } from 'node:https';
import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createTestCertificates } from '@zorma/connector-sdk/testing';
import { createMigratedDatabase, dropTestDatabase } from '@zorma/db/testing';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));

/** A port nobody listens on right now (parallel runs and other apps share the machine). */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

export interface HttpsApp {
  origin: string;
  /** Connection URL of the run's database, for seeding through the services. */
  databaseUrl: string;
  /** The one-time code the server printed at start (empty when no setup is required). */
  setupCode: string;
  stop(): Promise<void>;
}

const SETUP_CODE = /^\s{6}([A-Z0-9]{5}(?:-[A-Z0-9]+)+)\s*$/m;

export async function startHttpsApp(): Promise<HttpsApp> {
  const [backendPort, httpsPort] = [await freePort(), await freePort()];
  const origin = `https://zorma.test:${httpsPort}`;
  const database = `zorma_e2e_app_${Date.now().toString(36)}`;
  const databaseUrl = await createMigratedDatabase(database);

  const child: ChildProcess = spawn('node', ['.next/standalone/apps/web/server.js'], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(backendPort),
      HOSTNAME: '127.0.0.1',
      NEXT_TELEMETRY_DISABLED: '1',
      DATABASE_URL: databaseUrl,
      PUBLIC_BASE_URL: origin,
      MASTER_KEY_FILE: process.env.ZORMA_E2E_MASTER_KEY_FILE,
      TRUSTED_PROXY_HOPS: '1',
      MCP_ALLOWED_ORIGINS: '',
      ADMIN_ALLOWED_CIDRS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout!.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr!.on('data', (chunk: Buffer) => (output += chunk.toString()));

  const deadline = Date.now() + 60_000;
  let setupCode: string;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`the app exited early:\n${output}`);
    setupCode = SETUP_CODE.exec(output)?.[1] ?? '';
    if (setupCode) break;
    if (Date.now() > deadline) throw new Error(`the app did not print a setup code:\n${output}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  const { leaf } = createTestCertificates({ hosts: ['zorma.test'] });
  const front = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
    const upstream = httpRequest(
      {
        host: '127.0.0.1',
        port: backendPort,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, 'x-forwarded-for': '203.0.113.7' },
      },
      (response) => {
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(res);
      },
    );
    upstream.on('error', () => {
      res.writeHead(502).end();
    });
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => front.listen(httpsPort, '127.0.0.1', resolve));

  return {
    origin,
    databaseUrl,
    setupCode,
    async stop() {
      front.closeAllConnections();
      await new Promise((resolve) => front.close(resolve));
      child.kill('SIGTERM');
      await new Promise((resolve) =>
        child.exitCode !== null ? resolve(null) : child.once('exit', resolve),
      );
      await dropTestDatabase(database);
    },
  };
}
