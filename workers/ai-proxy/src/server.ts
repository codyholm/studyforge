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
  const origin = `${req.protocol}://${req.get('host')}`;
  const url = `${origin}${req.originalUrl}`;
  const request = new Request(url, {
    method: req.method,
    headers: req.headers as HeadersInit,
    body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
  });

  const response = await handleProxyRequest(request, env);
  await relayResponse(res, response);
});

app.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`StudyForge proxy listening on http://localhost:${port}`);
});
