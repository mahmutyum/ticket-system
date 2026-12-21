import type { FastifyInstance } from 'fastify';
import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { createAuditLog } from '../../middleware/audit.js';
import { getStaffCompanyScope, isCompanyInScope } from '../../utils/staff-scope.js';
import { commonErrorResponses, successResponseSchema } from '../../utils/api-schema.js';
import { t } from '../../i18n/index.js';
import { isAssignableStaff } from '../../utils/assignee.js';

const categoryCreateSchema = z.object({
  companyId: z.string().cuid().nullable().optional(),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional(),
  parentId: z.string().cuid().nullable().optional(),
  sortOrder: z.number().int().default(0),
  slaResponseMinutes: z.number().int().positive().optional(),
  slaResolutionMinutes: z.number().int().positive().optional(),
  autoAssignTo: z.string().cuid().optional(),
});

const categoryUpdateSchema = categoryCreateSchema.partial().extend({
  isActive: z.boolean().optional(),
});
const idParamsSchema = z.object({ id: z.string().min(1).max(128) });
const reorderSchema = z.array(z.object({ id: z.string().cuid(), sortOrder: z.number().int() }));
const categoryAdminQuerySchema = z.object({ companyId: z.string().cuid() });
const categorySummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  companyId: z.string().nullable(),
});
const categorySchema = categorySummarySchema.extend({
  description: z.string().nullable(),
  parentId: z.string().nullable(),
  sortOrder: z.number().int(),
  isActive: z.boolean(),
  slaResponseMinutes: z.number().int().nullable(),
  slaResolutionMinutes: z.number().int().nullable(),
  autoAssignTo: z.string().nullable(),
  createdAt: z.date(),
});
const categoryResponseSchema = z.object({ success: z.literal(true), data: categorySchema });

/**
 * Üst kategori geçerli mi?
 *
 * parentId eskiden doğrulanmıyordu: başka bir şirketin kategorisi üst olarak
 * seçilebiliyordu (o şirketin kategori adı/yapısı diğer şirketin portal ağacına
 * karışıyordu; global alt kategori bir şirkete bağlanıyordu) ve bir kategori kendi
 * alt kategorisinin altına taşınarak döngü kurulabiliyordu (ağaç gezen kodlar
 * sonsuz döngüye girer). Kural: üst ya global ya da aynı şirkette; zincirde
 * kategorinin kendisi yok.
 */
async function isValidParent(
  prisma: FastifyInstance['prisma'],
  parentId: string,
  childCompanyId: string | null,
  childId?: string,
): Promise<boolean> {
  const parent = await prisma.category.findUnique({ where: { id: parentId }, select: { companyId: true } });
  if (!parent) return false;
  if (parent.companyId !== null && parent.companyId !== childCompanyId) return false;
  if (!childId) return true;
  let cursor: string | null = parentId;
  for (let depth = 0; cursor && depth < 50; depth++) {
    if (cursor === childId) return false;
    const node: { parentId: string | null } | null = await prisma.category.findUnique({ where: { id: cursor }, select: { parentId: true } });
    cursor = node?.parentId ?? null;
  }
  return cursor === null;
}

