/**
 * MCP Apps widgets (extension "io.modelcontextprotocol/ui", spec 2026-01-26).
 *
 * A tool that has a widget advertises `_meta.ui.resourceUri` → a `ui://` HTML resource. Hosts
 * that support MCP Apps (Claude Desktop, claude.ai, VS Code Copilot, …) fetch that resource,
 * render it in a sandboxed iframe and push the tool result to it over postMessage; the widget
 * draws from `structuredContent`. Hosts without MCP Apps (Claude Code, a terminal) ignore the
 * metadata and the model keeps reading the JSON text in `content`, exactly as before.
 *
 * Pure module (no Next / Supabase imports) so it can be unit tested. The widget pages are
 * self-contained: inline CSS + JS, no network access (the default MCP Apps CSP blocks it).
 */
import { endOfWeek, format, startOfWeek } from 'date-fns';
import { projectPath } from '@/lib/projects/paths';

export const MCP_APPS_EXTENSION = 'io.modelcontextprotocol/ui';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

export type WidgetKind = 'leave-balance' | 'team-calendar' | 'leave-requests';

const WIDGET_INFO: Record<WidgetKind, { title: string; description: string }> = {
  'leave-balance': {
    title: 'Leave balance',
    description: 'Annual leave per fund, sick leave and religious holidays at a glance.',
  },
  'team-calendar': {
    title: 'Who is away',
    description: 'Timeline of who on the team is on leave in a period.',
  },
  'leave-requests': {
    title: 'Leave requests',
    description: 'Your leave requests, or the ones waiting for your approval.',
  },
};

/** Tools that render a widget, and which one. Tools not listed stay text-only. */
export const WIDGET_FOR_TOOL: Readonly<Record<string, WidgetKind>> = {
  get_leave_balance: 'leave-balance',
  get_team_on_leave: 'team-calendar',
  get_team_on_leave_today: 'team-calendar',
  get_team_on_leave_this_week: 'team-calendar',
  list_my_requests: 'leave-requests',
  list_pending_team_requests: 'leave-requests',
};

export function widgetUri(kind: WidgetKind) {
  return `ui://bloomievacation/${kind}.html`;
}

const WIDGET_KINDS = Object.keys(WIDGET_INFO) as WidgetKind[];

/** `_meta` for a tool definition, or undefined when the tool has no widget. */
export function toolUiMeta(toolName: string): Record<string, unknown> | undefined {
  const kind = WIDGET_FOR_TOOL[toolName];
  if (!kind) return undefined;
  const resourceUri = widgetUri(kind);
  // `ui/resourceUri` is the pre-GA flat key; older hosts still read it.
  return { ui: { resourceUri }, 'ui/resourceUri': resourceUri };
}

const RESOURCE_UI_META = { ui: { prefersBorder: true } };

export function listWidgetResources() {
  return WIDGET_KINDS.map((kind) => ({
    uri: widgetUri(kind),
    name: kind,
    title: WIDGET_INFO[kind].title,
    description: WIDGET_INFO[kind].description,
    mimeType: MCP_APP_MIME_TYPE,
    _meta: RESOURCE_UI_META,
  }));
}

export function readWidgetResource(uri: string) {
  const kind = WIDGET_KINDS.find((candidate) => widgetUri(candidate) === uri);
  if (!kind) return null;
  return {
    uri,
    mimeType: MCP_APP_MIME_TYPE,
    text: widgetHtml(kind),
    _meta: RESOURCE_UI_META,
  };
}

// ---------------------------------------------------------------------------
// structuredContent: the data each widget renders (the model reads `content`)
// ---------------------------------------------------------------------------

type Options = { appUrl?: string | null; now?: Date };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function appLink(appUrl: string | null | undefined, path: string) {
  return appUrl ? `${appUrl.replace(/\/+$/, '')}${path}` : null;
}

function requestLink(appUrl: string | null | undefined, slug: unknown, id: unknown) {
  if (typeof slug !== 'string' || !slug || typeof id !== 'string' || !id) return null;
  return appLink(appUrl, projectPath(slug, 'requests', id));
}

/**
 * The `structuredContent` for a widget tool's successful result, or undefined when the tool
 * has no widget or the result isn't in the expected shape (the widget then isn't fed).
 */
export function widgetStructuredContent(
  toolName: string,
  args: Record<string, unknown>,
  result: unknown,
  options: Options = {}
): Record<string, unknown> | undefined {
  const kind = WIDGET_FOR_TOOL[toolName];
  if (!kind) return undefined;
  const now = options.now ?? new Date();
  const appUrl = options.appUrl ?? null;
  const record = asRecord(result);

  if (kind === 'leave-balance') {
    const balance = asRecord(record?.balance);
    if (!balance) return undefined;
    return { kind, balance, appUrl: appLink(appUrl, '/dashboard') };
  }

  if (kind === 'team-calendar') {
    const entries = record?.entries;
    if (!Array.isArray(entries)) return undefined;
    const today = format(now, 'yyyy-MM-dd');
    let period: { from: string; to: string };
    if (toolName === 'get_team_on_leave') {
      period = { from: String(args.startDate), to: String(args.endDate) };
    } else if (toolName === 'get_team_on_leave_this_week') {
      period = {
        from: format(startOfWeek(now, { weekStartsOn: 1 }), 'yyyy-MM-dd'),
        to: format(endOfWeek(now, { weekStartsOn: 1 }), 'yyyy-MM-dd'),
      };
    } else {
      period = { from: today, to: today };
    }
    return {
      kind,
      period,
      entries,
      includePending: args.includePending === true,
      appUrl: appLink(appUrl, '/dashboard'),
    };
  }

  // leave-requests
  if (toolName === 'list_pending_team_requests') {
    const rows = record?.requests;
    if (!Array.isArray(rows)) return undefined;
    return {
      kind,
      mode: 'review',
      requests: rows.map((row) => {
        const r = asRecord(row) ?? {};
        return {
          id: r.requestId,
          type: r.type,
          status: 'pending',
          startDate: r.startDate,
          endDate: r.endDate,
          workingDays: r.workingDays ?? null,
          projectName: r.projectName,
          employeeName: r.employeeName,
          url: requestLink(appUrl, r.projectSlug, r.requestId),
        };
      }),
      appUrl: appLink(appUrl, '/dashboard'),
    };
  }

  const rows = Array.isArray(result) ? result : record?.requests;
  if (!Array.isArray(rows)) return undefined;
  return {
    kind,
    mode: 'mine',
    requests: rows.map((row) => {
      const r = asRecord(row) ?? {};
      return {
        id: r.id,
        type: r.type,
        status: r.status,
        startDate: r.startDate,
        endDate: r.endDate,
        workingDays: r.workingDays ?? null,
        projectName: r.projectName,
        url: requestLink(appUrl, r.projectSlug, r.id),
      };
    }),
    appUrl: appLink(appUrl, '/dashboard'),
  };
}

