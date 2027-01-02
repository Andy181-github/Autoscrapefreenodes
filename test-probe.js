'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const config = JSON.parse(fs.readFileSync(require.resolve('./config.json'), 'utf8'));
assert.strictEqual(Object.prototype.hasOwnProperty.call(config.settings, 'proxyProbe'), false, 'unused proxyProbe settings must not remain exposed as if configurable');
const { classifyFailure, median, medianAbsoluteDeviation, wilsonLowerBound, summarizeNode, mapLimit, analyzeTargetHealth, resolveProxyRegion, aggregateFailureDiagnostics, aggregateFailureByRegionProtocol, aggregateFailureBySource, buildSourceAttributionSummary, proxySourceFingerprint, loadSourceAttribution } = require('./scripts/probe-nodes');
assert.strictEqual(classifyFailure(503, 'connection refused'), 'connect_error');
assert.strictEqual(classifyFailure(504, 'context deadline exceeded'), 'timeout');
assert.strictEqual(classifyFailure(504, ''), 'timeout');
assert.strictEqual(classifyFailure(502, 'TLS handshake failed'), 'tls_error');
assert.strictEqual(classifyFailure(401, 'authentication failed'), 'auth_error');
assert.strictEqual(classifyFailure(400, 'invalid expected status'), 'mihomo_bad_request');
assert.strictEqual(classifyFailure(404, 'proxy not found'), 'proxy_not_found');
assert.strictEqual(classifyFailure(429, 'too many requests'), 'rate_limited');
assert.strictEqual(classifyFailure(503, 'URL test failed'), 'proxy_unavailable');
assert.strictEqual(classifyFailure(502, 'upstream error'), 'mihomo_server_error');
assert.strictEqual(median([50, 10, 30]), 30);
assert.strictEqual(median([10, 30, 50, 70]), 40);
assert.strictEqual(medianAbsoluteDeviation([100, 110, 120, 130, 140, 150, 160, 170]), 20);
assert.strictEqual(medianAbsoluteDeviation([], 0), null);
assert.ok(wilsonLowerBound(8, 8) > 0.67 && wilsonLowerBound(8, 8) < 0.68);
assert.ok(wilsonLowerBound(7, 8) < 0.65);
function samples(successes, attempts = 8) {
  return Array.from({ length: attempts }, (_, i) => ({
    ok: i < successes, delayMs: i < successes ? 100 + i * 10 : null,
    target: i % 2 ? 'https://target-b.invalid' : 'https://target-a.invalid',
    round: Math.floor(i / 2) + 1, failure: i < successes ? undefined : 'timeout'
  }));
}
const proxy = { name: 'fixture', type: 'ss', server: '127.0.0.1', port: 8388 };
const perfect = summarizeNode(proxy, samples(8));
const inferredRegion = summarizeNode({ ...proxy, name: '🇺🇸美国|fixture|Q77' }, samples(8));
assert.strictEqual(inferredRegion.region, 'us', 'region should be recovered from the preserved proxy name when Clash YAML strips custom metadata');
assert.strictEqual(inferredRegion.regionSource, 'node_name');
assert.deepStrictEqual(resolveProxyRegion({ ...proxy, _region: 'jp', name: '🇺🇸美国' }), { region: 'jp', regionSource: 'source_metadata' }, 'explicit source metadata takes precedence over inferred name');
assert.strictEqual(perfect.status, 'stable');
assert.strictEqual(perfect.successRate, 1);
assert.strictEqual(perfect.attempts, 8);
assert.strictEqual(perfect.successfulTargets.length, 2);
assert.ok(perfect.qualityScore >= 75 && perfect.qualityScore <= 80);
assert.strictEqual(perfect.qualityBreakdown.reliability, Number((70 * wilsonLowerBound(8, 8)).toFixed(2)));
assert.strictEqual(perfect.latencyMs, 135);
assert.strictEqual(perfect.jitterMs, 20);
const slowerSamples = samples(8).map(x => ({ ...x, delayMs: x.ok ? x.delayMs + 5000 : null }));
assert.ok(summarizeNode(proxy, slowerSamples).qualityScore < perfect.qualityScore, 'higher latency should reduce quality score');
const outlierSamples = [...samples(8), { ok: true, delayMs: 10000, target: 'https://target-a.invalid', round: 5 }];
const withOutlier = summarizeNode(proxy, outlierSamples);
assert.ok(withOutlier.jitterMs < 100, 'MAD jitter should resist one extreme latency outlier');
const moreEvidenceSamples = Array.from({ length: 32 }, (_, i) => ({ ok: true, delayMs: 100 + (i % 8) * 10, target: i % 2 ? 'https://target-b.invalid' : 'https://target-a.invalid', round: Math.floor(i / 2) + 1 }));
const moreEvidence = summarizeNode(proxy, moreEvidenceSamples);
assert.ok(moreEvidence.qualityBreakdown.reliability > perfect.qualityBreakdown.reliability, 'more all-success evidence should increase conservative reliability points');
assert.strictEqual(Object.prototype.hasOwnProperty.call(perfect, 'password'), false);
const working = summarizeNode({ name: 'working', type: 'ss', server: 's', port: 1 }, samples(5));
assert.strictEqual(working.status, 'working');
const unreliable = summarizeNode({ name: 'bad', type: 'ss', server: 's', port: 1 }, samples(4));
assert.strictEqual(unreliable.status, 'unreliable');
const tooFew = summarizeNode({ name: 'small-sample', type: 'ss', server: 's', port: 1 }, samples(4, 4));
assert.strictEqual(tooFew.status, 'insufficient_data');
assert.strictEqual(tooFew.qualityScore, null, 'insufficient samples must not publish a numeric quality score');
assert.strictEqual(tooFew.qualityBreakdown, null, 'insufficient samples must not publish numeric score components');
assert.ok(perfect.qualityScore > working.qualityScore);
const singleTarget = samples(8).map(x => ({ ...x, target: 'https://only-one.invalid' }));
assert.strictEqual(summarizeNode(proxy, singleTarget).status, 'unreliable');
assert.strictEqual(summarizeNode(proxy, singleTarget).targetCoverage, 0.5, 'coverage must be measured against configured targets, not observed targets');
const targetDiagnostics = analyzeTargetHealth([
  ...Array.from({ length: 24 }, (_, i) => ({ samples: [
    { target: 'https://target-a.invalid', ok: false, failure: 'http_error' },
    { target: 'https://target-b.invalid', ok: true }
  ] }))
], ['https://target-a.invalid', 'https://target-b.invalid']);
assert.strictEqual(targetDiagnostics[0].status, 'suspected_target_issue', 'a broadly failing target should be flagged when an independent target works');
assert.strictEqual(targetDiagnostics[1].status, 'observed');
const failureDiagnostics = aggregateFailureDiagnostics([
  { protocol: 'vless', samples: [{ ok: false, failure: 'timeout' }, { ok: false, failure: 'proxy_unavailable' }, { ok: true }] },
  { protocol: 'ss', samples: [{ ok: true }, { ok: false, failure: 'tls_error' }] }
]);
assert.deepStrictEqual(failureDiagnostics.vless.failureCounts, { timeout: 1, proxy_unavailable: 1 });
assert.strictEqual(failureDiagnostics.vless.attempts, 3);
assert.strictEqual(failureDiagnostics.vless.successRate, 0.333);
assert.deepStrictEqual(failureDiagnostics.ss.failureCounts, { tls_error: 1 });
const regionProtocolDiagnostics = aggregateFailureByRegionProtocol([
  ...Array.from({ length: 20 }, () => ({ region: 'de', regionSource: 'node_name', protocol: 'ss', samples: [{ ok: true }, { ok: false, failure: 'timeout' }] })),
  { region: 'jp', regionSource: 'source_metadata', protocol: 'vless', samples: [{ ok: false, failure: 'proxy_unavailable' }] }
]);
assert.strictEqual(regionProtocolDiagnostics['de|ss'].nodes, 20);
assert.strictEqual(regionProtocolDiagnostics['de|ss'].successRate, 0.5);
assert.strictEqual(regionProtocolDiagnostics['de|ss'].evidence, 'sufficient_sample');
assert.deepStrictEqual(regionProtocolDiagnostics['de|ss'].regionSources, { node_name: 20 });
assert.strictEqual(regionProtocolDiagnostics['jp|vless'].evidence, 'insufficient_sample', 'small region/protocol groups must be visibly flagged');
const sourceFixtureDir=fs.mkdtempSync(path.join(os.tmpdir(),'asfn-source-map-'));
const sourceFixture={name:'same-name',type:'ss',server:'node-a.example',port:443};
const sourceFixtureB={name:'same-name',type:'ss',server:'node-b.example',port:443};
const sourceFingerprint=proxySourceFingerprint(sourceFixture);
const sourceFingerprintB=proxySourceFingerprint(sourceFixtureB);
fs.writeFileSync(path.join(sourceFixtureDir,'source-map.json'),JSON.stringify({schemaVersion:2,nodes:{[sourceFingerprint]:{sourceId:'source-a',sourceHost:'feed-a.example.org'},[sourceFingerprintB]:{sourceId:'source-b',sourceHost:'feed-b.example.org'}}}));
const sourceLoaded=loadSourceAttribution(path.join(sourceFixtureDir,'mihomo.yaml'),[sourceFixture,sourceFixtureB]);
assert.strictEqual(sourceLoaded.available,true);
assert.strictEqual(sourceLoaded.byFingerprint.size,2);
assert.deepStrictEqual(sourceLoaded.byFingerprint.get(proxySourceFingerprint(sourceFixture)),{sourceId:'source-a',sourceHost:'feed-a.example.org'});
assert.deepStrictEqual(sourceLoaded.byFingerprint.get(proxySourceFingerprint(sourceFixtureB)),{sourceId:'source-b',sourceHost:'feed-b.example.org'});
assert.notStrictEqual(sourceLoaded.byFingerprint.get(proxySourceFingerprint(sourceFixture)).sourceId,sourceLoaded.byFingerprint.get(proxySourceFingerprint(sourceFixtureB)).sourceId,'same-name nodes from different sources must retain distinct attribution');
const sourceDiagnostics=aggregateFailureBySource(Array.from({length:20},()=>({sourceId:'abc123',sourceHost:'feed.example.org',protocol:'ss',region:'de',samples:[{ok:true},{ok:false,failure:'timeout'}]})));
assert.strictEqual(sourceDiagnostics.abc123.nodes,20);
assert.strictEqual(sourceDiagnostics.abc123.successRate,0.5);
assert.strictEqual(sourceDiagnostics.abc123.evidence,'sufficient_sample');
assert.strictEqual(sourceDiagnostics.abc123.byRegionProtocol['de|ss'].evidence,'sufficient_sample');
assert.strictEqual(sourceDiagnostics.abc123.byRegionProtocol['de|ss'].successRate,0.5);
assert.strictEqual(JSON.stringify(sourceDiagnostics).includes('password'),false,'source diagnostics must not expose credentials');
const attributionSummary=buildSourceAttributionSummary([...Array.from({length:18},()=>({sourceId:'abc123'})),...Array.from({length:2},()=>({}))],true);
assert.deepStrictEqual(attributionSummary,{available:true,matchedNodes:18,unmatchedNodes:2,matchRate:0.9,sourceCount:1});
const {sourceIdentityFromUrl,sourceIdFromIdentity}=require('./scraper');
const sourceA=sourceIdentityFromUrl('https://Feed.Example.org/list/a.yaml?token=secret');
assert.deepStrictEqual(sourceA,{host:'feed.example.org',key:'feed.example.org/list/a.yaml'});
assert.strictEqual(sourceIdFromIdentity(sourceA),sourceIdFromIdentity(sourceIdentityFromUrl('https://feed.example.org/list/a.yaml?token=rotated')),'query credentials must not affect source identity');
assert.notStrictEqual(sourceIdFromIdentity(sourceA),sourceIdFromIdentity(sourceIdentityFromUrl('https://feed.example.org/list/b.yaml')),'different feed paths on the same host must remain distinct');
assert.strictEqual(JSON.stringify(sourceA).includes('secret'),false,'source identity must not retain query credentials');
fs.rmSync(sourceFixtureDir,{recursive:true,force:true});


assert.strictEqual(targetDiagnostics[0].failures, 24);
const lowSampleTarget = analyzeTargetHealth([{ samples: [{ target: 'https://target-a.invalid', ok: false }] }], ['https://target-a.invalid']);
assert.strictEqual(lowSampleTarget[0].status, 'insufficient_data', 'small target samples must not trigger outage classification');
(async () => {
  let active = 0, peak = 0;
  const values = await mapLimit([1,2,3,4,5,6], 2, async n => {
    active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 5)); active--; return n * 2;
  });
  assert.deepStrictEqual(values, [2,4,6,8,10,12]);
  assert.strictEqual(peak, 2);
  console.log('Probe tests passed.');
})().catch(e => { console.error(e); process.exitCode = 1; });
