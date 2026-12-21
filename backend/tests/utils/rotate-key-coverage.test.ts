import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ENCRYPTED_FIELDS } from '../../prisma/scripts/rotate-credentials-key.js';

/**
 * Anahtar rotasyonu şemadaki HER şifreli alanı kapsamalı. Yeni bir `*Enc`
 * alanı eklenip listeye eklenmezse rotasyon onu atlar: alan yeni anahtarla
 * çözülemez hâle gelir ve eski (sızmış olabilecek) anahtar onun için geçerli kalır.
 */
describe('rotate-credentials-key kapsamı', () => {
  it('schema.prisma\'daki tüm *Enc alanları (ve CompanySmtp.pass) listede', () => {
    const schema = readFileSync(fileURLToPath(new URL('../../prisma/schema.prisma', import.meta.url)), 'utf8');
    const found: string[] = [];
    let model: string | null = null;
    for (const line of schema.split('\n')) {
      const m = /^model\s+(\w+)\s*\{/.exec(line);
      if (m) { model = m[1][0].toLowerCase() + m[1].slice(1); continue; }
      if (/^\}/.test(line)) { model = null; continue; }
      const field = /^\s+(\w+Enc)\s+String/.exec(line);
      if (model && field) found.push(`${model}.${field[1]}`);
    }
    found.push('companySmtp.pass');
    const covered = ENCRYPTED_FIELDS.flatMap((s) => s.fields.map((f) => `${s.model}.${f}`));
    expect(found.length).toBeGreaterThan(5);
    expect(covered.sort()).toEqual(expect.arrayContaining(found.sort()));
    expect(found.sort()).toEqual(expect.arrayContaining(covered.sort()));
  });
});
