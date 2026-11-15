# Núcleo financiero: cuentas y ledger de partida doble

Este documento describe el modelo implementado en P0. Para la auditoría que lo motivó, ver [00-auditoria-y-plan-p0.md](00-auditoria-y-plan-p0.md). Para desplegarlo, ver [02-runbook-produccion.md](02-runbook-produccion.md).

## 1. Idea central

El saldo ya no es una resta global (`Σ sueldos − Σ gastos`). Cada operación del usuario se registra como un **asiento** (`JournalEntry`) con dos o más **movimientos** (`Posting`) que suman exactamente cero. El saldo de una cuenta es la suma de sus movimientos.

```mermaid
erDiagram
  User ||--o{ FinancialAccount : tiene
  User ||--o{ LedgerAccount : tiene
  User ||--o{ Category : tiene
  User ||--o{ JournalEntry : registra
  FinancialAccount ||--|| LedgerAccount : "se contabiliza en"
  JournalEntry ||--|{ Posting : "≥ 2, Σ = 0"
  Posting }o--|| LedgerAccount : afecta
  Posting }o--o| Category : "clasifica (gastos/ingresos)"
  JournalEntry |o--o| JournalEntry : "reverso de / edición de"
  Reconciliation ||--o| JournalEntry : "ajuste"
  FinancialAccount ||--o{ Reconciliation : concilia
```

| Entidad | Para qué |
|---|---|
| `FinancialAccount` | Lo que ve el usuario: Efectivo, Brubank, Mercado Pago, Visa. Tipo, moneda, institución, color, activa/inactiva. |
| `LedgerAccount` | Cuenta contable. Una por cada `FinancialAccount` (ASSET o LIABILITY) y cuatro de sistema por usuario y moneda: `EXPENSES`, `INCOME`, `OPENING_BALANCE`, `RECONCILIATION`. |
| `Category` | Categorías de gasto/ingreso del usuario, con subcategorías (`parentId`). Las por defecto usan los mismos `slug` que el frontend y el modelo de ML. |
| `JournalEntry` | Un hecho económico. `date` es la fecha económica (la del ticket); `createdAt` la de registro. |
| `Posting` | Una línea del asiento. `amount` con signo: positivo = débito, negativo = crédito. **Inmutable.** |
| `Reconciliation` | Saldo calculado vs. observado y, si difieren, su asiento de ajuste. |
| `PurchaseTemplate` | Compras frecuentes con su reparto por categoría. |
| `AuditLog` | Antes/después de cada escritura, en la misma transacción. |

Importes: `NUMERIC(19,4)` en PostgreSQL, `Prisma.Decimal` en el código, string con 2 decimales en la API (`"25000.50"`). Ningún importe del dominio pasa por `number`.

## 2. Cómo se registra cada operación

Convención: ASSET y EXPENSE suben con débitos (+); LIABILITY, INCOME y EQUITY suben con créditos (−).

| Operación | Movimientos | Efecto |
|---|---|---|
| Saldo inicial de Efectivo $200.000 | Efectivo +200.000 · Equity:Saldo inicial −200.000 | Patrimonio +200.000; no es ingreso |
| Sueldo $850.000 en Brubank | Brubank +850.000 · Ingresos(Sueldo) −850.000 | Ingreso del período |
| Transferencia Efectivo → Brubank $50.000 | Efectivo −50.000 · Brubank +50.000 | Patrimonio sin cambios; no es ingreso ni gasto |
| Transferencia con comisión $2,50 | Origen −50.002,50 · Destino +50.000 · Gastos(Comisiones) +2,50 | Solo la comisión es gasto |
| Compra $25.000 dividida: Almacén 12.000 / Comida 8.000 / Limpieza 5.000 | Efectivo −25.000 · Gastos(Almacén) +12.000 · Gastos(Comida) +8.000 · Gastos(Limpieza) +5.000 | La cuenta se debita **una** vez |
| Compra sin desglose | Cuenta −X · Gastos(**Sin clasificar**) +X, `needsReview = true` | No se inventa categoría |
| Compra con tarjeta $10.000 | Visa −10.000 (deuda sube) · Gastos(…) +10.000 | Gasto en la fecha del consumo |
| Pago de la tarjeta | Brubank −10.000 · Visa +10.000 | Transferencia: **no** es un segundo gasto |
| Conciliación: app 150.000, real 138.000 | Efectivo −12.000 · Equity:Ajustes de conciliación +12.000 | Cambia el saldo; no aparece en consumo |

