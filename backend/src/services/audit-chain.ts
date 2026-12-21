import crypto from 'node:crypto';
import type { AuditLog, PrismaClient } from '../generated/prisma/client.js';
import { decrypt, encrypt } from '../utils/crypto.js';

/**
 * Denetim kaydı kurcalama kanıtı (v1.4).
 *
 * `audit_log` düz bir tabloydu: veritabanına yazabilen biri bir satırı değiştirip
 * silebilir ve geriye iz kalmazdı — kasa `reveal` kayıtları dahil. Burada her kayıt
 * sıra numarası (`seq`) alır ve bir önceki kaydın özetine zincirlenir:
 *
 *   hash = HMAC-SHA256(anahtar, [seq, prevHash, kayıt alanları])
 *
 * - Anahtar rastgele üretilir ve `audit_chain_state.key_enc` içinde CREDENTIALS_ENC_KEY
 *   ile şifreli durur. Yalnızca veritabanına erişen biri (döküm, SQL enjeksiyonu,
 *   pgAdmin) geçerli bir özet ÜRETEMEZ; düz SHA-256 zinciri bunu sağlamazdı.
 * - Mühürleme kayıt eklendikten hemen sonra yapılır (`createAuditLog`), Postgres
 *   advisory lock ile serileştirilir; eşzamanlı yazımlar zinciri çatallayamaz.
 * - `audit_chain_state` zincirin başını tutar: sondan silinen kayıtlar da fark edilir.
 *
 * SINIR: uygulama anahtarını da ele geçiren biri zinciri baştan yazabilir; durum
 * satırını eski bir kopyasıyla değiştiren biri sondaki kayıtları geri sarabilir. Buna
 * karşı çapa dışarıda tutulmalıdır (`GET /audit-logs/verify` çıktısındaki headSeq /
 * headHash değerini düzenli olarak sistem dışına kaydedin — bkz. docs/operations.md).
 */

/** pg_advisory_xact_lock anahtarı — yalnızca bu modül kullanır. */
const CHAIN_LOCK_ID = 7_140_001;
const SEAL_BATCH = 500;

type ChainRow = Pick<AuditLog, 'id' | 'entityType' | 'entityId' | 'action' | 'changes' | 'performedBy' | 'ipAddress' | 'createdAt'>;

/** jsonb anahtar sırasını korumaz; özet için anahtarlar sıralanarak serileştirilir. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export function chainHash(key: Buffer, seq: number, prevHash: string, row: ChainRow): string {
  const payload = stableStringify([
    seq, prevHash, row.id, row.entityType, row.entityId, row.action, row.changes,
    row.performedBy, row.ipAddress ?? null, row.createdAt.toISOString(),
  ]);
  return crypto.createHmac('sha256', key).update(payload, 'utf8').digest('hex');
}

type Tx = Pick<PrismaClient, 'auditLog' | 'auditChainState' | '$executeRaw'>;

async function lockAndLoadState(tx: Tx) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CHAIN_LOCK_ID})`;
  const existing = await tx.auditChainState.findUnique({ where: { id: 1 } });
  if (existing) return existing;
  return tx.auditChainState.create({
    data: { id: 1, keyEnc: encrypt(crypto.randomBytes(32).toString('hex')) },
  });
}

const chainKey = (state: { keyEnc: string }) => Buffer.from(decrypt(state.keyEnc), 'hex');

/**
 * Mühürlenmemiş kayıtları zincire ekler; mühürlenen kayıt sayısını döner.
 *
 * Gerçek PrismaClient ister (interaktif transaction). Birim testlerinde `db.js`
 * yalnızca `auditLog.create` içeren bir sahteyle değiştirilir; o durumda sessizce
 * atlanır — zincir doğruluğu entegrasyon testlerinde gerçek Postgres'le sınanır.
 */
export async function sealAuditChain(prisma: PrismaClient): Promise<number> {
  if (typeof (prisma as { $transaction?: unknown }).$transaction !== 'function') return 0;
  let total = 0;
  for (;;) {
    const sealed = await prisma.$transaction(async (tx) => {
      const state = await lockAndLoadState(tx);
      const rows = await tx.auditLog.findMany({
        where: { seq: null },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: SEAL_BATCH,
      });
      if (rows.length === 0) return 0;
      const key = chainKey(state);
      let seq = state.headSeq;
      let prev = state.headHash;
      for (const row of rows) {
        seq += 1;
        const hash = chainHash(key, seq, prev, row);
        await tx.auditLog.update({ where: { id: row.id }, data: { seq, prevHash: prev, hash } });
        prev = hash;
      }
      await tx.auditChainState.update({ where: { id: 1 }, data: { headSeq: seq, headHash: prev } });
      return rows.length;
    }, { timeout: 60_000, maxWait: 15_000 });
    total += sealed;
    if (sealed < SEAL_BATCH) return total;
  }
}

