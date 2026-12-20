import { NextRequest, NextResponse } from "next/server";

const path = "/login/oauth/callback";
const cookie = "woney_apple_return";
const options = { path, httpOnly: true, secure: true, sameSite: "lax" as const };

// Apple returns scoped authorization by form POST. Keep its code out of URLs
// while returning to the same tab that holds the matching state in memory.
export async function middleware(request: NextRequest) {
  if (request.method !== "POST") return NextResponse.next();

  if (request.headers.get("x-woney-apple") === "consume") {
    const payload = request.cookies.get(cookie)?.value;
    const response = new NextResponse(payload ?? null, {
      status: payload ? 200 : 410,
      headers: { "Cache-Control": "no-store", "Content-Type": "text/plain" },
    });
    response.cookies.set(cookie, "", { ...options, maxAge: 0 });
    return response;
  }

  if (!request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) {
    return new NextResponse(null, { status: 415 });
  }
  const body = new URLSearchParams(await request.text());
  const fields = new URLSearchParams();
  for (const key of ["code", "state", "error"]) {
    const value = body.get(key);
    if (value) fields.set(key, value);
  }
  const payload = fields.toString();
  if (!fields.get("state")?.startsWith("apple:") || payload.length > 3000) {
    return NextResponse.redirect(new URL(path, request.url), 303);
  }
  const response = NextResponse.redirect(new URL(path + "?apple=1", request.url), 303);
  response.headers.set("Cache-Control", "no-store");
  response.cookies.set(cookie, payload, { ...options, maxAge: 60 });
  return response;
}

export const config = { matcher: "/login/oauth/callback" };
