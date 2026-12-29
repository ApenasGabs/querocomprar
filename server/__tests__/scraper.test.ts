import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("ScraperService — coleta real em camadas (HTTP/JSON-LD + Browser Use CDP)", () => {
  const originalFetch = globalThis.fetch;
  const createdProductIds: string[] = [];
  let tempDataDir = "";
  let db: typeof import("../db/database.ts").db;
  let extractStructuredOffersFromHtml: typeof import("../services/scraper.ts").extractStructuredOffersFromHtml;
  let isPublicHttpUrl: typeof import("../services/scraper.ts").isPublicHttpUrl;
  let ScraperService: typeof import("../services/scraper.ts").ScraperService;

  beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "querocomprar-scraper-test-"));
    process.env.DATA_DIR = tempDataDir;
    ({ db } = await import("../db/database.ts"));
    ({ extractStructuredOffersFromHtml, isPublicHttpUrl, ScraperService } = await import(
      "../services/scraper.ts"
    ));
  });

  afterAll(() => {
    if (tempDataDir && fs.existsSync(tempDataDir)) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    process.env.BROWSER_USE_WORKER_URL = "http://worker.test:8795";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    for (const id of createdProductIds.splice(0)) {
      db.prepare("DELETE FROM price_history WHERE product_id = ?").run(id);
      db.prepare("DELETE FROM scrape_logs WHERE product_id = ?").run(id);
      db.prepare("DELETE FROM products WHERE id = ?").run(id);
    }
  });

  function insertTestProduct(
    overrides: Partial<{ name: string; target_price: number; reference_url: string }> = {}
  ) {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO products (id, name, target_price, priority, category, reference_url, negative_keywords, is_active, created_at, updated_at)
      VALUES (?, ?, ?, 1, 'Hardware', ?, '', 1, ?, ?)
    `).run(
      id,
      overrides.name ?? "SSD Kingston NV3 1TB",
      overrides.target_price ?? 1200,
      overrides.reference_url ?? "",
      now,
      now
    );
    createdProductIds.push(id);
    return id;
  }

  it("valida URLs públicas e bloqueia destinos SSRF (loopback/privados/não-HTTP)", () => {
    expect(isPublicHttpUrl("https://www.kabum.com.br/produto/123")).toBe(true);
    expect(isPublicHttpUrl("http://example.com/item")).toBe(true);

    expect(isPublicHttpUrl("http://localhost:8088")).toBe(false);
    expect(isPublicHttpUrl("http://127.0.0.1:8088/secret")).toBe(false);
    expect(isPublicHttpUrl("http://10.0.0.5/internal")).toBe(false);
    expect(isPublicHttpUrl("http://172.16.0.10/admin")).toBe(false);
    expect(isPublicHttpUrl("http://192.168.1.10/panel")).toBe(false);
    expect(isPublicHttpUrl("http://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isPublicHttpUrl("http://metadata.google.internal/")).toBe(false);
    expect(isPublicHttpUrl("file:///etc/passwd")).toBe(false);
    expect(isPublicHttpUrl("ftp://example.com/file")).toBe(false);
  });

  it("extrai Product + Offer simples em JSON-LD", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Product",
            "name": "SSD Kingston NV3 1TB",
            "image": "https://cdn.example.com/ssd.jpg",
            "offers": {
              "@type": "Offer",
              "price": "1149.90",
              "url": "/produto/ssd-1tb",
              "seller": { "@type": "Organization", "name": "KaBuM!" }
            }
          }
        </script>
      </head><body></body></html>
    `;
    const offers = extractStructuredOffersFromHtml(html, "https://www.kabum.com.br/busca/ssd");
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({
      store: "KaBuM!",
      title: "SSD Kingston NV3 1TB",
      price: 1149.9,
      url: "https://www.kabum.com.br/produto/ssd-1tb",
      image_url: "https://cdn.example.com/ssd.jpg",
    });
  });

  it("extrai @graph e AggregateOffer em JSON-LD", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@graph": [
              { "@type": "WebSite", "name": "Loja" },
              {
                "@type": "Product",
                "name": "Monitor 27 QHD",
                "offers": {
                  "@type": "AggregateOffer",
                  "lowPrice": "1.399,90",
                  "highPrice": "1.899,90"
                }
              }
            ]
          }
        </script>
      </head><body></body></html>
    `;
    const offers = extractStructuredOffersFromHtml(html, "https://www.pichau.com.br/monitor");
    expect(offers).toHaveLength(1);
    expect(offers[0].price).toBe(1399.9);
    expect(offers[0].regular_price).toBe(1899.9);
    expect(offers[0].store).toBe("Pichau");
  });

  it("extrai fallback de meta tags OpenGraph quando não há JSON-LD", () => {
    const html = `
      <html><head>
        <meta property="og:title" content="Teclado Mecânico XYZ" />
        <meta property="product:price:amount" content="349,90" />
        <meta property="og:image" content="/img/kb.png" />
      </head><body></body></html>
    `;
    const offers = extractStructuredOffersFromHtml(html, "https://www.amazon.com.br/dp/B000");
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({
      store: "Amazon",
      title: "Teclado Mecânico XYZ",
      price: 349.9,
      image_url: "https://www.amazon.com.br/img/kb.png",
    });
  });

  it("não aciona browser-use-worker quando Camada 1 (reference_url HTTP/JSON-LD) encontra oferta", async () => {
    const productId = insertTestProduct({
      reference_url: "https://www.kabum.com.br/produto/621162/ssd",
    });

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("worker.test")) {
        throw new Error("Worker NÃO deveria ser chamado quando Camada 1 encontrou oferta");
      }
      if (url.includes("kabum.com.br/produto/621162")) {
        return new Response(
          `<script type="application/ld+json">{"@type":"Product","name":"SSD Kingston NV3 1TB","offers":{"@type":"Offer","price":"1199.00","url":"${url}"}}</script>`,
          { status: 200 }
        );
      }
      return new Response("<html></html>", { status: 200 });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const result = await ScraperService.scrapeProduct(productId);
    expect(result.success).toBe(true);
    expect(result.offersFound).toBe(1);
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("worker.test"))).toBe(false);

    const rows = db.prepare("SELECT * FROM price_history WHERE product_id = ?").all(productId) as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].price).toBe(1199);

    const logs = db.prepare("SELECT * FROM scrape_logs WHERE product_id = ?").all(productId) as any[];
    expect(logs[0].status).toBe("success");
  });

  it("aciona browser-use-worker quando Camada 1 falha e persiste oferta real", async () => {
    const productId = insertTestProduct({
      reference_url: "https://www.kabum.com.br/produto/621162/ssd",
    });

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("worker.test:8795/extract-offer")) {
        return new Response(
          JSON.stringify({
            ok: true,
            strategy: "cdp_jsonld",
            offers: [
              {
                store: "KaBuM!",
                title: "SSD Kingston NV3 1TB NVMe",
                price: 1249.9,
                url: "https://www.kabum.com.br/produto/621162/ssd",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("<html>blocked</html>", { status: 403 });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const result = await ScraperService.scrapeProduct(productId);
    expect(result.success).toBe(true);
    expect(result.offersFound).toBe(1);
    expect(result.message).toContain("Browser Use CDP");

    const rows = db.prepare("SELECT * FROM price_history WHERE product_id = ?").all(productId) as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].price).toBe(1249.9);
  });

  it("não grava preço simulado e registra status=error quando ambas as camadas falham", async () => {
    const productId = insertTestProduct();

    const fetchMock = vi.fn(async () => new Response("<html></html>", { status: 503 }));
    globalThis.fetch = fetchMock as typeof fetch;

    const result = await ScraperService.scrapeProduct(productId);
    expect(result.success).toBe(false);
    expect(result.offersFound).toBe(0);

    const rows = db.prepare("SELECT * FROM price_history WHERE product_id = ?").all(productId);
    expect(rows).toHaveLength(0);

    const logs = db.prepare("SELECT * FROM scrape_logs WHERE product_id = ?").all(productId) as any[];
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe("error");
    expect(logs[0].items_found).toBe(0);
  });

  it("ignora reference_url privada/SSRF antes de chamar HTTP ou worker", async () => {
    const productId = insertTestProduct({
      reference_url: "http://127.0.0.1:8088/internal",
    });

    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(`${url} ${init?.body ?? ""}`);
      return new Response("<html></html>", { status: 503 });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    await ScraperService.scrapeProduct(productId);
    expect(requestedUrls.some((entry) => entry.includes("127.0.0.1"))).toBe(false);
  });

  it("normaliza BROWSER_USE_WORKER_URL com espaços/barras finais e usa default quando vazio", async () => {
    const calledEndpoints: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calledEndpoints.push(url);
      return new Response(JSON.stringify({ ok: true, offers: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    process.env.BROWSER_USE_WORKER_URL = "  http://worker.test:8795///  ";
    await ScraperService.scrapeViaBrowserUseWorker("https://www.kabum.com.br/produto/123", "KaBuM!");
    expect(calledEndpoints[0]).toBe("http://worker.test:8795/extract-offer");

    delete process.env.BROWSER_USE_WORKER_URL;
    await ScraperService.scrapeViaBrowserUseWorker("https://www.kabum.com.br/produto/123", "KaBuM!");
    expect(calledEndpoints[1]).toBe("http://localhost:8795/extract-offer");
  });
});
