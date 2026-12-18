import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

// One .env at the repository root serves the app, the migrate script and the tests. Variables
// already set in the environment take precedence. Production gets its environment from the
// container, not from this file.
const rootEnv = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);
// Development convenience: the key lives in <repo>/.data/ unless MASTER_KEY_FILE says otherwise
// (it must be an absolute path). A missing file is created at start only while the database holds
// nothing encrypted; otherwise the start is refused (see prepareMasterKey in @zorma/core).
if (process.env.NODE_ENV !== 'production') {
  process.env.MASTER_KEY_FILE ||= fileURLToPath(new URL('../../.data/master.key', import.meta.url));
}

const nextConfig: NextConfig = {
  output: 'standalone',
  // Trace workspace packages from the monorepo root so the standalone output is complete.
  outputFileTracingRoot: fileURLToPath(new URL('../..', import.meta.url)),
  // Workspace packages ship TypeScript sources.
  transpilePackages: [
    '@zorma/auth',
    '@zorma/connector-email',
    '@zorma/connector-m365-mail',
    '@zorma/connector-paperless',
    '@zorma/connector-patchmon',
    '@zorma/connector-proxmox',
    '@zorma/connector-remote-mcp',
    '@zorma/connector-sdk',
    '@zorma/core',
    '@zorma/db',
    '@zorma/gateway',
    '@zorma/jobs',
    '@zorma/shared',
  ],
  // unpdf loads pdf.js with a dynamic import; it must stay a runtime dependency.
  serverExternalPackages: ['mysql2', 'unpdf'],
  // Compression is left to the reverse proxy; it would also buffer SSE responses.
  compress: false,
  poweredByHeader: false,
  // Keep `next dev` from writing generated AGENTS.md files into the repository.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default nextConfig;
