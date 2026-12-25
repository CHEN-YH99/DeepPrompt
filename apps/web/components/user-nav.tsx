"use client";

import Link from "next/link";
import { useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";

type UserNavProps = {
  initialNickname: string | null;
  loginLabel: string;
  logoutLabel: string;
  confirmLogoutLabel: string;
};

export function UserNav({
  initialNickname,
  loginLabel,
  logoutLabel,
  confirmLogoutLabel
}: UserNavProps) {
  // Shell SSR 已经读 cookie 解出真实昵称；layout 提升后每次路由都会重新 SSR Shell，
  // 客户端不再发 /api/auth/session。logout 走 window.location.href 触发完整刷新，
  // 因此 prop 变化只在 hard reload 时发生 —— derived state 完全够用。
  const [nickname, setNickname] = useState<string | null>(initialNickname);
  const [menuOpen, setMenuOpen] = useState(false);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);

  function handleLogout() {
    setNickname(null);
    setShowLogoutConfirm(false);
    fetch("/api/auth/logout", { method: "POST" }).then(() => {
      window.location.href = "/";
    });
  }

  if (!nickname) {
    return (
      <div className="user-nav">
        <Link className="nav-link" href="/login">
          {loginLabel}
        </Link>
      </div>
    );
  }

  return (
    <div className="user-nav">
      <button
        className="nav-link nav-user"
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        onClick={() => setMenuOpen((open) => !open)}
        type="button"
      >
        {nickname}
      </button>
      {menuOpen && (
        <div className="user-menu" role="menu">
          <Link className="user-menu-item" href="/me/prompts" onClick={() => setMenuOpen(false)} role="menuitem">
            我的
          </Link>
          <Link className="user-menu-item" href="/me/account" onClick={() => setMenuOpen(false)} role="menuitem">
            账号设置
          </Link>
          <button
            className="user-menu-item user-menu-logout"
            onClick={() => {
              setMenuOpen(false);
              setShowLogoutConfirm(true);
            }}
            role="menuitem"
            type="button"
          >
            退出账号
          </button>
        </div>
      )}
      {showLogoutConfirm && (
        <ConfirmDialog
          cancelLabel="取消"
          confirmLabel={logoutLabel}
          message={confirmLogoutLabel}
          onCancel={() => setShowLogoutConfirm(false)}
          onConfirm={handleLogout}
        />
      )}
    </div>
  );
}
