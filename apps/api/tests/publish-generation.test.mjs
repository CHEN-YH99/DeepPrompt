import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import test from "node:test";

// Route Handler 在 Next 的请求上下文中运行；测试只替换后端 HTTP，不访问真实数据库。
globalThis.AsyncLocalStorage ??= AsyncLocalStorage;
const requireWeb = createRequire(new URL("../../web/package.json", import.meta.url));
const { NextRequest } = requireWeb("next/server");
const { workAsyncStorage } = requireWeb("next/dist/server/app-render/work-async-storage.external.js");
const { POST } = await import("../../web/app/api/prompts/route.ts");

const promptId = "03808a6d-f030-4d2e-bb5e-6f2e4c011c70";
const promptText = "雨后的城市街角，一间暖灯咖啡馆，真实自然摄影 & 柔和倒影";

function request(intent, authenticated = true) {
  const body = new FormData();
  for (const [key, value] of Object.entries({
    intent,
    title: "雨后街角咖啡馆",
    prompt_text: promptText,
    model_id: "gpt-image-2",
    style_tags: "REALISM",
    param__ar: "4:3"
  })) body.set(key, value);
  return new NextRequest("http://localhost:3001/api/prompts", {
    method: "POST",
    headers: authenticated ? { cookie: "access_token=test-only-token" } : {},
    body
  });
}

function submit(req) {
  return workAsyncStorage.run({
    route: "/api/prompts",
    page: "/api/prompts/route",
    incrementalCache: {},
    cacheLifeProfiles: { max: { stale: 300, revalidate: 60, expire: 300 } }
  }, () => POST(req));
}

test("generate saves an image-free private draft and redirects with its persisted ID", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url: String(url), init });
    return Response.json({ data: { id: promptId } });
  });

  const response = await submit(request("generate"));
  assert.equal(response.status, 303);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, "/v1/prompts");
  assert.equal(calls[0].init.headers.authorization, "Bearer test-only-token");
  const payload = JSON.parse(calls[0].init.body);
  assert.equal(payload.status, "draft");
  assert.deepEqual(payload.images, []);
  assert.equal(payload.prompt_text, promptText);
  const destination = new URL(response.headers.get("location"));
  assert.equal(destination.pathname, "/generate");
  assert.equal(destination.searchParams.get("promptId"), promptId);
  assert.equal(destination.searchParams.get("prompt"), promptText);
  assert.equal(destination.searchParams.get("aspectRatio"), "4:3");
  assert.equal(destination.searchParams.get("source"), "deepprompt");
});

test("generation requires login and preserves form text on failure", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unauthenticated requests must not reach the API");
  });
  const response = await submit(request("generate", false));
  const destination = new URL(response.headers.get("location"));
  assert.equal(destination.pathname, "/publish");
  assert.equal(destination.searchParams.get("error"), "login_required");
  assert.equal(fetchMock.mock.callCount(), 0);
  const draft = JSON.parse(decodeURIComponent(response.cookies.get("publish_draft").value));
  assert.equal(draft.prompt_text, promptText);
});

test("failed or incomplete draft creation never sends users to Imagora", async (t) => {
  for (const apiResponse of [
    Response.json({ error: { code: "BAD_REQUEST", message: "Choose a style" } }, { status: 400 }),
    Response.json({ data: {} })
  ]) {
    const fetchMock = t.mock.method(globalThis, "fetch", async () => apiResponse);
    const response = await submit(request("generate"));
    const destination = new URL(response.headers.get("location"));
    assert.equal(destination.pathname, "/publish");
    assert.equal(destination.searchParams.get("error"), "publish_failed");
    fetchMock.mock.restore();
  }
});

test("ordinary drafts allow missing images but public submissions still require one", async (t) => {
  const payloads = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).endsWith("/v1/auth/me")) return Response.json({ data: { role: "user" } });
    payloads.push(JSON.parse(init.body));
    return Response.json({ data: { id: promptId } });
  });
  const draft = await submit(request("draft"));
  assert.equal(new URL(draft.headers.get("location")).pathname, "/me/prompts");
  assert.equal(payloads[0].status, "draft");
  const publish = await submit(request("submit"));
  assert.equal(new URL(publish.headers.get("location")).searchParams.get("error"), "invalid_prompt_payload");
  assert.equal(payloads.length, 1);
});
