"use client";

import { usePathname } from "next/navigation";
import { useEffect } from "react";

const SELECTOR =
  "main > .page-grid.two-col:first-of-type > .section:first-child .headline";
const DURATION_MS = 1000;
const START_DELAY_MS = 200;

function typewrite(headline: HTMLElement) {
  const totalChars = [...(headline.textContent ?? "")].length;
  if (totalChars === 0) return;

  // 流式页面可能还未 hydration：只播放视觉动画，不改写 React 管理的节点或属性。
  return headline.animate(
    [{ clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0 0% 0 0)" }],
    {
      duration: DURATION_MS,
      delay: START_DELAY_MS,
      easing: `steps(${totalChars}, end)`,
      fill: "backwards"
    }
  );
}

export function TypewriterHeadline() {
  const pathname = usePathname();

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    let cancelled = false;
    let rafId = 0;
    let animation: Animation | undefined;

    function run() {
      if (cancelled) return;
      const el = document.querySelector<HTMLElement>(SELECTOR);
      if (el) {
        animation = typewrite(el);
        return;
      }
      rafId = window.requestAnimationFrame(run);
    }

    run();

    return () => {
      cancelled = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      animation?.cancel();
    };
  }, [pathname]);

  return null;
}
