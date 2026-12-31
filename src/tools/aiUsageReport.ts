// Run with Node 24 from the repository root. All input stays local.
const ledgerFs = require('node:fs') as typeof import('node:fs');
const ledgerPath = require('node:path') as typeof import('node:path');
const pricing = require('../workflows/ai/usagePricing.ts');
const { readAIUsage } = require('../services/admin/AIUsageReport.ts') as typeof import('../services/admin/AIUsageReport');
const usageRoot = ledgerPath.resolve(__dirname, '../../data/runtime/ai-usage');
const summarizeReceipts = (root: string, now = Date.now()) => readAIUsage(root, pricing, now);
if (require.main === module) {
  const report = summarizeReceipts(usageRoot);
  const template = ledgerFs.readFileSync(ledgerPath.join(__dirname, 'aiUsageReport.html'), 'utf8');
  ledgerFs.mkdirSync(usageRoot, { recursive: true });
  const page = ledgerPath.join(usageRoot, 'report.html');
  ledgerFs.writeFileSync(page, template.replace('/*REPORT*/', () => JSON.stringify(report).replace(/</g, '\\u003c')));
  console.table(report.rows.filter(row => row.day === (process.argv[2] || report.dates[0])));
  console.log(page);
}
module.exports = { summarizeReceipts };
