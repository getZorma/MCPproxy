/**
 * The reverse proxy of the browser specs: terminates TLS for the public origin with a throw-away
 * certificate for `zorma.test` and forwards to the app's plain-http listener, keeping the `Host`
 * and adding the `X-Forwarded-For` a proxy adds. The app insists on an https public origin
 * (`Secure` `__Host-` cookie, same-origin check on every write), so this is what lets a real
 * browser sign in, follow redirects and post forms unmodified. Browsers resolve `zorma.test` to
 * loopback through the launch argument in `playwright.config.ts` and accept the certificate
 * with `ignoreHTTPSErrors`.
 *
 * Run as a script (`node e2e/tls-front.ts <listenPort> <backendPort>`, see the config's
 * `webServer`) or start one in-process with `startTlsFront()`.
 */
import { request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, type Server } from 'node:https';
import { createTestCertificates } from '@zorma/connector-sdk/testing';

export const CLIENT_IP = '203.0.113.7';

export async function startTlsFront(options: {
  listenPort: number;
  backendPort: number;
}): Promise<Server> {
  const { leaf } = createTestCertificates({ hosts: ['zorma.test'] });
  const front = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
    const upstream = httpRequest(
      {
        host: '127.0.0.1',
        port: options.backendPort,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, 'x-forwarded-for': CLIENT_IP },
      },
      (response) => {
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  await new Promise<void>((resolve, reject) => {
    front.once('error', reject);
    front.listen(options.listenPort, '127.0.0.1', resolve);
  });
  return front;
}

if (import.meta.main) {
  const [listenPort, backendPort] = process.argv.slice(2).map(Number);
  if (!listenPort || !backendPort) {
    throw new Error('usage: node e2e/tls-front.ts <listenPort> <backendPort>');
  }
  const front = await startTlsFront({ listenPort, backendPort });
  const stop = () => {
    front.closeAllConnections();
    front.close(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.stdout.write(`TLS front on ${listenPort} → ${backendPort}\n`);
}
