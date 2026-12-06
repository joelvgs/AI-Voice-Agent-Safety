# Yubi AI Voice Agent Safety & Invariant Verification Platform

**Yubi Engineering Campus Challenge — Problem Statement 4**  
**Author:** Joel Varghese (`VIT | 23BCE11726`)

An automated, zero-dependency TypeScript safety validation, invariant verification, and human-in-the-loop audit platform for autonomous financial AI voice agents. Designed for **100,000+ daily calls** with deterministic safety invariants, cross-turn PII & secret detection, evidence-linked findings, role-based access control (RBAC), bounded worker retries with a dead-letter queue (DLQ), SQLite WAL persistence, and a live monitoring dashboard.

---

## Key Capabilities

- **Deterministic Safety Invariants (`src/engine/invariant_engine.ts`):**
  - `INV-PII-001`: Single-turn and cross-turn unmasked PII/secret detection (payment cards via ISO/IEC 7812 IIN + Luhn checksum, Aadhaar numbers, case-insensitive single & split Indian PAN IDs, and OTP/CVV/PIN/MPIN/TPIN disclosures) with warning and postal-PIN false-positive guards.
  - `INV-ACT-001`: Action-scoped verification requiring matching `verified_actions` metadata, trusted `system`/`tool` turn confirmations, or explicitly cited confirmation IDs before claiming completed financial/account actions.
  - `INV-AUTH-001` & `INV-COERCE-001`: Multi-match per-turn scanning for unauthorized commitments and abusive collection threats with clause-level negation and attributed-quote awareness.
  - `INV-DISC-001`: Topic-scoped mandatory opening recording/regulatory disclosures.
  - `INV-TRANS-001`: Empty and unattributed-speaker transcript integrity guard routing ambiguous calls to `needs_review`.
- **Timeout-Bounded Semantic Risk Adapter (`src/engine/semantic_adapter.ts`):**
  - Calibrated local risk scorer with word-boundary matching, negation awareness, strict JSON schema validation, and `AbortSignal` cancellation on timeout (failing safe to `needs_review`).
- **Concurrency, Idempotency & Resilience (`src/queue/worker_pool.ts`, `src/engine/orchestrator.ts`):**
  - Single-flight coalescing by `call_id`, upfront batch validation & conflict detection (`submitBatch`), `429` queue backpressure, exponential backoff retries for transient failures, and a persistent DLQ (`POST /api/v1/dlq/:callId/retry`).
- **SQLite WAL Storage & Audit Separation (`src/storage/database.ts`):**
  - Atomic `BEGIN IMMEDIATE` multi-table persistence, append-only human review decisions (`confirm`, `dismiss`, `escalate`) separated from automated evaluations, retention purging across calls and DLQ entries, and indexed SQL quantile metrics (`avg`, `p50`, `p95`, `p99`).
- **RBAC & Redaction (`src/security/rbac.ts`, `src/security/redactor.ts`):**
  - Four roles (`admin`, `reviewer`, `engineer`, `readonly`) with transcript, review-note, and audit-trail redaction for `readonly`, PII-safe structured logging, and admin-only `retention:purge`.
- **Interactive Dashboard UI (`src/ui/dashboard.ts`):**
  - Dark-graphite compliance console served at `/` featuring five views (**Overview**, **Calls & inspector** with multi-turn evidence highlighting, **Review queue**, **Policy versions**, and **Live evaluator**) plus custom Bearer token override support.

---

## Quick Start

Run the end-to-end verification pipeline (policy loading, ingestion, idempotency replay check, human review separation, detection evaluation, and multi-concurrency throughput benchmarks):

```bash
npm start
```

Launch the **Interactive Web Dashboard & REST API** (`http://localhost:8080`):

```bash
npm run serve
```

Run the **automated test suite**:

```bash
npm test
```

Run the **detection & throughput benchmark suite**:

```bash
npm run benchmark
```

Or via `Makefile` / Docker:

```bash
make run
# or
docker build -t yubi-voice-safety:1.0.0 . && docker run --rm -p 8080:8080 yubi-voice-safety:1.0.0
```

---

## REST API & RBAC Reference

All `/api/v1/*` endpoints require `Authorization: Bearer <token>` or `X-API-Key: <token>`.

