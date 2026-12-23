#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"
if [[ ! -f /usr/lib/node_modules/pi/packages/coding-agent/dist/core/extensions/loader.js ]]; then
  skip 'Pi /ctx' '未安装系统 Pi 包'
  exit 0
fi
node --input-type=module - "$ROOT" <<'JS' || fail 'Pi /ctx 设置与摘要'
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadExtensions } from '/usr/lib/node_modules/pi/packages/coding-agent/dist/core/extensions/loader.js';
const root = process.argv[2];
const dir = mkdtempSync(join(tmpdir(), 'pi-ctx-'));
try {
  process.env.PI_CODING_AGENT_DIR = dir;
  const settings = join(dir, 'settings.json');
  const read = () => JSON.parse(readFileSync(settings, 'utf8'));
  const save = value => writeFileSync(settings, JSON.stringify(value));
  save({});
  mkdirSync(join(dir, '.pi'));
  writeFileSync(join(dir, '.pi/settings.json'), JSON.stringify({mycfgContextSummary:'deepseek'}));
  copyFileSync(join(root,'tools/pi-compaction.py'),join(dir,'context-sync.py'));
  copyFileSync(join(root,'pi/models.json'),join(dir,'models.json'));
  const result = await loadExtensions([join(root, 'pi/extensions/context-settings.ts')], dir);
  assert.deepEqual(result.errors, []);
  const ext = result.extensions[0];
  result.runtime.getSettings = read;
  const handler = name => ext.handlers.get(name)[0];
  const menu = ext.commands.get('ctx').handler;
  const model = {id:'codex/gpt-6.3-astra', provider:'magpie',contextWindow:872000,reasoning:true};
  const flash = {...model,id:'rainyun/deepseek-v4.1-flash-1214',contextWindow:1048576};
  let choices = [], consent = false, answer = 'summary', calls = [], notifications = [];
  const ctx = {mode:'tui',cwd:dir,hasUI:true,model,thinkingLevel:'high',getContextUsage:()=>({tokens:100000,contextWindow:872000}),
    sessionManager:{getBranch:()=>[]}, ui:{notify:s=>notifications.push(s),input:async()=> '50 70000',
      select:async(_,items)=>items[choices.shift()],confirm:async()=>consent},
    modelRegistry:{ find:(provider,id)=>provider===flash.provider && id===flash.id ? flash : undefined,
      streamSimple:(m,context,opts)=>{ calls.push({m,context,opts}); return {result:async()=>({stopReason:'stop',content:[{type:'text',text:answer}],usage:{totalTokens:100}})}; }} };
  await handler('session_start')({},ctx);
  assert.equal(read().compaction.modelOverrides['magpie/'+model.id].reserveTokens,392400);
  choices=[2]; await menu('',ctx);
  assert.equal(read().compaction.modelOverrides['magpie/'+model.id].reserveTokens,436000);
  const before = handler('session_before_compact');
  const event = {signal:new AbortController().signal,branchEntries:[],customInstructions:'keep-test',preparation:{firstKeptEntryId:'abc',tokensBefore:50000,
    messagesToSummarize:[{role:'user',content:'hello',timestamp:1}],turnPrefixMessages:[],isSplitTurn:false,
    fileOps:{read:new Set(['file.txt']),written:new Set(),edited:new Set()}}};
  assert.equal(await before(event,ctx),undefined);
  choices=[4,2]; await menu('',ctx);
  assert.equal(read().mycfgContextSummary,undefined);
  assert.equal(calls.length,0);
  consent=true; choices=[4,2]; await menu('',ctx);
  assert.equal(read().mycfgContextSummary,'deepseek');
  const {compaction} = await before(event,ctx);
  assert.equal(compaction.firstKeptEntryId,'abc');
  assert.equal(compaction.usage.totalTokens,100);
  assert.match(compaction.summary,/file.txt/);
  assert.equal(calls[0].m.id,flash.id);
  assert.equal(calls[0].opts.reasoning,'low');
  assert.match(JSON.stringify(calls[0].context),/keep-test/);
  assert.deepEqual(await before({...event,signal:AbortSignal.abort()},ctx),{cancel:true});
  assert.equal(calls.length,1);
  answer=''; assert.equal(await before(event,ctx),undefined);
  assert.match(notifications.at(-1),/回退/);
  choices=[4,1]; await menu('',ctx); answer='summary';
  assert.ok((await before(event,ctx)).compaction);
  assert.equal(calls.at(-1).m.id,model.id);
  assert.equal(calls.at(-1).opts.reasoning,'high');
} finally { rmSync(dir,{recursive:true,force:true}); }
JS
pass 'Pi /ctx 设置、跨上游确认、原生切分、用量、取消及回退'
