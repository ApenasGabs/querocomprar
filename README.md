# 🛒 Quero Comprar (`querocomprar`)

> Sistema local autônomo de monitoramento de preços, lista de desejos (wishlist) com prioridades e inteligência contra oscilações e falsos descontos no e-commerce.

Faz parte do ecossistema de ferramentas pessoais da família `quero*` (`querovagas`, `querocasa`, `querofiis`, `queroDados`).

## 🛠️ Stack Tecnológica
- **Frontend:** React + Vite + Tailwind CSS + Lucide React + Recharts
- **Backend:** Node.js + Fastify / Express (TypeScript)
- **Banco de Dados:** SQLite WAL (arquivo único local com Drizzle ORM)
- **Scraper Engine:** Coleta real em camadas (Camada 1: HTTP + JSON-LD/OpenGraph + `reference_url` com proteção SSRF; Camada 2: fallback para microserviço `browser-use-worker` via CDP no Browserless; Camada 3: erro explícito em `scrape_logs` sem preços simulados)
- **Deploy:** Container Docker único para Homelab (ZimaOS / CasaOS)

## ⚙️ Variáveis de Ambiente
- `PORT`: porta HTTP do backend (padrão `3001`).
- `DATA_DIR`: diretório do banco SQLite (padrão `/app/data`).
- `SCRAPER_CRON`: agendamento cron de coleta (padrão `0 8,20 * * *`).
- `BROWSER_USE_WORKER_URL`: URL base do microserviço `browser-use-worker`, usado como fallback CDP quando a coleta HTTP não retorna ofertas (padrão `http://localhost:8795` em execução local e `http://host.docker.internal:8795` via `host-gateway` no `docker-compose.yml`).
