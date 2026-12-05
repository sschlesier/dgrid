// Members of mongosh's `db`: dot and bracket access return these instead of the collection.
const DB_MEMBERS = new Set(
  `__defineGetter__ __defineSetter__ __lookupGetter__ __lookupSetter__ __proto__ adminCommand
  aggregate auth changeUserPassword checkMetadataConsistency cloneCollection cloneDatabase
  commandHelp constructor copyDatabase createCollection createEncryptedCollection createRole
  createUser createView currentOp dropAllRoles dropAllUsers dropDatabase dropRole dropUser
  fsyncLock fsyncUnlock getCollection getCollectionInfos getCollectionNames getLastError
  getLastErrorObj getLogComponents getMongo getName getProfilingStatus getReplicationInfo getRole
  getRoles getSiblingDB getUser getUsers grantPrivilegesToRole grantRolesToRole grantRolesToUser
  hasOwnProperty hello help hostInfo isMaster isPrototypeOf killOp listCommands logout
  printCollectionStats printReplicationInfo printSecondaryReplicationInfo printShardingStatus
  printSlaveReplicationInfo propertyIsEnumerable revokePrivilegesFromRole revokeRolesFromRole
  revokeRolesFromUser rotateCertificates runCommand serverBits serverBuildInfo serverCmdLineOpts
  serverStatus setLogLevel setProfilingLevel setSecondaryOk shutdownServer sql stats
  toLocaleString toString updateRole updateUser valueOf version watch`.split(/\s+/)
);

const ESCAPES: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

/** The name written inside the quotes of `db.getCollection()`, with its escapes undone. */
export function unescapeName(body: string): string {
  return body.replace(/\\(u[0-9a-fA-F]{4}|["'\\bfnrt])/g, (_, escape: string) =>
    escape.length > 1
      ? String.fromCharCode(parseInt(escape.slice(1), 16))
      : (ESCAPES[escape] ?? escape)
  );
}

/** The expression that reaches `collection` from `db`, in both Query and Shell mode. */
export function collectionAccess(collection: string): string {
  // eslint-disable-next-line no-control-regex
  if (/['\\\x00-\x1f]/.test(collection)) return `db.getCollection(${JSON.stringify(collection)})`;
  if (/^[_$]/.test(collection) || DB_MEMBERS.has(collection)) {
    return `db.getCollection('${collection}')`;
  }
  return /^[a-zA-Z][a-zA-Z0-9_$]*$/.test(collection) ? `db.${collection}` : `db['${collection}']`;
}
