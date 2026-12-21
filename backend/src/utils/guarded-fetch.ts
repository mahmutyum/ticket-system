import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import { BlockedHostError, isAllowedIntegrationAddress } from './net-guard.js';

/**
 * SSRF'e karşı DNS'i SABİTLEYEN `fetch` (webhook teslimatı, OIDC discovery/token/JWKS).
 *
 * `assertIntegrationHost` + `fetch` iki ayrı DNS çözümlemesi yapar: denetim public bir
 * adres görür, bağlantı ise kısa TTL'li kaydın o arada döndürdüğü iç adrese gider
 * (DNS rebinding). Burada denetim, soketin bağlanacağı adresi seçen `lookup`'ın
 * İÇİNDEDİR — denetlenen adres ile bağlanılan adres aynıdır.
 *
 * Ek olarak:
 *  - Yönlendirme hiçbir zaman izlenmez (node:http izlemez); 3xx olduğu gibi döner.
 *  - Yanıt gövdesi `maxBytes` ile sınırlıdır (bellek tüketimi).
 *  - OIDC'de yalnızca issuer değil, discovery belgesinin işaret ettiği token/JWKS/
 *    userinfo uçları da aynı denetimden geçer (belge iç adres gösterebilir).
 */
export interface GuardedFetchOptions {
  allowPrivate: boolean;
  maxBytes?: number;
  timeoutMs?: number;
}

export function guardedLookup(allowPrivate: boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { all: true, family: options.family ?? 0 }, (err, addresses) => {
      if (err) return callback(err, '', 0);
      if (!addresses.length || addresses.some((a) => !isAllowedIntegrationAddress(a.address, allowPrivate))) {
        return callback(new BlockedHostError(hostname), '', 0);
      }
      if (options.all) return (callback as unknown as (e: null, a: typeof addresses) => void)(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

function toBody(body: unknown): Buffer | string | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  throw new TypeError('guardedFetch: desteklenmeyen gövde türü');
}

export function createGuardedFetch(opts: GuardedFetchOptions): typeof fetch {
  const maxBytes = opts.maxBytes ?? 1024 * 1024;
  const lookup = guardedLookup(opts.allowPrivate);

  const guarded = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new BlockedHostError(url.href);
    // IP literal'de lookup çağrılmaz — doğrudan denetlenir.
    const bare = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(bare) && !isAllowedIntegrationAddress(bare, opts.allowPrivate)) throw new BlockedHostError(url.hostname);

    const headers = new Headers(init.headers);
    let body = toBody(init.body);
    if (init.body instanceof URLSearchParams && !headers.has('content-type')) {
      headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    }
    if (body !== undefined) headers.set('content-length', String(Buffer.byteLength(body)));
    const signals = [init.signal, opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : null].filter(Boolean) as AbortSignal[];
    const signal = signals.length ? AbortSignal.any(signals) : undefined;

    return new Promise<Response>((resolve, reject) => {
      const mod = url.protocol === 'https:' ? https : http;
      const req = mod.request(url, {
        method: init.method ?? 'GET',
        headers: Object.fromEntries(headers.entries()),
        lookup,
        signal,
      }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            res.destroy();
            reject(new Error('response_too_large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) v.forEach((x) => responseHeaders.append(k, x));
            else if (v !== undefined) responseHeaders.set(k, v);
          }
          resolve(new Response(NULL_BODY_STATUSES.has(status) ? null : Buffer.concat(chunks), {
            status,
            statusText: res.statusMessage,
            headers: responseHeaders,
          }));
        });
      });
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      body = undefined;
      req.end();
    });
  };
  return guarded as typeof fetch;
}

/**
 * Entegrasyon hatasının yöneticiye gösterilecek GENEL özeti.
 *
 * Ham hata metni (`connect ECONNREFUSED 10.0.0.5:8080`, TLS/protokol ayrıntısı)
 * döndürülmez ya da saklanmaz: ret/zaman aşımı/protokol farkı, hedefi iç ağa
 * çeviren bir yöneticiye port tarayıcısı verir.
 */
export function integrationErrorSummary(err: unknown): string {
  if (err instanceof BlockedHostError) return 'host_blocked';
  const e = err as { statusCode?: unknown; name?: unknown; authenticationFailed?: unknown; message?: unknown };
  if (typeof e?.statusCode === 'number') return `HTTP ${e.statusCode}`;
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'timeout';
  if (e?.authenticationFailed === true) return 'authentication_failed';
  if (e?.message === 'response_too_large') return 'response_too_large';
  return 'connection_failed';
}
