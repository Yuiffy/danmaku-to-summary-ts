const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { summarizeReceipts } = require('../src/tools/aiUsageReport.ts');
const { execFileSync } = require('node:child_process');

test('route receipts separate fallback, omit secrets and count cached tokens once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-'));
  try {
    const env = { ...process.env, NODE_ENV: 'production', TEST_ROOT: dir };
    delete env.NODE_TEST_CONTEXT;
    const program = `
      const { metered } = require('./src/core/config/UsageJournal.ts');
      const { preferOpenAI } = require('./src/core/config/OpenAIFirst.ts');
      const file = require('path').join(process.env.TEST_ROOT,'config','secret.json');
      require('fs').mkdirSync(require('path').dirname(file));
      require('fs').writeFileSync(file,JSON.stringify({providers:{daiYu:{apiKey:'secret-test'},
        'yuiffy-openai-api-provider':{enabled:true,apiKey:'secret-primary'}}}));
      let i=0;
      const send = async () => ++i===1 ? {ok:false,status:429} : {ok:true,status:200,json:async()=>({
        usage:{input_tokens:100,output_tokens:10,input_tokens_details:{cached_tokens:30},output_tokens_details:{reasoning_tokens:2}}})};
      const post=preferOpenAI(send,file,undefined,metered(send,file,'qq-chat'));
      (async()=>{for(let i=0;i<2;i++)await (await post('http://localhost/v1/responses',
        {headers:{Authorization:'Bearer secret-test'},body:JSON.stringify({model:'gpt-6-luna',input:'PRIVATE'})})).json()})();
    `;
    execFileSync(process.execPath, ['-e', program], { env });
    const root = path.join(dir, 'data/runtime/ai-usage');
    const { rows, dates } = summarizeReceipts(root);
    const official = rows.find(r => r.provider === 'yuiffy-openai-api-provider');
    assert.equal(official.calls, 2);
    assert.equal(official.failed, 1);
    assert.equal(official.missing, 1);
    assert.equal(official.tokens, 110);
    assert.equal(official.reasoning, 2);
    assert.equal(official.cached, 30);
    assert.equal(official.priced, 1);
    assert.equal(rows.find(r => r.provider === 'sub2api').fallback, 1);
    const day = path.join(root, dates[0]);
    const content = fs.readFileSync(path.join(day, fs.readdirSync(day)[0]), 'utf8');
    assert.doesNotMatch(content, /PRIVATE|secret-test|secret-primary|localhost/);
    assert.equal(summarizeReceipts(root, Date.parse('2027-01-01T16:00:00Z')).dates[0], '2027-01-02');
  } finally { fs.rmSync(dir, { recursive:true, force:true }); }
});
