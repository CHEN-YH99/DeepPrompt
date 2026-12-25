import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import type { Request, Response } from "express";
import type { RequestHandler } from "express";
import type { Pool } from "pg";
import type { AuthUser } from "@deepprompt/types";

type StoredUser = AuthUser & { password_hash: string; is_active: boolean; local_password_set?: boolean; auth_token_version?: number };

type SsoRouteDependencies = {
  pgClient: Pool;
  jwtSecret: string;
  accessTokenExpiresInSeconds: number;
  cookieSecure: boolean;
  checkAccountLock: (account: string) => Promise<{ locked: boolean; retryAfter: number }>;
  recordLoginFailure: (account: string) => Promise<void>;
  clearLoginFailures: (account: string) => Promise<void>;
  revokeAllUserSessions: (userId: string) => Promise<number>;
  requireAuth: RequestHandler;
  viewer: (req: Request) => AuthUser;
  signAccessToken: (user: AuthUser) => string;
  signRefreshToken: (user: AuthUser) => string;
  saveSession: (userId: string, refreshToken: string, req: Request) => Promise<{ expiresAt: Date }>;
  generateNickname: () => string;
  success: (res: Response, data: unknown) => void;
  fail: (res: Response, status: number, code: string, message: string) => void;
};

type ImagoraIdentity = {
  id: string;
  email: string | null;
  email_verified: boolean;
};

type LinkTransaction = {
  id: string;
  imagora_user_id: string;
  imagora_email: string | null;
  email_verified: boolean;
  expires_at: Date;
  consumed_at: Date | null;
};

