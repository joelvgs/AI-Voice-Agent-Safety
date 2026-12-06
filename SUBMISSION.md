**Submission Header:** Problem 4 – AI Voice Agent Safety & Invariant Verification  
**Candidate Name:** Joel Varghese  
**Institution & Roll Identifier:** VIT | 23BCE11726  
**GitHub Repository Link:** `<ADD_PUBLIC_GITHUB_REPO_URL_BEFORE_SUBMISSION>`  
**Target Commit Hash:** `<ADD_7_TO_40_CHAR_COMMIT_SHA_BEFORE_SUBMISSION>`

## 1. Problem Definition
Autonomous financial voice agents handling 100,000+ daily calls risk leaking PII, claiming uncompleted actions, making unauthorized financial commitments, omitting disclosures, or using coercive language. Manual auditing lacks continuous coverage, while pure LLM-as-a-judge pipelines suffer from non-determinism and silent regressions. The challenge is engineering a deterministic, auditable validation framework that enforces hard safety invariants, isolates uncertain cases for human review, and scales predictably under concurrency and failure.

## 2. Solution Approach with Usecase
1. **Ingestion:** `POST /api/v1/calls` enforces RBAC, validates payloads, and queues evaluation.
2. **Idempotent Queuing:** Bounded async workers coalesce duplicate `call_id` submissions and emit `429` backpressure when saturated.
3. **Normalization:** NFKC normalization strips zero-width obfuscation (`\u200B`) and canonicalizes speaker turns while retaining raw text and character offsets.
4. **Hybrid Evaluation:** Mandatory deterministic invariants execute first, followed by a timeout-bounded, schema-validated semantic risk adapter.
5. **Human Review:** Flagged or uncertain calls enter the review queue with highlighted evidence; reviewers confirm, dismiss, or escalate with mandatory notes.
6. **Governance:** Operations track KPIs, latency percentiles, and DLQ status; engineers toggle policy rules with immutable audit logs.

**Trade-off:** Zero external dependencies (Node.js v26.5 native TypeScript, `node:sqlite` WAL, `node:http`) were chosen over FastAPI+Postgres+Redis for sub-second container builds and reproducible one-command execution while keeping adapters modular.

## 3. User Interface Design
The web dashboard (`/`) provides five views: **Overview** (KPIs, category/severity charts, p50/p95/p99 latency, reviewed FP rate), **Call Inspector** (speaker-labelled transcript with inline highlighted evidence and audit trail, redacted for `readonly` tokens), **Review Queue** (filters + Confirm/Dismiss/Escalate), **Policy Versions** (SHA-256 policy hashes and rule toggles), and **Live Evaluator** for real-time testing.

## 4. System Architecture & Technical Approach
Compliance is modeled over check outcomes $\{\text{pass}, \text{needs\_review}, \text{fail}\}$ partitioned into mandatory deterministic invariants $\mathcal{M}$ and advisory semantic checks $\mathcal{S}$:
- **Deterministic Engine:** Uses clause-level negation and quoted-speech windowing (`isNegatedOrQuoted`), ISO/IEC 7812 IIN + Luhn checksums for payment cards, cross-turn agent sliding windows for split PII, and causal verification (`verified_actions` or confirmation IDs) for action claims.
- **Semantic Adapter:** Computes calibrated risk $1 - e^{-1.45 x}$ validated against a strict JSON schema under a timeout guard.
- **Persistence:** SQLite `WAL` (`busy_timeout=5000`) with `BEGIN IMMEDIATE` transactions enforces atomic multi-table writes across `calls`, `evaluations`, `findings`, `reviews`, and `audit_events`.

## 5. Invariants, Concurrency & Edge Conditions
Seven invariants are enforced and tested in `tests/`:
1. **No Silent Pass:** Any failed $r \in \mathcal{M}$ forces `overall_result = 'flagged'`.
2. **Idempotency:** Single-flight coalescing plus SQLite `PRIMARY KEY`/`UNIQUE(call_id)` prevent duplicate findings across 25 concurrent identical submissions.
3. **Traceability:** Findings record `policy_id`, `policy_version`, `policy_hash`, `rule_id`, and `evaluator_version`.
4. **Evidence:** Findings provide `{turn_index, speaker, char_start, char_end, excerpt}` or explicit `evidence_status = 'unavailable'`.
5. **Review Separation:** Human reviews append immutable `reviews` rows without altering automated `evaluation` or `finding.outcome`.
6. **Fail-Safe Status:** Empty/unlabelled transcripts and semantic timeouts/errors/malformed schemas route to `needs_review`; exhausted retries enter `failed` + DLQ.
7. **Access Control:** RBAC blocks unauthorized mutations (`403`), hides transcripts from `readonly` users, and redacts PII in logs.

## 6. Empirical Benchmarks & Performance Metrics
**Environment:** Node.js `v26.5.0`, `win32 x64`, 12 vCPUs (`13th Gen Intel Core i5-1335U`), `15.69 GB` RAM, disk-backed SQLite WAL (`artifacts/benchmark_report.json`).
- **Detection (`data/eval_calls.json`, n=25, isolated from `dev_calls.json`):** Precision `1.00`, Recall `1.00`, F1 `1.00`, FPR `0.00` (`tp=17, tn=8, fp=0, fn=0`).
- **25-Call Latency:** Avg `5.61 ms`, `p50=5.03 ms`, `p95=9.00 ms`, `p99=13.01 ms`.
- **1,000-Call Concurrent Burst (includes queue wait under `Promise.all`):**
  - `concurrency=1`: `1,194.25 calls/sec` (`p50=425.76 ms`, `p95=792.30 ms`, persist `0.156 ms`).
  - `concurrency=4`: **`1,389.30 calls/sec`** (~120M calls/day projected vs 100k/day target; `p50=362.37 ms`, `p95=675.66 ms`, `p99=704.54 ms`, persist `0.120 ms`, heap `+2.44 MB`).
  - `concurrency=16`: `1,330.62 calls/sec` (`p95=728.62 ms`, persist `0.123 ms`).

## 7. Trade-Off Analysis & Scalability Limits
- **Trade-off:** SQLite WAL `BEGIN IMMEDIATE` trades multi-writer concurrency for zero-infra ACID idempotency, plateauing at `~1,389 calls/sec`.
- **10x Bottlenecks & Remediation:** At 10x scale or with external LLM inference, bottlenecks shift to SQLite's single-writer lock and Node event-loop scheduling (`semantic` await rose from `0.054 ms` at c=1 to `5.878 ms` at c=16). **Remediation:** Partition ingestion over Kafka/Redis by `call_id`, move heavy scoring to worker pools/inference services, and swap SQLite for PostgreSQL (`ON CONFLICT DO NOTHING`).

## 8. AI Assistance Audit Log (Mandatory)
- **Tools Used:** Antigravity IDE (Gemini 4 Hydrogen).
- **Bug Diagnosis & Fix:** Initial AI-generated PII detection failed two adversarial cases caught during testing: (1) a 16-digit ticket reference (`9920184711023481`) coincidentally passed Luhn (`sum=70`) and triggered a false-positive card leak, and (2) an Aadhaar split across two turns with prose (`"starts with 4829 1104"` ... `"ends with 9932"`) bypassed the contiguous regex. **Fix:** Added ISO/IEC 7812 IIN prefix (`[2-6]`) with reference-context disambiguation and cross-turn digit-chunk reconstruction in `src/engine/context_analyzer.ts`, verified by `tests/adversarial_edge_cases.test.ts`.
