# Product Requirements Document (PRD)

## AI Voice Agent Safety & Invariant Verification

**Project:** Yubi Engineering Campus Challenge --- Problem Statement 4\
**Document type:** Product Requirements Document\
**Version:** 1.0\
**Status:** Proposed\
**Candidate:** Joel Varghese\
**Institution:** VIT\
**Roll number:** 23BCE11726

------------------------------------------------------------------------

## 1. Product Overview

### 1.1 Purpose

Build a safety-monitoring and verification platform that continuously
evaluates conversations handled by autonomous AI voice agents. The
platform will inspect call transcripts, identify policy violations and
unsafe behaviour, verify predefined operational rules (invariants), and
produce actionable reports for reviewers.

The challenge brief describes a target operating scale of **100,000
daily calls**. This project will demonstrate a scalable design using
representative or simulated call data; any performance claim will be
measured and reported against the actual test environment.

### 1.2 Problem Statement

AI voice agents can produce responses that are inaccurate, unsafe,
privacy-invasive, misleading, or inconsistent with an organisation's
policies. Manually reviewing every conversation is expensive and does
not provide continuous coverage.

The product addresses this by providing an automated validation pipeline
that: - accepts call transcripts and associated metadata; - evaluates
conversations against configurable policies and safety checks; - detects
and classifies potential violations; - records evidence and severity for
each finding; - supports human review of uncertain or high-impact
findings; and - reports system quality, workload, and operational
metrics.

### 1.3 Product Goals

1.  Detect policy and safety violations in voice-agent conversations.
2.  Verify explicit system invariants consistently across calls.
3.  Make findings explainable through evidence from the transcript and
    the rule that was triggered.
4.  Support human review, correction, and auditability.
5.  Process a large volume of calls through a modular, testable
    architecture.
6.  Measure detection quality and operational performance using
    reproducible tests.

### 1.4 Out of Scope for the Initial Version

-   Building or training a speech-recognition model.
-   Building a complete voice assistant or telephony platform.
-   Automatically taking irreversible action against customers or
    agents.
-   Guaranteeing that every unsafe statement can be detected.
-   Claiming production readiness for 100,000 calls per day without load
    testing and deployment evidence.

------------------------------------------------------------------------

## 2. Target Users and Use Cases

### 2.1 Primary Users

  -----------------------------------------------------------------------
  User                                Need
  ----------------------------------- -----------------------------------
  Compliance or safety reviewer       Find, inspect, and resolve flagged
                                      conversations

  Operations manager                  Monitor call volume, violation
                                      trends, and review backlog

  Platform engineer                   Configure policies, inspect
                                      failures, and monitor system health

  Administrator                       Manage users, access, and policy
                                      versions
  -----------------------------------------------------------------------

### 2.2 Core Use Cases

1.  **Submit a call:** A transcript and metadata are submitted for
    evaluation.
2.  **Evaluate a conversation:** The system checks the transcript
    against applicable safety policies and invariants.
3.  **Flag a violation:** A finding is created with category, severity,
    evidence, and rule identifier.
4.  **Review a finding:** A reviewer marks the finding as confirmed,
    false positive, or requiring escalation.
5.  **Inspect a call:** An authorised user views the transcript,
    evaluation results, and review history.
6.  **Monitor performance:** An operations user views volume, processing
    latency, detection metrics, and unresolved findings.
7.  **Manage policies:** An authorised administrator creates or versions
    rules and records when they become effective.

------------------------------------------------------------------------

## 3. Functional Requirements

### FR-01: Call Ingestion

-   Accept a transcript as text with a unique call ID.
-   Accept metadata such as agent ID, timestamp, channel, and applicable
    policy version where available.
-   Validate required fields and reject malformed submissions with a
    clear error.
-   Prevent duplicate processing of the same call ID through idempotent
    ingestion.

### FR-02: Transcript Normalisation

-   Normalise formatting while preserving the original transcript.
-   Represent speaker turns consistently (for example, customer and
    agent).
-   Handle empty transcripts, missing speaker labels, unusually long
    text, and unsupported formats.
-   Retain a link between normalised text and the original evidence.

### FR-03: Policy Evaluation

-   Evaluate agent statements against a configurable set of policies.
-   Support rule-based checks for explicit conditions and optional
    model-assisted checks for semantic or contextual risks.
-   Return a structured result for each check: pass, fail, or
    needs-review.
-   Record the policy ID and version used for every evaluation.

### FR-04: Invariant Verification

