import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../../src/db.js';
import { createAuditLog } from '../../src/middleware/audit.js';
import { pruneAuditLogs, sealAuditChain, verifyAuditChain } from '../../src/services/audit-chain.js';
import { hashAccessToken, sealLegacyAccessTokens } from '../../src/utils/access-token.js';
import { requiredCustomFields } from './custom-fields.helper.js';

/**
 * v1.4 — denetim zinciri ve görüntüleyici, gerçek PostgreSQL üzerinde.
 *
 * Zincir advisory lock + interaktif transaction kullandığı için birim testinde
 * taklit edilemez; kurcalama tespiti burada gerçek satırlar değiştirilerek sınanır.
 */
let app: FastifyInstance;
let admin: Record<string, string>;
let staff: Record<string, string>;
/** Art arda koşularda önceki koşunun kayıtlarıyla karışmasın. */
const RUN = `itest-${Date.now()}`;

const login = async (email: string, password: string) => ({
  authorization: `Bearer ${(await app.inject({ method: 'POST', url: '/auth/staff/login', payload: { email, password } })).json().data.accessToken}`,
});

beforeAll(async () => {
  app = await (await import('../../src/app.js')).buildApp();
  await app.ready();
  admin = await login('admin@company.com', 'admin123');
  staff = await login('it@company.com', 'staff123');
});

afterAll(async () => {
  await app.close();
});

describe('denetim zinciri', () => {
  it('yazılan her kayıt hemen mühürlenir ve zincir doğrulanır', async () => {
    await createAuditLog({ entityType: RUN, entityId: 'e1', action: 'first', changes: { z: 1, a: { y: 2, b: 3 } }, performedBy: 'itest@x.com', ipAddress: '10.0.0.1' });
    await createAuditLog({ entityType: RUN, entityId: 'e2', action: 'second', performedBy: 'itest@x.com' });
    const rows = await prisma.auditLog.findMany({ where: { entityType: RUN }, orderBy: { seq: 'asc' } });
    expect(rows).toHaveLength(2);
    expect(rows[0].seq).not.toBeNull();
    expect(rows[1].seq).toBe(rows[0].seq! + 1);
    expect(rows[1].prevHash).toBe(rows[0].hash);
    const result = await verifyAuditChain(prisma);
    expect(result).toMatchObject({ ok: true, unsealed: 0, brokenAtSeq: null });
    expect(result.checked).toBeGreaterThanOrEqual(2);
  });

  it('eşzamanlı yazımlar zinciri çatallamaz (sıra numaraları kesintisiz)', async () => {
    await Promise.all(Array.from({ length: 12 }, (_, i) =>
      createAuditLog({ entityType: `${RUN}-par`, entityId: String(i), action: 'parallel', performedBy: 'itest@x.com' })));
    await sealAuditChain(prisma);
    expect((await verifyAuditChain(prisma)).ok).toBe(true);
  });

  it('değiştirilen kayıt tespit edilir; düzeltilince zincir yeniden geçerlidir', async () => {
    const row = await prisma.auditLog.findFirstOrThrow({ where: { entityType: RUN, action: 'first' } });
    await prisma.auditLog.update({ where: { id: row.id }, data: { performedBy: 'attacker@x.com' } });
    expect(await verifyAuditChain(prisma)).toMatchObject({ ok: false, brokenAtSeq: row.seq, reason: 'hash_mismatch' });
    await prisma.auditLog.update({ where: { id: row.id }, data: { performedBy: 'itest@x.com' } });
    expect((await verifyAuditChain(prisma)).ok).toBe(true);
  });

  it('aradan silinen kayıt tespit edilir (sıra boşluğu)', async () => {
    await createAuditLog({ entityType: `${RUN}-del`, entityId: 'a', action: 'keep', performedBy: 'itest@x.com' });
    await createAuditLog({ entityType: `${RUN}-del`, entityId: 'b', action: 'victim', performedBy: 'itest@x.com' });
    await createAuditLog({ entityType: `${RUN}-del`, entityId: 'c', action: 'keep', performedBy: 'itest@x.com' });
    const victim = await prisma.auditLog.findFirstOrThrow({ where: { entityType: `${RUN}-del`, action: 'victim' } });
    await prisma.auditLog.delete({ where: { id: victim.id } });
    expect(await verifyAuditChain(prisma)).toMatchObject({ ok: false, brokenAtSeq: victim.seq, reason: 'sequence_gap' });
    // Testi izole bırak: silinen satır aynı değerlerle geri konur.
    await prisma.auditLog.create({ data: victim as never });
    expect((await verifyAuditChain(prisma)).ok).toBe(true);
  });

  it('sondan silinen kayıt tespit edilir (zincir başı uyuşmaz)', async () => {
    const last = await prisma.auditLog.findFirstOrThrow({ orderBy: { seq: 'desc' } });
    await prisma.auditLog.delete({ where: { id: last.id } });
    expect(await verifyAuditChain(prisma)).toMatchObject({ ok: false, reason: 'head_mismatch' });
    await prisma.auditLog.create({ data: last as never });
    expect((await verifyAuditChain(prisma)).ok).toBe(true);
  });

  it('saklama budaması zincirin başından keser ve kalan zincir doğrulanır', async () => {
    const before = await verifyAuditChain(prisma);
    // En eski iki kaydı saklama süresinin dışına it (createdAt özete dahil → önce yeniden mühürle).
    const oldest = await prisma.auditLog.findMany({ orderBy: { seq: 'asc' }, take: 2 });
    expect(await pruneAuditLogs(prisma, 90)).toBe(0); // hiçbiri eski değil
    await prisma.auditLog.updateMany({ data: { seq: null, prevHash: null, hash: null } });
    await prisma.auditChainState.update({ where: { id: 1 }, data: { headSeq: 0, headHash: '', prunedSeq: 0, prunedHash: '' } });
    await prisma.auditLog.updateMany({ where: { id: { in: oldest.map((r) => r.id) } }, data: { createdAt: new Date('2020-01-01T00:00:00Z') } });
    await sealAuditChain(prisma);
    expect(await pruneAuditLogs(prisma, 90)).toBe(2);
    const after = await verifyAuditChain(prisma);
    expect(after).toMatchObject({ ok: true, prunedSeq: 2 });
    expect(after.checked).toBe(before.checked - 2);
  });
});

