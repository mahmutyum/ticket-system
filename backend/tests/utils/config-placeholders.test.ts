import { describe, expect, it } from 'vitest';
import { findPlaceholderSecrets } from '../../src/config/placeholders.js';

describe('findPlaceholderSecrets', () => {
  it('.env.example yer tutucularını yakalar', () => {
    expect(
      findPlaceholderSecrets({
        JWT_SECRET: 'changeme_jwt_secret_min_32_chars_long',
        JWT_REFRESH_SECRET: 'changeme_jwt_refresh_secret_min_32',
        DATABASE_URL: 'postgresql://ticket:changeme_db_password@postgres:5432/ticketdb',
        REDIS_URL: 'redis://:changeme_redis_password@redis:6379',
        SMTP_PASS: 'changeme_smtp_password',
      }),
    ).toEqual(['JWT_SECRET', 'JWT_REFRESH_SECRET', 'DATABASE_URL', 'REDIS_URL', 'SMTP_PASS']);
  });

  it('gerçek görünen değerleri ve boş/eksik alanları geçirir', () => {
    expect(
      findPlaceholderSecrets({
        JWT_SECRET: 'a3f9c1e07b5d42e8a1c6f3b9d2e7a4c0',
        JWT_REFRESH_SECRET: '9b2e7d4c1a6f3e8b5d0c7a2f9e4b1d6c',
        METRICS_TOKEN: '',
        SMTP_PASS: undefined,
      }),
    ).toEqual([]);
  });
});
