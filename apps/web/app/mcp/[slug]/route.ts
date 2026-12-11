import { methodNotAllowedResponse } from '@zorma/gateway';
import { getGateway } from '@/lib/gateway';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Thin adapter: all MCP logic lives in @zorma/gateway. */
export async function POST(req: Request, ctx: RouteContext<'/mcp/[slug]'>) {
  const { slug } = await ctx.params;
  const gateway = await getGateway();
  return gateway.handle(req, slug);
}

/** Stateless transport: no SSE stream on GET, no sessions to DELETE. */
export function GET() {
  return methodNotAllowedResponse();
}

export function DELETE() {
  return methodNotAllowedResponse();
}
