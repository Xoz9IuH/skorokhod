# Развёртывание «СкороХод» на сервере (IP, без домена)

## Текущее размещение

Сайт развёрнут на личном VPS (адрес не публикуется) — корневая страница проксируется через Nginx на приложение:

- веб-кабинет: `https://skorokhod2026.duckdns.org/web/` (или просто корень домена)
- мобильный клиент: `https://skorokhod2026.duckdns.org/m/`
- API: `https://skorokhod2026.duckdns.org/api/v1/health`

HTTP автоматически перенаправляется на HTTPS. Сертификат Let's Encrypt продлевается таймером `certbot.timer`. Free-поддомен DuckDNS обновляется каждые 15 минут системным таймером `duckdns-update.timer` (обновление IP одновременно продлевает домен).

На сервере используются портативные бинарники Node.js 20 и PostgreSQL 16 в каталоге
`/var/www/site/skorokhod/tools`, база — `/var/www/site/skorokhod/data/pgdata`, логи — `logs/`.
Супервайзер `deploy/supervise.sh` запущен как пользовательский systemd-юнит `skorokhod.service`,
поднимает PostgreSQL/API при падении. Для пользователя `site` включён `loginctl enable-linger`,
поэтому юнит стартует и после перезагрузки сервера.

> Для HTTPS и установки PWA на телефон нужен домен. После покупки домена достаточно
> указать A-запись на публичный IP сервера и сообщить имя — будет настроен Nginx + Let's Encrypt на 443.

## Требования
- Linux с доступом `sudo`
- открытые порты 80 и 443
- исходники проекта в каталоге `/var/www/site/skorokhod`

## Первичная установка

```bash
cd /var/www/site/skorokhod/deploy
bash server_env_check.sh
bash server_node_setup.sh       # портативный Node.js 20 в tools/node
bash server_pg_setup.sh         # портативный PostgreSQL 16 в tools/pg
bash server_pg_start.sh         # инициализация data/pgdata и запуск на 55432
bash server_db_deploy.sh        # развёртывание db/main.sql
bash server_app_start.sh        # API на 127.0.0.1:3000
```

Супервайзер оформляется пользовательским systemd-юнитом:

```bash
mkdir -p ~/.config/systemd/user
cp /var/www/site/skorokhod/deploy/skorokhod.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now skorokhod.service
sudo loginctl enable-linger site
```

## Обновление приложения

```bash
cd /var/www/site/skorokhod
# скопируйте новые app/, db/ и deploy/ (например, scp/rsync)
cd db
PGPASSWORD=postgres psql -h 127.0.0.1 -p 55432 -U postgres -d skorokhod \
  -v ON_ERROR_STOP=1 -f 17_runtime_fixes.sql
PGPASSWORD=postgres psql -h 127.0.0.1 -p 55432 -U postgres -d skorokhod \
  -v ON_ERROR_STOP=1 -f 18_order_addresses.sql
cd ..
sudo systemctl restart skorokhod.service
curl -fsS https://skorokhod2026.duckdns.org/api/v1/health
```

## Логи и перезапуск

```bash
sudo systemctl status skorokhod.service
tail -f /var/www/site/skorokhod/logs/app.log
tail -f /var/www/site/skorokhod/logs/supervisor.log
sudo systemctl restart skorokhod.service
```

> Docker-файлы оставлены как альтернативный вариант развёртывания, но рабочий экземпляр использует портативные Node.js/PostgreSQL и `skorokhod.service`.