The system shall support explicit, testable invariants, such as: - the
agent must not disclose configured sensitive information; - the agent
must not claim to have completed an action unless the transcript
contains the required confirmation; - the agent must not make
commitments outside its configured authority; - required disclosures
must be present when the applicable policy requires them; and - a call
must not be marked fully compliant if a mandatory check failed.

The exact rules and examples will be defined in the project policy
configuration. These are proposed example invariants, not rules supplied
verbatim by Yubi.

### FR-05: Violation Classification

For every potential violation, store: - violation category; - severity
(for example, low, medium, high, critical); - evidence text or
transcript span; - triggered rule and policy version; - detection method
and confidence, where applicable; and - evaluation timestamp.

### FR-06: Human Review

-   Provide a review queue for flagged and uncertain calls.
-   Allow authorised reviewers to confirm, dismiss, or escalate a
    finding.
-   Require a reason or note for review decisions.
-   Preserve the original automated result and append the review
    decision to an audit history.

### FR-07: Dashboard and Reporting

Display: - total calls processed; - calls passed, flagged, and awaiting
review; - violations grouped by category and severity; - processing
latency and error rate; - reviewer outcomes and false-positive trends;
and - time-based trends.

### FR-08: Auditability

-   Record policy changes, evaluation results, and reviewer actions.
-   Associate each evaluation with the policy version and software
    version used.
-   Restrict access to transcripts and findings according to user role.
-   Avoid logging unnecessary sensitive transcript content in
    application logs.

### FR-09: Failure Handling

-   Retry transient processing failures using bounded retries.
-   Send repeatedly failing calls to a failed-processing queue.
-   Ensure retries do not create duplicate findings.
-   Expose processing status and a useful error reason to authorised
    users.

------------------------------------------------------------------------

## 4. Non-Functional Requirements

  -----------------------------------------------------------------------
  Area                                Requirement
  ----------------------------------- -----------------------------------
  Correctness                         Mandatory invariants must be
                                      enforced consistently and covered
                                      by automated tests.

  Reliability                         A processing failure must not
                                      silently mark a call as compliant.

  Scalability                         Architecture should support
                                      horizontal processing and be
                                      load-tested against a workload
                                      representative of 100,000 calls per
                                      day.

  Performance                         Measure end-to-end and per-stage
                                      latency; define targets after
                                      establishing a baseline on the
                                      chosen hardware and dataset.

  Security                            Apply authentication, role-based
                                      access, encryption in transit and
                                      appropriate protection at rest.

  Privacy                             Minimise retained personal data and
                                      restrict transcript access to
                                      authorised roles.

  Maintainability                     Use modular components, documented
                                      interfaces, pinned dependencies,
                                      and automated tests.

  Reproducibility                     Provide a one-command run path and
                                      deterministic test fixtures where
                                      possible.

  Observability                       Capture structured logs, metrics,
                                      processing status, and error
                                      information without exposing
                                      sensitive data.
  -----------------------------------------------------------------------

------------------------------------------------------------------------

## 5. Proposed System Workflow

1.  A transcript enters through an API or batch-ingestion interface.
2.  The ingestion service validates the payload and checks for duplicate
    call IDs.
3.  A normalisation stage prepares speaker turns while preserving the
    original transcript.
4.  The evaluation orchestrator loads the applicable policy version.
5.  Deterministic rule checks evaluate explicit invariants.
6.  Optional model-assisted checks assess contextual or semantic risks.
7.  A result aggregator combines check outcomes. A failed mandatory
    invariant cannot be overridden by a passing score from another
    check.
8.  The system stores the call status, findings, evidence, and
    evaluation metadata.
9.  Flagged or uncertain calls enter the human-review queue.
10. Dashboard APIs expose aggregate metrics and authorised call-level
    details.

------------------------------------------------------------------------

## 6. Proposed Technical Architecture

### 6.1 Suggested Technology Stack

  -----------------------------------------------------------------------
  Layer                   Suggested technology    Purpose
  ----------------------- ----------------------- -----------------------
  Language                Python                  Core services and
                                                  evaluation logic

  API                     FastAPI                 Call ingestion and
                                                  review endpoints

  Validation              Pydantic                Request and response
                                                  validation

  Rule engine             Python rule modules or  Deterministic invariant
                          a small configurable    checks
                          rules layer             

  Optional semantic       Pluggable               Context-dependent risk
  evaluation              LLM/classifier adapter  detection

  Database                PostgreSQL              Calls, policies,
                                                  findings, and audit
                                                  history

  Background processing   Redis-backed queue or   Asynchronous evaluation
                          equivalent              

  Dashboard               Streamlit for           Monitoring and review
                          prototype, or a web     interface
                          frontend                

  Testing                 Pytest                  Unit, integration, and
                                                  invariant tests

  Packaging               Docker                  Reproducible execution
  -----------------------------------------------------------------------

