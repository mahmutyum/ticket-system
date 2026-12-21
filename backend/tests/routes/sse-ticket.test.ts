import { describe, it, expect, vi } from 'vitest';
import { buildTestApp } from '../helpers/app.js';
import { FakeRedis } from '../helpers/fake-redis.js';

/** SSE bileti tek kullanımlık ve atomik olarak harcanır (GETDEL). */

vi.mock('../../src/db.js', () => ({ prisma: { auditLog: { create: vi.fn() } } }));

describe('GET /events/staff?ticket=', () => {
  it('bilet ilk kullanımda harcanır; ikinci kullanım geçersiz', async () => {
    const redis = new FakeRedis();
    const getdel = vi.spyOn(redis, 'getdel');
    // Pasif hesap: akış açılmadan 401 döner, ama bilet yine de harcanmış olmalı.
    const prisma = { staff: { findUnique: vi.fn(async () => ({ id: 's1', isActive: false, role: 'admin' })) } };
    const app = buildTestApp(prisma, redis);
    const { eventRoutes } = await import('../../src/modules/events/events.routes.js');
    app.register(eventRoutes, { prefix: '/events' });
    await app.ready();

    const ticket = 'x'.repeat(32);
    await redis.set(`sse:ticket:${ticket}`, 's1');
    const first = await app.inject({ method: 'GET', url: `/events/staff?ticket=${ticket}` });
    expect(first.statusCode).toBe(401);
    expect(getdel).toHaveBeenCalledWith(`sse:ticket:${ticket}`);
    expect(await redis.get(`sse:ticket:${ticket}`)).toBeNull();
    const second = await app.inject({ method: 'GET', url: `/events/staff?ticket=${ticket}` });
    expect(second.statusCode).toBe(401);
    expect(prisma.staff.findUnique).toHaveBeenCalledTimes(1);
  });
});
