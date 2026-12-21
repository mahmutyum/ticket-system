import { describe, expect, it, vi } from 'vitest';
import { authHeader, buildTestApp } from '../helpers/app.js';

/** Kategori üstü: başka şirketin kategorisi seçilemez, döngü kurulamaz. */

vi.mock('../../src/db.js', () => ({ prisma: { auditLog: { create: vi.fn() } } }));
vi.mock('../../src/jobs/queue.js', () => ({ queueEmail: vi.fn() }));

const A = 'claaaaaaaaaaaaaaaaaaaaaaa';
const B = 'clbbbbbbbbbbbbbbbbbbbbbbb';
const CATS: Record<string, { id: string; companyId: string | null; parentId: string | null }> = {
  root: { id: 'clroot0000000000000000000', companyId: A, parentId: null },
  child: { id: 'clchild000000000000000000', companyId: A, parentId: 'clroot0000000000000000000' },
  foreign: { id: 'clforeign0000000000000000', companyId: B, parentId: null },
  global: { id: 'clglobal00000000000000000', companyId: null, parentId: null },
};
const byId = (id: string) => Object.values(CATS).find((c) => c.id === id) ?? null;

async function makeApp() {
  const create = vi.fn(async (args: { data: object }) => ({ ...args.data, id: 'new', isActive: true, createdAt: new Date(), description: null, sortOrder: 0, slaResponseMinutes: null, slaResolutionMinutes: null, autoAssignTo: null }));
  const update = vi.fn(async () => ({ ...CATS.root, name: 'x', isActive: true, createdAt: new Date(), description: null, sortOrder: 0, slaResponseMinutes: null, slaResolutionMinutes: null, autoAssignTo: null }));
  const prisma = {
    category: { findUnique: vi.fn(async (args: { where: { id: string } }) => byId(args.where.id)), create, update },
  };
  const app = buildTestApp(prisma);
  const { categoryRoutes } = await import('../../src/modules/categories/categories.routes.js');
  app.register(categoryRoutes, { prefix: '/categories' });
  await app.ready();
  return { app, create, update };
}

describe('kategori üst doğrulaması', () => {
  it('başka şirketin kategorisi üst seçilemez; aynı şirket ve global seçilebilir', async () => {
    const { app, create } = await makeApp();
    const post = (parentId: string) => app.inject({ method: 'POST', url: '/categories', headers: authHeader('admin'), payload: { companyId: A, name: 'Yeni', parentId } });
    expect((await post(CATS.foreign.id)).statusCode).toBe(400);
    expect((await post(CATS.root.id)).statusCode).toBe(201);
    expect((await post(CATS.global.id)).statusCode).toBe(201);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('kategori kendi alt kategorisinin altına taşınamaz (döngü)', async () => {
    const { app, update } = await makeApp();
    const res = await app.inject({ method: 'PUT', url: `/categories/${CATS.root.id}`, headers: authHeader('admin'), payload: { parentId: CATS.child.id } });
    expect(res.statusCode).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });
});