export function registerImagoraSsoRoutes(
  app: import("express").Express,
  deps: SsoRouteDependencies
): void {
  const post = (
    path: string,
    handler: (req: Request, res: Response) => Promise<void>,
    ...middleware: RequestHandler[]
  ) => {
    app.post(path, ...middleware, (req, res, next) => {
      res.setHeader("Cache-Control", "no-store");
      void handler(req, res).catch(next);
    });
  };

  app.get("/v1/auth/imagora/status", deps.requireAuth, async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const user = deps.viewer(req);
      const result = await deps.pgClient.query<{ imagora_email: string | null; email_verified: boolean }>(
        `SELECT imagora_email, email_verified FROM imagora_identity_links WHERE user_id = $1 LIMIT 1`,
        [user.id]
      );
      deps.success(res, { linked: Boolean(result.rows[0]), email: result.rows[0]?.imagora_email ?? null });
    } catch (error) {
      next(error);
    }
  });

  post("/v1/auth/imagora/unlink", async (req, res) => {
    const user = deps.viewer(req);
    const password = typeof (req.body as { current_password?: unknown } | undefined)?.current_password === "string"
      ? (req.body as { current_password: string }).current_password
      : "";
    if (!password || password.length > 128) {
      deps.fail(res, 400, "CURRENT_PASSWORD_REQUIRED", "Enter your current DeepPrompt password");
      return;
    }
    const accountResult = await deps.pgClient.query<StoredUser>(
       `SELECT id, email, phone, nickname, role, points, password_hash, is_active, local_password_set, auth_token_version
       FROM users WHERE id = $1 AND is_active = TRUE LIMIT 1`,
      [user.id]
    );
    const account = accountResult.rows[0];
    if (!account?.is_active || !account.local_password_set || !(await bcrypt.compare(password, account.password_hash))) {
      deps.fail(res, 401, "INVALID_CREDENTIALS", "Current DeepPrompt password is incorrect");
      return;
    }
    const recentUnlink = await deps.pgClient.query(
      `SELECT 1 FROM audit_logs
       WHERE actor_id = $1 AND action = 'auth.imagora.unlink'
         AND created_at > NOW() - INTERVAL '5 minutes'
       LIMIT 1`,
      [user.id]
    );
    if (recentUnlink.rows[0]) {
      deps.fail(res, 429, "UNLINK_COOLDOWN", "Please wait before unlinking Imagora again");
      return;
    }

    const client = await deps.pgClient.connect();
    try {
      await client.query("BEGIN");
      const linked = await client.query<{ imagora_user_id: string; imagora_email: string | null }>(
        `DELETE FROM imagora_identity_links WHERE user_id = $1
         RETURNING imagora_user_id, imagora_email`,
        [user.id]
      );
      if (!linked.rows[0]) {
        await client.query("ROLLBACK");
        deps.fail(res, 404, "IDENTITY_NOT_LINKED", "No Imagora account is linked");
        return;
      }
      await client.query(
        `INSERT INTO audit_logs
          (actor_id, actor_role, action, target_type, target_id, payload, ip_address, user_agent)
         VALUES ($1, $2, 'auth.imagora.unlink', 'imagora_identity', $3, $4, $5, $6)`,
        [user.id, user.role, linked.rows[0].imagora_user_id, { source: "account_settings" }, getClientIp(req), (req.get("user-agent") ?? "").slice(0, 1024) || null]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    await deps.revokeAllUserSessions(user.id);
    await issueDeepPromptSession(req, res, user, deps);
  }, deps.requireAuth);

  post("/v1/auth/imagora/callback", async (req, res) => {
    const { code, code_verifier: codeVerifier } = (req.body ?? {}) as {
      code?: string;
      code_verifier?: string;
    };
    if (!isValidAuthorizationCode(code) || !isValidCodeVerifier(codeVerifier)) {
      deps.fail(res, 400, "BAD_REQUEST", "A valid authorization code and verifier are required");
      return;
    }

    const clientId = process.env.IMAGORA_SSO_CLIENT_ID?.trim();
    const clientSecret = process.env.IMAGORA_SSO_CLIENT_SECRET?.trim();
    const tokenUrl = process.env.IMAGORA_SSO_TOKEN_URL?.trim();
    const redirectUri = process.env.IMAGORA_SSO_REDIRECT_URI?.trim();
    if (!clientId || !clientSecret || clientSecret.length < 32 || clientSecret.startsWith("replace-with-") || !tokenUrl || !redirectUri) {
      deps.fail(res, 503, "SSO_NOT_CONFIGURED", "Imagora sign-in is not configured");
      return;
    }

    let response: globalThis.Response;
    try {
      response = await fetch(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          code_verifier: codeVerifier,
          redirect_uri: redirectUri
        }),
        cache: "no-store",
        signal: AbortSignal.timeout(8_000)
      });
    } catch {
      deps.fail(res, 502, "IMAGORA_UNAVAILABLE", "Imagora sign-in is temporarily unavailable");
      return;
    }
    if (!response.ok) {
      deps.fail(res, 401, "IMAGORA_CODE_INVALID", "The Imagora sign-in code is invalid or expired");
      return;
    }

    const payload = (await response.json().catch(() => null)) as
      | { data?: Partial<ImagoraIdentity> }
      | null;
    const identity = payload?.data;
    if (
      typeof identity?.id !== "string" ||
      !identity.id ||
      (identity.email !== null && typeof identity.email !== "string") ||
      typeof identity.email_verified !== "boolean"
    ) {
      deps.fail(res, 502, "IMAGORA_RESPONSE_INVALID", "Imagora returned an invalid identity");
      return;
    }

    if (!identity.email_verified) {
      deps.fail(res, 403, "EMAIL_UNVERIFIED", "Verify your Imagora email before signing in");
      return;
    }

    const linkResult = await deps.pgClient.query<{ user_id: string }>(
      "SELECT user_id FROM imagora_identity_links WHERE imagora_user_id = $1 LIMIT 1",
      [identity.id]
    );
    if (linkResult.rows[0]) {
      const user = await loadActiveUser(deps.pgClient, linkResult.rows[0].user_id);
      if (!user) {
        deps.fail(res, 403, "ACCOUNT_DISABLED", "The linked DeepPrompt account is unavailable");
        return;
      }
      await issueDeepPromptSession(req, res, user, deps);
      return;
    }

    const verifiedIdentity: ImagoraIdentity = {
      id: identity.id!,
      email: identity.email ?? null,
      email_verified: identity.email_verified
    };
    const linkTicket = await createLinkTransaction(deps.pgClient, verifiedIdentity);
    deps.success(res, {
      action: "link_required",
      link_ticket: linkTicket,
      identity_email: identity.email
    });
  });

  post("/v1/auth/imagora/link", async (req, res) => {
    const body = (req.body ?? {}) as { link_ticket?: string; account?: string; password?: string };
    const ticket = body.link_ticket ?? "";
    const transaction = await readLinkTransaction(deps.pgClient, ticket);
    if (!transaction) {
      deps.fail(res, 401, "LINK_EXPIRED", "The sign-in link expired; please start again");
      return;
    }
    const account = typeof body.account === "string" ? body.account.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!account || !password || account.length > 320 || password.length > 256) {
      deps.fail(res, 400, "BAD_REQUEST", "DeepPrompt account and password are required");
      return;
    }
    const normalizedAccount = account.toLowerCase();
    const lockState = await deps.checkAccountLock(normalizedAccount);
    if (lockState.locked) {
      res.setHeader("Retry-After", String(lockState.retryAfter));
      deps.fail(res, 423, "ACCOUNT_LOCKED", "Account temporarily locked");
      return;
    }

    const accountResult = account.includes("@")
      ? await deps.pgClient.query<StoredUser>(
          `SELECT id, email, phone, nickname, role, points, password_hash, is_active, auth_token_version
           FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
          [account]
        )
      : await deps.pgClient.query<StoredUser>(
          `SELECT id, email, phone, nickname, role, points, password_hash, is_active, auth_token_version
           FROM users WHERE phone = $1 LIMIT 1`,
          [account]
        );
    const row = accountResult.rows[0];
    if (row && !row.is_active) {
      await deps.recordLoginFailure(normalizedAccount);
      deps.fail(res, 403, "ACCOUNT_DISABLED", "This DeepPrompt account is disabled");
      return;
    }
    if (!row || !(await bcrypt.compare(password, row.password_hash))) {
      await deps.recordLoginFailure(normalizedAccount);
      deps.fail(res, 401, "INVALID_CREDENTIALS", "DeepPrompt account or password is incorrect");
      return;
    }

    const client = await deps.pgClient.connect();
    try {
      await client.query("BEGIN");
      const lockedTransaction = await client.query<LinkTransaction>(
        `SELECT id, imagora_user_id, imagora_email, email_verified, expires_at, consumed_at
         FROM imagora_link_transactions
         WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > NOW()
         FOR UPDATE`,
        [hashLinkToken(ticket)]
      );
      if (!lockedTransaction.rows[0] || lockedTransaction.rows[0].imagora_user_id !== transaction.imagora_user_id) {
        await client.query("ROLLBACK");
        deps.fail(res, 401, "LINK_EXPIRED", "The sign-in link expired; please start again");
        return;
      }
      await client.query(
        `INSERT INTO imagora_identity_links (imagora_user_id, user_id, imagora_email, email_verified)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [transaction.imagora_user_id, row.id, transaction.imagora_email, transaction.email_verified]
      );
      const mappingResult = await client.query<{ imagora_user_id: string; user_id: string }>(
        `SELECT imagora_user_id, user_id FROM imagora_identity_links
         WHERE imagora_user_id = $1 OR user_id = $2 FOR UPDATE`,
        [transaction.imagora_user_id, row.id]
      );
      if (
        mappingResult.rows.length !== 1 ||
        mappingResult.rows[0]?.imagora_user_id !== transaction.imagora_user_id ||
        mappingResult.rows[0]?.user_id !== row.id
      ) {
        await client.query("ROLLBACK");
        deps.fail(res, 409, "IDENTITY_ALREADY_LINKED", "This Imagora or DeepPrompt account is already linked");
        return;
      }
      await client.query(
        `UPDATE imagora_link_transactions SET consumed_at = NOW() WHERE id = $1`,
        [lockedTransaction.rows[0].id]
      );
      await client.query(
        `INSERT INTO audit_logs
          (actor_id, actor_role, action, target_type, target_id, payload, ip_address, user_agent)
         VALUES ($1, $2, 'auth.imagora.link', 'imagora_identity', $3, $4, $5, $6)`,
        [row.id, row.role, transaction.imagora_user_id, { source: "imagora_sso" }, getClientIp(req), (req.get("user-agent") ?? "").slice(0, 1024) || null]
      );
      await client.query("UPDATE users SET last_login_at = NOW() WHERE id = $1", [row.id]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      const code = (error as { code?: string }).code;
      if (code === "23505") {
        deps.fail(res, 409, "IDENTITY_ALREADY_LINKED", "This Imagora or DeepPrompt account is already linked");
        return;
      }
      throw error;
    } finally {
      client.release();
    }

    await deps.clearLoginFailures(normalizedAccount);
    await deps.revokeAllUserSessions(row.id);
    const user = toAuthUser(row);
    await issueDeepPromptSession(req, res, user, deps);
  });

  post("/v1/auth/imagora/register", async (req, res) => {
    const body = (req.body ?? {}) as { link_ticket?: string; invite_code?: string };
    const ticket = body.link_ticket ?? "";
    const transaction = await readLinkTransaction(deps.pgClient, ticket);
    if (!transaction) {
      deps.fail(res, 401, "LINK_EXPIRED", "The sign-in link expired; please start again");
      return;
    }

    const inviteRequired = (process.env.INVITE_REQUIRED ?? "false").toLowerCase() === "true";
    const inviteCode = typeof body.invite_code === "string" ? body.invite_code.trim() || null : null;
    if (inviteRequired && !inviteCode) {
      deps.fail(res, 400, "INVITE_REQUIRED", "Invite code is required");
      return;
    }
    const email = transaction.email_verified ? transaction.imagora_email?.trim().toLowerCase() || null : null;
    const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString("base64url"), 12);
    const client = await deps.pgClient.connect();
    let user: AuthUser | null = null;
    try {
      await client.query("BEGIN");
      const lockedTransaction = await client.query<LinkTransaction>(
        `SELECT id, imagora_user_id, imagora_email, email_verified, expires_at, consumed_at
         FROM imagora_link_transactions
         WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > NOW()
         FOR UPDATE`,
        [hashLinkToken(ticket)]
      );
      if (!lockedTransaction.rows[0] || lockedTransaction.rows[0].imagora_user_id !== transaction.imagora_user_id) {
        await client.query("ROLLBACK");
        deps.fail(res, 401, "LINK_EXPIRED", "The sign-in link expired; please start again");
        return;
      }
      let invite: { code: string; max_uses: number; used_count: number; expires_at: Date | null; disabled_at: Date | null } | null = null;
      if (inviteRequired || inviteCode) {
        const inviteResult = await client.query<{
          code: string;
          max_uses: number;
          used_count: number;
          expires_at: Date | null;
          disabled_at: Date | null;
        }>(
          `SELECT code, max_uses, used_count, expires_at, disabled_at
           FROM invite_codes WHERE code = $1 FOR UPDATE`,
          [inviteCode]
        );
        invite = inviteResult.rows[0] ?? null;
        if (!invite) {
          await client.query("ROLLBACK");
          deps.fail(res, 404, "INVITE_NOT_FOUND", "Invite code not found");
          return;
        }
        if (invite.disabled_at) {
          await client.query("ROLLBACK");
          deps.fail(res, 410, "INVITE_DISABLED", "Invite code is disabled");
          return;
        }
        if (invite.expires_at && invite.expires_at.getTime() < Date.now()) {
          await client.query("ROLLBACK");
          deps.fail(res, 410, "INVITE_EXPIRED", "Invite code has expired");
          return;
        }
        if (invite.used_count >= invite.max_uses) {
          await client.query("ROLLBACK");
          deps.fail(res, 410, "INVITE_EXHAUSTED", "Invite code is fully redeemed");
          return;
        }
      }

      if (email) {
        const existing = await client.query("SELECT 1 FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1", [email]);
        if (existing.rowCount) {
          await client.query("ROLLBACK");
          deps.fail(res, 409, "ACCOUNT_EXISTS", "A DeepPrompt account already uses this email; link that account instead");
          return;
        }
      }

      const nickname = email ? email.split("@")[0]?.slice(0, 64) || deps.generateNickname() : deps.generateNickname();
      const created = await client.query<AuthUser>(
        `INSERT INTO users (email, nickname, password_hash, local_password_set)
         VALUES ($1, $2, $3, FALSE)
         RETURNING id, email, phone, nickname, role, points`,
        [email, nickname, passwordHash]
      );
      user = created.rows[0] ?? null;
      if (!user) throw new Error("Failed to create DeepPrompt user");
      await client.query(
        `INSERT INTO imagora_identity_links (imagora_user_id, user_id, imagora_email, email_verified)
         VALUES ($1, $2, $3, $4)`,
        [transaction.imagora_user_id, user.id, transaction.imagora_email, transaction.email_verified]
      );
      await client.query(
        `UPDATE imagora_link_transactions SET consumed_at = NOW() WHERE id = $1`,
        [lockedTransaction.rows[0].id]
      );
      await client.query(
        `INSERT INTO audit_logs
          (actor_id, actor_role, action, target_type, target_id, payload, ip_address, user_agent)
         VALUES ($1, $2, 'auth.imagora.register', 'imagora_identity', $3, $4, $5, $6)`,
        [user.id, user.role, transaction.imagora_user_id, { source: "imagora_sso", created: true }, getClientIp(req), (req.get("user-agent") ?? "").slice(0, 1024) || null]
      );
      if (invite) {
        await client.query("UPDATE invite_codes SET used_count = used_count + 1 WHERE code = $1", [invite.code]);
        await client.query(
          "INSERT INTO invite_redemptions (invite_code, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
          [invite.code, user.id]
        );
      }
      await client.query("UPDATE users SET last_login_at = NOW() WHERE id = $1", [user.id]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      const code = (error as { code?: string }).code;
      if (code === "23505") {
        deps.fail(res, 409, "ACCOUNT_EXISTS", "The Imagora identity or email is already linked");
        return;
      }
      throw error;
    } finally {
      client.release();
    }

    await issueDeepPromptSession(req, res, user!, deps);
  });
}

function isValidCodeVerifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._~-]{43,128}$/.test(value);
}

function isValidAuthorizationCode(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value);
}

function hashLinkToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

async function createLinkTransaction(pool: Pool, identity: ImagoraIdentity): Promise<string> {
  const ticket = crypto.randomBytes(32).toString("base64url");
  await pool.query(
    `INSERT INTO imagora_link_transactions
      (token_hash, imagora_user_id, imagora_email, email_verified, expires_at)
     VALUES ($1, $2, $3, $4, NOW() + INTERVAL '10 minutes')`,
    [hashLinkToken(ticket), identity.id, identity.email, identity.email_verified]
  );
  return ticket;
}

async function readLinkTransaction(pool: Pool, value: unknown): Promise<LinkTransaction | null> {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const result = await pool.query<LinkTransaction>(
    `SELECT id, imagora_user_id, imagora_email, email_verified, expires_at, consumed_at
     FROM imagora_link_transactions
     WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > NOW()
     LIMIT 1`,
    [hashLinkToken(value)]
  );
  return result.rows[0] ?? null;
}

function getClientIp(req: Request): string | null {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) return forwarded.split(",")[0]?.trim() ?? null;
  return req.ip ?? null;
}

async function loadActiveUser(pool: Pool, id: string): Promise<AuthUser | null> {
  const result = await pool.query<StoredUser>(
    `SELECT id, email, phone, nickname, role, points, password_hash, is_active, auth_token_version
     FROM users WHERE id = $1 LIMIT 1`,
    [id]
  );
  const row = result.rows[0];
  return row?.is_active ? toAuthUser(row) : null;
}

function toAuthUser(row: StoredUser): AuthUser {
  return {
    id: row.id,
    email: row.email,
    phone: row.phone,
    nickname: row.nickname,
    role: row.role,
    points: row.points
  };
}

async function issueDeepPromptSession(
  req: Request,
  res: Response,
  user: AuthUser,
  deps: SsoRouteDependencies
): Promise<void> {
  await deps.pgClient.query("UPDATE users SET last_login_at = NOW() WHERE id = $1", [user.id]);
  const current = await deps.pgClient.query<{ auth_token_version: number }>(
    "SELECT auth_token_version FROM users WHERE id = $1 LIMIT 1",
    [user.id]
  );
  const sessionUser = { ...user, auth_token_version: current.rows[0]?.auth_token_version ?? user.auth_token_version ?? 0 };
  const accessToken = deps.signAccessToken(sessionUser);
  const refreshToken = deps.signRefreshToken(sessionUser);
  const { expiresAt } = await deps.saveSession(user.id, refreshToken, req);
  res.cookie("refresh_token", refreshToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: deps.cookieSecure,
    expires: expiresAt
  });
  deps.success(res, {
    action: "signed_in",
    user,
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_in: deps.accessTokenExpiresInSeconds
  });
}
