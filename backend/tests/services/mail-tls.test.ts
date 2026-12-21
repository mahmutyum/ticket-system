import { describe, it, expect, vi } from 'vitest';

/** SMTP: doğrudan TLS kapalıyken STARTTLS zorunlu; yalnızca açık izinle gevşer. */
vi.mock('../../src/db.js', () => ({ prisma: {} }));

describe('requireStartTls', () => {
  it('secure kapalı → STARTTLS zorunlu; secure açık → gerekmez', async () => {
    const { requireStartTls } = await import('../../src/services/email.service.js');
    expect(requireStartTls(false)).toBe(true);
    expect(requireStartTls(true)).toBe(false);
  });

  it('ALLOW_PLAINTEXT_MAIL_TRANSPORT=true ile gevşer', async () => {
    vi.resetModules();
    vi.stubEnv('ALLOW_PLAINTEXT_MAIL_TRANSPORT', 'true');
    const { requireStartTls } = await import('../../src/services/email.service.js');
    expect(requireStartTls(false)).toBe(false);
    vi.unstubAllEnvs();
  });
});
