import { NextRequest, NextResponse } from "next/server";

import { ACCESS_TOKEN_COOKIE_OPTIONS, REFRESH_TOKEN_COOKIE_OPTIONS } from "@/lib/cookie-defaults";

const apiBaseUrl = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:3010";

export async function POST(request: NextRequest) {
  if (request.headers.get("origin") !== request.nextUrl.origin) {
    return NextResponse.json({ error: { code: "FORBIDDEN", message: "请求来源不合法" } }, { status: 403 });
  }
  const accessToken = request.cookies.get("access_token")?.value;
  if (!accessToken) {
    return NextResponse.json({ error: { code: "UNAUTHORIZED", message: "请先登录" } }, { status: 401 });
  }
  let body: { current_password?: string; new_password?: string };
  try {
    body = (await request.json()) as { current_password?: string; new_password?: string };
  } catch {
    return NextResponse.json({ error: { code: "BAD_REQUEST", message: "请求格式不正确" } }, { status: 400 });
  }
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl}/v1/auth/password`, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store"
    });
  } catch {
    return NextResponse.json({ error: { code: "API_UNREACHABLE", message: "账号服务暂时不可用" } }, { status: 503 });
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) return NextResponse.json(payload, { status: response.status });
  const result = NextResponse.json(payload);
  const data = payload.data as { access_token?: string; refresh_token?: string } | undefined;
  if (data?.access_token) result.cookies.set("access_token", data.access_token, ACCESS_TOKEN_COOKIE_OPTIONS);
  if (data?.refresh_token) result.cookies.set("refresh_token", data.refresh_token, REFRESH_TOKEN_COOKIE_OPTIONS);
  return result;
}
