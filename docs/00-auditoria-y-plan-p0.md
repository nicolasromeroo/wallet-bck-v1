# Auditoría técnica y plan de migración P0

Fecha: 2026-11-09 · Alcance: `wallet-server` (NestJS) y `wallet-frnt-v1` (React).

## 1. Stack real

| Capa | Tecnología verificada |
|---|---|
| Backend | NestJS 11, TypeScript 5.7, `@nestjs/cqrs`, `@nestjs/event-emitter`, `@nestjs/schedule`, Passport JWT |
| ORM / DB | Prisma **5.22**. Desarrollo: **SQLite** (`prisma/dev.db`, más un segundo `prisma/prisma/dev.db` huérfano). Producción: **PostgreSQL** |
| ML | `@tensorflow/tfjs` (CPU, sin `tfjs-node`), modelos guardados en `models/` |
| Email | Resend (`nestjs-resend`) |
| Frontend | React 19, Vite 8, Tailwind 4, Recharts 2, axios, react-router 7, TypeScript 6 |
| Deploy | Backend en Seenode (escucha en `0.0.0.0`), frontend en Vercel |
| Repos | Dos repos git independientes; no hay monorepo ni CI |

## 2. Modelo de datos actual

```
User ─┬─ Sueldo   (monto Float, tipo String, fecha)
      ├─ Gasto    (monto Float, descripcion, categoria String?, esExtraordinario)
      ├─ Note     (→ Gasto? / Sueldo?)
      └─ MonthArchive (totales Float + gastosJson/sueldosJson como snapshot)
AnalyticsSnapshot (sin FK a User)
```

No existen: cuentas, transferencias, categorías como entidad, partidas de compra, conciliación, auditoría.

**El saldo es una resta global**: `saldo = Σ Sueldo − Σ Gasto` sobre toda la historia del usuario (`get-saldo.handler.ts`). No hay forma de saber dónde está el dinero.

## 3. Hallazgos

Severidad: 🔴 crítico · 🟠 alto · 🟡 medio.

### 3.1 Seguridad

| # | Sev | Hallazgo | Ubicación |
|---|---|---|---|
| S1 | 🔴 | `POST /auth/tokens` **sin autenticación** emite un JWT válido para cualquier `userId` del body → toma de cuenta de cualquier usuario conociendo su id. | `auth/auth.controller.ts` |
| S2 | 🔴 | `PUT /sueldos/actualizar` y `DELETE /sueldos/eliminar` no verifican propiedad: cualquier usuario autenticado modifica/borra ingresos ajenos (IDOR). | `sueldos/sueldos.service.ts` |
| S3 | 🔴 | `PUT /gastos/update/:id` no verifica `userId` (IDOR). El delete sí lo hace. | `update-gasto.handler.ts` |
| S4 | 🟠 | `GET /gastos/resumen-mensual/:userId` usa el `userId` de la URL, no el del token → lee datos de otro usuario. Además usa SQL de PostgreSQL y falla en SQLite. | `gastos.controller.ts` |
| S5 | 🟠 | `POST /resend/test-email` sin guard: cualquiera dispara emails a una dirección fija (abuso / costo). | `resend/resend.controller.ts` |
| S6 | 🟠 | `register` devuelve el usuario **con el hash de la contraseña** y lanza `Error` genérico (500) si el email existe. | `auth.service.ts` |
| S7 | 🟡 | Sin rate limiting en login/registro; política de contraseña mínima (6). Sin refresh tokens (JWT de 7 días en `localStorage`). | — |
| S8 | 🟡 | `GET /gastos/debug-saldo` en producción; `console.log` de montos y userIds en handlers. | varios |
| S9 | 🟡 | Sin validación de variables de entorno al iniciar; Resend arranca con `dummy-key-for-production`. CORS hardcodeado. | `main.ts`, `resend.module.ts` |

### 3.2 Integridad financiera

