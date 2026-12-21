import { encrypt } from '../../src/utils/crypto.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildTestApp } from '../helpers/app.js';

/**
 * POST /public/track — ticket numarası + e-posta erişim token'ını YANITTA
 * döndürmez; eşleşirse link talep sahibine e-postalanır. Yanıt eşleşme olsun
 * olmasın aynıdır (oracle yok).
 */

vi.mock('../../src/db.js', () => ({ prisma: { auditLog: { create: vi.fn() } } }));
const queueEmail = vi.fn(async (_data: any) => {});
vi.mock('../../src/jobs/queue.js', () => ({
  queueEmail: (data: any) => queueEmail(data),
  queueSms: vi.fn(async () => {}),
  queueWebhookDelivery: vi.fn(async () => {}),
}));

const TICKET = {
  id: 't1', ticketNumber: 'TKT-2026-00001', createdByEmail: 'user@co.com', locale: 'tr',
  companyId: 'co-1', accessTokenEnc: encrypt('secret-token'), accessTokenExpiresAt: null,
};

async function makeApp(found: any, counter = 1) {
  const prisma = { ticket: { findFirst: vi.fn(async () => found), update: vi.fn(async () => ({})) } };
  const app = buildTestApp(prisma, { incr: vi.fn(async () => counter), expire: vi.fn(async () => 1) });
  const { publicRoutes } = await import('../../src/modules/tickets/public.routes.js');
  app.register(publicRoutes, { prefix: '/public' });
  await app.ready();
  return app;
}

const body = { ticketNumber: 'TKT-2026-00001', email: 'user@co.com' };

describe('POST /public/track', () => {
  beforeEach(() => queueEmail.mockClear());

  it('eşleşmede token döndürmez, linki talep sahibine e-postalar', async () => {
    const app = await makeApp(TICKET);
    const res = await app.inject({ method: 'POST', url: '/public/track', payload: body });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('secret-token');
    expect(res.json()).toEqual({ success: true });
    expect(queueEmail).toHaveBeenCalledTimes(1);
    const job = queueEmail.mock.calls[0][0];
    expect(job.to).toBe('user@co.com');
    expect(job.templateSlug).toBe('ticket_access_link');
    expect(job.variables.trackingUrl).toContain('/ticket/secret-token');
  });

  it('eşleşme yoksa aynı yanıtı döner ve e-posta göndermez', async () => {
    const app = await makeApp(null);
    const res = await app.inject({ method: 'POST', url: '/public/track', payload: body });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true });
    expect(queueEmail).not.toHaveBeenCalled();
  });

  it('talep başına saatlik e-posta sınırını aşınca göndermez', async () => {
    const app = await makeApp(TICKET, 4);
    const res = await app.inject({ method: 'POST', url: '/public/track', payload: body });
    expect(res.json()).toEqual({ success: true });
    expect(queueEmail).not.toHaveBeenCalled();
  });
});