export const categoryRoutes: FastifyPluginAsyncZod = async (app) => {
  // Staff: tüm aktif kategorileri listele (raporlar filtre dropdown'ı için)
  app.get('/', {
    preValidation: [app.authenticate],
    schema: {
      tags: ['Categories'],
      summary: 'Aktif kategorileri listele',
      response: {
        200: z.object({ success: z.literal(true), data: z.array(categorySummarySchema) }),
        ...commonErrorResponses,
      },
    },
  }, async (_request, reply) => {
    const categories = await app.prisma.category.findMany({
      where: { isActive: true },
      select: { id: true, name: true, companyId: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    reply.send({ success: true, data: categories });
  });

  // Admin: şirket özel kategorileri ve tüm şirketlere uygulanan global varsayılanları getir.
  // Pasifler de döner; yönetim ekranı yeniden etkinleştirme sunar.
  app.get('/admin', {
    preValidation: [app.requireRole('admin')],
    schema: {
      querystring: categoryAdminQuerySchema,
      tags: ['Categories'],
      summary: 'Şirket kategorilerini yönetim için listeler',
      response: {
        200: z.object({ success: z.literal(true), data: z.array(categorySchema) }),
        ...commonErrorResponses,
      },
    },
  }, async (request, reply) => {
    const categories = await app.prisma.category.findMany({
      where: { OR: [{ companyId: request.query.companyId }, { companyId: null }] },
      orderBy: [{ companyId: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
    });
    reply.send({ success: true, data: categories });
  });

  // Admin: Reorder — MUST be before /:id
  app.put('/reorder', {
    preValidation: [app.requireRole('admin', 'it_manager')],
    schema: {
      body: reorderSchema,
      tags: ['Categories'],
      summary: 'Kategori sırasını güncelle',
      response: { 200: successResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const body = request.body;

    // Sıralanan kategorilerin TAMAMI kapsam içinde olmalı — id listesi
    // istemciden geliyor ve şirket bilgisi taşımıyor.
    const staffUser = request.staffUser!;
    const scope = await getStaffCompanyScope(app.prisma, staffUser.id, staffUser.role);
    if (scope !== null) {
      const targets = await app.prisma.category.findMany({
        where: { id: { in: body.map((i) => i.id) } },
        select: { id: true, companyId: true },
      });
      const denied = targets.some((c) => !isCompanyInScope(scope, c.companyId));
      if (denied || targets.length !== body.length) {
        return reply.status(403).send({
          success: false,
          error: t(request, 'categories.reorderForbidden'),
        });
      }
    }

    await app.prisma.$transaction(
      body.map(item =>
        app.prisma.category.update({
          where: { id: item.id },
          data: { sortOrder: item.sortOrder },
        })
      )
    );

    await createAuditLog({
      entityType: 'category',
      entityId: 'bulk',
      action: 'reorder',
      changes: { count: body.length },
      performedBy: request.staffUser!.email,
      ipAddress: request.headers['x-real-ip'] as string,
    });

    reply.send({ success: true });
  });

  // Admin: Create category
  app.post('/', {
    preValidation: [app.requireRole('admin', 'it_manager')],
    schema: {
      body: categoryCreateSchema,
      tags: ['Categories'],
      summary: 'Kategori oluştur',
      response: { 201: categoryResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const body = request.body;
    const staffUser = request.staffUser!;

    // companyId null ise "global" kategori (tüm şirketlere açık) — yalnızca admin.
    const scope = await getStaffCompanyScope(app.prisma, staffUser.id, staffUser.role);
    if (!isCompanyInScope(scope, body.companyId)) {
      return reply.status(403).send({ success: false, error: t(request, 'categories.companyForbidden') });
    }

    if (body.autoAssignTo && !(await isAssignableStaff(app.prisma, body.autoAssignTo, body.companyId ?? null))) {
      return reply.status(400).send({ success: false, error: t(request, 'categories.assigneeNotAllowed') });
    }
    if (body.parentId && !(await isValidParent(app.prisma, body.parentId, body.companyId ?? null))) {
      return reply.status(400).send({ success: false, error: t(request, 'categories.invalidParent') });
    }

    const category = await app.prisma.category.create({
      data: body,
    });
    reply.status(201).send({ success: true, data: category });
  });

  // Admin: Update category
  app.put('/:id', {
    preValidation: [app.requireRole('admin', 'it_manager')],
    schema: {
      params: idParamsSchema,
      body: categoryUpdateSchema,
      tags: ['Categories'],
      summary: 'Kategori güncelle',
      response: { 200: categoryResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const { id } = request.params;
    const body = request.body;
    const staffUser = request.staffUser!;

    const existing = await app.prisma.category.findUnique({
      where: { id },
      select: { id: true, companyId: true, parentId: true },
    });
    if (!existing) return reply.status(404).send({ success: false, error: t(request, 'categories.notFound') });

    const scope = await getStaffCompanyScope(app.prisma, staffUser.id, staffUser.role);
    if (!isCompanyInScope(scope, existing.companyId)) {
      return reply.status(403).send({ success: false, error: t(request, 'categories.forbidden') });
    }
    if (body.companyId !== undefined && !isCompanyInScope(scope, body.companyId)) {
      return reply.status(403).send({
        success: false,
        error: t(request, 'categories.moveForbidden'),
      });
    }

    const targetCompanyId = body.companyId !== undefined ? body.companyId : existing.companyId;
    if (body.autoAssignTo && !(await isAssignableStaff(app.prisma, body.autoAssignTo, targetCompanyId ?? null))) {
      return reply.status(400).send({ success: false, error: t(request, 'categories.assigneeNotAllowed') });
    }
    // Şirket değişirse mevcut üst de yeniden denetlenir.
    const targetParentId = body.parentId !== undefined ? body.parentId : existing.parentId;
    if (targetParentId && !(await isValidParent(app.prisma, targetParentId, targetCompanyId ?? null, id))) {
      return reply.status(400).send({ success: false, error: t(request, 'categories.invalidParent') });
    }

    const category = await app.prisma.category.update({
      where: { id },
      data: body,
    });
    reply.send({ success: true, data: category });
  });

  // Admin: Soft delete
  app.delete('/:id', {
    preValidation: [app.requireRole('admin')],
    schema: {
      params: idParamsSchema,
      tags: ['Categories'],
      summary: 'Kategoriyi pasifleştir',
      response: { 200: successResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const { id } = request.params;
    await app.prisma.category.update({
      where: { id },
      data: { isActive: false },
    });
    reply.send({ success: true });
  });
};
