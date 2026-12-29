import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { listen, refusedByFetch } from './listen.js';

test('a port that fetch refuses is given back and another one is used (#158)', async () => {
  const offered: number[] = [];
  const { server, port, url } = await listen(createServer((_req, res) => void res.end('ok')), (p) => offered.push(p) < 3);
  try {
    assert.equal(offered.length, 3);
    assert.equal(port, offered[2]);
    assert.equal(await (await fetch(url)).text(), 'ok');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('the list has the ports that fetch refuses, and no others from 1024 to 11000 (#158)', async () => {
  // fetch checks the port before it connects, so with an aborted signal nothing is sent: only the reason differs.
  const signal = AbortSignal.abort();
  assert.equal(refusedByFetch(6000), true);
  for (const port of [1719, 2049, 6000, 6667, 6697, 10080]) {
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`), (err: Error) => /bad port/.test(String(err.cause)), String(port));
  }
  await assert.rejects(fetch('http://127.0.0.1:6001/', { signal }), { name: 'AbortError' });
});
