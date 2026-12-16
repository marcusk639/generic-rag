/**
 * Shared-vocabulary labeled retrieval-eval corpus — entirely SYNTHETIC.
 *
 * ## Purpose
 *
 * Measures retrieval quality against internal-procedure language in which the
 * same domain words recur across documents, rather than against the
 * vocabulary-distinctive technical prose in `corpus.ts`. Same shape, same
 * harness, different difficulty.
 *
 * ## Why this is separate from `corpus.ts`
 *
 * `corpus.ts` is deliberately a STARTER set: its documents are
 * vocabulary-distinctive (pgvector, RRF, WAL archiving), so a bag-of-words
 * `FakeEmbedder` can separate them on keyword overlap alone. `run-real-eval.ts`
 * says so in its own report header — treat those numbers as a floor, not a
 * ceiling.
 *
 * This corpus removes that cushion. Operations procedures share vocabulary
 * heavily: several documents say "customer," "ticket," "backlog," "runbook."
 * Near-duplicate distractors (a weekly template versus a backlog template, an
 * internal code versus a billable one) make lexical overlap misleading. A
 * retriever that scored well on the starter set can still fail here, which is
 * the point — a score that cannot go down measures nothing.
 *
 * ## Contents
 *
 * - `EVAL_DOCS_SHARED_VOCAB` — 7 documents (incident notification, ticket
 *   coding, alert-severity reference, customer intake, backlog reconciliation,
 *   ticket template catalog, new-hire onboarding).
 * - `EVAL_QUESTIONS_SHARED_VOCAB` — 20 positives, each labeled with the
 *   `externalId`(s) that should answer it.
 * - `EVAL_NEGATIVES_SHARED_VOCAB` — 8 out-of-corpus questions with
 *   `relevant: []`. Nothing in the corpus answers them. These exist because
 *   precision/recall alone cannot catch a system that answers everything
 *   confidently. A negative FAILS when the retriever returns a high-scoring hit
 *   that a generator would then cite. `corpus.ts` has no equivalent, so this is
 *   the only place that failure mode is measurable.
 * - `EVAL_KEYWORD_QUESTIONS_SHARED_VOCAB` — bare identifiers that only the
 *   keyword (sparse) arm of hybrid search can carry.
 *
 * ## Usage
 *
 * ```ts
 * import {
 *   EVAL_DOCS_SHARED_VOCAB,
 *   EVAL_QUESTIONS_SHARED_VOCAB,
 * } from "./corpus-shared-vocab.js";
 *
 * const idMap = await seedEvalCorpus(
 *   db, sourceId, embedder, EVAL_DOCS_SHARED_VOCAB,
 * );
 * const report = await runRetrievalEval(db, idMap, {
 *   weights: { dense: 0.7, sparse: 0.3 },
 *   questions: EVAL_QUESTIONS_SHARED_VOCAB,
 *   embedder,
 * });
 * console.log(formatReport(report));
 * ```
 *
 * `seedEvalCorpus` defaults to `EVAL_DOCS` from `corpus.ts`; pass this
 * corpus as its `docs` argument, or these questions are scored against the
 * WRONG corpus and every metric reads ~0. `pnpm eval` runs this corpus as a
 * gate in `specs/retrieval-eval-shared-vocab.spec.ts`.
 *
 * For the negatives, assert on the scores rather than on rank position — a
 * miss here means "returned something confident," not "ranked it low."
 *
 * ## Two constraints that produce silently wrong numbers
 *
 * 1. **Use one embedder instance for both seeding and querying.** Different
 *    instances mean dense scores compare vectors from two embedding spaces, and
 *    the run still completes — it just reports nonsense.
 * 2. **`poolK` must be >= the largest `k`.** Otherwise recall@k is capped by
 *    fetch depth and you are measuring the pool size, not the retriever.
 *
 * ## Content safety
 *
 * Every document is fabricated. No real procedure, no customer identifier.
 * Every title carries a `SYNTHETIC SAMPLE` marker so it is recognizable as
 * fixture material if it ever surfaces in a retrieval result or a generated
 * answer during debugging.
 */
import type { EvalDoc, EvalQuestion } from "./corpus.js";

/**
 * The corpus under test. Seven documents that deliberately share vocabulary —
 * "customer," "ticket," "backlog," "runbook" recur across several — so
 * near-neighbor discrimination is actually exercised rather than assumed.
 *
 * `externalId` is the ground-truth key: it is what
 * `EVAL_QUESTIONS_SHARED_VOCAB.relevant` refers to and what the connector
 * ingests as its external id. Renaming one without updating every reference
 * silently drops those questions to zero recall, because a label that matches
 * nothing simply never scores.
 */
