import { readFile, rename, writeFile } from 'node:fs/promises';

/**
 * 「最近活跃足迹」数据层：只记录真实发生的事（发博 / 编辑 / 观测检查），
 * 不生成任何“在线时长”之类无法验证的数据。
 *
 * 数据来源：src/data/platform_posts.json（GitHub Actions 每日 6 次访客模式抓取）。
 * 产出：src/data/timeline.json（事件流，倒序）与 src/data/status.json（每人最新状态）。
 */

const POSTS_URL = new URL('../../src/data/platform_posts.json', import.meta.url);
const STATUS_URL = new URL('../../src/data/status.json', import.meta.url);
const TIMELINE_URL = new URL('../../src/data/timeline.json', import.meta.url);

const USERS = [
  { id: 'xufei', name: '许飞', initial: '飞' },
  { id: 'lina', name: '厉娜', initial: '娜' },
];
const SYSTEM_PERSON = { id: 'system', name: '自动检查', initial: '⚙' };

// 时间轴最多保留的事件数，避免无限增长
const MAX_EVENTS = 400;
// 初始化时每人取最近多少条微博生成事件
const RECENT_POSTS_PER_USER = 60;

function beijingParts(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value ?? '00';
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

/** Date → 北京时间 ISO（带 +08:00 偏移），便于前端直接展示与排序 */
function isoBeijing(date = new Date()) {
  const p = beijingParts(date);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}+08:00`;
}

/** 微博数据里的 "YYYY-MM-DD HH:mm"（北京时间）→ ISO */
function postTimeToIso(time) {
  const matched = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(time || ''));
  if (!matched) return null;
  const [, y, mo, d, h, mi] = matched;
  return `${y}-${mo}-${d}T${h}:${mi}:00+08:00`;
}

function beijingDate(date = new Date()) {
  const p = beijingParts(date);
  return `${p.year}-${p.month}-${p.day}`;
}

function excerpt(text, length = 48) {
  const plain = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return '';
  return plain.length > length ? `${plain.slice(0, length)}…` : plain;
}

async function readJson(url, fallback) {
  try {
    return JSON.parse(await readFile(url, 'utf8'));
  } catch {
    return fallback;
  }
}

function sortEvents(events) {
  return events.sort((a, b) => {
    const diff = Date.parse(b.time) - Date.parse(a.time);
    return diff !== 0 ? diff : String(b.id).localeCompare(String(a.id));
  });
}

function postEvent(userId, post) {
  const time = postTimeToIso(post.time);
  if (!time) return null;
  return {
    id: `post:${userId}:${post.id}`,
    user: userId,
    type: 'post',
    time,
    text: `发布新微博：${excerpt(post.text)}`,
    url: post.url || null,
    postId: String(post.id),
    ...(post.images?.length ? { imagesCount: post.images.length } : {}),
  };
}

/** 从 posts 数据补齐每人的最近 N 条发博事件（幂等，按 id 去重） */
function ensureRecentPostEvents(events, postsByUser, limit = RECENT_POSTS_PER_USER) {
  const index = new Set(events.map((event) => event.id));
  let added = 0;
  for (const user of USERS) {
    const posts = (postsByUser[user.id] || [])
      .slice()
      .sort((a, b) => String(b.time).localeCompare(String(a.time)))
      .slice(0, limit);
    for (const post of posts) {
      const event = postEvent(user.id, post);
      if (!event || index.has(event.id)) continue;
      events.push(event);
      index.add(event.id);
      added += 1;
    }
  }
  return added;
}

async function loadPosts() {
  const archive = await readJson(POSTS_URL, {});
  const postsByUser = {};
  for (const user of USERS) {
    postsByUser[user.id] = archive?.[user.id]?.platforms?.weibo?.posts || [];
  }
  return postsByUser;
}

function buildStatus(people, postsByUser, runAt) {
  const checkedAt = isoBeijing(runAt);
  return {
    updatedAt: checkedAt,
    note: '数据来自 GitHub Actions 每日 6 次访客模式抓取，仅记录真实发博/编辑与观测时间，不统计在线时长。',
    people: people.map((user) => {
      const latest = (postsByUser[user.id] || [])
        .slice()
        .sort((a, b) => String(b.time).localeCompare(String(a.time)))[0];
      return {
        id: user.id,
        name: user.name,
        initial: user.initial,
        lastPostAt: latest ? postTimeToIso(latest.time) : null,
        latestPostId: latest ? String(latest.id) : null,
        latestPostUrl: latest?.url || null,
        lastCheckedAt: checkedAt,
        postCount: (postsByUser[user.id] || []).length,
      };
    }),
  };
}

async function writeJsonAtomic(url, data) {
  const temp = new URL(`${url.pathname}.tmp`, url);
  await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(temp, url);
}

/**
 * 抓取后同步足迹：
 *  - 补齐最近 N 条发博事件；
 *  - 追加本轮发现的编辑事件；
 *  - 每天最多追加一条“自动检查”事件；
 *  - 没有事件变化且当天已记录过观测时，不重写 status（避免无意义提交）。
 */
export async function updateFootprint({ runAt = new Date(), edits = [] } = {}) {
  const postsByUser = await loadPosts();
  const timeline = await readJson(TIMELINE_URL, { events: [] });
  const previousStatus = await readJson(STATUS_URL, { people: [] });

  const events = Array.isArray(timeline.events) ? [...timeline.events] : [];
  const index = new Set(events.map((event) => event.id));

  let added = ensureRecentPostEvents(events, postsByUser);

  // 本轮发现的编辑（保留 editHistory 原逻辑，这里只追加事件）
  for (const edit of edits) {
    const id = `edit:${edit.user}:${edit.postId}:${isoBeijing(runAt)}`;
    if (index.has(id)) continue;
    events.push({
      id,
      user: edit.user,
      type: 'edit',
      time: isoBeijing(runAt),
      text: `编辑了微博：${excerpt(edit.text)}`,
      url: edit.url || null,
      postId: String(edit.postId),
      ...(edit.imagesCount ? { imagesCount: edit.imagesCount } : {}),
    });
    index.add(id);
    added += 1;
  }

  // 每天一条“自动检查”，证明数据是真实观测而非伪造
  const today = beijingDate(runAt);
  const checkId = `check:${today}`;
  if (!index.has(checkId)) {
    events.push({
      id: checkId,
      user: SYSTEM_PERSON.id,
      type: 'check',
      time: isoBeijing(runAt),
      text: '自动检查：访客模式抓取了两位的最新微博（未登录、未保存 Cookie）',
      url: null,
      postId: null,
    });
    index.add(checkId);
    added += 1;
  }

  const kept = sortEvents(events).slice(0, MAX_EVENTS);
  const eventsChanged =
    kept.length !== (timeline.events?.length || 0) ||
    kept.some((event, i) => event.id !== timeline.events?.[i]?.id);

  if (eventsChanged) {
    await writeJsonAtomic(TIMELINE_URL, {
      updatedAt: isoBeijing(runAt),
      note: '只记录真实的发博 / 编辑 / 观测事件；不包含在线时长等无法验证的数据。',
      events: kept,
    });
  }

  // status：有事件变化、或当天还没记录过观测时才写，避免每次抓取都产生提交
  const nextStatus = buildStatus(USERS, postsByUser, runAt);
  const prevCheckedDate = String(previousStatus?.people?.[0]?.lastCheckedAt || '').slice(0, 10);
  const statusChanged =
    eventsChanged ||
    prevCheckedDate !== today ||
    JSON.stringify(previousStatus?.people) !== JSON.stringify(nextStatus.people);

  if (statusChanged) await writeJsonAtomic(STATUS_URL, nextStatus);

  return {
    eventsAdded: added,
    eventsTotal: kept.length,
    wroteTimeline: eventsChanged,
    wroteStatus: statusChanged,
    latest: nextStatus.people,
  };
}

/** 全量重建（初始化 / 手动修复用）：用现有微博数据重新生成时间轴与状态 */
export async function rebuildFootprint({ now = new Date() } = {}) {
  const postsByUser = await loadPosts();
  const timeline = await readJson(TIMELINE_URL, { events: [] });

  // 保留无法从微博数据重建的事件（编辑 / 检查）
  const kept = (timeline.events || []).filter((event) => event.type === 'edit' || event.type === 'check');
  const events = [...kept];
  const added = ensureRecentPostEvents(events, postsByUser);
  const sorted = sortEvents(events).slice(0, MAX_EVENTS);

  await writeJsonAtomic(TIMELINE_URL, {
    updatedAt: isoBeijing(now),
    note: '只记录真实的发博 / 编辑 / 观测事件；不包含在线时长等无法验证的数据。',
    events: sorted,
  });

  const status = buildStatus(USERS, postsByUser, now);
  await writeJsonAtomic(STATUS_URL, status);

  return { eventsAdded: added, eventsTotal: sorted.length, status };
}
