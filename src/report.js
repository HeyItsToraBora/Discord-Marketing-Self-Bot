const fs = require('fs');
const path = require('path');

function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}h ${m}m ${s % 60}s`;
}

function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

function escapeCell(s) {
  return String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/**
 * Writes JSON + Markdown reports to /reports and returns their paths and the summary.
 */
function writeReport(run) {
  const dir = path.join(__dirname, '..', 'reports');
  fs.mkdirSync(dir, { recursive: true });

  const sent = run.results.filter((r) => r.status === 'sent');
  const failed = run.results.filter((r) => r.status === 'failed');
  const dryRun = run.results.filter((r) => r.status === 'dry-run');
  const notReached = run.targets.length - run.results.length;

  const failReasons = {};
  for (const f of failed) failReasons[f.reason] = (failReasons[f.reason] || 0) + 1;

  const summary = {
    server: `${run.guildName} (${run.guildId})`,
    startedBy: run.startedBy,
    startedAt: run.startedAt.toISOString(),
    endedAt: run.endedAt.toISOString(),
    duration: fmtDuration(run.endedAt - run.startedAt),
    endReason: run.endReason,
    dryRun: run.dryRun,
    delaySeconds: run.delayMinMs != null
      ? (run.delayMinMs === run.delayMaxMs ? run.delayMinMs / 1000 : `${run.delayMinMs / 1000}-${run.delayMaxMs / 1000}`)
      : run.delayMs / 1000,
    membersScanned: run.stats.scanned,
    botsIgnored: run.stats.bots,
    notOptedIn: run.stats.notOptedIn,
    blockedSkipped: run.blocked.length,
    targets: run.targets.length,
    priorityTargets: run.targets.filter((t) => t.priority).length,
    sent: sent.length,
    failed: failed.length,
    wouldSend: dryRun.length,
    notReached,
    successRate: run.results.length && !run.dryRun ? `${((sent.length / run.results.length) * 100).toFixed(1)}%` : 'n/a',
    failReasons,
  };

  const base = `report-${stamp(run.startedAt)}${run.dryRun ? '-dryrun' : ''}`;
  const jsonPath = path.join(dir, `${base}.json`);
  const mdPath = path.join(dir, `${base}.md`);

  fs.writeFileSync(jsonPath, JSON.stringify({ summary, results: run.results, blocked: run.blocked }, null, 2));

  const lines = [];
  lines.push(`# Campaign report${run.dryRun ? ' (dry run)' : ''}`, '');
  lines.push('## Summary', '', '| | |', '|---|---|');
  for (const [k, v] of Object.entries(summary)) {
    if (k === 'failReasons') continue;
    lines.push(`| ${k} | ${escapeCell(v)} |`);
  }
  if (Object.keys(failReasons).length) {
    lines.push('', '## Failure reasons', '', '| Reason | Count |', '|---|---|');
    for (const [r, c] of Object.entries(failReasons)) lines.push(`| ${escapeCell(r)} | ${c} |`);
  }
  lines.push('', '## Per-member results', '', '| # | User | ID | Priority | Status | Reason | Time |', '|---|---|---|---|---|---|---|');
  run.results.forEach((r, i) => {
    lines.push(`| ${i + 1} | ${escapeCell(r.tag)} | ${r.id} | ${r.priority ? 'yes' : ''} | ${r.status} | ${escapeCell(r.reason || '')} | ${r.time} |`);
  });
  if (notReached > 0) {
    lines.push('', `## Not reached (${notReached})`, '', 'The campaign stopped before these members were messaged.', '');
    run.targets.slice(run.results.length).forEach((t) => lines.push(`- ${escapeCell(t.tag)} (${t.id})${t.priority ? ' [priority]' : ''}`));
  }
  if (run.blocked.length) {
    lines.push('', `## Skipped: blocked role(s) (${run.blocked.length})`, '');
    run.blocked.forEach((b) => lines.push(`- ${escapeCell(b.tag)} (${b.id})`));
  }
  fs.writeFileSync(mdPath, lines.join('\n') + '\n');

  return { jsonPath, mdPath, summary };
}

module.exports = { writeReport, fmtDuration };