| # | Sev | Hallazgo |
|---|---|---|
| F1 | 🔴 | Todos los importes son `Float` (REAL / double precision). Errores de redondeo garantizados en sumas largas. |
| F2 | 🔴 | Saldo global único. No hay cuentas; no se pueden modelar transferencias, tarjetas ni efectivo vs. banco. |
| F3 | 🔴 | `GET /analytics/bank-sync` **inserta gastos ficticios en la base real** (mock), y además con un GET. Contamina datos de producción. |
| F4 | 🟠 | Ajustes de saldo se cargan como gastos en "Otros" (el problema que describís): no hay concepto de conciliación. |
| F5 | 🟠 | Crear gasto valida "saldo insuficiente" contra el total histórico y solo para gastos no fijos; el `esExtraordinario` (UI: "fijo") salta la validación. Regla de negocio inconsistente. |
| F6 | 🟠 | `MonthArchive` permite editar `totalGastos/totalSueldos` a mano (PATCH) → los totales archivados dejan de coincidir con los movimientos. |
| F7 | 🟡 | Fechas de mes calculadas con `new Date(anio, mes-1, 1)` en hora local del servidor: en un servidor UTC, los gastos de Argentina (UTC−3) entre las 21:00 y 24:00 del último día caen en el mes siguiente. |
| F8 | 🟡 | Categoría como string libre; no hay entidad ni jerarquía. |
| F9 | 🟡 | Sin idempotencia: un doble click / reintento de red crea gastos duplicados. |
| F10 | 🟡 | `deleteAccount` falla si hay `MonthArchive` (FK sin cascade en el schema SQLite/prod). |

### 3.3 Infraestructura y calidad

| # | Sev | Hallazgo |
|---|---|---|
| I1 | 🔴 | **Producción no usa migraciones**: `start:prod` copia `schema.prod.prisma` sobre `schema.prisma` y ejecuta `prisma db push` en cada arranque. Las migraciones existentes son SQLite. No hay historial reproducible del esquema de producción. |
| I2 | 🟠 | Tres schemas divergentes (`schema.prisma`, `.dev`, `.prod`): `onDelete` y `MonthArchive` difieren. `DESARROLLO.md` describe SQL Server, que no se usa. |
| I3 | 🟠 | `start:dev` usa `set NODE_ENV=...` (sintaxis Windows): en Linux no setea nada. |
| I4 | 🟡 | `PrismaService` se instancia varias veces (providers duplicados en varios módulos) → múltiples pools de conexión. |
| I5 | 🟡 | Tests: solo specs autogenerados (`plus`, `proyeccion` sobre código comentado). Cero tests de lógica financiera. |
| I6 | 🟡 | Módulos muertos: `plus` (stubs), `proyeccion` (comentado). Sin Swagger pese a que la doc lo menciona. Sin Docker ni CI. |

### 3.4 IA (estado real)

- **Asistente**: motor de reglas determinístico en el cliente (`wallet-frnt-v1/src/lib/ai/assistant.ts`). No hay LLM. El propio archivo lo declara.
- **Clasificador**: red densa en tfjs cuya entrada son los *códigos de carácter* de la descripción normalizados (`charCode/255`). Esa representación no captura semántica; no hay métrica de validación separada ni baseline.
- **Forecast / anomalías**: existen servicios tfjs + estadísticos; no hay backtesting ni comparación contra baseline.

Esto se aborda en P3; no se toca en P0.

## 4. Diseño P0

### 4.1 Decisiones

| Decisión | Elección | Motivo |
|---|---|---|
| Base de datos de desarrollo | **PostgreSQL en Docker** (abandonar SQLite) | El ledger necesita `NUMERIC`, transacciones serializables, `SELECT … FOR UPDATE` y constraints que SQLite no ofrece igual. Un único schema elimina el copiado de archivos (I1, I2). |
| Representación monetaria | `Decimal(19,4)` en Prisma/Postgres, aritmética con `Prisma.Decimal` | Exacto, legible en SQL, soporta monedas con distinta precisión. Nunca `number` en el dominio. |
| Modelo contable | **Partida doble simplificada** | Ver 4.2. |
| Migraciones | `prisma migrate` (dev) / `prisma migrate deploy` (prod) | Reproducible. Requiere *baseline* de producción (ver 4.4). |
| Arquitectura | Monolito modular; nuevos módulos `accounts`, `ledger`, `categories`, `transactions`, `reconciliation` | Sin microservicios. |

