export default function RegisterPage() {
  return (
    <main className="shell">
      <section className="page-grid two-col">
        <div className="section" data-unit="UNIT / REG-01">
          <div className="eyebrow">IDENTITY / IMAGORA</div>
          <h1 className="headline">注册从 Imagora 开始</h1>
          <p className="lede">Imagora 负责统一账号登录与注册。创建完成后会自动返回 DeepPrompt。</p>
        </div>
        <div className="section" data-unit="UNIT / REG-02">
          <div className="eyebrow">CREATE ACCOUNT</div>
          <h2 className="section-title">前往 Imagora 注册</h2>
          <p className="lede" style={{ marginTop: 12 }}>新注册的 DeepPrompt 账号仍按 DeepPrompt 自己的邀请码规则创建，管理员身份也只由 DeepPrompt 本地角色决定。</p>
          <div className="action-row" style={{ marginTop: 24 }}>
            <a className="action" href="/auth/imagora/start?mode=register">Imagora 注册</a>
            <a className="ghost-action" href="/login">返回登录</a>
          </div>
        </div>
      </section>
    </main>
  );
}
