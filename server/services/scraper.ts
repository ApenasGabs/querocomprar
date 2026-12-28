import * as cheerio from "cheerio";
import crypto from "node:crypto";
import net from "node:net";
import { db } from "../db/database.ts";

export interface ScrapedOffer {
  store: string;
  title: string;
  price: number;
  regular_price?: number;
  url: string;
  image_url?: string;
}

const DEFAULT_WORKER_URL = process.env.BROWSER_USE_WORKER_URL || "http://localhost:8795";
const WORKER_TIMEOUT_MS = 25_000;
const HTTP_TIMEOUT_MS = 12_000;

/**
 * Verifica se um endereço IPv4 ou IPv6 pertence a faixa pública roteável.
 */
function isPublicIp(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, "").toLowerCase();
  const version = net.isIP(ip);

  if (version === 4) {
    const [a, b] = ip.split(".").map((part) => Number(part));
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
    if (a >= 224) return false; // multicast / reserved
    return true;
  }

  if (version === 6) {
    if (ip === "::1" || ip === "::") return false;
    if (ip.startsWith("fc") || ip.startsWith("fd")) return false; // ULA
    if (ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) {
      return false; // link-local
    }
    if (ip.startsWith("ff")) return false; // multicast
    if (ip.startsWith("::ffff:")) {
      return isPublicIp(ip.slice(7));
    }
    return true;
  }

  return false;
}

/**
 * Proteção contra SSRF: aceita apenas URLs HTTP/HTTPS com host público.
 */
export function isPublicHttpUrl(rawUrl: string): boolean {
  if (!rawUrl || !rawUrl.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return false;
  if (
    host === "localhost" ||
    host === "metadata.google.internal" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return false;
  }

  const normalizedHost = host.replace(/^\[|\]$/g, "");
  if (net.isIP(normalizedHost) !== 0) {
    return isPublicIp(normalizedHost);
  }

  return true;
}

export function inferStoreFromUrl(rawUrl: string, fallback = "Loja"): string {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
    const knownStores: Array<[string, string]> = [
      ["mercadolivre.com.br", "Mercado Livre"],
      ["amazon.com.br", "Amazon"],
      ["kabum.com.br", "KaBuM!"],
      ["magazineluiza.com.br", "Magazine Luiza"],
      ["magalu.com", "Magazine Luiza"],
      ["pichau.com.br", "Pichau"],
      ["terabyteshop.com.br", "TerabyteShop"],
      ["americanas.com.br", "Americanas"],
      ["casasbahia.com.br", "Casas Bahia"],
      ["shopee.com.br", "Shopee"],
      ["aliexpress.com", "AliExpress"],
    ];
    for (const [domain, label] of knownStores) {
      if (host === domain || host.endsWith(`.${domain}`)) return label;
    }
    return host.split(".")[0]?.replace(/^./, (c) => c.toUpperCase()) || fallback;
  } catch {
    return fallback;
  }
}

export function parsePrice(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw * 100) / 100 : null;
  }
  const text = String(raw).trim();
  if (!text) return null;

  const clean = text.replace(/[^\d,.]/g, "").trim();
  if (!clean) return null;

  let normalized = clean;
  if (clean.includes(",") && clean.includes(".")) {
    normalized =
      clean.lastIndexOf(",") > clean.lastIndexOf(".")
        ? clean.replace(/\./g, "").replace(",", ".")
        : clean.replace(/,/g, "");
  } else if (clean.includes(",")) {
    normalized = clean.replace(",", ".");
  } else if (/^\d{1,3}(\.\d{3})+$/.test(clean)) {
    normalized = clean.replace(/\./g, "");
  }

  const val = Number.parseFloat(normalized);
  return Number.isFinite(val) && val > 0 ? Math.round(val * 100) / 100 : null;
}

function flattenJsonLd(node: unknown): Record<string, unknown>[] {
  if (Array.isArray(node)) {
    return node.flatMap((child) => flattenJsonLd(child));
  }
  if (node && typeof node === "object") {
    const rec = node as Record<string, unknown>;
    const nested = rec["@graph"] ? flattenJsonLd(rec["@graph"]) : [];
    return [rec, ...nested];
  }
  return [];
}

