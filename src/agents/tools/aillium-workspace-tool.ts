import { Type } from "@sinclair/typebox";
import { resolveAilliumCoreConfig } from "../../aillium/boundary-runtime.js";
import { optionalStringEnum, stringEnum } from "../schema/typebox.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult } from "./common.js";

/**
 * Aillium workspace tool: Finance & Accounting, Codespace, Shared Projects,
 * Create (Automations & Skills), Support, Approvals, Department consultation,
 * and connected Lark workspace actions. Each call goes to Aillium Core with
 * the run's session key, acting for the business and person behind the run.
 */

export const AILLIUM_WORKSPACE_ACTIONS = [
  // Projects
  "projects_list",
  "project_get",
  "project_create",
  "project_update",
  "project_milestone_create",
  "project_milestone_update",
  // Codespace
  "codespace_overview",
  "codespace_connect_repo",
  "codespace_start",
  "codespace_session",
  "codespace_message",
  "codespace_stop",
  "codespace_status",
  // Finance & Accounting
  "finance_context",
  "finance_summary",
  "finance_journal_draft",
  "finance_register_add",
  "finance_register_complete",
  "finance_reconcile",
  "finance_periods",
  "finance_tax_estimate",
  "finance_payroll_estimate",
  "finance_remuneration_compare",
  "finance_knowledge_search",
  "finance_ask",
  // Create, Support & Approvals
  "builder_draft",
  "support_tickets_list",
  "support_ticket_create",
  "approvals_list",
  // Department consultation
  "ask_department",
  "department_reply",
  // Connected Lark workspace
  "drive_list",
  "doc_read",
  "doc_create",
  "doc_append",
  "tasks_list",
  "task_create",
  "task_update",
  "calendar_list",
  "meeting_create",
] as const;

// Asking a department or Finance model can wait for a reviewed answer.
const ASK_TIMEOUT_MS = 300_000;
const DEFAULT_TIMEOUT_MS = 90_000;

const AnyObject = Type.Object({}, { additionalProperties: true });

