# GPU Observability Dashboard

A modern, sleek observability dashboard for GPU infrastructure, featuring:

- **Live GPU telemetry** (utilization, memory, temperature, power trends)
- **Correlated logs** with severity and incident IDs
- **Generated alerts** from both metric thresholds and error logs
- **Incident correlation panel** linking selected logs to nearby metrics and alerts

Everything runs as a static frontend (no backend required).

## Preview Features

### 1) Telemetry & KPI Summary
- Aggregated or per-GPU telemetry views
- Time windows: **15m / 60m / 3h**
- KPI cards for utilization, VRAM use, thermals, and error-to-alert ratio
- Interactive line chart with hover tooltip

### 2) Correlated Logs
- Streaming log table with:
  - timestamp
  - severity
  - GPU
  - service
  - message
  - correlation ID
- Click any log to inspect incident context

### 3) Alert Generation Engine
- Rule-based alerting for:
  - thermal hotspots
  - VRAM pressure
  - likely power-cap throttling
  - runtime errors from logs
- Alerts include severity, status (firing/resolved), and correlation IDs

### 4) Incident Correlation
- For a selected log, the dashboard shows:
  - nearest metric snapshot
  - linked alerts in a ±5 minute window or matching correlation ID
  - computed correlation score

## Run Locally

### Option A: Open directly
Open `index.html` in a browser.

### Option B: Local static server (recommended)
From this directory:

```bash
python -m http.server 8000
```

Then open:

`http://localhost:8000`

## Files

- `index.html` – dashboard layout and sections
- `styles.css` – modern dark/glass UI, responsive layout, status styling
- `app.js` – data simulation, chart rendering, logs, alerts, and correlation logic

## Tech Stack

- HTML5
- CSS3 (glassmorphism + gradients + responsive grid)
- Vanilla JavaScript (Canvas-based chart + client-side simulation/logic)