function isProductNode(node: Record<string, unknown>): boolean {
  const type = node["@type"];
  if (typeof type === "string") return type.toLowerCase() === "product";
  if (Array.isArray(type)) {
    return type.some((entry) => typeof entry === "string" && entry.toLowerCase() === "product");
  }
  return false;
}

function extractImageUrl(rawImage: unknown, baseUrl: string): string | undefined {
  if (typeof rawImage === "string" && rawImage.trim()) {
    try {
      return new URL(rawImage.trim(), baseUrl).toString();
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(rawImage) && rawImage.length > 0) {
    return extractImageUrl(rawImage[0], baseUrl);
  }
  if (rawImage && typeof rawImage === "object") {
    const rec = rawImage as Record<string, unknown>;
    return extractImageUrl(rec.url ?? rec.contentUrl, baseUrl);
  }
  return undefined;
}

/**
 * Extração determinística (Camada 1) de dados estruturados de e-commerce:
 * 1. JSON-LD (`Product`, `Offer`, `AggregateOffer`, `@graph`)
 * 2. Meta tags OpenGraph / microdata (`product:price:amount`, `og:price:amount`, `[itemprop="price"]`)
 */
export function extractStructuredOffersFromHtml(
  html: string,
  sourceUrl: string,
  fallbackStore?: string
): ScrapedOffer[] {
  const $ = cheerio.load(html);
  const defaultStore = fallbackStore?.trim() || inferStoreFromUrl(sourceUrl);
  const offers: ScrapedOffer[] = [];

  $('script[type*="ld+json" i]').each((_, el) => {
    const raw = $(el).contents().text().trim();
    if (!raw) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    for (const node of flattenJsonLd(parsed)) {
      if (!isProductNode(node)) continue;
      const title = typeof node.name === "string" ? node.name.trim() : "";
      const imageUrl = extractImageUrl(node.image, sourceUrl);
      const rawOffers = node.offers;
      const offerList = Array.isArray(rawOffers)
        ? rawOffers
        : rawOffers && typeof rawOffers === "object"
          ? [rawOffers]
          : [];

      for (const candidate of offerList) {
        if (!candidate || typeof candidate !== "object") continue;
        const off = candidate as Record<string, unknown>;
        const price = parsePrice(off.price ?? off.lowPrice);
        if (!title || !price) continue;

        const highPrice = parsePrice(off.highPrice);
        const regularPrice = highPrice && highPrice > price ? highPrice : undefined;

        let offerUrl = sourceUrl;
        const rawOfferUrl = typeof off.url === "string" ? off.url : typeof node.url === "string" ? node.url : "";
        if (rawOfferUrl) {
          try {
            offerUrl = new URL(rawOfferUrl, sourceUrl).toString();
          } catch {
            offerUrl = sourceUrl;
          }
        }

        const seller = off.seller as Record<string, unknown> | undefined;
        const sellerName =
          seller && typeof seller.name === "string" && seller.name.trim()
            ? seller.name.trim()
            : defaultStore;

        offers.push({
          store: sellerName,
          title: title.slice(0, 220),
          price,
          regular_price: regularPrice,
          url: offerUrl,
          image_url: imageUrl,
        });
      }
    }
  });

  if (offers.length > 0) {
    return offers.slice(0, 12);
  }

  // Fallback para OpenGraph / microdata
  const readMeta = (...keys: string[]): string => {
    for (const key of keys) {
      const content =
        $(`meta[property="${key}"]`).attr("content") ||
        $(`meta[name="${key}"]`).attr("content");
      if (content && content.trim()) return content.trim();
    }
    return "";
  };

  const title = readMeta("og:title", "twitter:title") || $("title").first().text().trim();
  let priceRaw = readMeta("product:price:amount", "og:price:amount", "price");
  if (!priceRaw) {
    const itemprop = $('[itemprop="price"]').first();
    priceRaw = (itemprop.attr("content") || itemprop.text() || "").trim();
  }

  const price = parsePrice(priceRaw);
  const rawImage = readMeta("og:image", "twitter:image");
  let imageUrl: string | undefined;
  if (rawImage) {
    try {
      imageUrl = new URL(rawImage, sourceUrl).toString();
    } catch {
      imageUrl = undefined;
    }
  }

  if (title && price) {
    return [
      {
        store: defaultStore,
        title: title.slice(0, 220),
        price,
        url: sourceUrl,
        image_url: imageUrl,
      },
    ];
  }

  return [];
}

function buildKabumSearchUrl(query: string): string {
  const slug = query
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `https://www.kabum.com.br/busca/${encodeURIComponent(slug || query.trim())}`;
}

export class ScraperService {
  private static userAgents = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
  ];

  private static getRandomUserAgent(): string {
    const idx = Math.floor(Math.random() * this.userAgents.length);
    return this.userAgents[idx];
  }

  private static getWorkerUrl(): string {
    return (process.env.BROWSER_USE_WORKER_URL || DEFAULT_WORKER_URL).replace(/\/$/, "");
  }

  /**
   * Extrai valor numérico de strings como 'R$ 3.499,90' ou '3499.90'
   */
  private static parsePrice(raw: string): number | null {
    return parsePrice(raw);
  }

  /**
   * Filtra ofertas que são claramente acessórios ou falsos positivos
   */
  private static isOfferValid(
    offer: ScrapedOffer,
    targetPrice: number,
    negativeKeywords: string[]
  ): boolean {
    const titleLower = offer.title.toLowerCase();

    for (const kw of negativeKeywords) {
      const cleanKw = kw.trim().toLowerCase();
      if (cleanKw.length > 1 && titleLower.includes(cleanKw)) {
        return false;
      }
    }

    // Proteção de preço mínimo: abaixo de 35% do alvo costuma ser acessório
    if (targetPrice > 100 && offer.price < targetPrice * 0.35) {
      return false;
    }

    // Preço zero ou valor exorbitante (> 350% da meta)
    if (offer.price <= 0 || offer.price > targetPrice * 3.5) {
      return false;
    }

    return true;
  }

  /**
   * Camada 1: coleta direta da URL de referência cadastrada pelo usuário (JSON-LD / OpenGraph)
   */
  private static async scrapeReferenceUrlHttp(referenceUrl: string): Promise<ScrapedOffer[]> {
    if (!isPublicHttpUrl(referenceUrl)) {
      console.warn(`[Scraper] reference_url bloqueada por validação SSRF/URL: "${referenceUrl}"`);
      return [];
    }

    try {
      const res = await fetch(referenceUrl, {
        headers: {
          "User-Agent": this.getRandomUserAgent(),
          "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8",
        },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (!res.ok) return [];
      const html = await res.text();
      return extractStructuredOffersFromHtml(html, referenceUrl);
    } catch (err) {
      console.warn(`[Scraper] Falha ao coletar reference_url via HTTP:`, err);
      return [];
    }
  }

  /**
   * Camada 1: Scraper HTTP do Mercado Livre
   */
  private static async scrapeMercadoLivre(query: string): Promise<ScrapedOffer[]> {
    const offers: ScrapedOffer[] = [];
    try {
      const url = `https://lista.mercadolivre.com.br/${encodeURIComponent(query.trim())}`;
      const res = await fetch(url, {
        headers: {
          "User-Agent": this.getRandomUserAgent(),
          "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8",
        },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });

      if (!res.ok) return offers;

      const html = await res.text();
      const $ = cheerio.load(html);

      $(".ui-search-layout__item").slice(0, 10).each((_, el) => {
        const title = $(el).find(".poly-component__title, .ui-search-item__title").text().trim();
        const priceFraction = $(el)
          .find(".poly-price__current .andes-money-amount__fraction, .ui-search-price__part--medium .andes-money-amount__fraction")
          .first()
          .text()
          .trim();
        const priceCents =
          $(el)
            .find(".poly-price__current .andes-money-amount__cents, .ui-search-price__part--medium .andes-money-amount__cents")
            .first()
            .text()
            .trim() || "00";
        const link = $(el).find("a.poly-component__title, a.ui-search-link").attr("href") || "";
        const img = $(el).find("img").attr("src") || $(el).find("img").attr("data-src") || "";

        if (title && priceFraction) {
          const price = Number.parseFloat(`${priceFraction.replace(/\./g, "")}.${priceCents}`);
          if (!Number.isNaN(price) && price > 0) {
            offers.push({
              store: "Mercado Livre",
              title,
              price,
              url: link,
              image_url: img,
            });
          }
        }
      });

      if (offers.length === 0) {
        return extractStructuredOffersFromHtml(html, url, "Mercado Livre");
      }
    } catch (err) {
      console.warn(`[Scraper] Falha ao coletar Mercado Livre para "${query}":`, err);
    }
    return offers;
  }

  /**
   * Camada 1: Scraper HTTP do Google Shopping / Busca agregada
   */
  private static async scrapeGoogleShopping(query: string): Promise<ScrapedOffer[]> {
    const offers: ScrapedOffer[] = [];
    try {
      const url = `https://www.google.com/search?tbm=shop&hl=pt-BR&gl=br&q=${encodeURIComponent(query.trim())}`;
      const res = await fetch(url, {
        headers: {
          "User-Agent": this.getRandomUserAgent(),
          "Accept-Language": "pt-BR,pt;q=0.9",
        },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });

      if (!res.ok) return offers;

      const html = await res.text();
      const $ = cheerio.load(html);

      $(".sh-dgr__grid-result, .sh-pr__product-results-grid > div").slice(0, 8).each((_, el) => {
        const title = $(el).find("h3, .tAxDx").first().text().trim();
        const priceStr = $(el).find(".a8Pemb, .OFFNJ").first().text().trim();
        const store = $(el).find(".aULzUe, .IuHnof").first().text().trim() || "Google Shopping";
        const linkTag = $(el).find("a").first();
        let link = linkTag.attr("href") || "";
        if (link.startsWith("/url?q=")) {
          link = decodeURIComponent(link.split("/url?q=")[1].split("&")[0]);
        } else if (link.startsWith("/")) {
          link = `https://www.google.com${link}`;
        }

        const price = this.parsePrice(priceStr);
        if (title && price) {
          offers.push({
            store: store.replace(/^De\s+/i, ""),
            title,
            price,
            url: link || url,
          });
        }
      });
    } catch (err) {
      console.warn(`[Scraper] Falha ao coletar Google Shopping para "${query}":`, err);
    }
    return offers;
  }

  /**
   * Camada 2: fallback via microserviço browser-use-worker conectado ao Browserless CDP
   */
  public static async scrapeViaBrowserUseWorker(url: string, store?: string): Promise<ScrapedOffer[]> {
    if (!isPublicHttpUrl(url)) {
      console.warn(`[Scraper] URL rejeitada antes de enviar ao browser-use-worker: "${url}"`);
      return [];
    }

    try {
      const endpoint = `${this.getWorkerUrl()}/extract-offer`;
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url,
          store,
          timeout_ms: 20_000,
        }),
        signal: AbortSignal.timeout(WORKER_TIMEOUT_MS),
      });

      if (!res.ok) {
        console.warn(`[Scraper] browser-use-worker retornou HTTP ${res.status} para "${url}"`);
        return [];
      }

      const data = (await res.json()) as { ok?: boolean; offers?: ScrapedOffer[]; error?: string };
      if (!Array.isArray(data.offers)) return [];

      return data.offers
        .filter((o) => o && typeof o.title === "string" && typeof o.price === "number" && o.price > 0)
        .map((o) => ({
          store: o.store || store || inferStoreFromUrl(url),
          title: o.title.trim(),
          price: Math.round(o.price * 100) / 100,
          regular_price: typeof o.regular_price === "number" && o.regular_price > 0 ? o.regular_price : undefined,
          url: typeof o.url === "string" && o.url.trim() ? o.url.trim() : url,
          image_url: typeof o.image_url === "string" ? o.image_url : undefined,
        }));
    } catch (err) {
      console.warn(`[Scraper] Falha ao consultar browser-use-worker para "${url}":`, err);
      return [];
    }
  }

  /**
   * Executa a checagem real em camadas de um produto (sem preços simulados)
   */
  public static async scrapeProduct(
    productId: string
  ): Promise<{ success: boolean; offersFound: number; message: string }> {
    const product = db.prepare("SELECT * FROM products WHERE id = ?").get(productId) as
      | {
          id: string;
          name: string;
          target_price: number;
          negative_keywords: string;
          reference_url: string;
        }
      | undefined;

    if (!product) {
      return { success: false, offersFound: 0, message: "Produto não encontrado" };
    }

    const negativeKeywords = (product.negative_keywords || "")
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean);

    negativeKeywords.push("capa", "case", "película", "pelicula", "suporte", "adesivo", "chaveiro", "cabo", "carregador");

    const startTime = Date.now();
    const hasValidRefUrl = Boolean(product.reference_url && isPublicHttpUrl(product.reference_url));
    let usedFallback = false;

    // Camada 1: HTTP determinístico (reference_url + Mercado Livre + Google Shopping)
    const tier1Tasks: Promise<ScrapedOffer[]>[] = [
      this.scrapeMercadoLivre(product.name),
      this.scrapeGoogleShopping(product.name),
    ];
    if (hasValidRefUrl) {
      tier1Tasks.unshift(this.scrapeReferenceUrlHttp(product.reference_url));
    }

    const tier1Results = await Promise.all(tier1Tasks);
    let allOffers = tier1Results.flat();

    // Camada 2: Browser Use CDP worker (somente se Camada 1 retornar 0 ofertas)
    if (allOffers.length === 0) {
      usedFallback = true;
      const fallbackTargets: Array<{ url: string; store?: string }> = [];
      if (hasValidRefUrl) {
        fallbackTargets.push({ url: product.reference_url });
      }
      fallbackTargets.push({
        url: buildKabumSearchUrl(product.name),
        store: "KaBuM!",
      });
      fallbackTargets.push({
        url: `https://lista.mercadolivre.com.br/${encodeURIComponent(product.name.trim())}`,
        store: "Mercado Livre",
      });

      for (const target of fallbackTargets) {
        const workerOffers = await this.scrapeViaBrowserUseWorker(target.url, target.store);
        if (workerOffers.length > 0) {
          allOffers = workerOffers;
          break;
        }
      }
    }

    // Filtra acessórios e outliers
    const validOffers = allOffers.filter((o) =>
      this.isOfferValid(o, product.target_price, negativeKeywords)
    );

    const now = new Date().toISOString();
    const duration = Date.now() - startTime;
    const logId = crypto.randomUUID();

    // Camada 3: Honestidade de dados — nunca gravar ofertas simuladas
    if (validOffers.length === 0) {
      const reason =
        allOffers.length === 0
          ? "Nenhuma oferta real encontrada nas camadas HTTP/JSON-LD e Browser Use CDP."
          : `Todas as ${allOffers.length} ofertas coletadas foram descartadas pelos filtros de preço/palavras negativas.`;
      const msg = `${reason} Tempo: ${duration}ms`;

      db.prepare(`
        INSERT INTO scrape_logs (id, product_id, status, message, items_found, created_at)
        VALUES (?, ?, 'error', ?, 0, ?)
      `).run(logId, product.id, msg, now);

      return {
        success: false,
        offersFound: 0,
        message: msg,
      };
    }

    const insertPrice = db.prepare(`
      INSERT INTO price_history (id, product_id, price, regular_price, store, title, url, image_url, in_stock, captured_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `);

    for (const offer of validOffers) {
      insertPrice.run(
        crypto.randomUUID(),
        product.id,
        offer.price,
        offer.regular_price || null,
        offer.store,
        offer.title,
        offer.url,
        offer.image_url || "",
        now
      );
    }

    const layerLabel = usedFallback ? "Browser Use CDP" : "HTTP/JSON-LD";
    const msg = `Capturadas ${validOffers.length} ofertas reais via ${layerLabel} para "${product.name}" (${allOffers.length - validOffers.length} descartadas por filtros). Tempo: ${duration}ms`;

    db.prepare(`
      INSERT INTO scrape_logs (id, product_id, status, message, items_found, created_at)
      VALUES (?, ?, 'success', ?, ?, ?)
    `).run(logId, product.id, msg, validOffers.length, now);

    return {
      success: true,
      offersFound: validOffers.length,
      message: msg,
    };
  }

  /**
   * Executa varredura em todos os produtos ativos
   */
  public static async scrapeAllActiveProducts(): Promise<{ totalProducts: number; totalOffers: number }> {
    const products = db
      .prepare("SELECT id, name FROM products WHERE is_active = 1")
      .all() as { id: string; name: string }[];

    let totalOffers = 0;
    for (const p of products) {
      const res = await this.scrapeProduct(p.id);
      totalOffers += res.offersFound;
    }

    return { totalProducts: products.length, totalOffers };
  }
}
