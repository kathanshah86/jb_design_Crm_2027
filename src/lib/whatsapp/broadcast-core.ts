// ============================================================
// Public-API broadcast core.
//
// Splits a broadcast into two phases so the HTTP route can persist +
// acknowledge fast and fan out afterwards (in `after()`):
//
//   createBroadcast()  — validate, resolve contacts, insert the
//                        `broadcasts` row + `broadcast_recipients`
//                        rows (status 'pending'), return a plan.
//   deliverBroadcast() — send each recipient's template via Meta
//                        (phone-variant retry), stamp each recipient
//                        row + the aggregate counts, finalize status.
//
// Recipient rows carry `whatsapp_message_id`, so the inbound webhook's
// status handler (which matches on that column) updates delivered/read
// for API broadcasts exactly as it does for dashboard ones.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { sendTemplateMessage } from '@/lib/whatsapp/meta-api';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  parseInternationalPhone,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import {
  isPaymentIssueError,
  isRateLimitError,
} from '@/lib/whatsapp/broadcast-failure';
import type { MessageTemplate } from '@/types';
import { findOrCreateContact } from '@/lib/api/v1/contacts';

export { isPaymentIssueError, isRateLimitError };

/** Thrown by createBroadcast on a caller-visible failure; route maps it. */
export class BroadcastError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'BroadcastError';
    this.code = code;
    this.status = status;
  }
}

export interface BroadcastRecipientInput {
  /** E.164 phone. */
  to: string;
  /** Positional body params for the template ({{1}}, {{2}}…). */
  params?: string[];
}

export interface CreateBroadcastParams {
  name?: string | null;
  templateName: string;
  templateLanguage?: string | null;
  recipients: BroadcastRecipientInput[];
}

interface PlannedRecipient {
  recipientRowId: string;
  phone: string;
  params: string[];
}

export interface BroadcastPlan {
  broadcastId: string;
  templateName: string;
  templateLanguage: string;
  phoneNumberId: string;
  accessToken: string;
  templateRow: MessageTemplate | null;
  headerMediaUrl?: string;
  planned: PlannedRecipient[];
  /** Phones rejected up front (invalid E.164) — counted as failed. */
  rejected: number;
}

export interface CreatedBroadcastPlan extends BroadcastPlan {
  duplicates: number;
}

const MAX_RECIPIENTS = 1000;
const DEFAULT_MAX_DURATION_MS = 220_000;
const DEFAULT_CONCURRENCY = 5;
const DEFAULT_BATCH_DELAY_MS = 300;
const DEFAULT_CONSECUTIVE_RATE_LIMIT_STOP = 3;
const DEFAULT_WEBHOOK_CHECK_EVERY = 20;
const DEFAULT_WEBHOOK_RATE_LIMIT_STOP = 5;
const DEFAULT_WEBHOOK_PAYMENT_STOP = 3;

export interface DeliverBroadcastOptions {
  /** Soft wall-clock budget so server passes exit cleanly before Vercel timeout. */
  maxDurationMs?: number;
  /** Parallel Meta requests per micro-batch. */
  concurrency?: number;
  /** Pause between micro-batches (ms). */
  batchDelayMs?: number;
  /** Check DB for async webhook 130429 / 131042 failures every N recipients (0 disables). */
  checkWebhookRateLimitEvery?: number;
  /** Pause if Meta returns this many consecutive/webhook rate-limit errors. */
  rateLimitStopThreshold?: number;
  now?: () => number;
}

