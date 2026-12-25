"use client";

import { FormEvent, useState } from "react";

export function AccountSettingsForm({ requiresCurrentPassword }: { requiresCurrentPassword: boolean }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage(null);
    if (newPassword !== confirmPassword) {
      setMessage({ text: "两次输入的新密码不一致", error: true });
      return;
    }
    setSubmitting(true);
    try {
      const response = await fetch("/api/auth/password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ current_password: currentPassword, new_password: newPassword })
      });
      const payload = (await response.json().catch(() => ({}))) as { data?: { password_changed?: boolean }; error?: { message?: string } };
      if (!response.ok) {
        setMessage({ text: payload.error?.message ?? "密码修改失败，请稍后重试", error: true });
        return;
      }
      setCurrentPassword(""); setNewPassword(""); setConfirmPassword("");
      setMessage({ text: payload.data?.password_changed ? "密码已更新，其他设备的续期会话已撤销；已签发的访问令牌最多仍可能有效 15 分钟。" : "密码已更新", error: false });
    } catch {
      setMessage({ text: "账号服务暂时不可用", error: true });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="form-stack" onSubmit={handleSubmit}>
      {requiresCurrentPassword && <label className="field"><span className="field-label">当前密码</span><input type="password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} autoComplete="current-password" required /></label>}
      <label className="field"><span className="field-label">新密码</span><input type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} autoComplete="new-password" minLength={10} maxLength={128} required /><span className="field-hint">至少 10 个字符，并包含字母和数字。</span></label>
      <label className="field"><span className="field-label">确认新密码</span><input type="password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} autoComplete="new-password" minLength={10} maxLength={128} required /></label>
      {message && <p className={message.error ? "field-error" : "field-hint"}>{message.text}</p>}
      <button className="action" type="submit" disabled={submitting}>{submitting ? "保存中…" : "更新密码"}</button>
    </form>
  );
}
