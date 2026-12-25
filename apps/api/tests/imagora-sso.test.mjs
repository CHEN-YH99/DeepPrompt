import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import express from "express";
import test from "node:test";
import bcrypt from "bcryptjs";
import { registerImagoraSsoRoutes } from "../src/imagora-sso.ts";

for (const role of ["user", "admin"]) {
test(`Imagora callback preserves the mapped DeepPrompt ${role} role and points`, async (t) => {
  const previous = {
    clientId: process.env.IMAGORA_SSO_CLIENT_ID,
    clientSecret: process.env.IMAGORA_SSO_CLIENT_SECRET,
    tokenUrl: process.env.IMAGORA_SSO_TOKEN_URL,
    redirectUri: process.env.IMAGORA_SSO_REDIRECT_URI
  };
  process.env.IMAGORA_SSO_CLIENT_ID = "deepprompt-test";
  process.env.IMAGORA_SSO_CLIENT_SECRET = "synthetic-client-secret-at-least-32-characters";
  process.env.IMAGORA_SSO_TOKEN_URL = "http://imagora.test/api/internal/sso/token";
  process.env.IMAGORA_SSO_REDIRECT_URI = "http://deepprompt.test/api/auth/imagora/callback";
  t.after(() => {
    for (const [key, value] of Object.entries({
      IMAGORA_SSO_CLIENT_ID: previous.clientId,
      IMAGORA_SSO_CLIENT_SECRET: previous.clientSecret,
      IMAGORA_SSO_TOKEN_URL: previous.tokenUrl,
      IMAGORA_SSO_REDIRECT_URI: previous.redirectUri
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const linkedUser = {
    id: "deep-user-1",
    email: "linked@example.test",
    phone: null,
    nickname: "linked",
    role,
    points: 40,
    password_hash: "unused",
    is_active: true
  };
  const pgClient = {
    async query(sql) {
      if (sql.includes("SELECT user_id FROM imagora_identity_links")) return { rows: [{ user_id: linkedUser.id }] };
      if (sql.includes("FROM users WHERE id = $1 LIMIT 1")) return { rows: [linkedUser] };
      return { rows: [] };
    }
  };
  const nativeFetch = globalThis.fetch;
  let exchangeRequests = 0;
  const fetchMock = t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url) !== process.env.IMAGORA_SSO_TOKEN_URL) return nativeFetch(url, options);
    exchangeRequests += 1;
    assert.equal(url, process.env.IMAGORA_SSO_TOKEN_URL);
    assert.equal(options.method, "POST");
    assert.equal(options.cache, "no-store");
    assert.deepEqual(JSON.parse(options.body), {
      client_id: "deepprompt-test",
      client_secret: "synthetic-client-secret-at-least-32-characters",
      code: "03808a6d-f030-4d2e-bb5e-6f2e4c011c70",
      code_verifier: "v".repeat(43),
      redirect_uri: process.env.IMAGORA_SSO_REDIRECT_URI
    });
    return new Response(JSON.stringify({
      data: { id: "imagora-user-1", email: "linked@example.test", email_verified: true, role: role === "admin" ? "USER" : "ADMIN" }
    }));
  });

  const app = express();
  app.use(express.json());
  registerImagoraSsoRoutes(app, {
    pgClient,
    accessTokenExpiresInSeconds: 900,
    cookieSecure: false,
    checkAccountLock: async () => ({ locked: false, retryAfter: 0 }),
    recordLoginFailure: async () => undefined,
    clearLoginFailures: async () => undefined,
    revokeAllUserSessions: async () => 0,
    requireAuth: (_req, _res, next) => next(),
    viewer: () => linkedUser,
    signAccessToken: () => "synthetic-access-token",
    signRefreshToken: () => "synthetic-refresh-token",
    saveSession: async () => ({ expiresAt: new Date(Date.now() + 60_000) }),
    generateNickname: () => "new-user",
    success: (res, data) => res.json({ data }),
    fail: (res, status, code, message) => res.status(status).json({ error: { code, message } })
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  await once(server, "listening");

  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/auth/imagora/callback`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code: "03808a6d-f030-4d2e-bb5e-6f2e4c011c70",
      code_verifier: "v".repeat(43)
    })
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, {
    action: "signed_in",
    user: {
      id: linkedUser.id,
      email: linkedUser.email,
      phone: null,
      nickname: linkedUser.nickname,
      role: linkedUser.role,
      points: linkedUser.points
    },
    access_token: "synthetic-access-token",
    refresh_token: "synthetic-refresh-token",
    expires_in: 900
  });
  assert.equal(exchangeRequests, 1);
});
}

test("Imagora callback rejects malformed codes before making an exchange request", async (t) => {
  const nativeFetch = globalThis.fetch;
  let exchangeRequests = 0;
  const fetchMock = t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url).startsWith("http://127.0.0.1:")) return nativeFetch(url, options);
    exchangeRequests += 1;
    throw new Error("exchange must not be called");
  });
  const app = express();
  app.use(express.json());
  registerImagoraSsoRoutes(app, {
    pgClient: { async query() { return { rows: [] }; } },
    accessTokenExpiresInSeconds: 900,
    cookieSecure: false,
    checkAccountLock: async () => ({ locked: false, retryAfter: 0 }),
    recordLoginFailure: async () => undefined,
    clearLoginFailures: async () => undefined,
    revokeAllUserSessions: async () => 0,
    requireAuth: (_req, _res, next) => next(),
    viewer: () => ({ id: "unused", role: "user" }),
    signAccessToken: () => "unused",
    signRefreshToken: () => "unused",
    saveSession: async () => ({ expiresAt: new Date() }),
    generateNickname: () => "unused",
    success: (res, data) => res.json({ data }),
    fail: (res, status, code, message) => res.status(status).json({ error: { code, message } })
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  await once(server, "listening");

  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/auth/imagora/callback`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "invalid", code_verifier: "v".repeat(43) })
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "BAD_REQUEST");
  assert.equal(exchangeRequests, 0);
});

for (const role of ["user", "admin"]) {
  test(`binding an existing ${role} account keeps its identity and permissions`, async (t) => {
    const fixture = await createBindingFixture(t, { role });
    const response = await fixture.post("link", { account: "old@example.test", password: "SyntheticPassword123!" });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const data = (await response.json()).data;
    assert.equal(data.user.id, fixture.user.id);
    assert.equal(data.user.role, role);
    assert.equal(data.user.points, 75);
    assert.equal(fixture.sessions.length, 1);
    assert.ok(fixture.queries.some(({ sql }) => sql === "COMMIT"));
    assert.ok(fixture.queries.every(({ sql }) => !/UPDATE users SET (?:role|points)/i.test(sql)));
  });
}

test("incorrect old-account credentials cannot bind an Imagora identity", async (t) => {
  const fixture = await createBindingFixture(t);
  const response = await fixture.post("link", { account: "old@example.test", password: "wrong-password" });
  assert.equal(response.status, 401);
  assert.equal(fixture.sessions.length, 0);
  assert.ok(fixture.queries.every(({ sql }) => !sql.includes("INSERT INTO imagora_identity_links")));
});

test("an Imagora link ticket is consumed after one successful account link", async (t) => {
  const fixture = await createBindingFixture(t);
  const first = await fixture.post("link", { account: "old@example.test", password: "SyntheticPassword123!" });
  assert.equal(first.status, 200);
  const replay = await fixture.post("link", { account: "old@example.test", password: "SyntheticPassword123!" });
  assert.equal(replay.status, 401);
  assert.equal((await replay.json()).error.code, "LINK_EXPIRED");
});

test("a conflicting account binding rolls back without issuing a session", async (t) => {
  const fixture = await createBindingFixture(t, { conflicting: true });
  const response = await fixture.post("link", { account: "old@example.test", password: "SyntheticPassword123!" });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "IDENTITY_ALREADY_LINKED");
  assert.equal(fixture.sessions.length, 0);
  assert.ok(fixture.queries.some(({ sql }) => sql === "ROLLBACK"));
  assert.ok(fixture.queries.every(({ sql }) => sql !== "COMMIT"));
});

