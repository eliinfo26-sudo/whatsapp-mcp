#!/usr/bin/env bash
# יוצר את deploy/.env: כתובת, סיסמה (נשמרת כ-hash) ומפתח סשן.
set -euo pipefail
cd "$(dirname "$0")"

# הכתובת הציבורית הראשונה (מדלגים על כתובות פנימיות כמו 10.x)
IP=$(hostname -I | tr ' ' '\n' | grep -Ev '^(10\.|127\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|$)' | grep -E '^[0-9.]+$' | head -1)
[ -n "$IP" ] || { echo "❌ לא נמצאה כתובת IP ציבורית"; exit 1; }
DOMAIN="wa-${IP//./-}.sslip.io"

read -rsp "בחר סיסמה לכניסה (לפחות 12 תווים): " PW; echo
read -rsp "הקלד שוב את הסיסמה: " PW2; echo
[ "$PW" = "$PW2" ] || { echo "❌ הסיסמאות לא זהות"; exit 1; }
[ ${#PW} -ge 12 ] || { echo "❌ הסיסמה קצרה מדי"; exit 1; }

touch .env
docker compose build app
HASH=$(docker compose run --rm --no-deps -e PUBLIC_URL=x -e ADMIN_PASSWORD_HASH=x -e SESSION_SECRET=x app node dist/hash-password.js "$PW")
SECRET=$(openssl rand -hex 32)

umask 077
cat > .env <<ENV
DOMAIN=${DOMAIN}
PUBLIC_URL=https://${DOMAIN}
ADMIN_PASSWORD_HASH=${HASH}
SESSION_SECRET=${SECRET}
ENV

echo "✅ ההגדרות נשמרו. הכתובת שלך: https://${DOMAIN}"
