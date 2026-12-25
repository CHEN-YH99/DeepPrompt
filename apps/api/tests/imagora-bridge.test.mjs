import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import express from "express";
import sharp from "sharp";
import { registerImagoraBridgeRoutes, resolveImagoraUploadsDir } from "../src/imagora-bridge.ts";

test("default Imagora uploads directory is independent of the API process working directory", (t) => {
  const previousUploadsDir = process.env.DEEPPROMPT_LOCAL_UPLOADS_DIR;
  const previousCwd = process.cwd();
  t.after(() => {
    if (previousUploadsDir === undefined) delete process.env.DEEPPROMPT_LOCAL_UPLOADS_DIR;
    else process.env.DEEPPROMPT_LOCAL_UPLOADS_DIR = previousUploadsDir;
    process.chdir(previousCwd);
  });

  delete process.env.DEEPPROMPT_LOCAL_UPLOADS_DIR;
  process.chdir(os.tmpdir());
  const apiSourceDir = path.dirname(fileURLToPath(new URL("../src/imagora-bridge.ts", import.meta.url)));
  assert.equal(resolveImagoraUploadsDir(), path.resolve(apiSourceDir, "../uploads/imagora"));
});

test("Imagora ingest rejects non-UUID prompt IDs before accessing persistence", async (t) => {
  const secret = "imagora-bridge-regression-test-secret";
  const previousSecret = process.env.IMAGORA_INTERNAL_HMAC_SECRET;
  process.env.IMAGORA_INTERNAL_HMAC_SECRET = secret;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.IMAGORA_INTERNAL_HMAC_SECRET;
    else process.env.IMAGORA_INTERNAL_HMAC_SECRET = previousSecret;
  });

  let connections = 0;
  const app = express();
  registerImagoraBridgeRoutes(app, {
    async connect() {
      connections += 1;
      return {
        async query() { return { rows: [] }; },
        release() {}
      };
    }
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  await once(server, "listening");
  const endpoint = `http://127.0.0.1:${server.address().port}/v1/internal/imagora/ingest-image`;

  async function ingest(promptId, signed = true) {
    const payload = {
      contentBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC",
      imageId: "test-image",
      mimeType: "image/png",
      imagoraUserId: "imagora-user",
      mode: "own",
      promptId,
      title: "Test image",
      metadata: {
        taskId: "task-one", userPrompt: "Test image prompt", prompt: "Test image prompt",
        negativePrompt: null, model: "gpt-image-2", provider: "openai", aspectRatio: "1:1",
        quality: "standard", style: "none", referenceImageId: null, sourcePromptId: null,
        createdAt: new Date().toISOString()
      }
    };
    const body = JSON.stringify(payload);
    const timestamp = String(Date.now());
    const headers = { "content-type": "application/json" };
    if (signed) {
      headers["x-imagora-timestamp"] = timestamp;
      const canonical = (value) => value && typeof value === "object" && !Array.isArray(value)
        ? "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}"
        : Array.isArray(value)
          ? "[" + value.map(canonical).join(",") + "]"
          : JSON.stringify(value);
      headers["x-imagora-signature"] = createHmac("sha256", secret)
        .update(`${timestamp}.${canonical(payload)}`)
        .digest("hex");
    }
    return fetch(endpoint, { method: "POST", headers, body, signal: AbortSignal.timeout(5000) });
  }

  for (const promptId of ["dp-001", "http://localhost:3001/prompts/dp-001", ""]) {
    const response = await ingest(promptId);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "BAD_REQUEST");
    assert.equal(connections, 0);
  }

  const validId = "03808a6d-f030-4d2e-bb5e-6f2e4c011c70";
  const unsigned = await ingest(validId, false);
  assert.equal(unsigned.status, 401);
  assert.equal(connections, 0);

  const missing = await ingest(validId);
  assert.equal(missing.status, 409);
  assert.equal((await missing.json()).error.code, "ACCOUNT_NOT_LINKED");
  assert.equal(connections, 1);
});