// ---------------------------------------------------------------------------
// Widget pages
// ---------------------------------------------------------------------------

export function widgetHtml(kind: WidgetKind) {
  return [
    '<!DOCTYPE html>',
    `<html lang="en" data-kind="${kind}">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>BloomieVacation · ${WIDGET_INFO[kind].title}</title>`,
    `<style>${WIDGET_CSS}</style>`,
    '</head>',
    '<body>',
    '<main id="app" aria-live="polite"><div class="skeleton"><span></span><span></span><span></span></div></main>',
    `<script>${WIDGET_JS}</script>`,
    '</body>',
    '</html>',
  ].join('\n');
}

const WIDGET_CSS = String.raw`
:root {
  --bv-bg: var(--color-background-primary, #ffffff);
  --bv-surface: var(--color-background-secondary, #faf7f4);
  --bv-text: var(--color-text-primary, #1f1a17);
  --bv-muted: var(--color-text-secondary, #6f655e);
  --bv-border: var(--color-border-primary, #ebe4de);
  --bv-track: #f1ebe6;
  --bv-rose: hsl(340 75% 47%);
  --bv-rose-soft: hsl(340 60% 95%);
  --bv-green: #059669;
  --bv-green-soft: #d1fae5;
  --bv-amber: #d97706;
  --bv-amber-soft: #fef3c7;
  --bv-red: #dc2626;
  --bv-red-soft: #fee2e2;
  --bv-gray-soft: #ece7e3;
  --bv-weekend: rgba(120, 100, 90, 0.06);
  --bv-font: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, Helvetica, Arial, sans-serif);
  --bv-display: Georgia, "Iowan Old Style", "Times New Roman", serif;
  color-scheme: light;
}
[data-theme="dark"] {
  --bv-bg: var(--color-background-primary, #1c1715);
  --bv-surface: var(--color-background-secondary, #241e1b);
  --bv-text: var(--color-text-primary, #f4eee8);
  --bv-muted: var(--color-text-secondary, #b3a89f);
  --bv-border: var(--color-border-primary, #3b322d);
  --bv-track: #342b27;
  --bv-rose: hsl(340 70% 62%);
  --bv-rose-soft: hsl(340 30% 22%);
  --bv-green: #34d399;
  --bv-green-soft: rgba(52, 211, 153, 0.16);
  --bv-amber: #fbbf24;
  --bv-amber-soft: rgba(251, 191, 36, 0.16);
  --bv-red: #f87171;
  --bv-red-soft: rgba(248, 113, 113, 0.16);
  --bv-gray-soft: #3a322e;
  --bv-weekend: rgba(255, 255, 255, 0.035);
  color-scheme: dark;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: transparent; }
body { font: 14px/1.45 var(--bv-font); color: var(--bv-text); -webkit-font-smoothing: antialiased; }
#app { padding: 16px; display: flex; flex-direction: column; gap: 12px; }
button { font: inherit; color: inherit; }

.head { display: flex; flex-direction: column; gap: 2px; }
.brand { display: flex; align-items: center; gap: 6px; font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--bv-muted); }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--bv-rose); box-shadow: 0 0 0 3px var(--bv-rose-soft); }
.title { font-family: var(--bv-display); font-size: 20px; font-weight: 500; letter-spacing: -0.01em; }
.sub { color: var(--bv-muted); font-size: 13px; }

.panel { background: var(--bv-surface); border: 1px solid var(--bv-border); border-radius: 14px; padding: 14px 16px; }
.row { display: flex; align-items: center; gap: 12px; }
.between { justify-content: space-between; }
.label { font-weight: 600; }
.muted { color: var(--bv-muted); }
.small { font-size: 12.5px; }
.grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; }

.big { text-align: right; line-height: 1.05; }
.num { font-family: var(--bv-display); font-size: 34px; font-weight: 500; letter-spacing: -0.02em; }
.unit { display: block; font-size: 12px; color: var(--bv-muted); }
.rose { color: var(--bv-rose); }

.track { position: relative; display: flex; height: 10px; border-radius: 999px; background: var(--bv-track); overflow: hidden; margin-top: 12px; }
.track.thin { height: 6px; margin-top: 6px; }
.seg { height: 100%; transition: width 0.6s cubic-bezier(.2,.8,.2,1); }
.seg.used { background: var(--bv-rose); }
.seg.pending { background: var(--bv-rose); opacity: 0.45; background-image: repeating-linear-gradient(45deg, rgba(255,255,255,.6) 0 3px, transparent 3px 7px); }
.legend-inline { display: flex; gap: 14px; flex-wrap: wrap; margin-top: 8px; font-size: 12px; color: var(--bv-muted); }
.swatch { display: inline-block; width: 9px; height: 9px; border-radius: 3px; margin-right: 5px; vertical-align: -1px; }

.funds { margin-top: 14px; display: flex; flex-direction: column; gap: 10px; border-top: 1px dashed var(--bv-border); padding-top: 12px; }
.fund-top { display: flex; justify-content: space-between; gap: 8px; font-size: 13px; }
.fund-name { font-weight: 600; }
.expired { margin-top: 10px; font-size: 12px; color: var(--bv-muted); }

.ring-panel { display: flex; align-items: center; gap: 14px; }
.ring-track { stroke: var(--bv-track); }
.ring-fill { transition: stroke-dasharray 0.6s ease; }
.ring-fill.green { stroke: var(--bv-green); }
.ring-fill.amber { stroke: var(--bv-amber); }
.ring-num { font-family: var(--bv-display); font-size: 18px; fill: var(--bv-text); }

.annual-c { background: var(--bv-rose); }
.sick-c { background: var(--bv-green); }
.religious-c { background: var(--bv-amber); }

/* team timeline */
.tl { display: flex; flex-direction: column; }
.tl-row { display: flex; align-items: center; min-height: 34px; }
.tl-row + .tl-row { border-top: 1px solid var(--bv-border); }
.tl-head { min-height: 30px; border-bottom: 1px solid var(--bv-border); }
.tl-head + .tl-row { border-top: 0; }
.tl-name { flex: 0 0 clamp(112px, 30%, 184px); display: flex; align-items: center; gap: 8px; padding-right: 10px; min-width: 0; font-size: 13px; }
.tl-name span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tl-track { position: relative; flex: 1; align-self: stretch; min-height: 30px; }
.tl-day { position: absolute; top: 0; bottom: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; font-size: 10px; color: var(--bv-muted); line-height: 1.15; }
.tl-day b { font-size: 11px; font-weight: 600; color: var(--bv-text); }
.tl-day.today b { color: var(--bv-rose); }
.tl-tick { position: absolute; top: 6px; font-size: 11px; color: var(--bv-muted); white-space: nowrap; padding-left: 4px; border-left: 1px solid var(--bv-border); }
.we { position: absolute; top: 0; bottom: 0; background: var(--bv-weekend); }
.today-line { position: absolute; top: 0; bottom: 0; width: 2px; margin-left: -1px; background: var(--bv-rose); opacity: 0.55; border-radius: 2px; }
.bar { position: absolute; top: 50%; height: 20px; margin-top: -10px; border-radius: 6px; color: #fff; font-size: 11px; font-weight: 600; line-height: 20px; padding: 0 6px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; box-shadow: 0 1px 2px rgba(0,0,0,.08); }
.bar.annual { background: var(--bv-rose); }
.bar.sick { background: var(--bv-green); }
.bar.religious { background: var(--bv-amber); }
.bar.clip-l { border-top-left-radius: 0; border-bottom-left-radius: 0; }
.bar.clip-r { border-top-right-radius: 0; border-bottom-right-radius: 0; }
.bar.pending { opacity: 0.6; background-image: repeating-linear-gradient(45deg, rgba(255,255,255,.45) 0 4px, transparent 4px 8px); }
.avatar { flex: 0 0 24px; width: 24px; height: 24px; border-radius: 50%; display: grid; place-items: center; font-size: 10px; font-weight: 700; color: var(--bv-rose); background: var(--bv-rose-soft); }

.people { display: flex; flex-direction: column; gap: 8px; }
.person { display: flex; align-items: center; gap: 10px; }
.chip { display: inline-flex; align-items: center; gap: 5px; border-radius: 999px; padding: 2px 9px; font-size: 12px; font-weight: 600; white-space: nowrap; }
.chip.annual { background: var(--bv-rose-soft); color: var(--bv-rose); }
.chip.sick { background: var(--bv-green-soft); color: var(--bv-green); }
.chip.religious { background: var(--bv-amber-soft); color: var(--bv-amber); }
.chip.approved { background: var(--bv-green-soft); color: var(--bv-green); }
.chip.pending { background: var(--bv-amber-soft); color: var(--bv-amber); }
.chip.rejected { background: var(--bv-red-soft); color: var(--bv-red); }
.chip.cancelled { background: var(--bv-gray-soft); color: var(--bv-muted); }

.empty { display: flex; align-items: center; gap: 12px; }
.empty-icon { width: 36px; height: 36px; border-radius: 50%; display: grid; place-items: center; background: var(--bv-green-soft); color: var(--bv-green); font-size: 18px; font-weight: 700; }

/* requests */
.reqs { display: flex; flex-direction: column; gap: 8px; }
.req { display: flex; align-items: center; gap: 12px; width: 100%; text-align: left; background: var(--bv-surface); border: 1px solid var(--bv-border); border-radius: 12px; padding: 10px 12px; }
button.req { cursor: pointer; transition: border-color .15s ease, transform .15s ease; }
button.req:hover { border-color: var(--bv-rose); }
button.req:active { transform: scale(0.995); }
.datebox { flex: 0 0 46px; height: 46px; border-radius: 10px; display: flex; flex-direction: column; align-items: center; justify-content: center; line-height: 1; }
.datebox .d { font-family: var(--bv-display); font-size: 19px; }
.datebox .m { font-size: 10px; text-transform: uppercase; letter-spacing: .05em; margin-top: 3px; }
.datebox.annual { background: var(--bv-rose-soft); color: var(--bv-rose); }
.datebox.sick { background: var(--bv-green-soft); color: var(--bv-green); }
.datebox.religious { background: var(--bv-amber-soft); color: var(--bv-amber); }
.req-main { flex: 1; min-width: 0; }
.req-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.req-sub { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.footer { display: flex; justify-content: flex-end; }
.link { background: none; border: 0; padding: 2px 0; color: var(--bv-rose); font-weight: 600; font-size: 13px; cursor: pointer; }
.link:hover { text-decoration: underline; }
.error { border-color: var(--bv-red-soft); color: var(--bv-red); }

.skeleton { display: flex; flex-direction: column; gap: 10px; }
.skeleton span { display: block; height: 14px; border-radius: 7px; background: linear-gradient(90deg, var(--bv-track), var(--bv-surface), var(--bv-track)); background-size: 200% 100%; animation: shimmer 1.2s infinite linear; }
.skeleton span:nth-child(1) { width: 40%; height: 18px; }
.skeleton span:nth-child(2) { width: 100%; height: 56px; border-radius: 12px; }
.skeleton span:nth-child(3) { width: 70%; }
@keyframes shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
@media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
`;

