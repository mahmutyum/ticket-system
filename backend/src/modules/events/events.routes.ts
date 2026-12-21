import { hashAccessToken } from '../../utils/access-token.js';
import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { nanoid } from 'nanoid';
import { addClient, canAcceptClient, getClientCount, SseSessionEnded } from '../../services/sse.service.js';
import { getStaffCompanyScope } from '../../utils/staff-scope.js';
import { z } from 'zod';
import { commonErrorResponses } from '../../utils/api-schema.js';
import { t } from '../../i18n/index.js';

/**
 * SSE bileti — kısa ömürlü, TEK KULLANIMLIK.
 *
 * Tarayıcının `EventSource` API'si özel header gönderemez, bu yüzden staff akışı
 * kimliği URL'den almak zorunda. Önceden URL'e doğrudan JWT konuyordu ve o token
 * 15 dakika geçerliydi: nginx `access_log` `$request`'i (yani tam yolu) kaydettiği
 * için her SSE bağlantısı 15 dakikalık bir oturumu düz metin olarak log'a yazıyordu.
 *
 * Artık istemci önce Authorization header'ıyla bir BİLET alır; bilet Redis'te
 * 30 saniye yaşar ve okunduğu anda silinir. Log'a düşen değer, kullanıldığı anda
 * ölmüş tek kullanımlık bir dizedir.
 */
const TICKET_TTL_SECONDS = 30;
const sseTicketKey = (ticket: string) => `sse:ticket:${ticket}`;
const staffTicketQuerySchema = z.object({ ticket: z.string().min(16).max(128).optional() });
const accessTokenParamsSchema = z.object({ accessToken: z.string().min(16).max(128) });

export const eventRoutes: FastifyPluginAsyncZod = async (app) => {
  /**
   * Bilet üret — Authorization header'ı ile (normal auth).
   *
   * Bilet YALNIZCA bir SSE bağlantısı açmaya yarar; başka hiçbir uçta geçerli
   * değildir ve tek kullanımlıktır.
   */
  app.post('/ticket-grant', { preValidation: [app.authenticate], schema: {
    tags: ['Events'],
    summary: 'Tek kullanımlık SSE bileti üret',
    response: {
      200: z.object({
        success: z.literal(true),
        data: z.object({ ticket: z.string(), expiresIn: z.number().int().positive() }),
      }),
      ...commonErrorResponses,
    },
  } }, async (request, reply) => {
    const staffUser = request.staffUser!;
    const ticket = nanoid(32);
    await app.redis.set(sseTicketKey(ticket), staffUser.id, 'EX', TICKET_TTL_SECONDS);
    reply.send({ success: true, data: { ticket, expiresIn: TICKET_TTL_SECONDS } });
  });

  // SSE: Staff live updates
  app.get('/staff', { schema: { querystring: staffTicketQuerySchema, tags: ['Events'], summary: 'Personel canlı olay akışına bağlan' } }, async (request, reply) => {
    const { ticket } = request.query;
    if (!ticket) return reply.status(401).send({ success: false, error: t(request, 'events.ticket_required') });

    // TEK KULLANIMLIK: GETDEL ile atomik oku-sil. Ayrı GET + DEL arasında aynı
    // bilet (ör. log'dan alınmış) eşzamanlı ikinci bir bağlantı açabiliyordu.
    const staffId = await app.redis.getdel(sseTicketKey(ticket));

    if (!staffId) {
      return reply.status(401).send({ success: false, error: t(request, 'events.ticket_invalid_or_expired') });
    }

    // Rol ve aktiflik DB'den okunur — bilet yalnızca "kim" bilgisini taşır.
    const staff = await app.prisma.staff.findUnique({
      where: { id: staffId },
      select: { id: true, isActive: true, role: true },
    });

    if (!staff || !staff.isActive) {
      return reply.status(401).send({ success: false, error: t(request, 'events.invalid_session') });
    }

    const ip = (request.headers['x-real-ip'] as string) || request.ip;
    if (!canAcceptClient({ ip, staffId: staff.id })) {
      return reply.status(429).send({ success: false, error: t(request, 'events.too_many_connections') });
    }

    // Şirket kapsamı bağlantı anında çözülür ve keep-alive turunda tazelenir.
    // Bu olmadan broadcastToStaff kime ne göndereceğini bilemez ve REST
    // katmanındaki kapsam denetimi bu kanalda tamamen baypas edilir.
    //
    // Rol ve aktiflik de HER turda yeniden okunur: eskiden bağlantı anındaki rol
    // saklanıyordu — admin'likten düşürülen biri açık akışta tüm şirketlerin
    // olaylarını almaya, pasife alınan biri ise hiç kesilmeden dinlemeye devam ediyordu.
    const resolveScope = async () => {
      const current = await app.prisma.staff.findUnique({ where: { id: staff.id }, select: { isActive: true, role: true } });
      if (!current?.isActive) throw new SseSessionEnded();
      return getStaffCompanyScope(app.prisma, staff.id, current.role);
    };
    const companyScope = await getStaffCompanyScope(app.prisma, staff.id, staff.role);

    const clientId = addClient(reply, 'staff', {
      staff: { staffId: staff.id, companyScope, resolveScope },
      ip,
    });
    app.log.info(`SSE staff client connected: ${clientId}`);

    request.raw.on('close', () => {
      app.log.info(`SSE staff client disconnected: ${clientId}`);
    });

    return reply;
  });

  // SSE: Public ticket live updates
  app.get('/ticket/:accessToken', { schema: { params: accessTokenParamsSchema, tags: ['Events'], summary: 'Public ticket canlı olay akışına bağlan' } }, async (request, reply) => {
    const { accessToken } = request.params;

    const ticket = await app.prisma.ticket.findUnique({
      where: { accessTokenHash: hashAccessToken(accessToken) },
      select: { id: true, accessTokenExpiresAt: true },
    });

    if (!ticket || (ticket.accessTokenExpiresAt && ticket.accessTokenExpiresAt < new Date())) {
      return reply.status(404).send({ success: false, error: t(request, 'events.ticket_not_found') });
    }

    const ip = (request.headers['x-real-ip'] as string) || request.ip;
    if (!canAcceptClient({ ip, ticketId: ticket.id })) {
      return reply.status(429).send({ success: false, error: t(request, 'events.too_many_connections') });
    }

    const clientId = addClient(reply, 'public', { ticketId: ticket.id, ip });
    app.log.info(`SSE public client connected: ${clientId} for ticket ${ticket.id}`);

    return reply;
  });

  // SSE stats
  app.get('/stats', {
    preValidation: [app.authenticate],
    schema: {
      tags: ['Events'],
      summary: 'Aktif SSE bağlantı sayısını getir',
      response: {
        200: z.object({
          success: z.literal(true),
          data: z.object({ staff: z.number().int().nonnegative(), public: z.number().int().nonnegative() }),
        }),
        ...commonErrorResponses,
      },
    },
  }, async (request, reply) => {
    reply.send({ success: true, data: getClientCount() });
  });
};
