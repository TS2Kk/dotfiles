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
import { createEventBus } from '/usr/lib/node_modules/pi/packages/coding-agent/dist/core/event-bus.js';
import { KeybindingsManager } from '/usr/lib/node_modules/pi/packages/coding-agent/dist/core/keybindings.js';
import { visibleWidth, CURSOR_MARKER, stripTerminalSequences } from '/usr/lib/node_modules/pi/packages/tui/dist/index.js';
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
  const bus = createEventBus();
  const result = await loadExtensions(['context-settings', 'boxed-editor'].map(name => join(root, 'pi/extensions/'+name+'.ts')), dir, bus);
  assert.deepEqual(result.errors, []);
  const ext = result.extensions[0];
  result.runtime.getSettings = read;
  const handler = name => ext.handlers.get(name)[0];
  const menu = ext.commands.get('ctx').handler;
  const model = {id:'codex/gpt-6.3-astra', provider:'magpie',contextWindow:872000,reasoning:true};
  const flash = {...model,id:'rainyun/deepseek-v4.1-flash-1214',contextWindow:1048576};
  const extra = {...model,provider:'another',id:'team/new-model',reasoning:false};
  const available=[flash,extra,model,extra];
  let choices = [], screens = [], editor, answer = 'summary', calls = [], notifications = [];
  const ctx = {mode:'tui',cwd:dir,hasUI:true,model,thinkingLevel:'high',getContextUsage:()=>({tokens:100000,contextWindow:872000}),
    sessionManager:{getBranch:()=>[], getSessionId:()=>"demo"}, scopedModels:[{model},{model:flash}],ui:{notify:s=>notifications.push(s),setEditorComponent:f=>{editor=f},
      custom:async(factory, options)=>{
        assert.ok(!options?.overlay);
        const keys=choices.shift();
        assert.ok(keys, 'unexpected extra dialog');
        let completed=false, value;
        const terminal={rows:28};
        const view=factory({terminal,requestRender(){}},{fg:(_,s)=>s,bold:s=>s},{},result=>{completed=true;value=result});
        for(const width of [24,42,64]) assert.ok(view.render(width).every(line=>visibleWidth(line)<=width));
        screens.push(view.render(64).join('\n'));
        terminal.rows=15;
        assert.ok(view.render(64).length<=15);
        for(const key of keys) { view.handleInput(key); view.render(64); }
        assert.ok(completed,keys);
        return value;
      }},
    modelRegistry:{getAvailable:()=>available, find:(provider,id)=>available.find(m=>m.provider===provider && m.id===id),
      streamSimple:(m,context,opts)=>{ calls.push({m,context,opts}); return {result:async()=>({stopReason:'stop',content:[{type:'text',text:answer}],usage:{totalTokens:100}})}; }} };
  await handler('session_start')({},ctx);
  assert.equal(read().compaction.modelOverrides['magpie/'+model.id].reserveTokens,392400);
  ctx.ui.setEditorComponent('powerline');
  await result.extensions[1].handlers.get('resources_discover')[0]({},ctx);
  assert.equal(typeof editor,'function');
  const fg = (key,s) => `\x1b[${({dim:90,accent:36,bashMode:33})[key] ?? 37}m${s}\x1b[0m`;
  ctx.ui.theme = {fg,getBashModeBorderColor:()=>s=>fg('bashMode',s)};
  const box = editor({terminal:{rows:24},requestRender(){}},{borderColor:s=>s},new KeybindingsManager());
  box.focused = true;
  const click = (width, x, y, line, col) => {
    const rows = box.render(width);
    box.handleMouse({type:'click',button:'left',x,y,width,height:rows.length});
    assert.deepEqual(box.getCursor(), {line,col});
  };
  box.setText('abcdefghij\n中🚀ab');
  click(32,4,1,0,0);
  click(32,7,1,0,3);
  click(32,1,1,0,0);
  click(32,31,1,0,10);
  click(32,5,2,1,0);
  click(32,8,2,1,3);
  box.setText('abcdefghijklmnopqrstuvwxyz');
  const wrapped = stripTerminalSequences(box.render(16)[2]);
  click(16,6,2,0,box.getText().indexOf(wrapped[6]));
  click(11,2,1,0,2); // Unboxed after resize
  box.setText('');
  const offer = (text,sessionId='demo') => bus.emit('conversation:prediction',{sessionId,text});
  const preview = () => stripTerminalSequences(box.render(64).join(''));
  offer('如何验证？');
  assert.match(preview(), /如何验证？/);
  assert.equal(box.getText(),'');
  assert.equal(box.render(40).join('').split(CURSOR_MARKER).length,2);
  box.handleInput('\t');
  assert.equal(box.getText(),'如何验证？');
  box.setText('如何');
  offer('如何验证？');
  assert.match(preview(),/如何验证？/);
  box.handleInput('\x1b[C');
  assert.equal(box.getText(),'如何验证？');
  box.setText('草稿');
  offer('如何验证？');
  assert.doesNotMatch(preview(),/如何验证/);
  box.setText('如何');
  box.handleInput('\x1b[D');
  assert.doesNotMatch(preview(),/验证/);
  box.handleInput('\x1b[C');
  assert.equal(box.getText(),'如何');
  const complete = box.isShowingAutocomplete;
  box.isShowingAutocomplete = () => true;
  assert.doesNotMatch(preview(), /验证/);
  box.isShowingAutocomplete = complete;
  box.setText('');
  offer('另一个会话','other');
  assert.doesNotMatch(preview(), /另一个会话/);
  const emojiPred = 'a'.repeat(119) + '🚀';
  offer(emojiPred);
  assert.match(preview(), /🚀/);
  await result.extensions[1].handlers.get('session_start')[0]({}, ctx);
  assert.doesNotMatch(preview(), /🚀/);
  offer('如何验证界面宽度和多行显示？');
  for (const width of [12,15,20,40]) assert.ok(box.render(width).every(line=>visibleWidth(line)===width));
  let submitted;
  box.onSubmit = text => { submitted = text; };
  box.setText('如何');
  box.handleInput('\r');
  assert.equal(submitted,'如何');
  assert.doesNotMatch(preview(), /验证界面/);
  box.setText('');
  for (const level of ['off','minimal','low','medium','high','xhigh','max']) {
    ctx.thinkingLevel = level;
    box.borderColor = s => `unexpected-${level}-${s}`;
    const lines = box.render(40);
    assert.ok(lines[0].startsWith('\x1b[90m╭'));
    assert.ok(lines[1].startsWith(`${fg('dim','│')} ${fg('accent','❯')} `));
    assert.ok(lines.every(line=>visibleWidth(line)===40));
  }
  box.setText('!pwd');
  assert.ok(box.render(40)[1].startsWith(`${fg('bashMode','│')} ${fg('bashMode','$')} `));
  ctx.thinkingLevel = 'high';
  const run=async(...steps)=>{choices=steps;screens=[];await menu('',ctx);assert.deepEqual(choices,[]);};
  const esc='\x1b', enter='\r';
  await run(enter,esc,esc);
  assert.doesNotMatch(screens[0],/对话模型|╭/);
  assert.match(screens[1],/another\/team\/new-model/);
  assert.equal(screens[1].match(/another\/team\/new-model/g).length,1);
  assert.match(screens[2],/❯ 压缩模型/);
  if(process.env.PREVIEW_CTX) console.log(screens.slice(0,2).join('\n'));
  await run('jj\r',esc,esc);
  await run('jj\r','k\r',esc,esc,esc);
  assert.match(screens[3],/❯ 恢复默认/);
  await run('jj\r','50\r999999\r\r','70000\r\r',esc);
  assert.match(screens[2],/❯ 近期保留/);
  assert.equal(read().compaction.modelOverrides['magpie/'+model.id].reserveTokens,436000);
  const before = handler('session_before_compact');
  const event = {signal:new AbortController().signal,branchEntries:[],customInstructions:'keep-test',preparation:{firstKeptEntryId:'abc',tokensBefore:50000,
    messagesToSummarize:[{role:'user',content:'hello',timestamp:1}],turnPrefixMessages:[],isSplitTurn:false,
    fileOps:{read:new Set(['file.txt']),written:new Set(),edited:new Set()}}};
  assert.equal(await before(event,ctx),undefined);
  await run(enter,'/rainyun\r',esc,esc,esc);
  assert.match(screens[3],/rainyun/);
  assert.equal(read().mycfgContextSummary,undefined);
  assert.equal(calls.length,0);
  await run(enter,'/deepseek\r','j\r',esc);
  assert.equal(read().mycfgContextSummary,'magpie/'+flash.id);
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
  answer='summary';
  await run(enter,'/missing\r'+esc+esc,esc);
  await run(enter,'/new-model\r','j\r',esc);
  assert.equal(read().mycfgContextSummary,'another/team/new-model');
  assert.ok((await before(event,ctx)).compaction);
  assert.equal(calls.at(-1).m,extra);
  assert.equal(calls.at(-1).opts.reasoning,undefined);
  assert.equal(ctx.model,model);
  available.splice(0,available.length,model,flash);
  assert.equal(await before(event,ctx),undefined);
  save({...read(),mycfgContextSummary:'deepseek'});
  assert.ok((await before(event,ctx)).compaction);
  assert.equal(calls.at(-1).m,flash);
  await run(enter,'kk\r',esc);
  assert.ok((await before(event,ctx)).compaction);
  assert.equal(calls.at(-1).m.id,model.id);
  assert.equal(calls.at(-1).opts.reasoning,'high');

  const prior = read();
  rmSync(join(dir,'models.json'));
  ctx.model = {...extra,contextWindow:128000};
  await handler('session_start')({},ctx);
  await run('jj\r','75\r16000\r\r',esc);
  assert.doesNotMatch(screens[0],/同步模型目录/);
  assert.match(screens.at(-1),/75%  \/  16,000/);
  const key = 'another/team/new-model';
  assert.deepEqual(read().compaction.modelOverrides[key],{reserveTokens:32000,keepRecentTokens:16000});
  assert.equal(read().mycfgCompactionGenerated[key],undefined);
  await run('jj\r','k\r','j\r',esc);
  assert.deepEqual(read(),prior);
  save({});
  await run('j\r',esc);
  assert.deepEqual(read(),{compaction:{enabled:false}});
  await run('jjj\r',esc);
  assert.equal(read().notices.compactionCosts,true);
  ctx.model = {...extra,contextWindow:0};
  await run('jj\r',esc);
  assert.match(notifications.at(-1),/窗口不可用/);
} finally { rmSync(dir,{recursive:true,force:true}); }
JS
pass 'Pi /ctx 设置、跨上游确认、原生切分、用量、取消及回退'
