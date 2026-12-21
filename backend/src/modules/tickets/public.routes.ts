import { hashAccessToken, openAccessToken } from '../../utils/access-token.js';
import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { broadcastToStaff } from '../../services/sse.service.js';
import { queueEmail } from '../../jobs/queue.js';
import { config } from '../../config/index.js';
import { saveFile, isAllowedMimeType, isBufferConsistentWithMime } from '../../services/storage.service.js';
import { requiredText, emailSchema, LIMITS } from '../../utils/validation.js';
import { commonErrorResponses, errorResponseSchema, successResponseSchema } from '../../utils/api-schema.js';
import { emitTicketEvent } from '../../services/webhooks/emit.js';
import { t } from '../../i18n/index.js';
import { addRequesterReply, replyTicketSelect } from '../../services/ticket-intake.js';
import { TicketStatus } from '../../config/constants.js';

/** Talep sahibine gösterilmeyen geçmiş kayıtları (iç operasyon / başka taleplerin bilgisi). */
export const PUBLIC_HIDDEN_HISTORY_ACTIONS = [
  'internal_note_added', 'watcher_added', 'watcher_removed', 'parent_set', 'parent_removed', 'child_added',
  'merged_from', 'auto_close_reminder', 'status_from_parent', 'asset_linked', 'asset_unlinked',
];

/** Talep sahibinin bir talebe yükleyebileceği dosya sayısı ve toplam boyutu. */
const PUBLIC_ATTACHMENT_MAX_FILES = 20;
const PUBLIC_ATTACHMENT_MAX_BYTES = 100 * 1024 * 1024;

/**
 * Public takip linkinin süresi dolmuş mu?
 *
 * `null` = süresiz (ticket açık). Kapanışta uygulama katmanı bir son verir —
 * link access_log'a, e-postalara ve tarayıcı geçmişine düştüğü için sonsuza dek
 * geçerli kalmamalı.
 *
 * Süresi dolan bir link 404 döner; "süresi doldu" denmez, çünkü o bile geçerli
 * bir ticket'ın varlığını doğrular. Talep eden /public/track (ticket no +
 * e-posta) ile yeniden erişim alabilir.
 */
function isAccessExpired(expiresAt: Date | null): boolean {
  return expiresAt !== null && expiresAt < new Date();
}

const accessTokenParamsSchema = z.object({ accessToken: z.string().min(1).max(128) });
const publicReplySchema = z.object({
  content: requiredText({ ...LIMITS.noteContent, label: 'Yanıt' }),
});
const ticketTrackSchema = z.object({
  ticketNumber: z.string().trim().min(1).max(50),
  email: emailSchema,
});

const publicTicketSchema = z.object({
  id: z.string(),
  ticketNumber: z.string(),
  subject: z.string(),
  description: z.string(),
  priority: z.string(),
  status: z.string(),
  createdAt: z.date(),
  updatedAt: z.date(),
  company: z.object({ name: z.string() }),
  location: z.object({ name: z.string() }),
  category: z.object({ name: z.string() }),
  assignedTo: z.object({ fullName: z.string() }).nullable(),
  /** Birleştirildiyse hedef ticket numarası (erişim token'ı DEĞİL). */
  mergedInto: z.object({ ticketNumber: z.string() }).nullable(),
  satisfactionRating: z.number().int().nullable(),
  customValues: z.array(z.object({
    id: z.string(),
    value: z.string(),
    customField: z.object({ fieldLabel: z.string() }),
  })),
  notes: z.array(z.object({
    id: z.string(),
    content: z.string(),
    createdAt: z.date(),
    createdBy: z.object({ fullName: z.string() }),
  })),
  history: z.array(z.object({
    id: z.string(),
    action: z.string(),
    field: z.string().nullable(),
    oldValue: z.string().nullable(),
    newValue: z.string().nullable(),
    createdAt: z.date(),
  })),
  attachments: z.array(z.object({
    id: z.string(),
    fileName: z.string(),
    fileSize: z.number().int(),
    createdAt: z.date(),
  })),
  onsiteSupport: z.array(z.object({
    type: z.string(),
    scheduledAt: z.date(),
    scheduledEnd: z.date().nullable(),
    roomInfo: z.string().nullable(),
    status: z.string(),
  })),
});

const publicTicketResponseSchema = z.object({
  success: z.literal(true),
  data: publicTicketSchema,
});

const publicAttachmentResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({
    id: z.string(),
    fileName: z.string(),
    fileSize: z.number().int(),
    createdAt: z.date(),
  }),
});

/**
 * `/track` aynı başarılı yanıtı HER DURUMDA döner (eşleşme olsun olmasın):
 * token yanıtta yok, link talep sahibinin adresine e-postayla gider.
 */
