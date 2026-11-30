# ADR 0001: Avaliação de Viabilidade de Banco Temporal (Datomic / DataScript) e Adoção de Ledger Temporal Append-Only em SQLite WAL

- **Status:** Aceito (Implementado)
- **Data:** 2026-11-30
- **Issue Relacionada:** [ApenasGabs/querocomprar#5](https://github.com/ApenasGabs/querocomprar/issues/5) (`APE-79` / `APE-770`)
- **Decisores:** Pai do Kraken (CEO & Chief Architect), Kraken Forge, Kraken Sentinel

---

## 1. Contexto e Problema

O **QueroComprar** monitora preços e oscilações no e-commerce brasileiro para apoiar decisões de compra baseadas em prioridades financeiras (`P1` a `P3`) e alertar contra falsos descontos ("metade do dobro", muito comuns em eventos como Black Friday).

A Issue #5 propôs avaliar a viabilidade técnica, arquitetural e operacional da introdução de um banco de dados temporal baseado em fatos imutáveis (**Datomic Pro** ou **DataScript** in-process no Node.js/TypeScript) para:
1. Executar consultas temporais `as-of` (reconstituir o estado exato de preço, meta e diagnóstico em qualquer instante do passado).
2. Obter curvas de oscilação completas via `history` sem tabelas de log ad-hoc.
3. Detectar maquiagem de preço ("metade do dobro") comparando o desconto anunciado pela loja (`regular_price`) contra a linha de base histórica real.

### Diagnóstico da Arquitetura Real (`/workspace/querocomprar`)
Ao inspecionar o código em produção:
- **Runtime & Backend:** Node.js 22 (`--experimental-strip-types`) com **Hono** (`server/index.ts`, `server/app.ts`, `server/routes/api.ts`).
- **Persistência Nativa (`server/db/database.ts`):** Utiliza a engine nativa **`node:sqlite` (`DatabaseSync`)** introduzida no Node.js 22 com `PRAGMA journal_mode = WAL;` e `PRAGMA foreign_keys = ON;` — **zero dependências externas de banco de dados ou addons C++**.
- **Comportamento Temporal Existente:**
  - `price_history`: Já opera nativamente como um **ledger de fatos imutáveis (append-only)** (`INSERT INTO price_history`), indexado por `product_id` e `captured_at`.
  - `products`: Operava de forma **mutável destrutiva** (`UPDATE products SET target_price = ... WHERE id = ?`), sobrescrevendo o preço-alvo e a prioridade anteriores sem preservar o histórico temporal da intenção de compra.

---

## 2. Análise Comparativa de Trade-offs

### 2.1. DataScript (Node.js In-Process) vs. Datomic Pro (JVM) vs. `node:sqlite` (WAL)

| Critério | `node:sqlite` (`DatabaseSync` WAL) | DataScript (In-Memory Node.js) | Datomic Pro / XTDB (JVM) |
| :--- | :--- | :--- | :--- |
| **Pegada de RAM no Homelab** | **~35–55 MB** totais no container; páginas gerenciadas sob demanda pelo page cache do Linux | **Alto e crescente no heap V8**: 100% dos datoms `[e a v tx added]` + 3 índices (`EAVT`, `AEVT`, `AVET`) residem na RAM | **1.5 GB a 4+ GB** (JVM Transactor + Peer/Storage), desproporcional para um microsserviço utilitário |
| **Armazenamento e Persistência** | Escrita incremental em páginas WAL (`fsync` atômico em microssegundos no volume local `data/`) | **Sem persistência nativa em disco**. Exige serializar snapshots inteiros (JSON/EDN) ou construir um tx-log customizado | Exige Transactor dedicado + storage backend (Postgres/SQL) + rede |
| **Consultas Temporais (`as-of` / `history`)** | Nativo via SQL indexado (`WHERE captured_at <= ?` e `valid_from <= ?`) | **Limitação crítica**: DataScript **não possui `d/history` nem `d/as-of` nativos** sem reter snapshots completos em RAM ou reexecutar todo o log de transações | Nativo (`d/as-of`, `d/since`, `d/history`), mas com custo operacional proibitivo |
| **Complexidade Cognitiva e DX** | **Mínima**: SQL padrão + TypeScript estrito, inferência completa de tipos e agregações nativas | **Alta**: Datalog em strings/arrays EDN dentro de TypeScript, perda de tipagem estática e baixa ergonomia para estatística (`AVG`, `MIN`, `MAX`, janelas móveis) | **Altíssima**: ecossistema Clojure/JVM, schemas EDN e operação de Transactor |
| **Crash Recovery & ACID** | ACID completo no filesystem com recovery automático via `.db-wal` | Risco de perda dos últimos ciclos de scraping em caso de `OOMKilled`/`SIGKILL` entre snapshots | ACID distribuído com alto custo de manutenção |

### 2.2. Projeção Quantitativa (1 Ano de Operação)
- **Cenário:** 50 produtos monitorados × 2 varreduras diárias (`08:00` e `20:00`) × ~10 ofertas válidas/varredura = **~1.000 fatos de preço/dia** (**~365.000 fatos/ano**).
- **No DataScript:** Cada fato de oferta com 7 atributos gera `7 datoms × 3 índices = 21 entradas` em memória (~7,6 milhões de objetos no heap V8 por ano), degradando o tempo de boot e pressionando o Garbage Collector do Node.js.
- **No `node:sqlite` (WAL):** 365.000 linhas ocupam **~42 MB em disco**, com consultas indexadas por `(product_id, captured_at)` respondendo em `< 1 ms` e consumo de RAM constante.

---

## 3. Decisão Arquitetural

1. **Veredito `NO-GO` para Datomic Pro e DataScript:**
   - Rejeita-se a introdução de **Datomic Pro** pelo overhead severo de JVM/RAM no Homelab.
   - Rejeita-se a introdução de **DataScript** por não possuir persistência nativa em disco nem suporte nativo eficiente a `d/history` / `d/as-of` sem retenção de snapshots em memória.
2. **Veredito `GO` para Ledger Temporal Append-Only sobre `node:sqlite` (WAL):**
   - Mantém-se o **`node:sqlite` (`DatabaseSync` em modo WAL)** com zero dependências externas, incorporando diretamente a semântica de **fatos imutáveis e consultas `as-of` / anti-fraude** no domínio do QueroComprar:
     1. **Imutabilidade do Ledger (`price_history` e `product_revisions`):** Triggers SQLite `BEFORE DELETE` e `BEFORE UPDATE` impedem mutações destrutivas ou adulteração retroativa de fatos de preço e revisões de meta (permitindo remoção apenas via cascade quando o produto pai é excluído).
     2. **Versionamento Temporal de Metas (`product_revisions`):** Toda criação (`POST /api/products`, `/api/seed`) ou alteração (`PUT /api/products/:id`) de `target_price`, `priority` ou `negative_keywords` grava atomicamente um fato imutável em `product_revisions (id, product_id, target_price, priority, negative_keywords, valid_from)`.
     3. **Consulta Temporal Time-Travel (`as-of`):** A função `calculateProductMetrics(productId, targetPrice, { asOf })` e os endpoints `GET /api/products/:id?asOf=<ISO>` e `GET /api/products/:id/as-of?at=<ISO>` reconstituem o estado exato do produto, o preço-alvo vigente naquele instante (`valid_from <= asOf`) e as métricas históricas até a data informada.
     4. **Detector Anti-Maquiagem ("Metade do Dobro" / `fake_discount`):** Compara o `regular_price` ("Preço De:" declarado pela loja) e o `current_price` contra a média histórica real dos fatos capturados (`historical_baseline_price`), sinalizando fraude quando a loja anuncia um desconto artificial sobre um preço "De:" inflado (`>= 20%` acima da média histórica real) enquanto o preço "Por:" atual não representa desconto real (`>= 95%` da média histórica).

---

## 4. Consequências

- **Positivas:**
  - Zero aumento de RAM ou dependências externas (`package.json` permanece enxuto e 100% nativo no Node.js 22).
  - Capacidade completa de auditoria temporal (`as-of` de preços + evolução histórica do `target_price` e `priority`).
  - Proteção ativa contra promoções fraudulentas ("metade do dobro") exposta diretamente em `metrics.fake_discount` e na central de alertas (`GET /api/alerts` com tipo `fake_discount`).
- **Trade-offs Aceitos:**
  - Consultas de correlação multi-loja são expressas em SQL/TypeScript estruturado em vez de regras Datalog declarativas, priorizando legibilidade, tipagem estática estrita e performance em SQLite.
