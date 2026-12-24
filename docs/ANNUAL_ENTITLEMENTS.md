# Annual entitlements (grants) and split requests

This app models **annual leave** as one or more **entitlement grants** per project member (`annual_entitlement_grants`). Each grant has:

- **`grant_year`**: which accrual year the pool belongs to (nullable on legacy rows).
- **`days_allocated`**: how many working days that pool may fund.
- **`valid_from` / `valid_to`**: the window in which the **start date** of a request may draw from that pool (inclusive date strings, `YYYY-MM-DD`).
- **`source`**: `legacy_migration` (the current fund: its days follow the member's yearly total), `grant` (any other fund, past years included), or `carryover` (not used).
- **`definition_id`** (optional): links a grant to an **`annual_fund_definitions`** row so label and validity follow a shared template across the whole app.

When a member requests annual leave, the API stores **`leave_request_grant_allocations`**: rows `(leave_request_id, grant_id, working_days)` so consumption is tracked **per fund**. Pending and approved allocations both reserve balance.

## Global fund definitions

Table **`annual_fund_definitions`** holds reusable templates (label, optional grant year, `valid_from` / `valid_to`, sort order). They are **not** scoped by project: the same catalog is used everywhere so people on multiple projects do not see conflicting fund lists.

Users who are **system admins** or **admins on at least one project** can manage templates (API: `GET/POST /api/annual-fund-definitions`, `PATCH/DELETE /api/annual-fund-definitions/[definitionId]`). The UI for editing them lives under **Project settings** for convenience, but changes apply to **all** projects. Updating a template propagates label and dates to every **`annual_entitlement_grants`** row that still references it.

On **Manage members**, each member’s **legacy** annual pool is assigned with a **dropdown** (`annual_fund_definition_id` on `PATCH …/members/[memberId]`). That copies the definition’s metadata onto the legacy grant and sets `definition_id`. **Allocated** days on the legacy grant stay driven by the member’s annual totals on the same page; the definition does not override the day count.

## Project policy fields

On **`projects`**:

| Field | Meaning |
|-------|--------|
| **`annual_accrual_month` / `annual_accrual_day`** | Calendar date when each year’s **new** grant opens. Defaults `1` / `1` (1 January). The year-reset job opens the fund on this date, from the global template for that year. |
| **`annual_first_use_by_month` / `annual_first_use_by_day`** | Optional. If both set, a fund stays bookable until that **month/day in the following calendar year**, even if its own `valid_to` is earlier (example: 2026 fund with use-by 7 / 1 → bookable until 2027-07-01). If either is null, only `valid_to` counts, which comes from the template. **While two funds are valid on the start date, the request form makes people take days from both** (`requiresSplit`), even when the older one is empty, so setting this blocks requests from people with no days left in it. |
| **`year_reset_month` / `year_reset_day`** | When days left in **last year's** fund are carried over or given up. With accrual on 1 January and reset on 1 July, leftovers from 2026 are settled on 1 July 2027. |

## Year reset job

`/api/cron/year-reset` (GET or POST, `Authorization: Bearer $CRON_SECRET`) is meant to run **daily**. It is **not scheduled** yet. Dates are UTC. The rules are in `src/lib/carry-over/schedule.ts` (when) and `supabase/migrations/039_annual_year_reset.sql` (what); each step is one transaction per project.

**1. Open the year** (`open_annual_year`, on the accrual date). Every member gets a fund from the global template whose `grant_year` is the new year:

- Days: what an admin already put on that fund by hand, otherwise the member's yearly total from **Manage members** (the highest one, if their projects differ). **Check those totals first**: if last year's leftovers were typed into the total, they would be granted again.
- The new fund becomes the member's `legacy_migration` row, so later edits of the total change the new year. Last year's row becomes a plain `grant` and keeps its days. The template is moved first in the sort order, because saving a member points the legacy row at their first template.
- An undated "Legacy" fund becomes last year's.
- No template for the year: nothing changes and the run answers 500. Create the template and run it again.

**2. Close the old year** (`close_annual_year`, on the reset date). Left = allocated − approved − pending days, worked out at that moment:

- **transferred**: the days move. The old fund shrinks to what was used and the new fund grows through `annual_leave_carried_over`.
- **lost**: the old fund shrinks to what was used.
- **undecided** (policy `ask`, no decision): nothing changes; the person is listed in the result.

Funds are shared across projects, so a person's latest decision on any project counts. Without a decision the policies count: `auto_transfer` on any of their projects moves the days, and days are only given up when all of them say `auto_lose`. `annual_year_closings` (one row per person and year) makes sure a year is closed once.

Both steps can be run again safely. A missed date is caught up for 31 days, which is also how long a late decision still counts.

Members listed as `needs_review` (leave not charged to any fund, or a fund for the new year without a template) and `joined_this_year` are left for an admin.

**Preview:** `?dryRun=1` returns the same report and writes nothing; `?dryRun=1&date=2027-01-01` looks ahead.

`/api/cron/carry-over-warnings` asks people without a decision 14 days before the reset, about the year that reset closes. It also has to run daily.

## Requests and validation

- If a member has **no** entitlement rows, validation falls back to the original scalar balance on `project_members` / global balance.
- If any grants exist, annual requests **must** have allocations. When **multiple** grants are valid on the **start date**, the client must send **`annualAllocations`** (see `POST /api/leave-requests` and the leave request form).
- Triggers on `leave_requests` continue to maintain **`annual_leave_used`** on members; that aggregate should match approved annual working days and is consistent with the sum of allocations on approved requests.

## Where this appears in the app

- **Project overview** (main project page): shows the **next** calendar occurrence of the configured year-reset and accrual month/day, with a day countdown.
- **Project settings** (admins): an **Upcoming** panel recalculates as you edit month/day fields; **Annual fund definitions (global)** to create/edit shared templates; and a **Team annual funds** table with **Edit** per row (`PATCH /api/projects/[slug]/annual-grants/[grantId]`) to attach a definition and set **allocated working days** (cannot go below pending+approved allocations). Legacy rows: changing days updates **`project_members.annual_leave_total`** so the pool matches **Manage members** (trigger keeps `days_allocated` in sync).
- **Manage members**: role, **annual fund** (legacy link to a definition), and leave totals. Saving applies the selected definition to the member’s legacy grant when changed.

These UI elements follow the same calendar rules as this document.

## Migrations

Apply migrations in order, including:

- `supabase/migrations/012_annual_entitlement_grants.sql` — grants and project columns.
- `supabase/migrations/013_project_annual_fund_definitions.sql` — original per-project definitions table and `definition_id` on grants.
- `supabase/migrations/014_global_annual_fund_definitions.sql` — migrates to **`annual_fund_definitions`** (no `project_id`), repoints `definition_id`, drops **`project_annual_fund_definitions`**.
- `supabase/migrations/015_backfill_missing_annual_grant_allocations.sql` — inserts missing **`leave_request_grant_allocations`** for annual requests (single eligible grant on start date, else legacy pool, else latest grant by `valid_from`).
- `supabase/migrations/016_dedupe_religious_holiday_leave_requests.sql` — removes duplicate auto-logged **`Religious holiday:`** rows per user/day/reason (keeps oldest); fixes triple global `religious_leave_used` when a user was on multiple projects before the sync fix.
- `supabase/migrations/017_user_annual_fund_definition_assignments.sql` — **`user_annual_fund_definition_assignments`**: global (user × fund template) assignments; legacy grant metadata still syncs from the primary template (first by sort order + label) on every project.
- `supabase/migrations/039_annual_year_reset.sql` — `open_annual_year`, `close_annual_year` and `annual_year_closings`. Until it has run, a step that is due in `/api/cron/year-reset` fails (500) and changes nothing.

Deploy app code that references **`annual_fund_definitions`** and the global API only after **014** is applied (after **013** on fresh installs).
