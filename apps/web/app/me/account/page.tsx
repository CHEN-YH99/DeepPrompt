import { cookies } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";

import { AccountSettingsForm } from "@/components/account-settings-form";
import { ImagoraLinkControl } from "@/components/imagora-link-control";
import { fetchCurrentUser } from "@/lib/data";

type AccountPageProps = {
  searchParams?: Promise<{ linked?: string }>;
};

export default async function AccountPage({ searchParams }: AccountPageProps) {
  const linked = searchParams ? (await searchParams).linked === "1" : false;
  const accessToken = (await cookies()).get("access_token")?.value;
  const currentUser = await fetchCurrentUser(accessToken);
  if (!currentUser) redirect("/login");
  let imagoraStatus: { linked: boolean; email: string | null } = { linked: false, email: null };
  if (accessToken) {
    try {
      const response = await fetch(`${process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:3010"}/v1/auth/imagora/status`, {
        headers: { authorization: `Bearer ${accessToken}` },
        cache: "no-store"
      });
      if (response.ok) {
        const result = await response.json() as { data?: { linked?: boolean; email?: string | null } };
        imagoraStatus = { linked: result.data?.linked === true, email: result.data?.email ?? null };
      }
    } catch {
      // SSO 状态不可用时保留安全的未绑定展示。
    }
  }
  return (
    <main className="shell">
      <section className="page-grid two-col">
        <div className="section"><div className="eyebrow">[ 账号资料 ]</div><h1 className="headline">账号<br />设置</h1><p className="lede">在这里确认注册邮箱，并更新 DeepPrompt 的登录密码。</p></div>
        <div className="section form-stack">
          {linked ? <p className="field-hint" role="status">Imagora 账号已验证并绑定成功。</p> : null}
          <div className="info-card"><div className="field-label">注册邮箱</div><div className="card-value" style={{ wordBreak: "break-all" }}>{currentUser.email ?? "未绑定邮箱"}</div><p className="field-hint">邮箱仅用于登录识别，目前不支持在此页面修改。</p></div>
          <div className="info-card"><div className="field-label">修改密码</div><p className="field-hint">修改密码后，其他设备的续期会话会撤销；已签发的访问令牌最多仍可能有效 15 分钟。</p><AccountSettingsForm requiresCurrentPassword={currentUser.local_password_set !== false} /></div>
          <div className="info-card">
            <div className="field-label">Imagora 账号关联</div>
            {imagoraStatus.linked ? (
              <ImagoraLinkControl canUnlink={currentUser.local_password_set === true} email={imagoraStatus.email} />
            ) : (
              <div className="form-stack">
                <p className="field-hint">当前没有绑定 Imagora 账号。</p>
                <Link className="ghost-action" href="/auth/imagora/start">验证并绑定 Imagora</Link>
              </div>
            )}
          </div>
        </div>
      </section>
    </main>
  );
}
