import { NextRequest, NextResponse } from "next/server";
import {
  ACCESS_TOKEN_COOKIE_OPTIONS,
  CLEAR_COOKIE_OPTIONS,
  REFRESH_TOKEN_COOKIE_OPTIONS
} from "@/lib/cookie-defaults";

const LINK_TICKET_COOKIE = "deepprompt_imagora_link_ticket";
const LINK_EMAIL_COOKIE = "deepprompt_imagora_link_email";
const apiBaseUrl = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:3010";

export async function POST(request: NextRequest) {
  if (!sameOrigin(request)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const ticket = request.cookies.get(LINK_TICKET_COOKIE)?.value;
  if (!ticket) return NextResponse.redirect(new URL("/login?error=sso_expired", request.url), { status: 303 });
  const form = await request.formData();
  if (form.get("confirm_link") !== "yes") {
    return NextResponse.redirect(new URL("/sso/link?error=confirmation_required", request.url), { status: 303 });
  }
  let apiResponse: Response;
  try {
    apiResponse = await fetch(`${apiBaseUrl}/v1/auth/imagora/link`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        link_ticket: ticket,
        account: String(form.get("account") ?? "").trim(),
        password: String(form.get("password") ?? "")
      }),
      cache: "no-store"
    });
  } catch {
    return NextResponse.redirect(new URL("/sso/link?error=api_unreachable", request.url), { status: 303 });
  }
  const json = (await apiResponse.json().catch(() => ({}))) as {
    error?: { code?: string };
    data?: { access_token?: string; refresh_token?: string };
  };
  if (!apiResponse.ok || !json.data?.access_token || !json.data.refresh_token) {
    const error =
      json.error?.code === "LINK_EXPIRED" ? "sso_expired"
        : json.error?.code === "ACCOUNT_DISABLED" ? "account_disabled"
          : json.error?.code === "ACCOUNT_LOCKED" ? "account_locked"
            : json.error?.code === "IDENTITY_ALREADY_LINKED" || apiResponse.status === 409 ? "already_linked"
              : json.error?.code === "INVALID_CREDENTIALS" || apiResponse.status === 401 ? "invalid_credentials"
                : "link_failed";
    return NextResponse.redirect(new URL(`/sso/link?error=${error}`, request.url), { status: 303 });
  }
  const response = NextResponse.redirect(new URL("/me/account?linked=1", request.url), { status: 303 });
  response.cookies.set("access_token", json.data.access_token, ACCESS_TOKEN_COOKIE_OPTIONS);
  response.cookies.set("refresh_token", json.data.refresh_token, REFRESH_TOKEN_COOKIE_OPTIONS);
  response.cookies.set(LINK_TICKET_COOKIE, "", CLEAR_COOKIE_OPTIONS);
  response.cookies.set(LINK_EMAIL_COOKIE, "", CLEAR_COOKIE_OPTIONS);
  return response;
}

function sameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get("origin");
  return origin === request.nextUrl.origin;
}
