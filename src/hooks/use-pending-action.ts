'use client';

import { useCallback, useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';

type RunOptions = {
  /** Re-fetch server components after a successful action (default true). */
  refresh?: boolean;
};

/**
 * Tracks one in-flight mutation at a time, keyed so the clicked button can show a spinner.
 *
 * The key stays "pending" until `router.refresh()` has delivered fresh server data, so
 * buttons don't re-enable while the list on screen is still stale. Return `false` from
 * the action to signal failure (no refresh).
 */
export function usePendingAction() {
  const router = useRouter();
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null);
  const [isRefreshing, startRefresh] = useTransition();
  const inFlight = useRef(false);

  useEffect(() => {
    if (!isRefreshing) setRefreshingKey(null);
  }, [isRefreshing]);

  const run = useCallback(
    async (key: string, action: () => Promise<boolean | void>, options: RunOptions = {}) => {
      if (inFlight.current) return;
      inFlight.current = true;
      setActiveKey(key);
      try {
        const result = await action();
        if (result !== false && options.refresh !== false) {
          setRefreshingKey(key);
          startRefresh(() => router.refresh());
        }
      } catch {
        toast.error('Network error. Check your connection and try again.');
      } finally {
        inFlight.current = false;
        setActiveKey(null);
      }
    },
    [router]
  );

  const isPending = useCallback(
    (key: string) => activeKey === key || (isRefreshing && refreshingKey === key),
    [activeKey, isRefreshing, refreshingKey]
  );

  /** Same as isPending, but matches every key that starts with `prefix` (e.g. one table row). */
  const isPendingPrefix = useCallback(
    (prefix: string) =>
      Boolean(
        (activeKey && activeKey.startsWith(prefix)) ||
          (isRefreshing && refreshingKey && refreshingKey.startsWith(prefix))
      ),
    [activeKey, isRefreshing, refreshingKey]
  );

  return {
    run,
    isPending,
    isPendingPrefix,
    /** True while any action, or the refresh that follows it, is running. */
    busy: activeKey !== null || (isRefreshing && refreshingKey !== null),
  };
}
