import { getGateway } from '@/lib/gateway';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Thin adapter: all MCP logic lives in @zorma/gateway. GET (event stream) and DELETE (session
 * end) are served for passthrough instances; the gateway answers them with 405 for every other
 * instance, after authentication and the usual 404 rules.
 */
async function handle(req: Request, ctx: RouteContext<'/mcp/[slug]'>): Promise<Response> {
  const { slug } = await ctx.params;
  const gateway = await getGateway();
  return gateway.handle(req, slug);
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