test("Imagora generation callback acknowledges status without persisting preview URLs", async (t) => {
  const secret = "imagora-bridge-callback-secret";
  const previousSecret = process.env.IMAGORA_INTERNAL_HMAC_SECRET;
  process.env.IMAGORA_INTERNAL_HMAC_SECRET = secret;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.IMAGORA_INTERNAL_HMAC_SECRET;
    else process.env.IMAGORA_INTERNAL_HMAC_SECRET = previousSecret;
  });

  const queries = [];
  const app = express();
  app.use(express.json());
  registerImagoraBridgeRoutes(app, {
    async connect() {
      return {
        async query(sql, values = []) {
          queries.push(sql);
          return sql.includes("SELECT id FROM prompts WHERE id = $1 LIMIT 1")
            ? { rows: [{ id: values[0] }] }
            : { rows: [] };
        },
        release() {}
      };
    }
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  }));
  await once(server, "listening");

  const previewUrl = "http://localhost:3100/api/images/generated-preview.png";
  const payload = {
    failureCode: null,
    failureMessage: null,
    imageId: "image-one",
    images: [
      {
        fileSize: 1024,
        height: 1,
        imageId: "image-one",
        mimeType: "image/png",
        previewUrl,
        thumbnailUrl: previewUrl,
        width: 1
      }
    ],
    previewUrl,
    promptId: "03808a6d-f030-4d2e-bb5e-6f2e4c011c70",
    status: "SUCCEEDED",
    taskId: "task-one",
    thumbnailUrl: previewUrl
  };
  const body = JSON.stringify(payload);
  const timestamp = String(Date.now());
  const signature = createHmac("sha256", secret)
    .update(`${timestamp}.${body}`)
    .digest("hex");

  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/internal/imagora/callback`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-imagora-timestamp": timestamp,
      "x-imagora-signature": signature
    },
    body
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, {
    accepted: true,
    inserted: 0,
    status: "SUCCEEDED"
  });
  assert.equal(queries.some((sql) => sql.includes("INSERT INTO prompt_images")), false);
});

test("Imagora ingest serves the persisted image from the same API upload directory", async (t) => {
  const secret = "imagora-bridge-image-roundtrip-secret";
  const uploadsDir = await mkdtemp(path.join(os.tmpdir(), "deepprompt-imagora-"));
  const previousSecret = process.env.IMAGORA_INTERNAL_HMAC_SECRET;
  const previousUploadsDir = process.env.DEEPPROMPT_LOCAL_UPLOADS_DIR;
  const previousPublicApiUrl = process.env.DEEPPROMPT_API_PUBLIC_URL;
  delete process.env.DEEPPROMPT_API_PUBLIC_URL;
  process.env.IMAGORA_INTERNAL_HMAC_SECRET = secret;
  process.env.DEEPPROMPT_LOCAL_UPLOADS_DIR = uploadsDir;

  const app = express();
  const promptId = "03808a6d-f030-4d2e-bb5e-6f2e4c011c70";
  let storedUrl;
  registerImagoraBridgeRoutes(app, {
    async connect() {
      return {
        async query(sql, values = []) {
          if (sql.includes("imagora_identity_links")) return { rows: [{ id: "owner-id" }] };
          if (sql.includes("SELECT author_id, status FROM prompts")) return { rows: [{ author_id: "owner-id", status: "draft" }] };
          if (sql.includes("INSERT INTO imagora_archives")) { storedUrl = values[5]; return { rows: [{ id: "archive-id" }] }; }
          if (sql.includes("SELECT id FROM prompts WHERE id = $1 LIMIT 1")) {
            return { rows: [{ id: values[0] }] };
          }
          if (sql.includes("SELECT id, cover_url FROM prompts")) {
            return { rows: [{ id: values[0], cover_url: null }] };
          }
          if (sql.includes("SELECT url, thumb_url, width, height, file_size FROM prompt_images")) {
            return { rows: [] };
          }
          if (sql.includes("MAX(sort_order)")) {
            return { rows: [{ next_order: 0 }] };
          }
          return { rows: [] };
        },
        release() {}
      };
    }
  });

  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    if (previousSecret === undefined) delete process.env.IMAGORA_INTERNAL_HMAC_SECRET;
    else process.env.IMAGORA_INTERNAL_HMAC_SECRET = previousSecret;
    if (previousUploadsDir === undefined) delete process.env.DEEPPROMPT_LOCAL_UPLOADS_DIR;
    else process.env.DEEPPROMPT_LOCAL_UPLOADS_DIR = previousUploadsDir;
    if (previousPublicApiUrl === undefined) delete process.env.DEEPPROMPT_API_PUBLIC_URL;
    else process.env.DEEPPROMPT_API_PUBLIC_URL = previousPublicApiUrl;
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await rm(uploadsDir, { recursive: true, force: true });
  });
  await once(server, "listening");

  const imageBytes = await sharp({
    create: { width: 1, height: 1, channels: 3, background: "#ffffff" }
  }).png().toBuffer();
  const payload = {
    contentBase64: imageBytes.toString("base64"),
    imageId: "roundtrip-image",
    mimeType: "image/png",
    promptId,
    imagoraUserId: "imagora-owner", mode: "own", title: "Roundtrip image",
    metadata: { taskId: "task-one", userPrompt: "Roundtrip image", prompt: "Roundtrip image", negativePrompt: null,
      model: "gpt-image-2", provider: "openai", aspectRatio: "1:1", quality: "standard", style: "none",
      referenceImageId: null, sourcePromptId: null, createdAt: new Date().toISOString() }
  };
  const canonical = (value) => value && typeof value === "object" && !Array.isArray(value)
    ? "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}"
    : JSON.stringify(value);
  const body = JSON.stringify(payload);
  const timestamp = String(Date.now());
  const signature = createHmac("sha256", secret)
    .update(`${timestamp}.${canonical(payload)}`)
    .digest("hex");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const ingestResponse = await fetch(`${baseUrl}/v1/internal/imagora/ingest-image`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-imagora-timestamp": timestamp,
      "x-imagora-signature": signature
    },
    body
  });
  assert.equal(ingestResponse.status, 200);
  const ingest = await ingestResponse.json();
  assert.equal(ingest.data.promptId, promptId);
  assert.match(storedUrl, /\/v1\/uploads\/imagora\/[a-f0-9]{32}\.png$/);

  const imageResponse = await fetch(storedUrl);
  assert.equal(imageResponse.status, 200);
  assert.match(imageResponse.headers.get("content-type") ?? "", /^image\/png/);
  assert.equal(imageResponse.headers.get("cross-origin-resource-policy"), "cross-origin");
  assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), imageBytes);
});
