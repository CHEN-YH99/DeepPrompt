import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, readdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import dotenv from "dotenv";
import express from "express";
import pg from "pg";
import sharp from "sharp";
import { registerImagoraBridgeRoutes } from "../src/imagora-bridge.ts";
import { archiveImageSchema, ingestArchive } from "../src/imagora-archives.ts";

function canonical(value) {
  if (!value || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
}

test("archive upload removes files and draft rows when the database insert fails", async (t) => {
  const uploads = await mkdtemp(path.join(tmpdir(), "imagora-archive-rollback-"));
  t.after(() => rm(uploads, { recursive: true, force: true }));
  const userId = randomUUID(), promptId = randomUUID();
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: "white" } }).png().toBuffer();
  const payload = archiveImageSchema.parse({
    imagoraUserId: "rollback-user", mode: "draft", title: "Rollback draft", imageId: "rollback-image",
    mimeType: "image/png", contentBase64: bytes.toString("base64"),
    metadata: { taskId: "rollback-task", userPrompt: "A rollback test", prompt: "A rollback test",
      negativePrompt: null, model: "gpt-image-2", provider: "openai", aspectRatio: "1:1", quality: "standard",
      style: "none", referenceImageId: null, sourcePromptId: null, createdAt: new Date().toISOString() }
  });
  const pool = { async connect() { return {
    async query(sql) {
      if (sql.includes("imagora_identity_links")) return { rows: [{ id: userId }] };
      if (sql.includes("INSERT INTO prompts")) return { rows: [{ id: promptId }] };
      if (sql.includes("INSERT INTO imagora_archives")) throw new Error("SIMULATED_ARCHIVE_INSERT_FAILURE");
      return { rows: [] };
    }, release() {}
  }; } };
  await assert.rejects(ingestArchive(pool, uploads, payload, "http://localhost:3010"), /SIMULATED_ARCHIVE_INSERT_FAILURE/);
  assert.deepEqual(await readdir(uploads), []);
});

