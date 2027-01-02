#!/usr/bin/env node
'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
const http = require('http'), net = require('net'), crypto = require('crypto');
const { spawn } = require('child_process');
const yaml = require('js-yaml');
const { detectRegionFromName } = require('../scraper');
const DEFAULT_TARGETS = ['https://www.gstatic.com/generate_204', 'https://cp.cloudflare.com/generate_204'];
const PROJECT_CONFIG = (() => { try { return require('../config.json'); } catch (_) { return {}; } })();
const DEFAULT_MIN_QUALITY_SCORE = Number(PROJECT_CONFIG.settings && PROJECT_CONFIG.settings.minQualityScore);


function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) {
    const key = argv[i].slice(2);
    out[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return out;
}
function classifyFailure(statusCode, message) {
  const t = String(message || '').toLowerCase();
  // Prefer concrete transport/protocol evidence over the wrapper HTTP status.
  if (/timeout|timed out|deadline exceeded|context deadline/.test(t) || statusCode === 504) return 'timeout';
  if (/tls|x509|certificate|handshake/.test(t)) return 'tls_error';
  if (/auth|unauthorized|authentication|password|user name/.test(t)) return 'auth_error';
  if (/no such host|dns|lookup .* failed|name resolution/.test(t)) return 'dns_error';
  if (/connection refused|network is unreachable|no route to host|connection reset/.test(t)) return 'connect_error';
  // Mihomo /proxies/{name}/delay: 400 invalid query, 404 proxy not loaded,
  // 503 URLTest failed (node could not connect/respond), 504 test timeout.
  // Diagnostic labels only: they do not independently change node score.
  if (statusCode === 400) return 'mihomo_bad_request';
  if (statusCode === 404) return 'proxy_not_found';
  if (statusCode === 429) return 'rate_limited';
  if (statusCode === 503) return 'proxy_unavailable';
  if (statusCode >= 500) return 'mihomo_server_error';
  if (statusCode >= 400) return 'http_error';
  return 'proxy_error';
}
function median(values) {
  if (!values.length) return null;
  const a = [...values].sort((x, y) => x - y), m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
}
function wilsonLowerBound(successes, attempts, z = 1.96) {
  if (!attempts) return 0;
  const p = successes / attempts, z2 = z * z, n = attempts;
  const denominator = 1 + z2 / n;
  const center = p + z2 / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  return Math.max(0, (center - margin) / denominator);
}
function medianAbsoluteDeviation(values, center = median(values)) {
  if (!values.length || center === null) return null;
  return median(values.map(value => Math.abs(value - center)));
}
function resolveProxyRegion(proxy) {
  const explicit = String(proxy && (proxy._region || proxy.region) || '').trim().toLowerCase();
  if (explicit && explicit !== 'unknown') return { region: explicit, regionSource: 'source_metadata' };
  const inferred = detectRegionFromName(proxy && proxy.name || '');
  return inferred && inferred !== 'unknown'
    ? { region: inferred, regionSource: 'node_name' }
    : { region: 'unknown', regionSource: 'unknown' };
}
function proxySourceFingerprint(proxy) { const key=[proxy.type||'',proxy.server||'',Number(proxy.port)||'',proxy.name||''].join('|').toLowerCase(); return crypto.createHash('sha256').update(key).digest('hex'); }
function loadSourceAttribution(inputPath,proxies) { const file=path.join(path.dirname(inputPath),'source-map.json'); if(!fs.existsSync(file)) return {available:false,byFingerprint:new Map()}; try { const doc=JSON.parse(fs.readFileSync(file,'utf8')); const nodes=doc&&doc.nodes&&typeof doc.nodes==='object'?doc.nodes:{}; const byFingerprint=new Map(); for(const proxy of proxies){const fingerprint=proxySourceFingerprint(proxy);const item=nodes[fingerprint];if(item&&item.sourceId&&item.sourceHost)byFingerprint.set(fingerprint,item);} return {available:true,byFingerprint}; } catch (_) { return {available:false,byFingerprint:new Map()}; } }
function buildSourceAttributionSummary(results, available) { const matched=results.filter(node=>node.sourceId); const sourceIds=new Set(matched.map(node=>node.sourceId)); return {available:!!available,matchedNodes:matched.length,unmatchedNodes:results.length-matched.length,matchRate:results.length?Number((matched.length/results.length).toFixed(3)):0,sourceCount:sourceIds.size}; }
function aggregateFailureBySource(results,minNodes=20) { const groups={}; for(const node of results){if(!node.sourceId)continue;const g=groups[node.sourceId]||(groups[node.sourceId]={sourceId:node.sourceId,sourceHost:node.sourceHost,nodes:0,attempts:0,successes:0,failures:0,protocols:{},regions:{},failureCounts:{},byRegionProtocol:{}});g.nodes++;const protocol=String(node.protocol||node.type||'unknown').toLowerCase();g.protocols[protocol]=(g.protocols[protocol]||0)+1;const region=String(node.region||'unknown').toLowerCase();g.regions[region]=(g.regions[region]||0)+1;const dimKey=region+'|'+protocol;const dim=g.byRegionProtocol[dimKey]||(g.byRegionProtocol[dimKey]={region,protocol,nodes:0,attempts:0,successes:0,failures:0,failureCounts:{}});dim.nodes++;for(const sample of node.samples||[]){g.attempts++;dim.attempts++;if(sample.ok){g.successes++;dim.successes++;}else{g.failures++;dim.failures++;const reason=sample.failure||'unknown';g.failureCounts[reason]=(g.failureCounts[reason]||0)+1;dim.failureCounts[reason]=(dim.failureCounts[reason]||0)+1;}}}for(const g of Object.values(groups)){g.successRate=g.attempts?Number((g.successes/g.attempts).toFixed(3)):null;g.evidence=g.nodes>=minNodes?'sufficient_sample':'insufficient_sample';g.minNodes=minNodes;for(const d of Object.values(g.byRegionProtocol)){d.successRate=d.attempts?Number((d.successes/d.attempts).toFixed(3)):null;d.evidence=d.nodes>=minNodes?'sufficient_sample':'insufficient_sample';d.minNodes=minNodes;}}return Object.fromEntries(Object.entries(groups).sort((a,b)=>b[1].nodes-a[1].nodes)); }

function summarizeNode(proxy, samples, configuredTargetCount = 2) {
  const ok = samples.filter(x => x.ok), delays = ok.map(x => x.delayMs).filter(Number.isFinite);
  const attempts = samples.length, successes = ok.length;
  const rate = attempts ? successes / attempts : 0;
  const posteriorMean = attempts ? (successes + 1) / (attempts + 2) : 0;
  const confidenceLowerBound95 = wilsonLowerBound(successes, attempts);
  const latencyMs = median(delays);
  // MAD is robust to a single slow outlier; unlike max-min it does not let one spike dominate jitter.
  const jitterMs = delays.length > 1 ? medianAbsoluteDeviation(delays, latencyMs) : null;
  const targetNames = [...new Set(samples.map(x => x.target).filter(Boolean))];
  const successfulTargets = [...new Set(ok.map(x => x.target).filter(Boolean))];
  const targetCoverage = configuredTargetCount > 0 ? Math.min(1, successfulTargets.length / configuredTargetCount) : 0;
  const latencyComponent = latencyMs === null ? 0 : Math.exp(-latencyMs / 5000);
  const jitterComponent = jitterMs === null ? 0 : Math.exp(-jitterMs / 3000);
  const qualityBreakdown = {
    // Use the conservative 95% Wilson lower bound so small samples cannot earn near-perfect reliability points.
    reliability: Number((70 * confidenceLowerBound95).toFixed(2)),
    latency: Number((15 * latencyComponent).toFixed(2)),
    jitter: Number((10 * jitterComponent).toFixed(2)),
    targetCoverage: Number((5 * targetCoverage).toFixed(2))
  };
  const enoughEvidence = attempts >= 8;
  // Do not publish a numeric quality score when the minimum evidence threshold is not met.
  const qualityScore = enoughEvidence ? Math.round(Object.values(qualityBreakdown).reduce((sum, value) => sum + value, 0)) : null;
  const allTargetsPassed = configuredTargetCount >= 2 && targetNames.length >= configuredTargetCount && successfulTargets.length >= configuredTargetCount;
  let status = 'unreliable';
  if (!enoughEvidence) status = 'insufficient_data';
  else if (confidenceLowerBound95 >= 0.65 && allTargetsPassed) status = 'stable';
  else if (posteriorMean >= 0.6 && confidenceLowerBound95 >= 0.3 && allTargetsPassed) status = 'working';
  return {
    name: proxy.name, type: proxy.type, protocol: String(proxy.type || 'unknown').toLowerCase(),
    ...resolveProxyRegion(proxy), server: proxy.server, port: Number(proxy.port),
    attempts, successes, successRate: Number(rate.toFixed(3)),
    posteriorSuccessRate: Number(posteriorMean.toFixed(3)),
    confidenceLowerBound95: Number(confidenceLowerBound95.toFixed(3)),
    successfulTargets, targetCoverage: Number(targetCoverage.toFixed(3)),
    qualityScore, qualityBreakdown: enoughEvidence ? qualityBreakdown : null,
    latencyMs, latencyMinMs: delays.length ? Math.min(...delays) : null,
    latencyMaxMs: delays.length ? Math.max(...delays) : null, jitterMs,
    status,
    failures: samples.filter(x => !x.ok).map(x => x.failure),
    samples: samples.map(x => ({ round: x.round, target: x.target, ok: x.ok, delayMs: x.delayMs, failure: x.failure, statusCode: x.statusCode || null }))
  };
}
function selectQualityNodes(results, minQualityScore = 60) {
  return results.filter(x => (x.status === 'working' || x.status === 'stable') &&
    Number.isFinite(x.qualityScore) && x.qualityScore >= minQualityScore);
}
function sortByQuality(results) {
  return [...results].sort((a, b) => {
    const scoreA = Number.isFinite(a.qualityScore) ? a.qualityScore : -1;
    const scoreB = Number.isFinite(b.qualityScore) ? b.qualityScore : -1;
    if (scoreA !== scoreB) return scoreB - scoreA;
    const latencyA = Number.isFinite(a.latencyMs) ? a.latencyMs : Number.POSITIVE_INFINITY;
    const latencyB = Number.isFinite(b.latencyMs) ? b.latencyMs : Number.POSITIVE_INFINITY;
    return latencyA - latencyB || String(a.name).localeCompare(String(b.name));
  });
}
function selectTierProxies(proxies, selectedResults) {
  const selectedNames = new Set(selectedResults.map(x => x.name));
  const byName = new Map(selectedResults.map(x => [x.name, x]));
  return proxies.filter(p => selectedNames.has(p.name)).sort((a, b) => {
    const ra = byName.get(a.name), rb = byName.get(b.name);
    const scoreA = Number.isFinite(ra.qualityScore) ? ra.qualityScore : -1;
    const scoreB = Number.isFinite(rb.qualityScore) ? rb.qualityScore : -1;
    const latencyA = Number.isFinite(ra.latencyMs) ? ra.latencyMs : Number.POSITIVE_INFINITY;
    const latencyB = Number.isFinite(rb.latencyMs) ? rb.latencyMs : Number.POSITIVE_INFINITY;
    return scoreB - scoreA || latencyA - latencyB;
  });
}
function aggregateDimension(results, field) {
  const groups = new Map();
  for (const node of results) {
    const fallback = field === 'protocol' ? node.type : node._region;
    const key = String(node[field] || fallback || 'unknown').toLowerCase();
    if (!groups.has(key)) groups.set(key, { total: 0, stable: 0, working: 0, unreliable: 0, insufficientData: 0, qualityEligible: 0, scores: [] });
    const group = groups.get(key);
    group.total++;
    if (node.status === 'stable') group.stable++;
    else if (node.status === 'working') group.working++;
    else if (node.status === 'insufficient_data') group.insufficientData++;
    else group.unreliable++;
    if ((node.status === 'stable' || node.status === 'working') && Number.isFinite(node.qualityScore)) group.qualityEligible++;
    if (Number.isFinite(node.qualityScore)) group.scores.push(node.qualityScore);
  }
  return Object.fromEntries([...groups.entries()].sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0])).map(([key, value]) => [key, {
    total: value.total, stable: value.stable, working: value.working, unreliable: value.unreliable,
    insufficientData: value.insufficientData, qualityEligible: value.qualityEligible,
    meanQualityScore: value.scores.length ? Number((value.scores.reduce((sum, score) => sum + score, 0) / value.scores.length).toFixed(1)) : null
  }]));
}
function aggregateFailureDiagnostics(results) {
  const groups = {};
  for (const node of results) {
    const protocol = String(node.protocol || node.type || 'unknown').toLowerCase();
    const group = groups[protocol] || (groups[protocol] = { nodes: 0, attempts: 0, successes: 0, failures: 0, failureCounts: {} });
    group.nodes++;
    for (const sample of node.samples || []) {
      group.attempts++;
      if (sample.ok) group.successes++;
      else {
        group.failures++;
        const reason = sample.failure || 'unknown';
        group.failureCounts[reason] = (group.failureCounts[reason] || 0) + 1;
      }
    }
    group.successRate = group.attempts ? Number((group.successes / group.attempts).toFixed(3)) : null;
  }
  return groups;
}
function aggregateFailureByRegionProtocol(results, minNodes = 20) {
  const groups = new Map();
  for (const node of results) {
    const region = String(node.region || node._region || 'unknown').toLowerCase();
    const protocol = String(node.protocol || node.type || 'unknown').toLowerCase();
    const key = region + '|' + protocol;
    if (!groups.has(key)) groups.set(key, { region, protocol, nodes: 0, attempts: 0, successes: 0, failures: 0, failureCounts: {}, regionSources: {} });
    const group = groups.get(key);
    group.nodes++;
    const regionSource = String(node.regionSource || 'unknown');
    group.regionSources[regionSource] = (group.regionSources[regionSource] || 0) + 1;
    for (const sample of node.samples || []) {
      group.attempts++;
      if (sample.ok) group.successes++;
      else {
        group.failures++;
        const reason = sample.failure || 'unknown';
        group.failureCounts[reason] = (group.failureCounts[reason] || 0) + 1;
      }
    }
  }
  return Object.fromEntries([...groups.entries()].sort((a, b) => b[1].nodes - a[1].nodes || a[0].localeCompare(b[0])).map(([key, group]) => [key, {
    region: group.region, protocol: group.protocol, nodes: group.nodes, attempts: group.attempts,
    successes: group.successes, failures: group.failures,
    successRate: group.attempts ? Number((group.successes / group.attempts).toFixed(3)) : null,
    failureCounts: group.failureCounts, regionSources: group.regionSources,
    evidence: group.nodes >= minNodes ? 'sufficient_sample' : 'insufficient_sample', minNodes
  }]));
}
function buildClassificationSummary(results) {
  return { schemaVersion: 1, dimensions: {
    protocol: aggregateDimension(results, 'protocol'),
    region: aggregateDimension(results, 'region')
  } };
}
// Cross-node target diagnostics: identify a likely bad probe endpoint without
// silently treating its failures as node failures or changing quality scores.
function analyzeTargetHealth(results, targets, minSamples = 20) {
  const stats = new Map(targets.map(target => [target, { attempts: 0, successes: 0, failures: 0, failureCounts: {} }]));
  for (const node of results) for (const sample of node.samples || []) {
    if (!stats.has(sample.target)) continue;
    const item = stats.get(sample.target);
    item.attempts++;
    if (sample.ok) item.successes++;
    else {
      item.failures++;
      const reason = sample.failure || 'unknown';
      item.failureCounts[reason] = (item.failureCounts[reason] || 0) + 1;
    }
  }
  const rows = [...stats.entries()].map(([target, item]) => ({
    target, attempts: item.attempts, successes: item.successes, failures: item.failures,
    successRate: item.attempts ? Number((item.successes / item.attempts).toFixed(3)) : null,
    failureRate: item.attempts ? Number((item.failures / item.attempts).toFixed(3)) : null,
    failureCounts: item.failureCounts
  }));
  return rows.map(row => {
    const alternativeHealthy = rows.some(other => other.target !== row.target && other.attempts >= minSamples && other.successRate >= 0.5);
    const suspectedUnavailable = row.attempts >= minSamples && row.failureRate >= 0.9 && alternativeHealthy;
    return { ...row, status: row.attempts < minSamples ? 'insufficient_data' : suspectedUnavailable ? 'suspected_target_issue' : 'observed' };
  });
}