test("matching email alone cannot create or take over an existing DeepPrompt account", async (t) => {
  const previous = process.env.INVITE_REQUIRED;
  process.env.INVITE_REQUIRED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.INVITE_REQUIRED;
    else process.env.INVITE_REQUIRED = previous;
  });
  const fixture = await createBindingFixture(t);
  const response = await fixture.post("register", {});
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "ACCOUNT_EXISTS");
  assert.equal(fixture.sessions.length, 0);
  assert.ok(fixture.queries.every(({ sql }) => !sql.includes("INSERT INTO users")));
});

test("SSO persistence errors reach the Express error handler", async (t) => {
  const fixture = await createBindingFixture(t, { unavailable: true });
  const response = await fixture.post("link", { account: "old@example.test", password: "SyntheticPassword123!" });
  assert.equal(response.status, 503);
  assert.equal(fixture.sessions.length, 0);
});

test("Imagora link status is private to the response cache and returns the linked email", async (t) => {
  const fixture = await createBindingFixture(t, { statusLinked: true });
  const response = await fixture.get("status");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual((await response.json()).data, { linked: true, email: "old@example.test" });
});

test("unlink requires the DeepPrompt password and revokes sessions after success", async (t) => {
  const fixture = await createBindingFixture(t, { statusLinked: true });
  const rejected = await fixture.post("unlink", { current_password: "wrong-password" });
  assert.equal(rejected.status, 401);
  assert.deepEqual(fixture.revokedUsers, []);
  assert.equal(fixture.queries.some(({ sql }) => sql.includes("DELETE FROM imagora_identity_links")), false);

  const response = await fixture.post("unlink", { current_password: "SyntheticPassword123!" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await response.json()).data.action, "signed_in");
  assert.deepEqual(fixture.revokedUsers, [fixture.user.id]);
  assert.deepEqual(fixture.sessions, [fixture.user.id]);
  assert.ok(fixture.queries.some(({ sql }) => sql.includes("auth.imagora.unlink")));
});

