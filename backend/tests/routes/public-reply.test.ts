import { describe, it, expect, vi } from 'vitest';
import { buildTestApp } from '../helpers/app.js';

/** Public yanıt: kapalı ya da birleştirilmiş talebe yazılamaz. */

vi.mock('../../src/db.js', () => ({ prisma: { auditLog: { create: vi.fn() } } }));
vi.mock('../../src/jobs/queue.js', () => ({ queueEmail: vi.fn(async () => {}), queueSms: vi.fn(), queueWebhookDelivery: vi.fn() }));
const addRequesterReply = vi.fn(async () => {});
vi.mock('../../src/services/ticket-intake.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/ticket-intake.js')>()),
  addRequesterReply: () => addRequesterReply(),
}));

async function makeApp(ticket: Record<string, unknown>) {
  const prisma = { ticket: { findUnique: vi.fn(async () => ({ id: 't1', accessTokenExpiresAt: null, ...ticket })) } };
  const app = buildTestApp(prisma, {});
  const { publicRoutes } = await import('../../src/modules/tickets/public.routes.js');
  app.register(publicRoutes, { prefix: '/public' });
  await app.ready();
  return app;
}

const send = (app: Awaited<ReturnType<typeof makeApp>>) =>
  app.inject({ method: 'POST', url: '/public/ticket/tok-tok-tok-tok-tok/reply', payload: { content: 'Merhaba, durum nedir?' } });

describe('POST /public/ticket/:token/reply', () => {
  it('kapalı talep → 400, yanıt eklenmez', async () => {
    addRequesterReply.mockClear();
    const res = await send(await makeApp({ status: 'closed', mergedIntoId: null }));
    expect(res.statusCode).toBe(400);
    expect(addRequesterReply).not.toHaveBeenCalled();
  });

  it('birleştirilmiş talep → 400, yanıt eklenmez', async () => {
    addRequesterReply.mockClear();
    const res = await send(await makeApp({ status: 'open', mergedIntoId: 't2' }));
    expect(res.statusCode).toBe(400);
    expect(addRequesterReply).not.toHaveBeenCalled();
  });

  it('açık talep → yanıt eklenir', async () => {
    addRequesterReply.mockClear();
    const res = await send(await makeApp({ status: 'open', mergedIntoId: null }));
    expect(res.statusCode, res.body).toBe(200);
    expect(addRequesterReply).toHaveBeenCalled();
  });
});
