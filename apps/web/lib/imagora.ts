const DEFAULT_IMAGORA_URL = "http://127.0.0.1:3100";
const SUPPORTED_ASPECT_RATIOS = new Set(["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9"]);
const MAX_URL_PROMPT_LENGTH = 3000;

function extractAspectRatio(paramsRecord?: Record<string, unknown>): string | null {
  if (!paramsRecord) return null;
  for (const key of ["aspectRatio", "aspect_ratio", "ar"]) {
    const raw = paramsRecord[key];
    if (typeof raw !== "string") continue;
    const normalized = raw.trim().replace(/^--ar\s+/i, "");
    if (SUPPORTED_ASPECT_RATIOS.has(normalized)) {
      return normalized;
    }
  }
  return null;
}

export function buildImagoraGenerateUrl(input: {
  promptId: string;
  promptText: string;
  paramsRecord?: Record<string, unknown>;
}): string {
  const baseUrl = (process.env.NEXT_PUBLIC_IMAGORA_URL?.trim() || DEFAULT_IMAGORA_URL).replace(/\/+$/, "");
  const query = new URLSearchParams();
  const prompt = input.promptText.trim().slice(0, MAX_URL_PROMPT_LENGTH);
  if (prompt) {
    query.set("prompt", prompt);
  }
  const aspectRatio = extractAspectRatio(input.paramsRecord);
  if (aspectRatio) {
    query.set("aspectRatio", aspectRatio);
  }
  query.set("source", "deepprompt");
  query.set("promptId", input.promptId);
  return `${baseUrl}/generate?${query.toString()}`;
}
