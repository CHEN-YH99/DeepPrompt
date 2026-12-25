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
    apiResponse = await fetch(`${apiBaseUrl}/v1/auth/imagora/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        link_ticket: ticket,
        invite_code: String(form.get("invite_code") ?? "").trim()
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
      json.error?.code === "INVITE_REQUIRED"
        ? "invite_required"
        : json.error?.code === "INVITE_EXPIRED"
          ? "invite_expired"
          : json.error?.code?.startsWith("INVITE_")
            ? "invite_invalid"
            : json.error?.code === "ACCOUNT_EXISTS"
              ? "account_exists"
              : "register_failed";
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
