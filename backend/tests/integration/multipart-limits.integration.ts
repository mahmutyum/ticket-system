import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

/** Multipart: tek dosya ve sınırlı parça sayısı (kimliksiz ek ucu dahil). */

let app: FastifyInstance;

beforeAll(async () => {
  app = await (await import('../../src/app.js')).buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe('multipart sınırları', () => {
  it('çok sayıda parça içeren istek reddedilir', async () => {
    const boundary = '----limits';
    const parts: string[] = [];
    for (let i = 0; i < 200; i++) parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="f${i}"\r\n\r\nx`);
    parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nhello`);
    const payload = parts.join('\r\n') + `\r\n--${boundary}--\r\n`;
    const token = (await app.inject({ method: 'POST', url: '/auth/staff/login', payload: { email: 'admin@company.com', password: 'admin123' } })).json().data.accessToken;
    const { prisma } = await import('../../src/db.js');
    const ticket = await prisma.ticket.findFirstOrThrow({ select: { id: true } });
    const res = await app.inject({
      method: 'POST', url: `/tickets/${ticket.id}/attachments`, payload,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(await prisma.attachment.count({ where: { ticketId: ticket.id, fileName: { endsWith: 'a.txt' } } })).toBe(0);
  });
});
