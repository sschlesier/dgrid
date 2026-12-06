import { describe, it, expect } from 'vitest';
import {
  buildContext,
  buildMessages,
  firstQuery,
  parseReply,
  trimResults,
  trimResultSets,
  trimValue,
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
  results: [{ documents: [{ name: 'Alice' }] }],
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

  it('Level 3 says so when no results are loaded', () => {
    const { text, resultsIncluded } = buildContext({ ...base, level: 3, results: null });
    expect(text).toContain('Loaded results: none');
    expect(resultsIncluded).toBeNull();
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
    expect(trimValue('a'.repeat(100))).toBe('a'.repeat(100));
    const cut = trimValue('a'.repeat(101)) as string;
    expect(cut.startsWith('a'.repeat(100))).toBe(true);
    expect(cut).toContain(`101 chars`);
  });

  it('keeps an array at the limit and cuts one over it with its count', () => {
    expect(trimValue([1, 2, 3, 4, 5])).toEqual([1, 2, 3, 4, 5]);
    const cut = trimValue([1, 2, 3, 4, 5, 6, 7]) as unknown[];
    expect(cut).toHaveLength(6);
    expect(cut[5]).toContain('2 more');
    expect(cut[5]).toContain('7 items');
  });

  it('trims nested values', () => {
    const out = trimValue({ a: { b: ['x'.repeat(200)] } }) as { a: { b: string[] } };
    expect(out.a.b[0]).toContain('200 chars');
  });

  it('includes at most the first 20 documents', () => {
    const docs = Array.from({ length: 30 }, (_, i) => ({ i }));
    const result = trimResults(docs);
    expect(result.included).toBe(20);
    expect(result.total).toBe(30);
  });

  it('caps the payload at 20,000 characters by dropping trailing documents', () => {
    const big = Array.from({ length: 20 }, (_, i) => ({
      i,
      fields: Array.from({ length: 5 }, () => 'z'.repeat(100)),
      more: Object.fromEntries(Array.from({ length: 12 }, (_, k) => [`k${k}`, 'w'.repeat(100)])),
    }));
    const result = trimResults(big);
    expect(result.json.length).toBeLessThanOrEqual(20_000);
    expect(result.included).toBeLessThan(20);
    expect(JSON.parse(result.json)).toHaveLength(result.included);
  });
});

describe('results cap boundary', () => {
  const doc = (keys: number) => ({
    ...Object.fromEntries(Array.from({ length: keys }, (_, k) => [`k${k}`, 'v'.repeat(100)])),
  });

  it('includes the most documents whose JSON fits in 20,000 characters', () => {
    const docs = Array.from({ length: 20 }, () => doc(10));
    let fits = 0;
    while (fits < 20 && JSON.stringify(docs.slice(0, fits + 1)).length <= 20_000) fits++;
    expect(fits).toBeGreaterThan(0);
    expect(fits).toBeLessThan(20);
    const result = trimResults(docs);
    expect(result.included).toBe(fits);
    expect(result.json.length).toBeLessThanOrEqual(20_000);
    expect(JSON.stringify(docs.slice(0, fits + 1)).length).toBeGreaterThan(20_000);
  });

  it('keeps all documents at exactly 20,000 characters and drops one at 20,001', () => {
    const filler = Array.from({ length: 18 }, () => doc(10));
    const build = (keys: number, length: number) => [
      ...filler,
      { ...doc(keys), p: 'x'.repeat(length) },
    ];
    let found: { keys: number; length: number } | null = null;
    for (let keys = 0; keys <= 10 && !found; keys++) {
      for (let length = 0; length <= 100 && !found; length++) {
        if (JSON.stringify(build(keys, length)).length === 20_000) found = { keys, length };
      }
    }
    expect(found).not.toBeNull();

    const atCap = trimResults(build(found!.keys, found!.length));
    expect(atCap.json.length).toBe(20_000);
    expect(atCap.included).toBe(19);

    const over = trimResults(build(found!.keys, found!.length + 1));
    expect(over.included).toBe(18);
  });

  it('sends no documents when a single one exceeds the cap, and says so', () => {
    const result = trimResults([doc(300)]);
    expect(result.included).toBe(0);
    expect(result.json).toBe('[]');
    expect(result.total).toBe(1);
  });
});

describe('several result tabs', () => {
  const sets = [
    { label: 'Query 1: db.a.find()', documents: [{ n: 'one' }, { n: 'two' }] },
    { label: 'Query 2: db.b.find()', documents: [{ n: 'three' }] },
  ];

  it('sends every result tab, labelled, with the total count', () => {
    const result = trimResultSets(sets);
    expect(result.included).toBe(3);
    expect(result.total).toBe(3);
    expect(result.json).toContain('Query 1: db.a.find()');
    expect(result.json).toContain('three');
  });

  it('trims each result tab to 20 documents', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ i }));
    const result = trimResultSets([
      { label: 'a', documents: many },
      { label: 'b', documents: many },
    ]);
    expect(result.included).toBe(40);
    expect(result.total).toBe(60);
  });

  it('keeps the whole payload under 20,000 characters, dropping from the last tab first', () => {
    const doc = Object.fromEntries(
      Array.from({ length: 10 }, (_, k) => [`k${k}`, 'v'.repeat(100)])
    );
    const big = Array.from({ length: 20 }, () => doc);
    const result = trimResultSets([
      { label: 'a', documents: big },
      { label: 'b', documents: big },
    ]);
    expect(result.json.length).toBeLessThanOrEqual(20_000);
    const parsed = JSON.parse(result.json) as { documents: unknown[] }[];
    expect(parsed[0].documents.length).toBeGreaterThan(parsed[1].documents.length);
    expect(result.included).toBe(parsed[0].documents.length + parsed[1].documents.length);
  });

  it('drops the last document of the last tab first, and keeps exactly 20,000 characters', () => {
    const big = (id: number, keys = 10) => ({
      id,
      ...Object.fromEntries(Array.from({ length: keys }, (_, k) => [`k${k}`, 'v'.repeat(100)])),
    });
    const first = Array.from({ length: 17 }, (_, i) => big(i));
    const build = (keys: number, padLength: number) => [
      { label: 'a', documents: first },
      {
        label: 'b',
        documents: [big(100), { ...big(101, keys), p: 'x'.repeat(padLength) }],
      },
    ];
    let found: { keys: number; padLength: number } | null = null;
    for (let keys = 0; keys <= 10 && !found; keys++) {
      for (let padLength = 0; padLength < 100 && !found; padLength++) {
        if (JSON.stringify(build(keys, padLength)).length === 20_000) found = { keys, padLength };
      }
    }
    expect(found).not.toBeNull();

    const atCap = trimResultSets(build(found!.keys, found!.padLength));
    expect(atCap.json.length).toBe(20_000);
    expect(atCap.included).toBe(19);

    const over = trimResultSets(build(found!.keys, found!.padLength + 1));
    const parsed = JSON.parse(over.json) as { documents: { id: number }[] }[];
    expect(parsed[0].documents).toHaveLength(17);
    expect(parsed[1].documents.map((d) => d.id)).toEqual([100]);
    expect(over.included).toBe(18);
  });

  it('says how many result tabs were sent', () => {
    expect(buildContext({ ...base, level: 3, results: sets }).text).toContain('2 result tab');
  });
});

describe('empty query', () => {
  it('is shown as empty', () => {
    expect(buildContext({ level: 1, queryText: '  ' }).text).toContain('(empty)');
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