### 4.2 Modelo de ledger

```
Account (lo que ve el usuario)         LedgerAccount (lo que usa la contabilidad)
  Efectivo        ─────── ASSET          ASSET     ← cuentas de dinero
  Brubank         ─────── ASSET          LIABILITY ← tarjetas de crédito
  Visa Brubank    ─────── LIABILITY      INCOME    ← por categoría de ingreso
                                         EXPENSE   ← por categoría de gasto
                                         EQUITY    ← saldo inicial, ajustes de conciliación

JournalEntry (un hecho económico: compra, ingreso, transferencia, ajuste)
  └─ Posting[]  (línea: cuenta, importe con signo, categoría opcional)
     Invariante: Σ postings.amount = 0 por entry (por moneda)
```

Cada operación del usuario se traduce así:

| Operación | Postings |
|---|---|
| Gasto $25.000 desde Efectivo, split Almacén 12k / Comida 8k / Limpieza 5k | Efectivo −25.000 · Gasto:Almacén +12.000 · Gasto:Comida +8.000 · Gasto:Limpieza +5.000 |
| Ingreso sueldo $500.000 a Brubank | Brubank +500.000 · Ingreso:Sueldo −500.000 |
| Transferencia Efectivo → Brubank $50.000 | Efectivo −50.000 · Brubank +50.000 (sin ingreso ni gasto) |
| Conciliación: sistema 150.000, real 138.000 | Cuenta −12.000 · Equity:Ajustes de conciliación +12.000 |
| Compra con tarjeta $10.000 | Tarjeta (pasivo) −10.000 · Gasto:X +10.000 |
| Pago de tarjeta $10.000 desde Brubank | Brubank −10.000 · Tarjeta +10.000 (no es gasto) |
| Compra sin desglose conocido | Cuenta −X · Gasto:**Sin clasificar** +X (categoría pendiente explícita, no "Otros") |

Reglas:
- **Saldo de cuenta = Σ postings** de su ledger account. No hay campo mutable de saldo como fuente de verdad (se puede cachear y verificar).
- Los postings son **inmutables**. Editar una compra = anular el entry (entry de reverso enlazado) y crear uno nuevo, todo en una transacción. Queda auditado.
- **Idempotencia**: cada escritura acepta `Idempotency-Key`; `JournalEntry.idempotencyKey` es único por usuario.
- **Concurrencia**: escritura en transacción con bloqueo de las cuentas afectadas (`FOR UPDATE`); conciliación usa el saldo leído dentro de la misma transacción.
- Reportes de consumo leen solo postings de cuentas `EXPENSE`; los ajustes de conciliación van a `EQUITY` y aparecen en su propio informe.

### 4.3 Nuevas tablas (resumen)

`FinancialAccount`, `LedgerAccount`, `Category`, `JournalEntry`, `Posting`, `Reconciliation`, `AuditLog`. Esquema completo en la migración correspondiente.

### 4.4 Migración de datos existentes (no destructiva)

1. Se crean las tablas nuevas; **`Gasto` y `Sueldo` no se borran ni se alteran**.
2. Por cada usuario se crea una cuenta **"Cuenta principal"** (tipo efectivo, ARS) — ver decisión pendiente abajo.
3. Cada `Sueldo` → entry de ingreso a esa cuenta; cada `Gasto` → entry de gasto con su categoría (si no tiene, *Sin clasificar*). Se guarda `legacyGastoId` / `legacySueldoId` para trazabilidad y para que el script sea re-ejecutable sin duplicar.
4. Verificación automática: por usuario, `saldo ledger == Σ Sueldo − Σ Gasto` del modelo viejo (tolerancia 0 tras redondear a 2 decimales). Si no cuadra, la migración se aborta y no se commitea.
5. Las rutas viejas (`/gastos`, `/sueldos`) se mantienen funcionando escribiendo también en el ledger durante la transición, para no romper el frontend actual.

