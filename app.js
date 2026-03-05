const GPU_MODELS = [
    { id: "gpu-0", label: "GPU-0 (NVIDIA H100)", vramGb: 80, baseUtil: 72, baseMem: 68, baseTemp: 67, powerCap: 340 },
    { id: "gpu-1", label: "GPU-1 (NVIDIA H100)", vramGb: 80, baseUtil: 66, baseMem: 61, baseTemp: 65, powerCap: 330 },
    { id: "gpu-2", label: "GPU-2 (NVIDIA A100)", vramGb: 80, baseUtil: 57, baseMem: 52, baseTemp: 62, powerCap: 300 },
    { id: "gpu-3", label: "GPU-3 (NVIDIA L40S)", vramGb: 48, baseUtil: 48, baseMem: 43, baseTemp: 58, powerCap: 250 }
];

const SERVICES = ["trainer", "inference", "scheduler", "vector-index", "dataplane"];
const ERROR_MESSAGES = [
    "cuda oom during attention kernel",
    "nvlink retransmits exceeded baseline",
    "kernel launch timeout on stream 9",
    "gradient sync stalled > 5s",
    "pod restart after gpu heartbeat miss"
];
const INFO_MESSAGES = [
    "batch processed successfully",
    "checkpoint flushed to object storage",
    "autoscaler added worker pod",
    "new model shard loaded",
    "queue depth normalized"
];

const state = {
    selectedGpu: "all",
    windowMins: 60,
    live: true,
    seriesByGpu: {},
    logs: [],
    alerts: [],
    selectedLogId: null,
    alertCoolDownByKey: new Map(),
    seq: 0
};

const refs = {
    gpuFilter: document.getElementById("gpu-filter"),
    windowFilter: document.getElementById("window-filter"),
    toggleLive: document.getElementById("toggle-live"),
    liveStatusPill: document.getElementById("live-status-pill"),
    lastUpdated: document.getElementById("last-updated"),
    kpiGrid: document.getElementById("kpi-grid"),
    logSummary: document.getElementById("log-summary"),
    logTableBody: document.getElementById("log-table-body"),
    alertSummary: document.getElementById("alert-summary"),
    alertList: document.getElementById("alert-list"),
    correlationPanel: document.getElementById("correlation-panel"),
    chartCanvas: document.getElementById("telemetry-chart"),
    chartTooltip: document.getElementById("chart-tooltip")
};

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function jitter(amount) {
    return (Math.random() * 2 - 1) * amount;
}

function randomChoice(list) {
    return list[Math.floor(Math.random() * list.length)];
}

