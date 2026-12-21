-- v1.4 — güvenlik ve denetlenebilirlik.

-- 1) MFA kurtarma kodları (SHA-256 özetleri).
ALTER TABLE "staff" ADD COLUMN "mfa_recovery_codes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- 2) Public takip token'ı artık düz metin saklanmaz.
--
-- Arama özeti SQL'de doldurulabilir (sha256 çekirdek fonksiyondur, uzantı gerekmez).
-- Şifreli kopya ise uygulama anahtarını (CREDENTIALS_ENC_KEY) gerektirir; migration
-- bunu yapamaz. Bu yüzden eski sütun burada SİLİNMEZ: backend açılışta kalan düz
-- metin değerleri şifreler ve sütunu NULL'lar (utils/access-token.ts →
-- sealLegacyAccessTokens). Geçiş bitene kadar `access_token_enc` boş string'dir.
ALTER TABLE "tickets" ADD COLUMN "access_token_hash" TEXT;
ALTER TABLE "tickets" ADD COLUMN "access_token_enc" TEXT NOT NULL DEFAULT '';
UPDATE "tickets" SET "access_token_hash" = encode(sha256(convert_to("access_token", 'UTF8')), 'hex');
ALTER TABLE "tickets" ALTER COLUMN "access_token_hash" SET NOT NULL;
ALTER TABLE "tickets" ALTER COLUMN "access_token_enc" DROP DEFAULT;
CREATE UNIQUE INDEX "tickets_access_token_hash_key" ON "tickets"("access_token_hash");
DROP INDEX "tickets_access_token_key";
ALTER TABLE "tickets" ALTER COLUMN "access_token" DROP NOT NULL;

-- 3) Denetim kaydı zinciri.
ALTER TABLE "audit_log" ADD COLUMN "seq" INTEGER;
ALTER TABLE "audit_log" ADD COLUMN "prev_hash" TEXT;
ALTER TABLE "audit_log" ADD COLUMN "hash" TEXT;
CREATE UNIQUE INDEX "audit_log_seq_key" ON "audit_log"("seq");
CREATE INDEX "audit_log_performed_by_idx" ON "audit_log"("performed_by");
CREATE INDEX "audit_log_action_idx" ON "audit_log"("action");

CREATE TABLE "audit_chain_state" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "key_enc" TEXT NOT NULL,
    "head_seq" INTEGER NOT NULL DEFAULT 0,
    "head_hash" TEXT NOT NULL DEFAULT '',
    "pruned_seq" INTEGER NOT NULL DEFAULT 0,
    "pruned_hash" TEXT NOT NULL DEFAULT '',
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "audit_chain_state_pkey" PRIMARY KEY ("id")
);
