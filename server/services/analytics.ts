import { db } from "../db/database.ts";

export interface FakeDiscountAnalysis {
  detected: boolean;
  claimed_regular_price: number | null;
  historical_baseline_price: number | null;
  inflated_pct: number | null;
  claimed_discount_pct: number | null;
  real_discount_pct: number | null;
  reason: string | null;
}

export interface ProductRevision {
  id: string;
  product_id: string;
  target_price: number;
  priority: number;
  negative_keywords: string;
  valid_from: string;
}

export interface ProductMetrics {
  current_price: number | null;
  current_regular_price: number | null;
  current_store: string | null;
  current_url: string | null;
  all_time_low: { price: number; store: string; date: string } | null;
  all_time_high: { price: number; store: string; date: string } | null;
  average_price: number | null;
  status: "cheap" | "fair" | "expensive" | "untracked";
  trend: "down" | "up" | "stable";
  diff_from_target: number | null; // valor negativo significa que está abaixo da meta (bom!)
  diff_from_target_pct: number | null;
  effective_target_price: number;
  as_of: string | null;
  fake_discount: FakeDiscountAnalysis;
  sparkline: { price: number; date: string }[];
  total_records: number;
  last_checked: string | null;
}

export interface ProductWithMetrics {
  id: string;
  name: string;
  target_price: number;
  priority: number;
  category: string;
  negative_keywords: string;
  reference_url: string;
  notes: string;
  is_active: number;
  created_at: string;
  updated_at: string;
  metrics: ProductMetrics;
}

export interface CalculateMetricsOptions {
  asOf?: string;
}

export function getTargetRevisionAsOf(productId: string, asOf?: string): ProductRevision | null {
  if (asOf) {
    const rev = db
      .prepare(
        `SELECT id, product_id, target_price, priority, negative_keywords, valid_from
         FROM product_revisions
         WHERE product_id = ? AND valid_from <= ?
         ORDER BY valid_from DESC, rowid DESC
         LIMIT 1`
      )
      .get(productId, asOf) as ProductRevision | undefined;
    if (rev) return rev;
  }

  const latest = db
    .prepare(
      `SELECT id, product_id, target_price, priority, negative_keywords, valid_from
       FROM product_revisions
       WHERE product_id = ?
       ORDER BY valid_from DESC, rowid DESC
       LIMIT 1`
    )
    .get(productId) as ProductRevision | undefined;

  return latest ?? null;
}

export function detectFakeDiscount(
  records: { price: number; regular_price: number | null; captured_at: string }[]
): FakeDiscountAnalysis {
  const empty: FakeDiscountAnalysis = {
    detected: false,
    claimed_regular_price: null,
    historical_baseline_price: null,
    inflated_pct: null,
    claimed_discount_pct: null,
    real_discount_pct: null,
    reason: null,
  };

  if (records.length < 2) {
    return empty;
  }

  const latest = records[records.length - 1];
  const claimedRegular = latest.regular_price;
  if (claimedRegular === null || claimedRegular === undefined || claimedRegular <= latest.price) {
    return empty;
  }

  // Filtra histórico anterior dentro de 45 dias (ou usa todos os pontos anteriores caso < 45d)
  const latestMs = new Date(latest.captured_at).getTime();
  const window45dMs = 45 * 86400000;
  const previousRecords = records.slice(0, -1);
  const windowed = Number.isFinite(latestMs)
    ? previousRecords.filter((r) => {
        const ms = new Date(r.captured_at).getTime();
        return Number.isFinite(ms) && latestMs - ms <= window45dMs;
      })
    : previousRecords;

  const baselinePool = windowed.length > 0 ? windowed : previousRecords;
  if (baselinePool.length === 0) {
    return empty;
  }

  const baselineSum = baselinePool.reduce((acc, r) => acc + r.price, 0);
  const baselinePrice = Math.round((baselineSum / baselinePool.length) * 100) / 100;
  if (baselinePrice <= 0) {
    return empty;
  }

  const inflatedPct = Math.round(((claimedRegular - baselinePrice) / baselinePrice) * 100);
  const claimedDiscountPct = Math.round(((claimedRegular - latest.price) / claimedRegular) * 100);
  const realDiscountPct = Math.round(((baselinePrice - latest.price) / baselinePrice) * 100);

  // Critério anti-maquiagem ("Metade do Dobro"):
  // 1) A loja declara um preço "De:" (regular_price) inflado em >= 20% acima da média histórica real
  // 2) O preço "Por:" atual não entrega desconto real relevante (desconto real < 5%, ou seja, current_price >= 95% da média histórica)
  const isFake = inflatedPct >= 20 && latest.price >= baselinePrice * 0.95;

  return {
    detected: isFake,
    claimed_regular_price: claimedRegular,
    historical_baseline_price: baselinePrice,
    inflated_pct: inflatedPct,
    claimed_discount_pct: claimedDiscountPct,
    real_discount_pct: realDiscountPct,
    reason: isFake
      ? `Preço "De: R$ ${claimedRegular.toFixed(2)}" está inflado ${inflatedPct}% acima da média histórica real (R$ ${baselinePrice.toFixed(2)}), simulando ${claimedDiscountPct}% OFF quando o preço atual (R$ ${latest.price.toFixed(2)}) varia apenas ${realDiscountPct}% em relação ao histórico.`
      : null,
  };
}