test("archive workflow uses isolated PostgreSQL for ownership, retries, drafts and author approval", async (t) => {
  let env = {};
  try { env = dotenv.parse(await readFile(new URL("../../../.env", import.meta.url))); } catch { /* optional local DB */ }
  const connectionString = process.env.ARCHIVE_TEST_DATABASE_URL || env.DATABASE_URL;
  if (!connectionString || !["localhost", "127.0.0.1", "[::1]"].includes(new URL(connectionString).hostname)) {
    t.skip("A local PostgreSQL connection is required for isolated archive integration tests"); return;
  }
  const admin = new pg.Client({ connectionString, connectionTimeoutMillis: 2000 });
  try { await admin.connect(); } catch {
    await admin.end().catch(() => {});
    t.skip("Local PostgreSQL is unavailable"); return;
  }
  const schema = "archive_test_" + randomUUID().replaceAll("-", "");
  const uploads = await mkdtemp(path.join(tmpdir(), "imagora-archive-"));
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}`, max: 4 });
  const oldEnv = { secret: process.env.IMAGORA_INTERNAL_HMAC_SECRET, uploads: process.env.DEEPPROMPT_LOCAL_UPLOADS_DIR,
    publicUrl: process.env.DEEPPROMPT_API_PUBLIC_URL, apiBase: process.env.NEXT_PUBLIC_API_BASE_URL };
  const secret = "archive-integration-local-test-secret";
  process.env.IMAGORA_INTERNAL_HMAC_SECRET = secret;
  process.env.DEEPPROMPT_LOCAL_UPLOADS_DIR = uploads;
  delete process.env.DEEPPROMPT_API_PUBLIC_URL;
  delete process.env.NEXT_PUBLIC_API_BASE_URL;
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
    await rm(uploads, { recursive: true, force: true });
    for (const [key, value] of Object.entries({ IMAGORA_INTERNAL_HMAC_SECRET: oldEnv.secret,
      DEEPPROMPT_LOCAL_UPLOADS_DIR: oldEnv.uploads, DEEPPROMPT_API_PUBLIC_URL: oldEnv.publicUrl,
      NEXT_PUBLIC_API_BASE_URL: oldEnv.apiBase })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const schemaSql = await readFile(new URL("../../../packages/database/src/schema.sql", import.meta.url), "utf8");
  await pool.query(schemaSql.replace("CREATE EXTENSION IF NOT EXISTS pgcrypto;", ""));
  for (const file of [
    "004_imagora_identity_links.sql",
    "005_imagora_archives.sql",
    "006_local_password_state.sql",
    "007_imagora_link_transactions.sql",
    "008_auth_token_version.sql"
  ]) {
    const sql = await readFile(new URL("../../../packages/database/migrations/" + file, import.meta.url), "utf8");
    await pool.query(sql); await pool.query(sql); // migrations are safe to apply again
  }
  const userA = randomUUID(), userB = randomUUID(), ownPrompt = randomUUID(), otherPrompt = randomUUID(), rejectedPrompt = randomUUID();
  await pool.query("INSERT INTO users (id,nickname,password_hash) VALUES ($1,'A','test'),($2,'B','test')", [userA, userB]);
  await pool.query("INSERT INTO imagora_identity_links (imagora_user_id,user_id) VALUES ('imagora-a',$1),('imagora-b',$2)", [userA, userB]);
  for (const [id, user] of [[ownPrompt,userA], [otherPrompt,userB], [rejectedPrompt,userB]]) {
    await pool.query("INSERT INTO prompts (id,title,prompt_text,model_ids,author_id,status) VALUES ($1,'Existing prompt','Existing prompt description',ARRAY['gpt-image-2'],$2,'approved')", [id,user]);
  }
  const app = express();
  app.use(express.json({ limit: "16mb" }));
  registerImagoraBridgeRoutes(app, pool, {
    requireAuth(req,res,next) {
      const id = req.get("authorization")?.replace("Bearer ", "");
      if (id !== userA && id !== userB) { res.status(401).end(); return; }
      req.archiveViewer = { id, role: "user" }; next();
    }, viewer: req => req.archiveViewer
  });
  const server = app.listen(0,"127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server,"listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const bytes = await sharp({ create: { width: 2, height: 3, channels: 3, background: "white" } }).png().toBuffer();
  const metadata = { taskId: "task-a", userPrompt: "Original creative description", prompt: "Final creative description",
    negativePrompt: null, model: "gpt-image-2", provider: "openai", aspectRatio: "2:3", quality: "high", style: "none",
    referenceImageId: "reference-a", sourcePromptId: ownPrompt, createdAt: new Date().toISOString() };
  const payload = { imagoraUserId: "imagora-a", mode: "draft", title: "Creative draft", imageId: "image-a",
    mimeType: "image/png", contentBase64: bytes.toString("base64"), metadata };
  async function signed(endpoint, body) {
    const timestamp = String(Date.now());
    const response = await fetch(base + endpoint, { method:"POST", headers: { "content-type":"application/json",
      "x-imagora-timestamp":timestamp, "x-imagora-signature":createHmac("sha256",secret).update(timestamp+"."+canonical(body)).digest("hex") }, body:JSON.stringify(body) });
    return { status:response.status, body:await response.json() };
  }
  async function action(id, action, user = userA, fields = {}) {
    const response = await fetch(base+"/v1/me/imagora-archives/"+id, { method:"POST", headers:{ "content-type":"application/json",authorization:"Bearer "+user }, body:JSON.stringify({action,...fields}) });
    return response.status;
  }
  const ingest = body => signed("/v1/internal/imagora/ingest-image", body);
  let draft;
  await t.test("concurrent retries create one draft, one image and preserve metadata", async () => {
    const results = await Promise.all([ingest(payload),ingest(payload)]);
    assert.deepEqual(results.map(r=>r.status),[200,200]);
    assert.deepEqual(results.map(r=>r.body.data.deduplicated).sort(),[false,true]);
    draft = results[0].body.data;
    const rows = await pool.query("SELECT p.*, a.metadata FROM prompts p JOIN imagora_archives a ON a.prompt_id=p.id WHERE a.id=$1",[draft.archiveId]);
    assert.equal(rows.rows[0].author_id,userA);
    assert.equal(rows.rows[0].status,"draft");
    assert.equal(rows.rows[0].metadata.prompt,metadata.prompt);
    assert.equal(rows.rows[0].params_json.imagora.referenceImageId,"reference-a");
    const images = await pool.query("SELECT * FROM prompt_images WHERE prompt_id=$1",[draft.promptId]);
    assert.equal(images.rows.length,1);
    assert.deepEqual([images.rows[0].width,images.rows[0].height],[2,3]);
    const image = await fetch(images.rows[0].url);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()),bytes);
  });
  await t.test("unlinked identities and direct writes to other owners are rejected", async () => {
    assert.equal((await ingest({...payload,imagoraUserId:"not-linked"})).status,409);
    assert.equal((await ingest({...payload,mode:"own",promptId:otherPrompt})).status,403);
    const { imagoraUserId, ...legacy } = payload;
    assert.equal((await ingest(legacy)).status,400);
  });
  await t.test("own prompt selection and archive re-review existing public content", async () => {
    const targets = await signed("/v1/internal/imagora/archive-targets",{imagoraUserId:"imagora-a",sourcePromptId:otherPrompt});
    assert.equal(targets.status,200);
    assert.equal(targets.body.data.prompts.some(p=>p.id===otherPrompt),false);
    assert.equal(targets.body.data.source.owned,false);
    const saved = await ingest({...payload,mode:"own",promptId:ownPrompt});
    assert.equal(saved.status,200);
    assert.equal((await pool.query("SELECT status FROM prompts WHERE id=$1",[ownPrompt])).rows[0].status,"pending");
  });
  await t.test("submission cannot enter a gallery until the target author accepts it", async () => {
    const submitted = await ingest({...payload,mode:"submission",promptId:otherPrompt});
    assert.equal(submitted.status,200);
    assert.equal((await pool.query("SELECT * FROM prompt_images WHERE prompt_id=$1",[otherPrompt])).rows.length,0);
    const id = submitted.body.data.archiveId;
    assert.equal(await action(id,"accept"),403);
    assert.equal(await action(id,"accept",userB),200);
    assert.equal(await action(id,"accept",userB),200);
    assert.equal(await action(id,"reject",userB),409);
    assert.equal((await pool.query("SELECT * FROM prompt_images WHERE prompt_id=$1",[otherPrompt])).rows.length,1);
    assert.equal((await pool.query("SELECT status FROM prompts WHERE id=$1",[otherPrompt])).rows[0].status,"pending");
  });
  await t.test("author cannot accept a submission after its prompt is rejected", async () => {
    const submitted = await ingest({...payload,mode:"submission",promptId:rejectedPrompt,imageId:"rejected-target-image"});
    assert.equal(submitted.status,200);
    await pool.query("UPDATE prompts SET status='rejected' WHERE id=$1",[rejectedPrompt]);
    assert.equal(await action(submitted.body.data.archiveId,"accept",userB),409);
    assert.equal((await pool.query("SELECT * FROM prompt_images WHERE prompt_id=$1",[rejectedPrompt])).rows.length,0);
    assert.equal((await pool.query("SELECT status FROM imagora_archives WHERE id=$1",[submitted.body.data.archiveId])).rows[0].status,"pending");
  });
  await t.test("only owner can edit draft; publication always enters platform moderation", async () => {
    assert.equal(await action(draft.archiveId,"save",userB),403);
    assert.equal(await action(draft.archiveId,"submit",userA,{title:"短",promptText:"短"}),400);
    assert.equal(await action(draft.archiveId,"save",userA,{title:"Updated creative title",promptText:"Updated creative prompt",negativePrompt:"blur"}),200);
    assert.equal(await action(draft.archiveId,"submit"),200);
    const prompt = (await pool.query("SELECT * FROM prompts WHERE id=$1",[draft.promptId])).rows[0];
    assert.equal(prompt.status,"pending"); assert.equal(prompt.negative_prompt,"blur");
    assert.equal(await action(draft.archiveId,"save"),409);
  });
  await t.test("invalid binary leaves no empty draft behind", async () => {
    const before = (await pool.query("SELECT COUNT(*) FROM prompts")).rows[0].count;
    assert.equal((await ingest({...payload,imageId:"invalid-image",contentBase64:Buffer.from("not an image").toString("base64")})).status,400);
    assert.equal((await pool.query("SELECT COUNT(*) FROM prompts")).rows[0].count,before);
  });
});
