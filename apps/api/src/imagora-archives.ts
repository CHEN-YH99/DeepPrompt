import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Express, Request, RequestHandler } from "express";
import sharp, { type Metadata } from "sharp";
import { z } from "zod";

type Client = {
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>;
  release(): void;
};
export type ArchivePool = { connect(): Promise<Client> };
type Viewer = { id: string; role: string };
type Options = {
  requireAuth: RequestHandler;
  viewer: (req: Request) => Viewer;
  verify: (payload: unknown, timestamp: string | undefined, signature: string | undefined, secret: string) => boolean;
  onChanged?: () => Promise<void> | void;
};

const metadataSchema = z.object({
  taskId: z.string().min(1).max(120),
  userPrompt: z.string().max(7000),
  prompt: z.string().min(1).max(7000),
  negativePrompt: z.string().max(800).nullable(),
  model: z.string().min(1).max(128),
  provider: z.string().max(80),
  aspectRatio: z.string().max(20),
  quality: z.string().max(30),
  style: z.string().max(64),
  referenceImageId: z.string().max(120).nullable(),
  sourcePromptId: z.string().uuid().nullable(),
  createdAt: z.string().datetime()
}).strict();

export const archiveImageSchema = z.object({
  imagoraUserId: z.string().min(1).max(128),
  mode: z.enum(["draft", "own", "submission"]),
  promptId: z.string().uuid().optional(),
  title: z.string().trim().min(1).max(200),
  imageId: z.string().min(1).max(120),
  mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
  contentBase64: z.string().min(1).max(16_000_000),
  metadata: metadataSchema
}).strict().refine((value) => value.mode === "draft" ? !value.promptId : Boolean(value.promptId));

export async function linkedArchiveUser(client: Client, imagoraUserId: string): Promise<string> {
  const result = await client.query<{ id: string }>(
    `SELECT u.id FROM imagora_identity_links l JOIN users u ON u.id = l.user_id
     WHERE l.imagora_user_id = $1 AND u.is_active = TRUE`, [imagoraUserId]);
  if (!result.rows[0]) throw new Error("ACCOUNT_NOT_LINKED");
  return result.rows[0].id;
}

async function attachImage(client: Client, promptId: string, image: {
  image_url: string; thumb_url: string; width: number; height: number; file_size: number;
}) {
  await client.query(
    `INSERT INTO prompt_images (prompt_id, url, thumb_url, width, height, file_size, sort_order)
     SELECT $1, $2, $3, $4, $5, $6, COALESCE(MAX(sort_order) + 1, 0) FROM prompt_images WHERE prompt_id = $1`,
    [promptId, image.image_url, image.thumb_url, image.width, image.height, image.file_size]);
  // 已公开内容新增图片也必须重新走平台审核。
  await client.query("UPDATE prompts SET status = CASE WHEN status = 'approved' THEN 'pending'::prompt_status ELSE status END, updated_at = NOW() WHERE id = $1", [promptId]);
}

