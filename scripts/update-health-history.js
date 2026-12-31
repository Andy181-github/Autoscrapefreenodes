#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) {
    const key = argv[i].slice(2);
    out[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return out;
}
function identityHash(node) {
  const name = String(node.name || '').split('|Q')[0];
  const identity = [node.type || '', node.server || '', Number(node.port) || '', name].join('|');
  return crypto.createHash('sha256').update(identity).digest('hex').slice(0, 24);
}
function summarizeHistory(snapshots) {
  const rows = snapshots.filter(x => x && Number.isFinite(Date.parse(x.at)));
  const scores = rows.map(x => x.qualityScore).filter(Number.isFinite);
  const stable = rows.filter(x => x.status === 'stable').length;
  const working = rows.filter(x => x.status === 'working').length;
  const unreliable = rows.filter(x => x.status === 'unreliable').length;
  const usableRate = rows.length ? Number(((stable + working) / rows.length).toFixed(3)) : null;
  const stableRate = rows.length ? Number((stable / rows.length).toFixed(3)) : null;
  let historyClass = 'insufficient_history';
  if (rows.length >= 3) {
    if (stableRate >= 0.8 && usableRate >= 0.9) historyClass = 'stable_history';
    else if (usableRate < 0.4) historyClass = 'unreliable_history';
    else historyClass = 'mixed_history';
  }
  return {
    observations: rows.length, stableObservations: stable, workingObservations: working,
    unreliableObservations: unreliable, stableRate, usableRate,
    meanQualityScore: scores.length ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1)) : null,
    firstSeen: rows.length ? rows[0].at : null, lastSeen: rows.length ? rows[rows.length - 1].at : null,
    latestStatus: rows.length ? rows[rows.length - 1].status : null,
    latestQualityScore: rows.length ? rows[rows.length - 1].qualityScore : null,
    historyClass
  };
}
function updateHistory(report, existing = {}, now = new Date(), retentionDays = 14) {
  if (!report || !Array.isArray(report.nodes)) throw new Error('Health report must contain nodes');
  const cutoff = now.getTime() - retentionDays * 86400000;
  const history = existing && existing.schemaVersion === 1 && existing.nodes && typeof existing.nodes === 'object' ? existing.nodes : {};
  const at = report.completedAt || now.toISOString();
  for (const node of report.nodes) {
    if (!node || !node.server || !node.port || !node.type) continue;
    const id = identityHash(node);
    const previous = Array.isArray(history[id]) ? history[id] : [];
    previous.push({ at, status: node.status || 'unknown', qualityScore: Number.isFinite(node.qualityScore) ? node.qualityScore : null,
      latencyMs: Number.isFinite(node.latencyMs) ? node.latencyMs : null, successRate: Number.isFinite(node.successRate) ? node.successRate : null,
      protocol: String(node.protocol || node.type).toLowerCase(), region: String(node.region || 'unknown').toLowerCase(), regionSource: String(node.regionSource || 'unknown') });
    const deduped = new Map(previous.filter(x => Number.isFinite(Date.parse(x.at)) && Date.parse(x.at) >= cutoff).map(x => [x.at, x]));
    history[id] = [...deduped.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }
  for (const [id, rows] of Object.entries(history)) {
    const kept = (Array.isArray(rows) ? rows : []).filter(x => x && Number.isFinite(Date.parse(x.at)) && Date.parse(x.at) >= cutoff);
    if (kept.length) history[id] = kept;
    else delete history[id];
  }
  const summaries = Object.entries(history).map(([id, rows]) => ({ id, ...summarizeHistory(rows), protocol: rows[rows.length - 1].protocol, region: rows[rows.length - 1].region, regionSource: rows[rows.length - 1].regionSource || 'unknown' }));
  const dimensions = {};
  for (const field of ['protocol', 'region']) {
    dimensions[field] = {};
    for (const row of summaries) {
      const key = row[field] || 'unknown';
      const group = dimensions[field][key] || (dimensions[field][key] = { nodes: 0, stableHistory: 0, mixedHistory: 0, unreliableHistory: 0, insufficientHistory: 0 });
      group.nodes++;
      if (row.historyClass === 'stable_history') group.stableHistory++;
      else if (row.historyClass === 'mixed_history') group.mixedHistory++;
      else if (row.historyClass === 'unreliable_history') group.unreliableHistory++;
      else group.insufficientHistory++;
    }
  }
  return { persisted: { schemaVersion: 1, updatedAt: now.toISOString(), retentionDays, nodes: history }, report: {
    schemaVersion: 1, generatedAt: now.toISOString(), sourceCompletedAt: at, retentionDays,
    trackedNodes: summaries.length, withEnoughHistory: summaries.filter(x => x.observations >= 3).length,
    dimensions, nodes: summaries
  } };
}
function main() {
  const args = parseArgs(process.argv.slice(2));
  const reportPath = path.resolve(args.report || 'artifacts/health/cloud/report.json');
  const historyPath = path.resolve(args.history || 'data/health-history.json');
  const outputPath = path.resolve(args.output || 'artifacts/health/cloud/history.json');
  const retentionDays = Math.max(1, Math.min(30, Number(args['retention-days'] || 14)));
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  let existing = {};
  if (fs.existsSync(historyPath)) existing = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
  const result = updateHistory(report, existing, new Date(), retentionDays);
  fs.mkdirSync(path.dirname(historyPath), { recursive: true });
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(historyPath, JSON.stringify(result.persisted, null, 2) + '\n');
  fs.writeFileSync(outputPath, JSON.stringify(result.report, null, 2) + '\n');
  console.log('[History] Tracked ' + result.report.trackedNodes + ' nodes; enough history=' + result.report.withEnoughHistory);
}
if (require.main === module) {
  try { main(); } catch (error) { console.error('[History] Failed: ' + error.message); process.exitCode = 1; }
}
module.exports = { identityHash, summarizeHistory, updateHistory };