export interface ChainVerification {
  ok: boolean;
  /** Doğrulanan mühürlü kayıt sayısı. */
  checked: number;
  /** Henüz mühürlenmemiş kayıt sayısı (normalde 0). */
  unsealed: number;
  headSeq: number;
  headHash: string;
  /** Saklama süresiyle budanan son sıra numarası (0 = budama yok). */
  prunedSeq: number;
  /** Zincirin ilk bozulduğu sıra numarası. */
  brokenAtSeq: number | null;
  reason: 'hash_mismatch' | 'sequence_gap' | 'head_mismatch' | null;
}

/** Zinciri baştan (ya da budama çapasından) sona yeniden hesaplar. */
export async function verifyAuditChain(prisma: PrismaClient): Promise<ChainVerification> {
  await sealAuditChain(prisma);
  const state = await prisma.auditChainState.findUnique({ where: { id: 1 } });
  const unsealed = await prisma.auditLog.count({ where: { seq: null } });
  const result: ChainVerification = {
    ok: true, checked: 0, unsealed,
    headSeq: state?.headSeq ?? 0, headHash: state?.headHash ?? '',
    prunedSeq: state?.prunedSeq ?? 0, brokenAtSeq: null, reason: null,
  };
  if (!state) {
    // Durum satırı yokken mühürlü kayıt olması, satırın silindiğini gösterir.
    const orphan = await prisma.auditLog.findFirst({ where: { seq: { not: null } }, orderBy: { seq: 'asc' }, select: { seq: true } });
    if (orphan) return { ...result, ok: false, brokenAtSeq: orphan.seq, reason: 'head_mismatch' };
    return result;
  }
  const key = chainKey(state);
  let seq = state.prunedSeq;
  let prev = state.prunedHash;
  const fail = (at: number, reason: ChainVerification['reason']): ChainVerification => ({ ...result, ok: false, brokenAtSeq: at, reason });
  for (;;) {
    const rows = await prisma.auditLog.findMany({
      where: { seq: { gt: seq } },
      orderBy: { seq: 'asc' },
      take: 1000,
    });
    if (rows.length === 0) break;
    for (const row of rows) {
      if (row.seq !== seq + 1) return fail(seq + 1, 'sequence_gap');
      if (row.prevHash !== prev || row.hash !== chainHash(key, row.seq, prev, row)) return fail(row.seq, 'hash_mismatch');
      seq = row.seq;
      prev = row.hash;
      result.checked += 1;
    }
  }
  if (seq !== state.headSeq || prev !== state.headHash) return fail(seq + 1, 'head_mismatch');
  return result;
}

function auditCutoff(days: number, now = new Date()): Date {
  if (!Number.isInteger(days) || days < 90) {
    throw new Error('AUDIT_RETENTION_DAYS en az 90 olan bir tam sayı olmalı (0 = süresiz)');
  }
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

/** `AUDIT_RETENTION_DAYS` — 0/boş: denetim kaydı süresiz saklanır. */
export function auditRetentionDays(): number {
  return Number(process.env.AUDIT_RETENTION_DAYS ?? 0);
}

/** Saklama süresini aşan denetim kaydı sayısı (yalnızca rapor). */
export async function countExpiredAuditLogs(prisma: Pick<PrismaClient, 'auditLog'>, days: number): Promise<number> {
  if (days === 0) return 0;
  return prisma.auditLog.count({ where: { createdAt: { lt: auditCutoff(days) }, seq: { not: null } } });
}

/**
 * Saklama süresini aşan kayıtları siler — YIKICI, yalnızca CLI'dan çağrılır.
 *
 * Yalnızca zincirin BAŞINDAN kesintisiz bir önek silinir ve son silinen kaydın
 * özeti çapa olarak saklanır; böylece kalan zincir doğrulanabilir kalır.
 */
export async function pruneAuditLogs(prisma: PrismaClient, days: number): Promise<number> {
  if (days === 0) return 0;
  const cutoff = auditCutoff(days);
  await sealAuditChain(prisma);
  return prisma.$transaction(async (tx) => {
    const state = await lockAndLoadState(tx);
    // Süresi dolmamış İLK kayıt sınırı belirler; ondan öncekiler silinir.
    const firstKept = await tx.auditLog.findFirst({
      where: { seq: { not: null }, createdAt: { gte: cutoff } },
      orderBy: { seq: 'asc' },
      select: { seq: true },
    });
    const boundary = firstKept ? firstKept.seq! - 1 : state.headSeq;
    if (boundary <= state.prunedSeq) return 0;
    const last = await tx.auditLog.findUnique({ where: { seq: boundary }, select: { hash: true } });
    if (!last?.hash) throw new Error(`Denetim zinciri bozuk: seq ${boundary} bulunamadı — budama iptal edildi`);
    const deleted = await tx.auditLog.deleteMany({ where: { seq: { lte: boundary } } });
    await tx.auditChainState.update({ where: { id: 1 }, data: { prunedSeq: boundary, prunedHash: last.hash } });
    return deleted.count;
  }, { timeout: 10 * 60_000, maxWait: 30_000 });
}
