#!/usr/bin/env bash
# הכנת שרת Ubuntu חדש: עדכונים, Docker, חומת אש, עדכוני אבטחה אוטומטיים.
# אפשר להריץ שוב בלי נזק.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

apt-get update
apt-get -y upgrade
apt-get install -y ca-certificates curl git ufw unattended-upgrades sqlite3

if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sh
fi

# זיכרון swap של 2GB, כדי שהבנייה תעבור גם בשרת עם 1GB זיכרון
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

# כניסה ל-SSH רק עם מפתח – רק אם כבר מוגדר מפתח, כדי לא לנעול אותך בחוץ
if [ -s /root/.ssh/authorized_keys ]; then
  sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication no/' /etc/ssh/sshd_config
  systemctl reload ssh || systemctl reload sshd || true
fi

dpkg-reconfigure -f noninteractive unattended-upgrades

echo "✅ השרת מוכן"
