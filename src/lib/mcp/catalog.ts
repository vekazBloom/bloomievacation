/**
 * What the MCP server exposes: names, descriptions, input schemas, annotations and the minimum
 * role tier for each tool. Pure data (no Supabase / Next imports) so it can be unit tested.
 * The code that runs each tool lives in ./tools.ts.
 */
import { TOOL_DEFINITIONS } from '@/lib/bot/tools/definitions';
import type { ToolTier } from '@/lib/bot/user-context';
import { validateToolArgs, type ObjectSchema } from './validate-args';
import { toolUiMeta } from './widgets';

export type McpToolAnnotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type McpTool = {
  name: string;
  title?: string;
  description: string;
  inputSchema: ObjectSchema & { type: 'object' };
  annotations?: McpToolAnnotations;
  /** MCP Apps: `_meta.ui.resourceUri` points hosts that support it at the tool's widget. */
  _meta?: Record<string, unknown>;
};

export type McpToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  /** Data for the tool's widget (MCP Apps hosts don't add it to the model's context). */
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export type McpToolSpec = McpTool & { tier: ToolTier };

const ISO_DATE = '^\\d{4}-\\d{2}-\\d{2}$';
const DATE_ARGS = new Set(['startDate', 'endDate']);

/** English descriptions for the bot's read tools (the bot's own are short Bosnian prompts for GPT). */
const READ_TOOL_TEXT = {
  get_my_profile: {
    title: 'My profile',
    description: 'Your BloomieVacation profile: name, email, phone and whether you are a system admin.',
  },
  list_my_notifications: {
    title: 'My notifications',
    description: 'Your most recent in-app notifications, newest first.',
  },
  list_my_projects: {
    title: 'My projects',
    description:
      'Projects you belong to, with your role (employee, lead or admin) and each project id. ' +
      'Call this first: most other tools need a projectId.',
  },
  get_leave_balance: {
    title: 'My leave balance',
    description:
      'Your leave balance. Annual leave is counted per annual fund (annualFunds: total, used, pending, remaining, bookableUntil); the annual totals only include funds that have not expired. Sick and religious leave: total, used, remaining.',
  },
  list_my_requests: {
    title: 'My leave requests',
    description: 'Your recent leave requests with their ids, dates, working days and status.',
  },
  list_national_holidays: {
    title: 'National holidays',
    description: 'National (public) holidays. They are not counted as working days.',
  },
  list_religious_holidays: {
    title: 'Religious holiday pool',
    description: 'Religious holidays people can pick from, with ids (use them in set_religious_holidays).',
  },
  get_my_religious_selections: {
    title: 'My religious holidays',
    description: 'The religious holidays you picked for a given year.',
  },
  get_carry_over_decisions: {
    title: 'My carry-over decisions',
    description:
      'Your year-end decisions about unused annual days (transferred or lost), optionally for one project. ' +
      'remainingDays is the number recorded when the decision was saved.',
  },
  list_annual_fund_definitions: {
    title: 'Annual fund templates',
    description: 'Annual leave fund templates defined in the system.',
  },
  get_project_details: {
    title: 'Project details',
    description: 'A project: name, team overlap threshold and carry-over policy.',
  },
  get_project_members: {
    title: 'Project members',
    description: 'Members of a project and their roles.',
  },
  get_project_overview: {
    title: 'Project overview',
    description: 'Request counts by status and who is away this week, for one project.',
  },
  list_project_requests: {
    title: 'Project leave requests',
    description: 'Leave requests in a project, optionally filtered by status.',
  },
  get_team_on_leave: {
    title: 'Who is on leave (range)',
    description: 'Who in a project team is on leave between startDate and endDate (YYYY-MM-DD, inclusive).',
  },
  get_team_on_leave_today: {
    title: 'Who is on leave today',
    description: 'Who in a project team is on leave today.',
  },
  get_team_on_leave_this_week: {
    title: 'Who is on leave this week',
    description: 'Who in a project team is on leave this week.',
  },
  get_vacation_overlap: {
    title: 'Team overlap check',
    description:
      'Share of the team already on annual leave in a date range, compared with the project overlap threshold. ' +
      'Use it before planning or approving a vacation.',
  },
  list_pending_team_requests: {
    title: 'Requests waiting for me',
    description: 'Leave requests waiting for your review (project leads and admins).',
  },
  list_project_invitations: {
    title: 'Pending invitations',
    description: 'Pending invitations for a project (project admins).',
  },
  list_sent_invitations: {
    title: 'Invitations I sent',
    description: 'Invitations you have sent.',
  },
  search_users_for_invite: {
    title: 'Find users to add',
    description: 'Search existing users by name or email to add to a project (project admins).',
  },
  get_jira_config: {
    title: 'Jira configuration',
    description: 'Jira integration settings (system admins).',
  },
  list_jira_sprints: {
    title: 'Jira sprints',
    description: 'Jira sprints for the configured board (system admins).',
  },
  get_jira_sprint_analytics: {
    title: 'Jira sprint analytics',
    description: 'Analytics for one Jira sprint (system admins).',
  },
} satisfies Record<string, { title: string; description: string }>;

