/**
 * 厉娜微博外部存档搜寻器（只读搜寻，不改动最终展示数据）
 *
 * 目标：从公开渠道寻找厉娜（UID 1690626497）被同步/存档的历史微博。
 * 原则：
 *  - 只接受能确认为“厉娜本人微博原文”的条目（带 weibo.com/{uid}/{bid} 永久链接，或明确标注的同步页）。
 *  - 第三方评论、新闻转述一律记为 rejected，不写入。
 *  - 来源必须记录，无法确认来源的不写入。
 *  - 失败、被反爬拦截如实记录，不补假数据。
 *
 * 输出：src/data/weibo_external_lina.json（临时汇总，不被页面引用）
 *      图片：public/images/weibo/lina/external/
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { Buffer } from 'node:buffer';

const UID = '1690626497';
const NAME = '厉娜';
const DATA_URL = new URL('../src/data/platform_posts.json', import.meta.url);
const OUT_URL = new URL('../src/data/weibo_external_lina.json', import.meta.url);
const MEDIA_ROOT_URL = new URL('../public/images/weibo/', import.meta.url);
const EXTERNAL_DIR = `lina/external`;

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jitter = () => sleep(2000 + Math.floor(Math.random() * 3001));

function errorText(error) {
  return [error?.name, error?.message].filter(Boolean).join(' | ') || String(error);
}

async function httpText(url, { ua = DESKTOP_UA, referer, accept = 'text/html' } = {}) {
  const response = await fetch(url, {
    headers: {
      'user-agent': ua,
      accept,
      'accept-language': 'zh-CN,zh;q=0.9',
      ...(referer ? { referer } : {}),
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  return { status: response.status, finalUrl: response.url, text };
}

async function httpWithRetry(label, url, options, attempts = 2) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await httpText(url, options);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        const wait = 2000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 500);
        console.warn(`[重试 ${attempt}/${attempts}] ${label}: ${errorText(error)}，${wait}ms 后重试`);
        await sleep(wait);
      }
    }
  }
  throw lastError;
}

const unique = (list) => [...new Set(list)];
const clean = (value = '') =>
  value
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

/** 微博永久链接解析：https://weibo.com/{uid}/{bid} 或 m.weibo.cn/detail/{mid} */
function weiboPermalink(text) {
  const desktop = text.match(/https?:\/\/(?:www\.)?weibo\.com\/1690626497\/([0-9A-Za-z]+)/);
  const mobile = text.match(/https?:\/\/m\.weibo\.cn\/(?:detail|status)\/(\d{10,})/);
  if (desktop) return { url: desktop[0], bid: desktop[1] };
  if (mobile) return { url: mobile[0], mid: mobile[1] };
  return null;
}

