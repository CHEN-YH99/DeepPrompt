import { cookies } from "next/headers";

type LinkPageProps = {
  searchParams?: Promise<{ error?: string }>;
};

export default async function ImagoraLinkPage({ searchParams }: LinkPageProps) {
  const errorCode = searchParams ? (await searchParams).error : undefined;
  const imagoraEmail = (await cookies()).get("deepprompt_imagora_link_email")?.value ?? null;
  const inviteRequired = (process.env.NEXT_PUBLIC_INVITE_REQUIRED ?? "false").toLowerCase() === "true";
  const message = getMessage(errorCode);

  return (
    <main className="shell">
      <section className="page-grid two-col">
        <div className="section" data-unit="UNIT / SSO-01">
          <div className="eyebrow">ACCOUNT LINK</div>
          <h1 className="headline">连接你的 DeepPrompt 账号</h1>
          <p className="lede">
            Imagora 已完成身份验证。已有 DeepPrompt 账号时，请用原账号密码验证一次；手机号账号也可以在这里绑定。新用户可以直接创建 DeepPrompt 账号。
          </p>
          {imagoraEmail ? <p className="field-hint">本次验证的 Imagora 邮箱：{maskEmail(imagoraEmail)}</p> : null}
        </div>
        <div className="section" data-unit="UNIT / SSO-02">
          {message ? (
            <p role="alert" className="field-error" style={{ marginBottom: 16 }}>
              {message}
            </p>
          ) : null}
          <h2 className="section-title">绑定已有账号</h2>
          <form action="/api/auth/imagora/link" className="form-stack" method="post" style={{ marginTop: 16 }}>
            <label className="field">
              <span className="field-label">DeepPrompt 邮箱或手机号</span>
              <input autoComplete="username" name="account" required />
            </label>
            <label className="field">
              <span className="field-label">DeepPrompt 原密码</span>
              <input autoComplete="current-password" name="password" required type="password" />
            </label>
            <label className="field">
              <span><input type="checkbox" name="confirm_link" value="yes" required /> 我确认将以上 Imagora 身份绑定到填写的 DeepPrompt 账号</span>
            </label>
            <button className="action" type="submit">验证并绑定</button>
          </form>

          <div className="ascii-rule" style={{ margin: "28px 0" }}>OR / NEW ACCOUNT</div>
          <h2 className="section-title">创建 DeepPrompt 账号</h2>
          <p className="lede" style={{ marginTop: 8 }}>Imagora 账号与 DeepPrompt 账号会建立独立映射，DeepPrompt 的管理权限不会从 Imagora 继承。</p>
          <form action="/api/auth/imagora/register" className="form-stack" method="post" style={{ marginTop: 16 }}>
            <label className="field">
              <span><input type="checkbox" name="confirm_link" value="yes" required /> 我确认使用以上 Imagora 身份创建并绑定 DeepPrompt 账号</span>
            </label>
            {inviteRequired ? (
              <label className="field">
                <span className="field-label">DeepPrompt 邀请码</span>
                <input autoComplete="off" name="invite_code" placeholder="DP-XXXXXXXX" required />
              </label>
            ) : null}
            <button className="ghost-action" type="submit">创建并进入 DeepPrompt</button>
          </form>
        </div>
      </section>
    </main>
  );
}

function getMessage(error?: string): string {
  switch (error) {
    case "api_unreachable": return "DeepPrompt API 暂时无法连接，请稍后重试。";
    case "invalid_credentials": return "DeepPrompt 账号或密码不正确。";
    case "account_disabled": return "这个 DeepPrompt 账号已停用，请联系管理员。";
    case "account_locked": return "该账号尝试次数过多，请稍后再试。";
    case "unlink_cooldown": return "解绑操作正在冷却，请 5 分钟后再试。";
    case "already_linked": return "该 Imagora 或 DeepPrompt 账号已经绑定其他身份。";
    case "invite_required": return "创建 DeepPrompt 账号需要邀请码。";
    case "invite_expired": return "邀请码已过期。";
    case "invite_invalid": return "邀请码无效或已用完。";
    case "account_exists": return "这个邮箱已有 DeepPrompt 账号，请在上方绑定原账号。";
    case "link_failed": return "绑定失败，请重试。";
    case "register_failed": return "创建账号失败，请重试。";
    case "sso_expired": return "登录授权已过期，请重新从 Imagora 登录。";
    case "confirmation_required": return "请先确认要绑定的账号身份。";
    default: return "";
  }
}

function maskEmail(email: string): string {
  const [local, domain] = email.split("@", 2);
  if (!local || !domain) return email;
  return `${local.slice(0, 1)}***@${domain}`;
}
