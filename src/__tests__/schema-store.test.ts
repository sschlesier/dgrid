import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../api/client', () => ({
  getCollectionSchema: vi.fn(),
}));

import * as api from '../api/client';
import { schemaStore } from '../stores/schema.svelte';

const getCollectionSchema = vi.mocked(api.getCollectionSchema);

describe('schemaStore field types', () => {
  beforeEach(() => {
    schemaStore.clearConnection('c1');
    getCollectionSchema.mockReset();
  });

  it('keeps every sampled type of a field, including a mixed one', async () => {
    getCollectionSchema.mockResolvedValue({
      fields: ['_id', 'age'],
      sampleSize: 2,
      fieldTypes: { _id: ['objectId'], age: ['int', 'string'] },
    });
    await schemaStore.fetchSchema('c1', 'db', 'users');
    expect(schemaStore.getFieldTypes('c1', 'db', 'users')).toEqual([
      { name: '_id', types: ['objectId'] },
      { name: 'age', types: ['int', 'string'] },
    ]);
  });

  it('lists a field learned only from results with no types', async () => {
    getCollectionSchema.mockResolvedValue({
      fields: ['_id'],
      sampleSize: 1,
      fieldTypes: { _id: ['objectId'] },
    });
    await schemaStore.fetchSchema('c1', 'db', 'users');
    schemaStore.enrichFromDocuments('c1', 'db', 'users', [{ _id: 1, extra: 'x' }]);
    const fields = schemaStore.getFieldTypes('c1', 'db', 'users');
    expect(fields.find((f) => f.name === 'extra')).toEqual({ name: 'extra', types: [] });
    expect(schemaStore.getFields('c1', 'db', 'users')).toEqual(['_id', 'extra']);
  });

  it('forgets types with the connection', async () => {
    getCollectionSchema.mockResolvedValue({
      fields: ['a'],
      sampleSize: 1,
      fieldTypes: { a: ['int'] },
    });
    await schemaStore.fetchSchema('c1', 'db', 'users');
    schemaStore.clearConnection('c1');
    expect(schemaStore.getFieldTypes('c1', 'db', 'users')).toEqual([]);
  });
});