test("accounts without a local password cannot unlink their only login identity", async (t) => {
  const fixture = await createBindingFixture(t, { statusLinked: true, localPasswordSet: false });
  const response = await fixture.post("unlink", { current_password: "SyntheticPassword123!" });
  assert.equal(response.status, 401);
  assert.equal(fixture.queries.some(({ sql }) => sql.includes("DELETE FROM imagora_identity_links")), false);
  assert.deepEqual(fixture.revokedUsers, []);
});

async function createBindingFixture(t, { role = "user", conflicting = false, unavailable = false, statusLinked = false, localPasswordSet = true } = {}) {
  const ticket = "t".repeat(43);
  const transaction = {
    id: "imagora-link-transaction",
    imagora_user_id: "imagora-identity",
    imagora_email: "old@example.test",
    email_verified: true,
    expires_at: new Date(Date.now() + 600_000),
    consumed_at: null
  };
  const user = {
    id: "deepprompt-existing-user",
    email: "old@example.test",
    phone: null,
    nickname: "existing",
    role,
    points: 75,
    is_active: true,
    local_password_set: localPasswordSet,
    password_hash: await bcrypt.hash("SyntheticPassword123!", 4)
  };
  const queries = [];
  const sessions = [];
  const revokedUsers = [];
  const query = async (sql, values) => {
    queries.push({ sql, values });
    if (unavailable) throw new Error("Synthetic database unavailable");
    if (sql.includes("SELECT imagora_email, email_verified FROM imagora_identity_links")) {
      return { rows: statusLinked ? [{ imagora_email: "old@example.test", email_verified: true }] : [] };
    }
    if (sql.includes("FROM users WHERE id = $1 AND is_active = TRUE")) return { rows: [user] };
    if (sql.includes("DELETE FROM imagora_identity_links WHERE user_id = $1")) {
      return { rows: statusLinked ? [{ imagora_user_id: "imagora-identity", imagora_email: "old@example.test" }] : [] };
    }
    if (sql.includes("FROM imagora_link_transactions")) return { rows: transaction.consumed_at ? [] : [transaction] };
    if (sql.includes("UPDATE imagora_link_transactions")) transaction.consumed_at = new Date();
    if (sql.includes("SELECT 1 FROM users")) return { rows: [{ exists: 1 }], rowCount: 1 };
    if (sql.includes("FROM users WHERE LOWER(email)")) return { rows: [user] };
    if (sql.includes("SELECT imagora_user_id, user_id")) {
      return { rows: [{ imagora_user_id: conflicting ? "another-imagora-user" : "imagora-identity", user_id: user.id }] };
    }
    return { rows: [] };
  };
  const app = express();
  app.use(express.json());
  registerImagoraSsoRoutes(app, {
    pgClient: { query, connect: async () => ({ query, release() {} }) },
    accessTokenExpiresInSeconds: 900,
    cookieSecure: false,
    checkAccountLock: async () => ({ locked: false, retryAfter: 0 }),
    recordLoginFailure: async () => undefined,
    clearLoginFailures: async () => undefined,
    revokeAllUserSessions: async (userId) => { revokedUsers.push(userId); return 1; },
    requireAuth: (_req, _res, next) => next(),
    viewer: () => user,
    signAccessToken: () => "synthetic-access",
    signRefreshToken: () => "synthetic-refresh",
    saveSession: async (userId) => { sessions.push(userId); return { expiresAt: new Date(Date.now() + 60_000) }; },
    generateNickname: () => "new-user",
    success: (res, data) => res.json({ data }),
    fail: (res, status, code, message) => res.status(status).json({ error: { code, message } })
  });
  app.use((_error, _req, res, _next) => res.status(503).json({ error: { code: "UNAVAILABLE" } }));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await once(server, "listening");
  return {
    user, queries, sessions, revokedUsers,
    get: (path) => fetch(`http://127.0.0.1:${server.address().port}/v1/auth/imagora/${path}`),
    post: (path, body) => fetch(`http://127.0.0.1:${server.address().port}/v1/auth/imagora/${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, link_ticket: ticket })
    })
  };
}

test("Web SSO routes keep flow cookies, reject missing state and handle the API envelope", () => {
  const require = createRequire(import.meta.url);
  const script = String.raw`
    import assert from "node:assert/strict";
    import crypto from "node:crypto";
    import { createRequire } from "node:module";
    const require = createRequire(process.cwd() + "/package.json");
    const { NextRequest } = require("next/server");
    const { GET: start } = await import("./app/auth/imagora/start/route.ts");
    const { GET: callback } = await import("./app/api/auth/imagora/callback/route.ts");
    const { POST: link } = await import("./app/api/auth/imagora/link/route.ts");
    const { POST: changePassword } = await import("./app/api/auth/password/route.ts");
    process.env.IMAGORA_SSO_CLIENT_ID = "deepprompt";
    process.env.IMAGORA_SSO_AUTHORIZE_URL = "http://127.0.0.1:4100/api/sso/authorize";
    process.env.IMAGORA_SSO_REDIRECT_URI = "http://localhost:3001/api/auth/imagora/callback";
    const started = await start(new NextRequest("http://localhost:3001/auth/imagora/start?mode=register"));
    assert.equal(started.status, 303);
    assert.equal(started.headers.get("cache-control"), "no-store");
    const authorize = new URL(started.headers.get("location"));
    assert.equal(authorize.searchParams.get("mode"), "register");
    const state = started.cookies.get("deepprompt_imagora_sso_state").value;
    const verifier = started.cookies.get("deepprompt_imagora_sso_verifier").value;
    assert.equal(authorize.searchParams.get("state"), state);
    assert.equal(authorize.searchParams.get("code_challenge"), crypto.createHash("sha256").update(verifier).digest("base64url"));
    assert.equal(started.cookies.get("deepprompt_imagora_sso_verifier").httpOnly, true);
    assert.equal(started.cookies.get("deepprompt_imagora_sso_state").sameSite, "lax");
    let calls = 0;
    globalThis.fetch = async () => { calls++; throw new Error("must reject before exchange"); };
    const invalid = await callback(new NextRequest(process.env.IMAGORA_SSO_REDIRECT_URI + "?code=example", {
      headers: { cookie: "deepprompt_imagora_sso_verifier=" + verifier }
    }));
    assert.equal(new URL(invalid.headers.get("location")).searchParams.get("error"), "sso_state");
    assert.equal(calls, 0);
    const cookie = "deepprompt_imagora_sso_state=" + state + "; deepprompt_imagora_sso_verifier=" + verifier;
    const request = () => new NextRequest(process.env.IMAGORA_SSO_REDIRECT_URI + "?state=" + state + "&code=example", { headers: { cookie } });
    globalThis.fetch = async (_url, init) => {
      assert.equal(JSON.parse(init.body).code_verifier, verifier);
      return Response.json({ data: { action: "signed_in", access_token: "synthetic-access", refresh_token: "synthetic-refresh" } });
    };
    const signedIn = await callback(request());
    assert.equal(signedIn.cookies.get("access_token").value, "synthetic-access");
    assert.equal(signedIn.cookies.get("refresh_token").httpOnly, true);
    assert.equal(signedIn.cookies.get("deepprompt_imagora_sso_state").value, "");
    assert.equal(signedIn.cookies.get("deepprompt_imagora_link_ticket").value, "");
    assert.equal(signedIn.cookies.get("deepprompt_imagora_link_email").value, "");
    globalThis.fetch = async () => Response.json({ data: { action: "link_required", link_ticket: "synthetic-ticket", identity_email: "imagora@example.test" } });
    const needsLink = await callback(request());
    assert.equal(new URL(needsLink.headers.get("location")).pathname, "/sso/link");
    assert.equal(needsLink.cookies.get("deepprompt_imagora_link_ticket").httpOnly, true);
    assert.equal(needsLink.cookies.get("deepprompt_imagora_link_email").value, "imagora@example.test");
    assert.equal(needsLink.cookies.get("access_token"), undefined);
    globalThis.fetch = async () => Response.json({ data: { action: "link_required", link_ticket: "next-ticket", identity_email: null } });
    const missingEmail = await callback(new NextRequest(process.env.IMAGORA_SSO_REDIRECT_URI + "?state=" + state + "&code=example", {
      headers: { cookie: cookie + "; deepprompt_imagora_link_ticket=stale-ticket; deepprompt_imagora_link_email=stale%40example.test" }
    }));
    assert.equal(missingEmail.cookies.get("deepprompt_imagora_link_ticket").value, "next-ticket");
    assert.equal(missingEmail.cookies.get("deepprompt_imagora_link_email").value, "");
    const crossOrigin = await link(new NextRequest("http://localhost:3001/api/auth/imagora/link", {
      method: "POST", headers: { origin: "http://another.example" }
    }));
    assert.equal(crossOrigin.status, 403);
    const crossOriginPassword = await changePassword(new NextRequest("http://localhost:3001/api/auth/password", {
      method: "POST", headers: { origin: "http://another.example" }
    }));
    assert.equal(crossOriginPassword.status, 403);
    process.env.IMAGORA_SSO_REDIRECT_URI = "http://localhost:3000/api/auth/imagora/callback";
    const wrongOrigin = await start(new NextRequest("http://localhost:3001/auth/imagora/start"));
    assert.equal(new URL(wrongOrigin.headers.get("location")).searchParams.get("error"), "sso_config");
  `;
  execFileSync(process.execPath, ["--import", pathToFileURL(require.resolve("tsx")).href, "--input-type=module", "--eval", script], {
    cwd: fileURLToPath(new URL("../../web/", import.meta.url)),
    env: { ...process.env, NODE_ENV: "test", TSX_TSCONFIG_PATH: fileURLToPath(new URL("../../web/tsconfig.json", import.meta.url)) },
    stdio: "pipe"
  });
});
