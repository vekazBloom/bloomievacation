'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Bell, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';

type Notification = {
  id: string;
  title: string;
  message: string | null;
  link: string | null;
  read_at: string | null;
};

export function NotificationsBell() {
  const [open, setOpen] = useState(false);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isMarking, setIsMarking] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const loadNotifications = useCallback(async () => {
    setIsLoading(true);
    try {
      const response = await fetch('/api/notifications');
      const payload = await response.json().catch(() => ({}));
      if (response.ok) setNotifications(payload.notifications || []);
    } catch {
      // Keep whatever we already show; the bell is not worth an error toast.
    } finally {
      setIsLoading(false);
      setHasLoaded(true);
    }
  }, []);

  // Load once on mount so the unread dot is right before the bell is opened,
  // then refresh every time it opens.
  useEffect(() => {
    void loadNotifications();
  }, [loadNotifications]);

  useEffect(() => {
    if (open) void loadNotifications();
  }, [open, loadNotifications]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false);
    }
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const unreadCount = notifications.filter((item) => !item.read_at).length;

  async function markAllRead() {
    setIsMarking(true);
    try {
      const response = await fetch('/api/notifications', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markAllRead: true }),
      });
      if (!response.ok) {
        toast.error('Could not mark notifications as read.');
        return;
      }
      setNotifications((current) =>
        current.map((item) => ({ ...item, read_at: item.read_at || new Date().toISOString() }))
      );
    } catch {
      toast.error('Network error. Check your connection and try again.');
    } finally {
      setIsMarking(false);
    }
  }

  return (
    <div className="relative" ref={containerRef}>
      <Button
        variant="ghost"
        size="icon"
        aria-label={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <Bell className="h-4 w-4" />
        {unreadCount > 0 ? (
          <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-primary" />
        ) : null}
      </Button>
      {open ? (
        <div className="absolute right-0 z-40 mt-2 w-80 rounded-lg border border-border bg-card p-3 shadow-lg">
          <div className="mb-2 flex items-center justify-between">
            <p className="flex items-center gap-2 text-sm font-medium">
              Notifications
              {isLoading && hasLoaded ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" aria-label="Refreshing" />
              ) : null}
            </p>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              loading={isMarking}
              disabled={unreadCount === 0}
              onClick={() => void markAllRead()}
            >
              Mark all read
            </Button>
          </div>
          <div className="max-h-80 space-y-2 overflow-y-auto">
            {!hasLoaded ? (
              Array.from({ length: 3 }).map((_, index) => (
                <div key={index} className="h-14 animate-pulse rounded-md bg-muted" />
              ))
            ) : notifications.length === 0 ? (
              <p className="text-sm text-muted-foreground">No notifications yet.</p>
            ) : (
              notifications.map((item) => (
                <div
                  key={item.id}
                  className={`rounded-md border px-3 py-2 text-sm ${item.read_at ? 'border-border' : 'border-primary/40 bg-primary/5'}`}
                >
                  <p className="font-medium">{item.title}</p>
                  {item.message ? <p className="text-muted-foreground">{item.message}</p> : null}
                  {item.link ? (
                    <Link
                      href={item.link}
                      onClick={() => setOpen(false)}
                      className="text-xs text-primary hover:underline"
                    >
                      Open
                    </Link>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
