"use client";

import { useState } from "react";

export function ImagoraLinkControl({ email, canUnlink }: { email: string | null; canUnlink: boolean }) {
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function unlink() {
    if (!window.confirm("确认解绑 Imagora 账号？其他设备的续期会话会撤销；已签发的访问令牌最多仍可能有效 15 分钟。")) return;
    setMessage(null);
    setBusy(true);
    try {
      const response = await fetch("/api/auth/imagora/unlink", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ current_password: password })
      });
      const payload = (await response.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
      if (!response.ok) {
        setMessage(payload.error?.code === "UNLINK_COOLDOWN" ? "解绑操作正在冷却，请 5 分钟后再试。" : (payload.error?.message ?? "解绑失败，请重试"));
        return;
      }
      window.location.reload();
    } catch {
      setMessage("账号服务暂时不可用");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="form-stack">
      <p className="field-hint">当前绑定的 Imagora：{email ? maskEmail(email) : "邮箱未提供"}</p>
      {canUnlink ? (
        <>
          <label className="field">
            <span className="field-label">DeepPrompt 密码验证解绑</span>
            <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" required />
          </label>
          {message ? <p className="field-error" role="alert">{message}</p> : null}
          <button className="ghost-action" disabled={busy || !password} onClick={() => void unlink()} type="button">
            {busy ? "处理中…" : "解绑 Imagora"}
          </button>
        </>
      ) : (
        <p className="field-hint">为避免账号无法登录，请先设置 DeepPrompt 本地密码，再执行解绑。</p>
      )}
    </div>
  );
}

function maskEmail(email: string): string {
  const [local, domain] = email.split("@", 2);
  return local && domain ? `${local.slice(0, 1)}***@${domain}` : email;
}
