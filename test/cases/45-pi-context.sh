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
import { visibleWidth } from '/usr/lib/node_modules/pi/packages/tui/dist/index.js';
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
  const result = await loadExtensions(['context-settings', 'boxed-editor'].map(name => join(root, 'pi/extensions/'+name+'.ts')), dir);
  assert.deepEqual(result.errors, []);
  const ext = result.extensions[0];
  result.runtime.getSettings = read;
  const handler = name => ext.handlers.get(name)[0];
  const menu = ext.commands.get('ctx').handler;
  const model = {id:'codex/gpt-6.3-astra', provider:'magpie',contextWindow:872000,reasoning:true};
  const flash = {...model,id:'rainyun/deepseek-v4.1-flash-1214',contextWindow:1048576};
  let choices = [], screens = [], editor, answer = 'summary', calls = [], notifications = [];
  const ctx = {mode:'tui',cwd:dir,hasUI:true,model,thinkingLevel:'high',getContextUsage:()=>({tokens:100000,contextWindow:872000}),
    sessionManager:{getBranch:()=>[]}, scopedModels:[{model},{model:flash}],ui:{notify:s=>notifications.push(s),setEditorComponent:f=>{editor=f},
      custom:async(factory, options)=>{
        assert.equal(options.overlay,true);
        const keys=choices.shift();
        assert.ok(keys, 'unexpected extra dialog');
        let completed=false, value;
        const terminal={rows:28};
        const view=factory({terminal,requestRender(){}},{fg:(_,s)=>s,bold:s=>s},{},result=>{completed=true;value=result});
        for(const width of [24,42,64]) assert.ok(view.render(width).every(line=>visibleWidth(line)<=width));
        screens.push(view.render(64).join('\n'));
        terminal.rows=15;
        assert.ok(view.render(64).length<=13);
        for(const key of keys) { view.handleInput(key); view.render(64); }
        assert.ok(completed,keys);
        return value;
      }},
    modelRegistry:{ find:(provider,id)=>provider===flash.provider && id===flash.id ? flash : undefined,
      streamSimple:(m,context,opts)=>{ calls.push({m,context,opts}); return {result:async()=>({stopReason:'stop',content:[{type:'text',text:answer}],usage:{totalTokens:100}})}; }} };
  await handler('session_start')({},ctx);
  assert.equal(read().compaction.modelOverrides['magpie/'+model.id].reserveTokens,392400);
  ctx.ui.setEditorComponent('powerline');
  await result.extensions[1].handlers.get('resources_discover')[0]({},ctx);
  assert.equal(typeof editor,'function');
  const run=async(...steps)=>{choices=steps;screens=[];await menu('',ctx);assert.deepEqual(choices,[]);};
  const esc='\x1b', enter='\r';
  await run('j\r',esc,esc);
  assert.match(screens[0],/对话模型/);
  assert.match(screens[1],/DeepSeek/);
  assert.match(screens[2],/› 压缩模型/);
  if(process.env.PREVIEW_CTX) console.log(screens[0]);
  result.runtime.setModel=async m=>{ctx.model=m;return true;};
  await run(enter,'j\r',esc);
  assert.equal(ctx.model,flash);
  ctx.model=model;
  await run('jjj\r',esc,esc);
  await run('jjj\r','k\r',esc,esc,esc);
  assert.match(screens[3],/› 恢复默认/);
  await run('jjj\r','50\r999999\r\r','70000\r\r',esc);
  assert.match(screens[2],/› 近期保留/);
  assert.equal(read().compaction.modelOverrides['magpie/'+model.id].reserveTokens,436000);
  const before = handler('session_before_compact');
  const event = {signal:new AbortController().signal,branchEntries:[],customInstructions:'keep-test',preparation:{firstKeptEntryId:'abc',tokensBefore:50000,
    messagesToSummarize:[{role:'user',content:'hello',timestamp:1}],turnPrefixMessages:[],isSplitTurn:false,
    fileOps:{read:new Set(['file.txt']),written:new Set(),edited:new Set()}}};
  assert.equal(await before(event,ctx),undefined);
  await run('j\r','jj\r',esc,esc,esc);
  assert.equal(read().mycfgContextSummary,undefined);
  assert.equal(calls.length,0);
  await run('j\r','jj\r','j\r',esc);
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
  await run('j\r','k\r',esc); answer='summary';
  assert.ok((await before(event,ctx)).compaction);
  assert.equal(calls.at(-1).m.id,model.id);
  assert.equal(calls.at(-1).opts.reasoning,'high');
} finally { rmSync(dir,{recursive:true,force:true}); }
JS
pass 'Pi /ctx 设置、跨上游确认、原生切分、用量、取消及回退'
