type LoginPageProps = {
  searchParams?: Promise<{ error?: string; registered?: string }>;
};

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const params = searchParams ? await searchParams : undefined;
  const message = params?.error === "sso_config"
    ? "Imagora 登录尚未完成环境配置，请检查 SSO 配置后重试。"
    : params?.error === "sso_state"
      ? "登录授权校验失败，请重新开始。"
      : params?.error === "sso_unavailable"
        ? "Imagora 登录服务暂时无法连接，请稍后重试。"
        : params?.error === "sso_failed"
          ? "Imagora 登录失败或授权已过期，请重新开始。"
          : params?.error === "sso_expired"
            ? "账号绑定授权已过期，请重新登录。"
            : params?.registered === "1"
              ? "账号已创建，请使用 Imagora 账号登录。"
              : "";

  return (
    <main className="shell">
      <section className="page-grid two-col">
        <div className="section" data-unit="UNIT / AUTH-01">
          <div className="eyebrow">IDENTITY / IMAGORA</div>
          <h1 className="headline">用 Imagora 账号进入 DeepPrompt</h1>
          <p className="lede">登录与注册统一由 Imagora 完成。DeepPrompt 会继续保留自己的作品、积分和管理员权限。</p>
          <div className="ascii-rule">ONE ACCOUNT / SEPARATE ROLES</div>
        </div>
        <div className="section" data-unit="UNIT / AUTH-02">
          <div className="eyebrow">SECURE SIGN-IN</div>
          <h2 className="section-title">继续到 Imagora</h2>
          {message ? <p role="alert" className="field-error" style={{ marginTop: 16 }}>{message}</p> : null}
          <p className="lede" style={{ marginTop: 12 }}>首次绑定旧账号时，需要验证一次 DeepPrompt 原密码；已有手机号账号也可以显式绑定。</p>
          <div className="action-row" style={{ marginTop: 24 }}>
            <a className="action" href="/auth/imagora/start?mode=login">Imagora 登录</a>
            <a className="ghost-action" href="/auth/imagora/start?mode=register">创建 Imagora 账号</a>
          </div>
        </div>
      </section>
    </main>
  );
}
