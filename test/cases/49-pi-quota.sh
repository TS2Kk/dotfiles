#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"
require_command node
node --input-type=module - "$ROOT" <<'JS' || fail 'Pi 额度视图'
import { stripTypeScriptTypes } from 'node:module';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const root = process.argv[2];
const source = readFileSync(`${root}/pi/extensions/nvim-sidebar.ts`, 'utf8');
assert.equal(JSON.parse(readFileSync(`${root}/pi/subscription-usage.json`)).displayMode, 'used');
// Exercise the actual sidebar renderers with a plain-text theme and no network.
const render = new Function('quotaMenuOpen', 'quotaCardCollapsed', 'quotaStale', stripTypeScriptTypes(`
const activeTheme = {fg: (_,s) => s, bold: s => s};
const quotaCatalog = new Map(['a','b'].map(id => [id, {id, label:id, kind:'subscription',
  windows:[{kind:'hourly', label:'5h', usedPercent:20, remainingPercent:80}]}]));
const quotaProviderPrefs = {}, activeQuotaProviderId = () => 'a';
const isQuotaProviderEnabled = () => true, isQuotaProviderExpanded = () => true;
const clamp = (n,l,h) => Math.max(l,Math.min(n,h)), visibleWidth = s => s.length;
const padLine = s => s, leftRight = (a,b) => a+' '+b;
${source.slice(source.indexOf('function renderProgressBar'),source.indexOf('class SidebarScroll'))}
${source.slice(source.indexOf('function buildQuotaRows'),source.indexOf('function createSidebarColumn'))}
`) + `return buildQuotaRows(40).map(x => x.text).join(' ')`);
for (const [menu, collapsed] of [[true,false],[false,true],[false,false]]) {
  const x = render(menu, collapsed, new Set(['a','b']));
  assert.match(x, /20%/);
  assert.doesNotMatch(x, /80%|~|Refresh/);
  assert.equal(x.match(/cache/g).length, 1);
  if (!menu && !collapsed) assert.match(x, /██░{8}/);
  assert.doesNotMatch(render(menu, collapsed, new Set()), /cache/);
}
JS
pass 'Pi 额度展开、折叠、菜单及过期缓存提示'
