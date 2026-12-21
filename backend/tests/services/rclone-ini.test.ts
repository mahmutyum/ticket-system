import { describe, it, expect } from 'vitest';
import { validateRcloneIni as backendValidate } from '../../src/utils/rclone-ini.js';
import { validateRcloneIni as workerValidate, scrubSecrets, pgConnection } from '../../../backup-service/lib.mjs';

/**
 * Yedek hedefi rclone INI doğrulaması. Backend (kaydetme) ve yedek işçisi
 * (her kullanım) AYNI kuralları uygulamalı — iki kopya aynı vakalarla sınanır.
 */

const S3 = `[target]
type = s3
provider = AWS
access_key_id = AK
secret_access_key = SK
endpoint = https://s3.example.com
`;

const rejected: Array<[string, string, string]> = [
  ['webdav bearer_token_command (komut çalıştırma)', 'webdav', '[target]\ntype = webdav\nurl = https://dav.example.com\nbearer_token_command = sh -c "id"'],
  ['sftp ssh (harici ikili)', 'sftp', '[target]\ntype = sftp\nhost = sftp.example.com\nssh = /bin/sh -c id'],
  ['yerel dosya okuma (*_file)', 'sftp', '[target]\ntype = sftp\nhost = sftp.example.com\nkey_file = /src/.env'],
  ['alias ile SSRF', 's3', '[target]\ntype = alias\nremote = :sftp,host=10.0.0.5:'],
  ['bağlantı dizesi değeri', 's3', '[target]\ntype = s3\nendpoint = :http,url=http://redis:6379:'],
  ['ikinci bölüm', 's3', S3 + '\n[other]\ntype = local'],
  ['tür etiketi uyuşmazlığı (şifreleme baypası)', 'local', S3],
  ['bölümsüz anahtar', 's3', 'type = s3\n[target]\ntype = s3'],
  ['tekrarlanan anahtar', 's3', '[target]\ntype = s3\ntype = local'],
];

type Validate = (ini: string, type?: string) => string;
const validators: Array<[string, Validate]> = [
  ['backend', backendValidate as Validate],
  ['backup-service', workerValidate],
];

describe.each(validators)('validateRcloneIni (%s)', (_name, validate) => {
  it('geçerli S3 hedefini kabul eder ve rclone türünü döner', () => {
    expect(validate(S3, 's3')).toBe('s3');
    expect(validate('[target]\n# yorum\ntype = drive\nscope = drive.file', 'gdrive')).toBe('drive');
  });

  it.each(rejected)('reddeder: %s', (_label, type, ini) => {
    expect(() => validate(ini, type)).toThrow();
  });
});

describe('scrubSecrets / pgConnection', () => {
  it('bağlantı dizesi parolalarını ve bilinen sırları maskeler', () => {
    const msg = 'Command failed: pg_dump postgresql://ticket:s3cr3t%40x@postgres:5432/ticketdb -Fc\nerror s3cr3t@x';
    const out = scrubSecrets(msg, ['s3cr3t@x']);
    expect(out).not.toContain('s3cr3t');
    expect(out).toContain('postgresql://ticket:***@postgres');
  });

  it('parola argv yerine PGPASSWORD ile taşınır; özel karakterler bozulmaz', () => {
    const c = pgConnection('postgresql://ticket:p%40ss%2Fw%23rd@postgres:5432/ticketdb?schema=public&sslmode=require');
    expect(c.args).toEqual(['-h', 'postgres', '-p', '5432', '-U', 'ticket', '-d', 'ticketdb']);
    expect(c.args.join(' ')).not.toContain('p@ss');
    expect(c.env).toEqual({ PGPASSWORD: 'p@ss/w#rd', PGSSLMODE: 'require' });
    expect(pgConnection('postgresql://u:p@h/db', 'postgres').args.at(-1)).toBe('postgres');
  });
});
