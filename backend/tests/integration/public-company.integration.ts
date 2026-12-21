import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '../../src/generated/prisma/client.js';

/** Kimliksiz şirket uçları: iç alanlar dönmez, pasif şirket görünmez, branding yolu kısıtlı. */

let app: FastifyInstance;
let prisma: PrismaClient;
let companyId: string;

beforeAll(async () => {
  app = await (await import('../../src/app.js')).buildApp();
  await app.ready();
  prisma = (await import('../../src/db.js')).prisma;
  companyId = (await prisma.company.findFirstOrThrow({ where: { isActive: true } })).id;
});

afterAll(async () => {
  await app.close();
});

describe('public şirket uçları', () => {
  it('detay iç alanları ve otomatik atama kimliğini döndürmez', async () => {
    const res = await app.inject({ method: 'GET', url: `/companies/${companyId}` });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data).not.toHaveProperty('notificationEmail');
    expect(data).not.toHaveProperty('settings');
    expect(data.categories.every((c: object) => !('autoAssignTo' in c))).toBe(true);
    const cats = await app.inject({ method: 'GET', url: `/companies/${companyId}/categories` });
    expect(cats.json().data.every((c: object) => !('autoAssignTo' in c))).toBe(true);
  });

  it('pasif şirket detayı 404, alt listeleri boş', async () => {
    await prisma.company.update({ where: { id: companyId }, data: { isActive: false } });
    try {
      expect((await app.inject({ method: 'GET', url: `/companies/${companyId}` })).statusCode).toBe(404);
      for (const sub of ['locations', 'categories', 'custom-fields']) {
        expect((await app.inject({ method: 'GET', url: `/companies/${companyId}/${sub}` })).json().data).toEqual([]);
      }
    } finally {
      await prisma.company.update({ where: { id: companyId }, data: { isActive: true } });
    }
  });

  it('branding: şirket kimliği cuid olmalı', async () => {
    expect((await app.inject({ method: 'GET', url: '/branding/../logo.png' })).statusCode).not.toBe(200);
    expect((await app.inject({ method: 'GET', url: '/branding/%2E%2E/logo.png' })).statusCode).not.toBe(200);
    expect((await app.inject({ method: 'GET', url: '/branding/uploads/logo.png' })).statusCode).toBe(400);
  });
});
