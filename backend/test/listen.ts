// Starts a test server on a free port that `fetch` can call (#158). `fetch` refuses some ports ("bad port", a fixed list
// in the Fetch standard), and Windows may hand them out: its dynamic ports can start at 1024.
import type { AddressInfo, Server } from 'node:net';

/** The refused ports from 1024 up (https://fetch.spec.whatwg.org/#port-blocking); a lower one is never handed out. */
const BAD_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

export const refusedByFetch = (port: number) => BAD_PORTS.has(port);

/** Listens on 127.0.0.1 and answers the server, its port and its address. `refused` is for the helper's own test. */
export async function listen<S extends Server>(app: { listen: (port: number, host: string) => S }, refused = refusedByFetch): Promise<{ server: S; port: number; url: string }> {
  for (;;) {
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const { port } = server.address() as AddressInfo;
    if (!refused(port)) return { server, port, url: `http://127.0.0.1:${port}` };
    await new Promise((resolve) => server.close(resolve));
  }
}
