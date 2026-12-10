import { NextResponse, type NextRequest } from "next/server";
import { delhiveryMcpEnvFrom, handleMcpPost, secretMatches } from "@shipdesk/core";

// Delhivery MCP endpoint for Claude (custom connector). URL: https://<app>/api/mcp/<MCP_SECRET>
// The secret in the path is the only auth, so keep the URL private. Rotate by changing MCP_SECRET in Vercel.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const env = process.env as Record<string, string | undefined>;
const deny = () => new NextResponse("Not found", { status: 404 });

export async function POST(req: NextRequest, ctx: { params: Promise<{ key: string }> }) {
  const { key } = await ctx.params;
  if (!secretMatches(key, env.MCP_SECRET?.trim())) return deny();
  let body: unknown;
  try { body = await req.json(); } catch { return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, { status: 400 }); }
  const out = await handleMcpPost(body, delhiveryMcpEnvFrom(env));
  if (out === null) return new NextResponse(null, { status: 202 });
  return NextResponse.json(out, { headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
}

// Stateless server: no SSE stream, no sessions.
export async function GET(_req: NextRequest, ctx: { params: Promise<{ key: string }> }) {
  const { key } = await ctx.params;
  if (!secretMatches(key, env.MCP_SECRET?.trim())) return deny();
  return new NextResponse("Method not allowed", { status: 405, headers: { Allow: "POST" } });
}
export async function DELETE() { return new NextResponse(null, { status: 405 }); }