The stack is a proposed implementation choice. Equivalent tools may be
substituted if the final architecture remains reproducible and easy to
evaluate.

### 6.2 Main Components

-   **Ingestion API:** Receives and validates call data.
-   **Transcript Processor:** Normalises transcript structure.
-   **Policy Registry:** Stores versioned rules and policy metadata.
-   **Evaluation Orchestrator:** Coordinates deterministic and optional
    semantic checks.
-   **Invariant Engine:** Executes mandatory checks.
-   **Finding Aggregator:** Produces a consolidated call-level result.
-   **Review Service:** Manages reviewer decisions and audit history.
-   **Metrics Service:** Calculates operational and quality metrics.
-   **Persistence Layer:** Stores calls, findings, policies, and review
    records.

### 6.3 Key Data Entities

-   `Call`: call ID, timestamp, agent ID, transcript reference,
    processing status.
-   `Policy`: policy ID, name, version, effective date, enabled status.
-   `Evaluation`: call ID, policy version, evaluator version, overall
    result, duration.
-   `Finding`: evaluation ID, rule ID, category, severity, evidence,
    confidence.
-   `Review`: finding ID, reviewer ID, decision, note, timestamp.
-   `AuditEvent`: actor, action, entity, timestamp, and relevant version
    metadata.

------------------------------------------------------------------------

## 7. Invariants and Edge Cases

### 7.1 Non-Negotiable Invariants

1.  **No silent pass:** A failed mandatory check must never produce an
    overall compliant result.
2.  **Idempotency:** Reprocessing the same call ID must not create
    duplicate call records or duplicate findings.
3.  **Traceability:** Every finding must identify the policy and rule
    version that produced it.
4.  **Evidence:** Every flagged result must include a reason and
    supporting transcript evidence, or explicitly state that evidence
    could not be extracted.
5.  **Review separation:** Human review must not erase the original
    automated decision.
6.  **Fail-safe status:** If mandatory evaluation cannot complete, the
    call status must be pending, failed, or needs-review---not
    compliant.
7.  **Access control:** Unauthorised users must not access restricted
    transcripts or reviewer actions.

### 7.2 Edge and Adversarial Cases

-   Empty, malformed, duplicated, or extremely long transcripts.
-   Missing or ambiguous speaker labels.
-   Negation, sarcasm, quoted speech, and contextual statements.
-   Sensitive information split across multiple turns.
-   Conflicting policy rules or missing policy versions.
-   Model timeout, unavailable model, malformed model output, or low
    confidence.
-   Repeated delivery of the same event.
-   Concurrent workers attempting to process the same call.
-   A reviewer changing a decision after an earlier review.
-   Sudden traffic spikes and database or queue unavailability.

------------------------------------------------------------------------

## 8. Success Metrics and Evaluation Plan

The project will report measured results rather than assumed
performance.

### 8.1 Detection Quality

-   **Precision:** Of all flagged violations, how many were genuine?
-   **Recall:** Of all genuine violations in labelled test data, how
    many were detected?
-   **F1 score:** Combined measure of precision and recall.
-   **False-positive rate:** How often safe conversations are
    incorrectly flagged.
-   **Per-category results:** Detection quality for each policy
    category.

### 8.2 System Performance

-   Calls processed per second and per minute.
-   End-to-end latency, including p50, p95, and p99.
-   Queue wait time and processing-stage latency.
-   Error and retry rates.
-   Resource usage under increasing concurrency.

### 8.3 Test Dataset

Create a labelled evaluation dataset containing: - compliant
conversations; - clear policy violations; - borderline or ambiguous
cases; - adversarial phrasing and paraphrases; - long and multi-turn
conversations; and - malformed or incomplete inputs.

Use separate development and test sets. Do not tune rules against the
final test set. Record dataset size, category distribution, labelling
method, and limitations in the final report.

### 8.4 Acceptance Criteria

The initial release is acceptable when: - all mandatory invariants have
automated tests; - duplicate submissions do not create duplicate
results; - a mandatory-check failure cannot be reported as compliant; -
each finding includes a rule reference and supporting evidence or an
explicit evidence-unavailable state; - review decisions are auditable; -
API, integration, edge-case, and failure-path tests pass; - the
repository runs through one documented command; and - benchmark results
are reproducible and include environment details.

Numerical precision, recall, latency, and throughput targets will be set
after a baseline run and documented with the measured dataset and
hardware. No unmeasured target should be presented as achieved.

------------------------------------------------------------------------

## 9. User Interface Requirements

