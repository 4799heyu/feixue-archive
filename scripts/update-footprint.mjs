import { rebuildFootprint } from './lib/footprint.mjs';

/**
 * 用现有微博数据重建 /activity 的足迹数据（timeline.json + status.json）。
 * 一般不需要手动跑：每日抓取脚本会自动增量更新。
 *
 * 用法：
 *   npm run update:footprint
 */

const { eventsTotal, eventsAdded, status } = await rebuildFootprint();

console.log('[完成] 足迹数据重建');
console.log(`  timeline 事件 ${eventsTotal} 条（本次补齐 ${eventsAdded} 条）`);
for (const person of status.people) {
  console.log(
    `  ${person.name}：最新发博 ${person.lastPostAt || '无'}｜共 ${person.postCount} 条｜观测 ${person.lastCheckedAt}`
  );
}
console.log('  写入 src/data/timeline.json、src/data/status.json');
