import http from 'node:http';

/** A question containing SLOW is answered after this delay. */
export const SLOW_REPLY_MS = 2_500;

export const FAKE_AI_REPLY =
  'Here is a query:\n<dgrid-query>db.users.find({ age: { $gt: 26 } })</dgrid-query>';

export const FAKE_AI_MODELS = ['fake-model', 'fake-model-large'];

/**
 * An OpenAI-compatible provider on loopback. It lists FAKE_AI_MODELS, answers every chat request
 * with FAKE_AI_REPLY and records the chat JSON bodies it receives. Specs read them with GET /__requests and clear them
 * with DELETE /__requests.
 */
export async function startFakeAiProvider() {
  const requests = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (url.pathname === '/__requests') {
      if (req.method === 'DELETE') requests.length = 0;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.method === 'DELETE' ? [] : requests));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: FAKE_AI_MODELS.map((id) => ({ id })) }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        let delayMs = 0;
        let record = null;
        try {
          const parsed = JSON.parse(body);
          record = parsed;
          requests.push(parsed);
          if (parsed.messages?.at(-1)?.content?.includes('SLOW')) delayMs = SLOW_REPLY_MS;
        } catch {
          requests.push({ unparsed: body });
        }
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [{ message: { role: 'assistant', content: FAKE_AI_REPLY } }],
            })
          );
          if (record) record.answered = true;
        }, delayMs);
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address();
  return {
    host: '127.0.0.1',
    port,
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
