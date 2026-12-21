import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { getAuthenticatedUser } from '@/lib/auth/dashboard';
import {
  AUTHORIZE_PARAM_NAMES,
  authorizationErrorRedirect,
  authorizeQueryString,
  type AuthorizeParams,
} from '@/lib/oauth/authorize';
import { redirectTargetLabel } from '@/lib/oauth/clients';
import { oauthEndpoints } from '@/lib/oauth/config';
import { loadAuthorizeRequest, loginRedirectPath } from '@/lib/oauth/consent';
import { originFromHeaders } from '@/lib/oauth/origin';
import { createSupabaseOAuthStore } from '@/lib/oauth/supabase-store';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Connect to BloomieVacation',
  robots: { index: false, follow: false },
};

type SearchParams = Record<string, string | string[] | undefined>;

function Card({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-border bg-card/80 p-8 shadow-xl backdrop-blur-sm sm:p-10">{children}</div>
  );
}

function ErrorCard({ description }: { description: string }) {
  return (
    <Card>
      <h1 className="font-display text-2xl font-medium tracking-tight">Can&apos;t connect this app</h1>
      <p className="mt-3 text-sm text-muted-foreground">{description}</p>
    </Card>
  );
}

/**
 * OAuth authorization endpoint (GET): checks the request, makes sure the person is signed in
 * (via the normal login page) and asks for consent. The decision is posted to /api/oauth/authorize.
 */
export default async function OAuthAuthorizePage({ searchParams }: { searchParams: SearchParams }) {
  const origin = originFromHeaders(headers());

  let loaded: Awaited<ReturnType<typeof loadAuthorizeRequest>>;
  try {
    loaded = await loadAuthorizeRequest(createSupabaseOAuthStore(), searchParams, origin);
  } catch (error) {
    console.error('[oauth] could not load authorization request', error instanceof Error ? error.message : error);
    return <ErrorCard description="Sign-in for Claude is not available right now. Try again later." />;
  }

  const { params, validation } = loaded;
  if (!validation.ok) {
    if (validation.kind === 'redirect') redirect(authorizationErrorRedirect(validation, oauthEndpoints(origin).issuer));
    return <ErrorCard description={validation.description} />;
  }

  const { user } = await getAuthenticatedUser();
  if (!user) redirect(loginRedirectPath(authorizeQueryString(params)));

  const { client, redirectUri } = validation.request;
  const clientName = client.client_name || 'An application';
  const hidden: AuthorizeParams = { ...params, redirect_uri: redirectUri };

  return (
    <Card>
      <div className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Connect an app</p>
        <h1 className="font-display text-3xl font-medium tracking-tight">
          Allow {clientName} to use BloomieVacation?
        </h1>
        <p className="text-sm text-muted-foreground">
          Signed in as <span className="font-medium text-foreground">{user.email}</span>
        </p>
      </div>

      <div className="mt-6 space-y-3 text-sm">
        <p>{clientName} will act as you, with exactly your permissions in the web app. It will be able to:</p>
        <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
          <li>see your profile, leave balance, requests, notifications and who on your team is away;</li>
          <li>preview, submit and cancel your leave requests and set your carry-over and holiday choices;</li>
          <li>if you are a lead or admin, review requests and send invitations.</li>
        </ul>
        <p className="text-muted-foreground">
          After you allow access you will be sent to{' '}
          <span className="font-medium text-foreground">{redirectTargetLabel(redirectUri)}</span>. You can disconnect
          the app in its settings at any time.
        </p>
      </div>

      <form method="post" action="/api/oauth/authorize" className="mt-8 flex flex-col gap-3 sm:flex-row-reverse">
        {AUTHORIZE_PARAM_NAMES.map((name) =>
          hidden[name] ? <input key={name} type="hidden" name={name} value={hidden[name]} /> : null
        )}
        <Button type="submit" name="decision" value="allow" size="lg" className="sm:flex-1">
          Allow
        </Button>
        <Button type="submit" name="decision" value="deny" variant="outline" size="lg" className="sm:flex-1">
          Cancel
        </Button>
      </form>

      <form method="post" action="/api/auth/signout" className="mt-6 border-t border-border pt-4 text-center">
        <p className="text-xs text-muted-foreground">
          Not you?{' '}
          <button type="submit" className="font-medium text-primary hover:underline">
            Sign out
          </button>{' '}
          and start the connection again from Claude.
        </p>
      </form>
    </Card>
  );
}
