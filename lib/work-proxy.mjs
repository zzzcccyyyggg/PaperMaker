import http from 'node:http';

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
]);

export function registerWorkProxy(app, { port = Number(process.env.WORKDECK_PORT || 8789) } = {}) {
  function forward(req, reply) {
    return new Promise(resolve => {
      const headers = {};
      for (const [key, val] of Object.entries(req.headers)) {
        if (!HOP_BY_HOP.has(key.toLowerCase()) && val !== undefined) headers[key] = val;
      }
      headers.host = `127.0.0.1:${port}`;

      let bodyBuf = null;
      if (!['GET', 'HEAD'].includes(req.method) && req.body !== undefined && req.body !== null) {
        if (Buffer.isBuffer(req.body)) bodyBuf = req.body;
        else if (typeof req.body === 'string') bodyBuf = Buffer.from(req.body, 'utf8');
        else {
          bodyBuf = Buffer.from(JSON.stringify(req.body), 'utf8');
          headers['content-type'] = 'application/json; charset=utf-8';
        }
        headers['content-length'] = String(bodyBuf.length);
      }

      let finished = false;
      const done = () => { if (!finished) { finished = true; resolve(); } };

      const upReq = http.request({
        host: '127.0.0.1',
        port,
        method: req.method,
        path: req.raw.url,
        headers,
      }, upRes => {
        const resHeaders = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (k.toLowerCase() !== 'transfer-encoding' && v !== undefined) resHeaders[k] = v;
        }
        reply.hijack();
        reply.raw.writeHead(upRes.statusCode || 502, resHeaders);
        upRes.pipe(reply.raw);
        upRes.on('end', done);
        upRes.on('error', () => {
          if (!reply.raw.writableEnded) reply.raw.end();
          done();
        });
      });

      upReq.on('error', () => {
        if (reply.raw.headersSent) {
          if (!reply.raw.writableEnded) reply.raw.end();
          done();
          return;
        }
        reply.hijack();
        const isApi = req.raw.url.startsWith('/api/');
        if (isApi) {
          reply.raw.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          reply.raw.end(JSON.stringify({ error: 'WorkDeck 服务未启动，请检查 workdeck.service。' }));
        } else {
          reply.raw.writeHead(502, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          reply.raw.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;padding:2rem"><h2>WorkDeck 服务未启动</h2><p>请检查 <code>systemctl --user status workdeck.service</code>。</p><p><a href="/mobile/">返回论文阅稿</a></p></body>');
        }
        done();
      });

      const onClientClose = () => {
        if (!finished) {
          upReq.destroy();
          done();
        }
      };
      req.raw.on('aborted', onClientClose);
      reply.raw.on('close', onClientClose);

      if (bodyBuf) upReq.end(bodyBuf);
      else upReq.end();
    });
  }

  app.get('/work', { config: { csrf: false } }, (_, reply) => reply.redirect('/work/'));
  app.get('/work/', { config: { csrf: false } }, forward);
  app.get('/work/*', { config: { csrf: false } }, forward);
  app.route({
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    url: '/api/work/*',
    bodyLimit: 4 * 1024 * 1024,
    config: { csrf: false },
    handler: forward,
  });
}