export async function ingestArchive(pool: ArchivePool, uploadsDir: string,
  payload: z.infer<typeof archiveImageSchema>, publicBase: string) {
  const client = await pool.connect();
  const createdFiles: string[] = [];
  let commitStarted = false;
  try {
    await client.query("BEGIN");
    const userId = await linkedArchiveUser(client, payload.imagoraUserId);
    const requestKey = JSON.stringify([userId, payload.imageId, payload.mode, payload.promptId ?? "new"]);
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [requestKey]);
    const existing = await client.query<{ id: string; prompt_id: string; status: string }>(
      "SELECT id, prompt_id, status FROM imagora_archives WHERE request_key = $1", [requestKey]);
    if (existing.rows[0]) {
      await client.query("COMMIT");
      return { archiveId: existing.rows[0].id, promptId: existing.rows[0].prompt_id,
        status: existing.rows[0].status, deduplicated: true };
    }

    let promptId = payload.promptId;
    if (payload.mode !== "draft") {
      const target = await client.query<{ author_id: string; status: string }>(
        "SELECT author_id, status FROM prompts WHERE id = $1 FOR UPDATE", [promptId]);
      const prompt = target.rows[0];
      if (!prompt) throw new Error("PROMPT_NOT_FOUND");
      if (payload.mode === "own" && prompt.author_id !== userId) throw new Error("ARCHIVE_FORBIDDEN");
      if (payload.mode === "submission" && (prompt.author_id === userId || prompt.status !== "approved")) {
        throw new Error("ARCHIVE_FORBIDDEN");
      }
      if (prompt.status === "archived") throw new Error("ARCHIVE_FORBIDDEN");
    }

    const bytes = Buffer.from(payload.contentBase64, "base64");
    if (!bytes.length || bytes.length > 10 * 1024 * 1024) throw new Error("INVALID_IMAGE_DATA");
    let info: Metadata;
    let thumbnail: Buffer;
    try {
      info = await sharp(bytes, { limitInputPixels: 40_000_000 }).metadata();
      if (`image/${info.format === "jpeg" ? "jpeg" : info.format}` !== payload.mimeType ||
        !info.width || !info.height || info.width > 32767 || info.height > 32767) throw new Error();
      thumbnail = await sharp(bytes, { limitInputPixels: 40_000_000 })
        .resize({ width: 480, withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
    } catch { throw new Error("INVALID_IMAGE_DATA"); }

    if (payload.mode === "draft") {
      const result = await client.query<{ id: string }>(
        `INSERT INTO prompts (title, prompt_text, negative_prompt, model_ids, style_tags, params_json, author_id, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft') RETURNING id`,
        [payload.title, payload.metadata.prompt, payload.metadata.negativePrompt, [payload.metadata.model],
          [payload.metadata.style === "none" ? "IMAGORA" : payload.metadata.style.toUpperCase()],
          { aspectRatio: payload.metadata.aspectRatio, quality: payload.metadata.quality, imagora: payload.metadata }, userId]);
      promptId = result.rows[0]?.id;
      if (!promptId) throw new Error("ARCHIVE_FAILED");
    }

    const fileKey = crypto.createHash("sha256").update(requestKey).digest("hex").slice(0, 32);
    const ext = payload.mimeType === "image/jpeg" ? "jpg" : payload.mimeType.split("/")[1];
    await fs.mkdir(uploadsDir, { recursive: true });
    const imagePath = path.join(uploadsDir, `${fileKey}.${ext}`);
    const thumbnailPath = path.join(uploadsDir, `${fileKey}-thumb.webp`);
    await fs.writeFile(imagePath, bytes, { flag: "wx" });
    createdFiles.push(imagePath);
    await fs.writeFile(thumbnailPath, thumbnail, { flag: "wx" });
    createdFiles.push(thumbnailPath);
    const image = { image_url: `${publicBase}/v1/uploads/imagora/${fileKey}.${ext}`,
      thumb_url: `${publicBase}/v1/uploads/imagora/${fileKey}-thumb.webp`,
      width: info.width!, height: info.height!, file_size: bytes.length };
    const status = payload.mode === "submission" ? "pending" : "saved";
    const result = await client.query<{ id: string }>(
      `INSERT INTO imagora_archives (request_key, user_id, prompt_id, mode, status, image_url, thumb_url, width, height, file_size, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [requestKey, userId, promptId, payload.mode, status, image.image_url, image.thumb_url,
        image.width, image.height, image.file_size, { ...payload.metadata, imageId: payload.imageId }]);
    if (payload.mode !== "submission") await attachImage(client, promptId!, image);
    commitStarted = true;
    await client.query("COMMIT");
    createdFiles.length = 0;
    return { archiveId: result.rows[0]!.id, promptId: promptId!, status, deduplicated: false };
  } catch (error) {
    if (!commitStarted) await Promise.all(createdFiles.map((filePath) => fs.unlink(filePath).catch(() => undefined)));
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

export function registerImagoraArchiveRoutes(app: Express, pool: ArchivePool, options: Options) {
  app.post("/v1/internal/imagora/archive-targets", async (req, res) => {
    const secret = process.env.IMAGORA_INTERNAL_HMAC_SECRET?.trim();
    if (!secret || !options.verify(req.body, req.get("x-imagora-timestamp"), req.get("x-imagora-signature"), secret)) {
      res.status(401).json({ error: { code: "UNAUTHORIZED" } }); return;
    }
    const input = z.object({ imagoraUserId: z.string().min(1).max(128), sourcePromptId: z.string().uuid().optional() }).strict().safeParse(req.body);
    if (!input.success) { res.status(400).json({ error: { code: "BAD_REQUEST" } }); return; }
    const client = await pool.connect();
    try {
      const userId = await linkedArchiveUser(client, input.data.imagoraUserId);
      const prompts = await client.query(
        "SELECT id, title, status FROM prompts WHERE author_id = $1 AND status <> 'archived' ORDER BY created_at DESC LIMIT 100", [userId]);
      const source = input.data.sourcePromptId ? await client.query(
        "SELECT id, title, author_id = $2 AS owned FROM prompts WHERE id = $1 AND (status = 'approved' OR author_id = $2)",
        [input.data.sourcePromptId, userId]) : { rows: [] };
      res.json({ data: { prompts: prompts.rows, source: source.rows[0] ?? null } });
    } catch (error) { archiveError(res, error); }
    finally { client.release(); }
  });

  app.get("/v1/me/imagora-archives", options.requireAuth, async (req, res) => {
    const client = await pool.connect();
    try {
      const result = await client.query(
        `SELECT a.*, p.title, p.prompt_text, p.negative_prompt, p.status AS prompt_status,
          p.author_id, u.nickname AS submitter
         FROM imagora_archives a JOIN prompts p ON p.id = a.prompt_id JOIN users u ON u.id = a.user_id
         WHERE a.user_id = $1 OR (p.author_id = $1 AND a.mode = 'submission')
         ORDER BY a.created_at DESC LIMIT 100`, [options.viewer(req).id]);
      res.setHeader("Cache-Control", "no-store");
      res.json({ data: { items: result.rows, userId: options.viewer(req).id } });
    } catch (error) { archiveError(res, error); }
    finally { client.release(); }
  });

  app.post("/v1/me/imagora-archives/:id", options.requireAuth, async (req, res) => {
    const input = z.object({ action: z.enum(["save", "submit", "accept", "reject"]),
      title: z.string().trim().min(1).max(200).optional(),
      promptText: z.string().trim().min(1).max(7000).optional(),
      negativePrompt: z.string().trim().max(800).optional()
    }).strict().safeParse(req.body);
    if (!z.string().uuid().safeParse(req.params.id).success || !input.success) {
      res.status(400).json({ error: { code: "BAD_REQUEST" } }); return;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<{
        id: string; prompt_id: string; author_id: string; user_id: string; mode: string; status: string;
        prompt_status: string; title: string; prompt_text: string; negative_prompt: string | null;
        image_url: string; thumb_url: string; width: number; height: number; file_size: number;
      }>(`SELECT a.*, p.author_id, p.status AS prompt_status, p.title, p.prompt_text, p.negative_prompt
          FROM imagora_archives a JOIN prompts p ON p.id = a.prompt_id WHERE a.id = $1 FOR UPDATE OF p, a`, [req.params.id]);
      const item = result.rows[0];
      const user = options.viewer(req);
      if (!item || item.author_id !== user.id) throw new Error("ARCHIVE_FORBIDDEN");
      const action = input.data.action;
      if (action === "accept" || action === "reject") {
        if (item.mode !== "submission") throw new Error("ARCHIVE_FORBIDDEN");
        if (item.status === "pending") {
          if (action === "accept") {
            if (item.prompt_status !== "approved") throw new Error("ARCHIVE_CONFLICT");
            await attachImage(client, item.prompt_id, item);
          }
          await client.query("UPDATE imagora_archives SET status = $2, reviewed_at = NOW() WHERE id = $1",
            [item.id, action === "accept" ? "accepted" : "rejected"]);
        } else if (item.status !== (action === "accept" ? "accepted" : "rejected")) throw new Error("ARCHIVE_CONFLICT");
      } else {
        if (item.mode !== "draft" || item.user_id !== user.id || item.prompt_status !== "draft") throw new Error("ARCHIVE_CONFLICT");
        const title = input.data.title ?? item.title;
        const promptText = input.data.promptText ?? item.prompt_text;
        if (action === "submit" && (title.length < 4 || promptText.length < 12)) throw new Error("DRAFT_INCOMPLETE");
        await client.query(
          "UPDATE prompts SET title = $2, prompt_text = $3, negative_prompt = $4, status = $5::prompt_status, updated_at = NOW() WHERE id = $1",
          [item.prompt_id, title, promptText, input.data.negativePrompt ?? item.negative_prompt, action === "submit" ? "pending" : "draft"]);
      }
      await client.query("COMMIT");
      await options.onChanged?.();
      res.json({ data: { ok: true } });
    } catch (error) { await client.query("ROLLBACK").catch(() => undefined); archiveError(res, error); }
    finally { client.release(); }
  });
}

export function archiveError(res: import("express").Response, error: unknown) {
  const code = error instanceof Error ? error.message : "ARCHIVE_FAILED";
  const status = code === "ACCOUNT_NOT_LINKED" ? 409 : code === "ARCHIVE_FORBIDDEN" ? 403 :
    code === "PROMPT_NOT_FOUND" ? 404 : code === "INVALID_IMAGE_DATA" || code === "DRAFT_INCOMPLETE" ? 400 :
    code === "ARCHIVE_CONFLICT" ? 409 : 500;
  if (status === 500) console.error("[imagora-archive]", error);
  res.status(status).json({ error: { code: status === 500 ? "ARCHIVE_FAILED" : code } });
}
