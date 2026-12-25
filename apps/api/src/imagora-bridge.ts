import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Express, type Request } from "express";
import type { RequestHandler } from "express";
import { archiveImageSchema, ingestArchive, archiveError, registerImagoraArchiveRoutes } from "./imagora-archives.js";
import { z } from "zod";

const INTERNAL_TIMESTAMP_MAX_AGE_MS = 5 * 60 * 1000;
const DEFAULT_CALLBACK_URL = "http://127.0.0.1:3010/v1/internal/imagora/callback";
type PgClientLike = {
  query<T = unknown>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
  release(): void;
};

type PgPoolLike = {
  connect(): Promise<PgClientLike>;
};

const generationRequestSchema = z
  .object({
    userEmail: z.string().trim().toLowerCase().email().max(254),
    promptId: z.string().trim().min(1).max(120),
    idempotencyKey: z.string().trim().min(8).max(120),
    prompt: z.string().trim().min(1).max(7000),
    negativePrompt: z.string().max(800).optional(),
    style: z
      .enum(["none", "realistic", "illustration", "anime", "product_photography", "poster"])
      .default("none"),
    aspectRatio: z.enum(["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9"]).default("1:1"),
    quantity: z.number().int().min(1).max(4).default(1),
    quality: z.enum(["draft", "standard", "high"]).default("standard"),
    model: z.string().trim().min(1).max(80).optional(),
    channel: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i)
      .optional(),
    webhookUrl: z.string().url().max(2048).optional()
  })
  .strict();

const callbackImageSchema = z
  .object({
    imageId: z.string().trim().min(1).max(120),
    previewUrl: z.string().url().max(2048),
    thumbnailUrl: z.string().url().max(2048),
    width: z.number().int().min(1).max(32767),
    height: z.number().int().min(1).max(32767),
    fileSize: z.number().int().min(0).max(2_147_483_647),
    mimeType: z.string().trim().min(1).max(128)
  })
  .strict();

const callbackSchema = z
  .object({
    taskId: z.string().trim().min(1).max(120),
    promptId: z.string().trim().min(1).max(120),
    status: z.enum(["SUCCEEDED", "FAILED", "BLOCKED"]),
    images: z.array(callbackImageSchema).max(4),
    imageId: z.string().trim().min(1).max(120).nullable(),
    previewUrl: z.string().url().max(2048).nullable(),
    thumbnailUrl: z.string().url().max(2048).nullable(),
    failureCode: z.string().trim().max(120).nullable(),
    failureMessage: z.string().trim().max(500).nullable()
  })
  .strict();

export type ImagoraGenerationRequest = z.input<typeof generationRequestSchema>;
export type ImagoraGenerationResponse = {
  data?: {
    task?: { id?: string; status?: string; clientRequestId?: string };
    balanceAfter?: number;
  };
  requestId?: string;
};

export async function submitImagoraGeneration(
  input: ImagoraGenerationRequest
): Promise<ImagoraGenerationResponse> {
  const baseUrl = requiredEnv("IMAGORA_INTERNAL_API_URL").replace(/\/+$/, "");
  const secret = requiredEnv("IMAGORA_INTERNAL_HMAC_SECRET");
  const payload = generationRequestSchema.parse({
    ...input,
    webhookUrl:
      input.webhookUrl || process.env.DEEPPROMPT_IMAGORA_CALLBACK_URL || DEFAULT_CALLBACK_URL
  });
  const timestamp = String(Date.now());
  const response = await fetch(`${baseUrl}/api/internal/generations`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-imagora-timestamp": timestamp,
      "x-imagora-signature": signInternalPayload(payload, timestamp, secret)
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000)
  });

  const raw = await response.text();
  let body: unknown = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const message =
      body &&
      typeof body === "object" &&
      "error" in body &&
      body.error &&
      typeof body.error === "object" &&
      "message" in body.error
        ? String(body.error.message)
        : `Imagora request failed with HTTP ${response.status}`;
    throw new Error(message);
  }
  return (body ?? {}) as ImagoraGenerationResponse;
}

type ImagoraBridgeOptions = {
  onImagesChanged?: () => Promise<void> | void;
  requireAuth?: RequestHandler;
  viewer?: (req: Request) => { id: string; role: string };
};

export function resolveImagoraUploadsDir(): string {
  const apiDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const configuredUploadsDir = process.env.DEEPPROMPT_LOCAL_UPLOADS_DIR?.trim();
  return configuredUploadsDir
    ? path.resolve(configuredUploadsDir)
    : path.resolve(apiDirectory, "uploads", "imagora");
}

