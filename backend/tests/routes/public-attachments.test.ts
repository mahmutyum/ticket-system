import { describe, it, expect, vi } from 'vitest';
import multipart from '@fastify/multipart';
import { buildTestApp } from '../helpers/app.js';

/**
 * POST /public/ticket/:accessToken/attachments — talep başına dosya kotası ve
 * personel tarafında görünen geçmiş kaydı.
 */

vi.mock('../../src/db.js', () => ({ prisma: { auditLog: { create: vi.fn() } } }));
vi.mock('../../src/jobs/queue.js', () => ({
  queueEmail: vi.fn(async () => {}),
  queueSms: vi.fn(async () => {}),
  queueWebhookDelivery: vi.fn(async () => {}),
}));
const saveFile = vi.fn(async (buffer: Buffer) => ({ fileName: 'abc_note.txt', filePath: 'uploads/t1/abc_note.txt', fileSize: buffer.length }));
vi.mock('../../src/services/storage.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/storage.service.js')>()),
  saveFile: (buffer: Buffer) => saveFile(buffer),
}));

const TICKET = { id: 't1', createdByEmail: 'user@co.com', status: 'open', accessTokenExpiresAt: null };

async function makeApp(usage: { count: number; bytes: number }) {
  const historyCreate = vi.fn(async () => ({}));
  const prisma = {
    ticket: { findUnique: vi.fn(async () => TICKET) },
    attachment: {
      aggregate: vi.fn(async () => ({ _count: { _all: usage.count }, _sum: { fileSize: usage.bytes } })),
      create: vi.fn(async () => ({ id: 'a1', fileName: 'abc_note.txt', fileSize: 5, createdAt: new Date() })),
    },
    ticketHistory: { create: historyCreate },
  };
  const app = buildTestApp(prisma, {});
  app.register(multipart);
  const { publicRoutes } = await import('../../src/modules/tickets/public.routes.js');
  app.register(publicRoutes, { prefix: '/public' });
  await app.ready();
  return { app, prisma, historyCreate };
}

function upload(app: Awaited<ReturnType<typeof makeApp>>['app']) {
  const boundary = '----x';
  const payload = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="file"; filename="note.txt"',
    'Content-Type: text/plain',
    '',
    'hello',
    `--${boundary}--`,
    '',
  ].join('\r\n');
  return app.inject({
    method: 'POST', url: '/public/ticket/tok/attachments', payload,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  });
}

describe('public ek yükleme kotası', () => {
  it('kota altında yükler ve geçmişe yazar', async () => {
    const { app, historyCreate } = await makeApp({ count: 3, bytes: 1000 });
    const res = await upload(app);
    expect(res.statusCode, res.body).toBe(201);
    expect(historyCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ ticketId: 't1', action: 'attachment_added', createdByEmail: 'user@co.com' }) });
  });

  it('dosya sayısı sınırında reddeder, diske yazmaz', async () => {
    saveFile.mockClear();
    const { app } = await makeApp({ count: 20, bytes: 1000 });
    const res = await upload(app);
    expect(res.statusCode).toBe(400);
    expect(saveFile).not.toHaveBeenCalled();
  });

  it('toplam boyut sınırını aşacak dosyayı reddeder', async () => {
    saveFile.mockClear();
    const { app } = await makeApp({ count: 1, bytes: 100 * 1024 * 1024 - 2 });
    const res = await upload(app);
    expect(res.statusCode).toBe(400);
    expect(saveFile).not.toHaveBeenCalled();
  });
});
