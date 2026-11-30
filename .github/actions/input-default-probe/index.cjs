// Throwaway probe: report the raw input values the runner passed to this action.
const fs = require('node:fs');

const lines = [`### ${process.env.INPUT_LABEL || 'probe'} (GITHUB_JOB=${process.env.GITHUB_JOB})`];
for (const name of ['MATRIX', 'STRATEGY', 'NEEDS', 'JOB']) {
  const value = process.env['INPUT_' + name];
  lines.push(`${name}:`, '```', value === undefined ? '(undefined)' : JSON.stringify(value), '```');
}
const report = lines.join('\n') + '\n';
console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
}
