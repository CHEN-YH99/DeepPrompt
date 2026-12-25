"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import styles from "./archive-workspace.module.css";

type Archive = {
  id: string; user_id: string; author_id: string; prompt_id: string;
  mode: "draft" | "own" | "submission"; status: "saved" | "pending" | "accepted" | "rejected";
  prompt_status: string; title: string; prompt_text: string; negative_prompt: string | null;
  thumb_url: string; image_url: string; submitter: string;
  metadata: { prompt: string; userPrompt: string; model: string; aspectRatio: string;
    quality: string; referenceImageId: string | null; sourcePromptId: string | null; taskId: string };
};

export function ArchiveWorkspace() {
  const [items, setItems] = useState<Archive[]>([]);
  const [userId, setUserId] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loginRequired, setLoginRequired] = useState(false);
  const requestedArchiveId = useRef("");

  const load = useCallback((signal?: AbortSignal) => {
    return fetch("/api/imagora-archives", { cache: "no-store", signal }).then(async (response) => {
      const body = await response.json();
      if (signal?.aborted) return;
      setLoginRequired(response.status === 401);
      if (!response.ok) throw new Error(body.error ?? "加载归档失败。");
      setItems(body.data.items);
      setUserId(body.data.userId);
    });
  }, []);
  useEffect(() => {
    requestedArchiveId.current = new URLSearchParams(window.location.search).get("archive") ?? "";
    const controller = new AbortController();
    load(controller.signal).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "加载失败。");
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [load]);
  useEffect(() => {
    if (loading || !requestedArchiveId.current) return;
    const item = document.getElementById("archive-" + requestedArchiveId.current);
    if (!item) return;
    requestedArchiveId.current = "";
    item.scrollIntoView({ behavior: "smooth", block: "center" });
    item.focus({ preventScroll: true });
  }, [items, loading]);

  async function act(id: string, action: string, fields?: FormData) {
    if (saving) return;
    setSaving(id); setError(""); setNotice("");
    try {
      const response = await fetch("/api/imagora-archives", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, action, ...(fields ? {
          title: String(fields.get("title")), promptText: String(fields.get("promptText")),
          negativePrompt: String(fields.get("negativePrompt"))
        } : {}) })
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? "操作失败，请重试。");
      setNotice(action === "submit" ? "已提交平台审核，审核通过后公开。" :
        action === "accept" ? "已接受投稿，提示词将重新进入平台审核。" :
        action === "reject" ? "已拒绝投稿。" : "草稿已保存。");
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "操作失败，请重试。"); }
    finally { setSaving(""); }
  }

  return <div className={styles.workspace}>
    <div className="action-row">
      <Link className="ghost-action" href="/me/prompts">我的提示词</Link>
      <button className="ghost-action" disabled={loading || Boolean(saving)} onClick={() => {
        setLoading(true); setError("");
        void load().catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "加载失败。"))
          .finally(() => setLoading(false));
      }}>刷新归档</button>
    </div>
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {loginRequired && <Link className="action" href="/login">前往登录</Link>}
    {loading ? <p role="status">正在加载归档…</p> : !error && !items.length ? <p>还没有归档作品。到 Imagora 生成图片后，点击“存到 DeepPrompt”。</p> : null}
    <div className={styles.list}>
      {items.map((item) => {
        const incoming = item.mode === "submission" && item.author_id === userId;
        const editable = item.mode === "draft" && item.user_id === userId && item.prompt_status === "draft";
        return <article key={item.id} id={"archive-" + item.id} tabIndex={-1} className={styles.card}>
          <a href={item.image_url} target="_blank" rel="noopener noreferrer" aria-label="查看归档原图">
            <img src={item.thumb_url} alt={item.title} className={styles.image} loading="lazy" />
          </a>
          <div className={styles.content}>
            <h2>{item.title}</h2>
            <p>{incoming ? `收到 ${item.submitter} 的投稿` : item.mode === "submission" ? "我的投稿" : "我的归档"} · {
              item.status === "pending" ? "等待作者确认" : item.status === "accepted" ? "作者已接受" :
              item.status === "rejected" ? "作者已拒绝" : item.prompt_status === "draft" ? "草稿" :
              item.prompt_status === "pending" ? "平台审核中" : item.prompt_status === "approved" ? "已公开" : "已保存"
            }</p>
            <p>{item.metadata.model} · {item.metadata.aspectRatio} · {item.metadata.quality}</p>
            {editable ? <form onSubmit={(event) => {
              event.preventDefault();
              const button = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
              void act(item.id, button?.value ?? "save", new FormData(event.currentTarget));
            }}>
              <fieldset disabled={Boolean(saving)} className={styles.fields}>
                <label>标题<input name="title" required maxLength={200} defaultValue={item.title} /></label>
                <label>提示词<textarea name="promptText" required maxLength={7000} rows={5} defaultValue={item.prompt_text} /></label>
                <label>负向提示词<textarea name="negativePrompt" maxLength={800} rows={2} defaultValue={item.negative_prompt ?? ""} /></label>
                <div className="action-row">
                  <button className="ghost-action" type="submit" value="save">保存草稿</button>
                  <button className="action" type="submit" value="submit">提交发布</button>
                </div>
              </fieldset>
            </form> : null}
            <details><summary>生成描述与来源</summary>
              <p className={styles.prompt}>{item.metadata.prompt}</p>
              {item.metadata.userPrompt !== item.metadata.prompt && <p className={styles.prompt}>原始描述：{item.metadata.userPrompt}</p>}
              {item.metadata.referenceImageId && <p>参考图关联：{item.metadata.referenceImageId}</p>}
              {item.metadata.sourcePromptId && <Link href={`/prompts/${item.metadata.sourcePromptId}`}>查看来源提示词</Link>}
            </details>
            <div className="action-row">
              <Link className="ghost-action" href={`/prompts/${item.prompt_id}`}>查看提示词</Link>
              {incoming && item.status === "pending" && <>
                <button className="action" disabled={Boolean(saving)} onClick={() => void act(item.id, "accept")}>接受投稿</button>
                <button className="ghost-action" disabled={Boolean(saving)} onClick={() => void act(item.id, "reject")}>拒绝投稿</button>
              </>}
            </div>
            {saving === item.id && <p role="status">正在处理…</p>}
          </div>
        </article>;
      })}
    </div>
    {items.length >= 100 && <p>当前显示最近 100 条归档和投稿。</p>}
  </div>;
}
