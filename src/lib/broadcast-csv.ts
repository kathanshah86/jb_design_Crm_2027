/**
 * CSV → broadcast audience.
 *
 * The broadcast wizard's "Upload CSV" audience type needs a
 * `{ phone, name }[]` list, which is a narrower shape than the
 * contacts importer's. Rather than re-parse, this reuses the shared
 * `parseContactCsv` + `dedupeByPhone` so a CSV that imports cleanly on
 * the Contacts page also broadcasts cleanly (issue #512).
 *
 * De-duplication happens HERE, on the normalized number, because the
 * downstream contact upsert inserts against a UNIQUE index on
 * (account_id, phone_normalized) (migration 022). Two spellings of the
 * same number in one file ("+1 555-0100" and "15550100") would
 * otherwise reach that index as separate inserts and fail the whole
 * broadcast with a constraint error.
 *
 * Pure and unit-tested: the wizard is a client component and
 * `vitest.config.ts` runs `environment: "node"` with no jsdom, so the
 * logic has to live outside the component to be testable.
 */

import { dedupeByPhone } from '@/lib/contacts/dedupe';
import { parseContactCsv } from '@/lib/contacts/parse-contact-csv';
import type { Contact } from '@/types';

/** The shape the wizard hands to `createAndSendBroadcast`. */
export interface BroadcastCsvContact {
  phone: string;
  name?: string;
}

export interface BroadcastVariableMapping {
  type: 'static' | 'field' | 'custom_field';
  value: string;
}

const NAME_VARIABLE_KEYS = new Set([
  'name',
  'full_name',
  'fullname',
  'customer_name',
  'customername',
  'first_name',
  'firstname',
  'contact_name',
  'contactname',
  'client_name',
  'clientname',
]);

/**
 * Automatically map unmapped name placeholders (or positional `{{1}}` when
 * no explicit name key exists) to `Contact Field -> Name` whenever an
 * uploaded CSV supplies a `name` column with values. Never overwrites a
 * variable the user has already configured.
 */
export function autoMapCsvNameVariables(
  variableKeys: string[],
  currentVariables: Record<string, BroadcastVariableMapping>,
  csvContacts?: BroadcastCsvContact[],
): {
  nextVariables: Record<string, BroadcastVariableMapping>;
  autoMappedKeys: string[];
} {
  const hasCsvNames = Boolean(csvContacts?.some((c) => Boolean(c.name?.trim())));
  if (!hasCsvNames || variableKeys.length === 0) {
    return { nextVariables: currentVariables, autoMappedKeys: [] };
  }

  const normalizedKeys = variableKeys.map((k) => ({
    raw: k,
    lower: k.trim().toLowerCase(),
  }));

  const explicitNameTargets = normalizedKeys.filter(({ lower }) =>
    NAME_VARIABLE_KEYS.has(lower),
  );
  const targets =
    explicitNameTargets.length > 0
      ? explicitNameTargets
      : normalizedKeys.filter(({ lower }) => lower === '1');

  const autoMappedKeys: string[] = [];
  const nextVariables: Record<string, BroadcastVariableMapping> = {
    ...currentVariables,
  };

  for (const { raw } of targets) {
    const existing = nextVariables[raw];
    if (!existing || !existing.value?.trim()) {
      nextVariables[raw] = { type: 'field', value: 'name' };
      autoMappedKeys.push(raw);
    }
  }

  return {
    nextVariables: autoMappedKeys.length > 0 ? nextVariables : currentVariables,
    autoMappedKeys,
  };
}

/**
 * Overlay non-empty CSV names onto resolved `Contact` records so template
 * variable substitution always uses the name uploaded in the CSV (even if
 * the phone number already existed in CRM with a blank or different name).
 */
export function mergeCsvNamesOntoContacts(
  contacts: Contact[],
  csvRows: BroadcastCsvContact[],
  normalizePhoneKey: (phone: string) => string,
): Contact[] {
  if (contacts.length === 0 || csvRows.length === 0) return contacts;

  const csvNameByKey = new Map<string, string>();
  for (const row of csvRows) {
    const key = normalizePhoneKey(row.phone);
    const trimmed = row.name?.trim();
    if (key && trimmed && !csvNameByKey.has(key)) {
      csvNameByKey.set(key, trimmed);
    }
  }

  if (csvNameByKey.size === 0) return contacts;

  return contacts.map((contact) => {
    const key = normalizePhoneKey(contact.phone ?? '');
    const csvName = key ? csvNameByKey.get(key) : undefined;
    if (!csvName) return contact;
    return { ...contact, name: csvName };
  });
}

export type BroadcastCsvError =
  /** No `phone` header — the one column we can't work without. */
  | 'missing_phone_column'
  /** Header was fine, but not one row carried a usable number. */
  | 'no_valid_rows';

export type ParseBroadcastCsvResult =
  | {
      ok: true;
      contacts: BroadcastCsvContact[];
      /** Rows dropped as same-number repeats. */
      duplicates: number;
      /**
       * Rows dropped because the number is blank or lacks a leading `+`
       * and country code (issue #586). The wizard warns about these so
       * a CSV of national-format numbers doesn't silently shrink.
       */
      invalid: number;
    }
  | { ok: false; error: BroadcastCsvError };

export function parseBroadcastCsv(text: string): ParseBroadcastCsvResult {
  const { rows, hasPhoneColumn } = parseContactCsv(text);

  if (!hasPhoneColumn) return { ok: false, error: 'missing_phone_column' };

  const { unique, duplicates, invalid } = dedupeByPhone(rows);
  if (unique.length === 0) return { ok: false, error: 'no_valid_rows' };

  return {
    ok: true,
    // Drop email/company/tags: the broadcast audience only addresses
    // people, and `name` is the sole field template variables can map.
    contacts: unique.map(({ phone, name }) =>
      name ? { phone, name } : { phone }
    ),
    duplicates,
    invalid,
  };
}