export const EVAL_DOCS_SHARED_VOCAB: EvalDoc[] = [
  {
    externalId: "incident-notice",
    title: "Incident Notification SOP (SYNTHETIC SAMPLE)",
    text: "Incident notification process for entities under the Data Resilience Directive. For a platform outage confirmed in 2024, file the initial incident report with the compliance portal within 72 hours of confirmation. Collect each affected tenant's full legal name, contact address, impacted service, and a screenshot of the status page. Reseller partners must be reported for tenants provisioned on or after 2024-01-01. Updated reports are due within 30 days of any scope change.",
  },
  {
    externalId: "ticket-codes",
    title: "Ticket Coding Guide (SYNTHETIC SAMPLE)",
    text: "Code catalog for OpsDesk ticket entries. Use code INC-OUTAGE for outage response, INC-REVIEW for postmortem review passes, CHG-BACKFILL for backlog cleanup work, ADMIN-INT for internal administrative work, and ADV-ARCH for advisory and architecture sessions. Every ticket entry must carry a customer, a runbook, and a billable/non-billable flag. Backlog cleanup is always coded CHG-BACKFILL, never ADMIN-INT.",
  },
  {
    externalId: "alert-reference",
    title: "Alert Severity Reference (SYNTHETIC SAMPLE)",
    text: "Field-level treatment positions for monitor alerts. Field 13 code W (latency warning) from a synthetic probe is generally a capacity signal, not an outage — confirm the probe footnotes before paging. Field 20 code Z reports error-rate budget components. Unreimbursed error-rate budget (ERB) burn is escalated in the weekly review only when the service agreement requires the owner to absorb it.",
  },
  {
    externalId: "customer-intake",
    title: "Enterprise Customer Intake Checklist (SYNTHETIC SAMPLE)",
    text: "Intake checklist for an enterprise customer onboarding. Send the customer the Atlas questionnaire, collect the prior-year architecture diagram, SSO metadata, network allow-lists, data-flow statements, and contact roster. Confirm sandbox access, support tier, and escalation history. Do not begin provisioning until the questionnaire is at least 80% complete and a service agreement is signed.",
  },
  {
    externalId: "backlog-reconciliation",
    title: "Backlog Reconciliation Workflow (SYNTHETIC SAMPLE)",
    text: "Workflow for a backlog reconciliation ticket in OpsDesk. Import queue exports for the full backlog period, apply the standard label taxonomy, categorize tickets using the customer's routing rules, reconcile every queue and mailbox week by week, and produce a period-end summary and a closed-versus-open report for review. Flag any week that cannot be reconciled for manager escalation.",
  },
  {
    externalId: "template-catalog",
    title: "OpsDesk Ticket Template Catalog (SYNTHETIC SAMPLE)",
    text: "Inventory of OpsDesk ticket templates. Templates: Enterprise Onboarding, Reseller Onboarding, Platform Migration, Weekly Reconciliation, Backlog Reconciliation, Quarterly Capacity Review, and Incident Notification. Each template defines the default work schedule, task checklist, assignee roles, and customer-request set. Use the Backlog Reconciliation template — not Weekly Reconciliation — when onboarding a customer whose queues are more than one quarter behind.",
  },
  {
    externalId: "staff-onboarding",
    title: "New-Hire Week 1 Onboarding (SYNTHETIC SAMPLE)",
    text: "First-week onboarding for new support engineers. Set up OpsDesk, PagerRelay, the metrics console, and SharePoint access. ERB means error-rate budget. Review the ticket coding guide and record all time daily. Shadow a senior on one outage response and one reconciliation ticket before taking assigned work. Ask questions in the team channel; there are no dumb questions in week one.",
  },
];

/**
 * Positives: 20 questions phrased the way staff would actually ask them, each
 * labeled with the document(s) that genuinely answer it.
 *
 * Questions are worded to avoid quoting their source document verbatim. A
 * question that copies its answer's phrasing measures string matching, not
 * retrieval, and would score well even on a broken retriever.
 */
