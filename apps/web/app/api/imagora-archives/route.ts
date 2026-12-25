import { NextRequest, NextResponse } from "next/server";
import { revalidatePath, revalidateTag } from "next/cache";

const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:3010";
const messages: Record<string, string> = {
  ARCHIVE_FORBIDDEN: "你没有权限处理这份归档。",
  ARCHIVE_CONFLICT: "归档状态已变化，请刷新后重试。",
  DRAFT_INCOMPLETE: "发布前请填写至少 4 个字符的标题和 12 个字符的提示词。",
  BAD_REQUEST: "请检查填写内容，标题不超过 200 字，提示词不超过 7000 字。"
};

async function forward(request: NextRequest, method: "GET" | "POST") {
  const token = request.cookies.get("access_token")?.value;
  if (!token) return NextResponse.json({ error: "请先登录 DeepPrompt。" }, { status: 401 });
  if (method === "POST" && request.headers.get("origin") !== request.nextUrl.origin) {
    return NextResponse.json({ error: "请求来源无效，请刷新后重试。" }, { status: 403 });
  }
  let endpoint = "/v1/me/imagora-archives";
  let payload: Record<string, unknown> | undefined;
  if (method === "POST") {
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body.id !== "string" || !/^[0-9a-f-]{36}$/i.test(body.id)) {
      return NextResponse.json({ error: "归档 ID 无效。" }, { status: 400 });
    }
    const { id, ...rest } = body;
    endpoint += "/" + encodeURIComponent(id as string);
    payload = rest;
  }
  try {
    const response = await fetch(apiBase + endpoint, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(payload ? { body: JSON.stringify(payload) } : {}), cache: "no-store",
      signal: AbortSignal.timeout(20_000)
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      return NextResponse.json({ error: response.status === 401 ? "登录已失效，请重新登录。" :
        messages[body?.error?.code] ?? "暂时无法处理归档，请稍后重试。" }, { status: response.status });
    }
    if (method === "POST") {
      for (const tag of ["prompts:list", "prompts:search", "prompts:detail", "prompts:related"]) {
        revalidateTag(tag, { expire: 0 });
      }
      revalidatePath("/me/prompts");
    }
    return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "DeepPrompt 服务暂时无法连接，请重试。" }, { status: 502 });
  }
}

export const GET = (request: NextRequest) => forward(request, "GET");
export const POST = (request: NextRequest) => forward(request, "POST");