**Producción**: antes del primer `migrate deploy` hay que (a) hacer backup (`pg_dump`), (b) generar la migración inicial que represente el estado actual de prod y marcarla como aplicada con `prisma migrate resolve --applied`, (c) recién ahí aplicar las nuevas. Esto **no lo ejecuto yo** contra producción; queda documentado como runbook.

### 4.5 Orden de implementación P0

1. Hotfix de seguridad S1–S6 + eliminar mock F3 (sin cambios de schema).
2. Entorno: Postgres en Docker, schema único, validación de env, scripts Linux, `.env.example`.
3. Schema ledger + migración + seed de categorías.
4. `LedgerService` (núcleo) + tests de invariantes.
5. Cuentas y transferencias.
6. Compras multicategoría (split, edición por reverso, plantillas, "sin clasificar").
7. Conciliación (ajuste, historial, reverso, informe de diferencias).
8. Script de migración de datos legacy + verificación.
9. Adaptación de endpoints legacy y frontend mínimo (selector de cuenta, formulario split, pantalla de conciliación).
10. Tests e2e contra Postgres real.

### 4.6 Invariantes que se testearán

- Todo `JournalEntry` suma 0.
- Transferencia interna: patrimonio neto antes == después.
- Compra dividida: Σ partidas == total y la cuenta se debita una sola vez.
- Conciliación: saldo de la cuenta == saldo observado; Σ gastos de consumo sin cambios.
- Editar una compra no cambia el número de compras activas ni duplica el débito.
- Reintento con la misma `Idempotency-Key` no crea un segundo entry.
- Un usuario nunca lee ni escribe cuentas/entries de otro.
- Migración legacy: saldo ledger == saldo legacy por usuario.

---

## 5. Resultado de P0 (2026-11-10)

Rama `feat/p0-ledger` en ambos repos, sin commits: los cambios están en el working tree para revisión.

### 5.1 Estado de los hallazgos

| # | Estado | Cómo |
|---|---|---|
| S1 | ✅ | `POST /auth/tokens` eliminado. Test e2e verifica 404. |
| S2, S3 | ✅ | Verificación de propiedad en update/delete de sueldos y update de gastos (404 idéntico para ajeno/inexistente). DTOs validados. |
| S4 | ✅ | `/gastos/resumen-mensual` usa el usuario del token. |
| S5 | ✅ | `test-email` con JWT y deshabilitado en producción. |
| S6 | ✅ | `register` sin hash, 409 si el email existe, bcrypt 12 rondas. |
| S7 | ◐ | Rate limiting global (300/min) y en login (10/min) y registro (5/min). Refresh tokens y cookies httpOnly quedan para P4. |
| S8 | ✅ | `debug-saldo` eliminado; logs de montos removidos. |
| S9 | ✅ | Validación de entorno al arrancar (`src/config/env.validation.ts`); CORS por `CORS_ORIGINS`. |
| F1 | ◐ | Todo el ledger en `NUMERIC(19,4)`/`Decimal`. Las tablas legacy siguen en float (no se tocan; se redondean al migrar). |
| F2 | ✅ | Cuentas independientes + ledger de partida doble. |
| F3 | ✅ | Mock de `bank-sync` eliminado (insertaba gastos falsos en la base real). |
| F4 | ✅ | Módulo de conciliación con ajuste separado del consumo. |
| F5 | — | Regla legacy de "saldo insuficiente" sin cambios en las rutas viejas; el ledger no bloquea (los ajustes reales se ven en conciliación). |
| F6 | — | `MonthArchive` sin cambios (P1: reemplazar por reportes calculados desde el ledger). |
| F7 | ◐ | Formularios nuevos usan fecha local; falta preferencia de zona horaria por usuario para reportes (P1). |
| F8 | ✅ | `Category` como entidad con subcategorías. |
| F9 | ✅ | `Idempotency-Key` en transferencias, compras e ingresos. |
| F10 | ✅ | `deleteAccount`/`resetData` borran también ledger y `MonthArchive`. |
| I1, I2, I3 | ✅ | Schema único, migraciones versionadas con baseline de producción, scripts Linux. |
| I5 | ◐ | Tests de invariantes nuevos; los módulos legacy siguen sin tests. |
| I6 | ✅ | Módulos muertos `plus`/`proyeccion` eliminados; Swagger en `/docs`; Docker y CI. |