### Edición y anulación

Los movimientos nunca se modifican. Editar una compra, en una sola transacción:

```mermaid
sequenceDiagram
  participant U as Usuario
  participant S as TransactionsService
  participant L as LedgerService
  participant DB as PostgreSQL
  U->>S: PUT /transactions/expenses/:id
  S->>L: reverseEntry(id)
  L->>DB: UPDATE JournalEntry SET voidedAt WHERE voidedAt IS NULL
  Note over L,DB: si otra request ya la anuló → 409
  L->>DB: INSERT REVERSAL (mismos postings con signo invertido, misma fecha)
  S->>L: postEntry(nueva versión, supersedesId = id)
  L->>DB: SELECT … FOR UPDATE (cuentas afectadas)
  L->>DB: INSERT JournalEntry + Postings
  S->>DB: INSERT AuditLog
  DB-->>DB: COMMIT → trigger verifica Σ = 0 por asiento
```

El reverso lleva la **misma fecha económica** que el original, así los reportes del mes original quedan corregidos. Las listas ocultan los reversos y muestran el original como anulado.

## 3. Garantías

| Garantía | Dónde se impone |
|---|---|
| Cada asiento tiene ≥ 2 movimientos y suma 0 por moneda | Servicio + `CONSTRAINT TRIGGER … DEFERRABLE INITIALLY DEFERRED` (se verifica al COMMIT) |
| Movimientos inmutables | Trigger `BEFORE UPDATE ON "Posting"` |
| Moneda del movimiento = moneda de la cuenta | Trigger `BEFORE INSERT ON "Posting"` |
| Ningún movimiento vale 0 | `CHECK (amount <> 0)` |
| `difference = observed − computed` en conciliaciones | `CHECK` |
| Una cuenta contable es de sistema **o** de una cuenta financiera | `CHECK` |
| Un usuario solo usa sus cuentas y categorías | `LedgerService.postEntry` valida pertenencia; respuestas 404 idénticas para "no existe" y "es de otro" |
| Sin carreras en saldos | `SELECT … FOR UPDATE` de las cuentas afectadas, en orden de id (evita deadlocks); reintento ante P2034 |
| Sin duplicados por reintentos | Header `Idempotency-Key` → `UNIQUE (userId, idempotencyKey)`; ante carrera se devuelve el ganador |
| Una fila legacy, un asiento vigente | Índice único parcial `WHERE voidedAt IS NULL` |

Todas están cubiertas por `test/ledger.e2e-spec.ts` contra PostgreSQL real, incluidas pruebas que insertan directamente en la base saltándose el servicio.

## 4. Compras multicategoría

Cada línea define exactamente uno de: `amount`, `percentage` o `remainder: true` (como máximo una). Reglas (`src/ledger/split.ts`, espejado en `wallet-frnt-v1/src/lib/split.ts` para la vista previa):

- Los porcentajes se convierten a centavos con el **método del mayor resto**: 3 × 33,3333 % de $100 = 33,33 + 33,33 + 33,34.
- La línea `remainder` recibe `total − Σ resto`, y debe quedar > 0.
- Sin `remainder`, `Σ líneas` debe ser exactamente el total; si no, 400 con `assigned` y `pending`.

## 5. Conciliación

