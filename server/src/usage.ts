// Учёт расходов и лимиты. Хранится в Cloudflare KV.
// День и месяц считаются по времени Ирландии (Europe/Dublin).

export interface Limits { dailyUsd: number; monthlyUsd: number; maxSessionMinutes: number }

export interface Ledger { spentUsd: number; reservedUsd: number; requests: number }

interface Reservation { amount: number; day: string; month: string; kind: string; createdAt: number }

const EMPTY: Ledger = { spentUsd: 0, reservedUsd: 0, requests: 0 };

export function dublinDate(now = new Date()): { day: string; month: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Dublin", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  const day = `${get("year")}-${get("month")}-${get("day")}`;
  return { day, month: day.slice(0, 7) };
}

export class UsageStore {
  constructor(private kv: KVNamespace, private defaults: Limits) {}

  async limits(): Promise<Limits> {
    const saved = await this.kv.get<Partial<Limits>>("settings:limits", "json");
    return { ...this.defaults, ...(saved ?? {}) };
  }

  async setLimits(patch: Partial<Limits>): Promise<Limits> {
    const cur = await this.limits();
    const next: Limits = {
      dailyUsd: clamp(patch.dailyUsd ?? cur.dailyUsd, 0, 100),
      monthlyUsd: clamp(patch.monthlyUsd ?? cur.monthlyUsd, 0, 1000),
      maxSessionMinutes: clamp(patch.maxSessionMinutes ?? cur.maxSessionMinutes, 1, 60),
    };
    await this.kv.put("settings:limits", JSON.stringify(next));
    return next;
  }

  private async get(key: string): Promise<Ledger> {
    return { ...EMPTY, ...((await this.kv.get<Ledger>(key, "json")) ?? {}) };
  }

  async summary() {
    const { day, month } = dublinDate();
    const [d, m, limits] = await Promise.all([this.get(`day:${day}`), this.get(`month:${month}`), this.limits()]);
    return {
      day, month, limits,
      today: { ...d, totalUsd: round(d.spentUsd + d.reservedUsd) },
      thisMonth: { ...m, totalUsd: round(m.spentUsd + m.reservedUsd) },
    };
  }

  /** Бросает LimitError, если трата `estimateUsd` превысит лимит. */
  async ensureBudget(estimateUsd: number): Promise<void> {
    const s = await this.summary();
    if (s.today.totalUsd + estimateUsd > s.limits.dailyUsd) {
      throw new LimitError(`Дневной лимит исчерпан: потрачено $${s.today.totalUsd.toFixed(2)} из $${s.limits.dailyUsd}. Увеличь лимит в разделе «Расходы» или подожди до завтра.`);
    }
    if (s.thisMonth.totalUsd + estimateUsd > s.limits.monthlyUsd) {
      throw new LimitError(`Месячный лимит исчерпан: потрачено $${s.thisMonth.totalUsd.toFixed(2)} из $${s.limits.monthlyUsd}.`);
    }
  }

  async addSpent(usd: number): Promise<void> {
    const { day, month } = dublinDate();
    await Promise.all([
      this.bump(`day:${day}`, { spentUsd: usd, requests: 1 }),
      this.bump(`month:${month}`, { spentUsd: usd, requests: 1 }),
    ]);
  }

  /** Бронирует оценку стоимости голосовой сессии. Возвращает id брони. */
  async reserve(kind: string, usd: number): Promise<string> {
    const { day, month } = dublinDate();
    const id = crypto.randomUUID();
    const r: Reservation = { amount: usd, day, month, kind, createdAt: Date.now() };
    await this.kv.put(`res:${id}`, JSON.stringify(r), { expirationTtl: 60 * 60 * 48 });
    await Promise.all([
      this.bump(`day:${day}`, { reservedUsd: usd, requests: 1 }),
      this.bump(`month:${month}`, { reservedUsd: usd, requests: 1 }),
    ]);
    return id;
  }

  /**
   * Заменяет бронь фактическим расходом. Можно вызывать несколько раз за сессию
   * (после каждого ответа) с накопленной суммой: учитывается разница.
   */
  async settle(id: string, actualUsd: number, final: boolean): Promise<boolean> {
    const raw = await this.kv.get<Reservation & { settled?: number }>(`res:${id}`, "json");
    if (!raw) return false;
    const already = raw.settled ?? 0;
    const delta = Math.max(0, actualUsd - already);
    const releaseReserve = final ? raw.amount : 0;
    await Promise.all([
      this.bump(`day:${raw.day}`, { spentUsd: delta, reservedUsd: -releaseReserve }),
      this.bump(`month:${raw.month}`, { spentUsd: delta, reservedUsd: -releaseReserve }),
    ]);
    if (final) await this.kv.delete(`res:${id}`);
    else await this.kv.put(`res:${id}`, JSON.stringify({ ...raw, settled: already + delta }), { expirationTtl: 60 * 60 * 48 });
    return true;
  }

  private async bump(key: string, d: Partial<Ledger>): Promise<void> {
    const cur = await this.get(key);
    const next: Ledger = {
      spentUsd: round(cur.spentUsd + (d.spentUsd ?? 0)),
      reservedUsd: round(Math.max(0, cur.reservedUsd + (d.reservedUsd ?? 0))),
      requests: cur.requests + (d.requests ?? 0),
    };
    await this.kv.put(key, JSON.stringify(next), { expirationTtl: 60 * 60 * 24 * 400 });
  }
}

export class LimitError extends Error {}

function clamp(n: number, lo: number, hi: number) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
}

function round(n: number) { return Math.round(n * 1e6) / 1e6; }
