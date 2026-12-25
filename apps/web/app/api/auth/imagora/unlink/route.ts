import { NextRequest, NextResponse } from "next/server";

import { ACCESS_TOKEN_COOKIE_OPTIONS, CLEAR_COOKIE_OPTIONS, REFRESH_TOKEN_COOKIE_OPTIONS } from "@/lib/cookie-defaults";

const apiBaseUrl = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:3010";

export async function POST(request: NextRequest) {
  if (request.headers.get("origin") !== request.nextUrl.origin) {
    return NextResponse.json({ error: { code: "FORBIDDEN", message: "请求来源不合法" } }, { status: 403 });
  }
  const accessToken = request.cookies.get("access_token")?.value;
  if (!accessToken) {
    return NextResponse.json({ error: { code: "UNAUTHORIZED", message: "请先登录" } }, { status: 401 });
  }
  const body = await request.json().catch(() => null) as { current_password?: string } | null;
  if (!body || typeof body.current_password !== "string") {
    return NextResponse.json({ error: { code: "BAD_REQUEST", message: "请输入当前密码" } }, { status: 400 });
  }
  let apiResponse: Response;
  try {
    apiResponse = await fetch(`${apiBaseUrl}/v1/auth/imagora/unlink`, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ current_password: body.current_password }),
      cache: "no-store"
    });
  } catch {
    return NextResponse.json({ error: { code: "API_UNREACHABLE", message: "账号服务暂时不可用" } }, { status: 503 });
  }
  const payload = await apiResponse.json().catch(() => ({})) as {
    data?: { access_token?: string; refresh_token?: string };
    error?: { code?: string; message?: string };
  };
  if (!apiResponse.ok || !payload.data?.access_token || !payload.data.refresh_token) {
    return NextResponse.json(payload, { status: apiResponse.ok ? 502 : apiResponse.status });
  }
  const result = NextResponse.json({ data: { unlinked: true } });
  result.cookies.set("access_token", payload.data.access_token, ACCESS_TOKEN_COOKIE_OPTIONS);
  result.cookies.set("refresh_token", payload.data.refresh_token, REFRESH_TOKEN_COOKIE_OPTIONS);
  result.cookies.set("deepprompt_imagora_link_ticket", "", CLEAR_COOKIE_OPTIONS);
  result.cookies.set("deepprompt_imagora_link_email", "", CLEAR_COOKIE_OPTIONS);
  return result;
}
