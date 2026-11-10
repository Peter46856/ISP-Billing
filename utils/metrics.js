'use strict';

/**
 * utils/metrics.js
 *
 * Dependency-free Prometheus text exposition. Only HTTP metrics are tracked
 * continuously; database/queue gauges are sampled at scrape time by
 * services/opsMetrics.js.
 *
 * Route labels are normalized and capped so an attacker cannot create an
 * unbounded number of time series by requesting random paths.
 */

const BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
const MAX_ROUTES = 200;
const OTHER_ROUTE = 'other';

const httpCounters = new Map();
const httpHistograms = new Map();
const seenRoutes = new Set();

function escapeLabel(value) {
    return String(value)
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n');
}

function formatLabels(labels) {
    const entries = Object.entries(labels || {}).filter(([, value]) => value !== undefined && value !== null);
    if (entries.length === 0) return '';
    return '{' + entries.map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(',') + '}';
}

function normalizeRoute(raw) {
    let pathname = String(raw || '').split('?')[0].split('#')[0];
    if (!pathname.startsWith('/')) pathname = '/' + pathname;
    const segments = pathname.split('/').filter(Boolean).map((segment) => {
        if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(segment)) return ':id';
        if (/^[0-9a-f]{16,}$/i.test(segment)) return ':id';
        if (/^\d+$/.test(segment)) return ':n';
        return segment.slice(0, 60);
    });
    const normalized = '/' + segments.slice(0, 6).join('/');
    // "|" is the internal key separator; encode it so route labels cannot
    // corrupt counters/histograms that are keyed by method|route|status.
    return (normalized === '/' ? '/' : normalized.replace(/\/$/, '')).replace(/\|/g, '%7C');
}

function routeLabel(raw) {
    const normalized = normalizeRoute(raw);
    if (seenRoutes.has(normalized) || seenRoutes.size < MAX_ROUTES) {
        seenRoutes.add(normalized);
        return normalized;
    }
    return OTHER_ROUTE;
}

function observeHttpRequest({ method, route, status, durationMs }) {
    const label = routeLabel(route);
    const httpMethod = String(method || 'GET').toUpperCase();

    const counterKey = `${httpMethod}|${label}|${status}`;
    httpCounters.set(counterKey, (httpCounters.get(counterKey) || 0) + 1);

    const histogramKey = `${httpMethod}|${label}`;
    let histogram = httpHistograms.get(histogramKey);
    if (!histogram) {
        histogram = { count: 0, sum: 0, buckets: new Array(BUCKETS.length + 1).fill(0) };
        httpHistograms.set(histogramKey, histogram);
    }
    histogram.count += 1;
    histogram.sum += Number.isFinite(durationMs) ? durationMs : 0;
    const bucketIndex = BUCKETS.findIndex((bucket) => durationMs <= bucket);
    histogram.buckets[bucketIndex === -1 ? BUCKETS.length : bucketIndex] += 1;
}

function splitKey(key) {
    const [method, ...rest] = key.split('|');
    return { method, route: rest.slice(0, -1).join('|') || rest[0] };
}

function renderHttpMetrics(lines) {
    lines.push('# HELP hotspot_http_requests_total Total HTTP requests by method, route and status.');
    lines.push('# TYPE hotspot_http_requests_total counter');
    for (const [key, value] of [...httpCounters.entries()].sort()) {
        const [method, route, status] = key.split('|');
        lines.push(`hotspot_http_requests_total${formatLabels({ method, route, status })} ${value}`);
    }

    lines.push('# HELP hotspot_http_request_duration_ms HTTP request duration in milliseconds.');
    lines.push('# TYPE hotspot_http_request_duration_ms histogram');
    for (const [key, histogram] of [...httpHistograms.entries()].sort()) {
        const { method, route } = splitKey(key);
        let cumulative = 0;
        BUCKETS.forEach((bucket, index) => {
            cumulative += histogram.buckets[index];
            lines.push(`hotspot_http_request_duration_ms_bucket${formatLabels({ method, route, le: String(bucket) })} ${cumulative}`);
        });
        lines.push(`hotspot_http_request_duration_ms_bucket${formatLabels({ method, route, le: '+Inf' })} ${histogram.count}`);
        lines.push(`hotspot_http_request_duration_ms_sum${formatLabels({ method, route })} ${histogram.sum}`);
        lines.push(`hotspot_http_request_duration_ms_count${formatLabels({ method, route })} ${histogram.count}`);
    }
}

function renderProcessMetrics(lines) {
    const memory = process.memoryUsage();
    lines.push('# HELP hotspot_process_uptime_seconds Process uptime in seconds.');
    lines.push('# TYPE hotspot_process_uptime_seconds gauge');
    lines.push(`hotspot_process_uptime_seconds ${process.uptime()}`);

    lines.push('# HELP hotspot_process_resident_memory_bytes Resident memory in bytes.');
    lines.push('# TYPE hotspot_process_resident_memory_bytes gauge');
    lines.push(`hotspot_process_resident_memory_bytes ${memory.rss}`);

    lines.push('# HELP hotspot_process_heap_used_bytes V8 heap used in bytes.');
    lines.push('# TYPE hotspot_process_heap_used_bytes gauge');
    lines.push(`hotspot_process_heap_used_bytes ${memory.heapUsed}`);

    lines.push('# HELP hotspot_nodejs_version_info Node.js version.');
    lines.push('# TYPE hotspot_nodejs_version_info gauge');
    lines.push(`hotspot_nodejs_version_info${formatLabels({ version: process.version })} 1`);
}

function renderGauge(name, help, samples = []) {
    const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`];
    for (const sample of samples) lines.push(`${name}${formatLabels(sample.labels)} ${sample.value}`);
    return lines.join('\n');
}

function renderMetrics(sections = []) {
    const lines = [];
    renderHttpMetrics(lines);
    renderProcessMetrics(lines);
    for (const section of sections) if (section) lines.push(section);
    return lines.join('\n') + '\n';
}

function resetMetrics() {
    httpCounters.clear();
    httpHistograms.clear();
    seenRoutes.clear();
}

module.exports = {
    BUCKETS,
    normalizeRoute,
    observeHttpRequest,
    renderMetrics,
    renderGauge,
    formatLabels,
    escapeLabel,
    resetMetrics,
};
