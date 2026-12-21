import { lookup } from 'dns/promises';
import { isIP } from 'net';

/**
 * Giden bağlantı hedefinin dahili ağa yönelmediğini doğrular (SSRF koruması).
 *
 * Neden gerekli: şirket SMTP ayarındaki `host` admin tarafından serbestçe
 * yazılabiliyor ve sunucu ona TCP bağlantısı açıyor. Doğrulama olmadan:
 *
 *   - `POST /companies/:id/smtp/test` yarı-kör bir SSRF + port tarayıcısıdır —
 *     hata metni çağırana döndüğü için `ECONNREFUSED` / `ETIMEDOUT` / SMTP
 *     yanıtı ayrımı dahili ağın haritasını çıkarır (`postgres:5432`,
 *     `redis:6379`, `169.254.169.254` metadata).
 *   - Kalıcı ayar olarak kaydedilirse o şirketin TÜM bildirim e-postaları
 *     (ticket içerikleri, takip linkleri) saldırganın MX'ine yönlenir.
 *
 * Bu bir uygulama rolüyle (admin) erişilebilen bir yetkidir; kök değil. Yani
 * "admin zaten güvenilir" argümanı yeterli değil: admin parolası ele geçirilirse
 * bu, ağ içi keşfe açılan bir kapıdır.
 *
 * ÖNEMLİ: Kontrol DNS çözümlemesinden SONRA yapılır. Sadece hostname'e bakmak
 * işe yaramaz — saldırgan `evil.tld`'yi 127.0.0.1'e çözecek şekilde ayarlayabilir
 * (DNS rebinding'in basit hâli).
 */

/** Engellenen IPv4 aralıkları — [ağ, maske uzunluğu]. */
const BLOCKED_V4: Array<[string, number]> = [
  ['0.0.0.0', 8], // "bu ağ"
  ['10.0.0.0', 8], // özel
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local — bulut metadata (169.254.169.254)
  ['172.16.0.0', 12], // özel
  ['192.0.0.0', 24], // IETF protokol tahsisi
  ['192.168.0.0', 16], // özel
  ['198.18.0.0', 15], // benchmark
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // ayrılmış
];

/** Belgeleme aralıkları (gerçek hedef olamaz) — v4 listesine ek. */
const DOC_V4: Array<[string, number]> = [
  ['192.0.2.0', 24],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
];

function v4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = (n << 8) | v;
  }
  return n >>> 0;
}

function isBlockedV4(ip: string): boolean {
  const addr = v4ToInt(ip);
  if (addr === null) return true; // ayrıştırılamıyorsa güvenli tarafa düş
  for (const [net, bits] of [...BLOCKED_V4, ...DOC_V4]) {
    const netInt = v4ToInt(net)!;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if ((addr & mask) === (netInt & mask)) return true;
  }
  return false;
}

/**
 * IPv6 adresini 16 bayta açar (`::` kısaltması, sondaki noktalı IPv4 ve `%zone`
 * dahil). Geçersizse null.
 *
 * Neden metin karşılaştırması yetmiyor: aynı adresin birçok yazımı vardır.
 * Eski kontrol yalnızca `::ffff:127.0.0.1` biçimini tanıyordu; `::ffff:7f00:1`
 * (aynı adres, onaltılık), `::7f00:1` (IPv4-uyumlu), `64:ff9b::7f00:1` (NAT64) ve
 * `2002:7f00:1::` (6to4) loopback'e ya da iç ağa giden IPv4'ü gizleyip geçiyordu.
 */
export function expandIPv6(ip: string): number[] | null {
  let addr = ip.toLowerCase();
  const zone = addr.indexOf('%');
  if (zone !== -1) addr = addr.slice(0, zone);
  let tail: number[] = [];
  const lastColon = addr.lastIndexOf(':');
  if (addr.slice(lastColon + 1).includes('.')) {
    const v4 = v4ToInt(addr.slice(lastColon + 1));
    if (v4 === null) return null;
    tail = [(v4 >>> 16) & 0xffff, v4 & 0xffff];
    // `::1.2.3.4` → `::`; `::ffff:1.2.3.4` → `::ffff`; `1:2:3:4:5:6:1.2.3.4` → `1:2:3:4:5:6`
    addr = addr[lastColon - 1] === ':' ? addr.slice(0, lastColon + 1) : addr.slice(0, lastColon);
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === '' ? [] : part.split(':'));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const groups = [...head, ...rest].map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  if (groups.some(Number.isNaN)) return null;
  const total = groups.length + tail.length;
  let words: number[];
  if (halves.length === 2) {
    if (total > 7) return null;
    const head16 = head.map((g) => parseInt(g, 16));
    const rest16 = rest.map((g) => parseInt(g, 16));
    words = [...head16, ...new Array(8 - total).fill(0), ...rest16, ...tail];
  } else {
    if (total !== 8) return null;
    words = [...groups, ...tail];
  }
  const bytes: number[] = [];
  for (const w of words) bytes.push((w >> 8) & 0xff, w & 0xff);
  return bytes;
}

const v4FromBytes = (b: number[], at: number) => `${b[at]}.${b[at + 1]}.${b[at + 2]}.${b[at + 3]}`;

/**
 * IPv6 içine gömülü IPv4'ü çıkarır: IPv4-mapped (::ffff:0:0/96), IPv4-uyumlu
 * (::/96, eski), NAT64 (64:ff9b::/96) ve 6to4 (2002::/16). Yoksa null.
 */