### 5.2 Verificaciones ejecutadas

| Verificación | Resultado |
|---|---|
| `npm run typecheck` (backend y frontend) | Sin errores |
| `npm test` backend — `allocateSplit` | 11/11 |
| `npm run test:e2e` — invariantes contra PostgreSQL 16 | 21/21. Tras corregir el arnés de tests (ECONNRESET por puertos efímeros de supertest), 5 corridas completas sin fallos, incluidas las de concurrencia |
| `npm test` frontend — centavos y vista previa del split | 23/23 |
| `npm run lint:core` (núcleo financiero) | Sin errores |
| `npm run lint` backend completo | 207 problemas, **todos en módulos legacy** (ninguno en código nuevo) |
| `npm run build` backend y frontend | OK |
| Migraciones vs. schema (`prisma migrate diff`) | Sin drift |
| Ensayo del runbook en base simulada de producción | Baseline sin diferencias; migración exacta al centavo; idempotente; legacy intacto |
| Imagen Docker | Arranca como usuario no-root, healthcheck `healthy`, rechaza config inválida, Swagger oculto en prod |
| Flujo de UI en Chrome (crear cuentas → transferir → compra dividida → conciliar) | OK, sin errores de consola, sin overflow horizontal a 390 px |

Las pruebas encontraron y se corrigieron: orden de movimientos cuando una compra de "hoy" quedaba a mediodía (antes del saldo inicial); fecha por defecto en UTC (proponía mañana después de las 21 h); creación de una cuenta vacía al migrar usuarios sin datos; reposteo de un movimiento migrado y luego anulado.

### 5.3 Criterios de aceptación P0

- [x] Transferir $50.000 de Efectivo ($200.000) a Brubank deja 150.000 / +50.000 y el patrimonio igual; no aparece como ingreso ni gasto.
- [x] Una compra de $25.000 repartida en 3 categorías debita la cuenta una vez y el reporte muestra 12.000 / 8.000 / 5.000.
- [x] Editar una compra no duplica el débito ni el consumo.
- [x] Una compra sin desglose queda "Sin clasificar" y marcada para revisar.
- [x] Conciliar 150.000 → 138.000 deja el saldo en 138.000, crea un `RECONCILIATION_ADJUSTMENT` de −12.000 que no aparece en consumo, figura en el informe de diferencias y se puede revertir.
- [x] Consumo con tarjeta + pago de tarjeta = un solo gasto.
- [x] Reintentos con la misma `Idempotency-Key` (incluso concurrentes) no duplican.
- [x] Un usuario no puede leer ni mover datos de otro.
- [x] La base rechaza asientos desbalanceados y modificaciones de movimientos aunque se saltee la API.
- [x] Los datos existentes migran al centavo sin modificar las tablas legacy.

### 5.4 Pendiente y riesgos

- **Producción no fue tocada.** Desplegar requiere seguir [02-runbook-produccion.md](02-runbook-produccion.md). Dos cambios de comportamiento a tener en cuenta antes: `JWT_SECRET` debe tener ≥ 32 caracteres o la app no arranca, y `start:prod` ya no ejecuta `db push`.
- Las pantallas viejas (Gastos, Ingresos, Dashboard, Analytics, Copilot) siguen leyendo `Gasto`/`Sueldo`. Lo que se registre en las pantallas nuevas no aparece en ellas. Unificarlas sobre el ledger es el primer ítem de P1/P2.
- Transferencias multimoneda, preferencia de zona horaria y UI de plantillas: P1.
- Imagen Docker de 1,13 GB: `@nestjs/cli` y `prisma` están en `dependencies` y `@tensorflow/tfjs` es pesado. Mover dependencias de build a `devDependencies` en P4.
- No hay `git commit`: los cambios quedan para tu revisión en la rama `feat/p0-ledger`.
