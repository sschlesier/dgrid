// A throwaway MongoDB for `cargo test` (see src-tauri/src/test_mongo.rs). Prints the URI on
// one line, then runs until stdin closes, which happens when the test process exits.
import { MongoMemoryServer } from 'mongodb-memory-server';

const server = await MongoMemoryServer.create();
process.stdout.write(`${server.getUri()}\n`);

process.stdin.on('end', async () => {
  await server.stop();
  process.exit(0);
});
process.stdin.resume();
