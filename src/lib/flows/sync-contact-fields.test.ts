import { describe, expect, it } from 'vitest';

import { createFakeDb, type FakeTables } from './fake-db.test-helper';
import {
  deriveFlowVarKey,
  flowVarToFieldLabel,
  syncFlowAnswerToContact,
} from './sync-contact-fields';

describe('deriveFlowVarKey & flowVarToFieldLabel', () => {
  it('prefers explicit var_key and strips leading ask_ otherwise', () => {
    expect(deriveFlowVarKey('ask_project_type', 'custom_pt')).toBe('custom_pt');
    expect(deriveFlowVarKey('ask_project_type')).toBe('project_type');
    expect(deriveFlowVarKey('ask_role')).toBe('role');
    expect(deriveFlowVarKey('choose_plan')).toBe('choose_plan');
  });

  it('maps flow keys to unified readable CRM custom field labels', () => {
    expect(flowVarToFieldLabel('role')).toBe('Role');
    expect(flowVarToFieldLabel('project_type')).toBe('Project Type');
    expect(flowVarToFieldLabel('bhk')).toBe('BHK');
    expect(flowVarToFieldLabel('sq_ft')).toBe('Sq. Ft.');
    expect(flowVarToFieldLabel('project_status')).toBe('Project Status');
    expect(flowVarToFieldLabel('customer_location')).toBe('Location');
    expect(flowVarToFieldLabel('vendor_location')).toBe('Location');
    expect(flowVarToFieldLabel('vendor_products')).toBe('Products');
    expect(flowVarToFieldLabel('vendor_contact')).toBe('Contact Details');
    expect(flowVarToFieldLabel('customer_details')).toBe('Additional Details');
    expect(flowVarToFieldLabel('preferred_budget')).toBe('Preferred Budget');
  });
});

describe('syncFlowAnswerToContact', () => {
  it('updates contacts.name when capturing user_name', async () => {
    const tables: FakeTables = {
      contacts: [{ id: 'ct-1', account_id: 'acc-1', name: null }],
    };
    const db = createFakeDb(tables) as unknown as Parameters<
      typeof syncFlowAnswerToContact
    >[0]['db'];

    await syncFlowAnswerToContact({
      db,
      accountId: 'acc-1',
      userId: 'u-1',
      contactId: 'ct-1',
      varKey: 'user_name',
      value: 'Rohan Patel',
    });

    expect(tables.contacts[0].name).toBe('Rohan Patel');
  });

  it('creates custom_field on first answer and updates contact_custom_values idempotently', async () => {
    const tables: FakeTables = {
      custom_fields: [],
      contact_custom_values: [],
    };
    const db = createFakeDb(tables) as unknown as Parameters<
      typeof syncFlowAnswerToContact
    >[0]['db'];

    await syncFlowAnswerToContact({
      db,
      accountId: 'acc-1',
      userId: 'u-1',
      contactId: 'ct-1',
      varKey: 'project_type',
      value: 'Apartment',
    });

    expect(tables.custom_fields).toHaveLength(1);
    expect(tables.custom_fields[0]).toMatchObject({
      account_id: 'acc-1',
      field_name: 'Project Type',
    });
    expect(tables.contact_custom_values).toHaveLength(1);
    expect(tables.contact_custom_values[0]).toMatchObject({
      contact_id: 'ct-1',
      value: 'Apartment',
    });

    await syncFlowAnswerToContact({
      db,
      accountId: 'acc-1',
      userId: 'u-1',
      contactId: 'ct-1',
      varKey: 'project_type',
      value: 'Villa',
    });

    expect(tables.custom_fields).toHaveLength(1);
    expect(tables.contact_custom_values).toHaveLength(1);
    expect(tables.contact_custom_values[0].value).toBe('Villa');
  });
});
