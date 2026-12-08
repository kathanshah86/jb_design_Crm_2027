import type { CustomField } from '@/types';

export interface ContactFieldEntry {
  fieldId: string;
  fieldName: string;
  value: string;
}

const PREFERRED_FIELD_ORDER = [
  'role',
  'project type',
  'bhk',
  'sq. ft.',
  'project status',
  'location',
  'products',
  'contact details',
  'additional details',
];

function fieldSortRank(name: string): number {
  const idx = PREFERRED_FIELD_ORDER.indexOf(name.trim().toLowerCase());
  return idx === -1 ? PREFERRED_FIELD_ORDER.length : idx;
}

/**
 * Sort custom fields so primary lead-qualification fields (Role, Project Type,
 * BHK, Sq. Ft., Project Status, Location, Products...) appear first in a natural
 * reading order, with any extra custom fields sorted alphabetically after them.
 */
export function sortCustomFields(fields: CustomField[]): CustomField[] {
  return [...fields].sort((a, b) => {
    const rankDiff = fieldSortRank(a.field_name) - fieldSortRank(b.field_name);
    if (rankDiff !== 0) return rankDiff;
    return a.field_name.localeCompare(b.field_name);
  });
}

/**
 * Intersect non-empty per-filter contact_id arrays (`AND` semantics across
 * different filters). Returns `[]` if `groups` is empty or any group yields no match.
 */
export function intersectContactIdSets(groups: readonly (readonly string[])[]): string[] {
  if (groups.length === 0) return [];
  let acc = new Set(groups[0]);
  for (let i = 1; i < groups.length; i += 1) {
    if (acc.size === 0) return [];
    const current = new Set(groups[i]);
    const next = new Set<string>();
    for (const id of acc) {
      if (current.has(id)) next.add(id);
    }
    acc = next;
  }
  return Array.from(acc);
}

/**
 * Build ordered, non-empty field entries for a contact from custom_fields and
 * contact_custom_values rows.
 */
export function buildContactFieldEntries(
  orderedFields: readonly CustomField[],
  valuesByFieldId: Record<string, string>,
): ContactFieldEntry[] {
  const entries: ContactFieldEntry[] = [];
  for (const field of orderedFields) {
    const raw = valuesByFieldId[field.id];
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    entries.push({
      fieldId: field.id,
      fieldName: field.field_name,
      value: trimmed,
    });
  }
  return entries;
}

/**
 * Look up a contact's value for a custom field by its field name
 * (case-insensitive), returning `null` if absent.
 */
export function getContactFieldValue(
  details: readonly ContactFieldEntry[] | undefined,
  fieldName: string,
): string | null {
  if (!details || details.length === 0) return null;
  const target = fieldName.trim().toLowerCase();
  const match = details.find(
    (entry) => entry.fieldName.trim().toLowerCase() === target,
  );
  return match?.value ?? null;
}
