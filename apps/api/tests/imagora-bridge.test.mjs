import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { archiveStorage } from "../src/archive-storage.ts";
import test from "node:test";
import express from "express";
import sharp from "sharp";
import { registerImagoraBridgeRoutes } from "../src/imagora-bridge.ts";

test("archive storage requires an HTTPS public URL", () => {
  assert.throws(() => archiveStorage({}, "test", "http://images.test"), /Invalid R2/);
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
  const options = {};
  const app = express();
  registerImagoraBridgeRoutes(app, {
    async connect() {
      connections += 1;
      return {
        async query() { return { rows: [] }; },
        release() {}
      };
    }
  }, options);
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

  const unavailable = await ingest(validId);
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).error.code, "ARCHIVE_STORAGE_UNAVAILABLE");
  assert.equal(connections, 0);
  options.storage = archiveStorage({ send: () => assert.fail() }, "test", "https://images.test");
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

test("Imagora ingest stores the original and thumbnail in object storage", async (t) => {
  const secret = "imagora-bridge-image-roundtrip-secret";
  const objects = new Map();
  const previousSecret = process.env.IMAGORA_INTERNAL_HMAC_SECRET;
  const storage = archiveStorage({
    async send({ input }) { objects.set(input.Key, input); }
  }, "test", "https://images.test");
  process.env.IMAGORA_INTERNAL_HMAC_SECRET = secret;

  const app = express();
  const promptId = "03808a6d-f030-4d2e-bb5e-6f2e4c011c70";
  let storedUrl, thumbUrl;
  registerImagoraBridgeRoutes(app, {
    async connect() {
      return {
        async query(sql, values = []) {
          if (sql.includes("imagora_identity_links")) return { rows: [{ id: "owner-id" }] };
          if (sql.includes("SELECT author_id, status FROM prompts")) return { rows: [{ author_id: "owner-id", status: "draft" }] };
          if (sql.includes("INSERT INTO imagora_archives")) {
            [storedUrl, thumbUrl] = values.slice(5, 7);
            return { rows: [{ id: "archive-id" }] };
          }
          return { rows: [] };
        },
        release() {}
      };
    }
  }, { storage });

  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    if (previousSecret === undefined) delete process.env.IMAGORA_INTERNAL_HMAC_SECRET;
    else process.env.IMAGORA_INTERNAL_HMAC_SECRET = previousSecret;
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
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
  assert.equal(objects.size, 2);
  const key = new URL(storedUrl).pathname.slice(1);
  assert.match(key, /^imagora\/[a-f0-9-]{36}\.png$/);
  assert.equal(storedUrl, "https://images.test/" + key);
  assert.equal(objects.get(key).ContentType, "image/png");
  assert.deepEqual(objects.get(key).Body, imageBytes);
  const thumb = key.slice(0, -4) + "-thumb.webp";
  assert.equal(thumbUrl, "https://images.test/" + thumb);
  assert.equal(objects.get(thumb).ContentType, "image/webp");
  assert.equal((await sharp(objects.get(thumb).Body).metadata()).format, "webp");
});
