import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { requiredCustomFields } from './custom-fields.helper.js';

/**
 * Portal talebi: referanslar şirkete ait ve etkin olmalı, özel alanlar sunucuda
 * doğrulanır; mevcut kullanıcının profili kimliksiz girdiyle ezilmez.
 */

let app: FastifyInstance;
let prisma: PrismaClient;
let companyId: string;
let otherCompanyId: string;
let base: Record<string, unknown>;
let domain: string;

beforeAll(async () => {
  app = await (await import('../../src/app.js')).buildApp();
  await app.ready();
  prisma = (await import('../../src/db.js')).prisma;
  const category = await prisma.category.findFirstOrThrow({
    where: { companyId: { not: null }, isActive: true, company: { isActive: true } },
    include: { company: { include: { locations: { where: { isActive: true } } } } },
  });
  companyId = category.companyId!;
  otherCompanyId = (await prisma.company.findFirstOrThrow({ where: { id: { not: companyId }, isActive: true } })).id;
  domain = ((category.company!.allowedDomains as string[])[0]) ?? 'example.com';
  base = {
    companyId, locationId: category.company!.locations[0].id, categoryId: category.id,
    customFields: await requiredCustomFields(prisma, companyId),
    fullName: 'Portal Test', phone: '05551112233', subject: 'Portal doğrulama', description: 'Referans doğrulama testi',
  };
});

afterAll(async () => {
  await app.close();
});

const create = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/tickets', payload });
const mail = (tag: string) => `${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@${domain}`;

describe('portal talebi — referans doğrulaması', () => {
  it('başka şirketin lokasyonu reddedilir', async () => {
    const foreign = await prisma.location.findFirstOrThrow({ where: { companyId: otherCompanyId } });
    const res = await create({ ...base, email: mail('loc'), locationId: foreign.id });
    expect(res.statusCode).toBe(400);
  });

  it('başka şirketin kategorisi reddedilir', async () => {
    const foreign = await prisma.category.findFirst({ where: { companyId: otherCompanyId } });
    if (!foreign) return;
    const res = await create({ ...base, email: mail('cat'), categoryId: foreign.id });
    expect(res.statusCode).toBe(400);
  });

  it('başka şirketin özel alanı reddedilir', async () => {
    const foreign = await prisma.customField.create({
      data: { companyId: otherCompanyId, fieldName: `x_${Date.now()}`, fieldLabel: 'Yabancı', fieldType: 'text' },
    });
    try {
      const res = await create({ ...base, email: mail('cf'), customFields: [...(base.customFields as object[]), { fieldId: foreign.id, value: 'x' }] });
      expect(res.statusCode).toBe(400);
    } finally {
      await prisma.customField.delete({ where: { id: foreign.id } });
    }
  });

  it('zorunlu alan ve select seçeneği sunucuda denetlenir', async () => {
    const select = await prisma.customField.create({
      data: { companyId, fieldName: `s_${Date.now()}`, fieldLabel: 'Seçim', fieldType: 'select', options: ['A', 'B'], required: true },
    });
    try {
      const missing = await create({ ...base, email: mail('req') });
      expect(missing.statusCode).toBe(400);
      expect(missing.json().error).toContain('Seçim');
      const wrong = await create({ ...base, email: mail('sel'), customFields: [...(base.customFields as object[]), { fieldId: select.id, value: 'Z' }] });
      expect(wrong.statusCode).toBe(400);
      const ok = await create({ ...base, email: mail('ok'), customFields: [...(base.customFields as object[]), { fieldId: select.id, value: 'B' }] });
      expect(ok.statusCode, ok.body).toBe(201);
    } finally {
      await prisma.ticketCustomValue.deleteMany({ where: { customFieldId: select.id } });
      await prisma.customField.delete({ where: { id: select.id } });
    }
  });

  it('pasif şirkete talep açılamaz', async () => {
    // Seed şirketi pasife ALINMAZ: paralel dosyalar "ilk etkin şirket"i kullanır.
    const seeded = await prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { groupType: true } });
    const inactive = await prisma.company.create({ data: { name: `Pasif Talep ${Date.now()}`, groupType: seeded.groupType, isActive: false } });
    try {
      const res = await create({ ...base, companyId: inactive.id, email: mail('inactive') });
      expect(res.statusCode).toBe(404);
    } finally {
      await prisma.company.delete({ where: { id: inactive.id } });
    }
  });

  it('mevcut kullanıcının adı/telefonu kimliksiz talep ile değiştirilemez', async () => {
    const email = mail('victim');
    expect((await create({ ...base, email, fullName: 'Gerçek Kişi', phone: '05550000001' })).statusCode).toBe(201);
    expect((await create({ ...base, email, fullName: 'Saldırgan', phone: '05559999999' })).statusCode).toBe(201);
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user.fullName).toBe('Gerçek Kişi');
    expect(user.phone).toBe('05550000001');
  });

  it('aynı alıcıya saatte en fazla 10 talep bildirimi — sonrası 429', async () => {
    // IP başına route limiti (10/dk) bu testte araya girmesin: sayaç doğrudan sınıra getirilir.
    const email = mail('flood');
    await app.redis.set(`intake:mail:${email.toLowerCase()}`, '10', 'EX', 3600);
    const res = await create({ ...base, email });
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toContain('e-posta adresi');
    expect(await prisma.ticket.count({ where: { createdByEmail: email } })).toBe(0);
  });
});