export function registerImagoraBridgeRoutes(
  app: Express,
  pgClient: PgPoolLike,
  options: ImagoraBridgeOptions = {}
): void {
  const localUploadsDir = resolveImagoraUploadsDir();
  registerImagoraArchiveRoutes(app, pgClient, {
    requireAuth: options.requireAuth ?? ((_req, res) => { res.status(401).end(); }),
    viewer: options.viewer ?? (() => { throw new Error("UNAUTHORIZED"); }),
    verify: verifyInternalPayload,
    onChanged: options.onImagesChanged
  });
  app.use(
    "/v1/uploads/imagora",
    express.static(localUploadsDir, {
      fallthrough: false,
      maxAge: "30d",
      immutable: true,
      setHeaders: (res) => {
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      }
    })
  );

  app.post(
    "/v1/internal/imagora/ingest-image",
    express.json({ limit: "16mb" }),
    async (req, res) => {
      const secret = process.env.IMAGORA_INTERNAL_HMAC_SECRET?.trim();
      if (!secret) {
        res
          .status(503)
          .json({ error: { code: "NOT_CONFIGURED", message: "Imagora bridge is not configured" } });
        return;
      }

      const timestamp = headerValue(req, "x-imagora-timestamp");
      const signature = headerValue(req, "x-imagora-signature");
      if (!verifyInternalPayload(req.body, timestamp, signature, secret)) {
        res
          .status(401)
          .json({ error: { code: "UNAUTHORIZED", message: "Invalid Imagora ingest signature" } });
        return;
      }

      const parsed = archiveImageSchema.safeParse(req.body);
      if (!parsed.success) {
        res
          .status(400)
          .json({ error: { code: "BAD_REQUEST", message: "Invalid Imagora ingest payload" } });
        return;
      }

      try {
        const result = await ingestArchive(pgClient, localUploadsDir, parsed.data, resolvePublicApiBaseUrl(req));
        if (!result.deduplicated) {
          await options.onImagesChanged?.();
        }
        res.status(200).json({ data: result });
      } catch (error) {
        archiveError(res, error);
      }
    }
  );

  app.post("/v1/internal/imagora/callback", async (req, res) => {
    const secret = process.env.IMAGORA_INTERNAL_HMAC_SECRET?.trim();
    if (!secret) {
      res
        .status(503)
        .json({ error: { code: "NOT_CONFIGURED", message: "Imagora bridge is not configured" } });
      return;
    }

    const timestamp = headerValue(req, "x-imagora-timestamp");
    const signature = headerValue(req, "x-imagora-signature");
    if (!verifyInternalPayload(req.body, timestamp, signature, secret)) {
      res
        .status(401)
        .json({ error: { code: "UNAUTHORIZED", message: "Invalid Imagora callback signature" } });
      return;
    }
    const parsed = callbackSchema.safeParse(req.body);
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: { code: "BAD_REQUEST", message: "Invalid Imagora callback payload" } });
      return;
    }

    try {
      await ensureCallbackPromptExists(pgClient, parsed.data.promptId);
      // Callback 只确认生成状态。图片必须通过 ingest-image 以二进制导入，
      // 不能把 Imagora 的临时 previewUrl 当成 DeepPrompt 的永久资源地址。
      res.status(200).json({ data: { accepted: true, inserted: 0, status: parsed.data.status } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === "PROMPT_NOT_FOUND") {
        res.status(404).json({ error: { code: "NOT_FOUND", message: "Prompt not found" } });
        return;
      }
      console.error("[api] Imagora callback processing failed:", message);
      res
        .status(500)
        .json({ error: { code: "INTERNAL_ERROR", message: "Failed to process Imagora callback" } });
    }
  });
}

async function ensureCallbackPromptExists(pgClient: PgPoolLike, promptId: string): Promise<void> {
  const client = await pgClient.connect();
  try {
    const prompt = await client.query<{ id: string }>(
      "SELECT id FROM prompts WHERE id = $1 LIMIT 1",
      [promptId]
    );
    if (!prompt.rows[0]) {
      throw new Error("PROMPT_NOT_FOUND");
    }
  } finally {
    client.release();
  }
}

function resolvePublicApiBaseUrl(req: Request): string {
  const configured =
    process.env.DEEPPROMPT_API_PUBLIC_URL?.trim() ||
    process.env.NEXT_PUBLIC_API_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  const host = req.get("host")?.trim() || `localhost:${process.env.API_PORT ?? process.env.PORT ?? 3010}`;
  const normalizedHost = host.startsWith("127.0.0.1") ? host.replace("127.0.0.1", "localhost") : host;
  return `${req.protocol || "http"}://${normalizedHost}`;
}

function canonicalInternalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalInternalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalInternalJson(record[key])}`)
    .join(",")}}`;
}

function signInternalPayload(payload: unknown, timestamp: string, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${canonicalInternalJson(payload)}`)
    .digest("hex");
}

function verifyInternalPayload(
  payload: unknown,
  timestamp: string | undefined,
  signature: string | undefined,
  secret: string
): boolean {
  if (!timestamp || !signature || !/^\d+$/.test(timestamp) || !/^[a-f0-9]{64}$/i.test(signature))
    return false;
  const timestampMs = Number(timestamp);
  if (
    !Number.isSafeInteger(timestampMs) ||
    Math.abs(Date.now() - timestampMs) > INTERNAL_TIMESTAMP_MAX_AGE_MS
  ) {
    return false;
  }
  const expected = Buffer.from(signInternalPayload(payload, timestamp, secret), "hex");
  const received = Buffer.from(signature, "hex");
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

function headerValue(req: Request, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}
