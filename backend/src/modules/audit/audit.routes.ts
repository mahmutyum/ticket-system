import { PassThrough } from 'node:stream';
import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { commonErrorResponses } from '../../utils/api-schema.js';
import { pageParamsSchema, paginate, paginatedResponse, paginationMetaSchema } from '../../utils/pagination.js';
import { csvEscape } from '../reports/reports.routes.js';
import { verifyAuditChain } from '../../services/audit-chain.js';
import { createAuditLog } from '../../middleware/audit.js';

/**
 * Denetim kaydı görüntüleyici (v1.4) — YALNIZCA admin.
 *
 * Kayıtlar v1.4'e kadar yalnızca yazılıyordu: kasa `reveal`'ları, başarısız girişler,
 * rol değişiklikleri tabloya düşüyor ama onları görmek için veritabanına girmek
 * gerekiyordu. Denetim kaydı tüm şirketleri kapsadığı (ve e-posta / IP içerdiği) için
 * şirket kapsamlı rollere açılmaz.
 *
 * `api_mutation` kayıtları her başarılı mutasyon için otomatik yazılan güvenlik ağıdır
 * ve hacmin çoğunu oluşturur; varsayılan listede gizlenir (`includeGeneric=true` ile gelir).
 */
const filterSchema = z.object({
  entityType: z.string().trim().min(1).max(64).optional(),
  action: z.string().trim().min(1).max(128).optional(),
  performedBy: z.string().trim().min(1).max(254).optional(),
  entityId: z.string().trim().min(1).max(254).optional(),
  dateFrom: z.coerce.date().optional(),
  dateTo: z.coerce.date().optional(),
  includeGeneric: z.enum(['true', 'false']).default('false'),
});
const listQuerySchema = pageParamsSchema.merge(filterSchema);

const auditRowSchema = z.object({
  id: z.string(),
  seq: z.number().int().nullable(),
  entityType: z.string(),
  entityId: z.string(),
  action: z.string(),
  changes: z.unknown(),
  performedBy: z.string(),
  ipAddress: z.string().nullable(),
  createdAt: z.date(),
});

const verificationSchema = z.object({
  ok: z.boolean(),
  checked: z.number().int(),
  unsealed: z.number().int(),
  headSeq: z.number().int(),
  headHash: z.string(),
  prunedSeq: z.number().int(),
  brokenAtSeq: z.number().int().nullable(),
  reason: z.enum(['hash_mismatch', 'sequence_gap', 'head_mismatch']).nullable(),
});

export function buildAuditWhere(query: z.infer<typeof filterSchema>): Prisma.AuditLogWhereInput {
  const where: Prisma.AuditLogWhereInput = {};
  if (query.entityType) where.entityType = query.entityType;
  else if (query.includeGeneric !== 'true') where.entityType = { not: 'api_mutation' };
  if (query.action) where.action = { contains: query.action, mode: 'insensitive' };
  if (query.performedBy) where.performedBy = { contains: query.performedBy, mode: 'insensitive' };
  if (query.entityId) where.entityId = query.entityId;
  if (query.dateFrom || query.dateTo) {
    where.createdAt = { ...(query.dateFrom && { gte: query.dateFrom }), ...(query.dateTo && { lte: query.dateTo }) };
  }
  return where;
}

const rowSelect = {
  id: true, seq: true, entityType: true, entityId: true, action: true, changes: true,
  performedBy: true, ipAddress: true, createdAt: true,
} satisfies Prisma.AuditLogSelect;

export const auditRoutes: FastifyPluginAsyncZod = async (app) => {
  const adminOnly = [app.requireRole('admin')];

  app.get('/', {
    preValidation: adminOnly,
    schema: {
      tags: ['Audit'],
      summary: 'Denetim kayıtlarını listeler',
      querystring: listQuerySchema,
      response: {
        200: z.object({
          success: z.literal(true),
          data: z.array(auditRowSchema),
          pagination: paginationMetaSchema,
          entityTypes: z.array(z.string()),
        }),
        ...commonErrorResponses,
      },
    },
  }, async (request, reply) => {
    const where = buildAuditWhere(request.query);
    const [rows, total, types] = await Promise.all([
      app.prisma.auditLog.findMany({
        where, select: rowSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...paginate(request.query),
      }),
      app.prisma.auditLog.count({ where }),
      app.prisma.auditLog.findMany({ distinct: ['entityType'], select: { entityType: true }, orderBy: { entityType: 'asc' } }),
    ]);
    reply.send({ ...paginatedResponse(rows, total, request.query), entityTypes: types.map((t) => t.entityType) });
  });

  // Zincir doğrulaması tüm tabloyu okur — sık çağrılacak bir uç değil.
  app.get('/verify', {
    preValidation: adminOnly,
    config: { rateLimit: { max: 6, timeWindow: '1 minute' } },
    schema: {
      tags: ['Audit'],
      summary: 'Denetim zincirinin bütünlüğünü doğrular',
      response: { 200: z.object({ success: z.literal(true), data: verificationSchema }), ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const result = await verifyAuditChain(app.prisma);
    if (!result.ok) {
      app.log.error({ audit: result }, 'Denetim zinciri doğrulaması BAŞARISIZ');
    }
    reply.send({ success: true, data: result });
  });

  // CSV dışa aktarma — akışlı, keyset ile; dışa aktarmanın kendisi de denetlenir.
  app.get('/export/csv', {
    preValidation: adminOnly,
    config: { rateLimit: { max: 6, timeWindow: '1 minute' } },
    schema: { tags: ['Audit'], summary: 'Denetim kayıtlarını CSV dışa aktarır', querystring: filterSchema },
  }, async (request, reply) => {
    const where = buildAuditWhere(request.query);
    await createAuditLog({
      entityType: 'audit', entityId: 'export', action: 'audit_export',
      changes: { filters: request.query },
      performedBy: request.staffUser!.email,
      ipAddress: (request.headers['x-real-ip'] as string | undefined) ?? request.ip,
    });

    const stream = new PassThrough();
    stream.on('error', () => {});
    reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="audit-log-${new Date().toISOString().split('T')[0]}.csv"`)
      .send(stream);

    let aborted = false;
    request.raw.on('close', () => { aborted = true; });

    const pump = async () => {
      stream.write('\ufeff' + ['seq', 'createdAt', 'performedBy', 'ipAddress', 'entityType', 'entityId', 'action', 'changes', 'hash'].join(';') + '\n');
      let cursor: string | undefined;
      while (!aborted) {
        const rows = await app.prisma.auditLog.findMany({
          where,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: 1000,
          ...(cursor && { cursor: { id: cursor }, skip: 1 }),
        });
        if (rows.length === 0) break;
        for (const row of rows) {
          stream.write([
            row.seq === null ? '' : String(row.seq),
            row.createdAt.toISOString(),
            csvEscape(row.performedBy),
            csvEscape(row.ipAddress),
            csvEscape(row.entityType),
            csvEscape(row.entityId),
            csvEscape(row.action),
            csvEscape(JSON.stringify(row.changes)),
            row.hash ?? '',
          ].join(';') + '\n');
        }
        cursor = rows[rows.length - 1].id;
        if (rows.length < 1000) break;
      }
      stream.end();
    };
    pump().catch((err: unknown) => {
      app.log.error({ err }, 'Denetim CSV dışa aktarma hatası');
      stream.destroy(err instanceof Error ? err : new Error(String(err)));
    });
    return reply;
  });
};
