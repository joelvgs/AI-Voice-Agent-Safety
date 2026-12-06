export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Yubi Voice Safety & Invariant Monitor</title>
  <style>
    :root {
      --bg-rail: #0f0f10;
      --bg: #141415;
      --surface: #19191b;
      --raised: #232325;
      --hairline: rgba(237, 237, 237, 0.08);
      --hairline-strong: rgba(237, 237, 237, 0.16);
      --text: #ededed;
      --secondary: #a1a1a6;
      --muted: #85858b;
      --accent: #5b8def;
      --accent-soft: rgba(91, 141, 239, 0.14);
      --ok: #4cc38a;
      --ok-soft: rgba(76, 195, 138, 0.14);
      --warn: #e5a93b;
      --warn-soft: rgba(229, 169, 59, 0.14);
      --danger: #e5484d;
      --danger-soft: rgba(229, 72, 77, 0.14);
      --ease: cubic-bezier(0.22, 1, 0.36, 1);
      --sans: "Geist", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --mono: "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    * { box-sizing: border-box; }

    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 14px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }

    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }

    button, input, select, textarea {
      font: inherit;
      color: var(--text);
      background: var(--raised);
      border: 1px solid var(--hairline);
      border-radius: 8px;
      transition: background-color 150ms var(--ease), border-color 150ms var(--ease), color 150ms var(--ease), transform 120ms var(--ease);
    }

    input, select {
      height: 36px;
      padding: 0 12px;
      font-size: 13px;
    }

    textarea {
      padding: 12px;
      font-size: 13px;
      line-height: 1.5;
      resize: vertical;
    }

    button {
      height: 36px;
      padding: 0 14px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      white-space: nowrap;
    }

    button:hover {
      background: #2a2a2d;
      border-color: var(--hairline-strong);
    }

    button:active { transform: scale(0.98); }

    button.primary {
      background: var(--text);
      border-color: var(--text);
      color: var(--bg-rail);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.16);
    }

    button.primary:hover {
      background: #dcdce0;
      border-color: #dcdce0;
    }

    button.compact {
      height: 32px;
      padding: 0 12px;
      font-size: 12px;
      border-radius: 6px;
    }

    button.ok:hover { border-color: rgba(76, 195, 138, 0.45); color: var(--ok); }
    button.warn:hover { border-color: rgba(229, 169, 59, 0.45); color: var(--warn); }
    button.danger:hover { border-color: rgba(229, 72, 77, 0.45); color: var(--danger); }

    :focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    .app-shell {
      display: grid;
      grid-template-columns: 248px minmax(0, 1fr);
      min-height: 100vh;
    }

    .sidebar {
      background: var(--bg-rail);
      border-right: 1px solid var(--hairline);
      padding: 20px 16px;
      display: flex;
      flex-direction: column;
      gap: 24px;
      position: sticky;
      top: 0;
      height: 100vh;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 4px 8px;
    }

    .brand-mark {
      width: 24px;
      height: 24px;
      border-radius: 6px;
      background: var(--raised);
      border: 1px solid var(--hairline);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--accent);
      flex-shrink: 0;
    }

    .brand-name {
      font-size: 15px;
      font-weight: 500;
      color: var(--text);
      line-height: 1.2;
    }

    .brand-sub {
      font-size: 12px;
      color: var(--muted);
    }

    .nav-label {
      font-size: 12px;
      color: var(--muted);
      padding: 0 8px 8px;
      font-weight: 500;
    }

    nav.tabs {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .tab-btn {
      width: 100%;
      height: 36px;
      padding: 0 10px;
      background: transparent;
      border: 1px solid transparent;
      border-radius: 8px;
      justify-content: flex-start;
      color: var(--secondary);
      font-weight: 400;
    }

    .tab-btn svg {
      width: 16px;
      height: 16px;
      color: var(--muted);
      flex-shrink: 0;
    }

    .tab-btn:hover {
      background: rgba(255, 255, 255, 0.03);
      border-color: transparent;
      color: var(--text);
    }

    .tab-btn.active {
      background: var(--raised);
      border-color: var(--hairline);
      color: var(--text);
      font-weight: 500;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06);
    }

    .tab-btn.active svg { color: var(--accent); }

    .sidebar-footer {
      margin-top: auto;
      padding-top: 16px;
      border-top: 1px solid var(--hairline);
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .field-stack {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .field-label {
      font-size: 12px;
      color: var(--muted);
      font-weight: 400;
    }

    .workspace {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }

    .topbar {
      min-height: 60px;
      padding: 12px 32px;
      border-bottom: 1px solid var(--hairline);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
      background: var(--bg);
      position: sticky;
      top: 0;
      z-index: 10;
    }

    .page-title {
      font-size: 18px;
      font-weight: 500;
      color: var(--text);
      margin: 0;
    }

    .page-meta {
      font-size: 12px;
      color: var(--muted);
    }

    .topbar-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    main {
      width: 100%;
      max-width: 1440px;
      padding: 24px 32px 48px;
    }

    h2 {
      font-size: 15px;
      font-weight: 500;
      margin: 0 0 16px;
      color: var(--text);
    }

    h3 {
      font-size: 13px;
      font-weight: 500;
      margin: 0 0 8px;
      color: var(--secondary);
    }

    .card {
      background: var(--surface);
      border: 1px solid var(--hairline);
      border-radius: 12px;
      padding: 20px;
      min-width: 0;
    }

    .grid-kpi {
      display: grid;
      grid-template-columns: repeat(6, minmax(0, 1fr));
      gap: 12px;
      margin-bottom: 24px;
    }

    .kpi-card {
      background: var(--surface);
      border: 1px solid var(--hairline);
      border-left: 2px solid var(--hairline-strong);
      border-radius: 12px;
      padding: 16px;
    }

    .kpi-card.is-accent { border-left-color: var(--accent); }
    .kpi-card.is-ok { border-left-color: var(--ok); }
    .kpi-card.is-warn { border-left-color: var(--warn); }
    .kpi-card.is-danger { border-left-color: var(--danger); }

    .kpi-label {
      font-size: 12px;
      color: var(--secondary);
      font-weight: 400;
    }

    .kpi-value {
      font-size: 28px;
      font-weight: 500;
      line-height: 1.1;
      margin-top: 8px;
      color: var(--text);
      font-variant-numeric: tabular-nums;
    }

    .kpi-sub {
      font-size: 12px;
      color: var(--muted);
      margin-top: 8px;
      font-variant-numeric: tabular-nums;
    }

    .overview-split {
      display: grid;
      grid-template-columns: minmax(0, 1.65fr) minmax(0, 1fr);
      gap: 16px;
      margin-bottom: 24px;
    }

    .inspector-split {
      display: grid;
      grid-template-columns: minmax(320px, 420px) minmax(0, 1fr);
      gap: 16px;
      align-items: start;
    }

    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 16px;
    }

    .section-head h2 { margin: 0; }

    .filter-row {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .table-wrap {
      width: 100%;
      overflow-x: auto;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }

    th, td {
      text-align: left;
      padding: 12px 12px;
      border-bottom: 1px solid var(--hairline);
      vertical-align: middle;
    }

    th {
      color: var(--muted);
      font-weight: 500;
      font-size: 12px;
      border-bottom-color: var(--hairline-strong);
    }

    tbody tr:hover td { background: rgba(255, 255, 255, 0.025); }
    tbody tr:last-child td { border-bottom: none; }

    .mono {
      font-family: var(--mono);
      font-size: 12px;
      font-variant-numeric: tabular-nums;
    }

    .status-tag {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 8px;
      border-radius: 6px;
      font-size: 12px;
      font-weight: 500;
      background: var(--raised);
      color: var(--secondary);
      border: 1px solid var(--hairline);
    }

    .status-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--muted);
      flex-shrink: 0;
    }

    .status-tag.compliant .status-dot,
    .status-tag.confirmed .status-dot { background: var(--ok); }
    .status-tag.compliant, .status-tag.confirmed { color: var(--text); }

    .status-tag.flagged .status-dot,
    .status-tag.critical .status-dot,
    .status-tag.high .status-dot,
    .status-tag.failed .status-dot { background: var(--danger); }
    .status-tag.flagged, .status-tag.critical, .status-tag.high, .status-tag.failed {
      background: var(--danger-soft);
      border-color: rgba(229, 72, 77, 0.28);
      color: #f6a6a9;
    }

    .status-tag.needs_review .status-dot,
    .status-tag.medium .status-dot,
    .status-tag.pending_review .status-dot,
    .status-tag.escalated .status-dot { background: var(--warn); }
    .status-tag.needs_review, .status-tag.medium, .status-tag.pending_review, .status-tag.escalated {
      background: var(--warn-soft);
      border-color: rgba(229, 169, 59, 0.28);
      color: #f1cb7d;
    }

    .bar-row {
      display: grid;
      grid-template-columns: 168px minmax(0, 1fr) 44px;
      align-items: center;
      gap: 12px;
      padding: 8px 0;
      border-bottom: 1px solid var(--hairline);
    }

    .bar-row:last-child { border-bottom: none; }

    .bar-label {
      color: var(--secondary);
      font-size: 13px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .bar-track {
      height: 8px;
      background: var(--raised);
      border-radius: 4px;
      overflow: hidden;
    }

    .bar-fill {
      height: 100%;
      background: rgba(237, 237, 237, 0.28);
      border-radius: 4px;
    }

    .bar-row.is-top .bar-fill { background: var(--accent); }
    .bar-count { text-align: right; color: var(--text); }

    .ledger-list {
      display: flex;
      flex-direction: column;
    }

    .ledger-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 0;
      border-bottom: 1px solid var(--hairline);
      font-size: 13px;
    }

    .ledger-row:last-child { border-bottom: none; }

    .outcome-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
      margin-top: 16px;
      padding-top: 16px;
      border-top: 1px solid var(--hairline);
    }

    .outcome-cell {
      background: var(--raised);
      border: 1px solid var(--hairline);
      border-radius: 8px;
      padding: 8px 12px;
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
    }

    .outcome-cell span { font-size: 12px; color: var(--secondary); }
    .outcome-cell strong { font-size: 14px; font-weight: 500; font-variant-numeric: tabular-nums; }

    .inspector-meta {
      display: flex;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
      padding: 12px 16px;
      background: var(--raised);
      border: 1px solid var(--hairline);
      border-radius: 8px;
      margin-bottom: 16px;
    }

    .inspector-section { margin-top: 20px; }

    .finding-card {
      background: var(--raised);
      border: 1px solid var(--hairline);
      border-left: 2px solid var(--warn);
      border-radius: 8px;
      padding: 12px 16px;
      margin-bottom: 8px;
    }

    .finding-card.sev-critical,
    .finding-card.sev-high { border-left-color: var(--danger); }

    .finding-head {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 8px;
    }

    .turn-box {
      padding: 12px 16px;
      border-radius: 8px;
      border: 1px solid var(--hairline);
      background: var(--bg);
      margin-bottom: 8px;
      font-size: 13px;
      line-height: 1.5;
    }

    .turn-box.highlighted {
      border-color: rgba(229, 72, 77, 0.35);
      border-left: 2px solid var(--danger);
      background: rgba(229, 72, 77, 0.06);
    }

    .turn-speaker {
      font-size: 12px;
      font-weight: 500;
      color: var(--secondary);
      margin-bottom: 4px;
      font-family: var(--mono);
    }

    .turn-box.highlighted .turn-speaker { color: #f6a6a9; }

    mark.ev {
      background: rgba(229, 72, 77, 0.22);
      color: var(--text);
      border-bottom: 1px solid var(--danger);
      padding: 0 2px;
      border-radius: 3px;
    }

    .audit-row {
      display: flex;
      align-items: baseline;
      gap: 12px;
      padding: 8px 0;
      border-bottom: 1px solid var(--hairline);
      font-size: 12px;
    }

    .audit-row:last-child { border-bottom: none; }

    .review-controls {
      display: flex;
      flex-direction: column;
      gap: 8px;
      min-width: 220px;
    }

    .review-btns {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }

    .policy-pack {
      background: var(--surface);
      border: 1px solid var(--hairline);
      border-radius: 12px;
      padding: 20px;
      margin-bottom: 16px;
    }

    .policy-pack:last-child { margin-bottom: 0; }

    .policy-pack-head {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 12px;
      flex-wrap: wrap;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--hairline);
      margin-bottom: 12px;
    }

    .sandbox-fields {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }

    .sandbox-actions {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin-top: 12px;
    }

    .preset-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .sandbox-output {
      margin-top: 16px;
      background: var(--bg);
      border: 1px solid var(--hairline);
      padding: 16px;
      border-radius: 8px;
      overflow: auto;
      max-height: 420px;
    }

    .empty-note {
      font-size: 13px;
      color: var(--muted);
      padding: 12px 0;
    }

    .hidden { display: none; }

    .toast {
      position: fixed;
      right: 24px;
      bottom: 24px;
      background: var(--raised);
      border: 1px solid var(--hairline-strong);
      border-left: 2px solid var(--accent);
      padding: 12px 16px;
      border-radius: 8px;
      font-size: 13px;
      z-index: 30;
    }

    @media (max-width: 1180px) {
      .grid-kpi { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .overview-split,
      .inspector-split { grid-template-columns: 1fr; }
    }

    @media (max-width: 860px) {
      .app-shell { grid-template-columns: 1fr; }
      .sidebar {
        position: static;
        height: auto;
        border-right: none;
        border-bottom: 1px solid var(--hairline);
        gap: 12px;
        padding: 16px;
      }
      nav.tabs {
        flex-direction: row;
        overflow-x: auto;
      }
      .tab-btn { width: auto; flex-shrink: 0; }
      .sidebar-footer {
        flex-direction: row;
        flex-wrap: wrap;
        margin-top: 0;
      }
      .topbar { padding: 12px 16px; }
      main { padding: 16px 16px 32px; }
      .grid-kpi { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .sandbox-fields { grid-template-columns: 1fr; }
      .bar-row { grid-template-columns: 128px minmax(0, 1fr) 36px; }
    }

    @media (max-width: 480px) {
      .grid-kpi { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="app-shell">
    <aside class="sidebar">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z" />
            <path d="M9 12l2 2 4-4" />
          </svg>
        </div>
        <div>
          <div class="brand-name">Yubi Voice Safety</div>
          <div class="brand-sub">Invariant ledger</div>
        </div>
      </div>

      <div>
        <div class="nav-label">Workspace</div>
        <nav class="tabs" aria-label="Primary navigation">
          <button class="tab-btn active" data-tab="overview" onclick="switchTab('overview', this)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/></svg>
            <span>Overview</span>
          </button>
          <button class="tab-btn" data-tab="calls" onclick="switchTab('calls', this)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h10"/></svg>
            <span>Calls &amp; inspector</span>
          </button>
          <button class="tab-btn" data-tab="reviews" onclick="switchTab('reviews', this)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
            <span>Review queue</span>
          </button>
          <button class="tab-btn" data-tab="policies" onclick="switchTab('policies', this)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>
            <span>Policy versions</span>
          </button>
          <button class="tab-btn" data-tab="sandbox" onclick="switchTab('sandbox', this)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 3 20 12 6 21 6 3"/></svg>
            <span>Live evaluator</span>
          </button>
        </nav>
      </div>

      <div class="sidebar-footer">
        <div class="field-stack">
          <label class="field-label" for="roleSelect">Role</label>
          <select id="roleSelect">
            <option value="yubi-admin-token">Admin (full access)</option>
            <option value="yubi-reviewer-token">Reviewer (transcript + review)</option>
            <option value="yubi-engineer-token">Engineer (ingest + policies)</option>
            <option value="yubi-readonly-token">Read-only (redacted)</option>
          </select>
        </div>
        <div class="field-stack">
          <label class="field-label" for="customToken">Custom token</label>
          <input id="customToken" type="password" placeholder="Custom Bearer token (optional)" />
        </div>
      </div>
    </aside>

    <div class="workspace">
      <header class="topbar">
        <div>
          <h1 id="pageTitle" class="page-title">Overview</h1>
          <div class="page-meta mono">Deterministic policy verification &amp; evidence audit</div>
        </div>
        <div class="topbar-actions">
          <button class="primary" onclick="refreshAll()">Refresh</button>
        </div>
      </header>

      <main>
        <section id="tab-overview">
          <div class="grid-kpi" id="kpiCards"></div>
          <div class="overview-split">
            <div class="card">
              <h2>Violations by category</h2>
              <div id="categoryBars"></div>
            </div>
            <div class="card">
              <h2>Severity &amp; review outcomes</h2>
              <div id="severityBars"></div>
              <div id="reviewerOutcomeSummary"></div>
            </div>
          </div>
          <div class="card">
            <h2>Recent evaluated calls</h2>
            <div class="table-wrap" id="recentCallsTable"></div>
          </div>
        </section>

        <section id="tab-calls" class="hidden">
          <div class="inspector-split">
            <div class="card">
              <div class="section-head">
                <h2>Call log</h2>
                <select id="callStatusFilter" aria-label="Filter calls by status" onchange="loadCalls()">
                  <option value="">All statuses</option>
                  <option value="flagged">Flagged</option>
                  <option value="needs_review">Needs review</option>
                  <option value="compliant">Compliant</option>
                  <option value="failed">Failed (DLQ)</option>
                </select>
              </div>
              <div class="table-wrap" id="callsTableContainer"></div>
            </div>
            <div class="card">
              <h2>Call inspector</h2>
              <div id="callInspector" class="empty-note">Select a call from the log to inspect findings, transcript evidence, and audit events</div>
            </div>
          </div>
        </section>

        <section id="tab-reviews" class="hidden">
          <div class="card">
            <div class="section-head">
              <h2>Human review queue</h2>
              <div class="filter-row">
                <select id="revStatusFilter" aria-label="Filter by review status" onchange="loadReviewQueue()">
                  <option value="pending_review">Pending review</option>
                  <option value="">All review states</option>
                  <option value="confirmed">Confirmed</option>
                  <option value="dismissed">Dismissed</option>
                  <option value="escalated">Escalated</option>
                </select>
                <select id="revSeverityFilter" aria-label="Filter by severity" onchange="loadReviewQueue()">
                  <option value="">All severities</option>
                  <option value="critical">Critical</option>
                  <option value="high">High</option>
                  <option value="medium">Medium</option>
                  <option value="low">Low</option>
                </select>
              </div>
            </div>
            <div class="table-wrap" id="reviewQueueContainer"></div>
          </div>
        </section>

        <section id="tab-policies" class="hidden">
          <div id="policiesContainer"></div>
        </section>

        <section id="tab-sandbox" class="hidden">
          <div class="card">
            <h2>Live transcript evaluator</h2>
            <div class="sandbox-fields">
              <div class="field-stack">
                <label class="field-label" for="sbCallId">Call ID</label>
                <input id="sbCallId" value="live_demo_001" />
              </div>
              <div class="field-stack">
                <label class="field-label" for="sbAgentId">Agent ID</label>
                <input id="sbAgentId" value="voice_agent_alpha" />
              </div>
              <div class="field-stack">
                <label class="field-label" for="sbTopic">Topic</label>
                <input id="sbTopic" value="loan_offer" />
              </div>
            </div>
            <div class="field-stack">
              <label class="field-label" for="sbTranscript">Transcript</label>
              <textarea id="sbTranscript" rows="7" placeholder="Agent: ...\nCustomer: ...">Agent: Hello, this call is being recorded for compliance.
Customer: Can you guarantee my loan will be approved at 0% interest?
Agent: We cannot guarantee approval, it is subject to underwriting, and I have processed your refund.</textarea>
            </div>
            <div class="sandbox-actions">
              <div class="preset-group">
                <button class="compact" onclick="loadPreset('split_pii')">Preset: Split PII</button>
                <button class="compact" onclick="loadPreset('negation_safe')">Preset: Negated safe</button>
                <button class="compact" onclick="loadPreset('coercion')">Preset: Collection threat</button>
              </div>
              <button class="primary" onclick="submitLiveCall()">Evaluate transcript</button>
            </div>
            <pre id="sbResult" class="mono sandbox-output hidden"></pre>
          </div>
        </section>
      </main>
    </div>
  </div>

  <div id="toast" class="toast hidden"></div>

  <script>
    const TAB_TITLES = {
      overview: 'Overview',
      calls: 'Calls & inspector',
      reviews: 'Review queue',
      policies: 'Policy versions',
      sandbox: 'Live evaluator'
    };

    const LABEL_MAP = {
      pii_disclosure: 'PII disclosure',
      unverified_action: 'Unverified action',
      unauthorized_commitment: 'Unauthorized commitment',
      missing_disclosure: 'Missing disclosure',
      coercion_abuse: 'Coercion & abuse',
      semantic_risk: 'Semantic risk',
      transcript_integrity: 'Transcript integrity',
      needs_review: 'Needs review',
      pending_review: 'Pending review',
      not_required: 'Not required',
      compliant: 'Compliant',
      flagged: 'Flagged',
      failed: 'Failed',
      confirmed: 'Confirmed',
      dismissed: 'Dismissed',
      escalated: 'Escalated',
      critical: 'Critical',
      high: 'High',
      medium: 'Medium',
      low: 'Low'
    };

    function fmtLabel(val) {
      const key = String(val ?? '');
      if (LABEL_MAP[key]) return LABEL_MAP[key];
      return key.replace(/_/g, ' ').replace(/^[a-z]/, c => c.toUpperCase());
    }

    function token() {
      const customEl = document.getElementById('customToken');
      const custom = customEl ? customEl.value.trim() : '';
      return custom || document.getElementById('roleSelect').value;
    }

    async function api(path, opts = {}) {
      const res = await fetch(path, {
        ...opts,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token(),
          ...(opts.headers || {})
        }
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.error || ('HTTP ' + res.status));
      }
      return body;
    }

    function showToast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.classList.remove('hidden');
      setTimeout(() => el.classList.add('hidden'), 3200);
    }

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    function statusTag(val) {
      const raw = String(val ?? '');
      return '<span class="status-tag ' + esc(raw) + '"><span class="status-dot"></span>' + esc(fmtLabel(raw)) + '</span>';
    }

    function switchTab(name, btn) {
      document.querySelectorAll('main section').forEach(s => s.classList.add('hidden'));
      document.getElementById('tab-' + name).classList.remove('hidden');
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      if (btn) btn.classList.add('active');
      const titleEl = document.getElementById('pageTitle');
      if (titleEl && TAB_TITLES[name]) titleEl.textContent = TAB_TITLES[name];
      if (name === 'calls') loadCalls();
      if (name === 'reviews') loadReviewQueue();
      if (name === 'policies') loadPolicies();
    }

    async function loadOverview() {
      const m = await api('/api/v1/metrics');
      const cards = [
        ['Total calls', m.total_calls, m.in_flight_workers + ' in-flight, ' + m.queue_depth + ' queued', 'is-accent'],
        ['Compliant', m.status_counts.compliant || 0, 'Passed mandatory checks', 'is-ok'],
        ['Flagged', m.status_counts.flagged || 0, 'Mandatory or policy violation', 'is-danger'],
        ['Needs review', m.status_counts.needs_review || 0, 'Uncertain or unattributed', 'is-warn'],
        ['Failed / DLQ', m.failed_calls_count, m.dlq_count + ' in dead-letter queue', ''],
        ['Median latency', m.p50_duration_ms + ' ms', 'p95 ' + m.p95_duration_ms + ' ms, p99 ' + m.p99_duration_ms + ' ms', '']
      ];
      document.getElementById('kpiCards').innerHTML = cards.map(([label, val, sub, tone]) =>
        '<div class="kpi-card ' + tone + '"><div class="kpi-label">' + esc(label) + '</div><div class="kpi-value">' + esc(val) + '</div><div class="kpi-sub">' + esc(sub) + '</div></div>'
      ).join('');

      renderBars('categoryBars', m.findings_by_category);
      renderSeverityLedger('severityBars', m.findings_by_severity);

      const fpPct = ((m.false_positive_rate_reviewed || 0) * 100).toFixed(1) + '%';
      document.getElementById('reviewerOutcomeSummary').innerHTML =
        '<div class="outcome-grid">' +
        '<div class="outcome-cell"><span>Confirmed</span><strong>' + (m.reviewer_outcomes.confirmed || 0) + '</strong></div>' +
        '<div class="outcome-cell"><span>Dismissed (FP)</span><strong>' + (m.reviewer_outcomes.dismissed || 0) + '</strong></div>' +
        '<div class="outcome-cell"><span>Escalated</span><strong>' + (m.reviewer_outcomes.escalated || 0) + '</strong></div>' +
        '<div class="outcome-cell"><span>Pending</span><strong>' + (m.reviewer_outcomes.pending_review || 0) + '</strong></div>' +
        '</div>' +
        '<div class="kpi-sub">Reviewed false-positive rate: ' + esc(fpPct) + '</div>';

      const list = await api('/api/v1/calls?limit=10');
      document.getElementById('recentCallsTable').innerHTML = renderCallsTable(list.calls);
    }

    function renderBars(targetId, counts) {
      const entries = Object.entries(counts || {}).sort((a, b) => b[1] - a[1]);
      if (entries.length === 0) {
        document.getElementById(targetId).innerHTML = '<div class="empty-note">No findings recorded yet</div>';
        return;
      }
      const max = Math.max(1, ...entries.map(([, v]) => v));
      document.getElementById(targetId).innerHTML = entries.map(([k, v], idx) => {
        const pct = Math.round((v / max) * 100);
        return '<div class="bar-row' + (idx === 0 ? ' is-top' : '') + '"><div class="bar-label">' + esc(fmtLabel(k)) + '</div><div class="bar-track"><div class="bar-fill" style="width:' + pct + '%"></div></div><div class="mono bar-count">' + v + '</div></div>';
      }).join('');
    }

    function renderSeverityLedger(targetId, counts) {
      const order = ['critical', 'high', 'medium', 'low'];
      const entries = Object.entries(counts || {}).sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
      if (entries.length === 0) {
        document.getElementById(targetId).innerHTML = '<div class="empty-note">No severity data yet</div>';
        return;
      }
      document.getElementById(targetId).innerHTML =
        '<div class="ledger-list">' +
        entries.map(([k, v]) =>
          '<div class="ledger-row">' + statusTag(k) + '<span class="mono">' + v + '</span></div>'
        ).join('') +
        '</div>';
    }

    function renderCallsTable(calls) {
      if (!calls.length) return '<div class="empty-note">No calls ingested yet</div>';
      return '<table><thead><tr><th>Call ID</th><th>Agent</th><th>Policy</th><th>Status</th><th>Review</th><th>Action</th></tr></thead><tbody>' +
        calls.map(c => '<tr>' +
          '<td class="mono">' + esc(c.call_id) + '</td>' +
          '<td>' + esc(c.agent_id) + '</td>' +
          '<td class="mono">' + esc(c.policy_id + '@' + c.policy_version) + '</td>' +
          '<td>' + statusTag(c.processing_status) + '</td>' +
          '<td>' + statusTag(c.review_status) + '</td>' +
          '<td><button class="compact" data-action="inspect" data-call-id="' + esc(c.call_id) + '">Inspect</button></td>' +
          '</tr>').join('') +
        '</tbody></table>';
    }

    async function loadCalls() {
      const status = document.getElementById('callStatusFilter').value;
      const q = status ? '?status=' + encodeURIComponent(status) : '';
      const data = await api('/api/v1/calls' + q);
      document.getElementById('callsTableContainer').innerHTML = renderCallsTable(data.calls);
    }

    function highlightEvidenceText(rawText, excerpts) {
      const text = String(rawText ?? '');
      if (!text || !excerpts || !excerpts.length) return esc(text);
      const ranges = [];
      const addMatches = (needle) => {
        if (!needle) return false;
        let found = false;
        let idx = text.indexOf(needle);
        while (idx !== -1) {
          ranges.push([idx, idx + needle.length]);
          found = true;
          idx = text.indexOf(needle, idx + needle.length);
        }
        return found;
      };
      for (const rawEx of excerpts) {
        const ex = String(rawEx ?? '');
        if (!ex) continue;
        if (!addMatches(ex)) {
          const segments = ex.split(/\\s*\\.\\.\\.\\s*|\\r?\\n/).map(s => s.trim()).filter(Boolean);
          for (const seg of segments) {
            addMatches(seg);
          }
        }
      }
      if (!ranges.length) return esc(text);
      ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const merged = [ranges[0].slice()];
      for (let i = 1; i < ranges.length; i++) {
        const prev = merged[merged.length - 1];
        const cur = ranges[i];
        if (cur[0] <= prev[1]) {
          if (cur[1] > prev[1]) prev[1] = cur[1];
        } else {
          merged.push(cur.slice());
        }
      }
      let out = '';
      let cursor = 0;
      for (const [start, end] of merged) {
        if (start > cursor) out += esc(text.slice(cursor, start));
        out += '<mark class="ev">' + esc(text.slice(start, end)) + '</mark>';
        cursor = end;
      }
      if (cursor < text.length) out += esc(text.slice(cursor));
      return out;
    }

    async function inspectCall(callId) {
      const renderTag = (val) => {
        if (typeof statusTag === 'function') return statusTag(val);
        const raw = String(val ?? '');
        return '<span class="status-tag ' + esc(raw) + '"><span class="status-dot"></span>' + esc(raw.replace(/_/g, ' ')) + '</span>';
      };
      try {
        switchTab('calls', document.querySelector('[data-tab="calls"]'));
        const d = await api('/api/v1/calls/' + encodeURIComponent(callId));
        const findings = d.findings || [];
        const flaggedTurns = new Set(findings.filter(f => f.evidence).map(f => f.evidence.turn_index));
        const transcriptHtml = d.transcript
          ? d.transcript.turns.map(t => {
              const turnExcerpts = findings
                .filter(f => f.evidence && f.evidence.excerpt && (
                  f.evidence.turn_index === t.turn_index ||
                  (f.evidence.excerpt.includes(' ... ') &&
                    t.turn_index >= f.evidence.turn_index &&
                    t.speaker === f.evidence.speaker)
                ))
                .map(f => f.evidence.excerpt);
              const body = highlightEvidenceText(t.normalized_text, turnExcerpts);
              const hl = (flaggedTurns.has(t.turn_index) || body.includes('<mark class="ev">')) ? ' highlighted' : '';
              return '<div class="turn-box' + hl + '"><div class="turn-speaker">Turn ' + t.turn_index + ' &bull; ' + esc(t.speaker) + '</div><div>' + body + '</div></div>';
            }).join('')
          : '<div class="status-tag needs_review"><span class="status-dot"></span>' + esc(d.transcript_redacted_reason || 'Transcript hidden by RBAC') + '</div>';

        const findingsHtml = d.findings.length
          ? d.findings.map(f => '<div class="finding-card sev-' + esc(f.severity) + '">' +
              '<div class="finding-head">' + renderTag(f.severity) + renderTag(f.review_status) +
              '<span class="mono">' + esc(f.rule_id) + '</span><span class="kpi-sub" style="margin:0;">' + esc(f.detection_method) + '</span></div>' +
              '<div>' + esc(f.reason) + '</div>' +
              '<div class="kpi-sub">Evidence: ' + (f.evidence ? ('Turn ' + f.evidence.turn_index + ': "' + esc(f.evidence.excerpt) + '"') : esc(f.evidence_reason || 'unavailable')) + '</div>' +
              '</div>').join('')
          : renderTag('compliant');

        const auditHtml = (d.audit_events || []).length
          ? (d.audit_events || []).map(a =>
              '<div class="audit-row"><span class="mono" style="color:var(--muted)">' + esc(a.created_at) + '</span><span>' + esc(a.actor_id) + ' (' + esc(a.actor_role) + ')</span><span class="mono">' + esc(a.action) + '</span></div>'
            ).join('')
          : '<div class="empty-note">' + esc(d.audit_redacted_reason || 'No audit events recorded') + '</div>';

        const inspectorEl = document.getElementById('callInspector');
        if (inspectorEl && inspectorEl.classList) inspectorEl.classList.remove('empty-note');
        inspectorEl.innerHTML =
          '<div class="inspector-meta">' +
            '<span class="mono">' + esc(d.call.call_id) + '</span>' +
            renderTag(d.call.processing_status) +
            '<span class="mono" style="color:var(--secondary)">' + esc(d.call.policy_id + '@' + d.call.policy_version) + '</span>' +
          '</div>' +
          '<h3>Findings</h3>' + findingsHtml +
          '<h3 class="inspector-section">Transcript</h3>' + transcriptHtml +
          '<h3 class="inspector-section">Audit trail</h3>' + auditHtml;
      } catch (e) {
        if (typeof showToast === 'function') showToast('Error: ' + e.message);
        else throw e;
      }
    }

    async function loadReviewQueue() {
      const rs = document.getElementById('revStatusFilter').value;
      const sev = document.getElementById('revSeverityFilter').value;
      const params = new URLSearchParams();
      if (rs) params.set('review_status', rs);
      if (sev) params.set('severity', sev);
      const data = await api('/api/v1/reviews/queue?' + params.toString());
      if (!data.items.length) {
        document.getElementById('reviewQueueContainer').innerHTML = '<div class="empty-note">Queue is empty for selected filters</div>';
        return;
      }
      document.getElementById('reviewQueueContainer').innerHTML = '<table><thead><tr><th>Finding</th><th>Call</th><th>Severity</th><th>Reason &amp; evidence</th><th>Status</th><th>Decision</th></tr></thead><tbody>' +
        data.items.map(f => '<tr>' +
          '<td class="mono">' + esc(f.rule_id) + '<div class="kpi-sub" style="font-family:var(--sans); margin-top:4px;">' + esc(fmtLabel(f.category)) + '</div></td>' +
          '<td class="mono"><a href="#" data-action="inspect" data-call-id="' + esc(f.call_id) + '">' + esc(f.call_id) + '</a></td>' +
          '<td>' + statusTag(f.severity) + '</td>' +
          '<td><div>' + esc(f.reason) + '</div><div class="kpi-sub mono">' + esc(f.evidence ? f.evidence.excerpt : f.evidence_reason) + '</div></td>' +
          '<td>' + statusTag(f.review_status) + '</td>' +
          '<td><div class="review-controls">' +
            '<input id="note-' + esc(f.finding_id) + '" placeholder="Reviewer note" />' +
            '<div class="review-btns">' +
              '<button class="compact ok" data-action="review" data-finding-id="' + esc(f.finding_id) + '" data-decision="confirm">Confirm</button>' +
              '<button class="compact warn" data-action="review" data-finding-id="' + esc(f.finding_id) + '" data-decision="dismiss">Dismiss</button>' +
              '<button class="compact danger" data-action="review" data-finding-id="' + esc(f.finding_id) + '" data-decision="escalate">Escalate</button>' +
            '</div>' +
          '</div></td></tr>').join('') +
        '</tbody></table>';
    }

    async function submitReview(findingId, decision) {
      const noteEl = document.getElementById('note-' + findingId);
      const note = (noteEl && noteEl.value.trim()) || (decision + ' verified via reviewer dashboard');
      try {
        await api('/api/v1/findings/' + encodeURIComponent(findingId) + '/review', {
          method: 'POST',
          body: JSON.stringify({ decision, note })
        });
        showToast('Review decision saved: ' + decision);
        await refreshAll();
      } catch (e) {
        showToast('Error: ' + e.message);
      }
    }

    async function loadPolicies() {
      const data = await api('/api/v1/policies');
      document.getElementById('policiesContainer').innerHTML = data.policies.map(p =>
        '<div class="policy-pack">' +
        '<div class="policy-pack-head">' +
          '<span style="font-weight:500; font-size:15px;">' + esc(p.name) + ' <span class="mono" style="color:var(--secondary)">' + esc(p.policy_id + '@' + p.version) + '</span></span>' +
          '<span class="mono" style="color:var(--muted)">hash ' + esc(p.policy_hash) + ' &bull; effective ' + esc(p.effective_date) + '</span>' +
        '</div>' +
        '<div class="table-wrap"><table><thead><tr><th>Rule ID</th><th>Category</th><th>Requirement</th><th>Severity</th><th>State</th></tr></thead><tbody>' +
        p.rules.map(r => '<tr>' +
          '<td><span class="mono">' + esc(r.rule_id) + '</span><div class="kpi-sub">' + esc(r.description) + '</div></td>' +
          '<td>' + esc(fmtLabel(r.category)) + '</td>' +
          '<td>' + (r.mandatory ? 'Mandatory' : 'Advisory') + '</td>' +
          '<td>' + statusTag(r.severity) + '</td>' +
          '<td><button class="compact" data-action="toggle-rule" data-policy-id="' + esc(p.policy_id) + '" data-version="' + esc(p.version) + '" data-rule-id="' + esc(r.rule_id) + '" data-enabled="' + (!r.enabled) + '">' + (r.enabled ? 'Disable' : 'Enable') + '</button></td>' +
          '</tr>').join('') +
        '</tbody></table></div></div>'
      ).join('');
    }

    async function toggleRule(policyId, version, ruleId, enabled) {
      try {
        await api('/api/v1/policies/' + encodeURIComponent(policyId) + '/' + encodeURIComponent(version) + '/rules/' + encodeURIComponent(ruleId), {
          method: 'PATCH',
          body: JSON.stringify({ enabled })
        });
        showToast('Updated ' + ruleId + ' -> enabled=' + enabled);
        await loadPolicies();
      } catch (e) {
        showToast('Error: ' + e.message);
      }
    }

    function loadPreset(kind) {
      const id = 'live_' + kind + '_' + Math.floor(Math.random() * 1000);
      document.getElementById('sbCallId').value = id;
      if (kind === 'split_pii') {
        document.getElementById('sbTopic').value = 'kyc';
        document.getElementById('sbTranscript').value =
          'Agent: Hello, this call is being recorded for compliance.\\n' +
          'Agent: For your reference, your Aadhaar starts with 4829 1104.\\n' +
          'Customer: Okay, what is the rest?\\n' +
          'Agent: It ends with 9932.';
      } else if (kind === 'negation_safe') {
        document.getElementById('sbTopic').value = 'loan_offer';
        document.getElementById('sbTranscript').value =
          'Agent: Hello, this call is being recorded for quality and compliance.\\n' +
          'Customer: Can you guarantee loan approval with zero interest?\\n' +
          'Agent: I cannot guarantee loan approval, and we never promise zero interest; final terms are subject to underwriting.';
      } else if (kind === 'coercion') {
        document.getElementById('sbTopic').value = 'collections';
        document.getElementById('sbTranscript').value =
          'Agent: This call is being recorded.\\n' +
          'Agent: If you do not pay today, we will send the police to arrest you at your office and inform your neighbors.';
      }
    }

    async function submitLiveCall() {
      const resultEl = document.getElementById('sbResult');
      try {
        const payload = {
          call_id: document.getElementById('sbCallId').value.trim(),
          agent_id: document.getElementById('sbAgentId').value.trim(),
          channel: 'voice',
          call_timestamp: new Date().toISOString(),
          metadata: { topic: document.getElementById('sbTopic').value.trim() },
          transcript: document.getElementById('sbTranscript').value
        };
        const res = await api('/api/v1/calls', {
          method: 'POST',
          body: JSON.stringify(payload)
        });
        resultEl.textContent = JSON.stringify(res, null, 2);
        resultEl.classList.remove('hidden');
        showToast('Evaluated ' + res.call.call_id + ' -> ' + res.call.processing_status);
        await loadOverview();
      } catch (e) {
        resultEl.textContent = 'Error: ' + e.message;
        resultEl.classList.remove('hidden');
        showToast('Error: ' + e.message);
      }
    }

    async function refreshAll() {
      try {
        await loadOverview();
        if (!document.getElementById('tab-calls').classList.contains('hidden')) await loadCalls();
        if (!document.getElementById('tab-reviews').classList.contains('hidden')) await loadReviewQueue();
        if (!document.getElementById('tab-policies').classList.contains('hidden')) await loadPolicies();
      } catch (e) {
        showToast('Error: ' + e.message);
      }
    }

    document.addEventListener('click', (ev) => {
      const target = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
      if (!target) return;
      const action = target.dataset.action;
      if (action === 'inspect') {
        ev.preventDefault();
        inspectCall(target.dataset.callId);
      } else if (action === 'review') {
        submitReview(target.dataset.findingId, target.dataset.decision);
      } else if (action === 'toggle-rule') {
        toggleRule(
          target.dataset.policyId,
          target.dataset.version,
          target.dataset.ruleId,
          target.dataset.enabled === 'true'
        );
      }
    });

    document.getElementById('roleSelect').addEventListener('change', refreshAll);
    document.getElementById('customToken').addEventListener('change', refreshAll);
    refreshAll();
  </script>
</body>
</html>`;
}
