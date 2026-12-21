'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Copy, KeyRound } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { usePendingAction } from '@/hooks/use-pending-action';
import { claudeCodeCommand, claudeDesktopConfig, mcpEndpointUrl } from '@/lib/mcp/client-config';
import { formatDate } from '@/lib/utils';

type ApiToken = {
  id: string;
  name: string;
  token_prefix: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
};

/** An OAuth grant from /api/connected-apps (a claude.ai / Claude Desktop connector the user signed in to). */
type ConnectedApp = {
  id: string;
  client_name: string | null;
  client_uri: string | null;
  created_at: string;
  last_used_at: string | null;
};

function appName(app: ConnectedApp) {
  return app.client_name?.trim() || 'Unnamed app';
}

/** The host the client registered as its homepage, shown as plain text (never a link: anyone can register). */
function appHost(app: ConnectedApp) {
  if (!app.client_uri) return null;
  try {
    return new URL(app.client_uri).host || null;
  } catch {
    return null;
  }
}

const EXPIRY_CHOICES: Array<{ value: string; label: string }> = [
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
  { value: 'never', label: 'Never' },
];

function CopyBlock({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('Could not copy. Select the text and copy it manually.');
    }
  }

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <p className="text-xs font-medium text-muted-foreground">{label}</p>
        <Button type="button" size="sm" variant="ghost" className="h-7" onClick={() => void copy()}>
          {copied ? <Check /> : <Copy />}
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-border bg-muted/40 p-3 font-mono text-xs">
        {value}
      </pre>
    </div>
  );
}

