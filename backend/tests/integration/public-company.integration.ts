import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '../../src/generated/prisma/client.js';

/** Kimliksiz şirket uçları: iç alanlar dönmez, pasif şirket görünmez, branding yolu kısıtlı. */

let app: FastifyInstance;
let prisma: PrismaClient;
let companyId: string;
let inactiveId: string;

beforeAll(async () => {
  app = await (await import('../../src/app.js')).buildApp();
  await app.ready();
  prisma = (await import('../../src/db.js')).prisma;
  // Paralel dosyalar "ilk etkin şirket"i kullanır: etkin şirket listesi
  // DEĞİŞTİRİLMEZ. Etkin şirket salt okunur, pasif senaryo için baştan pasif
  // bir şirket oluşturulur.
  const seeded = await prisma.company.findFirstOrThrow({ where: { isActive: true, categories: { some: {} } }, orderBy: { name: 'asc' }, select: { id: true, groupType: true } });
  companyId = seeded.id;
  const inactive = await prisma.company.create({
    data: {
      name: `Pasif Test ${Date.now()}`, groupType: seeded.groupType, isActive: false,
      locations: { create: { name: 'Merkez' } },
    },
  });
  inactiveId = inactive.id;
});

afterAll(async () => {
  await prisma.location.deleteMany({ where: { companyId: inactiveId } });
  await prisma.company.delete({ where: { id: inactiveId } });
  await app.close();
});

describe('public şirket uçları', () => {
  it('detay iç alanları ve otomatik atama kimliğini döndürmez', async () => {
    const res = await app.inject({ method: 'GET', url: `/companies/${companyId}` });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.categories.length).toBeGreaterThan(0);
    expect(data).not.toHaveProperty('notificationEmail');
    expect(data).not.toHaveProperty('settings');
    expect(data.categories.every((c: object) => !('autoAssignTo' in c))).toBe(true);
    const cats = await app.inject({ method: 'GET', url: `/companies/${companyId}/categories` });
    expect(cats.json().data.every((c: object) => !('autoAssignTo' in c))).toBe(true);
  });

  it('pasif şirket detayı 404, alt listeleri boş', async () => {
    expect((await app.inject({ method: 'GET', url: `/companies/${inactiveId}` })).statusCode).toBe(404);
    for (const sub of ['locations', 'categories', 'custom-fields']) {
      expect((await app.inject({ method: 'GET', url: `/companies/${inactiveId}/${sub}` })).json().data).toEqual([]);
    }
  });

  it('branding: şirket kimliği cuid olmalı', async () => {
    expect((await app.inject({ method: 'GET', url: '/branding/../logo.png' })).statusCode).not.toBe(200);
    expect((await app.inject({ method: 'GET', url: '/branding/%2E%2E/logo.png' })).statusCode).not.toBe(200);
    expect((await app.inject({ method: 'GET', url: '/branding/uploads/logo.png' })).statusCode).toBe(400);
  });
});
