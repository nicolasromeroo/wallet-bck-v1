# Desarrollo local

Backend NestJS + PostgreSQL. Frontend en `../wallet-frnt-v1`.

Requisitos: Node 22+, Docker con Compose.

## Primera vez

```bash
cp .env.example .env.development     # y generá un JWT_SECRET: openssl rand -base64 48
cp .env.example .env.test            # cambiá wallet_dev → wallet_test y NODE_ENV=test
npm ci
npm run db:up                        # PostgreSQL 16 en localhost:5433 (wallet_dev + wallet_test)
npx dotenv -e .env.development -- prisma migrate deploy
npm run seed                         # opcional: demo@wallet.dev / demo1234
npm run start:dev                    # http://localhost:3000 · Swagger en /docs
```

Frontend:

```bash
cd ../wallet-frnt-v1
cp .env.example .env.local           # VITE_API_URL=http://localhost:3000
npm ci && npm run dev                # http://localhost:5173
```

## Scripts del backend

| Script | Qué hace |
|---|---|
| `start:dev` | Servidor con hot reload |
| `build` / `start:prod` | Compilar / ejecutar `dist/main.js` (no toca el esquema) |
| `db:up` / `db:down` | Levantar / detener PostgreSQL en Docker (los datos persisten en un volumen) |
| `prisma:migrate:dev` | Crear y aplicar una migración nueva en desarrollo |
| `prisma:migrate:deploy` | Aplicar migraciones pendientes (CI y producción) |
| `prisma:migrate:status` | Estado de migraciones de la base de `DATABASE_URL` |
| `seed` | Datos ficticios (se niega a correr en producción) |
| `ledger:migrate-legacy` | Migrar Gasto/Sueldo al ledger. Dry-run por defecto; `-- --apply` para aplicar |
| `typecheck` | `tsc --noEmit` |
| `lint:core` | ESLint estricto sobre el núcleo financiero (bloqueante en CI) |
| `lint` | ESLint sobre todo (hay deuda legacy; informativo en CI) |
| `test` | Tests unitarios |
| `test:e2e` | Invariantes financieras contra PostgreSQL real (`wallet_test`) |

## Cambiar el esquema

1. Editá `prisma/schema.prisma`.
2. `npm run prisma:migrate:dev -- --name descripcion_corta`
3. Revisá el SQL generado en `prisma/migrations/…/migration.sql` antes de commitear. Nada de `DROP` sobre datos existentes sin plan de migración.
4. El CI verifica que las migraciones apliquen sobre base vacía y que no haya drift con el schema.

Hay un único `schema.prisma` para todos los entornos. Los archivos SQLite (`prisma/dev.db`) y `prisma/legacy-sqlite-migrations/` son del setup anterior y ya no se usan.

## Documentación

- [docs/00-auditoria-y-plan-p0.md](docs/00-auditoria-y-plan-p0.md) — auditoría, decisiones y resultado de P0
- [docs/01-ledger.md](docs/01-ledger.md) — modelo contable, garantías y API
- [docs/02-runbook-produccion.md](docs/02-runbook-produccion.md) — cómo desplegar P0 en producción
