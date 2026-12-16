import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadSources, buildPlaceholderList } from './lib/tieba-data.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLACEHOLDER_LIST_PATH = join(HERE, 'all-image-placeholders.json');

/** 重新扫描两个数据源，生成/刷新占位清单文件。只读，不修改源数据。 */
export async function refreshPlaceholderList() {
  const { records } = await loadSources();
  const { items, summary } = buildPlaceholderList(records);

  // 清单没实质变化时不重写，避免仅 generatedAt 变化就产生空提交。
  let prev = null;
  try {
    prev = JSON.parse(await readFile(PLACEHOLDER_LIST_PATH, 'utf8'));
  } catch {
    prev = null;
  }
  if (prev && JSON.stringify({ summary: prev.summary, items: prev.items }) === JSON.stringify({ summary, items })) {
    return { items, summary, changed: false };
  }

  const payload = { generatedAt: new Date().toISOString(), summary, items };
  await writeFile(PLACEHOLDER_LIST_PATH, `${JSON.stringify(payload, null, 2)}\n`);
  return { items, summary, changed: true };
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const { summary } = await refreshPlaceholderList();
  console.log('=== 占位图片汇总 ===');
  console.log(`总数：${summary.total}｜dead（不再试探）：${summary.dead}｜带 archiveUrl：${summary.withArchiveUrl}`);
  console.log('按主题：', JSON.stringify(summary.byThread));
  const domainEntries = Object.entries(summary.byDomain);
  console.log(`按域名（共 ${domainEntries.length} 类，前 25）：`);
  for (const [k, v] of domainEntries.slice(0, 25)) console.log(`  ${k}: ${v}`);
  if (domainEntries.length > 25) console.log(`  …其余 ${domainEntries.length - 25} 个长尾域名`);
  console.log('按失败原因：');
  for (const [k, v] of Object.entries(summary.byReason)) console.log(`  ${k}: ${v}`);
  console.log('完整清单已写入：scripts/all-image-placeholders.json');
}