/** 从文本推断年份：优先完整日期，其次 YYYY年，最后按“距今 N 年前” */
function inferYear(text = '', now = new Date()) {
  const full = text.match(/(20\d{2})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
  if (full) return { year: full[1], time: `${full[1]}-${full[2].padStart(2, '0')}-${full[3].padStart(2, '0')}` };
  const yearOnly = text.match(/(20\d{2})\s*年/);
  if (yearOnly) return { year: yearOnly[1], time: `${yearOnly[1]}-01-01` };
  const ago = text.match(/(\d+)\s*年前/);
  if (ago) {
    const year = String(now.getFullYear() - Number(ago[1]));
    return { year, time: `${year}-01-01` };
  }
  return { year: null, time: null };
}

// ---------------------------------------------------------------- 渠道 1：百度 / 百家号

async function channelBaidu() {
  const channel = {
    name: '百度个人号/百家号',
    queries: ['厉娜 百家号', '厉娜 个人号', 'site:baijiahao.baidu.com 厉娜'],
    status: 'unknown',
    candidates: 0,
    parsed: 0,
    merged: 0,
    rejected: [],
    blockers: [],
    items: [],
  };

  for (const query of channel.queries) {
    try {
      const { status, text } = await httpWithRetry(`百度 ${query}`, `https://www.baidu.com/s?wd=${encodeURIComponent(query)}`);
      const captcha = /百度安全验证|wappass\.baidu\.com|请输入验证码/.test(text);
      const tooSmall = text.length < 20000;
      const links = unique([...text.matchAll(/mu="([^"]+)"/g)].map((match) => match[1]));
      const titles = [...text.matchAll(/<h3[^>]*>([\s\S]{0,300}?)<\/h3>/g)].map((match) => clean(match[1]));

      console.log(`[百度] "${query}" status=${status} 长度=${text.length} 结果链接=${links.length} 标题=${titles.length}`);
      if (captcha || tooSmall) {
        channel.blockers.push(
          `"${query}" 被反爬拦截（HTTP ${status}，页面 ${text.length} 字节${captcha ? '，出现百度安全验证' : ''}）`
        );
        await jitter();
        continue;
      }

      channel.candidates += links.length;
      const authorLinks = links.filter((link) => /baijiahao\.baidu\.com\/(?:u|s)|author/i.test(link));
      if (!authorLinks.length) {
        channel.blockers.push(`"${query}" 有 ${links.length} 条结果，但没有任何一条指向百家号作者主页`);
      }
      for (const title of titles) {
        if (title.includes(NAME)) channel.rejected.push({ reason: '搜索结果仅为第三方文章标题，非本人微博原文', sample: title.slice(0, 60) });
      }
      await jitter();
    } catch (error) {
      channel.blockers.push(`"${query}" 请求失败：${errorText(error)}`);
    }
  }

  const authorPage = await (async () => {
    try {
      const { status, text } = await httpWithRetry('百家号搜索页', `https://baijiahao.baidu.com/s?word=${encodeURIComponent(NAME)}`);
      if (!text.trim()) {
        channel.blockers.push(`百家号站内搜索返回空响应（HTTP ${status}），无法定位同步主页`);
        return null;
      }
      return text;
    } catch (error) {
      channel.blockers.push(`百家号站内搜索失败：${errorText(error)}`);
      return null;
    }
  })();
  if (authorPage && !/baijiahao\.baidu\.com\/u\?app_id=/.test(authorPage)) {
    channel.blockers.push('百家号站内搜索页面中未找到作者主页（app_id）链接');
  }

  channel.status = channel.merged > 0 ? 'ok' : channel.blockers.length ? 'blocked' : 'empty';
  return channel;
}

// ---------------------------------------------------------------- 渠道 2：微信服务号「心书」

async function channelWechat() {
  const channel = {
    name: '微信服务号「心书」',
    queries: ['心书 厉娜 微博', '心书 微博存档'],
    status: 'unknown',
    candidates: 0,
    parsed: 0,
    merged: 0,
    rejected: [],
    blockers: [],
    items: [],
  };

  for (const query of channel.queries) {
    for (const type of ['2', '1']) {
      const url = `https://weixin.sogou.com/weixin?type=${type}&query=${encodeURIComponent(query)}`;
      try {
        const { status, finalUrl, text } = await httpWithRetry(`搜狗微信 ${query}`, url, {
          referer: 'https://weixin.sogou.com/',
        });
        const captcha = /antispider|请输入验证码|seccodeImage/.test(text) || /antispider/.test(finalUrl);
        console.log(
          `[微信] "${query}" type=${type} status=${status} 长度=${text.length} 标题="${clean((text.match(/<title>([^<]*)<\/title>/) || [])[1] || '')}"`
        );
        if (!text.trim()) {
          channel.blockers.push(`搜狗微信 type=${type} 返回空响应（HTTP ${status}），需要登录或已被反爬拦截`);
        } else if (captcha) {
          channel.blockers.push(`搜狗微信 type=${type} 触发验证码（antispider），无法程序化查询`);
        } else {
          const links = unique([...text.matchAll(/href="(\/link\?url=[^"]+)"/g)].map((match) => match[1]));
          channel.candidates += links.length;
          if (!links.length) channel.blockers.push(`搜狗微信 type=${type} 无有效文章链接`);
        }
        await jitter();
      } catch (error) {
        channel.blockers.push(`搜狗微信 type=${type} 请求失败：${errorText(error)}`);
      }
    }
  }

  channel.blockers.push('微信服务号没有公开的网页查询接口，只能经搜狗微信或客户端内搜索，均需登录/验证');
  channel.status = 'blocked';
  return channel;
}

// ---------------------------------------------------------------- 渠道 3：今日头条

async function channelToutiao() {
  const channel = {
    name: '今日头条',
    queries: ['厉娜 微博', '厉娜 微博 存档', '厉娜 微博 合集'],
    status: 'unknown',
    candidates: 0,
    parsed: 0,
    merged: 0,
    rejected: [],
    blockers: [],
    items: [],
  };

  for (const query of channel.queries) {
    try {
      const { status, text } = await httpWithRetry(`头条搜索 ${query}`, `https://so.toutiao.com/search?keyword=${encodeURIComponent(query)}`, {
        referer: 'https://so.toutiao.com/',
      });
      const titles = unique(
        [...text.matchAll(/"title":"([^"]{4,80})"/g)]
          .map((match) => clean(match[1].replace(/\\u003c[^>]*?\\u003e/g, '')))
          .filter((title) => title.includes(NAME))
      );
      const articleUrls = unique(
        [...text.matchAll(/https?:(?:\\u002F|\\\/|\/){2}(?:www\.)?toutiao\.com(?:\\u002F|\\\/|\/)(?:article|w|video|group)(?:\\u002F|\\\/|\/)[0-9a-zA-Z]+/g)].map(
          (match) => match[0].replace(/\\u002F|\\\//g, '/')
        )
      );
      console.log(`[头条] "${query}" status=${status} 长度=${text.length} 标题=${titles.length} 文章=${articleUrls.length}`);
      channel.candidates += titles.length;

      // 只有正文里出现厉娜微博永久链接，才可能作为“原文同步”解析，否则一律是评论文章。
      const permalink = weiboPermalink(text);
      if (permalink) {
        channel.parsed += 1;
      } else {
        channel.rejected.push({
          reason: '搜索结果均为第三方评论/资讯文章，页面不含 weibo.com/1690626497/ 原文永久链接',
          sample: titles[0] || '',
          count: titles.length,
        });
      }
      if (!titles.length && !articleUrls.length) channel.blockers.push(`"${query}" 未解析出任何结果项`);

      // 头条开放接口需要签名参数，未签名会被静默返回空结果。
      const api = await httpWithRetry(
        `头条接口 ${query}`,
        `https://www.toutiao.com/api/search/content/?keyword=${encodeURIComponent(query)}&offset=0&count=10`,
        { accept: 'application/json' }
      );
      let payload = null;
      try {
        payload = JSON.parse(api.text);
      } catch {
        payload = null;
      }
      if (!payload || !payload.count) {
        channel.blockers.push('头条搜索 API 未签名时返回 0 条（需要 _signature 参数）');
      }
      await jitter();
    } catch (error) {
      channel.blockers.push(`"${query}" 请求失败：${errorText(error)}`);
    }
  }

  channel.status = channel.merged > 0 ? 'ok' : channel.candidates ? 'rejected-only' : 'blocked';
  return channel;
}

// ---------------------------------------------------------------- 合并与图片

function fingerprints(item) {
  const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return hash({ text: item.text, images: item.images });
}

async function localizeExternalImage(url, referer) {
  try {
    const response = await fetch(url, {
      headers: { 'user-agent': DESKTOP_UA, referer: referer || 'https://weibo.com/', accept: 'image/*' },
      signal: AbortSignal.timeout(25000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const input = Buffer.from(await response.arrayBuffer());
    if (!input.length) throw new Error('图片为空');
    const { default: sharp } = await import('sharp');
    const output = await sharp(input, { animated: false })
      .rotate()
      .resize({ width: 1080, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 78, mozjpeg: true })
      .toBuffer();
    const hash = createHash('sha256').update(output).digest('hex');
    const dirUrl = new URL(`${EXTERNAL_DIR}/`, MEDIA_ROOT_URL);
    await mkdir(dirUrl, { recursive: true });
    await writeFile(new URL(`${hash}.jpg`, dirUrl), output);
    const publicPath = `/images/weibo/${EXTERNAL_DIR}/${hash}.jpg`;
    console.log(`[图片保存] ${publicPath} ${(output.length / 1024).toFixed(1)} KB`);
    return { path: publicPath, status: 'localized' };
  } catch (error) {
    console.warn(`[图片保链接] ${url.slice(0, 80)}: ${errorText(error)}`);
    return { path: url, status: 'unavailable' };
  }
}

async function mergeItems(archive, channels) {
  const existing = archive.lina.platforms.weibo.posts || [];
  const existingIds = new Set(existing.map((post) => String(post.id)));
  const existingFingerprints = new Set(
    existing.map((post) => fingerprints({ text: post.text, images: post.images || [] }))
  );

  const accepted = [];
  const rejected = [];
  for (const channel of channels) {
    for (const item of channel.items) {
      if (!item.source) {
        rejected.push({ channel: channel.name, reason: '缺少来源标记', sample: item.text?.slice(0, 40) });
        continue;
      }
      if (item.id && existingIds.has(String(item.id))) {
        rejected.push({ channel: channel.name, reason: '与现有 40 条微博 ID 重复', sample: item.text?.slice(0, 40) });
        continue;
      }
      if (existingFingerprints.has(fingerprints(item))) {
        rejected.push({ channel: channel.name, reason: '正文与现有微博内容重复', sample: item.text?.slice(0, 40) });
        continue;
      }
      channel.merged += 1;
      accepted.push(item);
    }
  }
  return { accepted, rejected };
}

// ---------------------------------------------------------------- 主流程

async function main() {
  const archive = JSON.parse(await readFile(DATA_URL, 'utf8'));

  console.log('=== 渠道 1/3：百度个人号 / 百家号');
  const baidu = await channelBaidu();
  console.log('\n=== 渠道 2/3：微信服务号「心书」');
  const wechat = await channelWechat();
  console.log('\n=== 渠道 3/3：今日头条');
  const toutiao = await channelToutiao();

  const channels = [baidu, wechat, toutiao];
  const { accepted, rejected } = await mergeItems(archive, channels);

  // 发布时间缺失时，按正文/来源标注推断大致年份，供年份筛选使用。
  for (const item of accepted) {
    if (!item.year) {
      const guess = inferYear(`${item.time || ''} ${item.text || ''}`);
      item.year = guess.year;
      if (!item.time && guess.time) item.time = guess.time;
    }
  }

  for (const item of accepted) {
    if (!Array.isArray(item.images) || !item.images.length) continue;
    const localized = [];
    for (const image of item.images) {
      const result = await localizeExternalImage(image, item.sourceUrl);
      localized.push(result.path);
      if (result.status === 'unavailable') item.imageStatus = 'unavailable';
      await jitter();
    }
    item.images = localized;
  }

  const channelRejected = channels.reduce(
    (total, channel) => total + channel.rejected.reduce((sum, entry) => sum + (entry.count || 1), 0),
    0
  );

  const report = {
    generatedAt: new Date().toISOString(),
    target: { name: NAME, uid: UID, existingPosts: (archive.lina.platforms.weibo.posts || []).length },
    note: '临时汇总文件，不被页面引用；只有确认来源且能解析为本人微博原文的条目才会进入 accepted。',
    channels: channels.map((channel) => ({
      name: channel.name,
      queries: channel.queries,
      status: channel.status,
      candidates: channel.candidates,
      parsed: channel.parsed,
      merged: channel.merged,
      rejectedCount: channel.rejected.reduce((sum, entry) => sum + (entry.count || 1), 0),
      blockers: channel.blockers,
      rejected: channel.rejected,
    })),
    acceptedCount: accepted.length,
    rejectedCount: channelRejected + rejected.length,
    searchRejectedCount: channelRejected,
    mergeRejectedCount: rejected.length,
    rejected,
    items: accepted,
  };

  await writeFile(OUT_URL, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('\n=== 汇总');
  for (const channel of report.channels) {
    console.log(
      `- ${channel.name}: 状态=${channel.status} 候选=${channel.candidates} 可解析=${channel.parsed} 合并=${channel.merged} 拒绝=${channel.rejectedCount}`
    );
    for (const blocker of channel.blockers) console.log(`    阻塞：${blocker}`);
  }
  console.log(`\n已写入 ${OUT_URL.pathname}`);
  console.log(
    `可合并 ${report.acceptedCount} 条，拒绝 ${report.rejectedCount} 条（搜索阶段 ${report.searchRejectedCount} + 合并阶段 ${report.mergeRejectedCount}），现有 ${report.target.existingPosts} 条未改动`
  );
}

main().catch((error) => {
  console.error(`[失败] ${errorText(error)}`);
  process.exitCode = 1;
});