export interface DeliverBroadcastResult {
  attempted: number;
  sent: number;
  failed: number;
  stoppedReason: 'completed' | 'time_budget' | 'rate_limit' | 'payment_issue';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function detectWebhookAccountStop(
  db: SupabaseClient,
  broadcastId: string,
  sinceIso: string,
  rateLimitThreshold: number,
  paymentThreshold: number,
): Promise<'rate_limit' | 'payment_issue' | null> {
  try {
    const query = db
      .from('broadcast_recipients')
      .select('error_message, sent_at')
      .eq('broadcast_id', broadcastId)
      .eq('status', 'failed');
    if (typeof query.gte !== 'function') return null;
    const { data } = await query.gte('sent_at', sinceIso).limit(50);
    if (!Array.isArray(data)) return null;
    let rateLimitedCount = 0;
    let paymentIssueCount = 0;
    for (const row of data as Array<{ error_message?: string | null }>) {
      if (isPaymentIssueError(row?.error_message)) paymentIssueCount += 1;
      else if (isRateLimitError(row?.error_message)) rateLimitedCount += 1;
    }
    if (paymentIssueCount >= paymentThreshold) return 'payment_issue';
    if (rateLimitedCount >= rateLimitThreshold) return 'rate_limit';
    return null;
  } catch {
    return null;
  }
}

/**
 * Validate + persist a broadcast, resolving each recipient to a
 * contact. Returns a plan for {@link deliverBroadcast}. Throws
 * {@link BroadcastError} on bad input / missing config / a malformed
 * template / a DB failure — nothing is sent in this phase.
 */
export async function createBroadcast(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  params: CreateBroadcastParams
): Promise<CreatedBroadcastPlan> {
  const { name, templateName, recipients } = params;

  if (!templateName) {
    throw new BroadcastError('bad_request', "'template_name' is required", 400);
  }
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new BroadcastError(
      'bad_request',
      "'recipients' must be a non-empty array of { to, params? }",
      400
    );
  }
  if (recipients.length > MAX_RECIPIENTS) {
    throw new BroadcastError(
      'bad_request',
      `A broadcast is capped at ${MAX_RECIPIENTS} recipients per request; split larger sends`,
      400
    );
  }

  // Config (fail fast + provides the audit trail owner already resolved
  // by the caller). Meta send needs phone_number_id + decrypted token.
  const { data: config, error: configError } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .single();
  if (configError || !config) {
    throw new BroadcastError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }
  const accessToken = decrypt(config.access_token);

  // Template row (once) for header/button components; guard a
  // malformed local row rather than N identical opaque failures.
  const resolvedTemplate = await resolveTemplateRow(
    db,
    accountId,
    templateName,
    params.templateLanguage
  );
  if (resolvedTemplate.malformed) {
    throw new BroadcastError(
      'template_malformed',
      'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before broadcasting.',
      500
    );
  }
  const templateRow = resolvedTemplate.row;

  // Resolve each recipient to a contact. Invalid phones are dropped
  // (counted as rejected) rather than aborting the whole broadcast.
  // `to` is raw integrator input, so the leading `+` is required — a
  // national-format number would otherwise be delivered to whichever
  // country its leading digits spell (issue #586).
  const resolved: { contactId: string; phone: string; params: string[] }[] = [];
  let rejected = 0;
  for (const r of recipients) {
    const to = typeof r.to === 'string' ? r.to : '';
    const sanitized = parseInternationalPhone(to);
    if (!sanitized) {
      rejected++;
      continue;
    }
    const { id } = await findOrCreateContact(db, accountId, auditUserId, {
      phone: to,
    });
    resolved.push({
      contactId: id,
      phone: sanitized,
      params: Array.isArray(r.params)
        ? r.params.filter((p): p is string => typeof p === 'string')
        : [],
    });
  }

  // Collapse recipients that resolved to the SAME contact (the caller
  // listed a phone twice, or two numbers fuzzy-matched to one contact).
  // Keep the first occurrence so the contact is messaged once and its
  // params aren't silently overwritten by a later duplicate — and so
  // the row↔params pairing below (keyed by contact_id) is unambiguous.
  const seenContact = new Set<string>();
  const deduped = resolved.filter((r) => {
    if (seenContact.has(r.contactId)) return false;
    seenContact.add(r.contactId);
    return true;
  });

  if (deduped.length === 0) {
    throw new BroadcastError(
      'bad_request',
      'No recipients had a valid international phone number (leading + and country code, e.g. +14155550123)',
      400
    );
  }

