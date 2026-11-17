# Runbook: desplegar en producción (Seenode + Vercel) y en Docker

Índice:
- **A. Seenode + Vercel** (despliegue actual, al hacer push a `master`).
- **B. Docker en tu propia máquina** (sección al final), con acceso desde el celular en casa o desde afuera.

## Cómo se actualiza la base al desplegar

Antes, `start:prod` copiaba `schema.prod.prisma` y ejecutaba `prisma db push` en cada arranque, y la base no tenía historial de migraciones. Ahora:

- Hay un único `schema.prisma` y migraciones versionadas: `0_baseline` (el esquema que ya tenía producción), `…_ledger_core` y `…_ai_observability`. Todas las posteriores al baseline **solo crean tablas nuevas**: no alteran ni borran `User`, `Gasto`, `Sueldo`, `Note`, `MonthArchive` ni `AnalyticsSnapshot`.
- `npm run start:prod` ejecuta primero [`scripts/release.sh`](../scripts/release.sh) y después arranca la API:
  1. `prisma migrate deploy`. Si la base es la vieja (sin historial, error `P3005`), registra `0_baseline` como aplicado, que solo inserta una fila en `_prisma_migrations`, y vuelve a aplicar.
  2. Pasa gastos e ingresos de la app vieja a cuentas (`migrate-legacy-to-ledger --apply`). Es idempotente y transaccional por usuario; si un usuario falla, queda sin cambios y la API arranca igual. Se desactiva con `SKIP_LEGACY_MIGRATION=true`.
- Ensayado el 2026-11-16 contra una base con el esquema viejo y datos: primera corrida registra baseline + 2 migraciones y migra al centavo; segunda corrida no hace nada ni duplica.

## A. Seenode (backend) + Vercel (frontend)

### Antes del primer push

| Verificación | Por qué |
|---|---|
| `JWT_SECRET` en Seenode tiene **≥ 32 caracteres** | La app valida la configuración al arrancar y **no inicia** si es más corto. Generar: `openssl rand -hex 32`. Al cambiarlo hay que volver a iniciar sesión. |
| `DATABASE_URL` empieza con `postgresql://` | Validado al arrancar. |
| `CORS_ORIGINS` (opcional) | Si no se define, se usan localhost y `wallet-frnt-v1.vercel.app`. |
| Comando de arranque | `npm run start:prod` (aplica migraciones y arranca). |
| Comando de build | `npm ci && npm run build` (el `postinstall` de Prisma genera el cliente). |
| Vercel: `VITE_API_URL` | La URL pública del backend en Seenode. |
| Backup | Recomendado aunque las migraciones sean aditivas: paso 1. |

### Verificar el despliegue

En los logs de Seenode tienen que aparecer `[release] Listo.`, una línea `[migrate-legacy] … · OK` por usuario y `Escuchando en puerto …`. Después, en la web: Inicio muestra tus saldos y Cuentas muestra "Cuenta principal" con tus movimientos viejos.

### Procedimiento manual (opcional, más controlado)

Si preferís hacer cada paso a mano antes del push (por ejemplo, comparar el esquema antes de tocar nada), seguí los pasos 1 a 7. Si ya los corriste, el arranque automático no hace nada nuevo.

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
| Problema después de desplegar | Redeploy de la versión anterior del código. Las tablas nuevas no afectan a la app vieja. **Ojo:** la versión anterior ejecuta `db push`, que intentaría borrar las tablas nuevas (y fallaría con `--accept-data-loss=false`, impidiendo el arranque). Antes de volver atrás, cambiar el comando de arranque a solo `node dist/main.js`. |
| Hace falta restaurar | `pg_restore --clean --if-exists -d "$PROD_DATABASE_URL" wallet-<fecha>.dump` |

## Backups recurrentes

El proveedor de base gestionada suele ofrecer backups automáticos; confirmá retención y probá una restauración. Como mínimo, un `pg_dump` diario fuera del proveedor (cron o GitHub Action programada con el secreto en el repositorio) y una prueba de restauración mensual en una base descartable.

---

## B. Docker en tu propia máquina

Levanta todo en tu PC (o en una Raspberry Pi / VPS): base de datos, API, web y backups diarios. Archivos: [`docker-compose.selfhost.yml`](../docker-compose.selfhost.yml), [`Dockerfile`](../Dockerfile) del backend y `Dockerfile` + `nginx.conf` del frontend.

```
navegador ──► web (nginx, puerto 8080) ──► /       → frontend compilado
                                        └─► /api/* → api (NestJS, 3000) ──► db (PostgreSQL)
backup ──► pg_dump diario de db en ./backups (últimos 14)
```

La web y la API comparten el mismo origen (`/api`), así que no hace falta configurar URLs ni CORS. La base no publica puertos: solo la ve la API.

