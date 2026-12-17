# AutoTune 2.0: RAG Evaluation & Hyperparameter Optimization Platform

[![Production Demo](https://img.shields.io/badge/Production_Demo-AutoTune_2.0-6366f1?style=for-the-badge&logo=render)](https://autotune-dashboard.onrender.com/)
[![Staging Environment](https://img.shields.io/badge/Staging-Render-46E3B7?style=for-the-badge&logo=render)](https://autotune-2-staging.onrender.com/)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-blue?style=for-the-badge&logo=python)](https://www.python.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-Backend-009688?style=for-the-badge&logo=fastapi)](https://fastapi.tiangolo.com/)
[![React 18](https://img.shields.io/badge/React-18-61DAFB?style=for-the-badge&logo=react)](https://react.dev/)

---

## 1. Project Overview

**AutoTune** is an evaluation, observability, and hyperparameter optimization platform for Retrieval-Augmented Generation (RAG) pipelines. It benchmarks RAG configurations against structured datasets, categorizes retrieval and generation failure modes, searches parameter spaces using Optuna and LLM diagnostics, and promotes candidate configurations only when they outperform the active baseline on evaluation gates.

Production RAG systems often suffer from fragile, coupled hyperparameters chosen by trial and error:

- **Chunk size & overlap mismatches:** Chunks that are too small fragment facts across boundaries; chunks that are too large dilute retrieval precision with unrelated context.
- **Arbitrary retrieval depth (`top_k`):** Too few chunks starve generation of context; too many increase latency, token cost, and distractor noise.
- **Numerical hallucinations:** LLMs can alter percentages, currency amounts, or figures when context is incomplete or noisy.
- **Uncontrolled regressions:** Manual tweaks for one query frequently degrade accuracy on other queries without visibility.

AutoTune replaces manual tuning with an empirical, reproducible optimization loop.

---

## 2. Key Features

- **Instant Demo Mode & Progressive Console:** Loads immediately from local JSON fixtures with zero backend dependency—ideal for recruiters and portfolio visitors—while supporting seamless switching to Live Mode.
- **Hybrid Optimization Engine:** Combines Optuna (`TPESampler` / `RandomSampler`) with LLM failure diagnostics (`AgentDiagnostician`) to propose bounded parameter candidates.
- **Evaluation Engine 2.0:** Multi-metric evaluation harness measuring expected-term pass rate, exact match, citation coverage, numerical grounding verification, and latency percentiles (`P50` / `P95`).
- **Universal Application Adapters:** Connects to in-process RAG pipelines (`BaseRAGAdapter`) or remote HTTP/HTTPS services (`RestRAGAdapter`) in **Optimize** or read-only **Observe** mode.
- **Hardened Security Layer:** Fail-closed Bearer token authentication (`AUTOTUNE_ADMIN_TOKEN`), bounded sliding-window rate limiting (`429`), explicit CORS allowlisting (`ALLOWED_ORIGINS`), trusted-proxy IP extraction (`TRUSTED_PROXY_COUNT`), and SSRF protection with pinned-IP connections.
- **Isolated Trial Namespaces & Atomic Rollback:** Evaluates candidates in SHA256-fingerprinted ChromaDB/BM25 namespaces and automatically restores the active configuration when a candidate is rejected.
- **Low-Memory Render Free Profile:** Lazy ML imports and `AUTOTUNE_DISABLE_EMBEDDINGS=1` BM25 fallback keep startup memory well below Render Free's 512 MB limit.

---

## 3. Demo and Production Links

| Environment | URL | Branch | Notes |
| :--- | :--- | :--- | :--- |
| **Production Demo** | https://autotune-dashboard.onrender.com/ | `main` | Public landing page (`/`) and console (`/console`) defaulting to **Demo Mode** |
| **Staging** | https://autotune-2-staging.onrender.com/ | `feature/backend-security-hardening` | Pre-production verification environment |
| **GitHub Repository** | https://github.com/R1shabhCodes/AutoTune | `main` | Primary source repository (`feature/autotune-2.0` retained for rollback) |
| **RAG Finance Chatbot** | https://rag-finance-dashboard.streamlit.app/ | — | Companion Streamlit consumer app (`apps/rag_finance`) |

> **Production Demo:** [https://autotune-dashboard.onrender.com/](https://autotune-dashboard.onrender.com/) opens immediately in **Demo Mode** without waiting for backend inference or cold-starting AI models.

---

## 4. Screenshots

### Public Landing Page (`/`)
<p align="center">
  <img src="dashboard/assets/homepage.png" alt="AutoTune Public Landing Page" width="100%" />
</p>

### Instant Demo Mode Overview (`/console`)
<p align="center">
  <img src="dashboard/assets/demo.png" alt="AutoTune Console Demo Mode Overview" width="100%" />
</p>

### Experiments & Optimization Progression
<p align="center">
  <img src="dashboard/assets/experiment.png" alt="AutoTune Experiments and Optimization View" width="100%" />
</p>

---

## 5. Architecture and Technology Stack

### System Architecture

```mermaid
flowchart TD
    subgraph UI ["Frontend (React 18 + Vite 5)"]
        LP["Landing Page (/)"]
        Console["Developer Console (/console)"]
        DemoStore["Demo Mode Fixtures (dashboard/src/demo/*.json)"]
        APIClient["API Client (Memory-Only Bearer Token)"]
    end

    subgraph API ["FastAPI Backend (engine/main.py)"]
        Security["Security Layer (engine/security.py)\nBearer Auth · Rate Limiter · CORS · Trusted Proxy"]
        Routes["REST Endpoints (/health/status, /overview/summary, /run, /promotion/*)"]
        WS["WebSocket Telemetry (/ws)"]
        SPA["Static SPA Fallback (dashboard/dist)"]
    end

    subgraph CoreEngine ["AutoTune Core Engine"]
        Hybrid["HybridOptimizationEngine (Optuna TPE / Random)"]
        Diag["AgentDiagnostician (Ollama / Gemini Fallback)"]
        Eval["EvaluationService 2.0 (eval_harness.py)"]
        Promo["PromotionManager & Config Diffs"]
        Registry["AdapterRegistry & SSRF-Pinned RestRAGAdapter"]
    end

    subgraph Storage ["Storage & Indexing"]
        DB[("SQLite 3 (engine/autotune.db)")]
        Chroma[("ChromaDB Vector Store")]
        BM25["Rank-BM25 Keyword Index"]
    end

    subgraph TargetApps ["Target RAG Applications"]
        InternalRAG["Finance RAG (apps/rag_finance)"]
        ExternalRAG["Remote RAG Service (HTTP/HTTPS)"]
    end

    LP --> Console
    Console --> DemoStore
    Console --> APIClient
    APIClient --> Security
    Console --> WS
    Security --> Routes
    Routes --> CoreEngine
    CoreEngine --> DB
    CoreEngine --> Chroma
    CoreEngine --> BM25
    CoreEngine --> Registry
    Registry --> InternalRAG
    Registry --> ExternalRAG
```

### Technology Stack

- **Backend:** Python 3.10+, FastAPI, Uvicorn, SQLite 3, Pydantic v2
- **Security:** `hmac.compare_digest` Bearer auth, bounded `OrderedDict` sliding-window rate limiter, strict CORS allowlisting, pinned-IP SSRF protection (`socket.create_connection` + TLS SNI verification)
- **Optimization:** Optuna (`TPESampler`, `RandomSampler`)
- **Retrieval:** ChromaDB (vector search) + `rank-bm25` (sparse keyword fallback)
- **Inference:** Ollama (`qwen2.5:1.5b` optimizer, `llama3.2:latest` generator) with automatic failover to Google Gemini API (`GEMINI_API_KEY`)
- **Frontend:** React 18 (`^18.3.1`), Vite 5 (`^5.3.1`), Recharts (`^2.12.7`), Lucide React (`^0.395.0`)

### Repository Structure

```text
AutoTune/
├── engine/                        # FastAPI backend & optimization engine
│   ├── main.py                    # FastAPI routes, WebSocket, SPA static mount
│   ├── security.py                # Auth, rate limiting, CORS, trusted proxy IPs
│   ├── agent_loop.py              # Optimization loop coordinator
│   ├── eval_harness.py            # Evaluation harness
│   ├── config.py                  # Active configuration parameters
│   ├── db.py                      # SQLite schema & trial persistence
│   ├── models.py                  # Ollama / Gemini provider discovery & fallback
│   ├── rag_pipeline.py            # Vector + BM25 hybrid retrieval
│   ├── requirements.txt           # Backend Python dependencies
│   ├── evaluation/                # Evaluation Engine 2.0 metrics & datasets
│   ├── integrations/              # BaseRAGAdapter, RestRAGAdapter, validation.py
│   └── optimizer/                 # HybridOptimizationEngine, Optuna, PromotionManager
├── dashboard/                     # React 18 + Vite 5 frontend
│   ├── src/
│   │   ├── App.jsx                # Routing (/, /console), mode switching, Settings
│   │   ├── api/client.js          # Cached/deduplicated client & in-memory token
│   │   ├── demo/                  # Simulated JSON fixtures for Demo Mode
│   │   ├── components/            # LandingPage, Navbar, Header, Sidebar, LiveMonitor
│   │   └── views/                 # Overview, Applications, Trials, Evaluations, Promotions
│   ├── dist/                      # Production Vite build served by FastAPI
│   ├── package.json               # Frontend dependencies & scripts
│   └── vite.config.js             # Vite dev server & API/WS proxy config
├── apps/rag_finance/              # Example Finance RAG app & Streamlit UI
├── tests/                         # Automated unittest suite (68 tests)
└── README.md
```

---

## 6. How AutoTune Works

1. **Connect Target RAG Application:** Register an in-process adapter or remote REST endpoint via the Universal Adapter Protocol.
2. **Evaluate Baseline:** Run the active configuration across the tuning dataset to measure term pass rate, numerical grounding, `P50`/`P95` latency, and token usage.
3. **Diagnose & Propose:** `AgentDiagnostician` categorizes failures while Optuna samples valid parameter candidates within manifest bounds.
4. **Isolated Trial Evaluation:** Each candidate is evaluated in a separate fingerprinted ChromaDB/BM25 namespace and scored with a composite objective (`Accuracy`, `Latency`, `Tokens`).
5. **Accept / Reject & Blind Holdout Gate:** Candidates that fail validation or do not beat the baseline are rejected and reverted; qualifying candidates are checked against a blind holdout set before explicit promotion.

### Measured Example (Finance RAG 14-Question Tuning Set)

The repository includes **RAG-Finance** (`apps/rag_finance`), indexing Indian tax circulars, GST rules, RBI policy excerpts, and Union Budget 2024 documents.

| Hyperparameter | Baseline Configuration | Tuned Configuration | Observed Effect |
| :--- | :---: | :---: | :--- |
| **Chunk Size** | 200 characters | **500 characters** | Preserved complete clauses & GST tables |
| **Chunk Overlap** | 20 characters | **50 characters** | Reduced fact splitting across boundaries |
| **Top-K Retrieval** | 2 chunks | **3 chunks** | Improved recall within token budget |
| **Temperature** | 0.0 | **0.0** | Deterministic response generation |
| **Retrieval Strategy** | Vector (ChromaDB) | **Hybrid (Vector + BM25)** | Combined semantic & keyword matching |
| **Benchmark Pass Rate** | **50.0%** (7/14) | **100.0%** (14/14)* | Measured on the 14-question Finance RAG tuning set |

*\*Result applies strictly to the 14-question Finance RAG tuning dataset under local benchmark conditions. AutoTune does not guarantee universal improvements across arbitrary datasets.*

---

## 7. Demo Mode vs Live Mode

| Capability | Demo Mode (Default) | Live Mode |
| :--- | :--- | :--- |
| **Intended Audience** | Recruiters, interviewers, offline previews | Developers & operators running a live FastAPI backend |
| **Data Source** | Local JSON fixtures (`dashboard/src/demo/*.json`) | Live FastAPI REST endpoints + `/ws` WebSocket |
| **Backend Dependency** | None — loads instantly with zero API calls | Connects to same-origin FastAPI or `VITE_API_BASE_URL` |
| **Mutations (`/run`, `/promotion/*`, `/integrations/connect`)** | Blocked client-side with clear simulated labels | Allowed when authenticated with `AUTOTUNE_ADMIN_TOKEN` |
| **Authentication** | Not required | Session-only Bearer token entered in **System Settings** (kept strictly in JS memory) |

---

## 8. Installation and Local Setup

### Prerequisites
- Python 3.10+
- Node.js 18+ and npm (optional, if modifying frontend source)
- Optional: [Ollama](https://ollama.ai/) for local LLM inference

### Setup Steps

```powershell
git clone https://github.com/R1shabhCodes/AutoTune.git
cd AutoTune

# Create and activate virtual environment
python -m venv .venv
.venv\Scripts\activate      # Windows
# source .venv/bin/activate  # macOS / Linux

# Install backend dependencies
pip install -r engine/requirements.txt
```

If using local Ollama inference:
```bash
ollama pull qwen2.5:1.5b
ollama pull llama3.2:latest
```

---

## 9. Environment Variables

Configure environment variables in a local `.env` file (never commit `.env`) or in your Render service dashboard:

| Variable | Default | Required in Production | Description |
| :--- | :---: | :---: | :--- |
| `AUTOTUNE_ADMIN_TOKEN` | *None* | **Yes** | Secret Bearer token required for administrative endpoints (`/run`, `/promotion/*`, `/integrations/connect`, `/holdout_score`). Fail-closed when unset. |
| `ALLOWED_ORIGINS` | Local dev origins / `[]` hosted | **Yes** | Comma-separated explicit CORS origins (e.g. `https://autotune-dashboard.onrender.com`). Wildcards (`*`) are rejected in hosted environments. |
| `TRUSTED_PROXY_COUNT` | `0` local / `1` hosted | **Recommended (`2` on Render)** | Number of trailing trusted reverse-proxy hops in `X-Forwarded-For`. Render routes traffic through Cloudflare + Render's LB, so `2` is recommended on Render. |
| `AUTOTUNE_DISABLE_EMBEDDINGS` | `0` | **Recommended (`1` on Render Free)** | Set to `1` to disable `SentenceTransformer`/PyTorch embeddings and use `rank-bm25` keyword retrieval (~70–110 MB total RAM). |
| `PORT` | `8000` | Auto-set by Render | FastAPI HTTP listen port. |
| `OLLAMA_URL` | `http://localhost:11434` | No | Base URL for Ollama inference (note: Render cannot reach a local developer's `localhost`). |
| `GEMINI_API_KEY` | *None* | Optional | Google Gemini API key for cloud LLM fallback when Ollama is unavailable. |
| `OPTIMIZER_MODEL` | `qwen2.5:1.5b` | No | Model identifier for `AgentDiagnostician`. |
| `GENERATOR_MODEL` | `llama3.2:latest` | No | Model identifier for RAG answer generation. |
| `EMBEDDING_MODEL` | `all-MiniLM-L6-v2` | No | Sentence-transformer model name when embeddings are enabled. |

---

## 10. Running Backend and Frontend

### Run FastAPI Backend (serves API + built `dashboard/dist`)
```powershell
.venv\Scripts\uvicorn engine.main:app --host 0.0.0.0 --port 8000
```
- Public Landing Page: `http://localhost:8000/`
- Developer Console: `http://localhost:8000/console`
- Swagger API Docs: `http://localhost:8000/docs`

### Run Frontend Dev Server (optional HMR development)
```powershell
cd dashboard
npm install
npm run dev
```
Opens `http://localhost:5173/` and proxies API and `/ws` calls to `http://localhost:8000` via [dashboard/vite.config.js](dashboard/vite.config.js).

### Run Finance RAG Chatbot (optional Streamlit app)
```powershell
.venv\Scripts\streamlit run apps/rag_finance/streamlit_app.py
```

---

## 11. API and Security Overview

| Method | Endpoint | Auth | Rate Limit | Purpose |
| :--- | :--- | :---: | :---: | :--- |
| `GET` | `/` , `/console` | Public | — | Serves Landing Page and Console SPA |
| `GET` | `/health/status` | Public | — | Backend health, `auth_required`, `admin_configured`, sanitized inference telemetry |
| `GET` | `/overview/summary` | Public | — | Aggregate trial statistics from SQLite |
| `GET` | `/experiments`, `/iterations`, `/best`, `/trials/{id}/evaluations` | Public | — | Read-only experiment and trial telemetry |
| `GET` | `/integrations/adapters`, `/integrations/adapters/{id}` | Public | — | Read-only adapter manifests and status |
| `GET` | `/report/{run_id}` | Public | — | Download Markdown optimization report |
| `WS` | `/ws` | Public | — | Live optimization status & iteration stream |
| `POST` | `/run` | **Bearer** | 5 / 60s | Launch optimization study in background |
| `POST` | `/promotion/evaluate` | **Bearer** | 10 / 60s | Evaluate candidate against holdout gate |
| `POST` | `/promotion/promote` | **Bearer** | 20 / 60s | Explicitly promote candidate configuration |
| `POST` | `/integrations/connect` | **Bearer** | 20 / 60s | Register external REST RAG endpoint |
| `GET` | `/holdout_score` | **Bearer** | 10 / 60s | Run on-demand blind holdout evaluation |

### Key Security Protections
- **Fail-Closed Auth:** Unset, missing, malformed, or invalid `Authorization: Bearer` tokens return `401` on all administrative endpoints.
- **Frontend Token Hygiene:** In Live Mode, the admin token is entered in **System Settings**, stored strictly in JavaScript memory (`_adminToken`), cleared on HTTP `401` or when switching back to Demo Mode, and never written to `localStorage`, `sessionStorage`, or URLs.
- **SSRF Protection:** `RestRAGAdapter` disables `localhost`/private IP ranges by default in hosted environments, blocks cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`), resolves DNS and **pins the validated IP at `socket.create_connection` time** (closing DNS rebinding TOCTOU while preserving TLS SNI/certificate verification), and revalidates redirect hops.
- **SPA Path Containment:** Static file serving resolves canonical paths via `os.path.realpath` to prevent directory traversal and symlink escapes.

---

## 12. Deployment Guide

### Render Configuration (Native Python 3)
- **Runtime:** `Python 3`
- **Root Directory:** *(blank)*
- **Build Command:** `pip install -r engine/requirements.txt`
- **Start Command:** `uvicorn engine.main:app --host 0.0.0.0 --port $PORT`
- **Production Branch:** `main` → `https://autotune-dashboard.onrender.com/`
- **Staging Branch:** `feature/backend-security-hardening` → `https://autotune-2-staging.onrender.com/`

### Operational & Reliability Notes
- **Render Free Cold Starts:** Free-tier web services spin down after inactivity; initial wake-up requests can take 30–50 seconds. Demo Mode renders immediately on the client during backend cold starts.
- **512 MB Memory Ceiling:** Set `AUTOTUNE_DISABLE_EMBEDDINGS=1` on Render Free to avoid loading PyTorch/`SentenceTransformer` weights and keep RSS memory well under 512 MB.
- **Ephemeral Disk on Render Free:** Render Free does **not** provide persistent disk storage across container restarts/redeploys—new SQLite trial writes on ephemeral storage reset on container recreation unless a Render Persistent Disk is attached.
- **Monitoring:** Check deployment build logs, runtime logs, and restart events directly in the Render Dashboard **Events** and **Logs** tabs, and verify `/health/status` returns `200` with `auth_required: true` and `admin_configured: true`.

---

## 13. Testing

Run the full backend test suite (68 tests across API compatibility, models/fallback, evaluation engine, adapters, optimization, and security):

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
```

Build and verify the frontend production bundle (`dashboard/dist`):

```powershell
npm run build --prefix dashboard
```

---

## 14. Troubleshooting

- **Backend returns `401 Unauthorized` on Run/Promote/Connect:** Set `AUTOTUNE_ADMIN_TOKEN` in Render (or local `.env`), switch to **Live Mode**, and enter the matching token in **System Settings**.
- **CORS preflight `400 Disallowed CORS origin`:** Ensure the exact frontend origin (e.g. `https://autotune-dashboard.onrender.com`) is listed in `ALLOWED_ORIGINS` without trailing slashes or wildcards.
- **Unexpected `429 Rate limit exceeded` behind Render:** Verify `TRUSTED_PROXY_COUNT=2` is set on Render so rate limiting keys by the original visitor IP rather than Cloudflare's shared edge IP.
- **Ollama shows `Unreachable` in `/health/status`:** Expected on Render if no external `OLLAMA_URL` is configured; configure `GEMINI_API_KEY` for cloud LLM proposals or run Ollama locally.
- **Slow first Live Mode response on Render:** Render Free instances cold-start after inactivity; Demo Mode remains immediately usable while the backend wakes.

---

## 15. Rollback Strategy

If a production deployment on `main` introduces a regression:
1. In the Render Dashboard for the production service, point the deploy branch back to the preserved rollback branch **`feature/autotune-2.0`** (commit `9a58e5e`) or trigger a rollback deploy to the previous known-good Render build.
2. Locally, inspect or revert without touching historical backups (`backup/live-main-ec7e411`, `backup/live-render-e6d3068` are preserved in Git).

---

## 16. Roadmap

- Prefer `True-Client-IP` / `CF-Connecting-IP` when running behind verified Cloudflare + Render proxy hops.
- External Redis-backed rate limiter for multi-worker deployments.
- Managed PostgreSQL backend option for durable multi-instance trial storage.
- Additional vector store adapters (Pinecone, Qdrant, Weaviate) and OpenTelemetry tracing hooks.

---

## 17. Contributing

1. Fork the repository and create a feature branch from `main`.
2. Run `.\.venv\Scripts\python.exe -m unittest discover -s tests -v` and `npm run build --prefix dashboard` before opening a pull request.
3. Never commit `.env` files, `AUTOTUNE_ADMIN_TOKEN` values, or runtime SQLite database edits (`engine/autotune.db`).

Licensed under the MIT License.
