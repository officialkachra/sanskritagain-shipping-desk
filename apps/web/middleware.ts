import { NextResponse, type NextRequest } from "next/server";
import { COOKIE, verify } from "./lib/session";

export async function middleware(req: NextRequest) {
  // Public customer tracking page (exactly /track) — no login. Internal /tracking stays protected.
  if (req.nextUrl.pathname === "/track") { const r = NextResponse.next(); r.headers.set("X-Robots-Tag", "noindex, nofollow"); return r; }
  const s = await verify(req.cookies.get(COOKIE)?.value);
  if (!s) return NextResponse.redirect(new URL("/login", req.url));
  const res = NextResponse.next();
  res.headers.set("X-Robots-Tag", "noindex, nofollow");
  return res;
}
export const config = { matcher: ["/((?!login|api/mcp/|_next/static|_next/image|favicon.ico|robots.txt).*)"] };
