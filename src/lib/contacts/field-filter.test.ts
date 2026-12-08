import { describe, expect, it } from 'vitest';
import type { CustomField } from '@/types';

import {
  buildContactFieldEntries,
  getContactFieldValue,
  intersectContactIdSets,
  sortCustomFields,
} from './field-filter';

function field(id: string, field_name: string): CustomField {
  return {
    id,
    account_id: 'acc-1',
    user_id: 'u-1',
    field_name,
    field_type: 'text',
    created_at: '2026-01-01T00:00:00Z',
  };
}

describe('sortCustomFields', () => {
  it('places flow qualification fields in logical order before alphabetical extras', () => {
    const sorted = sortCustomFields([
      field('1', 'Zebra Note'),
      field('2', 'Project Status'),
      field('3', 'Role'),
      field('4', 'BHK'),
      field('5', 'Project Type'),
      field('6', 'Alpha'),
    ]);

    expect(sorted.map((f) => f.field_name)).toEqual([
      'Role',
      'Project Type',
      'BHK',
      'Project Status',
      'Alpha',
      'Zebra Note',
    ]);
  });
});

describe('intersectContactIdSets', () => {
  it('intersects multiple filter result lists with AND semantics', () => {
    expect(intersectContactIdSets([])).toEqual([]);
    expect(intersectContactIdSets([['c1', 'c2', 'c3'], []])).toEqual([]);
    expect(
      intersectContactIdSets([
        ['c1', 'c2', 'c3'],
        ['c2', 'c3', 'c4'],
        ['c3', 'c1'],
      ]),
    ).toEqual(['c3']);
  });
});

describe('buildContactFieldEntries', () => {
  it('omits empty values and keeps ordered field labels', () => {
    const fields = sortCustomFields([
      field('f-bhk', 'BHK'),
      field('f-role', 'Role'),
      field('f-loc', 'Location'),
    ]);

    expect(
      buildContactFieldEntries(fields, {
        'f-role': 'Customer',
        'f-bhk': '3BHK',
        'f-loc': '   ',
      }),
    ).toEqual([
      { fieldId: 'f-role', fieldName: 'Role', value: 'Customer' },
      { fieldId: 'f-bhk', fieldName: 'BHK', value: '3BHK' },
    ]);
  });
});

describe('getContactFieldValue', () => {
  it('matches field names case-insensitively and returns null when absent', () => {
    const entries = [
      { fieldId: 'f-role', fieldName: 'Role', value: 'Customer' },
      { fieldId: 'f-bhk', fieldName: 'BHK', value: '2BHK' },
    ];
    expect(getContactFieldValue(entries, 'role')).toBe('Customer');
    expect(getContactFieldValue(entries, 'BHK')).toBe('2BHK');
    expect(getContactFieldValue(entries, 'Location')).toBeNull();
    expect(getContactFieldValue(undefined, 'Role')).toBeNull();
  });
});
