import express from 'express';

import { readNodeEnv } from './env.js';
import { handleProxyRequest } from './handler.js';

const app = express();
const env = readNodeEnv();
const port = Number(process.env.PORT ?? 8787);

app.use(express.text({ limit: '200kb', type: '*/*' }));

async function relayResponse(res: express.Response, upstream: Response) {
  res.status(upstream.status);
  upstream.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });

  if (!upstream.body) {
    res.end();
    return;
  }

  const contentType = upstream.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream')) {
    const reader = upstream.body.getReader();

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        res.write(Buffer.from(value));
      }
    }
    res.end();
    return;
  }

  const payload = Buffer.from(await upstream.arrayBuffer());
  res.send(payload);
}

app.all('*', async (req, res) => {
  const start = Date.now();
  const origin = `${req.protocol}://${req.get('host')}`;
  const url = `${origin}${req.originalUrl}`;
  let provider = '-';
  let model = '-';
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    provider = body?.request?.providerId ?? '-';
    model = body?.request?.modelId ?? '-';
  } catch { /* not JSON */ }

  console.log(`--> ${req.method} ${req.originalUrl} provider=${provider} model=${model}`);

  const request = new Request(url, {
    method: req.method,
    headers: req.headers as HeadersInit,
    body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
  });

  try {
    const response = await handleProxyRequest(request, env);
    const elapsed = Date.now() - start;
    console.log(`<-- ${req.method} ${req.originalUrl} ${response.status} ${elapsed}ms`);
    await relayResponse(res, response);
  } catch (error) {
    const elapsed = Date.now() - start;
    console.error(`<-- ${req.method} ${req.originalUrl} ERROR ${elapsed}ms`, error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal proxy error' });
    }
  }
});

app.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`StudyForge proxy listening on http://localhost:${port}`);
});
