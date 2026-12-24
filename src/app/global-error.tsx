'use client';

/** Last resort, when the root layout itself fails: no app styles or fonts are available here. */
export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif', padding: '4rem 1.5rem', textAlign: 'center' }}>
        <h1 style={{ fontSize: '1.5rem' }}>BloomieVacation didn&apos;t load</h1>
        <p>Something went wrong on our side. Please try again.</p>
        <button type="button" onClick={() => reset()} style={{ padding: '0.5rem 1rem' }}>
          Try again
        </button>
      </body>
    </html>
  );
}
