#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"
require_command node
packages=/usr/lib/node_modules/pi/packages
if [[ ! -f $packages/coding-agent/dist/modes/interactive/theme/theme.js ]]; then
  skip 'Pi 背景渲染' '缺少 Pi 原生主题加载器'
  exit 0
fi
node --input-type=module - "$ROOT" "$packages" <<'JS' || fail 'Pi 背景渲染'
import { stripTypeScriptTypes } from 'node:module';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const [root, packages] = process.argv.slice(2);
const { loadThemeFromPath } = await import(`${packages}/coding-agent/dist/modes/interactive/theme/theme.js`);
const { visibleWidth, truncateToWidth, wrapTextWithAnsi } = await import(`${packages}/tui/dist/index.js`);
const { paintRow } = await import(`${root}/pi/extensions/shared/paint-row.ts`);
const read = name => readFileSync(`${root}/pi/extensions/${name}.ts`, 'utf8');
const sidebar = read('nvim-sidebar'), bash = read('rich-tool-render');
const part = (s, start, end) => stripTypeScriptTypes(s.slice(s.indexOf(start), s.indexOf(end)));
const Card = new Function('visibleWidth','truncateToWidth','wrapTextWithAnsi','paintRow',
  part(bash,'const BASH_PREVIEW_LINES','function createRichBashRenderers') + 'return RichBashCard;'
)(visibleWidth,truncateToWidth,wrapTextWithAnsi,paintRow);
const open = new Function('visibleWidth','truncateToWidth','paintRow','todoTasks', `
  let todoModalOpen = false;
  const refreshTodos = () => {}, clamp = (x,l,h) => Math.max(l,Math.min(x,h));
  ${part(sidebar,'function padLine','function leftRight')}
  ${part(sidebar,'async function openTodosModal','function buildTodoRows')}
  return openTodosModal;`);
for (const mode of ['truecolor','256color']) {
  const theme = loadThemeFromPath(`${root}/pi/themes/github-dark.json`,mode);
  const bg = k => theme.getBgAnsi(k);
  assert.equal(bg('toolPendingBg'),bg('toolSuccessBg'));
  assert.equal(new Set(['toolSuccessBg','toolErrorBg','userMessageBg','customMessageBg'].map(bg)).size,4);
  function check(line,width,color) {
    assert.equal(visibleWidth(line),width);
    assert.ok(line.startsWith(color) && line.endsWith('\x1b[49m'));
    for (const reset of line.slice(0,-5).matchAll(/\x1b\[(?:0|49)?m/g)) {
      assert.ok(line.startsWith(color,reset.index + reset[0].length));
    }
  }
  for (const [role,border,iconColor,icon] of [
    ['toolPendingBg','accent','accent','⠋'],
    ['toolSuccessBg','border','success','✔'],
    ['toolErrorBg','error','error','✘'],
  ]) {
    const view = { args:{command:'echo test'}, outputPad:1, isError:role==='toolErrorBg', executionStarted:true };
    const result = role==='toolPendingBg' ? undefined : {content:[{type:'text',text:'test'}]};
    const lines = new Card({view,result},theme).render(60);
    assert.ok(lines.length >= 3);
    assert.ok(lines[0].includes(theme.fg(border,'╭───')));
    assert.ok(lines[0].includes(theme.fg(iconColor,icon)));
    for (const line of lines) check(line.slice(1,-1),58,bg(role));
  }
  const tasks = Array.from({length:25},(_,id)=>({id,status:id?'pending':'in_progress',subject:'测试任务'.repeat(25)}));
  for (const list of [[],tasks]) await open(visibleWidth,truncateToWidth,paintRow,list)({mode:'tui',ui:{custom(factory,options){
    assert.equal(options.overlayOptions.width,76);
    const modal = factory({terminal:{rows:24},requestRender(){}},theme);
    for (const width of [16,36,76]) {
      const rows = modal.render(width);
      rows.forEach((line,i)=>check(line,width,bg(i && i<rows.length-3?'customMessageBg':'toolSuccessBg')));
    }
  }}});
}
JS
pass 'Pi 工具卡片与 Todo 背景、截断和颜色复位'
