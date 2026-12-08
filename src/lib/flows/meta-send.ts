import {
  sendInteractiveButtons,
  sendInteractiveList,
  sendMediaMessage,
  sendTextMessage,
  type InteractiveButton,
  type InteractiveListSection,
  type MediaKind,
} from '@/lib/whatsapp/meta-api'
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive'
import { decrypt } from '@/lib/whatsapp/encryption'
import {
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils'
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity'
import { assertConversationInAccount } from '@/lib/whatsapp/conversation-scope'
import { supabaseAdmin } from './admin-client'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

// ------------------------------------------------------------
// Flows-side Meta sender (interactive variants).
//
// Mirrors src/lib/automations/meta-send.ts (engineSendText /
// engineSendTemplate) but emits interactive button + list messages.
// Kept separate from the automations file so the two engines don't
// fight over each other's shape — once both stabilize, the
// phone-variant retry + DB persistence are obvious extraction
// candidates into a shared base.
//
// PR #1 ships this in isolation: callers don't exist yet. PR #2
// brings the flow runner online and wires it up. Shipping it now
// keeps the foundation PR self-contained and unit-testable.
// ------------------------------------------------------------

/**
 * Resolve the account's Meta sending credentials: the phone number id
 * plus the DECRYPTED access token from `whatsapp_config`. The single
 * home for that decrypt step — callers outside this file (the AI
 * auto-reply's typing indicator) reuse it rather than growing a copy.
 */
export async function loadAccountMetaCredentials(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
): Promise<{ phoneNumberId: string; accessToken: string }> {
  const { data: config, error: configErr } = await db
    .from('whatsapp_config')
    .select('phone_number_id, access_token')
    .eq('account_id', accountId)
    .single()
  if (configErr || !config) {
    throw new Error(t('send.notConfigured'))
  }
  return {
    phoneNumberId: config.phone_number_id,
    accessToken: decrypt(config.access_token),
  }
}

interface SendContextArgs {
  accountId: string
  conversationId: string
  contactId: string
}

/**
 * Load contact address, verify conversation scope, and decrypt Meta credentials
 * in a single parallel round-trip instead of 3 sequential DB reads.
 */
async function loadSendContext(
  db: ReturnType<typeof supabaseAdmin>,
  args: SendContextArgs,
) {
  const [{ data: contact, error: contactErr }, , credentials] =
    await Promise.all([
      db
        .from('contacts')
        .select('id, phone, wa_user_id')
        .eq('id', args.contactId)
        .eq('account_id', args.accountId)
        .maybeSingle(),
      // Scope conversation to the account — see conversation-scope.ts (GHSA-m4fx-g6pr-hrw8).
      assertConversationInAccount(db, args.conversationId, args.accountId),
      loadAccountMetaCredentials(db, args.accountId),
    ])

  if (contactErr || !contact) {
    throw new Error(t('send.contactNotFound'))
  }

  // Phone number, or the business-scoped user ID when Meta has never
  // given us a number for this customer (issue #519).
  const sendTarget = resolveContactSendTarget(contact)
  if (!sendTarget) {
    throw new Error(
      t('send.noWhatsAppAddress', { phone: contact.phone || t('send.none') }),
    )
  }

  return {
    contactId: contact.id,
    sendTarget,
    ...credentials,
  }
}

interface DeliverAndPersistOptions extends SendContextArgs {
  contentType: string
  contentText: string | null
  previewText: string
  aiGenerated?: boolean
  interactivePayload?: InteractiveMessagePayload
  send: (args: {
    phoneNumberId: string
    accessToken: string
    to: string
  }) => Promise<string>
}

/**
 * Shared Flows delivery + persistence pipeline: parallel pre-send reads,
 * Meta phone-variant retry loop, and parallel post-send DB writes.
 */
async function deliverAndPersist(
  opts: DeliverAndPersistOptions,
): Promise<{ whatsapp_message_id: string }> {
  const db = supabaseAdmin()
  const { contactId, sendTarget, phoneNumberId, accessToken } =
    await loadSendContext(db, opts)

  const sanitized = sendTarget.target
  const variants = sendTarget.isPhone ? phoneVariants(sanitized) : [sanitized]
  let workingPhone = sanitized
  let waMessageId = ''
  let lastError: unknown = null
  for (const v of variants) {
    try {
      waMessageId = await opts.send({ phoneNumberId, accessToken, to: v })
      workingPhone = v
      lastError = null
      break
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!isRecipientNotAllowedError(msg)) throw err
      lastError = err
    }
  }
  if (lastError) throw lastError

  const nowIso = new Date().toISOString()
  const messageInsert: Record<string, unknown> = {
    conversation_id: opts.conversationId,
    sender_type: 'bot',
    content_type: opts.contentType,
    content_text: opts.contentText,
    message_id: waMessageId,
    status: 'sent',
  }
  if (opts.aiGenerated !== undefined) {
    messageInsert.ai_generated = opts.aiGenerated
  }
  if (opts.interactivePayload !== undefined) {
    messageInsert.interactive_payload = opts.interactivePayload
  }

  const writes: [
    PromiseLike<{ error: { message: string } | null }>,
    PromiseLike<unknown>,
    ...PromiseLike<unknown>[],
  ] = [
    db.from('messages').insert(messageInsert),
    db
      .from('conversations')
      .update({
        last_message_text: opts.previewText,
        last_message_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', opts.conversationId)
      .eq('account_id', opts.accountId),
  ]

  if (sendTarget.isPhone && workingPhone !== sanitized) {
    writes.push(
      db.from('contacts').update({ phone: workingPhone }).eq('id', contactId),
    )
  }

  const [msgResult] = await Promise.all(writes)
  if (msgResult.error) {
    throw new Error(t('send.dbInsertFailed', { message: msgResult.error.message }))
  }

  return { whatsapp_message_id: waMessageId }
}

interface SendTextEngineArgs {
  /** Account-level tenancy key. Drives contact + whatsapp_config
   *  lookups so a flow authored by user A still sends through the
   *  WhatsApp number user B saved on the same account. */
  accountId: string
  /** Original author of the flow — used for INSERT audit columns
   *  and for resolving the agent's identity in logs. Not consulted
   *  for tenancy. */
  userId: string
  conversationId: string
  contactId: string
  text: string
  /** Marks the persisted message row `ai_generated = true` so the inbox
   *  badges it as an AI reply. Only the auto-reply bot sets this;
   *  deterministic Flow/automation sends leave it false. */
  aiGenerated?: boolean
}

/**
 * Send a plain-text WhatsApp message from the Flows engine.
 *
 * Used by the runner's `send_message` and `collect_input` nodes —
 * both prompt the customer with text and either auto-advance (the
 * send_message case) or suspend awaiting a text reply (collect_input).
 */
export async function engineSendText(
  args: SendTextEngineArgs,
): Promise<{ whatsapp_message_id: string }> {
  return deliverAndPersist({
    accountId: args.accountId,
    conversationId: args.conversationId,
    contactId: args.contactId,
    contentType: 'text',
    contentText: args.text,
    previewText: args.text,
    aiGenerated: args.aiGenerated ?? false,
    send: async ({ phoneNumberId, accessToken, to }) => {
      const r = await sendTextMessage({
        phoneNumberId,
        accessToken,
        to,
        text: args.text,
      })
      return r.messageId
    },
  })
}

interface SendMediaEngineArgs {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  kind: MediaKind
  /** Public URL Meta fetches at send time. */
  link: string
  caption?: string
  /** Document-only; ignored by Meta for image/video. */
  filename?: string
}

/**
 * Send an image / video / document from the Flows engine.
 *
 * Used by the runner's `send_media` node. Auto-advances after the
 * send lands (same suspend semantics as send_message).
 */
export async function engineSendMedia(
  args: SendMediaEngineArgs,
): Promise<{ whatsapp_message_id: string }> {
  // content_type='image'|'video'|'document' — these are already in the
  // messages_content_type_check constraint (migration 001 + 010).
  // content_text carries the caption (or empty) so the conversation
  // list preview shows something meaningful when the user glances at it.
  return deliverAndPersist({
    accountId: args.accountId,
    conversationId: args.conversationId,
    contactId: args.contactId,
    contentType: args.kind,
    contentText: args.caption ?? null,
    previewText: args.caption?.trim() || `[${args.kind}]`,
    send: async ({ phoneNumberId, accessToken, to }) => {
      const r = await sendMediaMessage({
        phoneNumberId,
        accessToken,
        to,
        kind: args.kind,
        link: args.link,
        caption: args.caption,
        filename: args.filename,
      })
      return r.messageId
    },
  })
}

interface SendInteractiveButtonsEngineArgs {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  bodyText: string
  buttons: InteractiveButton[]
  headerText?: string
  footerText?: string
}

interface SendInteractiveListEngineArgs {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  bodyText: string
  buttonLabel: string
  sections: InteractiveListSection[]
  headerText?: string
  footerText?: string
}

/**
 * Send an interactive-button WhatsApp message from the Flows engine.
 *
 * Persists the outgoing message to `messages` with
 * `content_type='interactive'` and `sender_type='bot'` so the inbox
 * surfaces it with the "Button reply" affordance and the conversation
 * thread reflects the bot's prompt.
 *
 * Returns the Meta message id so the caller (engine) can stash it on
 * the `flow_runs.last_prompt_message_id` field for later reference.
 */
export async function engineSendInteractiveButtons(
  args: SendInteractiveButtonsEngineArgs,
): Promise<{ whatsapp_message_id: string }> {
  return sendInteractiveViaMeta({ ...args, kind: 'buttons' })
}

/**
 * Send an interactive-list WhatsApp message from the Flows engine.
 * Used when the flow needs more than 3 options (Meta's button cap).
 */
export async function engineSendInteractiveList(
  args: SendInteractiveListEngineArgs,
): Promise<{ whatsapp_message_id: string }> {
  return sendInteractiveViaMeta({ ...args, kind: 'list' })
}

type SendInput =
  | (SendInteractiveButtonsEngineArgs & { kind: 'buttons' })
  | (SendInteractiveListEngineArgs & { kind: 'list' })

async function sendInteractiveViaMeta(
  input: SendInput,
): Promise<{ whatsapp_message_id: string }> {
  // We do NOT set interactive_reply_id here — that column is reserved
  // for the customer's tap on this message, populated by the webhook
  // when their reply arrives. We DO persist the structured payload so
  // the inbox thread re-renders the buttons/rows the bot sent (round-
  // trip), matching the composer + automation send paths.
  const interactivePayload: InteractiveMessagePayload =
    input.kind === 'buttons'
      ? {
          kind: 'buttons',
          body: input.bodyText,
          header: input.headerText,
          footer: input.footerText,
          buttons: input.buttons,
        }
      : {
          kind: 'list',
          body: input.bodyText,
          header: input.headerText,
          footer: input.footerText,
          button_label: input.buttonLabel,
          sections: input.sections,
        }

  return deliverAndPersist({
    accountId: input.accountId,
    conversationId: input.conversationId,
    contactId: input.contactId,
    contentType: 'interactive',
    contentText: input.bodyText,
    previewText: input.bodyText,
    interactivePayload,
    send: async ({ phoneNumberId, accessToken, to }) => {
      if (input.kind === 'buttons') {
        const r = await sendInteractiveButtons({
          phoneNumberId,
          accessToken,
          to,
          bodyText: input.bodyText,
          buttons: input.buttons,
          headerText: input.headerText,
          footerText: input.footerText,
        })
        return r.messageId
      }
      const r = await sendInteractiveList({
        phoneNumberId,
        accessToken,
        to,
        bodyText: input.bodyText,
        buttonLabel: input.buttonLabel,
        sections: input.sections,
        headerText: input.headerText,
        footerText: input.footerText,
      })
      return r.messageId
    },
  })
}
