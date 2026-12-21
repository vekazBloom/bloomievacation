/**
 * Server-side runners for every MCP tool in ./catalog.ts. Typed as Record<McpToolName, Runner>,
 * so adding a tool to the catalog without a runner fails type-check.
 */
import {
  confirmCancelLeaveRequest,
  confirmCarryOverDecision,
  confirmInviteUser,
  confirmMarkNotificationsRead,
  confirmReligiousSelection,
  previewReviewLeaveRequest,
} from '@/lib/bot/actions';
import { executeBotTool, type BotToolContext } from '@/lib/bot/tools/execute';
import type { ToolTier } from '@/lib/bot/user-context';
import { createLeaveRequest, previewLeaveRequest } from '@/lib/leave/create-request';
import { reviewLeaveRequest } from '@/lib/leave/review-request';
import { getProjectLeaveBalances, getProjectMemberLeaveBalance } from '@/lib/read/team-leave-balances';
import type { ProjectRole } from '@/types/database';
import {
  READ_TOOL_NAMES,
  runToolSafely,
  specsForTiers,
  type ActionToolName,
  type McpReadToolName,
  type McpToolName,
  type McpToolResult,
  type McpToolSpec,
  type ReadToolName,
} from './catalog';
import { WIDGET_FOR_TOOL, widgetStructuredContent } from './widgets';

type Runner = (ctx: BotToolContext, args: Record<string, unknown>) => Promise<unknown>;

const READ_RUNNERS = Object.fromEntries(
  READ_TOOL_NAMES.map((name) => [name, (ctx: BotToolContext, args: Record<string, unknown>) => executeBotTool(ctx, name, args)])
) as Record<ReadToolName, Runner>;

const MCP_READ_RUNNERS: Record<McpReadToolName, Runner> = {
  get_project_leave_balances: (ctx, args) =>
    getProjectLeaveBalances(ctx.supabase, ctx.userId, String(args.projectId), {
      grantYear: typeof args.grantYear === 'number' ? args.grantYear : undefined,
    }),

  get_user_leave_balance: (ctx, args) =>
    getProjectMemberLeaveBalance(ctx.supabase, ctx.userId, String(args.projectId), String(args.userId)),
};

const ACTION_RUNNERS: Record<ActionToolName, Runner> = {
  preview_leave_request: (ctx, args) => executeBotTool(ctx, 'preview_leave_request', args),

  submit_leave_request: async (ctx, args) => {
    const preview = await previewLeaveRequest(ctx.supabase, ctx.userId, {
      projectId: String(args.projectId),
      type: args.type as 'annual' | 'sick' | 'religious',
      startDate: String(args.startDate),
      endDate: String(args.endDate),
      reason: args.reason ? String(args.reason) : null,
    });
    if (!preview.ok) return preview;

    const created = await createLeaveRequest(ctx.supabase, ctx.userId, preview.resolvedInput);
    if (!created.ok) return created;

    return {
      ok: true,
      message: 'Leave request submitted and waiting for approval.',
      request: {
        id: created.request.id,
        status: created.request.status,
        type: created.request.type,
        startDate: created.request.start_date,
        endDate: created.request.end_date,
        workingDays: created.request.working_days_count ?? preview.workingDays,
      },
      overlapWarning: preview.overlap.exceedsThreshold
        ? `${preview.overlap.overlapPercent}% of the team is already away in this period ` +
          `(threshold ${preview.overlap.thresholdPercent}%).`
        : null,
    };
  },

  review_leave_request: async (ctx, args) => {
    const action = args.action as 'approve' | 'reject';
    const decisionNote = args.decisionNote ? String(args.decisionNote) : null;
    // The preview enforces "pending", "not your own" and reviewer rights for the project.
    const preview = await previewReviewLeaveRequest(ctx.supabase, ctx.userId, String(args.requestId), action, decisionNote);
    if (!preview.ok) return preview;

    const result = await reviewLeaveRequest(ctx.supabase, {
      requestId: preview.requestId,
      reviewerId: ctx.userId,
      action,
      decisionNote,
    });
    if (!result.ok) return result;
    return {
      ok: true,
      message: action === 'approve' ? 'Request approved.' : 'Request rejected.',
      summary: preview.summary,
    };
  },

  cancel_leave_request: (ctx, args) => confirmCancelLeaveRequest(ctx.userId, String(args.requestId)),

  mark_notifications_read: (ctx) => confirmMarkNotificationsRead(ctx.userId),

  set_religious_holidays: async (ctx, args) => {
    const year = Number(args.year);
    const holidayIds = Array.from(new Set((args.holidayIds as string[]).map(String)));
    if (holidayIds.length > 0) {
      const { data } = await ctx.supabase.from('religious_holidays_pool').select('id').in('id', holidayIds);
      const known = new Set((data ?? []).map((row: { id: string }) => row.id));
      const unknown = holidayIds.filter((id) => !known.has(id));
      if (unknown.length) return { ok: false, error: `Unknown religious holiday id(s): ${unknown.join(', ')}` };
    }
    return confirmReligiousSelection(ctx.userId, year, holidayIds);
  },

  set_carry_over_decision: (ctx, args) =>
    confirmCarryOverDecision(
      ctx.userId,
      String(args.projectId),
      Number(args.year),
      args.decision as 'transferred' | 'lost'
    ),

  invite_user: (ctx, args) =>
    confirmInviteUser(
      ctx.userId,
      String(args.projectId),
      String(args.email),
      (args.role as ProjectRole | undefined) ?? 'employee'
    ),
};

const RUNNERS: Record<McpToolName, Runner> = { ...READ_RUNNERS, ...MCP_READ_RUNNERS, ...ACTION_RUNNERS };

export function allowedToolSpecs(tiers: Set<ToolTier>): McpToolSpec[] {
  return specsForTiers(tiers);
}

/** Returns null for tools that don't exist or that this user's role may not use. */
export async function callAllowedTool(
  allowed: McpToolSpec[],
  ctx: BotToolContext,
  name: string,
  rawArgs: unknown,
  options: { appUrl?: string | null } = {}
): Promise<McpToolResult | null> {
  const spec = allowed.find((entry) => entry.name === name);
  if (!spec) return null;
  const runner = RUNNERS[spec.name as McpToolName];
  const structured = WIDGET_FOR_TOOL[spec.name]
    ? (args: Record<string, unknown>, result: unknown) =>
        widgetStructuredContent(spec.name, args, result, { appUrl: options.appUrl })
    : undefined;
  return runToolSafely(spec, (args) => runner(ctx, args), rawArgs, structured);
}