export function calculateProductMetrics(
  productId: string,
  targetPrice: number,
  options?: CalculateMetricsOptions
): ProductMetrics {
  const asOf = options?.asOf;
  const revision = asOf ? getTargetRevisionAsOf(productId, asOf) : null;
  const effectiveTargetPrice = revision ? revision.target_price : targetPrice;

  const records = (
    asOf
      ? db
          .prepare(
            `SELECT price, regular_price, store, url, captured_at 
             FROM price_history 
             WHERE product_id = ? AND captured_at <= ?
             ORDER BY captured_at ASC`
          )
          .all(productId, asOf)
      : db
          .prepare(
            `SELECT price, regular_price, store, url, captured_at 
             FROM price_history 
             WHERE product_id = ? 
             ORDER BY captured_at ASC`
          )
          .all(productId)
  ) as {
    price: number;
    regular_price: number | null;
    store: string;
    url: string;
    captured_at: string;
  }[];

  if (!records || records.length === 0) {
    return {
      current_price: null,
      current_regular_price: null,
      current_store: null,
      current_url: null,
      all_time_low: null,
      all_time_high: null,
      average_price: null,
      status: "untracked",
      trend: "stable",
      diff_from_target: null,
      diff_from_target_pct: null,
      effective_target_price: effectiveTargetPrice,
      as_of: asOf ?? null,
      fake_discount: {
        detected: false,
        claimed_regular_price: null,
        historical_baseline_price: null,
        inflated_pct: null,
        claimed_discount_pct: null,
        real_discount_pct: null,
        reason: null,
      },
      sparkline: [],
      total_records: 0,
      last_checked: null,
    };
  }

  // Preço atual é o menor preço da captura mais recente (ou o último preço registrado até asOf)
  const latestRecord = records[records.length - 1];
  const currentPrice = latestRecord.price;
  const currentRegularPrice = latestRecord.regular_price ?? null;
  const currentStore = latestRecord.store;
  const currentUrl = latestRecord.url;
  const lastChecked = latestRecord.captured_at;

  // All-time low & high
  let minRecord = records[0];
  let maxRecord = records[0];
  let sum = 0;

  for (const r of records) {
    sum += r.price;
    if (r.price < minRecord.price) minRecord = r;
    if (r.price > maxRecord.price) maxRecord = r;
  }

  const averagePrice = Math.round((sum / records.length) * 100) / 100;

  // Status de compra ("Tá Barato", "Estável", "Tá Caro") avaliado contra a meta efetiva vigente
  let status: "cheap" | "fair" | "expensive" | "untracked" = "expensive";
  if (currentPrice <= effectiveTargetPrice) {
    status = "cheap";
  } else if (currentPrice <= effectiveTargetPrice * 1.10) {
    status = "fair";
  }

  // Tendência recente (últimos 3 registros vs anteriores)
  let trend: "down" | "up" | "stable" = "stable";
  if (records.length >= 3) {
    const recent = records.slice(-2);
    const older = records.slice(-4, -2);
    if (older.length > 0) {
      const avgRecent = recent.reduce((acc, curr) => acc + curr.price, 0) / recent.length;
      const avgOlder = older.reduce((acc, curr) => acc + curr.price, 0) / older.length;
      if (avgRecent < avgOlder - 2) trend = "down";
      else if (avgRecent > avgOlder + 2) trend = "up";
    }
  }

  const diffFromTarget = Math.round((currentPrice - effectiveTargetPrice) * 100) / 100;
  const diffFromTargetPct = Math.round(((currentPrice - effectiveTargetPrice) / effectiveTargetPrice) * 100);
  const fakeDiscount = detectFakeDiscount(records);

  // Sparkline com até os últimos 15 pontos
  const sparkline = records.slice(-15).map((r) => ({
    price: r.price,
    date: r.captured_at,
  }));

  return {
    current_price: currentPrice,
    current_regular_price: currentRegularPrice,
    current_store: currentStore,
    current_url: currentUrl,
    all_time_low: {
      price: minRecord.price,
      store: minRecord.store,
      date: minRecord.captured_at,
    },
    all_time_high: {
      price: maxRecord.price,
      store: maxRecord.store,
      date: maxRecord.captured_at,
    },
    average_price: averagePrice,
    status,
    trend,
    diff_from_target: diffFromTarget,
    diff_from_target_pct: diffFromTargetPct,
    effective_target_price: effectiveTargetPrice,
    as_of: asOf ?? null,
    fake_discount: fakeDiscount,
    sparkline,
    total_records: records.length,
    last_checked: lastChecked,
  };
}

export function getSummaryMetrics() {
  const products = db
    .prepare(`SELECT id, name, target_price, priority, category FROM products WHERE is_active = 1`)
    .all() as { id: string; name: string; target_price: number; priority: number; category: string }[];

  let totalWishlistValue = 0;
  let totalTargetValue = 0;
  let cheapCount = 0;
  let fairCount = 0;
  let expensiveCount = 0;
  let untrackedCount = 0;
  let totalSavingsPotential = 0;

  for (const p of products) {
    totalTargetValue += p.target_price;
    const m = calculateProductMetrics(p.id, p.target_price);

    if (m.current_price !== null) {
      totalWishlistValue += m.current_price;
      if (m.average_price && m.current_price < m.average_price) {
        totalSavingsPotential += (m.average_price - m.current_price);
      }
      if (m.status === "cheap") cheapCount++;
      else if (m.status === "fair") fairCount++;
      else if (m.status === "expensive") expensiveCount++;
    } else {
      untrackedCount++;
    }
  }

  return {
    total_products: products.length,
    total_wishlist_value: Math.round(totalWishlistValue * 100) / 100,
    total_target_value: Math.round(totalTargetValue * 100) / 100,
    cheap_count: cheapCount,
    fair_count: fairCount,
    expensive_count: expensiveCount,
    untracked_count: untrackedCount,
    total_savings_potential: Math.round(totalSavingsPotential * 100) / 100,
  };
}
