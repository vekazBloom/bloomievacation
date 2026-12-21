import { NextResponse, type NextRequest } from 'next/server';
import {
  authorizationErrorRedirect,
  authorizeQueryString,
  buildAuthorizationRedirect,
} from '@/lib/oauth/authorize';
import { oauthEndpoints } from '@/lib/oauth/config';
import { loadAuthorizeRequest, loginRedirectPath } from '@/lib/oauth/consent';
import { originFromHeaders } from '@/lib/oauth/origin';
import { createAuthorizationCode } from '@/lib/oauth/service';
import { createSupabaseOAuthStore } from '@/lib/oauth/supabase-store';
import { createClient, createServiceClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function plain(status: number, message: string) {
  return new NextResponse(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}

/**
 * Only our own consent page may post here. The Supabase session cookie is SameSite=Lax, so a
 * cross-site form would arrive signed out anyway; the Origin check makes that explicit.
 */
function isSameOrigin(request: NextRequest, origin: string) {
  const allowed = new Set([origin, request.nextUrl.origin]);
  const header = request.headers.get('origin');
  if (header) return allowed.has(header);
  const referer = request.headers.get('referer');
  if (!referer) return false;
  try {
    return allowed.has(new URL(referer).origin);
  } catch {
    return false;
  }
}

/** Mirrors getDashboardSession: someone who has never opened the dashboard may not have a users row yet. */
async function ensureUserRow(user: { id: string; email?: string; user_metadata?: Record<string, unknown> }) {
  const service = createServiceClient();
  const { data } = await service.from('users').select('id').eq('id', user.id).maybeSingle();
  if (data || !user.email) return;
  const { error } = await service.from('users').upsert({
    id: user.id,
    email: user.email,
    name: (user.user_metadata?.name as string) || user.email.split('@')[0],
  });
  if (error) throw new Error(`could not create users row: ${error.message}`);
}

/** The consent form's "Allow" / "Cancel". Issues the authorization code and sends the browser back to the client. */
export async function POST(request: NextRequest) {
  const origin = originFromHeaders(request.headers, request.nextUrl.origin);
  if (!isSameOrigin(request, origin)) return plain(403, 'Forbidden.');

  const form = await request.formData().catch(() => null);
  if (!form) return plain(400, 'Invalid form.');

  const issuer = oauthEndpoints(origin).issuer;
  try {
    const store = createSupabaseOAuthStore();
    const { params, validation } = await loadAuthorizeRequest(store, form, origin);
    if (!validation.ok) {
      return validation.kind === 'redirect'
        ? NextResponse.redirect(authorizationErrorRedirect(validation, issuer), 303)
        : plain(400, validation.description);
    }

    const supabase = createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.redirect(new URL(loginRedirectPath(authorizeQueryString(params)), origin), 303);
    }

    const { request: authorizeRequest } = validation;
    if (form.get('decision') !== 'allow') {
      return NextResponse.redirect(
        authorizationErrorRedirect(
          {
            redirectUri: authorizeRequest.redirectUri,
            state: authorizeRequest.state,
            error: 'access_denied',
            description: 'The user did not allow access.',
          },
          issuer
        ),
        303
      );
    }

    await ensureUserRow(user);
    const code = await createAuthorizationCode(store, authorizeRequest, user.id);
    return NextResponse.redirect(
      buildAuthorizationRedirect(authorizeRequest.redirectUri, { code, state: authorizeRequest.state, iss: issuer }),
      303
    );
  } catch (error) {
    console.error('[oauth] authorize failed', error instanceof Error ? error.message : error);
    return plain(500, 'Could not complete the sign-in. Try connecting again.');
  }
}
