-- Personel e-postaları küçük harfe normalize edilir. Giriş ve SSO e-postayı küçük
-- harfle arar; büyük harfle açılmış hesaplar SSO'da bulunamıyor ve JIT mükerrer
-- hesap açıyordu.
--
-- Yalnızca çakışmayan kayıtlar güncellenir: aynı adresin büyük/küçük harfli iki
-- kaydı varsa (ör. eski JIT mükerreri) hiçbirine dokunulmaz — birini yönetici
-- elle pasife almalı/silmeli. Bu durumdaki kayıtlar şu sorguyla bulunur:
--   SELECT lower(email), count(*) FROM staff GROUP BY lower(email) HAVING count(*) > 1;
UPDATE "staff" AS s
SET "email" = lower(s."email")
WHERE s."email" <> lower(s."email")
  AND NOT EXISTS (
    SELECT 1 FROM "staff" AS o
    WHERE o."id" <> s."id" AND lower(o."email") = lower(s."email")
  );