### Requisitos

- Docker con Compose v2 (`docker compose version`).
- Los dos repos clonados uno al lado del otro:
  ```
  WALLET/
  ├── wallet-server/
  └── wallet-frnt-v1/
  ```

### 1. Configurar

```bash
cd wallet-server
cp .env.docker.example .env.docker
# Completá POSTGRES_PASSWORD y JWT_SECRET. Para generarlos:
openssl rand -hex 24   # POSTGRES_PASSWORD
openssl rand -hex 32   # JWT_SECRET
chmod 600 .env.docker
```

`.env.docker` no se sube a git. Si querés la IA, poné `AI_API_KEY`.

### 2. Levantar

```bash
docker compose -f docker-compose.selfhost.yml --env-file .env.docker up -d --build
docker compose -f docker-compose.selfhost.yml ps        # api y web deben decir "healthy"/"running"
docker compose -f docker-compose.selfhost.yml logs api  # debe terminar con "[release] Listo." y "Escuchando en puerto 3000"
```

Abrí **http://localhost:8080** y creá tu usuario. La primera vez tarda unos minutos en compilar las imágenes.

### 3. (Opcional) Traer datos existentes

**Desde tu base de desarrollo** (contenedor `wallet-db`):

```bash
docker exec wallet-db pg_dump -U wallet -d wallet_dev --format=custom --no-owner > /tmp/wallet-dev.dump
docker compose -f docker-compose.selfhost.yml stop api
docker compose -f docker-compose.selfhost.yml exec -T db \
  pg_restore -U wallet -d wallet --clean --if-exists --no-owner < /tmp/wallet-dev.dump
docker compose -f docker-compose.selfhost.yml start api
```

**Desde producción (Seenode)**: igual, pero el dump sale de `pg_dump "$PROD_DATABASE_URL" …`. Al arrancar, la API completa las migraciones que falten.

> `--clean` reemplaza lo que haya en la base del stack. Hacelo antes de empezar a cargar datos ahí.

### 4. Actualizar a una versión nueva

```bash
git -C ../wallet-frnt-v1 pull && git pull
docker compose -f docker-compose.selfhost.yml --env-file .env.docker up -d --build
```

Las migraciones nuevas se aplican solas al arrancar la API.

### 5. Usarla desde el celular

**En tu casa (mismo Wi-Fi):** buscá la IP de la PC con `hostname -I` (por ejemplo `192.168.1.50`) y abrí `http://192.168.1.50:8080`. Si no carga, permití el puerto: `sudo ufw allow 8080/tcp`.

**Desde afuera — Tailscale (recomendado):**

1. Instalá Tailscale en la PC: `curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up`.
2. Instalá la app de Tailscale en el celular e iniciá sesión con la misma cuenta.
3. Desde cualquier red, abrí `http://<nombre-de-la-pc>:8080` (el nombre figura en la app de Tailscale).
4. Para HTTPS (permite "Agregar a pantalla de inicio"): `sudo tailscale serve --bg 8080` y usá la URL `https://<nombre-de-la-pc>.<tu-tailnet>.ts.net`. Agregá esa URL a `PUBLIC_URL` en `.env.docker` y volvé a ejecutar `up -d`.

Así la app **no queda expuesta a internet**: solo entran tus dispositivos. No abras puertos en el router.

Alternativa si necesitás un link público: Cloudflare Tunnel con tu dominio, protegido con Cloudflare Access para que solo entres vos.

### 6. Backups y restauración

- El servicio `backup` guarda un `pg_dump` por día en `wallet-server/backups/` y conserva los últimos 14. Copialos a otro disco o a la nube cada tanto.
- Backup manual: `docker compose -f docker-compose.selfhost.yml exec -T db pg_dump -U wallet -d wallet --format=custom > wallet-manual.dump`
- Restaurar:
  ```bash
  docker compose -f docker-compose.selfhost.yml stop api
  docker compose -f docker-compose.selfhost.yml exec -T db \
    pg_restore -U wallet -d wallet --clean --if-exists --no-owner < backups/wallet-AAAA-MM-DD-HHMM.dump
  docker compose -f docker-compose.selfhost.yml start api
  ```

### 7. Comandos útiles

| Qué | Comando |
|---|---|
| Ver estado | `docker compose -f docker-compose.selfhost.yml ps` |
| Logs en vivo | `docker compose -f docker-compose.selfhost.yml logs -f api` |
| Apagar (conserva datos) | `docker compose -f docker-compose.selfhost.yml down` |
| Borrar todo, **datos incluidos** | `docker compose -f docker-compose.selfhost.yml down -v` |

Los contenedores tienen `restart: unless-stopped`: vuelven solos al reiniciar la PC si Docker arranca con el sistema (`sudo systemctl enable docker`).
