#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"
if [[ ! -f /usr/lib/node_modules/pi/packages/coding-agent/dist/core/extensions/loader.js ]]; then
  skip 'Pi tmux 图片' '未安装系统 Pi 包'
  exit 0
fi
TMUX=test KITTY_WINDOW_ID=1 PI_IMAGE_PROTOCOL=kitty node --input-type=module - "$ROOT" <<'JS' || fail 'Pi tmux 图片定位'
import assert from 'node:assert/strict';
import { loadExtensions } from '/usr/lib/node_modules/pi/packages/coding-agent/dist/core/extensions/loader.js';
import { HStack, ScrollView, Image, visibleWidth, setCellDimensions, setImageTranscoder } from '/usr/lib/node_modules/pi/packages/tui/dist/index.js';
import { renderLayoutFrame } from '/usr/lib/node_modules/pi/packages/tui/dist/layout.js';
const writes = [];
process.stdout.write = chunk => { writes.push(String(chunk)); return true; };
const original = Image.prototype.render;
const result = await loadExtensions([process.argv[2]+'/pi/extensions/tmux-kitty-images.ts'], process.cwd());
assert.deepEqual(result.errors, []);
const fire = name => result.extensions[0].handlers.get(name)[0]({}, {mode:'tui',ui:{setWidget(){}}});
fire('session_start');
setCellDimensions({widthPx:9,heightPx:18});
setImageTranscoder(() => 'A'.repeat(5000));
const page = new Image('input','image/jpeg',{}, {}, {widthPx:840,heightPx:1200});
const cells = page.render(150);
assert.equal(cells.length,30);
assert.ok(cells.every(line => visibleWidth(line)===42 && !line.includes('\x1b_G')));
assert.equal(writes.length,1);
assert.match(writes[0],/^\x1bPtmux;\x1b\x1b_Ga=T,.*U=1,i=\d+,m=1;/);
assert.equal(writes[0].split('\x1bPtmux;').length,3);
assert.equal(page.render(150),cells);
const scroll = new ScrollView(page,{scrollbar:'hidden'});
const root = new HStack([
  {component:{render:()=>Array(8).fill('sidebar'),invalidate(){}},basis:30,grow:0,shrink:0},
  {component:scroll,basis:0,grow:1,shrink:1},
]);
const frame = () => renderLayoutFrame(root,180,8,()=>{}).lines;
for (const top of [0,7,22]) {
  scroll.scrollTo(top);
  frame().forEach((line,index)=>{
    assert.ok(line.includes('sidebar'));
    assert.equal(visibleWidth(line.split('\u{10eeee}')[0]),30);
    assert.ok(line.includes(cells[top+index]));
  });
}
assert.equal(writes.length,1);
assert.ok(page.render(22).every(line=>visibleWidth(line)<=20));
assert.match(writes[1],/a=d,d=I/);
const id = write => Number(/,i=(\d+)/.exec(write)[1]);
assert.equal(id(writes[0]),id(writes[1]));
assert.notEqual(id(writes[0]),id(writes[2]));
const wide = new Image('AAAA','image/png',{}, {maxWidthCells:120}, {widthPx:1200,heightPx:300});
const row = wide.render(150)[0];
assert.equal(visibleWidth(row),64);
assert.equal(new Set(row.match(/\u{10eeee}../gu)).size,64);
const rgb = row.match(/38;2;(\d+);(\d+);(\d+)m/).slice(1).map(Number);
assert.equal(rgb[0]*65536+rgb[1]*256+rgb[2],id(writes.at(-1)));
fire('session_shutdown');
assert.equal(Image.prototype.render,original);
assert.match(writes.at(-1),/a=d,d=I/);
delete process.env.TMUX;
process.env.TERM='xterm-kitty';
fire('session_start');
assert.equal(Image.prototype.render,original);
fire('session_shutdown');
JS
pass 'Pi tmux 图片随侧栏、滚动、缩放定位并清理'
