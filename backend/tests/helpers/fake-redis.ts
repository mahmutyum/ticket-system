/**
 * Testler için minimal bellek-içi Redis taklidi (get/set NX EX/incr/expire/del).
 * TTL'ler yalnızca kaydedilir, süre ilerlemez. Metotlar sınıf alanıdır (ok
 * fonksiyonu): `buildTestApp` stub'ı yayarak (`...redis`) kopyalar ve prototip
 * metotları yayılmaz.
 */
export class FakeRedis {
  store = new Map<string, string>();
  ttl = new Map<string, number>();

  get = async (key: string) => {
    return this.store.get(key) ?? null;
  };

  set = async (key: string, value: string, ...args: Array<string | number>) => {
    if (args.includes('NX') && this.store.has(key)) return null;
    this.store.set(key, String(value));
    const ex = args.indexOf('EX');
    if (ex >= 0) this.ttl.set(key, Number(args[ex + 1]));
    return 'OK';
  };

  getdel = async (key: string) => {
    const value = this.store.get(key) ?? null;
    this.store.delete(key);
    return value;
  };

  incr = async (key: string) => {
    const next = Number(this.store.get(key) ?? 0) + 1;
    this.store.set(key, String(next));
    return next;
  };

  expire = async (key: string, seconds: number) => {
    this.ttl.set(key, seconds);
    return 1;
  };

  del = async (...keys: string[]) => {
    let n = 0;
    for (const k of keys) if (this.store.delete(k)) n++;
    return n;
  };

  /** SCAN: tek turda tüm eşleşmeleri döner (yalnızca `*` joker karakteri). */
  scan = async (_cursor: string, _match: 'MATCH', pattern: string) => {
    const re = new RegExp('^' + pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    return ['0', [...this.store.keys()].filter((k) => re.test(k))] as [string, string[]];
  };

  /** MULTI: komutları sıraya alır, exec() ile sırayla çalıştırır. */
  multi = () => {
    const ops: Array<() => Promise<unknown>> = [];
    const chain = {
      set: (key: string, value: string, ...args: Array<string | number>) => { ops.push(() => this.set(key, value, ...args)); return chain; },
      del: (...keys: string[]) => { ops.push(() => this.del(...keys)); return chain; },
      exec: async () => {
        const out: Array<[null, unknown]> = [];
        for (const op of ops) out.push([null, await op()]);
        return out;
      },
    };
    return chain;
  };
}
