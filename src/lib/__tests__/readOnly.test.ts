import { describe, it, expect } from 'vitest';
import { isReadOnlyScript } from '../queries';

describe('isReadOnlyScript', () => {
  it.each([
    'db.users.find()',
    'db.users.find({ age: { $gt: 26 } })',
    'db.users.find({}, { name: 1 })',
    'db.users.find({}).sort({ _id: -1 }).skip(5).limit(10)',
    'db.users.find({}).hint("age_1").collation({ locale: "en" }).allowDiskUse().maxTimeMS(500)',
    'db.users.find({ _id: ObjectId("507f1f77bcf86cd799439011") })',
    'db.users.find({ name: "db.users.deleteMany({})" })',
    'db.users.find({ name: /^A/i });',
    'db.users.find({ name: /^(Al|Bo)/ })',
    'db.users.find().projection({ a: 1 })',
    'db.users.find().project({ a: 1 })',
    'db.users.find({ name: { $in: [/(a)/, "b(c)"] } })',
    'db.users.find({ at: { $gt: new Date("2026-01-01") }, n: NumberInt(5) })',
    'db.getCollection("users").find({ at: ISODate("2026-01-01") })',
    "db.getCollection('my users').find()",
    "db['my.users'].find()",
    'db.users.findOne({ name: "Alice" })',
    'db.users.count()',
    'db.users.countDocuments({ age: 1 })',
    'db.users.find({}).count()',
    'db.users.distinct("name")',
    "db.users.distinct('name', { age: 1 })",
    'db.users.aggregate([{ $match: { age: 1 } }, { $group: { _id: "$name" } }])',
    'db.users.aggregate([{ $project: { all: { $mergeObjects: ["$a", "$b"] } } }])',
    'db.users.getIndexes()',
    'db.users.find({}).explain()',
    'db.users.find({}).sort({ a: 1 }).explain("executionStats")',
    'db.users.find() // everyone',
    '// everyone\ndb.users.find()',
    'db.users.find()\n  .limit(1)\ndb.orders.countDocuments()',
  ])('runs without confirmation: %s', (text) => {
    expect(isReadOnlyScript(text)).toBe(true);
  });

  it.each([
    'db.users.insertOne({ a: 1 })',
    'db.users.insertMany([{ a: 1 }])',
    'db.users.updateOne({}, { $set: { a: 1 } })',
    'db.users.updateMany({}, { $set: { a: 1 } })',
    'db.users.replaceOne({}, { a: 1 })',
    'db.users.deleteOne({})',
    'db.users.deleteMany({})',
    'db.users.findOneAndUpdate({}, { $set: { a: 1 } })',
    'db.users.findOneAndReplace({}, { a: 1 })',
    'db.users.findOneAndDelete({})',
    'db.users.createIndex({ a: 1 })',
    'db.users.dropIndex("a_1")',
    'db.users.bulkWrite([{ deleteOne: { filter: {} } }])',
    'db.users.drop()',
    'db.dropDatabase()',
    'db.dropCollection("users")',
    'db.createCollection("x")',
    'db.runCommand({ drop: "users" })',
    'db.adminCommand({ shutdown: 1 })',
    'db.killOp(1)',
    'db.aggregate([{ $currentOp: {} }])',
    'db.getCollectionNames()',
    'db.users.deleteMany({}).explain()',
  ])('needs confirmation for the operation: %s', (text) => {
    expect(isReadOnlyScript(text)).toBe(false);
  });

  it.each([
    'db.users.aggregate([{ $out: "copy" }])',
    'db.users.aggregate([{ $match: {} }, { $merge: { into: "copy" } }])',
    'db.users.aggregate([{ $facet: { a: [{ $out: "copy" }] } }])',
    'db.users.aggregate([{ $lookup: { from: "x", pipeline: [{ $merge: "y" }], as: "z" } }])',
    'db.users.aggregate([{ "\\u0024out": "copy" }])',
  ])('needs confirmation for a write stage: %s', (text) => {
    expect(isReadOnlyScript(text)).toBe(false);
  });

  it.each([
    'db.users.find()\ndb.users.deleteMany({})',
    'db.users.deleteMany({})\ndb.users.find()',
    'db.users.find(); db.users.deleteMany({})',
    'db.users.find() db.users.drop()',
    'db.users.find().forEach(d => db.users.deleteOne(d))',
    'db.users.find().toArray()',
    'db.users.find().pretty()',
    'db.users.find().limit(1).count()',
    'db.users.find().limit(1).limit(2)',
    'db.users.find().limit(1 + 1)',
    'db.users.find().explain(true)',
    'db.users.find({}, {}, { extra: 1 })',
    'db.users.find({}, { a: 1 }).projection({ b: 1 })',
    'db.users.findOne().name',
    'db.users.findOne({}).sort({ a: 1 })',
    'db.users.countDocuments().then(print)',
    'db.users.distinct(field)',
    'db.users.aggregate([]).forEach(printjson)',
    'db.users.aggregate([], { allowDiskUse: true })',
    'db.users.getIndexes(true)',
    'db.users.find({ _id: ObjectId(db.users.deleteMany({})) })',
    'db.drop().find()',
    'db.getCollection(name).find()',
    'db.getCollection(dropAll()).find()',
    "db.getCollection('a' + drop() + 'b').find()",
    "db['a' + drop() + 'b'].find()",
    'db.users.find({ _id: ObjectId(sleep(1)) })',
    'db.users.find({ b: BinData(evil(), "aa==") })',
    'db.users.find().sort({ a: NumberInt(pick()) })',
    'db.users.findOne({}, {}, { extra: 1 })',
    'db.users.find().count().itcount()',
    'db.users.find().project({ a: 1 }).projection({ b: 1 })',
    'db.users.distinct("a" + "b")',
    'db.users.find().allowDiskUse(maybe)',
    'db.users.find().sort(5)',
    'db.users.find({}, { a: 1 }).count()',
    'db.users.aggregate()',
    'db.users.find().explain().explain()',
    `db.users.find().explain("a'b")`,
    'db.users.find()\nsleep(1000)',
    '/*\ndb.users.deleteMany({})\n*/',
    'db.users.find().sort({ a: 1 }) `//`; db.users.drop()',
  ])('needs confirmation when text is left over: %s', (text) => {
    expect(isReadOnlyScript(text)).toBe(false);
  });

  it.each([
    'db.createCollection("log", { size: 5 * 1024 })',
    'db.users.find()\ndb.runCommand({ a: 1 + 1 })',
  ])('needs confirmation, without throwing, when the parser cannot read it: %s', (text) => {
    expect(isReadOnlyScript(text)).toBe(false);
  });

  it.each([
    '',
    '// nothing here',
    'const x = 1',
    'for (const u of db.users.find()) { db.users.deleteOne(u) }',
    'const ids = [1]\ndb.users.find()',
    'show collections',
  ])('needs confirmation for a script that is not a query: %s', (text) => {
    expect(isReadOnlyScript(text)).toBe(false);
  });
});
