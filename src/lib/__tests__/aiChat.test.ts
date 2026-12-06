import { describe, it, expect } from 'vitest';
import {
  buildContext,
  buildMessages,
  firstQuery,
  parseReply,
  trimResults,
  trimValue,
  MAX_ARRAY_ITEMS,
  MAX_RESULTS_CHARS,
  MAX_RESULT_DOCS,
  MAX_STRING_LENGTH,
} from '../aiChat';

const base = {
  queryText: 'db.users.find({})',
  database: 'shop',
  collectionNames: ['users', 'orders'],
  collection: 'users',
  fields: [
    { name: '_id', types: ['objectId'] },
    { name: 'age', types: ['int', 'string'] },
  ],
  results: [{ name: 'Alice' }],
};

describe('buildContext', () => {
  it('Level 1 carries the query only', () => {
    const { text } = buildContext({ ...base, level: 1 });
    expect(text).toContain('db.users.find({})');
    expect(text).not.toContain('orders');
    expect(text).not.toContain('age');
    expect(text).not.toContain('Alice');
  });

  it('Level 2 adds collections and typed fields but no results', () => {
    const { text } = buildContext({ ...base, level: 2 });
    expect(text).toContain('users, orders');
    expect(text).toContain('- age: int | string');
    expect(text).not.toContain('Alice');
  });

  it('Level 2 sends collection names only when no collection is known', () => {
    const { text } = buildContext({ ...base, level: 2, collection: undefined, fields: [] });
    expect(text).toContain('users, orders');
    expect(text).not.toContain('Fields of');
  });

  it('Level 3 adds trimmed results and says they are truncated', () => {
    const { text, resultsIncluded } = buildContext({ ...base, level: 3 });
    expect(text).toContain('Alice');
    expect(text).toContain('truncated');
    expect(resultsIncluded).toEqual({ included: 1, total: 1 });
  });
});

describe('trimming', () => {
  it('keeps a string at the limit and cuts one over it with its length', () => {
    expect(trimValue('a'.repeat(MAX_STRING_LENGTH))).toBe('a'.repeat(MAX_STRING_LENGTH));
    const cut = trimValue('a'.repeat(MAX_STRING_LENGTH + 1)) as string;
    expect(cut.startsWith('a'.repeat(MAX_STRING_LENGTH))).toBe(true);
    expect(cut).toContain(`${MAX_STRING_LENGTH + 1} chars`);
  });

  it('keeps an array at the limit and cuts one over it with its count', () => {
    expect(trimValue([1, 2, 3, 4, 5])).toEqual([1, 2, 3, 4, 5]);
    const cut = trimValue([1, 2, 3, 4, 5, 6, 7]) as unknown[];
    expect(cut).toHaveLength(MAX_ARRAY_ITEMS + 1);
    expect(cut[MAX_ARRAY_ITEMS]).toContain('7 items');
  });

  it('trims nested values', () => {
    const out = trimValue({ a: { b: ['x'.repeat(200)] } }) as { a: { b: string[] } };
    expect(out.a.b[0]).toContain('200 chars');
  });

  it('includes at most the first 20 documents', () => {
    const docs = Array.from({ length: 30 }, (_, i) => ({ i }));
    const result = trimResults(docs);
    expect(result.included).toBe(MAX_RESULT_DOCS);
    expect(result.total).toBe(30);
  });

  it('caps the payload at 20,000 characters by dropping trailing documents', () => {
    const big = Array.from({ length: 20 }, (_, i) => ({
      i,
      fields: Array.from({ length: 5 }, () => 'z'.repeat(100)),
      more: Object.fromEntries(Array.from({ length: 12 }, (_, k) => [`k${k}`, 'w'.repeat(100)])),
    }));
    const result = trimResults(big);
    expect(result.json.length).toBeLessThanOrEqual(MAX_RESULTS_CHARS);
    expect(result.included).toBeLessThan(20);
    expect(JSON.parse(result.json)).toHaveLength(result.included);
  });
});

describe('buildMessages', () => {
  it('attaches one snapshot, to the latest user message only', () => {
    const messages = buildMessages(
      [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'second' },
      ],
      'SNAPSHOT'
    );
    expect(messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(messages[1].content).toBe('first');
    expect(messages[3].content).toContain('SNAPSHOT');
    expect(messages.filter((m) => m.content.includes('SNAPSHOT'))).toHaveLength(1);
  });
});

describe('parseReply', () => {
  it('returns no query for an untagged reply, even with code blocks', () => {
    const reply = 'Try:\n```js\ndb.a.find()\n```';
    expect(parseReply(reply).some((p) => p.type === 'query')).toBe(false);
    expect(firstQuery(reply)).toBeNull();
  });

  it('finds one tagged block', () => {
    const parts = parseReply('Use this:\n<dgrid-query>\ndb.a.find()\n</dgrid-query>\nDone');
    expect(parts).toEqual([
      { type: 'text', text: 'Use this:\n' },
      { type: 'query', text: 'db.a.find()' },
      { type: 'text', text: '\nDone' },
    ]);
  });

  it('finds several blocks and the first is the insertable one', () => {
    const reply = '<dgrid-query>one</dgrid-query> then <dgrid-query>two</dgrid-query>';
    expect(parseReply(reply).filter((p) => p.type === 'query')).toHaveLength(2);
    expect(firstQuery(reply)).toBe('one');
  });

  it('treats an unclosed tag as text', () => {
    expect(firstQuery('<dgrid-query>db.a.find()')).toBeNull();
  });
});
