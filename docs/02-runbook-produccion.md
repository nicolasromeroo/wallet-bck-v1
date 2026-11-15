# Runbook: desplegar P0 en producción

**Nada de esto se ejecutó contra producción.** Son los pasos para hacerlo de forma controlada. Seguilos en orden; cada paso dice cómo verificarlo y cómo volver atrás.

## Por qué hace falta un procedimiento

Hasta ahora `start:prod` copiaba `schema.prod.prisma` y ejecutaba `prisma db push` en **cada arranque**. La base de producción no tiene tabla `_prisma_migrations`. A partir de P0:

- Hay un único `schema.prisma` y migraciones versionadas: `0_baseline` (el estado actual de producción, generado desde `schema.prod.prisma`) y `…_ledger_core` (tablas nuevas, triggers e índices).
- `start:prod` **ya no toca el esquema**: solo arranca la app. Las migraciones son un paso de release explícito.

## 0. Antes de empezar

| Verificación | Por qué |
|---|---|
| `JWT_SECRET` de producción tiene **≥ 32 caracteres** | La app ahora valida la configuración al arrancar y **no inicia** si es más corto. Si hay que rotarlo, los usuarios deberán volver a iniciar sesión. |
| `DATABASE_URL` empieza con `postgresql://` | Validado al arrancar. |
| `CORS_ORIGINS` (opcional) | Si no se define, se usan los orígenes anteriores (localhost y `wallet-frnt-v1.vercel.app`). |
| Comando de arranque en el hosting | Debe ser `npm run start:prod` (o `node dist/main.js`). Ya **no** ejecuta `db push`. |
| Comando de build en el hosting | `npm ci && npm run build` (el `postinstall` de Prisma genera el cliente). |

## 1. Backup

```bash
pg_dump "$PROD_DATABASE_URL" --format=custom --no-owner --file=wallet-$(date +%F-%H%M).dump
pg_restore --list wallet-*.dump | head      # verificar que el archivo es legible
```

Guardá el archivo fuera del servidor. Sin backup verificado, no sigas.

## 2. Verificar que producción coincide con el baseline

```bash
# Carpeta temporal con SOLO el baseline (--to-migrations espera un directorio de migraciones)
mkdir -p /tmp/baseline-only
cp -r prisma/migrations/0_baseline prisma/migrations/migration_lock.toml /tmp/baseline-only/

# Debe imprimir "-- This is an empty migration." (sin diferencias)
npx prisma migrate diff \
  --from-url "$PROD_DATABASE_URL" \
  --to-migrations /tmp/baseline-only \
  --shadow-database-url "$SHADOW_DATABASE_URL" --script
```

> Ensayado el 2026-11-10 contra una copia simulada (base creada con `db push` de `schema.prod.prisma` + datos legacy con floats): pasos 2 a 7 sin diferencias, migración exacta al centavo, re-ejecución sin duplicados.

`SHADOW_DATABASE_URL` es una base vacía descartable (puede ser la de Docker local). Si aparece SQL, producción divergió de `schema.prod.prisma`: **pará** y revisá la diferencia antes de seguir.

## 3. Marcar el baseline como aplicado

```bash
DATABASE_URL="$PROD_DATABASE_URL" npx prisma migrate resolve --applied 0_baseline
```

Solo registra la fila en `_prisma_migrations`; no ejecuta SQL.

## 4. Aplicar la migración del ledger

```bash
DATABASE_URL="$PROD_DATABASE_URL" npx prisma migrate deploy
DATABASE_URL="$PROD_DATABASE_URL" npx prisma migrate status   # "Database schema is up to date"
```

La migración es **aditiva**: crea 8 tablas, enums, índices y triggers. No altera ni borra `User`, `Gasto`, `Sueldo`, `Note`, `MonthArchive` ni `AnalyticsSnapshot`.

## 5. Desplegar el código

Desplegá la rama. Al arrancar, la app valida la configuración; revisá los logs: `Escuchando en puerto …`.

## 6. Migrar los datos existentes al ledger

Primero en seco (ejecuta todo y hace ROLLBACK):

```bash
NODE_ENV=production DATABASE_URL="$PROD_DATABASE_URL" JWT_SECRET="$JWT_SECRET" \
  npm run ledger:migrate-legacy:prod
```

Revisá por usuario: `saldo ledger` debe coincidir con `app vieja` (salvo diferencias de centavos por floats, que se informan), y `omitidos` lista filas con monto ≤ 0. Si un usuario falla, su transacción se revierte y el script termina con código 1.

Luego aplicar:

```bash
NODE_ENV=production DATABASE_URL="$PROD_DATABASE_URL" JWT_SECRET="$JWT_SECRET" \
  npm run ledger:migrate-legacy:prod -- --apply
```

Es idempotente: re-ejecutarlo no duplica. Desde el paso 5, las altas nuevas por las pantallas viejas ya se registran en el ledger automáticamente, así que el orden 5 → 6 no pierde datos.

## 7. Verificación posterior

```sql
-- Ningún asiento desbalanceado (debe devolver 0 filas)
SELECT "entryId" FROM "Posting" GROUP BY "entryId", currency HAVING sum(amount) <> 0;

-- Cada fila legacy tiene asiento (debe devolver 0, salvo las omitidas por monto ≤ 0)
SELECT count(*) FROM "Gasto" g
WHERE g.monto > 0 AND NOT EXISTS (SELECT 1 FROM "JournalEntry" e WHERE e."legacyGastoId" = g.id);
```

## Volver atrás

| Situación | Acción |
|---|---|
| Falla el paso 4 | `migrate deploy` corre la migración en una transacción; no queda a medias. Revisar el error y reintentar. |
| Problema después del paso 4, antes de usar las pantallas nuevas | Redeploy de la versión anterior del código. Las tablas nuevas no afectan a la app vieja. **Ojo:** la versión anterior ejecuta `db push`, que intentaría borrar las tablas nuevas (y fallaría con `--accept-data-loss=false`, impidiendo el arranque). Antes de volver atrás, cambiar el comando de arranque a solo `node dist/main.js`. |
| Hace falta restaurar | `pg_restore --clean --if-exists -d "$PROD_DATABASE_URL" wallet-<fecha>.dump` |

## Backups recurrentes

El proveedor de base gestionada suele ofrecer backups automáticos; confirmá retención y probá una restauración. Como mínimo, un `pg_dump` diario fuera del proveedor (cron o GitHub Action programada con el secreto en el repositorio) y una prueba de restauración mensual en una base descartable.