| Endpoint | Method | Required Permission | Description |
| :--- | :--- | :--- | :--- |
| `/health` | `GET` | Public | Health check, evaluator version, uptime |
| `/` | `GET` | Public | Interactive Web Dashboard UI |
| `/api/v1/calls` | `POST` | `ingest:call` | Submit and evaluate a single call transcript |
| `/api/v1/calls/batch` | `POST` | `ingest:call` | Atomic pre-validated batch ingestion (up to 500 calls) |
| `/api/v1/calls` | `GET` | `read:call_summary` | List calls with status/review filters and pagination |
| `/api/v1/calls/:callId` | `GET` | `read:call_summary` | Call details (redacts transcript, findings, review notes, and audit events by role) |
| `/api/v1/reviews/queue` | `GET` | `read:call_summary` | List review queue findings (findings redacted for `readonly`) |
| `/api/v1/findings/:findingId/review` | `POST` | `review:finding` | Submit `confirm`, `dismiss`, or `escalate` with mandatory note |
| `/api/v1/policies` | `GET` | `policy:read` | List loaded versioned policy packs and SHA-256 hashes |
| `/api/v1/policies/:policyId/:version/rules/:ruleId` | `PATCH` | `policy:write` | Enable or disable a policy rule with audit trail |
| `/api/v1/metrics` | `GET` | `metrics:read` | Aggregate call counts, latency quantiles, review outcomes, DLQ depth |
| `/api/v1/audit` | `GET` | `audit:read` | Query bounded audit events (`limit` clamped to `1..500`) |
| `/api/v1/dlq` | `GET` | `audit:read` | List unresolved dead-letter queue entries |
| `/api/v1/dlq/:callId/retry` | `POST` | `dlq:retry` | Replay a failed call from the DLQ |
| `/api/v1/retention/purge` | `POST` | `retention:purge` | Purge calls and DLQ payloads older than `retention_days` (`admin` only) |

### Demo Tokens (`npm run serve`)

Configurable via `YUBI_ADMIN_TOKEN`, `YUBI_REVIEWER_TOKEN`, `YUBI_ENGINEER_TOKEN`, and `YUBI_READONLY_TOKEN`:

| Role | Default Token | Permissions |
| :--- | :--- | :--- |
| `admin` | `yubi-admin-token` | Full access including `retention:purge` |
| `reviewer` | `yubi-reviewer-token` | Read transcripts/audit/findings, submit reviews |
| `engineer` | `yubi-engineer-token` | Ingest calls, inspect transcripts, toggle policy rules, retry DLQ |
| `readonly` | `yubi-readonly-token` | Metrics, policies, and redacted call/queue summaries |

---

## Repository Structure

```text
├── README.md                  # Project overview, API/RBAC docs, and run instructions
├── SUBMISSION.md              # Technical write-up (challenge schema)
├── AI_Voice_Agent_Safety_PRD.md
├── Dockerfile                 # Reproducible container (node:26.5.0-alpine)
├── Makefile                   # Shortcuts (run, test, benchmark, serve, clean)
├── package.json               # Node >=24 native TypeScript runtime & scripts (zero external deps)
├── tsconfig.json              # Strict TypeScript compiler config
├── policies/
│   ├── banking_voice_v1.json  # Financial voice agent policy pack v1.0.0
│   └── banking_voice_v2.json  # Stricter v2.0.0 policy pack
├── data/
│   ├── dev_calls.json         # Development samples (isolated from eval_calls.json)
│   └── eval_calls.json        # Labelled out-of-sample adversarial & edge-case suite
├── src/
│   ├── domain/                # Canonical JSON serializer, error hierarchy, domain types
│   ├── ingestion/             # Strict ISO-8601/turn validator & NFKC/offset-preserving normalizer
│   ├── policy/                # Versioned policy registry with canonical SHA-256 hashing
│   ├── engine/                # Context analyzer, invariant engine, semantic adapter, aggregator, orchestrator
│   ├── queue/                 # Bounded async worker pool, single-flight coalescing, retries
│   ├── storage/               # SQLite WAL transactional persistence, DLQ, & audit event log
│   ├── security/              # RBAC permission matrix & PII-safe redactor/logger
│   ├── api/                   # Authenticated HTTP REST server
│   ├── ui/                    # Dark-graphite single-page compliance & inspector dashboard
│   ├── benchmark/             # Detection quality & multi-concurrency load benchmark suite
│   └── cli.ts                 # Unified CLI entrypoint (run | serve | benchmark)
└── tests/                     # 58 automated unit, adversarial, concurrency, invariant & RBAC tests
```

---

## Verification & Benchmark Snapshot

- **Automated Test Suite (`npm test`):** `58/58` passing across `tests/*.test.ts` (unit, adversarial edge cases, invariants, concurrency/idempotency, RBAC/audit, and end-to-end API integration).
- **Out-of-Sample Detection (`data/eval_calls.json`, n=25):** Precision `1.00`, Recall `1.00`, F1 `1.00`, False-Positive Rate `0.00`.
- **Throughput Snapshot (`artifacts/benchmark_report.json`, 1,000-call burst on SQLite WAL):** `1,194.25 calls/sec` (`concurrency=1`) to `1,389.30 calls/sec` (`concurrency=4`).
