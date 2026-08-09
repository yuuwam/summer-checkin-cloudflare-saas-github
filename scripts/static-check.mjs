import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const publicRoot = join(projectRoot, 'public');
const html = await readFile(join(publicRoot, 'index.html'), 'utf8');

for (const requiredText of [
  '回到今天',
  'function goToday(){const today=localTodayStr();selectedDate=today;calendarMonth=Number(today.slice(5,7));renderAll()}',
  'rel="icon"',
]) {
  if (!html.includes(requiredText)) {
    throw new Error(`index.html 缺少必要内容：${requiredText}`);
  }
}

const inlineScripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
  .map((match) => match[1].trim())
  .filter(Boolean);

for (const [index, source] of inlineScripts.entries()) {
  new vm.Script(source, { filename: `index-inline-${index + 1}.js` });
}

const localTodayFunction = html.match(/function localTodayStr\(\)\{[^\n]+\}/)?.[0];
const goTodayFunction = html.match(/function goToday\(\)\{[^\n]+\}/)?.[0];
if (!localTodayFunction || !goTodayFunction) {
  throw new Error('无法读取“回到今天”的日期函数');
}

const [selectedDate, calendarMonth, expectedDate, renderCount] = vm.runInNewContext(`
  let selectedDate = '';
  let calendarMonth = 0;
  let renderCount = 0;
  function renderAll(){ renderCount += 1; }
  ${localTodayFunction}
  ${goTodayFunction}
  goToday();
  [selectedDate, calendarMonth, localTodayStr(), renderCount];
`);

if (selectedDate !== expectedDate || calendarMonth !== Number(expectedDate.slice(5, 7)) || renderCount !== 1) {
  throw new Error('“回到今天”没有正确更新日期、月份或页面');
}

const localAssetPaths = new Set(
  [...html.matchAll(/(?:src|href)="(\/(?:assets\/[^"?#]+|favicon\.ico))"/g)].map((match) => match[1]),
);

for (const assetPath of localAssetPaths) {
  await access(join(publicRoot, assetPath.slice(1)), constants.R_OK);
}

console.log(`Static checks passed: ${inlineScripts.length} inline scripts and ${localAssetPaths.size} local assets.`);
