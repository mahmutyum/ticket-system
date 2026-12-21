import { beforeAll } from 'vitest';
import Redis from 'ioredis';

/**
 * Rate limit sayaçları v1.4'ten beri Redis'te tutulur ve süreçler arasında PAYLAŞILIR
 * (üretimde istenen davranış). Entegrasyon dosyalarının her biri kendi uygulamasını
 * kurup aynı IP'den giriş yaptığı için sayaçlar dosyalar — ve art arda koşular —
 * arasında birikir, login limiti (5/dk) testleri 429'a düşürür. Her dosyadan önce
 * yalnızca limit sayaçları (`rl:*`) temizlenir; başka hiçbir anahtara dokunulmaz.
 */
beforeAll(async () => {
  const redis = new Redis(process.env.REDIS_URL!, { protocol: 2 });
  try {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'rl:*', 'COUNT', 500);
      cursor = next;
      if (keys.length) await redis.del(...keys);
    } while (cursor !== '0');
  } finally {
    await redis.quit();
  }
});
