import { zLookupKey } from '../../services/lookups.js';
import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { queueEmail } from '../../jobs/queue.js';
import { getStaffCompanyScope, isCompanyInScope } from '../../utils/staff-scope.js';
import { createAuditLog } from '../../middleware/audit.js';
import { commonErrorResponses } from '../../utils/api-schema.js';
import { t } from '../../i18n/index.js';
import { onsiteTypeLabel, onsiteScheduledNote, onsiteCancelledTypeLabel, onsiteCancelledNote, onsiteUpdatedNote, formatDateTime } from '../../i18n/labels.js';

const onsiteCreateSchema = z.object({
  ticketId: z.string().cuid(),
  locationId: z.string().cuid(),
  type: zLookupKey('onsiteType'),
  scheduledAt: z.string().datetime(),
  scheduledEnd: z.string().datetime().optional(),
  roomInfo: z.string().optional(),
  floorInfo: z.string().optional(),
  notes: z.string().optional(),
});

const onsiteUpdateSchema = z.object({
  scheduledAt: z.string().datetime().optional(),
  scheduledEnd: z.string().datetime().optional(),
  status: zLookupKey('onsiteStatus').optional(),
  notes: z.string().optional(),
  roomInfo: z.string().optional(),
});
const idParamsSchema = z.object({ id: z.string().min(1).max(128) });
const onsiteListQuerySchema = z.object({
  status: zLookupKey('onsiteStatus').optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});
const calendarQuerySchema = z.object({
  week: z.string().datetime().optional(),
  companyId: z.string().cuid().optional(),
});
const onsiteEntitySchema = z.object({
  id: z.string(), ticketId: z.string(), locationId: z.string(),
  type: zLookupKey('onsiteType'), scheduledAt: z.date(), scheduledEnd: z.date().nullable(),
  roomInfo: z.string().nullable(), floorInfo: z.string().nullable(), notes: z.string().nullable(),
  status: zLookupKey('onsiteStatus'), completedAt: z.date().nullable(), createdAt: z.date(),
});
const locationEntitySchema = z.object({
  id: z.string(), companyId: z.string(), name: z.string(), address: z.string().nullable(),
  phone: z.string().nullable(), floor: z.string().nullable(), itRoom: z.string().nullable(),
  isActive: z.boolean(), createdAt: z.date(),
});
const responseOf = <T extends z.ZodTypeAny>(data: T) => z.object({ success: z.literal(true), data });

