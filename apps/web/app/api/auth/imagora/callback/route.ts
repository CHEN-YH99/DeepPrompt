import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";

import {
  ACCESS_TOKEN_COOKIE_OPTIONS,
  CLEAR_COOKIE_OPTIONS,
  REFRESH_TOKEN_COOKIE_OPTIONS
} from "@/lib/cookie-defaults";

const STATE_COOKIE = "deepprompt_imagora_sso_state";
const VERIFIER_COOKIE = "deepprompt_imagora_sso_verifier";
const LINK_TICKET_COOKIE = "deepprompt_imagora_link_ticket";
const LINK_EMAIL_COOKIE = "deepprompt_imagora_link_email";
const apiBaseUrl = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:3010";

type SsoResponse = {
  data?: {
    action?: "signed_in" | "link_required";
    link_ticket?: string;
    identity_email?: string | null;
    access_token?: string;
    refresh_token?: string;
  };
};

export async function GET(request: NextRequest) {
  const state = request.nextUrl.searchParams.get("state") ?? "";
  const cookieState = request.cookies.get(STATE_COOKIE)?.value ?? "";
  const verifier = request.cookies.get(VERIFIER_COOKIE)?.value ?? "";
  const code = request.nextUrl.searchParams.get("code") ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(state) || !sameSecret(state, cookieState) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !code) {
    return finishWithError(request, "sso_state");
  }

  let apiResponse: Response;
  try {
    apiResponse = await fetch(`${apiBaseUrl}/v1/auth/imagora/callback`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, code_verifier: verifier }),
      cache: "no-store"
    });
  } catch {
    return finishWithError(request, "sso_unavailable");
  }
  if (!apiResponse.ok) return finishWithError(request, "sso_failed");

  const result = (await apiResponse.json().catch(() => null)) as SsoResponse | null;
  const data = result?.data;
  if (data?.action === "link_required" && data.link_ticket) {
    const response = NextResponse.redirect(new URL("/sso/link", request.url), { status: 303 });
    clearFlowCookies(response);
    response.cookies.set(LINK_TICKET_COOKIE, "", CLEAR_COOKIE_OPTIONS);
    response.cookies.set(LINK_EMAIL_COOKIE, "", CLEAR_COOKIE_OPTIONS);
    response.cookies.set(LINK_TICKET_COOKIE, data.link_ticket, {
      httpOnly: true,
      maxAge: 10 * 60,
      path: "/",
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production"
    });
    if (data.identity_email) {
      response.cookies.set(LINK_EMAIL_COOKIE, data.identity_email, {
        httpOnly: true,
        maxAge: 10 * 60,
        path: "/",
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production"
      });
    }
    return response;
  }
  if (data?.action !== "signed_in" || !data.access_token || !data.refresh_token) {
    return finishWithError(request, "sso_failed");
  }
  const response = NextResponse.redirect(new URL("/", request.url), { status: 303 });
  clearFlowCookies(response);
  response.cookies.set(LINK_TICKET_COOKIE, "", CLEAR_COOKIE_OPTIONS);
  response.cookies.set(LINK_EMAIL_COOKIE, "", CLEAR_COOKIE_OPTIONS);
  response.cookies.set("access_token", data.access_token, ACCESS_TOKEN_COOKIE_OPTIONS);
  response.cookies.set("refresh_token", data.refresh_token, REFRESH_TOKEN_COOKIE_OPTIONS);
  return response;
}

function sameSecret(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function clearFlowCookies(response: NextResponse): void {
  response.cookies.set(STATE_COOKIE, "", CLEAR_COOKIE_OPTIONS);
  response.cookies.set(VERIFIER_COOKIE, "", CLEAR_COOKIE_OPTIONS);
}

function finishWithError(request: NextRequest, error: string): NextResponse {
  const response = NextResponse.redirect(new URL(`/login?error=${error}`, request.url), { status: 303 });
  clearFlowCookies(response);
  response.cookies.set(LINK_TICKET_COOKIE, "", CLEAR_COOKIE_OPTIONS);
  response.cookies.set(LINK_EMAIL_COOKIE, "", CLEAR_COOKIE_OPTIONS);
  return response;
}
