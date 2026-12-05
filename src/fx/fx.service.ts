import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';

/** Cotización de un tipo de dólar en pesos. */
export interface FxQuote {
  /** oficial · blue · bolsa (MEP) · contadoconliqui · tarjeta · mayorista · cripto */
  casa: string;
  nombre: string;
  /** Lo que te pagan por cada dólar que vendés. */
  compra: number | null;
  /** Lo que pagás por cada dólar que comprás. */
  venta: number | null;
  updatedAt: string;
}

export interface FxRates {
  base: 'USD';
  quote: 'ARS';
  rates: FxQuote[];
  fetchedAt: string;
  /** true si la fuente no respondió y se devuelve la última cotización conocida. */
  stale: boolean;
  source: string;
}

const TTL_MS = 60_000;
const SOURCE = process.env.FX_RATES_URL || 'https://dolarapi.com/v1/dolares';

/**
 * Cotizaciones del dólar en Argentina (oficial, blue, MEP, tarjeta…). Proxy con caché
 * de 60 s para no depender del navegador ni saturar la fuente. No envía datos del usuario.
 */
@Injectable()
export class FxService {
  private readonly logger = new Logger(FxService.name);
  private cache: FxRates | null = null;
  private inflight: Promise<FxRates> | null = null;

  async rates(): Promise<FxRates> {
    if (this.cache && Date.now() - Date.parse(this.cache.fetchedAt) < TTL_MS) {
      return this.cache;
    }
    this.inflight ??= this.fetchRates().finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async fetchRates(): Promise<FxRates> {
    try {
      const res = await fetch(SOURCE, {
        signal: AbortSignal.timeout(6_000),
        headers: { accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = (await res.json()) as {
        casa: string;
        nombre: string;
        compra: number | null;
        venta: number | null;
        fechaActualizacion: string;
      }[];
      const rates = raw
        .filter((r) => r && typeof r.casa === 'string')
        .map((r) => ({
          casa: r.casa,
          nombre: r.nombre,
          compra: Number.isFinite(r.compra) ? Number(r.compra) : null,
          venta: Number.isFinite(r.venta) ? Number(r.venta) : null,
          updatedAt: r.fechaActualizacion,
        }));
      if (rates.length === 0) throw new Error('respuesta vacía');
      this.cache = {
        base: 'USD',
        quote: 'ARS',
        rates,
        fetchedAt: new Date().toISOString(),
        stale: false,
        source: new URL(SOURCE).host,
      };
      return this.cache;
    } catch (err) {
      this.logger.warn(`No se pudo actualizar la cotización: ${String(err)}`);
      if (this.cache) return { ...this.cache, stale: true };
      throw new ServiceUnavailableException(
        'No pudimos obtener la cotización del dólar. Probá de nuevo en un rato.',
      );
    }
  }
}
