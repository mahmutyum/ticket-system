import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '../../src/generated/prisma/client.js';

/** Talep ataması: kapsam dışı / pasif / var olmayan personele atama 400 (500 değil). */

let app: FastifyInstance;
let prisma: PrismaClient;
let auth: { authorization: string };
let ticketId: string;
let outsiderId: string;

beforeAll(async () => {
  app = await (await import('../../src/app.js')).buildApp();
  await app.ready();
  prisma = (await import('../../src/db.js')).prisma;
  const token = (await app.inject({ method: 'POST', url: '/auth/staff/login', payload: { email: 'admin@company.com', password: 'admin123' } })).json().data.accessToken;
  auth = { authorization: `Bearer ${token}` };
  const ticket = await prisma.ticket.findFirstOrThrow({ select: { id: true, companyId: true } });
  ticketId = ticket.id;
  const outsider = await prisma.staff.create({
    data: { email: `outsider-${Date.now()}@example.com`, fullName: 'Kapsam Dışı', passwordHash: 'x', role: 'it_staff' },
  });
  outsiderId = outsider.id;
});

afterAll(async () => {
  await prisma.staff.delete({ where: { id: outsiderId } }).catch(() => undefined);
  await app.close();
});

const assign = (assignedToId: string) => app.inject({ method: 'PUT', url: `/tickets/${ticketId}`, headers: auth, payload: { assignedToId } });

describe('talep ataması', () => {
  it('şirkete erişimi olmayan personele atanamaz', async () => {
    expect((await assign(outsiderId)).statusCode).toBe(400);
  });

  it('var olmayan kimlik 400 döner (yabancı anahtar hatası 500 değil)', async () => {
    expect((await assign('cl0000000000000000000000')).statusCode).toBe(400);
  });
});

describe('görev atananları', () => {
  it('görevin şirketine erişemeyen personel atanamaz; şirkete atanmış olan atanabilir', async () => {
    const location = await prisma.location.findFirstOrThrow({ where: { isActive: true }, select: { id: true, companyId: true } });
    const member = await prisma.staff.findFirstOrThrow({
      where: { isActive: true, role: 'it_staff', assignedCompanies: { some: { companyId: location.companyId } } },
      select: { id: true },
    });
    const create = (assigneeIds: string[]) => app.inject({
      method: 'POST', url: '/tasks', headers: auth,
      payload: { title: 'Yazıcı kontrolü', description: 'Kat yazıcısını kontrol et', locationId: location.id, assigneeIds },
    });

    expect((await create([outsiderId])).statusCode).toBe(400);
    const ok = await create([member.id]);
    expect(ok.statusCode, ok.body).toBe(201);
    const taskId = ok.json().data.id;
    try {
      const update = await app.inject({ method: 'PUT', url: `/tasks/${taskId}`, headers: auth, payload: { assigneeIds: [member.id, outsiderId] } });
      expect(update.statusCode).toBe(400);
    } finally {
      await prisma.task.delete({ where: { id: taskId } });
    }
  });
});