const AilliumWorkspaceSchema = Type.Object({
  action: stringEnum(AILLIUM_WORKSPACE_ACTIONS, { description: "What to do." }),
  // Shared
  open_window: Type.Optional(
    Type.Boolean({
      description:
        "Open or focus the AilliumOS app window for this output (default true for new projects, Codespace sessions, Finance drafts and Create drafts).",
    }),
  ),
  limit: Type.Optional(Type.Number({ description: "List actions: how many to return." })),

  // Projects
  project_id: Type.Optional(
    Type.String({
      description: "Project id (or exact project name) from projects_list.",
    }),
  ),
  name: Type.Optional(Type.String({ description: "project_create / project_update: project name." })),
  title: Type.Optional(
    Type.String({
      description:
        "project_milestone_create / codespace_start / finance_register_add / doc_create / meeting_create: title.",
    }),
  ),
  content: Type.Optional(
    Type.String({
      description:
        "project_update / codespace_start / codespace_message / builder_draft / doc_create / doc_append: body text or code task.",
    }),
  ),
  description: Type.Optional(
    Type.String({
      description:
        "project_create / project_milestone_create / support_ticket_create / task_create / meeting_create: details.",
    }),
  ),
  start_date: Type.Optional(Type.String({ description: "project_create: YYYY-MM-DD." })),
  target_date: Type.Optional(Type.String({ description: "project_create / project_update: YYYY-MM-DD." })),
  due_date: Type.Optional(Type.String({ description: "project_milestone_create / project_milestone_update: YYYY-MM-DD." })),
  priority: Type.Optional(Type.String({ description: "project_create / project_update / support_ticket_create: priority." })),
  health: optionalStringEnum(["ON_TRACK", "AT_RISK", "OFF_TRACK"] as const, {
    description: "project_update: project health.",
  }),
  visibility: optionalStringEnum(["MEMBERS", "BUSINESS"] as const, {
    description: "project_create: who can view the project.",
  }),
  milestone_id: Type.Optional(Type.String({ description: "project_milestone_update: milestone id." })),
  milestone_status: optionalStringEnum(["TODO", "IN_PROGRESS", "REVIEW", "DONE", "BLOCKED"] as const, {
    description: "project_milestone_create / project_milestone_update: milestone status.",
  }),
  goal_id: Type.Optional(Type.String({ description: "project_milestone_create: goal id." })),
  goals: Type.Optional(
    Type.Array(AnyObject, {
      description: 'project_create: [{title, target_value, unit}].',
    }),
  ),
  department_id: Type.Optional(Type.String({ description: "Department id where applicable." })),
  department_ids: Type.Optional(Type.Array(Type.String(), { description: "project_create: department ids." })),

  // Codespace
  repository: Type.Optional(
    Type.String({ description: "codespace_connect_repo / codespace_start: owner/repo on GitHub." }),
  ),
  session_id: Type.Optional(
    Type.String({
      description: "codespace_session / codespace_message / codespace_stop: Codespace session id.",
    }),
  ),
  model: Type.Optional(
    Type.String({ description: "codespace_start / codespace_message: optional Codespace model id." }),
  ),

  // Finance & Accounting
  company_id: Type.Optional(
    Type.String({
      description: "finance_*: company id or name from finance_context (defaults to the first company).",
    }),
  ),
  use_sample: Type.Optional(
    Type.Boolean({
      description: "finance_summary / finance_ask: true to inspect the sample demonstration company.",
    }),
  ),
  from: Type.Optional(Type.String({ description: "finance_*: period start YYYY-MM-DD." })),
  to: Type.Optional(Type.String({ description: "finance_*: period end YYYY-MM-DD." })),
  date: Type.Optional(Type.String({ description: "finance_journal_draft / finance_register_add: YYYY-MM-DD." })),
  reference: Type.Optional(
    Type.String({ description: "finance_journal_draft / finance_register_add: unique reference e.g. JNL-014 or INV-204." }),
  ),
  memo: Type.Optional(Type.String({ description: "finance_journal_draft: journal description." })),
  evidence: Type.Optional(
    Type.String({
      description: "finance_journal_draft / finance_register_add: source document reference or Aillium Drive link.",
    }),
  ),
  lines: Type.Optional(
    Type.Array(AnyObject, {
      description:
        'finance_journal_draft: balanced lines [{account:"6000", debit_pounds:"120.00", credit_pounds:"0"}, {account:"1000", debit_pounds:"0", credit_pounds:"120.00"}] (or debitPence/creditPence).',
    }),
  ),
  request_approval: Type.Optional(
    Type.Boolean({
      description: "finance_journal_draft: true to submit the drafted journal for owner approval immediately.",
    }),
  ),
  register_kind: optionalStringEnum(
    [
      "SALES_INVOICE",
      "SUPPLIER_BILL",
      "CASH_IN",
      "CASH_OUT",
      "TAX",
      "PAYROLL",
      "COMPLIANCE",
      "DOCUMENT",
      "BANK_IN",
      "BANK_OUT",
    ] as const,
    { description: "finance_register_add: kind of register entry." },
  ),
  amount_pence: Type.Optional(Type.String({ description: "finance_register_add: whole pence string." })),
  amount_pounds: Type.Optional(Type.String({ description: 'finance_register_add: GBP pounds e.g. "1250.00".' })),
  item_id: Type.Optional(
    Type.String({ description: "finance_register_complete / finance_reconcile: register item id." }),
  ),
  journal_id: Type.Optional(Type.String({ description: "finance_reconcile: posted bank journal id." })),
  change: optionalStringEnum(["CLOSE", "REOPEN"] as const, {
    description: "finance_periods: request closing or reopening an accounting period.",
  }),
  through: Type.Optional(Type.String({ description: "finance_periods (CLOSE): lock through YYYY-MM-DD." })),
  reason: Type.Optional(Type.String({ description: "finance_periods: reason for period change." })),
  tax_kind: optionalStringEnum(["corporation-tax", "vat"] as const, {
    description: "finance_tax_estimate: UK Corporation Tax (12-month period) or VAT.",
  }),
  profits_pence: Type.Optional(Type.String({ description: "finance_tax_estimate: taxable profits in pence." })),
  profits_pounds: Type.Optional(Type.String({ description: 'finance_tax_estimate / finance_remuneration_compare: GBP profits e.g. "85000".' })),
  associated_companies: Type.Optional(
    Type.Number({ description: "finance_tax_estimate / finance_remuneration_compare: associated companies count (default 0)." }),
  ),
  output_pence: Type.Optional(Type.String({ description: "finance_tax_estimate (vat): output VAT in pence." })),
  output_pounds: Type.Optional(Type.String({ description: "finance_tax_estimate (vat): output VAT in GBP." })),
  recoverable_pence: Type.Optional(Type.String({ description: "finance_tax_estimate (vat): recoverable input VAT in pence." })),
  recoverable_pounds: Type.Optional(Type.String({ description: "finance_tax_estimate (vat): recoverable input VAT in GBP." })),
  pay_date: Type.Optional(Type.String({ description: "finance_payroll_estimate: pay date YYYY-MM-DD." })),
  basis: optionalStringEnum(["weekly", "monthly", "director-annual"] as const, {
    description: "finance_payroll_estimate: Class 1 Category A NI basis.",
  }),
  new_pay_pence: Type.Optional(Type.String({ description: "finance_payroll_estimate: gross pay in pence." })),
  gross_pounds: Type.Optional(Type.String({ description: 'finance_payroll_estimate: gross pay in GBP e.g. "4500.00".' })),
  prior_gross_pence: Type.Optional(Type.String({ description: "finance_payroll_estimate (director-annual): prior gross pay in pence." })),
  prior_employee_ni_pence: Type.Optional(Type.String({ description: "finance_payroll_estimate (director-annual): prior employee NI in pence." })),
  prior_employer_ni_pence: Type.Optional(Type.String({ description: "finance_payroll_estimate (director-annual): prior employer NI in pence." })),
  tax_year: optionalStringEnum(["2025/26", "2026/27"] as const, {
    description: "finance_remuneration_compare / finance_knowledge_search / finance_ask: UK tax year.",
  }),
  adjusted_company_profit_pence: Type.Optional(Type.String({ description: "finance_remuneration_compare: pre-remuneration profit in pence." })),
  available_cash_pence: Type.Optional(Type.String({ description: "finance_remuneration_compare: available cash in pence." })),
  available_cash_pounds: Type.Optional(Type.String({ description: "finance_remuneration_compare: available cash in GBP." })),
  other_salary_pence: Type.Optional(Type.String({ description: "finance_remuneration_compare: other salary outside the company in pence." })),
  other_salary_pounds: Type.Optional(Type.String({ description: "finance_remuneration_compare: other salary in GBP." })),
  options: Type.Optional(
    Type.Array(AnyObject, {
      description:
        'finance_remuneration_compare: 2-4 scenarios [{label, salary_pounds, dividend_pounds, pension, distributable_pounds, profits_evidence}].',
    }),
  ),
  specialist: optionalStringEnum(
    ["director", "accountant", "tax", "controller", "bookkeeper", "compliance"] as const,
    { description: "finance_ask: Finance specialist perspective." },
  ),
  jurisdiction: optionalStringEnum(
    ["United Kingdom", "England and Wales", "Scotland", "Northern Ireland"] as const,
    { description: "finance_knowledge_search: jurisdiction." },
  ),

  // Create & Support
  draft_kind: optionalStringEnum(["AUTOMATION", "SKILL"] as const, {
    description: "builder_draft: create an Automation or Skill draft in Create.",
  }),
  category: Type.Optional(Type.String({ description: "support_ticket_create: ticket area/category." })),

  // Lark & Department consult
  account: optionalStringEnum(["aillium", "mine"] as const, {
    description:
      'Lark account to use: "aillium" (Aillium\'s own, the default) or "mine" (the person\'s own).',
  }),
  document: Type.Optional(
    Type.String({ description: "doc_read / doc_append: Lark document link or id." }),
  ),
  folder: Type.Optional(
    Type.String({ description: "doc_create: Drive folder token (root folder when omitted)." }),
  ),
  status: optionalStringEnum(["open", "done", "all"] as const, {
    description: "tasks_list: which tasks to list (default all).",
  }),
  task_id: Type.Optional(Type.String({ description: "task_update: the task id." })),
  summary: Type.Optional(Type.String({ description: "task_create / task_update: task summary." })),
  due: Type.Optional(
    Type.String({ description: "task_create / task_update: due date-time, ISO 8601 (UK time)." }),
  ),
  all_day: Type.Optional(Type.Boolean({ description: "task_create / task_update: due all day." })),
  completed: Type.Optional(
    Type.Boolean({ description: "task_update: true marks it done, false reopens it." }),
  ),
  assignees: Type.Optional(
    Type.Array(Type.String(), { description: "task_create: email addresses to assign." }),
  ),
  start: Type.Optional(Type.String({ description: "meeting_create: start, ISO 8601." })),
  end: Type.Optional(Type.String({ description: "meeting_create: end, ISO 8601." })),
  location: Type.Optional(Type.String({ description: "meeting_create: location." })),
  attendees: Type.Optional(
    Type.Array(Type.String(), { description: "meeting_create: attendee email addresses." }),
  ),
  department: Type.Optional(
    Type.String({ description: "ask_department: department name, for example Finance." }),
  ),
  question: Type.Optional(
    Type.String({
      description: "ask_department / finance_ask / finance_knowledge_search: the question in full.",
    }),
  ),
  context: Type.Optional(
    Type.String({ description: "ask_department: background the department needs." }),
  ),
  ref: Type.Optional(
    Type.String({ description: "department_reply: the ref ask_department returned." }),
  ),
  wait_seconds: Type.Optional(
    Type.Number({ description: "ask_department / department_reply: how long to wait (max 240)." }),
  ),
});

