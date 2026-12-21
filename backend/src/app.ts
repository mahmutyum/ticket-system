import Fastify from 'fastify';
import type { FastifyError } from 'fastify';
import { ZodError } from 'zod';
import { Prisma } from './generated/prisma/client.js';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { config } from './config/index.js';
import { buildTrustProxy } from './utils/trust-proxy.js';
import { prismaPlugin } from './plugins/prisma.js';
import { redisPlugin } from './plugins/redis.js';
import { authPlugin } from './plugins/auth.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { ssoRoutes } from './modules/auth/sso.routes.js';
import { companyRoutes } from './modules/companies/companies.routes.js';
import { companySlaRoutes } from './modules/companies/company-sla.routes.js';
import { mailboxRoutes } from './modules/companies/mailbox.routes.js';
import { locationRoutes } from './modules/locations/locations.routes.js';
import { categoryRoutes } from './modules/categories/categories.routes.js';
import { customFieldRoutes } from './modules/custom-fields/custom-fields.routes.js';
import { ticketRoutes } from './modules/tickets/tickets.routes.js';
import { noteRoutes } from './modules/notes/notes.routes.js';
import { relationRoutes } from './modules/tickets/relations.routes.js';
import { staffRoutes } from './modules/staff/staff.routes.js';
import { dashboardRoutes } from './modules/dashboard/dashboard.routes.js';
import { publicRoutes } from './modules/tickets/public.routes.js';
import { onsiteRoutes } from './modules/onsite-support/onsite.routes.js';
import { eventRoutes } from './modules/events/events.routes.js';
import { notificationRoutes } from './modules/notifications/notifications.routes.js';
import { templateRoutes } from './modules/templates/templates.routes.js';
import { reportRoutes } from './modules/reports/reports.routes.js';
import { taskRoutes } from './modules/tasks/tasks.routes.js';
import { credentialRoutes } from './modules/credentials/credentials.routes.js';
import { attachmentRoutes, brandingRoutes } from './modules/attachments/attachments.routes.js';
import { webhookRoutes } from './modules/webhooks/webhooks.routes.js';
import { kbRoutes, kbPublicRoutes } from './modules/kb/kb.routes.js';
import { assetRoutes } from './modules/assets/assets.routes.js';
import { scheduledJobsRoutes } from './modules/scheduled-jobs/scheduled-jobs.routes.js';
import { myTicketsRoutes } from './modules/tickets/my-tickets.routes.js';
import { lookupsRoutes } from './modules/lookups/lookups.routes.js';
import { backupsRoutes } from './modules/backups/backups.routes.js';
import { auditRoutes } from './modules/audit/audit.routes.js';
import { registerMutationAuditHook } from './middleware/audit.js';
import { t } from './i18n/index.js';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { httpDuration, httpErrors, registerCollectors, registry } from './services/metrics.js';
import { emailQueue, mailFetchQueue, slaCheckQueue, smsQueue, webhookQueue } from './jobs/queue.js';
import { API_VERSION } from './version.js';