1. `GET /reconciliations/preview?accountId&observedBalance` — sin efectos: saldo calculado, diferencia, movimientos desde la última conciliación y posibles duplicados (mismo total, ≤ 3 días).
2. `POST /reconciliations` — bloquea la cuenta, lee el saldo **dentro** de la transacción y, si difiere, crea el ajuste. Repetirla con el mismo saldo da `BALANCED` (idempotente por naturaleza).
3. `POST /reconciliations/:id/reverse` — contrapartida auditable; estado `REVERSED`.
4. `GET /reconciliations/report/unexplained?from&to` — ajustes por cuenta; `recurringAlert` si hay ≥ 3 ajustes en 90 días.

En tarjetas, el usuario ingresa la **deuda** real (positiva); la API traduce a la convención contable.

## 6. Convivencia con el modelo legacy

```mermaid
flowchart LR
  A[Pantallas viejas<br>/gastos /sueldos] -->|misma transacción| B[(Gasto / Sueldo)]
  A -->|LegacyBridgeService| C[(Ledger<br>Cuenta principal)]
  D[Pantallas nuevas<br>/cuentas /conciliacion] --> C
  E[Script migrate-legacy] -->|idempotente, verificado| C
  B -.lectura histórica.-> E
```

- Las rutas legacy siguen funcionando. Cada alta/edición/baja de `Gasto` o `Sueldo` (incluido el import CSV) escribe también el asiento en la "Cuenta principal", en la misma transacción.
- `Gasto` y `Sueldo` no se borran ni se modifican por la migración.
- La sincronización es en un solo sentido (legacy → ledger). Un movimiento editado desde las pantallas nuevas no actualiza la fila `Gasto` vieja; las pantallas viejas quedan como vista histórica hasta que P2 las reemplace.
- Montos legacy en float se redondean a centavos (half-up). La verificación compara centavo por centavo contra `Σ redondeo(sueldos) − Σ redondeo(gastos)`.
- Filas legacy con monto ≤ 0 se informan como omitidas, no se migran.

## 7. API

Todas requieren `Authorization: Bearer`. Swagger en `/docs` (fuera de producción).

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/accounts` | Cuentas con saldo (`?includeInactive=true`) |
| GET | `/accounts/summary` | Patrimonio por moneda: activos, pasivos, neto, por tipo |
| POST | `/accounts` | Alta con saldo inicial (en tarjetas: deuda) |
| PATCH | `/accounts/:id` | Nombre, color, institución, activa |
| GET | `/accounts/:id/movements` | Movimientos con saldo posterior (`?before&limit`) |
| POST | `/transfers` | Transferencia interna (+ comisión opcional). `Idempotency-Key` |
| GET | `/transactions` | Filtros: `from,to,accountId,categoryId,type,needsReview,includeVoided,limit,cursor` |
| POST | `/transactions/expenses` | Compra, dividida o sin desglose. `Idempotency-Key` |
| PUT | `/transactions/expenses/:id` | Edición (reverso + nuevo asiento) |
| POST / PUT | `/transactions/incomes[/:id]` | Ingresos |
| DELETE | `/transactions/:id` | Anulación (contrapartida, no borra) |
| GET / POST / DELETE | `/transactions/templates[/:id]` | Plantillas de compras frecuentes |
| GET / POST | `/categories` | Categorías y subcategorías |
| GET | `/reports/spending-by-category?from&to` | Consumo (excluye transferencias, saldos iniciales y ajustes) |
| GET / POST | `/reconciliations`, `/reconciliations/preview`, `/reconciliations/:id/reverse`, `/reconciliations/report/unexplained` | Conciliación |

## 8. Límites conocidos (P0)

- Transferencias entre monedas distintas: rechazadas (requiere tipo de cambio; P1).
- Reportes por período usan fechas UTC en los filtros `from/to`; el cliente debe enviar los límites del día en su zona horaria. Falta una preferencia de zona horaria por usuario.
- Saldos se calculan con `SUM` indexado en cada lectura. Para volúmenes personales es suficiente; si crece, agregar saldos cacheados verificados contra el ledger.
- Plantillas: CRUD por API; la UI para usarlas queda para P1.
