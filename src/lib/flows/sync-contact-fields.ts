import type { SupabaseClient } from '@supabase/supabase-js';

const VAR_LABEL_MAP: Record<string, string> = {
  role: 'Role',
  project_type: 'Project Type',
  bhk: 'BHK',
  sq_ft: 'Sq. Ft.',
  sqft: 'Sq. Ft.',
  project_status: 'Project Status',
  location: 'Location',
  customer_location: 'Location',
  vendor_location: 'Location',
  products: 'Products',
  vendor_products: 'Products',
  contact_details: 'Contact Details',
  vendor_contact: 'Contact Details',
  additional_details: 'Additional Details',
  customer_details: 'Additional Details',
  vendor_details: 'Additional Details',
};

const CONTACT_NAME_KEYS = new Set(['user_name', 'name', 'full_name']);
const CONTACT_COLUMN_KEYS = new Set(['email', 'company']);

/**
 * Derive a stable variable key for a flow node when the node itself didn't
 * specify `var_key` explicitly (e.g. `ask_project_type` -> `project_type`).
 */
export function deriveFlowVarKey(nodeKey: string, explicitVarKey?: string): string {
  const trimmedExplicit = explicitVarKey?.trim();
  if (trimmedExplicit) return trimmedExplicit;
  const stripped = nodeKey.replace(/^ask_/, '').trim();
  return stripped || nodeKey;
}

/**
 * Convert a flow var key into a clean human-readable CRM Custom Field label.
 */
export function flowVarToFieldLabel(varKey: string): string {
  const normalized = varKey.trim().toLowerCase();
  if (VAR_LABEL_MAP[normalized]) return VAR_LABEL_MAP[normalized];
  return normalized
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export interface SyncFlowAnswerArgs {
  db: SupabaseClient;
  accountId: string;
  userId: string;
  contactId: string | null;
  varKey: string;
  value: string;
}

/**
 * Persist a flow answer (button choice, list selection, or text input) directly
 * onto the CRM contact record (`contacts.name`/`email`/`company` or
 * `custom_fields` + `contact_custom_values`).
 *
 * Non-fatal by design: a DB hiccup here must never stall the customer's flow.
 */
export async function syncFlowAnswerToContact(
  args: SyncFlowAnswerArgs,
): Promise<void> {
  const value = args.value.trim();
  if (!args.contactId || !value) return;

  const key = args.varKey.trim().toLowerCase();
  if (!key) return;

  try {
    if (CONTACT_NAME_KEYS.has(key)) {
      await args.db
        .from('contacts')
        .update({ name: value, updated_at: new Date().toISOString() })
        .eq('id', args.contactId)
        .eq('account_id', args.accountId);
      return;
    }

    if (CONTACT_COLUMN_KEYS.has(key)) {
      await args.db
        .from('contacts')
        .update({ [key]: value, updated_at: new Date().toISOString() })
        .eq('id', args.contactId)
        .eq('account_id', args.accountId);
      return;
    }

    const label = flowVarToFieldLabel(key);
    if (!label) return;

    const { data: existingFields } = await args.db
      .from('custom_fields')
      .select('id, field_name')
      .eq('account_id', args.accountId);

    const matchedField = (
      (existingFields ?? []) as Array<{ id: string; field_name: string }>
    ).find((f) => f.field_name.trim().toLowerCase() === label.toLowerCase());

    let fieldId = matchedField?.id;
    if (!fieldId) {
      const { data: createdField, error: createFieldErr } = await args.db
        .from('custom_fields')
        .insert({
          account_id: args.accountId,
          user_id: args.userId,
          field_name: label,
          field_type: 'text',
        })
        .select('id')
        .maybeSingle();

      if (createFieldErr) {
        console.error(
          '[flows] syncFlowAnswerToContact create custom_field error:',
          createFieldErr.message,
        );
        return;
      }
      fieldId = (createdField as { id?: string } | null)?.id;
    }

    if (!fieldId) return;

    const { data: existingValue } = await args.db
      .from('contact_custom_values')
      .select('id')
      .eq('contact_id', args.contactId)
      .eq('custom_field_id', fieldId)
      .maybeSingle();

    const existingValueId = (existingValue as { id?: string } | null)?.id;
    if (existingValueId) {
      await args.db
        .from('contact_custom_values')
        .update({ value })
        .eq('id', existingValueId);
      return;
    }

    const { error: insertValErr } = await args.db
      .from('contact_custom_values')
      .insert({
        contact_id: args.contactId,
        custom_field_id: fieldId,
        value,
      });

    if (insertValErr?.message?.includes('duplicate key')) {
      await args.db
        .from('contact_custom_values')
        .update({ value })
        .eq('contact_id', args.contactId)
        .eq('custom_field_id', fieldId);
    }
  } catch (err) {
    console.error(
      '[flows] syncFlowAnswerToContact unexpected error:',
      err instanceof Error ? err.message : err,
    );
  }
}
