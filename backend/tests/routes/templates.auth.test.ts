import { describe, it, expect, vi } from 'vitest';
import { StaffRole } from '../../src/generated/prisma/client.js';
import { buildTestApp, authHeader } from '../helpers/app.js';

/**
 * Global şablonlar ve hazır yanıtlar yalnızca admin tarafından yazılabilir;
 * slug değiştirilemez; mutasyonlar fark ile denetime yazılır.
 */

const createAuditLog = vi.fn(async (_a: any) => undefined);
vi.mock('../../src/middleware/audit.js', () => ({ createAuditLog: (a: any) => createAuditLog(a) }));
const { templateRoutes } = await import('../../src/modules/templates/templates.routes.js');

const TEMPLATE = {
  id: 'tpl1', slug: 'ticket_created', subject: 'S', bodyHtml: '<p>a</p>', bodyText: 'a',
  variables: [], createdAt: new Date(), updatedAt: new Date(),
};

function makeApp() {
  const update = vi.fn(async ({ data }: any) => ({ ...TEMPLATE, ...data }));
  const cannedUpdate = vi.fn(async ({ data }: any) => ({ id: 'c1', title: 'T', content: 'x', category: null, sortOrder: 0, createdAt: new Date(), ...data }));
  const app = buildTestApp({
    emailTemplate: { findUnique: vi.fn(async () => TEMPLATE), update },
    cannedResponse: { findUnique: vi.fn(async () => ({ id: 'c1', title: 'T', content: 'x' })), update: cannedUpdate, create: vi.fn(), delete: vi.fn() },
  });
  app.register(templateRoutes, { prefix: '/templates' });
  return { app, update, cannedUpdate };
}

describe('şablon yazma yetkisi', () => {
  it.each([StaffRole.it_manager, StaffRole.it_staff])('%s global e-posta şablonunu ve hazır yanıtı DEĞİŞTİREMEZ', async (role) => {
    const { app, update, cannedUpdate } = makeApp();
    const r1 = await app.inject({ method: 'PUT', url: '/templates/email/tpl1', headers: authHeader(role), payload: { bodyHtml: '<a href="https://evil">x</a>' } });
    const r2 = await app.inject({ method: 'PUT', url: '/templates/canned/c1', headers: authHeader(role), payload: { content: 'x' } });
    const r3 = await app.inject({ method: 'POST', url: '/templates/canned', headers: authHeader(role), payload: { title: 'a', content: 'b' } });
    expect([r1.statusCode, r2.statusCode, r3.statusCode]).toEqual([403, 403, 403]);
    expect(update).not.toHaveBeenCalled();
    expect(cannedUpdate).not.toHaveBeenCalled();
  });

  it('admin günceller; slug yok sayılır ve fark denetime yazılır', async () => {
    createAuditLog.mockClear();
    const { app, update } = makeApp();
    const res = await app.inject({
      method: 'PUT', url: '/templates/email/tpl1', headers: authHeader(StaffRole.admin),
      payload: { slug: 'hijacked', subject: 'Yeni' },
    });
    expect(res.statusCode).toBe(200);
    expect(update.mock.calls[0][0].data).not.toHaveProperty('slug');
    const audit = createAuditLog.mock.calls[0][0];
    expect(audit).toMatchObject({ entityType: 'email_template', action: 'update' });
    expect(audit.changes.diff).toEqual({ subject: { from: 'S', to: 'Yeni' } });
  });
});