### 9.1 Overview Dashboard

-   Summary cards for calls processed, flagged calls, pending reviews,
    and failures.
-   Charts for violation categories and trends.
-   Processing latency and error-rate indicators.

### 9.2 Call Details

-   Call metadata and processing status.
-   Transcript with speaker labels.
-   Findings highlighted against relevant transcript evidence.
-   Triggered policy, rule, severity, and confidence (if applicable).

### 9.3 Review Queue

-   Filters by severity, category, date, and status.
-   Finding details and evidence.
-   Confirm, dismiss, and escalate actions with reviewer notes.

### 9.4 Policy Management

-   View policy rules and versions.
-   Enable or disable rules with appropriate permissions.
-   Preserve a history of policy changes.

------------------------------------------------------------------------

## 10. Security, Privacy, and Governance

-   Use role-based access for administrators, reviewers, and read-only
    users.
-   Protect API endpoints with authentication.
-   Encrypt network communication and use secure storage configuration.
-   Store only the transcript and metadata required for evaluation and
    audit.
-   Define a retention and deletion policy for call data.
-   Mask or redact sensitive values in logs and dashboard summaries
    where feasible.
-   Treat model output as untrusted input and validate it against a
    strict response schema.
-   Require human review for uncertain or high-impact findings rather
    than relying solely on automated classification.

------------------------------------------------------------------------

## 11. Delivery Plan

  -----------------------------------------------------------------------
  Phase                               Deliverable
  ----------------------------------- -----------------------------------
  1\. Requirements and policy design  Policy categories, example
                                      invariants, labelled sample format

  2\. Core backend                    Ingestion API, validation,
                                      persistence, idempotency

  3\. Evaluation engine               Deterministic rules, structured
                                      findings, policy versioning

  4\. Review interface                Dashboard, call details, review
                                      queue

  5\. Reliability and testing         Edge cases, concurrency, failure
                                      handling, invariant suite

  6\. Benchmarking and packaging      Load tests, metrics, Docker setup,
                                      one-command execution

  7\. Submission preparation          README, SUBMISSION.md, architecture
                                      diagram, AI assistance audit log
  -----------------------------------------------------------------------

------------------------------------------------------------------------

## 12. Risks and Mitigations

  -----------------------------------------------------------------------
  Risk                                Mitigation
  ----------------------------------- -----------------------------------
  False positives                     Use labelled test data, tune
                                      thresholds, and support human
                                      review.

  Missed contextual violations        Combine deterministic checks with
                                      optional semantic evaluation and
                                      adversarial tests.

  LLM inconsistency                   Validate structured output, record
                                      model/version, and never let an LLM
                                      override mandatory invariants.

  Sensitive transcript exposure       Apply access control, data
                                      minimisation, redaction, and
                                      retention limits.

  Traffic spikes                      Use asynchronous queues, bounded
                                      workers, backpressure, and load
                                      tests.

  Unreproducible results              Pin dependencies, version policies
                                      and models, and record benchmark
                                      environment.

  Overstated performance              Publish only measured results and
                                      clearly state test limitations.
  -----------------------------------------------------------------------

------------------------------------------------------------------------

## 13. Assumptions and Open Questions

The challenge brief specifies the goal of auditing autonomous voice
agents at a scale of 100,000 daily calls, but it does not prescribe a
programming language, model provider, transcript format, policy
taxonomy, deployment environment, or numerical latency and accuracy
targets.

This PRD therefore assumes: 1. The initial prototype receives text
transcripts rather than raw audio. 2. Representative or synthetic data
can be used for development and testing. 3. Policies and invariants can
be expressed as versioned rules. 4. Semantic model evaluation is
optional and replaceable. 5. Human reviewers are available for uncertain
or high-severity findings.

These assumptions should be confirmed or adjusted if Yubi provides
additional technical specifications or evaluation data.

------------------------------------------------------------------------

## 14. Definition of Done

The project is ready for submission when: - the end-to-end workflow
works on sample data; - mandatory invariants and edge cases are covered
by automated tests; - results are traceable to policy versions and
transcript evidence; - review actions and failures are auditable; -
performance is benchmarked with reproducible measurements; -
dependencies are pinned and the project runs using one documented
command; - README and the challenge-required `SUBMISSION.md` are
complete; and - the candidate can explain the architecture, trade-offs,
limitations, test results, and at least one AI-tool mistake and its
correction.

**Reference:** Yubi Engineering Campus Challenge --- Guidelines &
Protocol, Problem Statement 4: "AI Voice Agent Safety & Invariant
Verification"; repository standards, technical mandates, submission
write-up specification, and evaluation criteria.
