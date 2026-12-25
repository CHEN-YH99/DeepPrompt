import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";

const STATE_COOKIE = "deepprompt_imagora_sso_state";
const VERIFIER_COOKIE = "deepprompt_imagora_sso_verifier";
const COOKIE_OPTIONS = {
  httpOnly: true,
  maxAge: 5 * 60,
  path: "/",
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production"
};

export async function GET(request: NextRequest) {
  const clientId = process.env.IMAGORA_SSO_CLIENT_ID?.trim();
  const authorizeUrl = process.env.IMAGORA_SSO_AUTHORIZE_URL?.trim();
  const redirectUri = process.env.IMAGORA_SSO_REDIRECT_URI?.trim();
  if (!clientId || !authorizeUrl || !redirectUri) {
    return NextResponse.redirect(new URL("/login?error=sso_config", request.url), { status: 303 });
  }

  let destination: URL;
  try {
    destination = new URL(authorizeUrl);
    const callback = new URL(redirectUri);
    if (
      !["http:", "https:"].includes(destination.protocol) ||
      (process.env.NODE_ENV === "production" && (destination.protocol !== "https:" || callback.protocol !== "https:")) ||
      destination.username || destination.password || destination.hash ||
      callback.username || callback.password || callback.hash || callback.origin !== request.nextUrl.origin
    ) {
      throw new Error("Invalid authorization URL");
    }
  } catch {
    return NextResponse.redirect(new URL("/login?error=sso_config", request.url), { status: 303 });
  }

  const state = crypto.randomBytes(32).toString("base64url");
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const mode = request.nextUrl.searchParams.get("mode") === "register" ? "register" : "login";
  destination.searchParams.set("client_id", clientId);
  destination.searchParams.set("redirect_uri", redirectUri);
  destination.searchParams.set("response_type", "code");
  destination.searchParams.set("state", state);
  destination.searchParams.set("code_challenge", challenge);
  destination.searchParams.set("code_challenge_method", "S256");
  destination.searchParams.set("mode", mode);

  const response = NextResponse.redirect(destination, { status: 303 });
  response.headers.set("cache-control", "no-store");
  response.cookies.set(STATE_COOKIE, state, COOKIE_OPTIONS);
  response.cookies.set(VERIFIER_COOKIE, verifier, COOKIE_OPTIONS);
  return response;
}