  // Persist the broadcast + its recipients. The count columns
  // (sent/delivered/read/replied/failed) are owned by the DB aggregate
  // trigger (migrations 003/005) and derived purely from
  // broadcast_recipients rows — we deliberately do NOT seed them here
  // (a manual value would be clobbered by the trigger on the first
  // recipient change). `rejected` phones have no recipient row, so they
  // are reported to the caller in the POST response, not in these
  // persisted counts.
  // Insert the parent broadcast and its recipient rows in ONE transaction
  // (migration 037's create_broadcast_with_recipients). Previously these
  // were two separate inserts: if the recipient insert failed, the parent
  // was already persisted with status 'sending' and no recipients, leaving
  // an orphaned campaign that looked like it was sending but had no
  // delivery plan (issue #370). The function body is atomic, so a recipient
  // failure now rolls the parent back and nothing orphaned survives.
  const { data: createdRows, error: createErr } = await db.rpc(
    'create_broadcast_with_recipients',
    {
      p_account_id: accountId,
      p_user_id: auditUserId,
      p_name: name || `API broadcast (${templateName})`,
      p_template_name: templateName,
      p_template_language: resolvedTemplate.language,
      p_total_recipients: deduped.length,
      p_contact_ids: deduped.map((r) => r.contactId),
      // Frozen per-recipient params (migration 038) — without them a
      // resume of this broadcast has no way to reconstruct {{1}}.
      p_template_params: deduped.map((r) => r.params),
    }
  );
  if (createErr || !createdRows || createdRows.length === 0) {
    console.error('[broadcast-core] create broadcast error:', createErr);
    throw new BroadcastError('internal', 'Failed to create broadcast', 500);
  }

  const broadcastId = createdRows[0].broadcast_id as string;

  // Pair each inserted recipient row back to its phone/params by
  // contact_id — unambiguous now that duplicates are collapsed.
  const byContact = new Map(deduped.map((r) => [r.contactId, r]));
  const planned: PlannedRecipient[] = createdRows.map(
    (row: { recipient_id: string; contact_id: string }) => {
      const r = byContact.get(row.contact_id)!;
      return { recipientRowId: row.recipient_id, phone: r.phone, params: r.params };
    }
  );

  return {
    broadcastId,
    templateName,
    templateLanguage: resolvedTemplate.language,
    phoneNumberId: config.phone_number_id,
    accessToken,
    templateRow,
    planned,
    rejected,
    duplicates: resolved.length - deduped.length,
  };
}

/**
 * Fan out a {@link BroadcastPlan}: send each recipient's template
 * (phone-variant retry) and stamp its `broadcast_recipients` row.
 * Best-effort per recipient — one failure never aborts the rest.
 * Designed to run inside `after()`.
 *
 * The per-status count columns on `broadcasts` are owned by the DB
 * aggregate trigger (migrations 003/005): each recipient-row update
 * below advances them automatically, and later Meta delivery/read
 * webhooks keep advancing them. We therefore never write those columns
 * here — only the terminal `status` — otherwise a manual value would
 * race and clobber the trigger-maintained counts.
 */
