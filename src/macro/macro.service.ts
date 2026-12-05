import { Injectable, Logger, OnModuleInit } from '@nestjs/common';

/**
 * Datos macro públicos de Argentina para expresar el gasto en términos reales:
 * - inflación mensual (IPC INDEC, % mensual);
 * - dólar MEP (bolsa) diario.
 * Fuente: ArgentinaDatos (sin autenticación). No se envía ningún dato del usuario.
 * Caché de 12 h; si la fuente falla se usa lo último conocido, y si nunca hubo
 * datos el análisis sigue funcionando en pesos nominales (available = false).
 */
const BASE = process.env.MACRO_DATA_URL || 'https://api.argentinadatos.com/v1';
const TTL_MS = 12 * 60 * 60 * 1000;
/** Solo se guardan los últimos años: alcanza para cualquier análisis de la app. */
const KEEP_FROM = '2022-01-01';

export interface MacroData {
  available: boolean;
  /** YYYY-MM → inflación mensual en % (ej. 2.2). */
  inflation: Map<string, number>;
  /** YYYY-MM → promedio del dólar MEP (venta) en el mes. */
  usdMep: Map<string, number>;
  lastInflationMonth: string | null;
  fetchedAt: string | null;
  stale: boolean;
  source: string;
}

@Injectable()
export class MacroService implements OnModuleInit {
  private readonly logger = new Logger(MacroService.name);
  private cache: MacroData | null = null;
  private inflight: Promise<MacroData> | null = null;

  /** Precarga al arrancar (sin bloquear): el primer análisis no espera la descarga. */
  onModuleInit() {
    void this.data();
  }

  async data(): Promise<MacroData> {
    if (
      this.cache?.fetchedAt &&
      Date.now() - Date.parse(this.cache.fetchedAt) < TTL_MS
    )
      return this.cache;
    this.inflight ??= this.fetch().finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async getJson<T>(path: string): Promise<T> {
    const res = await fetch(`${BASE}${path}`, {
      signal: AbortSignal.timeout(10_000),
      headers: { accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} en ${path}`);
    return (await res.json()) as T;
  }

  private async fetch(): Promise<MacroData> {
    // En tests no se sale a internet (salvo que se apunte a un mock con MACRO_DATA_URL).
    if (process.env.NODE_ENV === 'test' && !process.env.MACRO_DATA_URL)
      return this.unavailable();
    try {
      const [inf, mep] = await Promise.all([
        this.getJson<{ fecha: string; valor: number }[]>(
          '/finanzas/indices/inflacion',
        ),
        this.getJson<{ fecha: string; venta: number | null }[]>(
          '/cotizaciones/dolares/bolsa',
        ),
      ]);
      const inflation = new Map<string, number>();
      for (const r of inf) {
        if (
          typeof r?.fecha === 'string' &&
          r.fecha >= KEEP_FROM &&
          Number.isFinite(r.valor)
        )
          inflation.set(r.fecha.slice(0, 7), r.valor);
      }
      const sums = new Map<string, { s: number; n: number }>();
      for (const r of mep) {
        if (
          typeof r?.fecha !== 'string' ||
          r.fecha < KEEP_FROM ||
          !Number.isFinite(r.venta) ||
          !r.venta
        )
          continue;
        const k = r.fecha.slice(0, 7);
        const acc = sums.get(k) ?? { s: 0, n: 0 };
        acc.s += r.venta;
        acc.n += 1;
        sums.set(k, acc);
      }
      const usdMep = new Map(
        [...sums].map(([k, v]) => [k, Math.round((v.s / v.n) * 100) / 100]),
      );
      if (inflation.size === 0 || usdMep.size === 0)
        throw new Error('respuesta vacía');
      this.cache = {
        available: true,
        inflation,
        usdMep,
        lastInflationMonth: [...inflation.keys()].sort().at(-1) ?? null,
        fetchedAt: new Date().toISOString(),
        stale: false,
        source: new URL(BASE).host,
      };
      return this.cache;
    } catch (err) {
      this.logger.warn(
        `No se pudieron actualizar los datos macro: ${String(err)}`,
      );
      if (this.cache) return { ...this.cache, stale: true };
      return this.unavailable();
    }
  }

  private unavailable(): MacroData {
    return {
      available: false,
      inflation: new Map(),
      usdMep: new Map(),
      lastInflationMonth: null,
      fetchedAt: null,
      stale: true,
      source: new URL(BASE).host,
    };
  }
}
