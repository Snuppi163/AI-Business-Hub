import { describe, expect, it } from 'vitest';
import { createClientSchema, createDealSchema, updateClientSchema, updateDealSchema } from '../../packages/shared/src';

describe('shared CRM write schemas', () => {
  it('normalizes client data and rejects organization injection', () => {
    expect(createClientSchema.parse({ name: '  Тест  ', email: ' SALES@EXAMPLE.COM ' })).toEqual({
      name: 'Тест',
      email: 'sales@example.com',
    });
    expect(createClientSchema.safeParse({ name: 'Test', organization_id: 'foreign' }).success).toBe(false);
  });

  it('allows explicit clearing and rejects patches without a change or a valid version', () => {
    expect(updateClientSchema.parse({ version: 2, email: null })).toEqual({ version: 2, email: null });
    expect(updateClientSchema.safeParse({ version: 2 }).success).toBe(false);
    expect(updateClientSchema.safeParse({ version: 0, name: 'Test' }).success).toBe(false);
  });

  it('defaults only new deals to the new stage and accepts integer minor amounts', () => {
    const deal = { clientId: '45676976-8852-4e39-857d-4d415d3e96fe', title: 'Test', amount: 12345 };
    expect(createDealSchema.parse(deal).stage).toBe('new');
    expect(createDealSchema.safeParse({ ...deal, amount: 12.5 }).success).toBe(false);
    expect(updateDealSchema.parse({ version: 1, amount: 0 })).toEqual({ version: 1, amount: 0 });
    expect(updateDealSchema.safeParse({ version: 1, stage: 'invalid' }).success).toBe(false);
  });
});
