import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

export interface ArchiveStorage {
  put(key: string, bytes: Buffer, contentType: string): Promise<string>;
  remove(key: string): Promise<void>;
  read(key: string): Promise<Buffer>;
}

export function createR2Client() {
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = process.env;
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) return null;
  return new S3Client({
    region: "auto",
    endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED"
  });
}

export function archiveStorage(client: S3Client, bucket: string, publicUrl: string): ArchiveStorage {
  const base = new URL(publicUrl);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash || !bucket.trim()) {
    throw new Error("Invalid R2_BUCKET_NAME or R2_PUBLIC_URL");
  }
  const prefix = base.href.replace(/\/+$/, "");
  return {
    async put(key, bytes, contentType) {
      await client.send(new PutObjectCommand({
        Bucket: bucket, Key: key, Body: bytes, ContentType: contentType,
        ContentLength: bytes.length, IfNoneMatch: "*"
      }), { abortSignal: AbortSignal.timeout(30000) });
      return `${prefix}/${key}`;
    },
    async read(key) {
      const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
        abortSignal: AbortSignal.timeout(30000)
      });
      if (!response.Body) throw new Error("Missing R2 object body");
      return Buffer.from(await response.Body.transformToByteArray());
    },
    async remove(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), {
        abortSignal: AbortSignal.timeout(10000)
      });
    }
  };
}

export async function uploadArchivePair(storage: ArchiveStorage, original: Buffer, thumbnail: Buffer,
  mime: string, created: string[], verify = false) {
  const id = crypto.randomUUID();
  const ext = mime === "image/jpeg" ? "jpg" : mime.split("/")[1];
  async function write(key: string, data: Buffer, type: string) {
    const url = await storage.put(key, data, type);
    created.push(key);
    if (verify && !(await storage.read(key)).equals(data)) throw new Error("R2 readback mismatch");
    return url;
  }
  return {
    image_url: await write(`imagora/${id}.${ext}`, original, mime),
    thumb_url: await write(`imagora/${id}-thumb.webp`, thumbnail, "image/webp")
  };
}

export async function discardArchiveObjects(storage: ArchiveStorage, keys: string[]) {
  await Promise.all(keys.map(async (key) => {
    try { await storage.remove(key); }
    catch { console.error("[imagora-archive] R2 cleanup failed", key); }
  }));
}
