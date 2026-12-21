#!/usr/bin/env sh
set -eu

fail=0

# Yol listesi satır satır okunur: `for path in $(git ls-files)` boşluk içeren
# yolları parçalara bölüyor ve ("gizli notlar.log" gibi) dosyaları kaçırıyordu.
# Liste ana kabukta işlensin diye (fail değişkeni alt kabukta kaybolmasın)
# geçici dosyadan okunur.
files=$(mktemp)
trap 'rm -f "$files"' EXIT
git -c core.quotePath=false ls-files > "$files"

while IFS= read -r path; do
  case "$path" in
    .env|.env.*|*.pem|*.key|*.crt|*.cer|*.p12|*.pfx|*.jks|*.keystore|*.mobileprovision|\
    *.dump|*.backup|*.bak|*.sqlite|*.sqlite3|*.db|*.log|*.tar|*.tar.gz|*.tgz|*.zip|*.7z|\
    *kubeconfig*|*service-account*.json)
      if [ "$path" != ".env.example" ]; then
        echo "Yasaklı dosya türü takip ediliyor: $path" >&2
        fail=1
      fi
      ;;
    uploads/*)
      if [ "$path" != "uploads/.gitkeep" ]; then
        echo "Kullanıcı yüklemesi takip ediliyor: $path" >&2
        fail=1
      fi
      ;;
  esac
  # Ajan talimat dosyaları iç muhakeme/güvenlik notları taşır; public repoya girmez.
  case "$(basename "$path")" in
    CLAUDE.md|CLAUDE.local.md|AGENTS.md|GEMINI.md|.cursorrules|.windsurfrules|copilot-instructions.md)
      echo "Ajan talimat dosyası takip ediliyor: $path" >&2
      fail=1
      ;;
  esac
done < "$files"

# Kalıplar:
#  - tüm PEM özel anahtar biçimleri (ENCRYPTED, DSA, PGP blok dahil) ve age anahtarı
#    (yedek şifrelemesi age kullanır)
#  - bulut/SaaS token'ları (AWS, GitHub, Slack, Google, npm, Stripe, Anthropic, OpenAI)
#  - imzalı JWT (ör. log'dan kopyalanmış erişim token'ı)
#  - gizli Teams/Slack/Discord webhook adresleri (URL'in kendisi kimlik bilgisidir)
if git grep -I -E -n -- \
  '-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY( BLOCK)?-----|AGE-SECRET-KEY-1[0-9A-Z]{20,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|xapp-[0-9]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|GOCSPX-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|sk_live_[0-9A-Za-z]{10,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|hooks\.slack\.com/services/T[A-Z0-9]+/B[A-Z0-9]+/[A-Za-z0-9]+|webhook\.office\.com/webhookb2/[0-9a-f-]{36}|discord(app)?\.com/api/webhooks/[0-9]{5,}/' \
  ':!scripts/check-public-repo.sh'
then
  echo "Olası secret kalıbı bulundu." >&2
  fail=1
fi

# Yerel/özel içerik dizinleri yalnızca REPO KÖKÜNDE aranır: unanchored
# '(^|/)(...)(/|$)' kalıbı kaynak kod klasörlerini de yakalar — v1.3.2'de
# backend/src/modules/backups/ (Yedekler admin sayfasının route modülü) bu
# yüzden reddedilmişti. Kök-anchored kalıp veri dizinlerini yakalamaya devam
# eder (backups/, logs/, secrets/, test-results/ ...).
if git ls-files | grep -E '^(secrets?|private|backups?|logs?|test-results|playwright-report|\.agents?|\.codex|\.claude|\.cursor|\.gemini|\.windsurf)(/|$)' >/dev/null; then
  echo "Yerel/özel içerik dizini takip ediliyor." >&2
  fail=1
fi

if [ "$fail" -ne 0 ]; then
  exit 1
fi

echo "Public repo temel kontrolü başarılı."