export const onsiteRoutes: FastifyPluginAsyncZod = async (app) => {
  // Create onsite support
  app.post('/', {
    preValidation: [app.authenticate],
    schema: {
      body: onsiteCreateSchema,
      tags: ['Onsite Support'],
      summary: 'Yerinde destek randevusu oluştur',
      response: {
        201: responseOf(onsiteEntitySchema.extend({
          location: locationEntitySchema,
          ticket: z.object({ ticketNumber: z.string() }),
        })),
        ...commonErrorResponses,
      },
    },
  }, async (request, reply) => {
    const body = request.body;
    const staffUser = request.staffUser!;

    const ticket = await app.prisma.ticket.findUnique({
      where: { id: body.ticketId },
      select: { id: true, companyId: true, createdByEmail: true, accessToken: true, locale: true, createdBy: { select: { fullName: true } } },
    });

    if (!ticket) {
      return reply.status(404).send({ success: false, error: t(request, 'onsite.ticketNotFound') });
    }

    const scopeIds = await getStaffCompanyScope(app.prisma, staffUser.id, staffUser.role);
    if (scopeIds && !scopeIds.includes(ticket.companyId)) {
      return reply.status(403).send({ success: false, error: t(request, 'onsite.ticketForbidden') });
    }

    // Lokasyon talebin şirketine ait olmalı. Doğrulanmadığında herhangi bir şirketin
    // lokasyon kimliği verilebiliyordu; yanıt, takvim ve talep sahibine giden bildirim
    // o lokasyonun adres/kat/IT odası/telefon bilgisini içeriyordu (şirketler arası sızıntı).
    const location = await app.prisma.location.findUnique({ where: { id: body.locationId }, select: { companyId: true, isActive: true } });
    if (!location || !location.isActive || location.companyId !== ticket.companyId) {
      return reply.status(400).send({ success: false, error: t(request, 'onsite.invalidLocation') });
    }

    const onsite = await app.prisma.onsiteSupport.create({
      data: {
        ticketId: body.ticketId,
        locationId: body.locationId,
        type: body.type,
        scheduledAt: new Date(body.scheduledAt),
        scheduledEnd: body.scheduledEnd ? new Date(body.scheduledEnd) : undefined,
        roomInfo: body.roomInfo,
        floorInfo: body.floorInfo,
        notes: body.notes,
      },
      include: { location: true, ticket: { select: { ticketNumber: true } } },
    });

    // Add history entry
    await app.prisma.ticketHistory.create({
      data: {
        ticketId: body.ticketId,
        action: 'onsite_scheduled',
        newValue: `${body.type} - ${body.scheduledAt}`,
        createdById: request.staffUser!.id,
      },
    });

    // Notify employee — talep sahibinin diline göre.
    const scheduledDate = formatDateTime(ticket.locale, body.scheduledAt);
    const supportType = onsiteTypeLabel(ticket.locale, body.type);
    const locationInfo = body.roomInfo
      ? `${onsite.location.name} - ${body.roomInfo}`
      : onsite.location.name;

    const extraNote = onsiteScheduledNote(ticket.locale, body.type, body.roomInfo || locationInfo);

    await queueEmail({
      to: ticket.createdByEmail,
      templateSlug: 'onsite_scheduled',
      variables: {
        ticketNumber: onsite.ticket.ticketNumber,
        userName: ticket.createdBy?.fullName || ticket.createdByEmail,
        scheduledAt: scheduledDate,
        supportType,
        locationInfo,
        extraNote,
      },
      ticketId: body.ticketId,
      companyId: ticket.companyId,
    });

    reply.status(201).send({ success: true, data: onsite });
  });

  // List onsite support
  app.get('/', {
    preValidation: [app.authenticate],
    schema: {
      querystring: onsiteListQuerySchema,
      tags: ['Onsite Support'],
      summary: 'Yerinde destek randevularını listele',
      response: {
        200: responseOf(z.array(onsiteEntitySchema.extend({
          ticket: z.object({
            ticketNumber: z.string(), subject: z.string(), createdByEmail: z.string().email(),
            createdBy: z.object({ fullName: z.string(), phone: z.string().nullable() }).nullable(),
          }),
          location: z.object({ name: z.string(), address: z.string().nullable(), itRoom: z.string().nullable() }),
        }))),
        ...commonErrorResponses,
      },
    },
  }, async (request, reply) => {
    const query = request.query;
    const staffUser = request.staffUser!;

    const scopeCompanyIds = await getStaffCompanyScope(app.prisma, staffUser.id, staffUser.role);

    const where: Prisma.OnsiteSupportWhereInput = {};
    if (scopeCompanyIds) {
      where.ticket = { companyId: { in: scopeCompanyIds } };
    }
    if (query.status) where.status = query.status;
    if (query.from || query.to) {
      where.scheduledAt = {};
      if (query.from) where.scheduledAt.gte = new Date(query.from);
      if (query.to) where.scheduledAt.lte = new Date(query.to);
    }

    const onsiteList = await app.prisma.onsiteSupport.findMany({
      where,
      orderBy: { scheduledAt: 'asc' },
      include: {
        ticket: {
          select: {
            ticketNumber: true,
            subject: true,
            createdByEmail: true,
            createdBy: { select: { fullName: true, phone: true } },
          },
        },
        location: { select: { name: true, address: true, itRoom: true } },
      },
    });

    reply.send({ success: true, data: onsiteList });
  });

  // Update onsite support
  app.put('/:id', {
    preValidation: [app.authenticate],
    schema: {
      params: idParamsSchema,
      body: onsiteUpdateSchema,
      tags: ['Onsite Support'],
      summary: 'Yerinde destek randevusunu güncelle',
      response: {
        200: responseOf(onsiteEntitySchema.extend({
          location: locationEntitySchema,
          ticket: z.object({ ticketNumber: z.string(), id: z.string() }),
        })),
        ...commonErrorResponses,
      },
    },
  }, async (request, reply) => {
    const { id } = request.params;
    const body = request.body;
    const staffUser = request.staffUser!;

    const existing = await app.prisma.onsiteSupport.findUnique({
      where: { id },
      include: { ticket: { select: { companyId: true } } },
    });
    if (!existing) {
      return reply.status(404).send({ success: false, error: t(request, 'onsite.notFound') });
    }

    const scopeIds = await getStaffCompanyScope(app.prisma, staffUser.id, staffUser.role);
    if (scopeIds && !scopeIds.includes(existing.ticket.companyId)) {
      return reply.status(403).send({ success: false, error: t(request, 'onsite.forbidden') });
    }

    const updateData: Prisma.OnsiteSupportUncheckedUpdateInput = {
      status: body.status,
      notes: body.notes,
      roomInfo: body.roomInfo,
    };
    if (body.scheduledAt) updateData.scheduledAt = new Date(body.scheduledAt);
    if (body.scheduledEnd) updateData.scheduledEnd = new Date(body.scheduledEnd);
    if (body.status === 'completed') updateData.completedAt = new Date();

    const onsite = await app.prisma.onsiteSupport.update({
      where: { id },
      data: updateData,
      include: { location: true, ticket: { select: { ticketNumber: true, id: true } } },
    });

    // Add history for status change
    if (body.status) {
      await app.prisma.ticketHistory.create({
        data: {
          ticketId: onsite.ticket.id,
          action: 'onsite_status_changed',
          newValue: body.status,
          createdById: request.staffUser!.id,
        },
      });
    }

    // Notify employee if schedule changed or cancelled
    if (body.scheduledAt || body.status === 'cancelled') {
      const ticket = await app.prisma.ticket.findUnique({
        where: { id: onsite.ticket.id },
        select: { companyId: true, createdByEmail: true, accessToken: true, locale: true, createdBy: { select: { fullName: true } } },
      });

      if (ticket) {
        const cancelled = body.status === 'cancelled';
        const scheduledDate = formatDateTime(ticket.locale, body.scheduledAt || onsite.scheduledAt);

        await queueEmail({
          to: ticket.createdByEmail,
          templateSlug: 'onsite_scheduled',
          variables: {
            ticketNumber: onsite.ticket.ticketNumber,
            userName: ticket.createdBy?.fullName || ticket.createdByEmail,
            scheduledAt: scheduledDate,
            supportType: cancelled ? onsiteCancelledTypeLabel(ticket.locale) : onsiteTypeLabel(ticket.locale, onsite.type),
            locationInfo: onsite.location.name,
            extraNote: cancelled ? onsiteCancelledNote(ticket.locale) : onsiteUpdatedNote(ticket.locale),
          },
          ticketId: onsite.ticket.id,
          companyId: ticket.companyId,
        });
      }
    }

    await createAuditLog({
      entityType: 'onsite_support',
      entityId: id,
      action: 'update',
      changes: body,
      performedBy: staffUser.email,
      ipAddress: request.headers['x-real-ip'] as string,
    });

    reply.send({ success: true, data: onsite });
  });

  // Calendar view
  app.get('/calendar', {
    preValidation: [app.authenticate],
    schema: {
      querystring: calendarQuerySchema,
      tags: ['Onsite Support'],
      summary: 'Haftalık yerinde destek takvimini getir',
      response: {
        200: responseOf(z.object({
          startDate: z.date(), endDate: z.date(),
          events: z.array(onsiteEntitySchema.extend({
            ticket: z.object({
              ticketNumber: z.string(), subject: z.string(),
              createdBy: z.object({ fullName: z.string() }).nullable(),
            }),
            location: z.object({ name: z.string() }),
          })),
        })),
        ...commonErrorResponses,
      },
    },
  }, async (request, reply) => {
    const { week, companyId } = request.query;
    const staffUser = request.staffUser!;

    const scopeCompanyIds = await getStaffCompanyScope(app.prisma, staffUser.id, staffUser.role);
    if (companyId && !isCompanyInScope(scopeCompanyIds, companyId)) {
      return reply.code(403).send({ success: false, error: t(request, 'onsite.companyForbidden') });
    }

    // Frontend, kullanıcının yerel saatine göre Pazartesi 00:00'ı hesaplayıp ISO olarak gönderir.
    // Burada o anı olduğu gibi başlangıç kabul edip 7 gün ekliyoruz; sunucu zaman diliminden
    // bağımsız tutarlı bir aralık elde etmek için yeniden "haftanın başına git" hesabı yapmıyoruz.
    let startDate: Date;
    if (week) {
      startDate = new Date(week);
    } else {
      startDate = new Date();
      startDate.setHours(0, 0, 0, 0);
      const dayOfWeek = startDate.getDay();
      startDate.setDate(startDate.getDate() - (dayOfWeek === 0 ? 6 : dayOfWeek - 1));
    }

    const endDate = new Date(startDate.getTime() + 7 * 24 * 60 * 60 * 1000);

    const scopeFilter = companyId
      ? { ticket: { companyId } }
      : scopeCompanyIds
        ? { ticket: { companyId: { in: scopeCompanyIds } } }
        : {};

    const events = await app.prisma.onsiteSupport.findMany({
      where: {
        ...scopeFilter,
        scheduledAt: { gte: startDate, lt: endDate },
        status: { not: 'cancelled' },
      },
      include: {
        ticket: {
          select: {
            ticketNumber: true,
            subject: true,
            createdBy: { select: { fullName: true } },
          },
        },
        location: { select: { name: true } },
      },
      orderBy: { scheduledAt: 'asc' },
    });

    reply.send({ success: true, data: { startDate, endDate, events } });
  });
};
