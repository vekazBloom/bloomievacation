'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

type Phase = 'idle' | 'start' | 'grow' | 'finish';

/** Wait this long before showing the bar, so instant (cached) navigations don't flash it. */
const SHOW_DELAY_MS = 120;
/** Give up and hide the bar if a navigation never lands (e.g. it was aborted). */
const SAFETY_TIMEOUT_MS = 15_000;

function isPlainLeftClick(event: MouseEvent) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/**
 * Thin progress bar at the top of the page while an App Router navigation renders.
 * Next 14 has no router events, so it starts on same-origin link clicks (capture phase,
 * before next/link calls preventDefault) and finishes when the pathname changes.
 */
export function NavigationProgress() {
  const pathname = usePathname();
  const [phase, setPhase] = useState<Phase>('idle');
  const showTimer = useRef<ReturnType<typeof setTimeout>>();
  const safetyTimer = useRef<ReturnType<typeof setTimeout>>();
  const hideTimer = useRef<ReturnType<typeof setTimeout>>();
  const pending = useRef(false);

  useEffect(() => {
    function clearTimers() {
      clearTimeout(showTimer.current);
      clearTimeout(safetyTimer.current);
      clearTimeout(hideTimer.current);
    }

    function onClick(event: MouseEvent) {
      if (!isPlainLeftClick(event)) return;
      const anchor = (event.target as Element | null)?.closest?.('a');
      if (!anchor) return;
      if ((anchor.target && anchor.target !== '_self') || anchor.hasAttribute('download')) return;
      const href = anchor.getAttribute('href');
      if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) return;

      const url = new URL(anchor.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      // Query- or hash-only changes keep the same pathname, so we could never detect the end.
      if (url.pathname === window.location.pathname) return;

      clearTimers();
      pending.current = true;
      showTimer.current = setTimeout(() => {
        if (!pending.current) return;
        setPhase('start');
        requestAnimationFrame(() => requestAnimationFrame(() => setPhase('grow')));
      }, SHOW_DELAY_MS);
      safetyTimer.current = setTimeout(() => {
        pending.current = false;
        setPhase('idle');
      }, SAFETY_TIMEOUT_MS);
    }

    document.addEventListener('click', onClick, true);
    return () => {
      document.removeEventListener('click', onClick, true);
      clearTimers();
    };
  }, []);

  useEffect(() => {
    if (!pending.current) return;
    pending.current = false;
    clearTimeout(showTimer.current);
    clearTimeout(safetyTimer.current);
    setPhase((current) => (current === 'idle' ? 'idle' : 'finish'));
    hideTimer.current = setTimeout(() => setPhase('idle'), 350);
  }, [pathname]);

  const width = phase === 'start' ? '0%' : phase === 'grow' ? '85%' : phase === 'finish' ? '100%' : '0%';
  const transition =
    phase === 'grow'
      ? 'width 8s cubic-bezier(0.1, 0.7, 0.2, 1)'
      : phase === 'finish'
        ? 'width 200ms ease-out, opacity 300ms ease 150ms'
        : 'none';

  return (
    <div aria-hidden className="pointer-events-none fixed inset-x-0 top-0 z-[100] h-0.5">
      <div
        className="h-full bg-primary shadow-[0_0_8px_hsl(var(--primary))]"
        // finish: run to 100%, then fade out (opacity transition is delayed in `transition`).
        style={{ width, transition, opacity: phase === 'idle' || phase === 'finish' ? 0 : 1 }}
      />
    </div>
  );
}
