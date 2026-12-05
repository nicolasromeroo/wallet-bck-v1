-- Cuenta de sistema para cambio de moneda (compra/venta de dólares entre cuentas propias).
-- Un asiento de cambio balancea por moneda: USD sale de la cuenta y entra a FX_EXCHANGE(USD);
-- ARS sale de FX_EXCHANGE(ARS) y entra a la cuenta destino.
ALTER TYPE "SystemLedgerCode" ADD VALUE IF NOT EXISTS 'FX_EXCHANGE';