export async function callAilliumWorkspace(params: {
  sessionKey?: string;
  action: string;
  args: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}): Promise<unknown> {
  const config = resolveAilliumCoreConfig();
  if (!config) {
    throw new Error("Aillium workspace tools need Aillium Core, which is not configured here.");
  }
  if (!params.sessionKey) {
    throw new Error("Aillium workspace tools only work inside an Aillium task.");
  }
  const { action: _action, ...rest } = params.args;
  const timeoutMs =
    params.action === "ask_department" ||
    params.action === "department_reply" ||
    params.action === "finance_ask"
      ? ASK_TIMEOUT_MS
      : Math.max(config.timeoutMs ?? 0, DEFAULT_TIMEOUT_MS);
  const res = await (params.fetchImpl ?? fetch)(`${config.baseUrl}/master-agent/runtime/tools`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-aillium-runtime-token": config.syncToken,
    },
    body: JSON.stringify({ sessionKey: params.sessionKey, action: params.action, params: rest }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const message =
      body &&
      typeof body === "object" &&
      typeof (body as { message?: unknown }).message === "string"
        ? (body as { message: string }).message
        : `Aillium could not do that (HTTP ${res.status}).`;
    throw new Error(message);
  }
  return body;
}

export function createAilliumWorkspaceTool(opts?: {
  agentSessionKey?: string;
}): AnyAgentTool | null {
  if (!resolveAilliumCoreConfig()) {
    return null;
  }
  return {
    label: "Aillium workspace",
    name: "aillium_workspace",
    description: [
      "Use Aillium's own internal business systems first before calling outside services:",
      "Finance & Accounting: finance_context (companies, chart of accounts 1000-7000, sources), finance_summary (management report, trial balance, 30/60/90-day cash forecast, open register items, journals, FreeAgent status), finance_journal_draft (balanced GBP journal lines + optional request_approval=true; posting waits for owner approval), finance_register_add / finance_register_complete / finance_reconcile (invoices, bills, tax/compliance deadlines, bank reconciliation), finance_periods, finance_tax_estimate (exact UK Corporation Tax & VAT), finance_payroll_estimate (Class 1 Category A NI), finance_remuneration_compare (director salary vs dividend scenarios), finance_knowledge_search, finance_ask.",
      "Codespace: codespace_overview (runner, GitHub, repos, sessions), codespace_connect_repo (repository), codespace_start (project_id, content, title — opens the Codespace window and codes on an aillium/* branch; merging always waits for a person), codespace_session (session_id — full steps & PR), codespace_message (session_id, content), codespace_stop, codespace_status.",
      "Projects: projects_list, project_get, project_create (name, description, target_date, goals), project_update (project_id, content, health), project_milestone_create, project_milestone_update.",
      "Create, Support & Approvals: builder_draft (draft_kind AUTOMATION|SKILL, content), support_tickets_list, support_ticket_create, approvals_list.",
      "For documents, sheets, slides, notes and PDFs use aillium_office first; use Lark below only when asked for or when the work must live in Lark.",
      "Lark (account='aillium' default or 'mine'): drive_list, doc_read, doc_create, doc_append, tasks_list, task_create, task_update, calendar_list, meeting_create.",
      "Departments: ask_department (department, question, context) and department_reply (ref).",
      "In chat replies, bold the called Aillium app name (e.g. **Note**, **Doc**, **Sheet**, **Slides**, **Codespace**, **Finance & Accounting**, **Project**) and italicise inputted text. Use UK dates and £.",
    ].join(" "),
    parameters: AilliumWorkspaceSchema,
    execute: async (_toolCallId, args) => {
      const params = (args ?? {}) as Record<string, unknown>;
      const action = typeof params.action === "string" ? params.action : "";
      if (!(AILLIUM_WORKSPACE_ACTIONS as readonly string[]).includes(action)) {
        throw new Error(`Unknown action "${action}".`);
      }
      const result = await callAilliumWorkspace({
        sessionKey: opts?.agentSessionKey,
        action,
        args: params,
      });
      return jsonResult(result);
    },
  };
}