export async function buildApp() {
  const app = Fastify({
    // Reverse proxy arkasında X-Forwarded-* header'larına güvenilir — AMA
    // sınırlı sayıda hop için. `true` olsaydı zincirin tamamına güvenilir ve
    // request.ip istemcinin uydurduğu değeri alırdı; rate limiting'in tamamı
    // (login 5/dk dahil) tek bir başlıkla baypas edilirdi.
    // Değeri TRUST_PROXY belirler — gerekçe ve doğru değer config/index.ts'te.
    trustProxy: buildTrustProxy(config.TRUST_PROXY),
    logger: {
      level: config.NODE_ENV === 'production' ? 'info' : 'debug',
      // Access log'ları log toplayıcılarına/git'e düşer; Authorization ve
      // Cookie başlıkları bearer token / refresh cookie taşıyabilir. Pino
      // serileştirmeden önce maskeler — redaksiyon transport'a değil buraya
      // konur ki production'ın düz JSON çıktısını da kapsasın.
      redact: {
        paths: ['req.headers.authorization', 'req.headers.cookie'],
        censor: '[REDACTED]',
      },
      transport: config.NODE_ENV === 'development'
        ? { target: 'pino-pretty', options: { colorize: true } }
        : undefined,
    },
    // İstek takibi: gelen x-request-id korunur (upstream nginx/istek izleme
    // aynı kimliği görür), yoksa yeni üretilir. Yanıt başlığı onResponse
    // hook'unda ayarlanır — böylece istemci hatasını log satırıyla
    // eşleştirebilir (grep req.id).
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      if (typeof incoming === 'string' && incoming.length >= 8 && incoming.length <= 128) {
        return incoming;
      }
      return randomUUID();
    },
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Core plugins
  await app.register(cors, {
    origin: config.NODE_ENV === 'development'
      ? [
          'http://localhost:1111',
          'http://localhost:3000',
          'http://localhost:4000',
          ...config.APP_ORIGINS,
        ]
      : config.APP_ORIGINS,
    credentials: true,
  });

  // Backend'in CSP'si YALNIZCA kendi yanıtlarını etkiler (/api/*, /attachments, /docs).
  // SPA'yı frontend container'ındaki nginx servis eder — kullanıcı arayüzünün asıl
  // CSP'si orada tanımlıdır (frontend/nginx.conf).
  //
  // Buradaki politika Swagger UI'ın çalışabileceği en sıkı hâldir: swagger-ui
  // kendi başlatma script'ini ve stillerini satır içi enjekte eder, bu yüzden
  // 'unsafe-inline' zorunludur. JSON API yanıtları için CSP zaten işlevsizdir;
  // asıl kazanç /attachments ucunun yanıt başına verdiği çok daha sıkı
  // politikadır (`default-src 'none'; sandbox` — attachments.routes.ts).
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'self'"],
        baseUri: ["'self'"],
      },
    },
  });

  await app.register(cookie, {
    secret: config.JWT_SECRET,
  });

  // Tüm yükleme uçları tek dosya alır (request.file()). Yalnızca fileSize sınırlıyken
  // bir istek binlerce parça / alan / başlık taşıyabiliyor ve busboy bunları
  // ayrıştırmak için CPU ve bellek harcıyordu (kimliksiz public ek ucu dahil).
  await app.register(multipart, {
    limits: {
      fileSize: config.MAX_FILE_SIZE,
      files: 1,
      fields: 10,
      fieldSize: 64 * 1024,
      parts: 12,
      headerPairs: 50,
    },
  });

  // Custom plugins
  await app.register(prismaPlugin);
  await app.register(redisPlugin);

  // Rate limit sayaçları REDIS'te tutulur (v1.4). Bellek içi sayaçta her backend
  // replikası kendi sayar — N replika, login limitini N katına çıkarır — ve yeniden
  // başlatma tüm sayaçları sıfırlar. Bu yüzden kayıt redisPlugin'den SONRA gelir;
  // route'lar daha aşağıda kaydedildiği için hepsi kapsanır.
  // Redis hatasında istek REDDEDİLMEZ (skipOnError): Redis'siz zaten kimlik doğrulama
  // çalışmaz; limitleyicinin kendisi bir kesinti kaynağı olmasın.
  await app.register(rateLimit, {
    max: 100,
    timeWindow: '1 minute',
    redis: app.redis,
    nameSpace: 'rl:',
    skipOnError: true,
    // Stricter limits set per-route where needed
  });

  await app.register(authPlugin);
  registerMutationAuditHook(app);

  // genReqId ile belirlenen istek kimliğini yanıta yaz — istemci/support,
  // hata bildirimindeki bu kimliği log'larda aratarak ilgili satırı bulur.
  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  // NOT: /uploads ARTIK STATİK SERVİS EDİLMİYOR.
  //
  // @fastify/static ile servis edilirken ekler KİMLİKSİZ erişilebiliyordu: API
  // şirket kapsamını doğru uyguluyor ama dosyanın kendisi için hiçbir kontrol
  // yoktu. Yol tahmin edilemezdi, o kadar — yani yetkilendirme değil, "URL'i bilen
  // girer". O URL ise nginx access_log'una, tarayıcı geçmişine ve e-postalara
  // düşüyor, ticket kapandıktan sonra bile çalışıyordu.
  //
  // Ekler /attachments/:id (kapsam veya geçerli accessToken kontrollü),
  // logolar /branding/:companyId/:file (public, inline) üzerinden gider.
  // Bkz. modules/attachments/attachments.routes.ts

  // API dokümantasyonu — /docs
  //
  // Route'ların Zod tabanlı request şemaları Swagger'a dönüştürülür. Response
  // şemaları kontrollü olarak modül modül eklenmektedir; sözleşmesi tanımlanan
  // uçlarda Swagger hem başarı hem hata gövdelerini yayınlar.
  if (config.ENABLE_API_DOCS) {
    await app.register(swagger, {
      transform: jsonSchemaTransform,
      openapi: {
        info: {
          title: 'IT Ticket System API',
          description:
            'Endpoint listesi. Frontend bu API\'ye /api/* öneki ile erişir (nginx rewrite eder); ' +
            'buradaki yollar backend\'in gördüğü ham yollardır.',
          version: API_VERSION,
        },
        components: {
          securitySchemes: {
            bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
          },
        },
      },
    });
    await app.register(swaggerUi, {
      routePrefix: '/docs',
      uiConfig: { docExpansion: 'list', deepLinking: true },
    });
  }

  // Health check
  app.get('/health/live', async () => ({ status: 'ok', timestamp: new Date().toISOString() }));

  app.get('/health/ready', async (_request, reply) => {
    try {
      await Promise.all([
        app.prisma.$queryRaw`SELECT 1`,
        app.redis.ping().then((result) => {
          if (result !== 'PONG') throw new Error('Redis ping başarısız');
        }),
      ]);
      return { status: 'ready', timestamp: new Date().toISOString() };
    } catch (error) {
      app.log.warn({ err: error }, 'Readiness check failed');
      return reply.status(503).send({ status: 'not_ready', timestamp: new Date().toISOString() });
    }
  });

  // Geriye dönük uyumluluk: eski monitörler process canlılığını ölçmeye devam eder.
  app.get('/health', async () => ({ status: 'ok', timestamp: new Date().toISOString() }));

  // HTTP metrikleri — etiket olarak ham URL değil route şablonu (kardinalite).
  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url ?? 'unmatched';
    httpDuration.labels(request.method, route, String(reply.statusCode)).observe(reply.elapsedTime / 1000);
    if (reply.statusCode >= 500) httpErrors.labels(request.method, route).inc();
  });

  // Prometheus — yalnızca METRICS_TOKEN tanımlıysa ve Bearer ile. /api/* dış proxy
  // üzerinden erişilebildiği için metrikler kimliksiz yayınlanmaz.
  if (config.METRICS_TOKEN) {
    const expected = Buffer.from(`Bearer ${config.METRICS_TOKEN}`);
    registerCollectors(app.prisma, {
      email: emailQueue, sms: smsQueue, 'sla-check': slaCheckQueue, 'mail-fetch': mailFetchQueue, webhook: webhookQueue,
    });
    app.get('/metrics', { schema: { hide: true }, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
      const given = Buffer.from(request.headers.authorization ?? '');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return reply.status(401).send({ success: false, error: 'unauthorized' });
      }
      reply.type(registry.contentType).send(await registry.metrics());
    });
  }

  // Global error handler
  //
  // SIRA ÖNEMLİ: bu blok route kayıtlarından ÖNCE gelmelidir. `await
  // app.register(...)` çağrıldığı anda child context'i oluşturur ve o an geçerli
  // olan hata handler'ını yakalar. Route'lardan sonra çağrılırsa hiçbirine
  // uygulanmaz — Fastify'ın varsayılan handler'ı devrede kalır ve buradaki
  // Türkçe mesajlar, 500 gizleme, 400 eşlemesi hiç çalışmaz. (Bu dosyada
  // uzun süre böyleydi: yanıtlar {statusCode, error, message} formatında
  // dönüyordu, {success, error} değil.)
  //
  // ZodError ve PrismaClientValidationError'ın `statusCode`'u YOKTUR. Sadece
  // `error.statusCode || 500` bakıldığında bunlar 500 "Sunucu hatası" oluyor ve
  // her biri error log'a yazılıyordu. Sonuç: `?dateFrom=abc` gibi sıradan bir
  // istemci hatası, kimliksiz bir kullanıcının tetikleyebildiği 500'e ve log
  // gürültüsüne dönüşüyordu; gerçek sunucu arızaları da bunların arasında
  // kayboluyordu.
  app.setErrorHandler((error: FastifyError, request, reply) => {
    // Girdi doğrulama hataları → 400.
    if (error instanceof ZodError) {
      return reply.status(400).send({
        success: false,
        error: t(request, 'common.invalidRequest'),
        // Alan bazlı ayrıntı yalnızca geliştirmede — production'da şema yapısını
        // dışarı vermez.
        ...(config.NODE_ENV === 'development' && { details: error.flatten() }),
      });
    }

    // Prisma'ya geçersiz bir değer/alan ulaştıysa bu da bir istemci hatasıdır
    // (ör. tarih olarak ayrıştırılamayan bir query parametresi).
    if (
      error instanceof Prisma.PrismaClientValidationError ||
      error instanceof Prisma.PrismaClientKnownRequestError
    ) {
      app.log.warn({ err: error }, 'Prisma reddetti — geçersiz istek');
      return reply.status(400).send({ success: false, error: t(request, 'common.invalidRequest') });
    }

    const statusCode = error.statusCode || 500;
    const message = statusCode === 500 ? t(request, 'common.serverError') : error.message;

    if (statusCode === 500) {
      app.log.error(error);
    }

    reply.status(statusCode).send({
      success: false,
      error: message,
      ...(config.NODE_ENV === 'development' && { stack: error.stack }),
    });
  });

  // API Routes
  await app.register(authRoutes, { prefix: '/auth' });
  await app.register(ssoRoutes, { prefix: '/auth/sso' });
  await app.register(companyRoutes, { prefix: '/companies' });
  await app.register(companySlaRoutes, { prefix: '/companies' });
  await app.register(mailboxRoutes, { prefix: '/companies' });
  await app.register(locationRoutes, { prefix: '/locations' });
  await app.register(categoryRoutes, { prefix: '/categories' });
  await app.register(customFieldRoutes, { prefix: '/custom-fields' });
  await app.register(ticketRoutes, { prefix: '/tickets' });
  await app.register(noteRoutes, { prefix: '/tickets' });
  await app.register(relationRoutes, { prefix: '/tickets' });
  await app.register(staffRoutes, { prefix: '/staff' });
  await app.register(dashboardRoutes, { prefix: '/dashboard' });
  await app.register(publicRoutes, { prefix: '/public' });
  await app.register(onsiteRoutes, { prefix: '/onsite-support' });
  await app.register(notificationRoutes, { prefix: '/notifications' });
  await app.register(eventRoutes, { prefix: '/events' });
  await app.register(templateRoutes, { prefix: '/templates' });
  await app.register(reportRoutes, { prefix: '/reports' });
  await app.register(taskRoutes, { prefix: '/tasks' });
  await app.register(credentialRoutes, { prefix: '/credentials' });
  await app.register(attachmentRoutes, { prefix: '/attachments' });
  await app.register(brandingRoutes, { prefix: '/branding' });
  await app.register(webhookRoutes, { prefix: '/webhooks' });
  await app.register(kbRoutes, { prefix: '/kb' });
  await app.register(kbPublicRoutes, { prefix: '/public/kb' });
  await app.register(assetRoutes, { prefix: '/assets' });
  await app.register(scheduledJobsRoutes, { prefix: '/scheduled-jobs' });
  await app.register(backupsRoutes, { prefix: '/backups' });
  await app.register(myTicketsRoutes, { prefix: '/public/my-tickets' });
  await app.register(lookupsRoutes, { prefix: '/lookups' });
  await app.register(auditRoutes, { prefix: '/audit-logs' });


  return app;
}
