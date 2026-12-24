import { waitUntil } from '@vercel/functions';

/**
 * Runs work the caller does not have to wait for (emails, in-app notices) after the response.
 * `waitUntil` keeps the Vercel function alive until it settles; elsewhere the promise just runs.
 * Failures are logged, never thrown: by then the change itself is already saved.
 *
 * Don't read cookies() or headers() inside `task`; pass in what it needs.
 */
export function runInBackground(label: string, task: () => Promise<unknown>) {
  waitUntil(
    Promise.resolve()
      .then(task)
      .catch((error) => {
        console.error(`[background] ${label} failed`, error);
      })
  );
}