export async function deliverBroadcast(
  db: SupabaseClient,
  plan: BroadcastPlan,
  options: DeliverBroadcastOptions = {},
): Promise<DeliverBroadcastResult> {
  const now = options.now ?? (() => Date.now());
  const startedAtMs = now();
  const startedAtIso = new Date(startedAtMs).toISOString();
  const maxDurationMs = options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const batchDelayMs = options.batchDelayMs ?? DEFAULT_BATCH_DELAY_MS;
  const checkWebhookEvery =
    options.checkWebhookRateLimitEvery ?? DEFAULT_WEBHOOK_CHECK_EVERY;
  const webhookStopThreshold =
    options.rateLimitStopThreshold ?? DEFAULT_WEBHOOK_RATE_LIMIT_STOP;

  let attempted = 0;
  let sent = 0;
  let failed = 0;
  let consecutiveRateLimits = 0;
  let consecutivePaymentIssues = 0;
  let sinceLastWebhookCheck = 0;
  let stoppedReason: DeliverBroadcastResult['stoppedReason'] = 'completed';

  const sendOne = async (
    recipient: PlannedRecipient,
  ): Promise<{ ok: boolean; rateLimited: boolean; paymentIssue: boolean }> => {
    const variants = phoneVariants(recipient.phone);
    let sentMessageId: string | null = null;
    let lastError: string | null = null;

    for (const variant of variants) {
      try {
        const result = await sendTemplateMessage({
          phoneNumberId: plan.phoneNumberId,
          accessToken: plan.accessToken,
          to: variant,
          templateName: plan.templateName,
          language: plan.templateLanguage,
          template: plan.templateRow ?? undefined,
          ...(plan.headerMediaUrl
            ? { messageParams: { headerMediaUrl: plan.headerMediaUrl } }
            : {}),
          params: recipient.params,
        });
        sentMessageId = result.messageId;
        lastError = null;
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        lastError = message;
        // Only a "recipient not allowed" error is worth another variant.
        if (!isRecipientNotAllowedError(message)) break;
      }
    }

    if (sentMessageId) {
      await db
        .from('broadcast_recipients')
        .update({
          status: 'sent',
          sent_at: new Date().toISOString(),
          whatsapp_message_id: sentMessageId,
          error_message: null,
        })
        .eq('id', recipient.recipientRowId);
      return { ok: true, rateLimited: false, paymentIssue: false };
    }

    await db
      .from('broadcast_recipients')
      .update({
        status: 'failed',
        error_message: lastError || 'Unknown error',
      })
      .eq('id', recipient.recipientRowId);
    return {
      ok: false,
      rateLimited: isRateLimitError(lastError),
      paymentIssue: isPaymentIssueError(lastError),
    };
  };

  for (let i = 0; i < plan.planned.length; i += concurrency) {
    if (maxDurationMs > 0 && now() - startedAtMs >= maxDurationMs) {
      stoppedReason = 'time_budget';
      break;
    }

    if (
      checkWebhookEvery > 0 &&
      sinceLastWebhookCheck >= checkWebhookEvery
    ) {
      sinceLastWebhookCheck = 0;
      const webhookStop = await detectWebhookAccountStop(
        db,
        plan.broadcastId,
        startedAtIso,
        webhookStopThreshold,
        DEFAULT_WEBHOOK_PAYMENT_STOP,
      );
      if (webhookStop) {
        stoppedReason = webhookStop;
        break;
      }
    }

    const slice = plan.planned.slice(i, i + concurrency);
    const outcomes = await Promise.all(slice.map(sendOne));

    for (const outcome of outcomes) {
      attempted += 1;
      sinceLastWebhookCheck += 1;
      if (outcome.ok) {
        sent += 1;
        consecutiveRateLimits = 0;
        consecutivePaymentIssues = 0;
      } else {
        failed += 1;
        if (outcome.paymentIssue) {
          consecutivePaymentIssues += 1;
        } else if (outcome.rateLimited) {
          consecutiveRateLimits += 1;
        }
      }
    }

    if (consecutivePaymentIssues >= DEFAULT_CONSECUTIVE_RATE_LIMIT_STOP) {
      stoppedReason = 'payment_issue';
      break;
    }
    if (consecutiveRateLimits >= DEFAULT_CONSECUTIVE_RATE_LIMIT_STOP) {
      stoppedReason = 'rate_limit';
      break;
    }

    if (batchDelayMs > 0 && i + concurrency < plan.planned.length) {
      await sleep(batchDelayMs);
    }
  }

  await finalizeBroadcastStatus(db, plan.broadcastId);
  return { attempted, sent, failed, stoppedReason };
}

/**
 * Flip a broadcast out of `sending` once no recipient is left pending.
 *
 * Derived from the recipient rows rather than from a counter local to
 * one delivery pass: a resume (issue #472) delivers only the leftovers,
 * so "nothing sent *this* pass" must not mark a campaign failed when
 * 800 of its 1 000 recipients went out earlier. `failed` means every
 * single recipient failed; anything else that reached Meta is `sent`,
 * with the per-recipient failures visible in `failed_count`.
 *
 * Per-status counts stay trigger-owned (migrations 003/005) — only the
 * terminal `status` is written here.
 */
export async function finalizeBroadcastStatus(
  db: SupabaseClient,
  broadcastId: string
): Promise<void> {
  const countWhere = async (status: string): Promise<number> => {
    const { count } = await db
      .from('broadcast_recipients')
      .select('id', { count: 'exact', head: true })
      .eq('broadcast_id', broadcastId)
      .eq('status', status);
    return count ?? 0;
  };

  // Still work outstanding (a capped resume pass) — leave it 'sending'
  // so the UI keeps offering Resume.
  if ((await countWhere('pending')) > 0) return;

  const failed = await countWhere('failed');
  const { count: total } = await db
    .from('broadcast_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', broadcastId);

  await db
    .from('broadcasts')
    .update({
      status: failed > 0 && failed === (total ?? 0) ? 'failed' : 'sent',
      updated_at: new Date().toISOString(),
    })
    .eq('id', broadcastId);
}
