import { describe, it, expect, afterEach, vi } from 'vitest';
import { ldapConfigSchema } from '../../src/services/sso/config.js';

/** LDAP: production'da şifresiz bağlantı (ldap:// + StartTLS yok) reddedilir. */
const base = { bindDn: 'CN=svc,DC=x', baseDn: 'DC=x' };

describe('ldapConfigSchema', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('production: düz ldap:// reddedilir; StartTLS ya da ldaps:// kabul edilir', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(ldapConfigSchema.safeParse({ ...base, url: 'ldap://dc.x.local:389' }).success).toBe(false);
    expect(ldapConfigSchema.safeParse({ ...base, url: 'ldap://dc.x.local:389', startTls: true }).success).toBe(true);
    expect(ldapConfigSchema.safeParse({ ...base, url: 'ldaps://dc.x.local:636' }).success).toBe(true);
  });

  it('production dışında düz ldap:// (yerel test dizini) kabul edilir', () => {
    vi.stubEnv('NODE_ENV', 'development');
    expect(ldapConfigSchema.safeParse({ ...base, url: 'ldap://localhost:389' }).success).toBe(true);
  });
});
