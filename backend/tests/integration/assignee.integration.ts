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
