'use client';

import { useEffect, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';

/** Shared body of the error.tsx boundaries. */
export function ErrorPanel({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const router = useRouter();
  const [retrying, startRetry] = useTransition();

  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <div
      role="alert"
      className="mx-auto flex min-h-[50vh] max-w-md flex-col items-center justify-center gap-4 px-6 text-center"
    >
      <h1 className="font-display text-2xl font-medium tracking-tight">This page didn&apos;t load</h1>
      <p className="text-sm text-muted-foreground">
        Something went wrong on our side. Try again, and if it keeps happening, contact your admin.
      </p>
      <div className="flex gap-2">
        <Button
          loading={retrying}
          onClick={() =>
            // reset() alone re-renders the failed result; refresh() asks the server again.
            startRetry(() => {
              router.refresh();
              reset();
            })
          }
        >
          Try again
        </Button>
        <Button variant="outline" onClick={() => window.location.assign('/dashboard')}>
          Go to dashboard
        </Button>
      </div>
      {error.digest ? (
        <p className="text-xs text-muted-foreground">Error code: {error.digest}</p>
      ) : null}
    </div>
  );
}