function fmtTime(ts) {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function fmtAgo(ts) {
    const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (sec < 60) {
        return `${sec}s ago`;
    }
    if (sec < 3600) {
        return `${Math.round(sec / 60)}m ago`;
    }
    return `${Math.round(sec / 3600)}h ago`;
}

function makeId(prefix) {
    state.seq += 1;
    return `${prefix}-${state.seq.toString().padStart(5, "0")}`;
}

function initSeries() {
    const now = Date.now();
    const historyLength = 180; // minutes
    for (const gpu of GPU_MODELS) {
        const series = [];
        let util = gpu.baseUtil;
        let memoryPct = gpu.baseMem;
        let temperature = gpu.baseTemp;
        let power = gpu.powerCap * 0.7;
        for (let i = historyLength; i >= 0; i -= 1) {
            const ts = now - i * 60_000;
            util = clamp(util + jitter(6), 12, 100);
            memoryPct = clamp(memoryPct + jitter(4), 18, 100);
            temperature = clamp(temperature + jitter(1.8) + (util - 60) * 0.02, 40, 97);
            power = clamp(power + jitter(12) + (util - 50) * 0.9, gpu.powerCap * 0.3, gpu.powerCap);
            const pcieRxGb = clamp(2 + util * 0.13 + jitter(1.5), 0.2, 19);
            const pcieTxGb = clamp(1 + util * 0.1 + jitter(1.3), 0.1, 15);
            series.push({
                ts,
                utilization: util,
                memoryPct,
                temperature,
                power,
                pcieRxGb,
                pcieTxGb
            });
        }
        state.seriesByGpu[gpu.id] = series;
    }
}

function generateBootLogsAndAlerts() {
    for (let i = 0; i < 90; i += 1) {
        const ts = Date.now() - (90 - i) * 50_000;
        const gpu = randomChoice(GPU_MODELS);
        const metric = state.seriesByGpu[gpu.id][Math.max(0, state.seriesByGpu[gpu.id].length - 1 - i)];
        maybeGenerateMetricAlert(gpu, metric, ts, true);
        maybeGenerateLog(gpu, metric, ts, true);
    }
}

function initControls() {
    refs.gpuFilter.innerHTML = "";
    const allOption = document.createElement("option");
    allOption.value = "all";
    allOption.textContent = "All GPUs";
    refs.gpuFilter.appendChild(allOption);
    for (const gpu of GPU_MODELS) {
        const opt = document.createElement("option");
        opt.value = gpu.id;
        opt.textContent = gpu.label;
        refs.gpuFilter.appendChild(opt);
    }

    refs.gpuFilter.addEventListener("change", (event) => {
        state.selectedGpu = event.target.value;
        state.selectedLogId = null;
        render();
    });

    refs.windowFilter.addEventListener("change", (event) => {
        state.windowMins = Number(event.target.value);
        state.selectedLogId = null;
        render();
    });

    refs.toggleLive.addEventListener("click", () => {
        state.live = !state.live;
        refs.toggleLive.textContent = state.live ? "Pause Live" : "Resume Live";
        refs.liveStatusPill.classList.toggle("live", state.live);
        refs.liveStatusPill.classList.toggle("paused", !state.live);
        refs.liveStatusPill.textContent = state.live ? "Live Stream" : "Live Paused";
    });
}

function getWindowStart() {
    return Date.now() - state.windowMins * 60_000;
}

function selectSeriesForGpu(gpuId) {
    return (state.seriesByGpu[gpuId] || []).filter((point) => point.ts >= getWindowStart());
}

function aggregateSeriesWindow() {
    if (state.selectedGpu !== "all") {
        return selectSeriesForGpu(state.selectedGpu);
    }
    const allSeries = GPU_MODELS.map((gpu) => selectSeriesForGpu(gpu.id)).filter((series) => series.length > 0);
    if (allSeries.length === 0) {
        return [];
    }
    const len = Math.min(...allSeries.map((series) => series.length));
    const aggregate = [];
    for (let i = 0; i < len; i += 1) {
        const points = allSeries.map((series) => series[series.length - len + i]);
        aggregate.push({
            ts: points[0].ts,
            utilization: points.reduce((sum, p) => sum + p.utilization, 0) / points.length,
            memoryPct: points.reduce((sum, p) => sum + p.memoryPct, 0) / points.length,
            temperature: points.reduce((sum, p) => sum + p.temperature, 0) / points.length,
            power: points.reduce((sum, p) => sum + p.power, 0) / points.length,
            pcieRxGb: points.reduce((sum, p) => sum + p.pcieRxGb, 0) / points.length,
            pcieTxGb: points.reduce((sum, p) => sum + p.pcieTxGb, 0) / points.length
        });
    }
    return aggregate;
}

function listWindowLogs() {
    const start = getWindowStart();
    const byGpu = state.selectedGpu === "all"
        ? state.logs
        : state.logs.filter((log) => log.gpuId === state.selectedGpu);
    return byGpu.filter((log) => log.ts >= start).sort((a, b) => b.ts - a.ts).slice(0, 140);
}

function listWindowAlerts() {
    const start = getWindowStart();
    const byGpu = state.selectedGpu === "all"
        ? state.alerts
        : state.alerts.filter((alert) => alert.gpuId === state.selectedGpu);
    return byGpu.filter((alert) => alert.ts >= start).sort((a, b) => b.ts - a.ts);
}

function computeKpis(series, logs, alerts) {
    const values = series.length > 0 ? series : [{ utilization: 0, memoryPct: 0, temperature: 0, power: 0 }];
    const avgUtil = values.reduce((sum, point) => sum + point.utilization, 0) / values.length;
    const avgMemPct = values.reduce((sum, point) => sum + point.memoryPct, 0) / values.length;
    const peakTemp = Math.max(...values.map((point) => point.temperature));
    const errorCount = logs.filter((log) => ["ERROR", "CRITICAL"].includes(log.severity)).length;
    const activeAlerts = alerts.filter((alert) => alert.status === "firing").length;

    const scopeVramGb = state.selectedGpu === "all"
        ? GPU_MODELS.reduce((sum, gpu) => sum + gpu.vramGb, 0)
        : (GPU_MODELS.find((gpu) => gpu.id === state.selectedGpu)?.vramGb || 0);
    const vramUsedGb = scopeVramGb * (avgMemPct / 100);

    return [
        {
            label: "Avg GPU Utilization",
            value: `${avgUtil.toFixed(1)}%`,
            note: avgUtil > 88 ? "Sustained high load" : "Within expected envelope"
        },
        {
            label: "VRAM in Use",
            value: `${vramUsedGb.toFixed(1)} GB`,
            note: `${avgMemPct.toFixed(0)}% memory occupancy`
        },
        {
            label: "Peak Temperature",
            value: `${peakTemp.toFixed(1)}°C`,
            note: peakTemp > 84 ? "Thermal pressure detected" : "Thermals healthy"
        },
        {
            label: "Errors / Active Alerts",
            value: `${errorCount} / ${activeAlerts}`,
            note: "Correlated from logs + rules engine"
        }
    ];
}

function renderKpis(kpis) {
    refs.kpiGrid.innerHTML = "";
    for (const card of kpis) {
        const article = document.createElement("article");
        article.className = "kpi-card";
        article.innerHTML = `
            <p class="kpi-label">${card.label}</p>
            <p class="kpi-value">${card.value}</p>
            <p class="kpi-note">${card.note}</p>
        `;
        refs.kpiGrid.appendChild(article);
    }
}

function severityClass(severity) {
    const level = severity.toLowerCase();
    if (level === "warning") {
        return "warn";
    }
    return level;
}

function renderLogs(logs) {
    refs.logTableBody.innerHTML = "";
    refs.logSummary.textContent = `${logs.length} logs in selected window`;
    if (logs.length === 0) {
        const row = document.createElement("tr");
        row.innerHTML = `<td colspan="6"><p class="empty-state">No logs found in selected scope.</p></td>`;
        refs.logTableBody.appendChild(row);
        return;
    }

    for (const log of logs) {
        const row = document.createElement("tr");
        if (state.selectedLogId === log.id) {
            row.classList.add("selected");
        }
        row.innerHTML = `
            <td>${fmtTime(log.ts)}</td>
            <td><span class="severity ${severityClass(log.severity)}">${log.severity}</span></td>
            <td>${log.gpuLabel}</td>
            <td>${log.service}</td>
            <td>${log.message}</td>
            <td>${log.correlationId}</td>
        `;
        row.addEventListener("click", () => {
            state.selectedLogId = log.id;
            render();
        });
        refs.logTableBody.appendChild(row);
    }
}

function alertPillClass(alert) {
    if (alert.status === "resolved") {
        return "resolved";
    }
    if (alert.severity === "critical") {
        return "critical";
    }
    if (alert.severity === "warning") {
        return "warning";
    }
    return "info";
}

function renderAlerts(alerts) {
    refs.alertList.innerHTML = "";
    const active = alerts.filter((alert) => alert.status === "firing");
    refs.alertSummary.textContent = `${active.length} active alerts`;
    if (alerts.length === 0) {
        const li = document.createElement("li");
        li.className = "alert-item";
        li.innerHTML = `<p class="empty-state">No alerts in selected scope.</p>`;
        refs.alertList.appendChild(li);
        return;
    }

    const visible = alerts.slice(0, 90);
    for (const alert of visible) {
        const li = document.createElement("li");
        li.className = "alert-item";
        li.innerHTML = `
            <div class="alert-head">
                <span class="pill ${alertPillClass(alert)}">${alert.status === "resolved" ? "resolved" : alert.severity}</span>
                <span class="section-subtitle">${fmtAgo(alert.ts)}</span>
            </div>
            <p class="alert-title">${alert.summary}</p>
            <p class="alert-meta">${alert.gpuLabel} • ${alert.type} • corr: ${alert.correlationId}</p>
        `;
        refs.alertList.appendChild(li);
    }
}

function scoreClass(score) {
    if (score > 74) {
        return "high";
    }
    if (score > 44) {
        return "med";
    }
    return "low";
}

function correlationScore(log, metric, linkedAlerts) {
    let score = 15;
    if (["ERROR", "CRITICAL"].includes(log.severity)) {
        score += 25;
    } else if (log.severity === "WARNING") {
        score += 12;
    }
    if (metric.temperature > 84) {
        score += 20;
    }
    if (metric.memoryPct > 90) {
        score += 15;
    }
    if (metric.utilization > 92) {
        score += 12;
    }
    score += Math.min(28, linkedAlerts.length * 9);
    return clamp(Math.round(score), 0, 100);
}

function renderCorrelation(logs, alerts) {
    const selected = logs.find((log) => log.id === state.selectedLogId);
    if (!selected) {
        refs.correlationPanel.classList.add("empty");
        refs.correlationPanel.innerHTML = "<p>Choose a log row to inspect surrounding metrics and linked alerts.</p>";
        return;
    }

    refs.correlationPanel.classList.remove("empty");
    const series = state.seriesByGpu[selected.gpuId] || [];
    let nearest = series[0];
    for (const point of series) {
        if (Math.abs(point.ts - selected.ts) < Math.abs(nearest.ts - selected.ts)) {
            nearest = point;
        }
    }
    const linkedAlerts = alerts.filter((alert) => (
        alert.correlationId === selected.correlationId
        || (alert.gpuId === selected.gpuId && Math.abs(alert.ts - selected.ts) < 5 * 60_000)
    )).slice(0, 4);

    const score = correlationScore(selected, nearest, linkedAlerts);
    const linkedAlertsMarkup = linkedAlerts.length > 0
        ? linkedAlerts.map((alert) => `<p>${alert.summary} <span class="section-subtitle">(${fmtAgo(alert.ts)})</span></p>`).join("")
        : "<p>No alert links found in ±5 min window.</p>";

    refs.correlationPanel.innerHTML = `
        <div class="detail-grid">
            <article class="detail-card">
                <h3>Selected Log</h3>
                <p><strong>${selected.severity}</strong> • ${selected.service}</p>
                <p>${selected.message}</p>
                <p>${selected.gpuLabel} • ${fmtTime(selected.ts)}</p>
                <p>Correlation ID: ${selected.correlationId}</p>
            </article>
            <article class="detail-card">
                <h3>Nearest GPU Metrics</h3>
                <p>Utilization: ${nearest.utilization.toFixed(1)}%</p>
                <p>Memory: ${nearest.memoryPct.toFixed(1)}%</p>
                <p>Temperature: ${nearest.temperature.toFixed(1)}°C</p>
                <p>Power Draw: ${nearest.power.toFixed(0)} W</p>
            </article>
            <article class="detail-card">
                <h3>Correlation Score</h3>
                <p class="score ${scoreClass(score)}">${score}/100</p>
                <p>Higher values indicate stronger evidence that telemetry and logs describe the same incident.</p>
                <p>Linked alerts: ${linkedAlerts.length}</p>
            </article>
        </div>
        <article class="detail-card" style="margin-top: 0.8rem;">
            <h3>Linked Alerts</h3>
            ${linkedAlertsMarkup}
        </article>
    `;
}

function drawLine(ctx, points, color, bounds) {
    if (points.length < 2) {
        return;
    }
    ctx.beginPath();
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    points.forEach((p, idx) => {
        const x = bounds.left + (idx / (points.length - 1)) * bounds.width;
        const y = bounds.top + (1 - p / 100) * bounds.height;
        if (idx === 0) {
            ctx.moveTo(x, y);
        } else {
            ctx.lineTo(x, y);
        }
    });
    ctx.stroke();
}

function drawChart(series) {
    const canvas = refs.chartCanvas;
    const ctx = canvas.getContext("2d");
    const dpr = window.devicePixelRatio || 1;
    const cssWidth = canvas.clientWidth || 1200;
    const cssHeight = canvas.clientHeight || 360;
    canvas.width = Math.floor(cssWidth * dpr);
    canvas.height = Math.floor(cssHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);

    const bounds = { left: 48, right: cssWidth - 20, top: 20, bottom: cssHeight - 30 };
    bounds.width = bounds.right - bounds.left;
    bounds.height = bounds.bottom - bounds.top;

    ctx.strokeStyle = "rgba(148, 163, 184, 0.32)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(bounds.left, bounds.top);
    ctx.lineTo(bounds.left, bounds.bottom);
    ctx.lineTo(bounds.right, bounds.bottom);
    ctx.stroke();

    for (let i = 0; i <= 5; i += 1) {
        const y = bounds.top + (i / 5) * bounds.height;
        ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
        ctx.beginPath();
        ctx.moveTo(bounds.left, y);
        ctx.lineTo(bounds.right, y);
        ctx.stroke();
        const value = Math.round(100 - (i / 5) * 100);
        ctx.fillStyle = "rgba(148, 163, 184, 0.75)";
        ctx.font = "11px Inter, sans-serif";
        ctx.fillText(`${value}%`, 14, y + 4);
    }

    if (series.length < 2) {
        ctx.fillStyle = "rgba(148, 163, 184, 0.9)";
        ctx.font = "13px Inter, sans-serif";
        ctx.fillText("Insufficient telemetry in selected window.", bounds.left, bounds.top + 22);
        return;
    }

    drawLine(ctx, series.map((point) => point.utilization), "#22d3ee", bounds);
    drawLine(ctx, series.map((point) => point.memoryPct), "#a78bfa", bounds);
    drawLine(ctx, series.map((point) => point.temperature), "#f97316", bounds);

    ctx.fillStyle = "rgba(148, 163, 184, 0.8)";
    ctx.font = "11px Inter, sans-serif";
    for (let i = 0; i < 6; i += 1) {
        const idx = Math.floor((i / 5) * (series.length - 1));
        const point = series[idx];
        if (!point) {
            continue;
        }
        const x = bounds.left + (i / 5) * bounds.width;
        ctx.fillText(fmtTime(point.ts), x - 26, bounds.bottom + 16);
    }
}

function setupTooltip() {
    const canvas = refs.chartCanvas;
    canvas.addEventListener("mousemove", (event) => {
        const series = aggregateSeriesWindow();
        if (series.length < 2) {
            refs.chartTooltip.classList.add("hidden");
            return;
        }
        const rect = canvas.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        const idx = clamp(Math.round((x / rect.width) * (series.length - 1)), 0, series.length - 1);
        const point = series[idx];
        refs.chartTooltip.innerHTML = `
            <p><strong>${fmtTime(point.ts)}</strong></p>
            <p>Utilization: ${point.utilization.toFixed(1)}%</p>
            <p>Memory: ${point.memoryPct.toFixed(1)}%</p>
            <p>Temperature: ${point.temperature.toFixed(1)}°C</p>
        `;
        refs.chartTooltip.style.left = `${Math.min(rect.width - 185, x + 14)}px`;
        refs.chartTooltip.style.top = `${Math.max(16, y - 30)}px`;
        refs.chartTooltip.classList.remove("hidden");
    });
    canvas.addEventListener("mouseleave", () => refs.chartTooltip.classList.add("hidden"));
}

function maybeGenerateLog(gpu, metric, ts = Date.now(), backfill = false) {
    const baseRate = backfill ? 0.32 : 0.42;
    const pressure = (metric.utilization > 88 ? 0.13 : 0) + (metric.memoryPct > 90 ? 0.2 : 0) + (metric.temperature > 84 ? 0.18 : 0);
    if (Math.random() > baseRate + pressure) {
        return;
    }

    let severity = "INFO";
    if (metric.temperature > 88 || metric.memoryPct > 96) {
        severity = Math.random() > 0.32 ? "ERROR" : "WARNING";
    } else if (metric.utilization > 92) {
        severity = Math.random() > 0.6 ? "WARNING" : "INFO";
    }
    if (Math.random() > 0.985) {
        severity = "CRITICAL";
    }

    const correlationId = `${gpu.id}-${Math.floor(ts / 180000).toString(36)}`;
    const log = {
        id: makeId("log"),
        ts,
        gpuId: gpu.id,
        gpuLabel: gpu.label,
        service: randomChoice(SERVICES),
        severity,
        correlationId,
        message: severity === "INFO" ? randomChoice(INFO_MESSAGES) : randomChoice(ERROR_MESSAGES)
    };
    state.logs.push(log);
    if (state.logs.length > 1800) {
        state.logs.splice(0, state.logs.length - 1800);
    }

    if (["ERROR", "CRITICAL"].includes(severity)) {
        enqueueAlert({
            ts,
            gpuId: gpu.id,
            gpuLabel: gpu.label,
            severity: severity === "CRITICAL" ? "critical" : "warning",
            type: "log",
            summary: `Runtime ${severity.toLowerCase()} in ${log.service}: ${log.message}`,
            correlationId
        });
    }
}

function enqueueAlert(nextAlert) {
    const key = `${nextAlert.gpuId}|${nextAlert.type}|${nextAlert.summary.slice(0, 44)}`;
    const now = Date.now();
    const last = state.alertCoolDownByKey.get(key);
    if (last && now - last < 45_000) {
        return;
    }
    state.alertCoolDownByKey.set(key, now);

    state.alerts.push({
        id: makeId("alert"),
        status: "firing",
        ...nextAlert
    });

    if (state.alerts.length > 800) {
        state.alerts.splice(0, state.alerts.length - 800);
    }
}

function maybeGenerateMetricAlert(gpu, metric, ts = Date.now(), backfill = false) {
    const correlationId = `${gpu.id}-${Math.floor(ts / 180000).toString(36)}`;
    if (metric.temperature > 86 && Math.random() > (backfill ? 0.76 : 0.46)) {
        enqueueAlert({
            ts,
            gpuId: gpu.id,
            gpuLabel: gpu.label,
            severity: metric.temperature > 91 ? "critical" : "warning",
            type: "thermal",
            summary: `Thermal hotspot (${metric.temperature.toFixed(1)}°C)`,
            correlationId
        });
    }
    if (metric.memoryPct > 93 && Math.random() > (backfill ? 0.8 : 0.5)) {
        enqueueAlert({
            ts,
            gpuId: gpu.id,
            gpuLabel: gpu.label,
            severity: metric.memoryPct > 97 ? "critical" : "warning",
            type: "memory",
            summary: `VRAM pressure (${metric.memoryPct.toFixed(1)}% used)`,
            correlationId
        });
    }
    if (metric.utilization > 96 && metric.power > gpu.powerCap * 0.93 && Math.random() > 0.62) {
        enqueueAlert({
            ts,
            gpuId: gpu.id,
            gpuLabel: gpu.label,
            severity: "warning",
            type: "performance",
            summary: "Power cap throttling likely",
            correlationId
        });
    }
}

function autoResolveAlerts() {
    for (const alert of state.alerts) {
        if (alert.status === "resolved") {
            continue;
        }
        const ageMs = Date.now() - alert.ts;
        const chance = ageMs > 9 * 60_000 ? 0.045 : ageMs > 4 * 60_000 ? 0.02 : 0.004;
        if (Math.random() < chance) {
            alert.status = "resolved";
        }
    }
}

function tickData() {
    const now = Date.now();
    for (const gpu of GPU_MODELS) {
        const series = state.seriesByGpu[gpu.id];
        const prev = series[series.length - 1];
        const trend = Math.sin(now / 110_000 + gpu.baseUtil) * 3.5;
        const util = clamp(prev.utilization + jitter(5.4) + trend * 0.15, 8, 100);
        const memoryPct = clamp(prev.memoryPct + jitter(2.7) + (util > 86 ? 0.9 : -0.35), 14, 100);
        const temperature = clamp(
            prev.temperature + jitter(1.2) + (util - 66) * 0.05 + (memoryPct > 90 ? 0.4 : -0.2),
            40,
            98
        );
        const power = clamp(prev.power + jitter(8) + (util - 52) * 0.85, gpu.powerCap * 0.3, gpu.powerCap);
        const pcieRxGb = clamp(prev.pcieRxGb + jitter(0.8) + util * 0.04, 0.2, 20);
        const pcieTxGb = clamp(prev.pcieTxGb + jitter(0.6) + util * 0.03, 0.1, 16);

        const point = { ts: now, utilization: util, memoryPct, temperature, power, pcieRxGb, pcieTxGb };
        series.push(point);
        if (series.length > 240) {
            series.shift();
        }

        maybeGenerateMetricAlert(gpu, point, now, false);
        maybeGenerateLog(gpu, point, now, false);
    }
    autoResolveAlerts();
}

function render() {
    const series = aggregateSeriesWindow();
    const logs = listWindowLogs();
    const alerts = listWindowAlerts();
    renderKpis(computeKpis(series, logs, alerts));
    drawChart(series);
    renderLogs(logs);
    renderAlerts(alerts);
    renderCorrelation(logs, alerts);
    refs.lastUpdated.textContent = `Last updated: ${new Date().toLocaleTimeString()}`;
}

function bootstrap() {
    initSeries();
    generateBootLogsAndAlerts();
    initControls();
    setupTooltip();
    render();

    window.setInterval(() => {
        if (!state.live) {
            return;
        }
        tickData();
        render();
    }, 2500);

    window.addEventListener("resize", () => drawChart(aggregateSeriesWindow()));
}

bootstrap();