// Plain ES2017 inside String.raw: no backticks, no template placeholders, no backslash escapes.
const WIDGET_JS = String.raw`
(function () {
  'use strict';
  var KIND = document.documentElement.getAttribute('data-kind');
  var root = document.getElementById('app');
  var lang = 'en';
  var lastData = null;
  var DAY = 86400000;

  var STR = {
    en: {
      balanceTitle: 'Leave balance', annual: 'Annual leave', sick: 'Sick leave', religious: 'Religious holidays',
      left: 'left', usedOf: '{used} of {total} days used', pendingN: '{n} waiting for approval',
      leftOf: '{left} of {total} left', usedN: '{n} used', until: 'bookable until {date}', openEnded: 'no end date',
      expired: 'Expired: {list}', unusedN: '{n} unused', noAnnual: 'No annual leave set up yet.',
      used: 'Used', pending: 'Pending', remaining: 'Left',
      whoAway: 'Who is away', today: 'Today', awayN: '{n} away', everyoneIn: 'Everyone is in.',
      everyoneInSub: 'Nobody has leave in this period.', backOn: 'back {date}', untilDate: 'until {date}',
      myRequests: 'My leave requests', toReview: 'Waiting for your approval', noRequests: 'No leave requests here.', nothingToReview: 'Nothing is waiting for your approval.',
      approved: 'Approved', rejected: 'Rejected', cancelled: 'Cancelled',
      open: 'Open BloomieVacation', noData: 'Nothing to show.', loadFailed: 'Could not load this view.'
    },
    bs: {
      balanceTitle: 'Stanje odsustva', annual: 'Godišnji odmor', sick: 'Bolovanje', religious: 'Vjerski praznici',
      left: 'preostalo', usedOf: 'iskorišteno {used} od {total} dana', pendingN: '{n} čeka odobrenje',
      leftOf: 'preostalo {left} od {total}', usedN: 'iskorišteno {n}', until: 'koristi do {date}', openEnded: 'bez roka',
      expired: 'Isteklo: {list}', unusedN: '{n} neiskorišteno', noAnnual: 'Godišnji još nije podešen.',
      used: 'Iskorišteno', pending: 'Na čekanju', remaining: 'Preostalo',
      whoAway: 'Ko je odsutan', today: 'Danas', awayN: 'odsutnih: {n}', everyoneIn: 'Svi su na poslu.',
      everyoneInSub: 'Niko nema odsustvo u ovom periodu.', backOn: 'vraća se {date}', untilDate: 'do {date}',
      myRequests: 'Moji zahtjevi', toReview: 'Čekaju tvoje odobrenje', noRequests: 'Nema zahtjeva.', nothingToReview: 'Ništa ne čeka tvoje odobrenje.',
      approved: 'Odobreno', rejected: 'Odbijeno', cancelled: 'Otkazano',
      open: 'Otvori BloomieVacation', noData: 'Nema podataka.', loadFailed: 'Prikaz se nije mogao učitati.'
    }
  };
  function t(key, vars) {
    var text = (STR[lang] && STR[lang][key]) || STR.en[key] || key;
    if (vars) Object.keys(vars).forEach(function (k) { text = text.split('{' + k + '}').join(String(vars[k])); });
    return text;
  }
  function setLang(locale) { lang = /^(bs|hr|sr|sh|cnr)/i.test(String(locale || '')) ? 'bs' : 'en'; document.documentElement.lang = lang; }

  function h(tag, attrs, children) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    });
    (children || []).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      el.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
    });
    return el;
  }
  function svg(tag, attrs) {
    var el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, String(attrs[k])); });
    return el;
  }

  function num(n) { n = Number(n) || 0; return Math.round(n * 10) / 10; }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function parseDay(iso) { var p = String(iso).split('-'); return Date.UTC(+p[0], +p[1] - 1, +p[2]); }
  function isoOf(ms) { var d = new Date(ms); return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()); }
  function todayIso() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  // Own month/weekday names: Intl data for bs/hr/sr is missing in some webviews ("2026 M12 31").
  var NAMES = {
    en: {
      months: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
      monthsShort: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
      days: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
      daysShort: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    },
    bs: {
      months: ['januar', 'februar', 'mart', 'april', 'maj', 'juni', 'juli', 'august', 'septembar', 'oktobar', 'novembar', 'decembar'],
      monthsShort: ['jan', 'feb', 'mar', 'apr', 'maj', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'],
      days: ['nedjelja', 'ponedjeljak', 'utorak', 'srijeda', 'četvrtak', 'petak', 'subota'],
      daysShort: ['ned', 'pon', 'uto', 'sri', 'čet', 'pet', 'sub']
    }
  };
  function parts(iso) { var d = new Date(parseDay(iso)); return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), w: d.getUTCDay() }; }
  function names() { return NAMES[lang] || NAMES.en; }
  function dayNum(iso) { return String(parts(iso).d); }
  function monthShort(iso) { return names().monthsShort[parts(iso).m]; }
  function weekdayShort(iso) { return names().daysShort[parts(iso).w]; }
  function fmtDay(iso) {
    var p = parts(iso);
    return lang === 'bs' ? p.d + '. ' + names().monthsShort[p.m] : p.d + ' ' + names().monthsShort[p.m];
  }
  function fmtLong(iso) {
    var p = parts(iso);
    return lang === 'bs' ? p.d + '. ' + names().monthsShort[p.m] + ' ' + p.y + '.' : p.d + ' ' + names().monthsShort[p.m] + ' ' + p.y;
  }
  function fmtWeekdayLong(iso) {
    var p = parts(iso);
    return lang === 'bs'
      ? names().days[p.w] + ', ' + p.d + '. ' + names().months[p.m]
      : names().days[p.w] + ', ' + p.d + ' ' + names().months[p.m];
  }
  function fmtMonthYear(iso) { var p = parts(iso); return names().monthsShort[p.m] + ' ' + String(p.y).slice(2); }
  function fmtRange(a, b) { return a === b ? fmtDay(a) : fmtDay(a) + ' – ' + fmtDay(b); }
  function isWeekend(ms) { var d = new Date(ms).getUTCDay(); return d === 0 || d === 6; }
  function daysWord(n) {
    if (lang === 'bs') return (n % 10 === 1 && n % 100 !== 11) ? 'dan' : 'dana';
    return n === 1 ? 'day' : 'days';
  }
  function workDays(n) {
    if (n === null || n === undefined) return '';
    n = num(n);
    if (lang === 'bs') {
      if (n % 1 !== 0) return n + ' radnih dana';
      if (n % 10 === 1 && n % 100 !== 11) return n + ' radni dan';
      if (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20)) return n + ' radna dana';
      return n + ' radnih dana';
    }
    return n + (n === 1 ? ' working day' : ' working days');
  }
  function typeLabel(type) { return t(type === 'sick' || type === 'religious' ? type : 'annual'); }
  function typeClass(type) { return type === 'sick' || type === 'religious' ? type : 'annual'; }
  function initials(name) {
    var parts = String(name || '?').trim().split(/ +/);
    return ((parts[0] || '?').charAt(0) + (parts.length > 1 ? parts[parts.length - 1].charAt(0) : '')).toUpperCase();
  }

  // ---- host bridge (MCP Apps, JSON-RPC over postMessage) ----
  var nextId = 1;
  var pending = {};
  function post(message) { window.parent.postMessage(message, '*'); }
  function request(method, params) {
    var id = nextId++;
    post({ jsonrpc: '2.0', id: id, method: method, params: params });
    return new Promise(function (resolve, reject) {
      pending[id] = { resolve: resolve, reject: reject };
      setTimeout(function () { if (pending[id]) { delete pending[id]; reject(new Error('timeout')); } }, 15000);
    });
  }
  function notify(method, params) {
    var message = { jsonrpc: '2.0', method: method };
    if (params) message.params = params;
    post(message);
  }
  function openLink(url) { if (url) request('ui/open-link', { url: url }).catch(function () {}); }

  function applyContext(ctx) {
    if (!ctx) return;
    if (ctx.theme === 'dark' || ctx.theme === 'light') document.documentElement.setAttribute('data-theme', ctx.theme);
    var vars = ctx.styles && ctx.styles.variables;
    if (vars) Object.keys(vars).forEach(function (k) {
      if (k.slice(0, 2) === '--' && vars[k] !== null && vars[k] !== undefined) document.documentElement.style.setProperty(k, String(vars[k]));
    });
    if (ctx.locale) setLang(ctx.locale);
    if (lastData) render(lastData);
  }

  function textOf(result) {
    var c = result && result.content;
    if (Array.isArray(c)) for (var i = 0; i < c.length; i++) if (c[i] && c[i].type === 'text') return c[i].text;
    return '';
  }

  function onToolResult(result) {
    if (!result) return;
    if (result.isError) { renderMessage(textOf(result) || t('loadFailed'), true); return; }
    var sc = result.structuredContent;
    if (!sc || sc.kind !== KIND) { renderMessage(t('noData'), false); return; }
    lastData = sc;
    render(sc);
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var m = event.data;
    if (!m || m.jsonrpc !== '2.0') return;
    if (m.method === undefined && m.id !== undefined && pending[m.id]) {
      var p = pending[m.id];
      delete pending[m.id];
      if (m.error) p.reject(m.error); else p.resolve(m.result);
      return;
    }
    if (m.method === 'ui/notifications/tool-result') onToolResult(m.params);
    else if (m.method === 'ui/notifications/host-context-changed') applyContext(m.params);
    else if (m.method === 'ui/notifications/tool-cancelled') renderMessage(t('noData'), false);
    else if (m.method === 'ui/resource-teardown' && m.id !== undefined) post({ jsonrpc: '2.0', id: m.id, result: {} });
    else if (m.method && m.id !== undefined) post({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
  });

  var lastHeight = 0;
  function reportSize() {
    var height = Math.ceil(document.documentElement.getBoundingClientRect().height);
    if (height && height !== lastHeight) { lastHeight = height; notify('ui/notifications/size-changed', { height: height }); }
  }
  if (window.ResizeObserver) new ResizeObserver(reportSize).observe(document.documentElement);

  // ---- rendering ----
  function header(title, sub) {
    return h('div', { class: 'head' }, [
      h('div', { class: 'brand' }, [h('span', { class: 'dot' }), 'BloomieVacation']),
      h('div', { class: 'title', text: title }),
      sub ? h('div', { class: 'sub', text: sub }) : null
    ]);
  }
  function footer(url) {
    if (!url) return null;
    return h('div', { class: 'footer' }, [h('button', { class: 'link', type: 'button', onclick: function () { openLink(url); } }, [t('open') + ' ↗'])]);
  }
  function mount(nodes) {
    root.textContent = '';
    nodes.forEach(function (n) { if (n) root.appendChild(n); });
    requestAnimationFrame(function () { fitBarLabels(); reportSize(); });
  }
  // Full range if it fits, else the short date, else nothing (the tooltip keeps the details).
  function fitBarLabels() {
    var bars = root.querySelectorAll('.bar[data-full]');
    for (var i = 0; i < bars.length; i++) {
      var bar = bars[i];
      var options = [bar.getAttribute('data-full'), bar.getAttribute('data-short'), ''];
      for (var j = 0; j < options.length; j++) {
        bar.textContent = options[j];
        if (bar.scrollWidth <= bar.clientWidth + 1) break;
      }
    }
  }
  var resizeQueued = false;
  window.addEventListener('resize', function () {
    if (resizeQueued) return;
    resizeQueued = true;
    requestAnimationFrame(function () { resizeQueued = false; fitBarLabels(); });
  });
  function renderMessage(text, isError) {
    mount([h('div', { class: 'panel' + (isError ? ' error' : '') }, [text])]);
  }
  function render(sc) {
    try {
      if (KIND === 'leave-balance') mount(renderBalance(sc));
      else if (KIND === 'team-calendar') mount(renderTeam(sc));
      else mount(renderRequests(sc));
    } catch (e) {
      renderMessage(t('loadFailed'), true);
    }
  }

  function bar(parts, total, thin) {
    var track = h('div', { class: 'track' + (thin ? ' thin' : ''), role: 'img' });
    parts.forEach(function (part) {
      if (!(part.value > 0) || !(total > 0)) return;
      var width = Math.min(100, (part.value / total) * 100);
      track.appendChild(h('div', { class: 'seg ' + part.cls, style: 'width:' + width + '%', title: part.title }));
    });
    return track;
  }

  function ring(label, used, total, color) {
    used = num(used); total = num(total);
    var left = Math.max(0, num(total - used));
    var r = 26, c = 2 * Math.PI * r;
    var pct = total > 0 ? Math.min(1, used / total) : 0;
    var s = svg('svg', { viewBox: '0 0 64 64', width: 64, height: 64, 'aria-hidden': 'true' });
    s.appendChild(svg('circle', { cx: 32, cy: 32, r: r, fill: 'none', 'stroke-width': 7, class: 'ring-track' }));
    if (pct > 0) s.appendChild(svg('circle', { cx: 32, cy: 32, r: r, fill: 'none', 'stroke-width': 7, 'stroke-linecap': 'round', class: 'ring-fill ' + color, 'stroke-dasharray': (c * pct).toFixed(2) + ' ' + c.toFixed(2), transform: 'rotate(-90 32 32)' }));
    var text = svg('text', { x: 32, y: 38, 'text-anchor': 'middle', class: 'ring-num' });
    text.textContent = String(left);
    s.appendChild(text);
    return h('section', { class: 'panel ring-panel' }, [s, h('div', {}, [
      h('div', { class: 'label', text: label }),
      h('div', { class: 'small', text: t('leftOf', { left: left, total: total }) }),
      h('div', { class: 'small muted', text: t('usedN', { n: used }) })
    ])]);
  }

  function renderBalance(sc) {
    var b = sc.balance || {};
    var funds = Array.isArray(b.annualFunds) ? b.annualFunds : [];
    var open = funds.filter(function (f) { return !f.expired; });
    var expired = funds.filter(function (f) { return f.expired; });
    var total = num(b.annualTotal), used = num(b.annualUsed), pend = num(b.annualPending), left = num(b.annualRemaining);

    var annualChildren;
    if (total <= 0 && !open.length) {
      annualChildren = [h('div', { class: 'label', text: t('annual') }), h('div', { class: 'muted small', text: t('noAnnual') })];
    } else {
      annualChildren = [
        h('div', { class: 'row between' }, [
          h('div', {}, [
            h('div', { class: 'label', text: t('annual') }),
            h('div', { class: 'muted small', text: t('usedOf', { used: used, total: total }) }),
            pend > 0 ? h('div', { class: 'small', text: t('pendingN', { n: pend }) }) : null
          ]),
          h('div', { class: 'big' }, [h('span', { class: 'num rose', text: String(left) }), h('span', { class: 'unit', text: daysWord(left) + ' ' + t('left') })])
        ]),
        bar([
          { value: used, cls: 'used', title: t('used') + ': ' + used },
          { value: pend, cls: 'pending', title: t('pending') + ': ' + pend }
        ], total),
        h('div', { class: 'legend-inline' }, [
          h('span', {}, [h('i', { class: 'swatch annual-c' }), t('used') + ' ' + used]),
          pend > 0 ? h('span', {}, [h('i', { class: 'swatch annual-c', style: 'opacity:.45' }), t('pending') + ' ' + pend]) : null,
          h('span', {}, [h('i', { class: 'swatch', style: 'background:var(--bv-track);box-shadow:inset 0 0 0 1px var(--bv-border)' }), t('remaining') + ' ' + left])
        ])
      ];
      if (open.length > 1 || (open.length === 1 && open[0].bookableUntil)) {
        annualChildren.push(h('div', { class: 'funds' }, open.map(function (f) {
          return h('div', {}, [
            h('div', { class: 'fund-top' }, [
              h('span', {}, [h('span', { class: 'fund-name', text: f.label }), h('span', { class: 'muted', text: ' · ' + (f.bookableUntil ? t('until', { date: fmtLong(f.bookableUntil) }) : t('openEnded')) })]),
              h('span', { class: 'muted', text: num(f.remaining) + ' / ' + num(f.total) })
            ]),
            bar([{ value: num(f.used), cls: 'used' }, { value: num(f.pending), cls: 'pending' }], num(f.total), true)
          ]);
        })));
      }
      if (expired.length) {
        annualChildren.push(h('div', { class: 'expired', text: t('expired', { list: expired.map(function (f) {
          return f.label + (num(f.remaining) > 0 ? ' (' + t('unusedN', { n: num(f.remaining) }) + ')' : '');
        }).join(', ') }) }));
      }
    }

    return [
      header(t('balanceTitle')),
      h('section', { class: 'panel' }, annualChildren),
      h('div', { class: 'grid2' }, [
        ring(t('sick'), b.sickUsed, b.sickTotal, 'green'),
        ring(t('religious'), b.religiousUsed, b.religiousTotal, 'amber')
      ]),
      footer(sc.appUrl)
    ];
  }

  function groupPeople(entries) {
    var byName = {};
    var order = [];
    entries.forEach(function (e) {
      var key = String(e.name || '?');
      if (!byName[key]) { byName[key] = []; order.push(key); }
      byName[key].push(e);
    });
    var people = order.map(function (name) {
      var list = byName[name].slice().sort(function (a, b) { return String(a.startDate).localeCompare(String(b.startDate)); });
      return { name: name, entries: list };
    });
    people.sort(function (a, b) {
      return String(a.entries[0].startDate).localeCompare(String(b.entries[0].startDate)) || a.name.localeCompare(b.name);
    });
    return people;
  }

  function renderTeam(sc) {
    var entries = Array.isArray(sc.entries) ? sc.entries : [];
    var from = sc.period && sc.period.from;
    var to = sc.period && sc.period.to;
    if (!from || !to) { from = to = todayIso(); }
    if (to < from) { var tmp = from; from = to; to = tmp; }
    var start = parseDay(from), end = parseDay(to);
    var days = Math.round((end - start) / DAY) + 1;
    var people = groupPeople(entries);
    var today = todayIso();
    var when = days === 1 ? ((from === today ? t('today') + ' · ' : '') + fmtWeekdayLong(from)) : fmtRange(from, to);
    var nodes = [header(t('whoAway'), when + ' · ' + t('awayN', { n: people.length }))];

    if (!people.length) {
      nodes.push(h('section', { class: 'panel empty' }, [
        h('div', { class: 'empty-icon', text: '✓' }),
        h('div', {}, [h('div', { class: 'label', text: t('everyoneIn') }), h('div', { class: 'muted small', text: t('everyoneInSub') })])
      ]));
      nodes.push(footer(sc.appUrl));
      return nodes;
    }

    if (days === 1) {
      nodes.push(h('section', { class: 'panel people' }, people.map(function (p) {
        return h('div', { class: 'person' }, [
          h('span', { class: 'avatar', text: initials(p.name) }),
          h('div', { class: 'req-main' }, [
            h('div', { class: 'label', text: p.name }),
            h('div', { class: 'small muted', text: p.entries.map(function (e) {
              var back = parseDay(e.endDate) + DAY;
              while (isWeekend(back)) back += DAY;
              back = isoOf(back);
              return fmtRange(e.startDate, e.endDate) + ' · ' + t('backOn', { date: fmtDay(back) });
            }).join(', ') })
          ]),
          h('span', {}, p.entries.slice(0, 1).map(function (e) {
            return h('span', { class: 'chip ' + typeClass(e.type) }, [typeLabel(e.type) + (e.status === 'pending' ? ' · ' + t('pending') : '')]);
          }))
        ]);
      })));
      nodes.push(legend(entries));
      nodes.push(footer(sc.appUrl));
      return nodes;
    }

    function pct(ms) { return ((ms - start) / DAY / days) * 100; }
    var dayWidth = 100 / days;
    var showWeekdays = days <= 14;
    var shadeWeekends = days <= 62;

    function backdrop(track, withLabels) {
      for (var i = 0; i < days; i++) {
        var ms = start + i * DAY;
        if (shadeWeekends && isWeekend(ms)) track.appendChild(h('div', { class: 'we', style: 'left:' + (i * dayWidth) + '%;width:' + dayWidth + '%' }));
      }
      if (withLabels) {
        if (days <= 31) {
          for (var j = 0; j < days; j++) {
            var dms = start + j * DAY;
            var iso = isoOf(dms);
            var show = days <= 14 || j === 0 || new Date(dms).getUTCDay() === 1;
            if (!show) continue;
            track.appendChild(h('div', { class: 'tl-day' + (iso === today ? ' today' : ''), style: 'left:' + (j * dayWidth) + '%;width:' + (days <= 14 ? dayWidth : dayWidth * 3) + '%' + (days <= 14 ? '' : ';align-items:flex-start') }, [
              showWeekdays ? weekdayShort(iso) : null,
              h('b', { text: days <= 14 ? dayNum(iso) : fmtDay(iso) })
            ]));
          }
        } else {
          for (var k = 0; k < days; k++) {
            var kms = start + k * DAY;
            if (k === 0 || new Date(kms).getUTCDate() === 1) {
              track.appendChild(h('div', { class: 'tl-tick', style: 'left:' + (k * dayWidth) + '%', text: fmtMonthYear(isoOf(kms)) }));
            }
          }
        }
      }
      if (today >= from && today <= to && !(withLabels && days <= 31)) {
        track.appendChild(h('div', { class: 'today-line', style: 'left:' + (pct(parseDay(today)) + dayWidth / 2) + '%' }));
      }
    }

    var headTrack = h('div', { class: 'tl-track' });
    backdrop(headTrack, true);
    var rows = [h('div', { class: 'tl-row tl-head' }, [h('div', { class: 'tl-name' }), headTrack])];

    people.forEach(function (p) {
      var track = h('div', { class: 'tl-track' });
      backdrop(track, false);
      p.entries.forEach(function (e) {
        var s = Math.max(parseDay(e.startDate), start);
        var f = Math.min(parseDay(e.endDate), end);
        if (f < s) return;
        var spanDays = Math.round((f - s) / DAY) + 1;
        var clipStart = parseDay(e.startDate) < start;
        var clipEnd = parseDay(e.endDate) > end;
        var label = typeLabel(e.type) + ' · ' + fmtRange(e.startDate, e.endDate) + (e.status === 'pending' ? ' · ' + t('pending') : '');
        var full = clipStart && !clipEnd ? t('untilDate', { date: fmtDay(e.endDate) }) : fmtRange(e.startDate, e.endDate);
        var short = clipStart && !clipEnd ? fmtDay(e.endDate) : fmtDay(e.startDate);
        track.appendChild(h('div', {
          class: 'bar ' + typeClass(e.type) + (e.status === 'pending' ? ' pending' : '') + (clipStart ? ' clip-l' : '') + (clipEnd ? ' clip-r' : ''),
          style: 'left:calc(' + pct(s) + '% + 1px);width:calc(' + (spanDays * dayWidth) + '% - 2px)',
          title: label,
          'data-full': full,
          'data-short': short
        }, [full]));
      });
      rows.push(h('div', { class: 'tl-row' }, [
        h('div', { class: 'tl-name', title: p.name }, [h('span', { class: 'avatar', text: initials(p.name) }), h('span', { text: p.name })]),
        track
      ]));
    });

    nodes.push(h('section', { class: 'panel' }, [h('div', { class: 'tl' }, rows)]));
    nodes.push(legend(entries));
    nodes.push(footer(sc.appUrl));
    return nodes;
  }

  function legend(entries) {
    var seen = {};
    var hasPending = false;
    entries.forEach(function (e) { seen[typeClass(e.type)] = true; if (e.status === 'pending') hasPending = true; });
    var items = ['annual', 'sick', 'religious'].filter(function (k) { return seen[k]; }).map(function (k) {
      return h('span', {}, [h('i', { class: 'swatch ' + k + '-c' }), typeLabel(k)]);
    });
    if (hasPending) items.push(h('span', {}, [h('i', { class: 'swatch annual-c', style: 'opacity:.5' }), t('pending')]));
    return items.length ? h('div', { class: 'legend-inline' }, items) : null;
  }

  function statusChip(status) {
    var key = status === 'approved' || status === 'rejected' || status === 'cancelled' ? status : 'pending';
    return h('span', { class: 'chip ' + key, text: t(key) });
  }

  function renderRequests(sc) {
    var list = Array.isArray(sc.requests) ? sc.requests : [];
    var review = sc.mode === 'review';
    var nodes = [header(review ? t('toReview') : t('myRequests'))];
    if (!list.length) {
      nodes.push(h('section', { class: 'panel empty' }, [h('div', { class: 'empty-icon', text: '✓' }), h('div', { class: 'label', text: t(review ? 'nothingToReview' : 'noRequests') })]));
      nodes.push(footer(sc.appUrl));
      return nodes;
    }
    nodes.push(h('div', { class: 'reqs' }, list.map(function (r) {
      var title = review && r.employeeName ? r.employeeName + ' · ' + typeLabel(r.type) : typeLabel(r.type);
      var sub = [fmtRange(r.startDate, r.endDate), workDays(r.workingDays), r.projectName].filter(function (x) { return x; }).join(' · ');
      var children = [
        h('div', { class: 'datebox ' + typeClass(r.type) }, [
          h('div', { class: 'd', text: dayNum(r.startDate) }),
          h('div', { class: 'm', text: monthShort(r.startDate) })
        ]),
        h('div', { class: 'req-main' }, [h('div', { class: 'req-title', text: title }), h('div', { class: 'req-sub small muted', text: sub })]),
        statusChip(r.status)
      ];
      return r.url
        ? h('button', { class: 'req', type: 'button', title: t('open'), onclick: function () { openLink(r.url); } }, children)
        : h('div', { class: 'req' }, children);
    })));
    nodes.push(footer(sc.appUrl));
    return nodes;
  }

  // ---- start ----
  setLang(navigator.language);
  if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) document.documentElement.setAttribute('data-theme', 'dark');
  request('ui/initialize', {
    protocolVersion: '2026-01-26',
    appInfo: { name: 'bloomievacation-' + KIND, version: '1.0.0' },
    appCapabilities: { availableDisplayModes: ['inline'] }
  }).then(function (result) {
    applyContext(result && result.hostContext);
    notify('ui/notifications/initialized');
  }).catch(function () {
    notify('ui/notifications/initialized');
  });
})();
`;