export function embeddedIPv4(bytes: number[]): string | null {
  const zero = (from: number, to: number) => bytes.slice(from, to).every((x) => x === 0);
  if (zero(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return v4FromBytes(bytes, 12);
  if (zero(0, 12)) return v4FromBytes(bytes, 12);
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && zero(4, 12)) {
    return v4FromBytes(bytes, 12);
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return v4FromBytes(bytes, 2);
  return null;
}

function isBlockedV6(ip: string): boolean {
  const b = expandIPv6(ip);
  if (!b) return true; // ayrıştırılamıyorsa güvenli tarafa düş
  if (b.every((x) => x === 0)) return true; // :: unspecified
  if (b.slice(0, 15).every((x) => x === 0) && b[15] === 1) return true; // ::1 loopback
  const v4 = embeddedIPv4(b);
  if (v4) return isBlockedV4(v4); // gömülü IPv4'e v4 kuralları uygulanır
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true; // fec0::/10 site-local (eski)
  if ((b[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (b[0] === 0xff) return true; // multicast
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) return true; // 64:ff9b:1::/48 yerel NAT64
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true; // 2001::/32 Teredo (IPv4 gizler)
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // 2001:db8::/32 belgeleme
  if (b[0] === 0x01 && b[1] === 0x00 && b.slice(2, 8).every((x) => x === 0)) return true; // 100::/64 discard
  return false;
}

export function isBlockedAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return isBlockedV4(ip);
  if (v === 6) return isBlockedV6(ip);
  return true; // IP değilse çağıran yanlış kullanıyor — reddet
}

export class BlockedHostError extends Error {
  constructor(host: string) {
    super(`Bu adrese bağlantı kurulamaz: ${host}`);
    this.name = 'BlockedHostError';
  }
}

/**
 * Hostname'in dahili/ayrılmış bir adrese çözülmediğini doğrular.
 *
 * Çözülen TÜM adresler kontrol edilir: bir isim hem public hem private A kaydı
 * döndürebilir ve bağlantı hangisine gideceğini garanti etmez.
 *
 * @throws {BlockedHostError} hedef engelli bir aralıktaysa veya çözülemiyorsa
 */
export async function assertPublicHost(host: string): Promise<void> {
  const trimmed = host.trim();
  if (!trimmed) throw new BlockedHostError(host);

  // Doğrudan IP verildiyse çözümlemeye gerek yok.
  if (isIP(trimmed)) {
    if (isBlockedAddress(trimmed)) throw new BlockedHostError(host);
    return;
  }

  let results: Array<{ address: string }>;
  try {
    results = await lookup(trimmed, { all: true });
  } catch {
    // Çözülemeyen isim zaten bağlanamaz; net bir hata ver.
    throw new BlockedHostError(host);
  }

  if (results.length === 0) throw new BlockedHostError(host);
  for (const r of results) {
    if (isBlockedAddress(r.address)) throw new BlockedHostError(host);
  }
}

/** RFC 1918 / CGNAT / IPv6 ULA — kurum içi ağ adresleri. */
const PRIVATE_V4: Array<[string, number]> = [
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['100.64.0.0', 10],
];

export function isPrivateNetworkAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 6) {
    const b = expandIPv6(ip);
    if (!b) return false;
    // Yalnızca mapped/uyumlu biçim iç ağ sayılır (NAT64/6to4 bir ağ geçidinden geçer).
    const zero = b.slice(0, 10).every((x) => x === 0);
    if (zero && ((b[10] === 0xff && b[11] === 0xff) || (b[10] === 0 && b[11] === 0))) {
      return isPrivateNetworkAddress(v4FromBytes(b, 12));
    }
    return (b[0] & 0xfe) === 0xfc;
  }
  if (v !== 4) return false;
  const addr = v4ToInt(ip);
  if (addr === null) return false;
  return PRIVATE_V4.some(([net, bits]) => {
    const mask = (0xffffffff << (32 - bits)) >>> 0;
    return (addr & mask) === (v4ToInt(net)! & mask);
  });
}

/**
 * Admin'in girdiği entegrasyon hedefi (SMTP, IMAP, LDAP, OIDC issuer) için SSRF denetimi.
 *
 * Varsayılan `assertPublicHost` ile aynıdır. `allowPrivate` (env:
 * `ALLOW_PRIVATE_INTEGRATION_HOSTS=true`) yalnızca KURUM İÇİ ağ aralıklarına
 * (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7) izin verir — şirket içi Exchange,
 * AD ya da Keycloak için. Loopback, link-local (bulut metadata 169.254.169.254) ve
 * diğer ayrılmış aralıklar HER DURUMDA engelli kalır.
 *
 * Bilinçli bir tercih: açıldığında admin, aynı ağdaki iç servislere (ör. Docker ağındaki
 * veritabanı) bağlantı denetleyebilir. Yalnızca iç ağ entegrasyonu gerekiyorsa açılmalı.
 */
/** Çözülmüş bir adresin entegrasyon hedefi olarak kabul edilip edilmediği. */
export function isAllowedIntegrationAddress(ip: string, allowPrivate: boolean): boolean {
  if (!isBlockedAddress(ip)) return true;
  return allowPrivate && isPrivateNetworkAddress(ip);
}

export async function assertIntegrationHost(host: string, allowPrivate: boolean): Promise<void> {
  if (!allowPrivate) return assertPublicHost(host);
  const trimmed = host.trim();
  if (!trimmed) throw new BlockedHostError(host);
  const check = (ip: string) => {
    if (!isAllowedIntegrationAddress(ip, true)) throw new BlockedHostError(host);
  };
  if (isIP(trimmed)) return check(trimmed);
  let results: Array<{ address: string }>;
  try {
    results = await lookup(trimmed, { all: true });
  } catch {
    throw new BlockedHostError(host);
  }
  if (results.length === 0) throw new BlockedHostError(host);
  results.forEach(r => check(r.address));
}