function requestJson(port, secret, requestPath, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method: 'GET',
      headers: { Authorization: 'Bearer ' + secret } }, res => {
      let body = '';
      res.setEncoding('utf8'); res.on('data', c => { body += c; });
      res.on('end', () => {
        let obj = {}; try { obj = body ? JSON.parse(body) : {}; } catch (_) {}
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const e = new Error('controller request failed'); e.statusCode = res.statusCode;
          e.safeMessage = String(obj.message || obj.error || ''); reject(e); return;
        }
        resolve(obj);
      });
    });
    req.setTimeout(timeoutMs + 1500, () => req.destroy(new Error('controller timeout')));
    req.on('error', reject); req.end();
  });
}
async function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(err => err ? reject(err) : resolve(port));
    });
  });
}
async function waitReady(port, secret, child) {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('Mihomo exited before controller became ready');
    try { const info = await requestJson(port, secret, '/version', 1000); return info.version || 'unknown'; }
    catch (_) { await new Promise(r => setTimeout(r, 300)); }
  }
  throw new Error('Mihomo controller startup timed out');
}
async function probeOne(proxy, port, secret, opts) {
  const samples = [];
  for (let round = 0; round < opts.rounds; round++) {
    for (const target of opts.targets) {
      const apiPath = '/proxies/' + encodeURIComponent(proxy.name) + '/delay?url=' +
        encodeURIComponent(target) + '&timeout=' + opts.timeoutMs + '&expected=204';
      try {
        const result = await requestJson(port, secret, apiPath, opts.timeoutMs);
        const delay = Number(result.delay);
        samples.push(Number.isFinite(delay) && delay >= 0 ? { ok: true, delayMs: delay, target, round: round + 1 } : { ok: false, failure: 'http_error', target, round: round + 1 });
      } catch (e) {
        samples.push({ ok: false, failure: classifyFailure(e.statusCode, e.safeMessage || e.message), statusCode: e.statusCode || null, target, round: round + 1 });
      }
      await new Promise(r => setTimeout(r, 100));
    }
  }
  return summarizeNode(proxy, samples, opts.targets.length);
}
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length); let next = 0;
  async function worker() {
    while (true) { const i = next++; if (i >= items.length) return; out[i] = await fn(items[i], i); }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
async function main() {
  const a = parseArgs(process.argv.slice(2));
  const input = path.resolve(a.input || 'artifacts/subs/mihomo.yaml');
  const outputDir = path.resolve(a['output-dir'] || 'artifacts/health/cloud');
  const binArg = a['mihomo-bin'] || process.env.MIHOMO_BIN;
  const bin = binArg ? path.resolve(binArg) : '';
  if (!bin || !fs.existsSync(bin)) throw new Error('Mihomo binary missing; set --mihomo-bin or MIHOMO_BIN');
  if (!fs.existsSync(input)) throw new Error('Input subscription not found: ' + input);
  const doc = yaml.load(fs.readFileSync(input, 'utf8')) || {};
  const sourceProxies = Array.isArray(doc.proxies) ? doc.proxies.filter(p => p && p.name && p.server && p.port) : [];
  const limit = Math.max(0, Number(a.limit || 0));
  const proxies = limit > 0 ? sourceProxies.slice(0, limit) : sourceProxies;
  const sourceAttribution=loadSourceAttribution(input,proxies);
  if (!proxies.length) throw new Error('No valid proxies in input subscription');
  const requestedMinScore = Number(a['min-quality-score']);
  const configuredMinScore = Number.isFinite(DEFAULT_MIN_QUALITY_SCORE) ? DEFAULT_MIN_QUALITY_SCORE : 60;
  const minQualityScore = Math.max(0, Math.min(100, Number.isFinite(requestedMinScore) ? requestedMinScore : configuredMinScore));
  const opts = {
    timeoutMs: Math.max(2000, Number(a.timeout || 8000)),
    rounds: Math.max(1, Math.min(4, Number(a.rounds || 4))),
    concurrency: Math.max(1, Math.min(50, Number(a.concurrency || 20))),
    minQualityScore,
    targets: a.targets ? String(a.targets).split(',').filter(Boolean) : DEFAULT_TARGETS
  };
  if (opts.targets.length < 2) throw new Error('At least two independent probe targets are required');
  const port = await reservePort(), secret = crypto.randomBytes(24).toString('hex');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'asfn-probe-'));
  const configPath = path.join(temp, 'config.yaml');
  const config = {
    'allow-lan': false, 'bind-address': '127.0.0.1', mode: 'rule', 'log-level': 'silent',
    'external-controller': '127.0.0.1:' + port, secret, proxies
  };
  fs.writeFileSync(configPath, yaml.dump(config, { lineWidth: -1, noRefs: true }), { mode: 0o600 });
  let child;
  try {
    child = spawn(bin, ['-d', temp, '-f', configPath], { cwd: temp, windowsHide: true, stdio: 'ignore' });
    child.on('error', () => {});
    const mihomoVersion = await waitReady(port, secret, child);
    const startedAt = new Date().toISOString(); let completed = 0;
    const results = await mapLimit(proxies, opts.concurrency, async p => {
      const result = await probeOne(p, port, secret, opts); completed++;
      const source=sourceAttribution.byFingerprint.get(proxySourceFingerprint(p)); if(source){result.sourceId=source.sourceId;result.sourceHost=source.sourceHost;}
      if (completed % 50 === 0 || completed === proxies.length) process.stdout.write('[Probe] ' + completed + '/' + proxies.length + '\r');
      return result;
    });
    process.stdout.write('\n');
    const working = sortByQuality(results.filter(x => x.status === 'working' || x.status === 'stable'));
    const stable = sortByQuality(results.filter(x => x.status === 'stable'));
    const quality = sortByQuality(selectQualityNodes(results, minQualityScore));
    const unreliable = results.filter(x => x.status === 'unreliable');
    const insufficientData = results.filter(x => x.status === 'insufficient_data');
    const qualityScores = results.map(x => x.qualityScore).filter(Number.isFinite);
    fs.mkdirSync(outputDir, { recursive: true });
    const failureCounts = {};
    for (const node of results) for (const failure of node.failures) failureCounts[failure] = (failureCounts[failure] || 0) + 1;
    const statusCounts = { stable: stable.length, working: working.length - stable.length, unreliable: unreliable.length, insufficient_data: insufficientData.length };
    const report = {
      schemaVersion: 4, mode: a.mode || 'cloud', startedAt, completedAt: new Date().toISOString(),
      mihomoVersion, source: path.basename(input),
      qualityModel: {
        name: 'asfn-health-quality-v2', range: '0-100',
        formula: '70*Wilson95LowerBound(successes,attempts) + 15*exp(-medianLatencyMs/5000) + 10*exp(-MADLatencyMs/3000) + 5*(successfulTargets/configuredTargets)',
        confidence: 'Two-sided 95% Wilson lower bound (z=1.96); repeated target requests may be correlated, so treat as a conservative evidence score, not a formal SLA guarantee',
        dispersion: 'Median absolute deviation (MAD) of successful latency samples; robust to isolated latency spikes',
        minimumAttemptsForClassification: 8,
        stableRule: 'Wilson lower bound >= 0.65 and every configured target succeeded at least once',
        workingRule: 'Beta-smoothed success rate >= 0.60, Wilson lower bound >= 0.30, and every configured target succeeded at least once'
      },
      probe: { targets: opts.targets, rounds: opts.rounds, attemptsPerNode: opts.targets.length * opts.rounds,
        timeoutMs: opts.timeoutMs, concurrency: opts.concurrency, minimumAttemptsForClassification: 8,
        minQualityScore, confidenceLevel: 0.95, stableWilsonLowerBound: 0.65, workingPosteriorSuccessRate: 0.6, workingWilsonLowerBound: 0.3 },
      summary: {
        inputTotal: sourceProxies.length, tested: results.length, total: results.length,
        working: working.length, stable: stable.length, qualityEligible: quality.length, minQualityScore,
        unreliable: unreliable.length, insufficientData: insufficientData.length,
        meanNodeSuccessRate: Number((results.reduce((sum, x) => sum + x.successRate, 0) / results.length).toFixed(3)),
        scoredNodes: qualityScores.length,
        meanQualityScore: qualityScores.length ? Number((qualityScores.reduce((sum, x) => sum + x, 0) / qualityScores.length).toFixed(1)) : null,
        medianQualityScore: median(qualityScores), statusCounts, failureCounts
      },
      sourceAttribution: buildSourceAttributionSummary(results, sourceAttribution.available),
      failureBySource: aggregateFailureBySource(results),
      nodes: results,
      classification: buildClassificationSummary(results).dimensions,
      targetHealth: analyzeTargetHealth(results, opts.targets),
      failureByProtocol: aggregateFailureDiagnostics(results),
      failureByRegionProtocol: aggregateFailureByRegionProtocol(results)
    };
    fs.writeFileSync(path.join(outputDir, 'classification.json'), JSON.stringify({
      schemaVersion: 2, generatedAt: report.completedAt, mode: report.mode,
      inputTotal: report.summary.inputTotal, tested: report.summary.tested,
      dimensions: report.classification,
      sourceAttribution: report.sourceAttribution,
      failureBySource: report.failureBySource,
      targetHealth: report.targetHealth,
      failureByProtocol: report.failureByProtocol,
      failureByRegionProtocol: report.failureByRegionProtocol
    }, null, 2) + '\n');
    fs.writeFileSync(path.join(outputDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    const toYamlProxies = selected => selectTierProxies(proxies, selected);
    fs.writeFileSync(path.join(outputDir, 'working.yaml'), yaml.dump({ proxies: toYamlProxies(working) }, { lineWidth: -1, noRefs: true }));
    fs.writeFileSync(path.join(outputDir, 'stable.yaml'), yaml.dump({ proxies: toYamlProxies(stable) }, { lineWidth: -1, noRefs: true }));
    fs.writeFileSync(path.join(outputDir, 'quality.yaml'), yaml.dump({ proxies: toYamlProxies(quality) }, { lineWidth: -1, noRefs: true }));
    console.log('[Probe] ' + report.mode + ': total=' + results.length + ', working=' + working.length + ', stable=' + stable.length + ', quality(>=' + minQualityScore + ')=' + quality.length);
    console.log('[Probe] Results: ' + outputDir);
  } finally {
    if (child && child.exitCode === null) {
      child.kill();
      await new Promise(resolve => { const t = setTimeout(resolve, 3000); child.once('exit', () => { clearTimeout(t); resolve(); }); });
    }
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
if (require.main === module) main().catch(e => { console.error('[Probe] Failed: ' + e.message); process.exitCode = 1; });
module.exports = { classifyFailure, median, medianAbsoluteDeviation, wilsonLowerBound, summarizeNode, mapLimit, selectQualityNodes, sortByQuality, selectTierProxies, aggregateDimension, buildClassificationSummary, analyzeTargetHealth, resolveProxyRegion, aggregateFailureDiagnostics, aggregateFailureByRegionProtocol, aggregateFailureBySource, buildSourceAttributionSummary, proxySourceFingerprint, loadSourceAttribution };