export type ReadToolName = keyof typeof READ_TOOL_TEXT;
export const READ_TOOL_NAMES = Object.keys(READ_TOOL_TEXT) as ReadToolName[];

const BOT_DEFINITIONS = new Map(TOOL_DEFINITIONS.map((def) => [def.function.name, def]));

function botSchema(name: string): ObjectSchema & { type: 'object' } {
  const def = BOT_DEFINITIONS.get(name);
  if (!def) throw new Error(`Missing bot tool definition: ${name}`);
  const schema = structuredClone(def.function.parameters) as ObjectSchema & { type: 'object' };
  for (const [prop, propSchema] of Object.entries(schema.properties ?? {})) {
    if (DATE_ARGS.has(prop) && propSchema.type === 'string') propSchema.pattern = ISO_DATE;
  }
  return schema;
}

function botTier(name: string): ToolTier {
  return BOT_DEFINITIONS.get(name)?.tier ?? 'system';
}

const READ_ONLY: McpToolAnnotations = { readOnlyHint: true, openWorldHint: false };

function write(title: string, extra: Omit<McpToolAnnotations, 'title' | 'readOnlyHint'>): McpToolAnnotations {
  return { title, readOnlyHint: false, openWorldHint: false, ...extra };
}

/** Read tools that only the MCP server offers (the chat bot has no counterpart). */
const MCP_READ_SPECS = {
  get_project_leave_balances: {
    title: 'Team leave balances',
    description:
      "Leave balances of every member of a project, so a project lead or admin can see the whole team's " +
      'remaining days. Per member: userId, name, email, role; annualFunds (label, grantYear, validFrom, ' +
      'bookableUntil, total, used, pending, remaining, available, expired); annualTotal, annualUsed, ' +
      'annualPending, annualRemaining, annualAvailable over the funds that have not expired, calculated exactly ' +
      'like get_leave_balance; sick and religious leave (total, used, remaining). Sorted by annualRemaining, ' +
      "highest first. With grantYear only that year's fund is listed and members are sorted by what is left " +
      'in it; the annual totals still cover every fund that has not expired. ' +
      'Project leads, project admins and system admins only.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project id from list_my_projects.' },
        grantYear: {
          type: 'integer',
          description: 'Optional: only the annual fund granted for this year, e.g. 2026.',
        },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    annotations: { ...READ_ONLY, title: 'Team leave balances' },
    tier: 'lead',
  },
  get_user_leave_balance: {
    title: "A team member's leave balance",
    description:
      "One project member's leave balance, in the same shape as an entry of get_project_leave_balances and " +
      'calculated exactly like get_leave_balance. Take userId from get_project_members or ' +
      'get_project_leave_balances. Project leads, project admins and system admins only; the person must be ' +
      'a member of the project.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project id from list_my_projects.' },
        userId: { type: 'string', description: 'The team member\'s user id.' },
      },
      required: ['projectId', 'userId'],
      additionalProperties: false,
    },
    annotations: { ...READ_ONLY, title: "A team member's leave balance" },
    tier: 'lead',
  },
} satisfies Record<string, Omit<McpToolSpec, 'name'>>;

export type McpReadToolName = keyof typeof MCP_READ_SPECS;

