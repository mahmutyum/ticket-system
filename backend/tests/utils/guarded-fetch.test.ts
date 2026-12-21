import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGuardedFetch, guardedLookup, integrationErrorSummary } from '../../src/utils/guarded-fetch.js';
import { BlockedHostError } from '../../src/utils/net-guard.js';

/**
 * DNS sabitlemeli fetch: denetim, soketin bağlanacağı adresi seçen lookup'ın
 * içindedir (check-then-fetch arası DNS rebinding kapanır).
 */
describe('guardedFetch', () => {
  let server: http.Server;
  let port = 0;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/redirect') { res.writeHead(302, { location: 'http://169.254.169.254/' }); res.end(); return; }
      if (req.url === '/big') { res.end('x'.repeat(5000)); return; }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ method: req.method, body })); });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('loopback / metadata IP literal reddedilir — istek atılmaz', async () => {
    const f = createGuardedFetch({ allowPrivate: true });
    await expect(f(`http://127.0.0.1:${port}/`)).rejects.toBeInstanceOf(BlockedHostError);
    await expect(f('http://169.254.169.254/latest/meta-data/')).rejects.toBeInstanceOf(BlockedHostError);
    await expect(f('http://[::ffff:7f00:1]/')).rejects.toBeInstanceOf(BlockedHostError);
  });

  it('isim loopback\'e çözülürse bağlantı anında (lookup içinde) reddedilir', async () => {
    const f = createGuardedFetch({ allowPrivate: false });
    await expect(f(`http://localhost:${port}/`)).rejects.toBeInstanceOf(BlockedHostError);
  });

  it('lookup: engelli adres döndüren çözümleme hata verir, public adres geçer', async () => {
    const lookup = guardedLookup(false);
    const run = (host: string) => new Promise<unknown>((resolve) => {
      lookup(host, { all: true }, (err) => resolve(err));
    });
    expect(await run('localhost')).toBeInstanceOf(BlockedHostError);
  });

  it('http olmayan şema reddedilir', async () => {
    const f = createGuardedFetch({ allowPrivate: false });
    await expect(f('file:///etc/passwd')).rejects.toBeInstanceOf(BlockedHostError);
  });
});

describe('integrationErrorSummary', () => {
  it('ham ağ ayrıntısı yerine genel özet döner', () => {
    expect(integrationErrorSummary(new Error('connect ECONNREFUSED 10.0.0.5:8080'))).toBe('connection_failed');
    expect(integrationErrorSummary(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }))).toBe('connection_failed');
    expect(integrationErrorSummary(new BlockedHostError('h'))).toBe('host_blocked');
    expect(integrationErrorSummary(Object.assign(new Error('HTTP 503'), { statusCode: 503 }))).toBe('HTTP 503');
    expect(integrationErrorSummary(new DOMException('t', 'TimeoutError'))).toBe('timeout');
    expect(integrationErrorSummary(Object.assign(new Error('x'), { authenticationFailed: true }))).toBe('authentication_failed');
  });
});
