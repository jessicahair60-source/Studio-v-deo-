#!/usr/bin/env bash
# Instala o Estúdio Vídeos numa VPS Ubuntu/Debian.
# Uso:  sudo bash instalar.sh                 (abre em http://IP-DA-VPS:3000)
#       sudo bash instalar.sh meudominio.com   (abre em https://meudominio.com)
set -e
DOMINIO="$1"
cd "$(dirname "$0")"

echo "==> Instalando Node.js 22, ffmpeg e pm2"
apt-get update -y
apt-get install -y curl ca-certificates ffmpeg
if ! command -v node >/dev/null || [ "$(node -v | cut -c2- | cut -d. -f1)" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
command -v pm2 >/dev/null || npm install -g pm2

echo "==> Instalando o app"
npm install --omit=dev
[ -f .env ] || { cp .env.exemplo .env; echo; echo "!!! Preencha o arquivo .env (nano .env) e rode este script de novo."; exit 1; }
grep -q "^APP_SENHA=troque-esta-senha" .env && { echo "!!! Troque a APP_SENHA no arquivo .env antes de continuar."; exit 1; }

pm2 delete estudio-videos >/dev/null 2>&1 || true
pm2 start server.js --name estudio-videos
pm2 save
pm2 startup systemd -u root --hp /root >/dev/null || true

if [ -n "$DOMINIO" ]; then
  echo "==> Ligando o domínio $DOMINIO com HTTPS"
  apt-get install -y nginx certbot python3-certbot-nginx
  PORTA=$(grep -E '^PORTA=' .env | cut -d= -f2); PORTA=${PORTA:-3000}
  cat > /etc/nginx/sites-available/estudio-videos <<NGX
server {
  listen 80;
  server_name $DOMINIO;
  client_max_body_size 30m;
  location / {
    proxy_pass http://127.0.0.1:$PORTA;
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header Authorization \$http_authorization;
    proxy_buffering off;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;
  }
}
NGX
  ln -sf /etc/nginx/sites-available/estudio-videos /etc/nginx/sites-enabled/estudio-videos
  nginx -t && systemctl reload nginx
  certbot --nginx -d "$DOMINIO" --non-interactive --agree-tos --register-unsafely-without-email --redirect || echo "Não consegui o HTTPS agora. Confira se o domínio já aponta para o IP da VPS e rode o script de novo."
  echo; echo "Pronto! Abra https://$DOMINIO"
else
  echo; echo "Pronto! Abra http://$(curl -s ifconfig.me || echo IP-DA-VPS):$(grep -E '^PORTA=' .env | cut -d= -f2)"
fi
