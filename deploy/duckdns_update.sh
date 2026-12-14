#!/bin/bash
# Поддержание DuckDNS-поддомена: обновление IP продлевает бесплатный домен.
# Токен и IP берутся из переменных окружения (см. deploy/.env.example).
: "${DUCKDNS_DOMAIN:?DUCKDNS_DOMAIN is required}"
: "${DUCKDNS_TOKEN:?DUCKDNS_TOKEN is required}"
: "${DUCKDNS_IP:?DUCKDNS_IP is required}"
curl -fsS "https://www.duckdns.org/update?domains=${DUCKDNS_DOMAIN}&token=${DUCKDNS_TOKEN}&ip=${DUCKDNS_IP}" \
  >> /var/www/site/skorokhod/logs/duckdns.log 2>&1
echo "" >> /var/www/site/skorokhod/logs/duckdns.log
