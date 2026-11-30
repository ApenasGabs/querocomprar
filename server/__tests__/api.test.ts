import { describe, it, expect, beforeAll } from "vitest";
import crypto from "node:crypto";
import app from "../app.ts";
import { db } from "../db/database.ts";

describe("Hono Backend API Contract (/workspace/querocomprar)", () => {
  it("GET /health retorna status ok e identificação do serviço", async () => {
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("ok");
    expect(body.service).toBe("querocomprar");
    expect(body.timestamp).toBeDefined();
  });

  it("GET /api/health retorna status ok", async () => {
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("ok");
  });

  it("GET /api/summary retorna estrutura de resumo da dashboard", async () => {
    const res = await app.request("/api/summary");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.total_products).toBe("number");
    expect(typeof body.total_wishlist_value).toBe("number");
    expect(typeof body.total_target_value).toBe("number");
  });

  it("GET /api/alerts retorna lista de alertas exclusivos da dashboard", async () => {
    const res = await app.request("/api/alerts");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.alerts)).toBe(true);
    expect(typeof body.total).toBe("number");
  });

  it("POST /api/products valida campos obrigatórios", async () => {
    const res = await app.request("/api/products", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "", target_price: -1 }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBeDefined();
  });

  it("CRUD Completo de Produto via Hono API", async () => {
    // 1. Criar produto
    const createRes = await app.request("/api/products", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Produto Teste Hono",
        target_price: 150.0,
        priority: 1,
        category: "Testes",
        notes: "Criado no teste automatizado",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.id).toBeDefined();
    expect(created.name).toBe("Produto Teste Hono");

    const productId = created.id;

    // 2. Buscar produto por ID
    const getRes = await app.request(`/api/products/${productId}`);
    expect(getRes.status).toBe(200);
    const fetched = await getRes.json();
    expect(fetched.id).toBe(productId);
    expect(fetched.metrics).toBeDefined();

    // 3. Atualizar produto
    const updateRes = await app.request(`/api/products/${productId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Produto Teste Hono Atualizado",
        target_price: 140.0,
        priority: 2,
        category: "Testes",
        notes: "Atualizado via teste",
      }),
    });
    expect(updateRes.status).toBe(200);
    const updated = await updateRes.json();
    expect(updated.name).toBe("Produto Teste Hono Atualizado");
    expect(updated.target_price).toBe(140.0);

    // 4. Deletar produto
    const deleteRes = await app.request(`/api/products/${productId}`, {
      method: "DELETE",
    });
    expect(deleteRes.status).toBe(200);
    const deleteBody = await deleteRes.json();
    expect(deleteBody.success).toBe(true);

    // 5. Verificar que não existe mais
    const getDeletedRes = await app.request(`/api/products/${productId}`);
    expect(getDeletedRes.status).toBe(404);
  });

  it("Ledger Temporal Imutável (product_revisions + price_history) e Time-Travel Query (as-of)", async () => {
    const productId = crypto.randomUUID();
    const t0 = "2026-10-01T10:00:00.000Z";
    const t1 = "2026-10-10T10:00:00.000Z";
    const t2 = "2026-10-20T10:00:00.000Z";

    // Cria produto inicialmente em t0 com meta R$ 3000 e prioridade 2
    db.prepare(`
      INSERT INTO products (id, name, target_price, priority, category, negative_keywords, reference_url, notes, is_active, created_at, updated_at)
      VALUES (?, 'Notebook Temporal Test', 2500, 1, 'Informática', '', '', '', 1, ?, ?)
    `).run(productId, t0, t2);

    // Registra duas revisões temporais da meta: R$ 3000 em t0 e R$ 2500 em t2
    const rev1Id = crypto.randomUUID();
    const rev2Id = crypto.randomUUID();
    db.prepare(`
      INSERT INTO product_revisions (id, product_id, target_price, priority, negative_keywords, valid_from)
      VALUES (?, ?, 3000, 2, 'usado', ?)
    `).run(rev1Id, productId, t0);
    db.prepare(`
      INSERT INTO product_revisions (id, product_id, target_price, priority, negative_keywords, valid_from)
      VALUES (?, ?, 2500, 1, 'usado, defeito', ?)
    `).run(rev2Id, productId, t2);

    // Insere fatos de preço em t1 (R$ 2800) e t2 (R$ 2650)
    const price1Id = crypto.randomUUID();
    const price2Id = crypto.randomUUID();
    db.prepare(`
      INSERT INTO price_history (id, product_id, price, regular_price, store, title, url, image_url, in_stock, captured_at)
      VALUES (?, ?, 2800, 3100, 'Loja A', 'Notebook Temporal', 'https://example.com/1', '', 1, ?)
    `).run(price1Id, productId, t1);
    db.prepare(`
      INSERT INTO price_history (id, product_id, price, regular_price, store, title, url, image_url, in_stock, captured_at)
      VALUES (?, ?, 2650, 2900, 'Loja B', 'Notebook Temporal', 'https://example.com/2', '', 1, ?)
    `).run(price2Id, productId, t2);

    // 1. Imutabilidade: UPDATE em price_history ou product_revisions deve ser rejeitado pelo SQLite Trigger
    expect(() => {
      db.prepare(`UPDATE price_history SET price = 100 WHERE id = ?`).run(price1Id);
    }).toThrow(/immutable append-only temporal ledger/);

    expect(() => {
      db.prepare(`UPDATE product_revisions SET target_price = 100 WHERE id = ?`).run(rev1Id);
    }).toThrow(/immutable append-only temporal ledger/);

    // 2. Consulta Temporal as-of em t1 (2026-10-12): preço era 2800 e meta vigente era 3000 -> status 'cheap'
    const asOfT1Res = await app.request(`/api/products/${productId}/as-of?at=2026-10-12T00:00:00.000Z`);
    expect(asOfT1Res.status).toBe(200);
    const asOfT1 = await asOfT1Res.json();
    expect(asOfT1.effective_target_price).toBe(3000);
    expect(asOfT1.effective_priority).toBe(2);
    expect(asOfT1.metrics.current_price).toBe(2800);
    expect(asOfT1.metrics.status).toBe("cheap");
    expect(asOfT1.metrics.total_records).toBe(1);

    // 3. Consulta Temporal as-of em t2 (2026-10-25): preço caiu para 2650, mas meta foi reduzida para 2500 -> status 'fair' (até 10% acima de 2500)
    const asOfT2Res = await app.request(`/api/products/${productId}/as-of?at=2026-10-25T00:00:00.000Z`);
    expect(asOfT2Res.status).toBe(200);
    const asOfT2 = await asOfT2Res.json();
    expect(asOfT2.effective_target_price).toBe(2500);
    expect(asOfT2.effective_priority).toBe(1);
    expect(asOfT2.metrics.current_price).toBe(2650);
    expect(asOfT2.metrics.status).toBe("fair");
    expect(asOfT2.metrics.total_records).toBe(2);

    // Cleanup
    db.prepare(`DELETE FROM products WHERE id = ?`).run(productId);
  });

  it("Detector Anti-Fraude ('Metade do Dobro' / fake_discount) identifica preço 'De:' artificialmente inflado", async () => {
    const createRes = await app.request("/api/products", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Smart TV 55 Black Friday Maquiada",
        target_price: 2200.0,
        priority: 1,
        category: "TV",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    const productId = created.id;

    // Histórico real estável em torno de R$ 2.500 nos últimos 20 dias
    const insertPrice = db.prepare(`
      INSERT INTO price_history (id, product_id, price, regular_price, store, title, url, image_url, in_stock, captured_at)
      VALUES (?, ?, ?, ?, 'MegaLoja', 'Smart TV 55', 'https://example.com/tv', '', 1, ?)
    `);

    insertPrice.run(crypto.randomUUID(), productId, 2500, 2600, "2026-11-05T10:00:00.000Z");
    insertPrice.run(crypto.randomUUID(), productId, 2480, 2600, "2026-11-12T10:00:00.000Z");
    insertPrice.run(crypto.randomUUID(), productId, 2520, 2600, "2026-11-18T10:00:00.000Z");

    // Na véspera da promoção, a loja anuncia "De: R$ 3.999 Por: R$ 2.499" (inflou o regular_price em ~60%, mas o preço real continua ~2500)
    insertPrice.run(crypto.randomUUID(), productId, 2499, 3999, "2026-11-25T10:00:00.000Z");

    const detailRes = await app.request(`/api/products/${productId}`);
    expect(detailRes.status).toBe(200);
    const detail = await detailRes.json();

    expect(detail.metrics.fake_discount.detected).toBe(true);
    expect(detail.metrics.fake_discount.claimed_regular_price).toBe(3999);
    expect(detail.metrics.fake_discount.historical_baseline_price).toBe(2500);
    expect(detail.metrics.fake_discount.inflated_pct).toBeGreaterThanOrEqual(55);
    expect(detail.metrics.fake_discount.reason).toContain("inflado");

    // Verifica que o alerta de falso desconto aparece na central de alertas da dashboard
    const alertsRes = await app.request("/api/alerts");
    expect(alertsRes.status).toBe(200);
    const alertsBody = await alertsRes.json();
    const fakeAlert = alertsBody.alerts.find(
      (a: any) => a.type === "fake_discount" && a.productId === productId
    );
    expect(fakeAlert).toBeDefined();
    expect(fakeAlert.level).toBe("warning");

    // Cleanup
    db.prepare(`DELETE FROM products WHERE id = ?`).run(productId);
  });
});