const TRACK_MAILS_PER_TICKET_PER_HOUR = 3;

export const publicRoutes: FastifyPluginAsyncZod = async (app) => {
  // Public: View ticket by access token
  app.get('/ticket/:accessToken', {
    schema: {
      tags: ['Public Tickets'],
      summary: 'Erişim anahtarıyla destek talebini getirir',
      params: accessTokenParamsSchema,
      response: { 200: publicTicketResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const { accessToken } = request.params;

    const ticket = await app.prisma.ticket.findUnique({
      where: { accessTokenHash: hashAccessToken(accessToken) },
      select: {
        id: true,
        ticketNumber: true,
        subject: true,
        description: true,
        priority: true,
        status: true,
        accessTokenExpiresAt: true,
        createdAt: true,
        updatedAt: true,
        mergedInto: { select: { ticketNumber: true } },
        satisfactionRating: true,
        company: { select: { name: true } },
        location: { select: { name: true } },
        category: { select: { name: true } },
        assignedTo: { select: { fullName: true } },
        customValues: { include: { customField: { select: { fieldLabel: true } } } },
        notes: {
          where: { isInternal: false },
          include: { createdBy: { select: { fullName: true } } },
          orderBy: { createdAt: 'asc' },
        },
        // İç not kayıtları public geçmişte GÖSTERİLMEZ. Yukarıdaki
        // `notes: { where: { isInternal: false } }` filtresi tek başına yetmez:
        // her not için history'ye de bir satır yazılır ve bu ilişki
        // filtrelenmezse iç notların varlığı (ve eskiden metni) sızar.
        //
        // İkinci savunma katmanı notes.routes.ts'tedir: iç notların metni artık
        // history'ye hiç yazılmıyor.
        //
        // SLA olayları (`sla_*`: duraklatma, uyarı, ihlal, eskalasyon) da iç
        // operasyon bilgisidir; talep sahibine gösterilmez.
        //
        // İlişki/izleyici kayıtları da iç operasyondur (diğer ticket numaraları,
        // izleyici adresleri); yalnızca "başka talebe birleştirildi" gösterilir.
        // 'status_from_parent' üst talebin numarasını (başka bir kişinin talebi),
        // 'asset_*' envanter etiketini taşır — ikisi de talep sahibine gösterilmez.
        history: {
          where: {
            NOT: [
              { action: { in: PUBLIC_HIDDEN_HISTORY_ACTIONS } },
              { action: { startsWith: 'sla_' } },
            ],
          },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            action: true,
            field: true,
            oldValue: true,
            newValue: true,
            createdAt: true,
          },
        },
        attachments: {
          select: { id: true, fileName: true, fileSize: true, createdAt: true },
        },
        onsiteSupport: {
          where: { status: { not: 'cancelled' } },
          select: {
            type: true,
            scheduledAt: true,
            scheduledEnd: true,
            roomInfo: true,
            status: true,
          },
        },
      },
    });

    // Süresi dolmuş link 404 döner — "bulunamadı" ile "süresi doldu" ayrımı
    // yapılmaz, aksi halde geçerli bir ticket numarasının varlığı doğrulanır.
    if (!ticket || isAccessExpired(ticket.accessTokenExpiresAt)) {
      return reply.status(404).send({ success: false, error: t(request, 'tickets.ticket_not_found') });
    }

    const { accessTokenExpiresAt: _accessTokenExpiresAt, ...publicTicket } = ticket;
    reply.send({ success: true, data: publicTicket });
  });

  // Public: Reply to ticket — with IT notification
  app.post('/ticket/:accessToken/reply', {
    schema: {
      tags: ['Public Tickets'],
      summary: 'Destek talebine kullanıcı yanıtı ekler',
      params: accessTokenParamsSchema,
      body: publicReplySchema,
      response: { 200: successResponseSchema, ...commonErrorResponses },
    },
    config: { rateLimit: { max: 20, timeWindow: '10 minutes' } },
  }, async (request, reply) => {
    const { accessToken } = request.params;
    // Kimliksiz uç — Fastify sınırında kırpma ve üst sınır uygulanır.
    const body = request.body;

    const ticket = await app.prisma.ticket.findUnique({
      where: { accessTokenHash: hashAccessToken(accessToken) },
      select: { ...replyTicketSelect, mergedIntoId: true },
    });

    if (!ticket || isAccessExpired(ticket.accessTokenExpiresAt)) {
      return reply.status(404).send({ success: false, error: t(request, 'tickets.ticket_not_found') });
    }

    // Kapalı ya da başka talebe birleştirilmiş talebe yanıt yazılamaz (e-posta
    // kanalıyla aynı kural). Eskiden yazılabiliyordu: yanıt kimsenin izlemediği bir
    // talebe düşüyor, IT'ye yine de bildirim gidiyor ve talep sahibi yanıtının
    // işlendiğini sanıyordu; kapalı talep de sınırsız bildirim kanalına dönüşüyordu.
    if (ticket.mergedIntoId) {
      return reply.status(400).send({ success: false, error: t(request, 'tickets.reply_merged') });
    }
    if (ticket.status === TicketStatus.closed) {
      return reply.status(400).send({ success: false, error: t(request, 'tickets.reply_closed') });
    }

    // Geçmiş, "yanıt bekleniyor"dan dönüş (SLA devamı) ve IT bildirimi —
    // e-posta kanalıyla ortak.
    await addRequesterReply(app.prisma, ticket, body.content, { queueEmail, broadcastStaff: broadcastToStaff });

    reply.send({ success: true });
  });

  // Public: Memnuniyet puanı (CSAT) — yalnızca çözülmüş/kapanmış talepte, bir kez.
  app.post('/ticket/:accessToken/satisfaction', {
    schema: {
      tags: ['Public Tickets'],
      summary: 'Talebe memnuniyet puanı verir',
      params: accessTokenParamsSchema,
      body: z.object({
        rating: z.number().int().min(1).max(5),
        comment: z.string().trim().max(1000).optional(),
      }),
      response: { 200: successResponseSchema, ...commonErrorResponses, 409: errorResponseSchema },
    },
    config: { rateLimit: { max: 10, timeWindow: '10 minutes' } },
  }, async (request, reply) => {
    const ticket = await app.prisma.ticket.findUnique({
      where: { accessTokenHash: hashAccessToken(request.params.accessToken) },
      select: { id: true, status: true, accessTokenExpiresAt: true, satisfactionRating: true, createdByEmail: true, mergedIntoId: true },
    });
    if (!ticket || isAccessExpired(ticket.accessTokenExpiresAt)) {
      return reply.status(404).send({ success: false, error: t(request, 'tickets.ticket_not_found') });
    }
    if ((ticket.status !== 'resolved' && ticket.status !== 'closed') || ticket.mergedIntoId) {
      return reply.status(400).send({ success: false, error: t(request, 'tickets.rating_not_allowed') });
    }
    // Koşullu güncelleme: eşzamanlı iki gönderimden yalnızca biri yazar.
    const updated = await app.prisma.ticket.updateMany({
      where: { id: ticket.id, satisfactionRating: null },
      data: {
        satisfactionRating: request.body.rating,
        satisfactionComment: request.body.comment || null,
        satisfactionAt: new Date(),
      },
    });
    if (updated.count === 0) {
      return reply.status(409).send({ success: false, error: t(request, 'tickets.rating_exists') });
    }
    await app.prisma.ticketHistory.create({
      data: { ticketId: ticket.id, action: 'satisfaction_rated', field: 'satisfaction', newValue: String(request.body.rating), createdByEmail: ticket.createdByEmail },
    });
    await emitTicketEvent(app.prisma, 'ticket.rated', ticket.id, { rating: request.body.rating, comment: request.body.comment?.substring(0, 200) ?? null });
    reply.send({ success: true });
  });

  // Public: Upload attachment to ticket
  app.post('/ticket/:accessToken/attachments', {
    schema: {
      tags: ['Public Tickets'],
      summary: 'Destek talebine kullanıcı dosyası ekler',
      params: accessTokenParamsSchema,
      response: { 201: publicAttachmentResponseSchema, ...commonErrorResponses },
    },
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const { accessToken } = request.params;

    const ticket = await app.prisma.ticket.findUnique({
      where: { accessTokenHash: hashAccessToken(accessToken) },
      select: { id: true, createdByEmail: true, status: true, accessTokenExpiresAt: true },
    });

    if (!ticket || isAccessExpired(ticket.accessTokenExpiresAt)) {
      return reply.status(404).send({ success: false, error: t(request, 'tickets.ticket_not_found') });
    }

    if (['resolved', 'closed'].includes(ticket.status)) {
      return reply.status(400).send({ success: false, error: t(request, 'tickets.closed_ticket_no_attachment') });
    }

    // Talep başına kota. Rate limit IP başınadır; access token'ı bilen (ya da log'dan
    // alan) biri farklı IP'lerden sınırsız dosya yükleyip diski doldurabiliyordu.
    const usage = await app.prisma.attachment.aggregate({
      where: { ticketId: ticket.id, uploadedBy: ticket.createdByEmail },
      _count: { _all: true },
      _sum: { fileSize: true },
    });
    const usedBytes = usage._sum.fileSize ?? 0;
    if (usage._count._all >= PUBLIC_ATTACHMENT_MAX_FILES || usedBytes >= PUBLIC_ATTACHMENT_MAX_BYTES) {
      return reply.status(400).send({ success: false, error: t(request, 'tickets.attachment_quota_exceeded') });
    }

    const file = await request.file();
    if (!file) {
      return reply.status(400).send({ success: false, error: t(request, 'tickets.file_required') });
    }

    if (!isAllowedMimeType(file.mimetype)) {
      return reply.status(400).send({ success: false, error: t(request, 'tickets.unsupported_file_type') });
    }

    const buffer = await file.toBuffer();

    // İçerik doğrulaması — bu uç KİMLİKSİZ olduğu için ekstra önemli.
    if (!isBufferConsistentWithMime(buffer, file.mimetype)) {
      return reply.status(400).send({ success: false, error: t(request, 'tickets.file_content_mismatch') });
    }

    if (usedBytes + buffer.length > PUBLIC_ATTACHMENT_MAX_BYTES) {
      return reply.status(400).send({ success: false, error: t(request, 'tickets.attachment_quota_exceeded') });
    }

    const saved = await saveFile(buffer, file.filename, ticket.id, file.mimetype);

    const attachment = await app.prisma.attachment.create({
      data: {
        ticketId: ticket.id,
        fileName: saved.fileName,
        filePath: saved.filePath,
        fileSize: saved.fileSize,
        mimeType: file.mimetype,
        uploadedBy: ticket.createdByEmail,
      },
      select: { id: true, fileName: true, fileSize: true, createdAt: true },
    });
    // Personel tarafında iz kalsın: kimliksiz yükleme geçmişte görünür.
    await app.prisma.ticketHistory.create({
      data: { ticketId: ticket.id, action: 'attachment_added', newValue: saved.fileName, createdByEmail: ticket.createdByEmail },
    });

    reply.status(201).send({ success: true, data: attachment });
  });

  // Public: Track single ticket by ticketNumber + email
  app.post('/track', {
    schema: {
      tags: ['Public Tickets'],
      summary: 'Talep numarası ve e-posta eşleşirse erişim bağlantısını talep sahibine e-postalar',
      body: ticketTrackSchema,
      response: { 200: successResponseSchema, ...commonErrorResponses },
    },
    config: { rateLimit: { max: 10, timeWindow: '5 minutes' } },
  }, async (request, reply) => {
    // Eşleşme bilgisi ve erişim anahtarı YANITTA DÖNMEZ. Eskiden token doğrudan
    // dönüyordu: ticket numarası sıralı (TKT-YYYY-NNNNN), kurum e-postaları
    // tahmin edilebilir — iki düşük entropili bilgi 192-bit bearer token'ı
    // veriyordu (başkasının talebini okuma, onun adına yanıt/ek/CSAT). Artık
    // link yalnızca kayıtlı adrese gider; yanıt her durumda aynıdır (oracle yok).
    const genericOk = () => reply.send({ success: true });
    const parsed = ticketTrackSchema.safeParse(request.body);
    if (!parsed.success) return genericOk();

    const ticket = await app.prisma.ticket.findFirst({
      where: {
        ticketNumber: parsed.data.ticketNumber,
        createdByEmail: { equals: parsed.data.email, mode: 'insensitive' },
      },
      select: {
        id: true, ticketNumber: true, createdByEmail: true, locale: true, companyId: true,
        accessTokenEnc: true, accessTokenExpiresAt: true,
      },
    });
    if (!ticket) return genericOk();

    // Aynı talebe e-posta bombardımanını sınırla (IP limiti dağıtık istemciyle aşılabilir).
    const counterKey = `track:mail:${ticket.id}`;
    const sent = await app.redis.incr(counterKey);
    if (sent === 1) await app.redis.expire(counterKey, 3600);
    if (sent > TRACK_MAILS_PER_TICKET_PER_HOUR) return genericOk();

    // Süresi dolmuş linki YENİLE: talep sahibi mailbox sahipliğini bu e-postayla
    // kanıtlayacak; kapalı bir talebi tekrar görüntülemesi meşru.
    if (isAccessExpired(ticket.accessTokenExpiresAt)) {
      await app.prisma.ticket.update({
        where: { id: ticket.id },
        data: { accessTokenExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
      });
    }

    await queueEmail({
      to: ticket.createdByEmail,
      locale: ticket.locale === 'en' ? 'en' : 'tr',
      templateSlug: 'ticket_access_link',
      ticketId: ticket.id,
      companyId: ticket.companyId,
      variables: {
        ticketNumber: ticket.ticketNumber,
        trackingUrl: `${config.CANONICAL_URL}/ticket/${openAccessToken(ticket)}`,
      },
    });
    return genericOk();
  });
};