const ACTION_SPECS = {
  preview_leave_request: {
    title: 'Preview a leave request',
    description:
      'Dry run, changes nothing: working days for the dates (weekends and national holidays excluded), ' +
      'which annual fund would be used, and how many teammates are already away. ' +
      'Call this before submit_leave_request and show the user the result.',
    inputSchema: botSchema('preview_leave_request'),
    annotations: { ...READ_ONLY, title: 'Preview a leave request' },
    tier: 'base',
  },
  submit_leave_request: {
    title: 'Submit a leave request',
    description:
      'Create a leave request for yourself. It starts as pending and the project leads/admins are notified ' +
      'by email. Annual leave is taken from your annual fund automatically. ' +
      'Only call this after the user has confirmed the dates and working-day count from preview_leave_request.',
    inputSchema: botSchema('preview_leave_request'),
    annotations: write('Submit a leave request', { destructiveHint: false, idempotentHint: false }),
    tier: 'base',
  },
  review_leave_request: {
    title: 'Approve or reject a leave request',
    description:
      'Approve or reject a pending leave request in a project you lead or administer. ' +
      'You cannot review your own request. The employee is notified by email. ' +
      'Confirm the employee, dates and decision with the user before calling.',
    inputSchema: botSchema('preview_review_leave_request'),
    annotations: write('Approve or reject a leave request', { destructiveHint: true, idempotentHint: false }),
    tier: 'lead',
  },
  cancel_leave_request: {
    title: 'Cancel my leave request',
    description:
      'Cancel one of your own pending or approved leave requests. Approved days go back to your balance. ' +
      'Confirm with the user first; this cannot be undone.',
    inputSchema: botSchema('preview_cancel_leave_request'),
    annotations: write('Cancel my leave request', { destructiveHint: true, idempotentHint: true }),
    tier: 'base',
  },
  mark_notifications_read: {
    title: 'Mark notifications read',
    description: 'Mark all of your unread in-app notifications as read.',
    inputSchema: botSchema('preview_mark_notifications_read'),
    annotations: write('Mark notifications read', { destructiveHint: false, idempotentHint: true }),
    tier: 'base',
  },
  set_religious_holidays: {
    title: 'Set my religious holidays',
    description:
      'Replace your religious holiday picks for a year with exactly the given holiday ids ' +
      '(from list_religious_holidays). Matching approved leave is created or removed automatically. ' +
      'An empty list removes all picks for that year.',
    inputSchema: botSchema('preview_religious_selection'),
    annotations: write('Set my religious holidays', { destructiveHint: true, idempotentHint: true }),
    tier: 'base',
  },
  set_carry_over_decision: {
    title: 'Decide year-end carry-over',
    description:
      'Decide what happens to your unused annual days for a year in one project: "transferred" moves them ' +
      'to next year, "lost" gives them up. The days recorded are what is left in your annual fund for that ' +
      'year, the "remaining" get_leave_balance shows for it. Confirm with the user first; "lost" cannot be undone.',
    inputSchema: botSchema('preview_carry_over_decision'),
    annotations: write('Decide year-end carry-over', { destructiveHint: true, idempotentHint: false }),
    tier: 'base',
  },
  invite_user: {
    title: 'Invite someone to a project',
    description:
      'Invite a person by email to a project you administer, with a role (default employee). ' +
      'Confirm the email address and role with the user first.',
    inputSchema: (() => {
      const schema = botSchema('preview_invite_user');
      if (schema.properties?.email) schema.properties.email.pattern = '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$';
      return schema;
    })(),
    annotations: write('Invite someone to a project', {
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    }),
    tier: 'admin',
  },
} satisfies Record<string, Omit<McpToolSpec, 'name'>>;

export type ActionToolName = keyof typeof ACTION_SPECS;
export type McpToolName = ReadToolName | McpReadToolName | ActionToolName;

export const MCP_TOOL_SPECS: McpToolSpec[] = [
  ...READ_TOOL_NAMES.map((name): McpToolSpec => {
    const text = READ_TOOL_TEXT[name];
    return {
      name,
      title: text.title,
      description: text.description,
      inputSchema: botSchema(name),
      annotations: { ...READ_ONLY, title: text.title },
      tier: botTier(name),
    };
  }),
  ...(Object.entries(MCP_READ_SPECS) as Array<[McpReadToolName, Omit<McpToolSpec, 'name'>]>).map(
    ([name, spec]): McpToolSpec => ({ name, ...spec })
  ),
  ...(Object.entries(ACTION_SPECS) as Array<[ActionToolName, Omit<McpToolSpec, 'name'>]>).map(
    ([name, spec]): McpToolSpec => ({ name, ...spec })
  ),
];

export function specsForTiers(tiers: Set<ToolTier>): McpToolSpec[] {
  return MCP_TOOL_SPECS.filter((spec) => tiers.has(spec.tier));
}

export function describeTool({ name, title, description, inputSchema, annotations }: McpToolSpec): McpTool {
  const meta = toolUiMeta(name);
  return meta
    ? { name, title, description, inputSchema, annotations, _meta: meta }
    : { name, title, description, inputSchema, annotations };
}

function isFailure(result: unknown): result is { ok?: false; error?: unknown } {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  const record = result as Record<string, unknown>;
  if (record.ok === false) return true;
  return record.ok !== true && typeof record.error === 'string';
}

function textResult(value: unknown, isError = false): McpToolResult {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2);
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] };
}

/**
 * Validates arguments, runs the tool and turns `{ ok: false, error }` results and exceptions into
 * MCP tool errors (isError) so the model can read them and correct itself.
 */
export async function runToolSafely(
  spec: McpToolSpec,
  run: (args: Record<string, unknown>) => Promise<unknown>,
  rawArgs: unknown,
  /** Builds `structuredContent` for a widget from a successful result. */
  structured?: (args: Record<string, unknown>, result: unknown) => Record<string, unknown> | undefined
): Promise<McpToolResult> {
  const validation = validateToolArgs(spec.inputSchema, rawArgs);
  if (!validation.ok) {
    return textResult(`Invalid arguments for ${spec.name}: ${validation.errors.join(' ')}`, true);
  }

  try {
    const result = await run(validation.args);
    if (isFailure(result)) {
      return textResult(typeof result.error === 'string' ? result.error : 'The action failed.', true);
    }
    const output = textResult(result);
    const structuredContent = structured?.(validation.args, result);
    return structuredContent ? { ...output, structuredContent } : output;
  } catch (error) {
    console.error(`[mcp] tool ${spec.name} failed`, error);
    return textResult(`${spec.name} failed on the server. Try again, or use the web app.`, true);
  }
}