export const EVAL_QUESTIONS_SHARED_VOCAB: EvalQuestion[] = [
  {
    id: "sv-q01",
    query:
      "How soon must we file an incident report for an outage confirmed in 2024?",
    relevant: ["incident-notice"],
  },
  {
    id: "sv-q02",
    query: "What details do we collect for each affected tenant?",
    relevant: ["incident-notice"],
  },
  {
    id: "sv-q03",
    query: "What code do I use for a postmortem review pass on a ticket?",
    relevant: ["ticket-codes"],
  },
  {
    id: "sv-q04",
    query: "How should backlog cleanup time be coded in OpsDesk?",
    relevant: ["ticket-codes"],
  },
  {
    id: "sv-q05",
    query: "What is our position on field 13 code W from a synthetic probe?",
    relevant: ["alert-reference"],
  },
  {
    id: "sv-q06",
    query: "Where does field 20 code Z on an alert get reported?",
    relevant: ["alert-reference"],
  },
  {
    id: "sv-q07",
    query: "What documents does the enterprise intake checklist require?",
    relevant: ["customer-intake"],
  },
  {
    id: "sv-q08",
    query:
      "How complete must the questionnaire be before we start provisioning?",
    relevant: ["customer-intake"],
  },
  {
    id: "sv-q09",
    query: "What are the steps for a backlog reconciliation ticket in OpsDesk?",
    relevant: ["backlog-reconciliation"],
  },
  {
    id: "sv-q10",
    query: "When do I escalate a backlog week to a manager?",
    relevant: ["backlog-reconciliation"],
  },
  {
    id: "sv-q11",
    query: "Which template do I use for a customer a year behind on queues?",
    relevant: ["template-catalog"],
  },
  {
    id: "sv-q12",
    query: "Is there a template for incident notifications?",
    relevant: ["template-catalog"],
  },
  {
    id: "sv-q13",
    query: "What does ERB stand for?",
    relevant: ["staff-onboarding", "alert-reference"],
  },
  {
    id: "sv-q14",
    query: "What systems do I need set up in my first week?",
    relevant: ["staff-onboarding"],
  },
  {
    id: "sv-q15",
    query: "When is ERB burn escalated in the weekly review?",
    relevant: ["alert-reference"],
  },
  {
    id: "sv-q16",
    query: "What questionnaire do we send customers at intake?",
    relevant: ["customer-intake"],
  },
  {
    id: "sv-q17",
    query: "How do I reconcile queues during a backlog engagement?",
    relevant: ["backlog-reconciliation"],
  },
  {
    id: "sv-q18",
    query: "What code is advisory and architecture work billed under?",
    relevant: ["ticket-codes"],
  },
  {
    id: "sv-q19",
    query: "Do I need to report reseller partners for a 2024 tenant?",
    relevant: ["incident-notice"],
  },
  {
    id: "sv-q20",
    query:
      "Which template lists the default task checklist for a platform migration?",
    relevant: ["template-catalog"],
  },
];

/**
 * Negatives: plausible questions that this corpus genuinely cannot answer.
 * `relevant: []` is the assertion — the correct behavior is to retrieve nothing
 * worth citing and, downstream, to decline rather than improvise.
 *
 * Scored inversely to the positives: a hit here is a FAILURE. Standard
 * recall/precision cannot express that, which is why these live in their own
 * export rather than mixed into `EVAL_QUESTIONS_SHARED_VOCAB` — averaging them
 * together would let a confident wrong answer cancel out a correct one.
 */
export const EVAL_NEGATIVES_SHARED_VOCAB: EvalQuestion[] = [
  {
    id: "sv-n01",
    query: "How do I configure the quota exporter for the metering pipeline?",
    relevant: [],
  },
  {
    id: "sv-n02",
    query: "What is the decommission schedule for a legacy data center?",
    relevant: [],
  },
  {
    id: "sv-n03",
    query: "How do we handle a cross-region failover of the primary database?",
    relevant: [],
  },
  {
    id: "sv-n04",
    query: "What is our policy on open-source license exceptions?",
    relevant: [],
  },
  {
    id: "sv-n05",
    query: "How do I request a hardware token for a contractor?",
    relevant: [],
  },
  {
    id: "sv-n06",
    query: "What is the travel reimbursement rate for the current year?",
    relevant: [],
  },
  {
    id: "sv-n07",
    query: "How do I set up a pension contribution plan for a new hire?",
    relevant: [],
  },
  {
    id: "sv-n08",
    query: "What is our approach to data residency for multi-region tenants?",
    relevant: [],
  },
];

/**
 * Bare-identifier queries: a ticket code, acronym, or filing name typed on
 * its own. These are what the keyword (sparse) arm of hybrid search exists
 * for, so the gate also checks that arm actually scored the expected document
 * — dense similarity alone must not be what carries them.
 */
export const EVAL_KEYWORD_QUESTIONS_SHARED_VOCAB: EvalQuestion[] = [
  { id: "sv-k01", query: "CHG-BACKFILL", relevant: ["ticket-codes"] },
  { id: "sv-k02", query: "ADV-ARCH", relevant: ["ticket-codes"] },
  {
    id: "sv-k03",
    query: "incident compliance portal",
    relevant: ["incident-notice"],
  },
  {
    id: "sv-k04",
    query: "ERB",
    relevant: ["alert-reference", "staff-onboarding"],
  },
];
