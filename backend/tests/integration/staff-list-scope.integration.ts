import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import bcrypt from 'bcrypt';
import type { PrismaClient } from '../../src/generated/prisma/client.js';

/** Personel listesi şirket kapsamına tabidir. */

let app: FastifyInstance;
let prisma: PrismaClient;
let auth: { authorization: string };
let ownCompanyId: string;
let otherCompanyId: string;
const ids: string[] = [];
const stamp = Date.now();

beforeAll(async () => {
  app = await (await import('../../src/app.js')).buildApp();
  await app.ready();
  prisma = (await import('../../src/db.js')).prisma;
  const companies = await prisma.company.findMany({ take: 2, orderBy: { name: 'asc' }, select: { id: true } });
  [ownCompanyId, otherCompanyId] = companies.map((c) => c.id);
  const passwordHash = await bcrypt.hash('Scope-test-123!', 4);
  const viewer = await prisma.staff.create({
    data: { email: `viewer-${stamp}@example.com`, fullName: 'Kapsamlı', passwordHash, role: 'it_staff', assignedCompanies: { create: { companyId: ownCompanyId } } },
  });
  const foreign = await prisma.staff.create({
    data: { email: `foreign-${stamp}@example.com`, fullName: 'Başka Şirket', passwordHash, role: 'it_staff', assignedCompanies: { create: { companyId: otherCompanyId } } },
  });
  ids.push(viewer.id, foreign.id);
  const token = (await app.inject({ method: 'POST', url: '/auth/staff/login', payload: { email: viewer.email, password: 'Scope-test-123!' } })).json().data.accessToken;
  auth = { authorization: `Bearer ${token}` };
});

afterAll(async () => {
  await prisma.staff.deleteMany({ where: { id: { in: ids } } });
  await app.close();
});

describe('GET /staff — şirket kapsamı', () => {
  it('kapsam dışı şirketin personeli listelenmez; kendisi ve admin listelenir', async () => {
    const res = await app.inject({ method: 'GET', url: '/staff', headers: auth });
    expect(res.statusCode).toBe(200);
    const emails = res.json().data.map((s: { email: string }) => s.email);
    expect(emails).toContain(`viewer-${stamp}@example.com`);
    expect(emails).toContain('admin@company.com');
    expect(emails).not.toContain(`foreign-${stamp}@example.com`);
  });

  it('kapsam dışı companyId boş liste döner', async () => {
    const res = await app.inject({ method: 'GET', url: `/staff?companyId=${otherCompanyId}`, headers: auth });
    expect(res.json().data).toEqual([]);
  });
});
