// Local HTTP endpoint the `agt` helper talks to (reachable from remote panes via ssh -R).
const http = require('http');

function parseForm(body) {
  const out = {};
  for (const [k, v] of new URLSearchParams(body)) {
    if (k in out) out[k] = [].concat(out[k], v);
    else out[k] = v;
  }
  return out;
}

// port and token are persisted so panes in remote tmux sessions keep working after an app restart.
function startControl({ port, token, handlers }) {
  const server = http.createServer((req, res) => {
    const send = (code, text) => {
      res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(text);
    };
    if (req.method !== 'POST') return send(405, 'POST only');
    if (req.headers['x-agentterm-token'] !== token) return send(403, 'bad token');
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 1 << 20) req.destroy();
    });
    req.on('end', async () => {
      const name = req.url.replace(/^\//, '');
      const handler = handlers[name];
      if (!handler) return send(404, `unknown command ${name}`);
      try {
        send(200, (await handler(parseForm(body))) || 'ok');
      } catch (err) {
        send(400, err.message);
      }
    });
  });
  return new Promise((resolve) => {
    const tryListen = (p, attempts) => {
      server.once('error', () => (attempts > 0 ? tryListen(47000 + Math.floor(Math.random() * 2000), attempts - 1) : resolve(null)));
      server.listen(p, '127.0.0.1', () => resolve({ port: server.address().port, token }));
    };
    tryListen(port, 10);
  });
}

module.exports = { startControl };