export function McpAccessPanel({ appUrl }: { appUrl: string | null }) {
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState('Claude');
  const [expiry, setExpiry] = useState('90');
  const [created, setCreated] = useState<{ token: string; name: string } | null>(null);
  const [apps, setApps] = useState<ConnectedApp[]>([]);
  const [appsLoading, setAppsLoading] = useState(true);
  const [appsError, setAppsError] = useState<string | null>(null);
  const [origin, setOrigin] = useState(appUrl);
  const { run, isPending, busy } = usePendingAction();

  useEffect(() => {
    if (!appUrl) setOrigin(window.location.origin);
  }, [appUrl]);

  const endpoint = useMemo(() => (origin ? mcpEndpointUrl(origin) : ''), [origin]);

  const loadTokens = useCallback(async () => {
    try {
      const response = await fetch('/api/api-tokens');
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        setLoadError(payload.error || 'Could not load your tokens.');
        return;
      }
      setLoadError(null);
      setTokens(payload.tokens ?? []);
    } catch {
      setLoadError('Could not load your tokens.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  const loadApps = useCallback(async () => {
    try {
      const response = await fetch('/api/connected-apps');
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        setAppsError(payload.error || 'Could not load your connected apps.');
        return;
      }
      setAppsError(null);
      setApps(payload.apps ?? []);
    } catch {
      setAppsError('Could not load your connected apps.');
    } finally {
      setAppsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTokens();
    void loadApps();
  }, [loadTokens, loadApps]);

  function createToken(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(
      'create',
      async () => {
        const response = await fetch('/api/api-tokens', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: name.trim(),
            expiresInDays: expiry === 'never' ? null : Number(expiry),
          }),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          toast.error(payload.error || 'Could not create the token.');
          return false;
        }
        setCreated({ token: payload.token, name: payload.record.name });
        setTokens((current) => [payload.record, ...current]);
        toast.success('Token created. Copy it now: it is shown only once.');
      },
      { refresh: false }
    );
  }

  function revokeToken(token: ApiToken) {
    if (!window.confirm(`Revoke "${token.name}"? Claude clients using it stop working right away.`)) return;
    void run(
      `revoke:${token.id}`,
      async () => {
        const response = await fetch(`/api/api-tokens/${token.id}`, { method: 'DELETE' });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          toast.error(payload.error || 'Could not revoke the token.');
          return false;
        }
        setTokens((current) => current.filter((item) => item.id !== token.id));
        toast.success('Token revoked.');
      },
      { refresh: false }
    );
  }

  function disconnectApp(app: ConnectedApp) {
    if (
      !window.confirm(
        `Disconnect "${appName(app)}"? It loses access right away and has to ask you to sign in again.`
      )
    ) {
      return;
    }
    void run(
      `disconnect:${app.id}`,
      async () => {
        const response = await fetch(`/api/connected-apps/${app.id}`, { method: 'DELETE' });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          toast.error(payload.error || 'Could not disconnect the app.');
          return false;
        }
        setApps((current) => current.filter((item) => item.id !== app.id));
        toast.success('Disconnected.');
      },
      { refresh: false }
    );
  }

  return (
    <div className="space-y-6">
      {endpoint ? (
        <div className="space-y-3 rounded-lg border border-border p-4">
          <div>
            <p className="font-medium">claude.ai and Claude Desktop: no token needed</p>
            <p className="text-sm text-muted-foreground">
              In Claude, open Settings → Connectors → Add custom connector, paste this URL and click Connect. You
              will be asked to sign in to BloomieVacation and allow access. Tokens below are for Claude Code and
              other tools.
            </p>
          </div>
          <CopyBlock label="Connector URL" value={endpoint} />
        </div>
      ) : null}

      <div className="space-y-2">
        <div>
          <p className="text-sm font-medium">Connected apps</p>
          <p className="text-xs text-muted-foreground">
            Connectors you signed in to. Disconnecting signs that app out of BloomieVacation right away.
          </p>
        </div>
        {appsLoading ? (
          <div className="h-14 animate-pulse rounded-md bg-muted" />
        ) : appsError ? (
          <p className="text-sm text-destructive">{appsError}</p>
        ) : apps.length === 0 ? (
          <p className="text-sm text-muted-foreground">No connected apps.</p>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {apps.map((app) => {
              const host = appHost(app);
              return (
                <li key={app.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
                  <div className="min-w-0">
                    <p className="truncate font-medium">
                      {appName(app)}
                      {host ? <span className="font-normal text-muted-foreground"> · {host}</span> : null}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Connected {formatDate(new Date(app.created_at))} ·{' '}
                      {app.last_used_at ? `Last used ${formatDate(new Date(app.last_used_at))}` : 'Not used yet'}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    loading={isPending(`disconnect:${app.id}`)}
                    disabled={busy && !isPending(`disconnect:${app.id}`)}
                    onClick={() => disconnectApp(app)}
                  >
                    Disconnect
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {created ? (
        <div className="space-y-4 rounded-lg border border-primary/40 bg-primary/5 p-4">
          <div>
            <p className="font-medium">Your new token “{created.name}”</p>
            <p className="text-sm text-muted-foreground">
              Copy it now. For your security it is not stored and won&apos;t be shown again. Treat it like a
              password: anyone with it can act as you in BloomieVacation.
            </p>
          </div>
          <CopyBlock label="Token" value={created.token} />
          {endpoint ? (
            <>
              <CopyBlock label="Claude Code: run in a terminal" value={claudeCodeCommand(endpoint, created.token)} />
              <CopyBlock
                label="Claude Desktop: add to claude_desktop_config.json, then restart Claude (needs Node.js 18+)"
                value={claudeDesktopConfig(endpoint, created.token)}
              />
            </>
          ) : null}
          <Button type="button" size="sm" variant="outline" onClick={() => setCreated(null)}>
            I copied it
          </Button>
        </div>
      ) : null}

      <form onSubmit={createToken} className="grid gap-3 sm:grid-cols-[1fr_140px_auto] sm:items-end">
        <div className="space-y-2">
          <Label htmlFor="mcp-token-name">Token name</Label>
          <Input
            id="mcp-token-name"
            value={name}
            maxLength={80}
            placeholder="e.g. Claude on my laptop"
            onChange={(event) => setName(event.target.value)}
            disabled={busy}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="mcp-token-expiry">Expires</Label>
          <select
            id="mcp-token-expiry"
            value={expiry}
            onChange={(event) => setExpiry(event.target.value)}
            disabled={busy}
            className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
          >
            {EXPIRY_CHOICES.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" loading={isPending('create')} disabled={!name.trim() || busy}>
          {isPending('create') ? null : <KeyRound />}
          Create token
        </Button>
      </form>

      <div className="space-y-2">
        <p className="text-sm font-medium">Active tokens</p>
        {isLoading ? (
          <div className="space-y-2">
            {Array.from({ length: 2 }).map((_, index) => (
              <div key={index} className="h-14 animate-pulse rounded-md bg-muted" />
            ))}
          </div>
        ) : loadError ? (
          <p className="text-sm text-destructive">{loadError}</p>
        ) : tokens.length === 0 ? (
          <p className="text-sm text-muted-foreground">No active tokens.</p>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {tokens.map((token) => (
              <li key={token.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
                <div className="min-w-0">
                  <p className="truncate font-medium">{token.name}</p>
                  <p className="text-xs text-muted-foreground">
                    <span className="font-mono">{token.token_prefix}…</span> · Created {formatDate(new Date(token.created_at))} ·{' '}
                    {token.last_used_at ? `Last used ${formatDate(new Date(token.last_used_at))}` : 'Never used'} ·{' '}
                    {token.expires_at ? `Expires ${formatDate(new Date(token.expires_at))}` : 'Never expires'}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  loading={isPending(`revoke:${token.id}`)}
                  disabled={busy && !isPending(`revoke:${token.id}`)}
                  onClick={() => revokeToken(token)}
                >
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
