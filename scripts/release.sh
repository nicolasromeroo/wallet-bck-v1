#!/usr/bin/env bash
# Prepara la base antes de arrancar la API. Seguro de ejecutar en cada arranque:
#   1. Aplica las migraciones pendientes (todas aditivas: solo crean tablas nuevas).
#      Si la base viene de la versión vieja (creada con `db push`, sin historial de
#      migraciones), primero marca el baseline como aplicado: eso solo registra una
#      fila en _prisma_migrations, no ejecuta SQL sobre las tablas existentes.
#   2. Pasa los gastos/ingresos de la app vieja al ledger. Es idempotente (no duplica)
#      y transaccional por usuario. Si falla, se informa y la API arranca igual.
# Variables: SKIP_LEGACY_MIGRATION=true para saltear el paso 2.
set -uo pipefail
cd "$(dirname "$0")/.."
export NODE_ENV="${NODE_ENV:-production}"

PRISMA="node node_modules/prisma/build/index.js"

echo "[release] Aplicando migraciones…"
out=$($PRISMA migrate deploy 2>&1); code=$?
echo "$out"
if [ $code -ne 0 ] && grep -q "P3005" <<<"$out"; then
  echo "[release] Base existente sin historial de migraciones: registrando baseline (sin cambios en las tablas)."
  $PRISMA migrate resolve --applied 0_baseline || exit 1
  $PRISMA migrate deploy || exit 1
elif [ $code -ne 0 ]; then
  echo "[release] ERROR al migrar. La API no arranca para no trabajar con un esquema incompleto."
  exit 1
fi

if [ "${SKIP_LEGACY_MIGRATION:-false}" != "true" ]; then
  echo "[release] Pasando datos de la app vieja a cuentas (idempotente)…"
  if ! node dist/scripts/migrate-legacy-to-ledger.js --apply; then
    echo "[release] AVISO: la migración de datos viejos tuvo errores (ver arriba). Los usuarios afectados quedaron sin cambios; la API arranca igual."
  fi
fi
echo "[release] Listo."
