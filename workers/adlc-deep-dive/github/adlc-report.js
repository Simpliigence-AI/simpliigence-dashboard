// Prints a Salesforce CLI deploy result as ADLC-PROD lines for the Concierge worker to read.
// Added to the repo by the ADLC deep dive worker, with adlc-production.yml.
const fs = require('fs');
const [file, step] = process.argv.slice(2);
let r = {};
try { r = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { console.log(`ADLC-PROD problem could not read the ${step} result`); process.exit(0); }
const res = r.result || {};
const lines = [`ADLC-PROD ${step} status=${res.status || r.name || 'Failed'} id=${res.id || ''}`];
const d = res.details || {};
for (const f of [].concat(d.componentFailures || [])) {
  lines.push(`ADLC-PROD problem ${f.fileName || f.fullName}${f.lineNumber ? ` (line ${f.lineNumber})` : ''}: ${f.problem}`);
}
const tr = d.runTestResult || {};
if (tr.numTestsRun !== undefined) lines.push(`ADLC-PROD tests run=${tr.numTestsRun} failed=${tr.numFailures || 0}`);
for (const f of [].concat(tr.failures || [])) lines.push(`ADLC-PROD test-failure ${f.name}.${f.methodName}: ${f.message}`);
for (const c of [].concat(tr.codeCoverage || [])) {
  const total = Number(c.numLocations || 0), miss = Number(c.numLocationsNotCovered || 0);
  if (total) lines.push(`ADLC-PROD coverage ${c.name} ${Math.round(((total - miss) / total) * 100)}%`);
}
for (const f of (res.files || [])) if (f.state === 'Failed') lines.push(`ADLC-PROD problem ${f.fullName}: ${f.error || 'failed'}`);
if (!res.status && r.message) lines.push(`ADLC-PROD problem ${r.message}`);
console.log(lines.join('\n'));