describe('GET /audit-logs', () => {
  it('yalnızca admin erişir', async () => {
    expect((await app.inject({ method: 'GET', url: '/audit-logs', headers: staff })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/audit-logs/verify', headers: staff })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/audit-logs/export/csv', headers: staff })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/audit-logs' })).statusCode).toBe(401);
  });

  it('filtreler, sayfalar ve otomatik api_mutation kayıtlarını varsayılan olarak gizler', async () => {
    const res = await app.inject({ method: 'GET', url: `/audit-logs?entityType=${RUN}-par&limit=5`, headers: admin });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.data).toHaveLength(5);
    expect(body.pagination.total).toBe(12);
    expect(body.entityTypes).toContain(`${RUN}-par`);
    expect(body.data[0]).not.toHaveProperty('hash');

    // Bir mutasyon → api_mutation kaydı oluşur ama varsayılan listede görünmez.
    await app.inject({ method: 'PATCH', url: '/auth/staff/preferences', headers: admin, payload: { locale: 'tr' } });
    await new Promise((r) => setTimeout(r, 300)); // onResponse kancası yanıttan sonra yazar
    const all = (await app.inject({ method: 'GET', url: '/audit-logs?limit=100', headers: admin })).json();
    expect(all.data.some((r: { entityType: string }) => r.entityType === 'api_mutation')).toBe(false);
    const generic = (await app.inject({ method: 'GET', url: '/audit-logs?includeGeneric=true&limit=100', headers: admin })).json();
    expect(generic.data.some((r: { entityType: string }) => r.entityType === 'api_mutation')).toBe(true);
  });

  it('doğrulama ucu zincir durumunu döner', async () => {
    const res = await app.inject({ method: 'GET', url: '/audit-logs/verify', headers: admin });
    expect(res.json().data).toMatchObject({ ok: true, unsealed: 0 });
  });

  it('CSV dışa aktarma formül enjeksiyonunu nötrler ve kendisi de denetlenir', async () => {
    await createAuditLog({ entityType: `${RUN}-csv`, entityId: 'x', action: '=cmd|calc', performedBy: 'itest@x.com' });
    const res = await app.inject({ method: 'GET', url: `/audit-logs/export/csv?entityType=${RUN}-csv`, headers: admin });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.body).toContain("'=cmd|calc");
    expect(await prisma.auditLog.count({ where: { action: 'audit_export' } })).toBeGreaterThanOrEqual(1);
  });
});

describe('public token saklama', () => {
  it('token DB\'de düz metin durmaz; v1.4 öncesi satır açılışta şifrelenir ve link çalışmaya devam eder', async () => {
    const category = await prisma.category.findFirstOrThrow({ where: { companyId: { not: null }, isActive: true }, include: { company: { include: { locations: true } } } });
    const domain = ((category.company!.allowedDomains as string[])[0]) ?? 'example.com';
    const created = await app.inject({
      method: 'POST', url: '/tickets',
      payload: {
        companyId: category.companyId, locationId: category.company!.locations[0].id, categoryId: category.id,
        customFields: await requiredCustomFields(prisma, category.companyId!),
        email: `tok-${Date.now()}@${domain}`, fullName: 'Token Test', phone: '05551112233',
        subject: 'Token saklama', description: 'v1.4 token saklama testi',
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const token: string = created.json().data.accessToken;
    const row = await prisma.ticket.findUniqueOrThrow({ where: { accessTokenHash: hashAccessToken(token) } });
    expect(row.legacyAccessToken).toBeNull();
    expect(JSON.stringify(row)).not.toContain(token);

    // v1.4 öncesi durumu canlandır: düz metin sütun dolu, şifreli kopya boş (migration sonrası hâl).
    await prisma.ticket.update({ where: { id: row.id }, data: { legacyAccessToken: token, accessTokenEnc: '' } });
    expect(await sealLegacyAccessTokens(prisma)).toBe(1);
    const sealed = await prisma.ticket.findUniqueOrThrow({ where: { id: row.id } });
    expect(sealed.legacyAccessToken).toBeNull();
    expect((await app.inject({ method: 'GET', url: `/public/ticket/${token}` })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/public/ticket/${token}x` })).statusCode).toBe(404);
  });
});
