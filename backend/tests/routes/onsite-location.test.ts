import { describe, expect, it, vi } from 'vitest';
import { authHeader, buildTestApp } from '../helpers/app.js';

/** Yerinde destek: lokasyon talebin şirketine ait olmalı (başka şirketin adresi sızmasın). */

vi.mock('../../src/db.js', () => ({ prisma: { auditLog: { create: vi.fn() } } }));
vi.mock('../../src/jobs/queue.js', () => ({ queueEmail: vi.fn() }));
vi.mock('../../src/services/sse.service.js', () => ({ broadcastToStaff: vi.fn(), broadcastToTicket: vi.fn() }));

const TICKET_ID = 'clticket00000000000000000';
const OWN_LOC = 'clownloc00000000000000000';
const FOREIGN_LOC = 'clforeign0000000000000000';

async function makeApp() {
  const create = vi.fn(async () => { throw new Error('stop'); });
  const prisma = {
    ticket: { findUnique: vi.fn(async () => ({ id: TICKET_ID, companyId: 'co-a', createdByEmail: 'u@x.com', accessToken: 't', locale: 'tr', createdBy: null })) },
    location: { findUnique: vi.fn(async (args: { where: { id: string } }) => ({ companyId: args.where.id === OWN_LOC ? 'co-a' : 'co-b', isActive: true })) },
    onsiteSupport: { create },
  };
  const app = buildTestApp(prisma);
  const { onsiteRoutes } = await import('../../src/modules/onsite-support/onsite.routes.js');
  app.register(onsiteRoutes, { prefix: '/onsite-support' });
  await app.ready();
  return { app, create };
}

const payload = (locationId: string) => ({ ticketId: TICKET_ID, locationId, type: 'come_to_it_room', scheduledAt: '2026-12-22T09:00:00.000Z' });

describe('onsite lokasyon doğrulaması', () => {
  it('başka şirketin lokasyonu reddedilir; kayıt açılmaz', async () => {
    const { app, create } = await makeApp();
    const res = await app.inject({ method: 'POST', url: '/onsite-support', headers: authHeader('admin'), payload: payload(FOREIGN_LOC) });
    expect(res.statusCode, res.body).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });

  it('kendi şirketinin lokasyonu doğrulamayı geçer', async () => {
    const { app, create } = await makeApp();
    await app.inject({ method: 'POST', url: '/onsite-support', headers: authHeader('admin'), payload: payload(OWN_LOC) });
    expect(create).toHaveBeenCalled();
  });
});
