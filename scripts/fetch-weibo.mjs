import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { updateFootprint } from './lib/footprint.mjs';

const DATA_URL = new URL('../src/data/platform_posts.json', import.meta.url);
const MEDIA_ROOT_URL = new URL('../public/images/weibo/', import.meta.url);
const PROGRESS_URL = new URL('./weibo-progress.json', import.meta.url);
const DESKTOP_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const requestedTarget = Number(process.env.WEIBO_TARGET) || 0;
// 仅抓每页最新微博（供每日定时任务使用），不触达历史深分页。
const LATEST_ONLY = process.env.WEIBO_LATEST === '1';
// 回访最近 N 条并重新合并，用于捕捉「id 不变但内容/图片被编辑」的更新；默认关闭。
const RECHECK_LATEST = Number(process.env.WEIBO_RECHECK_LATEST) || 0;
const ACCOUNTS = [
  { key: 'xufei', uid: '1232114604', expectedName: '许飞', target: requestedTarget || 300 },
  { key: 'lina', uid: '1690626497', expectedName: '厉娜', target: requestedTarget || 20 },
];
const requestedUser = process.env.WEIBO_USER?.trim();
const SELECTED_ACCOUNTS = requestedUser
  ? ACCOUNTS.filter((account) => account.key === requestedUser)
  : ACCOUNTS;
if (!SELECTED_ACCOUNTS.length) throw new Error(`未知 WEIBO_USER：${requestedUser}`);

const randomDelay = () =>
  new Promise((resolve) => setTimeout(resolve, 1000 + Math.floor(Math.random() * 1001)));

// 分页请求之间保持 2~5 秒随机间隔，避免触发风控。
const apiDelay = () =>
  new Promise((resolve) => setTimeout(resolve, 2000 + Math.floor(Math.random() * 3001)));

// 失败重试指数退避：2s、4s、8s…，并附加少量随机抖动。
const backoffDelay = (attempt) =>
  new Promise((resolve) =>
    setTimeout(resolve, Math.min(30000, 2000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 800))
  );

async function readProgress() {
  try {
    return JSON.parse(await readFile(PROGRESS_URL, 'utf8'));
  } catch {
    return {};
  }
}

const errorText = (error) => {
  const parts = [error?.code, error?.message].filter(Boolean);
  if (error?.context?.status) parts.push(`HTTP ${error.context.status}`);
  return parts.join(' | ') || String(error);
};

async function retry(label, task, attempts = 3, delayFn = backoffDelay) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      console.warn(`[重试 ${attempt}/${attempts}] ${label}: ${errorText(error)}`);
      if (attempt < attempts) await delayFn(attempt);
    }
  }
  throw lastError;
}

function assertIdentity(profile, account) {
  const id = String(profile.id ?? profile.uid ?? '');
  const name = profile.name ?? profile.screen_name;
  const verified = profile.verification?.isVerified ?? profile.verified;
  const reason = profile.verification?.reason ?? profile.verified_reason ?? '无认证说明';

  console.log(`[账号核验] UID ${id}｜昵称 ${name}｜认证 ${verified ? '是' : '否'}｜${reason}`);
  if (id !== account.uid || name !== account.expectedName || !verified) {
    throw new Error(
      `账号核验失败：期望 ${account.expectedName}（${account.uid}）的本人认证号，实际为 ${name}（${id}）`
    );
  }
}

function formatTime(value) {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(value));
  const get = (type) => parts.find((part) => part.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

function largeImage(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    url.pathname = url.pathname.replace(
      /\/(thumbnail|orj360|orj480|bmiddle|mw690|mw1024|mw2000|large)\//,
      '/large/'
    );
    if (url.hostname.endsWith('sinaimg.cn')) url.search = '';
    return url.toString();
  } catch {
    return value;
  }
}

function mediumImage(value) {
  return largeImage(value)?.replace('/large/', '/mw1024/') || null;
}

const MEDIA_HASH_INDEX = new Map();

async function indexMediaDirectory(directoryUrl, publicPrefix) {
  let entries;
  try {
    entries = await readdir(directoryUrl, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const entryUrl = new URL(entry.name, directoryUrl);
    if (entry.isDirectory()) {
      await indexMediaDirectory(new URL(`${entry.name}/`, directoryUrl), `${publicPrefix}${entry.name}/`);
    } else if (/\.(?:jpe?g|webp)$/i.test(entry.name)) {
      const bytes = await readFile(entryUrl);
      const hash = createHash('sha256').update(bytes).digest('hex');
      if (!MEDIA_HASH_INDEX.has(hash)) MEDIA_HASH_INDEX.set(hash, `${publicPrefix}${entry.name}`);
    }
  }
}

async function localizeImage(remoteUrl, account, year) {
  const sourceName = remoteUrl?.split('/').pop()?.slice(0, 80) || 'unknown';
  try {
    const input = await retry(
      `下载图片 ${sourceName}`,
      async () => {
        const response = await fetch(mediumImage(remoteUrl), {
          headers: {
            'user-agent': DESKTOP_UA,
            referer: 'https://weibo.com/',
            accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          },
          signal: AbortSignal.timeout(30000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const buffer = Buffer.from(await response.arrayBuffer());
        if (!buffer.length) throw new Error('图片响应为空');
        return buffer;
      },
      2
    );
    const output = await sharp(input, { animated: false })
      .rotate()
      .resize({ width: 1080, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 78, mozjpeg: true })
      .toBuffer();
    const hash = createHash('sha256').update(output).digest('hex');
    const duplicate = MEDIA_HASH_INDEX.get(hash);
    if (duplicate) {
      console.log(`[图片去重] 复用 ${duplicate}`);
      return duplicate;
    }

    const fileUrl = new URL(`${account.key}/${year}/${hash}.jpg`, MEDIA_ROOT_URL);
    const publicPath = `/images/weibo/${account.key}/${year}/${hash}.jpg`;
    await mkdir(new URL(`${account.key}/${year}/`, MEDIA_ROOT_URL), { recursive: true });
    await writeFile(fileUrl, output);
    MEDIA_HASH_INDEX.set(hash, publicPath);
    console.log(`[图片保存] ${publicPath} ${(output.length / 1024).toFixed(1)} KB`);
    return publicPath;
  } catch (error) {
    console.warn(`[图片跳过] ${sourceName}: ${errorText(error)}`);
    return null;
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 350 + Math.floor(Math.random() * 350)));
  }
}

async function localizeImages(remoteUrls, account, year) {
  const localPaths = [];
  for (const remoteUrl of remoteUrls) {
    const path = await localizeImage(remoteUrl, account, year);
    if (path) localPaths.push(path);
  }
  return localPaths;
}

async function localizeAccountMedia(account, posts) {
  for (const post of posts) {
    if (post.reuseMedia) {
      post.images = post.reuseMedia.images;
      post.video = post.reuseMedia.video;
      if (post.repost) post.repost.images = post.reuseMedia.repostImages;
      delete post.reuseMedia;
      delete post.forceMedia;
      continue;
    }
    const year = post.time.slice(0, 4);
    post.images = await localizeImages(post.images, account, year);
    if (post.video) post.video = await localizeImage(post.video, account, year);
    if (post.repost) {
      post.repost.images = await localizeImages(post.repost.images, account, year);
    }
    delete post.forceMedia;
  }
  console.log(`[媒体本地化完成] ${account.expectedName}`);
}

function fingerprints(post) {
  const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return {
    contentHash: hash({
      text: post.text,
      images: post.images,
      video: post.video,
      videoUrl: post.videoUrl,
      repost: post.repost,
    }),
    mediaHash: hash({
      images: post.images,
      video: post.video,
      repostImages: post.repost?.images || [],
    }),
  };
}

async function archiveImage(oldPath, account, basename) {
  if (!oldPath) return null;
  if (!oldPath.startsWith('/images/weibo/')) {
    console.warn(`[历史图片跳过] 非本地路径：${oldPath}`);
    return null;
  }
  const filename = `${basename}.jpg`;
  const targetUrl = new URL(`${account.key}/history/${filename}`, MEDIA_ROOT_URL);
  const publicPath = `/images/weibo/${account.key}/history/${filename}`;
  try {
    await copyFile(new URL(`../public${oldPath}`, import.meta.url), targetUrl);
    return publicPath;
  } catch (error) {
    console.warn(`[历史图片跳过] ${oldPath}: ${errorText(error)}`);
    return null;
  }
}

async function archiveImages(oldPaths, account, basename) {
  const paths = [];
  for (let index = 0; index < oldPaths.length; index += 1) {
    const path = await archiveImage(oldPaths[index], account, `${basename}_${index + 1}`);
    if (path) paths.push(path);
  }
  return paths;
}

async function createHistorySnapshot(existing, account, savedAt) {
  await mkdir(new URL(`${account.key}/history/`, MEDIA_ROOT_URL), { recursive: true });
  const version = (existing.editHistory?.length || 0) + 1;
  const basename = `${existing.id}_v${version}`;
  return {
    savedAt,
    text: existing.text,
    contentHash: existing.contentHash ?? null,
    mediaHash: existing.mediaHash ?? null,
    images: await archiveImages(existing.images || [], account, basename),
    videoCover: await archiveImage(existing.video, account, `${basename}_video`),
    videoUrl: existing.videoUrl || null,
    repost: existing.repost
      ? {
          ...existing.repost,
          images: await archiveImages(
            existing.repost.images || [],
            account,
            `${basename}_repost`
          ),
        }
      : null,
  };
}

async function mergePostHistory(post, existing, account, previousFetchedAt, now) {
  const { contentHash, mediaHash } = fingerprints(post);
  // 老数据首次迁移时只能可靠比较正文；同时建立媒体指纹，后续即可完整比对。
  // 缺失 sourceMode 的旧记录来源未知，一律视为换源，只重建基线、不记历史。
  const sourceChanged = Boolean(existing) && existing.sourceMode !== post.sourceMode;
  const changed = existing
    ? !sourceChanged && (existing.contentHash
      ? existing.contentHash !== contentHash
      : existing.text !== post.text)
    : false;
  const mediaChanged = existing?.mediaHash ? existing.mediaHash !== mediaHash : false;
  const oldSavedAt = existing?.savedAt || previousFetchedAt || now;
  const editHistory = Array.isArray(existing?.editHistory) ? [...existing.editHistory] : [];

  if (changed) {
    const signature = (value) =>
      JSON.stringify({
        text: value?.text ?? '',
        images: value?.images || [],
        videoCover: value?.videoCover ?? value?.video ?? null,
        videoUrl: value?.videoUrl ?? null,
        repost: value?.repost?.images || [],
      });
    const last = editHistory.at(-1);
    // 相同旧版本只记一次，避免反复回访把同一内容重复追加。
    // 老快照没有 contentHash，退化为比较本文与媒体字段。
    const duplicate = last
      ? last.contentHash && existing.contentHash
        ? last.contentHash === existing.contentHash
        : signature(last) === signature(existing)
      : false;
    if (duplicate) {
      console.log(`[编辑已记录] ${account.expectedName} 微博 ${post.id}，跳过重复历史版本`);
    } else {
      editHistory.push(await createHistorySnapshot(existing, account, oldSavedAt));
      console.log(`[发现编辑] ${account.expectedName} 微博 ${post.id}，已保存第 ${editHistory.length} 个历史版本`);
    }
  }

  return {
    ...post,
    contentHash,
    mediaHash,
    savedAt: !existing || changed || sourceChanged ? now : oldSavedAt,
    latestEditedAt: changed ? now : existing?.latestEditedAt || null,
    editHistory,
    reuseMedia:
      existing && !mediaChanged
        ? {
            images: existing.images || [],
            video: existing.video || null,
            repostImages: existing.repost?.images || [],
          }
        : null,
  };
}

const isLongText = (text) => /(?:\.{3}|…)全文\s*$/.test(text ?? '');

function mediaOf(tweet) {
  const media = Array.isArray(tweet.media) ? tweet.media : [];
  const images = media
    .filter((item) => item.type !== 'video')
    .map((item) => largeImage(item.imageUrl))
    .filter(Boolean);
  const video = media.find((item) => item.type === 'video');
  return {
    images,
    video: largeImage(video?.imageUrl) ||
      (tweet.pageInfo?.objectType === 'video' ? largeImage(tweet.pageInfo.pagePic) : null),
    videoUrl: video
      ? tweet.pageInfo?.pageUrl || tweet.permanentVideoUrl || tweet.sourceUrl || null
      : null,
  };
}

function rawImages(raw) {
  const pictures = Array.isArray(raw?.pics)
    ? raw.pics
    : Object.values(raw?.pic_infos || {});
  return pictures
    .map((pic) => largeImage(pic.large?.url || pic.original?.url || pic.url))
    .filter(Boolean);
}

function normalizeSdkTweet(tweet, uid, raw) {
  const media = mediaOf(tweet);
  const repost = tweet.retweetedStatus;
  const repostMedia = repost ? mediaOf(repost) : null;
  const images = rawImages(raw);
  const repostImages = rawImages(raw?.retweeted_status);
  return {
    id: String(tweet.id),
    time: formatTime(tweet.createdAt),
    url: tweet.sourceUrl || `https://weibo.com/${uid}/${tweet.mblogId}`,
    text: tweet.text,
    likes: tweet.stats?.likes ?? 0,
    images: images.length ? images : media.images,
    video: media.video,
    videoUrl: media.videoUrl,
    repost: repost
      ? {
          id: String(repost.id),
          author: repost.user?.name || '原微博作者',
          text: repost.text,
          url:
            repost.sourceUrl ||
            `https://weibo.com/${repost.user?.id || ''}/${repost.mblogId}`,
          images: repostImages.length ? repostImages : repostMedia.images,
        }
      : null,
  };
}

async function fetchWithSdk(account) {
  const { WeiboSDK, fetchTransport } = await import('@chilfish/weibo-sdk');
  const cookie = process.env.WEIBO_COOKIE?.trim();
  const rawById = new Map();
  const hooks = {
    onRaw: async (raw, meta) => {
      if (meta.endpoint !== 'api/container/getIndex') return;
      for (const card of raw.data?.cards || []) {
        if (card.mblog && String(card.mblog.user?.id || card.mblog.user?.idstr) === account.uid) {
          rawById.set(String(card.mblog.idstr || card.mblog.id), card.mblog);
        }
      }
    },
  };
  const sdk = new WeiboSDK({
    auth: cookie ? 'cookie' : 'guest',
    ...(cookie ? { cookie } : {}),
    transport: fetchTransport(),
    hooks,
  });

  const profile = await retry(`${account.expectedName}资料`, () =>
    sdk.users.getById(account.uid)
  );
  assertIdentity(profile, account);
  await randomDelay();

  const result = { profile, partial: false, stoppedReason: null, posts: [] };
  try {
    const page = await retry(
      `${account.expectedName} SDK 分页`,
      () => sdk.tweets.listByUserId(account.uid, { count: Math.min(account.target, 20) }),
      1
    );
    result.posts = rawById.size
      ? [...rawById.values()].map((tweet) => normalizeRawTweet(tweet, account.uid))
      : page.tweets
          .filter((tweet) => String(tweet.user?.id) === account.uid)
          .map((tweet) =>
            normalizeSdkTweet(tweet, account.uid, rawById.get(String(tweet.id)))
          );
    result.partial = Boolean(page.partial) || result.posts.length < account.target;
  } catch (error) {
    if (!rawById.size) throw error;
    result.posts = [...rawById.values()].map((tweet) => normalizeRawTweet(tweet, account.uid));
    result.partial = true;
    result.stoppedReason = errorText(error);
    console.warn(`[SDK 分页停止] ${account.expectedName}: ${result.stoppedReason}`);
  }

  result.posts.sort((a, b) => b.time.localeCompare(a.time));
  result.posts = result.posts.slice(0, account.target);
  if (!result.posts.length) throw new Error('时间线没有返回微博');
  return result;
}

function parseJsonp(text) {
  return JSON.parse(text.slice(text.indexOf('(') + 1, text.lastIndexOf(')')));
}

async function issueGuestCookie() {
  const gen = await retry('访客令牌 genvisitor', async () => {
    const response = await fetch('https://visitor.passport.weibo.cn/visitor/genvisitor', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': MOBILE_UA,
        referer: 'https://m.weibo.cn/',
      },
      body: 'cb=gen_callback&fp=%7B%22os%22%3A%221%22%7D',
    });
    const body = parseJsonp(await response.text());
    if (!body.data?.tid) throw new Error(`访客令牌签发失败：${JSON.stringify(body)}`);
    return body.data.tid;
  });
  await randomDelay();

  return retry('访客令牌 incarnate', async () => {
    const response = await fetch(
      `https://visitor.passport.weibo.cn/visitor/visitor?a=incarnate&t=${encodeURIComponent(gen)}&w=2&c=095&gc=&cb=cross_domain&from=sinawap`,
      { headers: { 'user-agent': MOBILE_UA, referer: 'https://m.weibo.cn/' } }
    );
    const body = parseJsonp(await response.text());
    const setCookies = response.headers.getSetCookie?.() || [];
    const pick = (name) =>
      setCookies
        .map((value) => value.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))?.[1])
        .find(Boolean) || body.data?.[name.toLowerCase()];
    if (!pick('SUB')) throw new Error('访客接口未返回 SUB Cookie');
    return `SUB=${pick('SUB')}; SUBP=${pick('SUBP') || ''}; _T_WM=1`;
  });
}

let fallbackCookie;
async function mobileJson(url, uid) {
  if (!fallbackCookie) {
    fallbackCookie = process.env.WEIBO_COOKIE?.trim() || (await issueGuestCookie());
  }
  return retry('m.weibo.cn 公开接口', async () => {
    const response = await fetch(url, {
      headers: {
        'user-agent': MOBILE_UA,
        referer: `https://m.weibo.cn/u/${uid}`,
        cookie: fallbackCookie,
        accept: 'application/json',
      },
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 120)}`);
    try {
      const body = JSON.parse(text);
      if (body.ok !== 1) throw new Error(`接口 ok=${body.ok}: ${text.slice(0, 120)}`);
      return body;
    } catch (error) {
      if (error.message?.startsWith('接口')) throw error;
      throw new Error(`接口未返回 JSON（可能要求登录）：${text.slice(0, 120)}`);
    }
  });
}

function plainText(html = '') {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\u200b/g, '')
    .trim();
}

function normalizeRawTweet(raw, uid) {
  const images = rawImages(raw);
  const pageUrl = raw.page_info?.page_url;
  const isVideo = raw.page_info?.type === 'video' || raw.page_info?.object_type === 'video';
  const repost = raw.retweeted_status;
  const visibleText = plainText(raw.text);
  const repostVisibleText = repost ? plainText(repost.text) : '';
  return {
    id: String(raw.idstr || raw.mid || raw.id),
    time: formatTime(raw.created_at),
    url: `https://weibo.com/${uid}/${raw.bid || raw.mblogid}`,
    text: isLongText(visibleText) ? visibleText : plainText(raw.raw_text || raw.text),
    likes: raw.attitudes_count || 0,
    images,
    video: isVideo ? largeImage(raw.page_info?.page_pic?.url || raw.page_info?.page_pic) : null,
    videoUrl: isVideo ? pageUrl || `https://weibo.com/${uid}/${raw.bid}` : null,
    repost: repost
      ? {
          id: String(repost.idstr || repost.mid || repost.id),
          author: repost.user?.screen_name || '原微博作者',
          text: isLongText(repostVisibleText)
            ? repostVisibleText
            : plainText(repost.raw_text || repost.text),
          url: `https://weibo.com/${repost.user?.id || ''}/${repost.bid || repost.mblogid}`,
          images: rawImages(repost),
        }
      : null,
  };
}

async function fetchWithMobile(account, options = {}) {
  const startPage = Math.max(1, options.startPage || 1);
  const remaining = Math.max(1, options.remaining ?? account.target);
  const existingIds = options.existingIds || new Set();
  const profileBody = await mobileJson(
    `https://m.weibo.cn/api/container/getIndex?type=uid&value=${account.uid}`,
    account.uid
  );
  const profile = profileBody.data?.userInfo;
  if (!profile) throw new Error('公开资料接口没有 userInfo');
  assertIdentity(profile, account);
  await randomDelay();

  const postsById = new Map();
  const seenIds = new Set();
  const newIds = new Set();
  const maxPages = Math.ceil(remaining / 15) + 8;
  let stoppedReason = null;
  let lastPage = startPage - 1;
  let emptyStreak = 0;
  let rateLimited = false;

  for (let offset = 0; offset < maxPages && newIds.size < remaining; offset += 1) {
    const pageNumber = startPage + offset;
    let body;
    try {
      body = await mobileJson(
        `https://m.weibo.cn/api/container/getIndex?containerid=107603${account.uid}&page=${pageNumber}&count=20`,
        account.uid
      );
    } catch (error) {
      const text = errorText(error);
      stoppedReason = `第 ${pageNumber} 页：${text}`;
      rateLimited = /HTTP (403|418|429)|ok=-100|登录|频繁|限制/i.test(text);
      console.warn(`[分页停止] ${account.expectedName} ${stoppedReason}`);
      if (!postsById.size) throw error;
      break;
    }

    lastPage = pageNumber;
    const tweets = (body.data?.cards || [])
      .filter(
        (card) =>
          card.mblog && String(card.mblog.user?.id || card.mblog.user?.idstr) === account.uid
      )
      .map((card) => card.mblog);
    if (!tweets.length) {
      stoppedReason = `第 ${pageNumber} 页没有更多微博`;
      if (pageNumber === 1) throw new Error('m.weibo.cn 时间线没有返回微博');
      break;
    }

    let pageNew = 0;
    let pageFresh = 0;
    for (const tweet of tweets) {
      const id = String(tweet.idstr || tweet.mid || tweet.id);
      if (!seenIds.has(id)) {
        seenIds.add(id);
        pageFresh += 1;
      }
      if (!postsById.has(id)) postsById.set(id, normalizeRawTweet(tweet, account.uid));
      if (!existingIds.has(id) && !newIds.has(id)) {
        newIds.add(id);
        pageNew += 1;
      }
    }
    console.log(
      `[分页完成] ${account.expectedName} 第 ${pageNumber} 页：新增 ${pageNew}，本轮待写入累计 ${newIds.size}/${remaining}`
    );

    // 整页都是抓过的旧微博时，连续 2 页才判定分页到底（新微博会让页码错位）。
    if (!pageFresh) {
      emptyStreak += 1;
      if (emptyStreak >= 2) {
        stoppedReason = `第 ${pageNumber} 页起连续 ${emptyStreak} 页无新内容，已到底`;
        break;
      }
    } else {
      emptyStreak = 0;
    }

    if (newIds.size < remaining) await apiDelay();
  }

  const posts = [...postsById.values()].sort((a, b) => b.time.localeCompare(a.time));
  return {
    profile,
    partial: newIds.size < remaining,
    stoppedReason:
      stoppedReason || (newIds.size < remaining ? '接口未返回更多微博' : null),
    rateLimited,
    startPage,
    lastPage,
    nextPage: lastPage + 1,
    posts,
  };
}

// weibo.com 深分页：m.weibo.cn 的 page 参数在第 19 页后返回占位卡片，改用站内接口继续向更早翻。
async function webJson(url, uid) {
  if (!fallbackCookie) fallbackCookie = process.env.WEIBO_COOKIE?.trim();
  if (!fallbackCookie) throw new Error('深分页需要登录 Cookie');
  return retry('weibo.com 深分页', async () => {
    const response = await fetch(url, {
      headers: {
        'user-agent': DESKTOP_UA,
        referer: `https://weibo.com/u/${uid}`,
        cookie: fallbackCookie,
        accept: 'application/json, text/plain, */*',
        'x-requested-with': 'XMLHttpRequest',
      },
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 120)}`);
    try {
      const body = JSON.parse(text);
      if (body.ok !== 1) throw new Error(`接口 ok=${body.ok}: ${text.slice(0, 120)}`);
      return body;
    } catch (error) {
      if (error.message?.startsWith('接口')) throw error;
      throw new Error(`接口未返回 JSON（可能要求登录）：${text.slice(0, 120)}`);
    }
  });
}

async function fetchWithWeb(account, options = {}) {
  const startPage = Math.max(1, options.startPage || 1);
  const remaining = Math.max(1, options.remaining ?? account.target);
  const existingIds = options.existingIds || new Set();
  const postsById = new Map();
  const newIds = new Set();
  const maxPages = Math.ceil(remaining / 15) + 10;
  let stoppedReason = null;
  let lastPage = startPage - 1;
  let emptyStreak = 0;
  let rateLimited = false;

  for (let offset = 0; offset < maxPages && newIds.size < remaining; offset += 1) {
    const pageNumber = startPage + offset;
    let body;
    try {
      body = await webJson(
        `https://weibo.com/ajax/statuses/mymblog?uid=${account.uid}&page=${pageNumber}&feature=0`,
        account.uid
      );
    } catch (error) {
      const text = errorText(error);
      stoppedReason = `第 ${pageNumber} 页：${text}`;
      rateLimited = /HTTP (403|418|429)|ok=-100|登录|频繁|限制/i.test(text);
      console.warn(`[深分页停止] ${account.expectedName} ${stoppedReason}`);
      if (!postsById.size) throw error;
      break;
    }

    lastPage = pageNumber;
    const list = (body.data?.list || []).filter(
      (item) => String(item.user?.id) === account.uid
    );
    if (!list.length) {
      emptyStreak += 1;
      stoppedReason = `第 ${pageNumber} 页没有更多微博`;
      if (emptyStreak >= 2) break;
      if (newIds.size < remaining) await apiDelay();
      continue;
    }
    emptyStreak = 0;

    let pageNew = 0;
    for (const item of list) {
      const id = String(item.idstr || item.mid || item.id);
      if (!postsById.has(id)) postsById.set(id, normalizeRawTweet(item, account.uid));
      if (!existingIds.has(id) && !newIds.has(id)) {
        newIds.add(id);
        pageNew += 1;
      }
    }
    console.log(
      `[深分页] ${account.expectedName} 第 ${pageNumber} 页：新增 ${pageNew}，待写入 ${newIds.size}/${remaining}`
    );
    if (newIds.size < remaining) await apiDelay();
  }

  // 只返回本地没有的微博，避免用 weibo.com 口径覆盖已有的 m.weibo.cn 记录。
  const posts = [...postsById.values()]
    .filter((post) => !existingIds.has(post.id))
    .sort((a, b) => b.time.localeCompare(a.time));
  return {
    partial: newIds.size < remaining,
    stoppedReason:
      stoppedReason || (newIds.size < remaining ? '深分页未返回更多微博' : null),
    rateLimited,
    lastPage,
    nextPage: lastPage + 1,
    posts,
  };
}

// searchProfile：可按页回溯到 2019 年前后的站内接口，用于补普通翻页触顶后的年份缺口。
async function fetchWithSearchProfile(account, options = {}) {
  const startPage = Math.max(1, options.startPage || 1);
  const remaining = Math.max(1, options.remaining ?? account.target);
  const existingIds = options.existingIds || new Set();
  const postsById = new Map();
  const newIds = new Set();
  const pageSignatures = new Set();
  const maxPages = Math.ceil(remaining / 25) + 6;
  let stoppedReason = null;
  let lastPage = startPage - 1;
  let badStreak = 0;
  let rateLimited = false;

  for (let offset = 0; offset < maxPages && newIds.size < remaining; offset += 1) {
    const pageNumber = startPage + offset;
    let list = null;
    let usable = false;

    // 该接口偶发返回空页或回退成第 1 页，先退避重试，仍失败则跳过继续翻。
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const body = await webJson(
          `https://weibo.com/ajax/statuses/searchProfile?uid=${account.uid}&page=${pageNumber}`,
          account.uid
        );
        lastPage = pageNumber;
        list = (body.data?.list || []).filter(
          (item) => String(item.user?.id) === account.uid
        );
      } catch (error) {
        const text = errorText(error);
        stoppedReason = `第 ${pageNumber} 页：${text}`;
        rateLimited = /HTTP (403|418|429)|ok=-100|登录|频繁|限制/i.test(text);
        console.warn(`[searchProfile 停止] ${account.expectedName} ${stoppedReason}`);
        if (!postsById.size) throw error;
        list = null;
        break;
      }

      if (!list.length) {
        console.warn(`[searchProfile] ${account.expectedName} 第 ${pageNumber} 页为空（尝试 ${attempt}/2）`);
        if (attempt < 2) await backoffDelay(attempt + 1);
        continue;
      }
      const signature = list.map((item) => String(item.idstr || item.id)).sort().join(',');
      if (pageSignatures.has(signature)) {
        console.warn(
          `[searchProfile] ${account.expectedName} 第 ${pageNumber} 页与已抓页面重复（尝试 ${attempt}/2）`
        );
        if (attempt < 2) await backoffDelay(attempt + 1);
        continue;
      }
      pageSignatures.add(signature);
      usable = true;
      break;
    }

    if (!usable) {
      badStreak += 1;
      stoppedReason = `第 ${pageNumber} 页无有效数据`;
      if (badStreak >= 3) {
        stoppedReason = `连续 ${badStreak} 页无有效数据，停止`;
        break;
      }
      await apiDelay();
      continue;
    }
    badStreak = 0;
    stoppedReason = null;

    let pageNew = 0;
    for (const item of list) {
      const id = String(item.idstr || item.id);
      if (!postsById.has(id)) postsById.set(id, normalizeRawTweet(item, account.uid));
      if (!existingIds.has(id) && !newIds.has(id)) {
        newIds.add(id);
        pageNew += 1;
      }
    }
    console.log(
      `[searchProfile] ${account.expectedName} 第 ${pageNumber} 页：新增 ${pageNew}，待写入 ${newIds.size}/${remaining}`
    );
    if (newIds.size < remaining) await apiDelay();
  }

  const posts = [...postsById.values()]
    .filter((post) => !existingIds.has(post.id))
    .sort((a, b) => b.time.localeCompare(a.time));
  return {
    partial: newIds.size < remaining,
    stoppedReason:
      stoppedReason || (newIds.size < remaining ? 'searchProfile 未返回更多微博' : null),
    rateLimited,
    lastPage,
    nextPage: lastPage + 1,
    posts,
  };
}

async function expandNormalizedLongTexts(posts) {  if (!posts.some((post) => isLongText(post.text))) return;
  let sdk;
  try {
    const { WeiboSDK, fetchTransport } = await import('@chilfish/weibo-sdk');
    const cookie = process.env.WEIBO_COOKIE?.trim();
    sdk = new WeiboSDK({
      auth: cookie ? 'cookie' : 'guest',
      ...(cookie ? { cookie } : {}),
      transport: fetchTransport(),
    });
  } catch (error) {
    console.warn(`[长文补全不可用] ${errorText(error)}`);
    return;
  }

  for (const post of posts) {
    if (!isLongText(post.text)) continue;
    await randomDelay();
    try {
      const full = await retry(`长微博 ${post.id}`, () => sdk.tweets.getByMblogId(post.id));
      post.text = full.text;
    } catch (error) {
      console.warn(`[长文保留摘要] ${post.id}: ${errorText(error)}`);
    }
  }
}

async function fetchLatest(account, existingIds, recheck = 0) {
  const profileBody = await mobileJson(
    `https://m.weibo.cn/api/container/getIndex?type=uid&value=${account.uid}`,
    account.uid
  );
  const profile = profileBody.data?.userInfo;
  if (!profile) throw new Error('公开资料接口没有 userInfo');
  assertIdentity(profile, account);
  await randomDelay();

  const body = await mobileJson(
    `https://m.weibo.cn/api/container/getIndex?containerid=107603${account.uid}&page=1&count=20`,
    account.uid
  );
  const tweets = (body.data?.cards || [])
    .filter(
      (card) =>
        card.mblog && String(card.mblog.user?.id || card.mblog.user?.idstr) === account.uid
    )
    .map((card) => card.mblog);
  const sourceMode = process.env.WEIBO_COOKIE?.trim() ? 'cookie' : 'guest';
  const normalized = tweets.map((tweet) => ({
    ...normalizeRawTweet(tweet, account.uid),
    sourceMode,
  }));
  const posts = recheck > 0 ? normalized.slice(0, recheck) : normalized.filter((post) => !existingIds.has(post.id));
  const oldest = posts.at(-1) || normalized.at(-1);
  console.log(
    recheck > 0
      ? `[回访] ${account.expectedName}: 首页 ${normalized.length} 条，回访最近 ${posts.length} 条（来源 ${sourceMode}）`
      : `[最新增量] ${account.expectedName}: 首页 ${normalized.length} 条，新增 ${posts.length} 条（来源 ${sourceMode}）`
  );
  return {
    profile,
    partial: false,
    stoppedReason: null,
    nextPage: 1,
    oldestFetched: oldest ? { id: oldest.id, time: oldest.time } : null,
    posts,
  };
}

async function fetchAccount(account, existingCount = 0, progress = {}, existingIds = new Set()) {
  const target = account.target;
  const remaining = Math.max(1, target - existingCount);
  const startPage = Math.max(1, (progress.nextPage || 1) - 1);
  const hasCookie = Boolean(process.env.WEIBO_COOKIE?.trim());
  let sdkResult = null;
  let sdkError = null;
  let mobileResult = null;
  let mobileError = null;
  let profileResult = null;
  let profileError = null;
  let webResult = null;
  let webError = null;
  let mobileDone = Boolean(progress.mobileDone);
  let webPage = progress.webPage || Math.floor(existingCount / 20) + 2;

  if (hasCookie) {
    // 有登录 Cookie 时直接走 m.weibo.cn 分页（可翻更多页），避免多余请求触发限流。
    if (!mobileDone) {
      console.log(`[续抓] ${account.expectedName} 从第 ${startPage} 页开始，需要新增 ${remaining} 条`);
      try {
        mobileResult = await fetchWithMobile(account, { startPage, remaining, existingIds });
        if (mobileResult.stoppedReason && /没有更多|已到底/.test(mobileResult.stoppedReason)) {
          mobileDone = true;
        }
      } catch (error) {
        mobileError = error;
        console.warn(`[m.weibo.cn 不可用] ${account.expectedName}: ${errorText(error)}`);
      }
    } else {
      console.log(`[续抓] ${account.expectedName} 移动端分页已到底，直接从第 ${webPage} 页深分页继续`);
    }

    const mobileNew = (mobileResult?.posts || []).filter((post) => !existingIds.has(post.id)).length;

    // 普通翻页触顶后，用 searchProfile 补 2019 年往后的年份缺口。
    if (mobileNew < remaining) {
      await randomDelay();
      const profileStart = Math.max(
        1,
        progress.profilePage || Math.floor(existingCount / 35) + 1
      );
      console.log(
        `[searchProfile 续抓] ${account.expectedName} 从第 ${profileStart} 页开始，还需 ${remaining - mobileNew} 条`
      );
      try {
        profileResult = await fetchWithSearchProfile(account, {
          startPage: profileStart,
          remaining: remaining - mobileNew,
          existingIds,
        });
      } catch (error) {
        profileError = error;
        console.warn(`[searchProfile 不可用] ${account.expectedName}: ${errorText(error)}`);
      }
    }

    const profileNew = (profileResult?.posts || []).length;
    if (mobileNew + profileNew < remaining) {
      await randomDelay();
      try {
        webResult = await fetchWithWeb(account, {
          startPage: Math.max(1, webPage),
          remaining: remaining - mobileNew - profileNew,
          existingIds,
        });
      } catch (error) {
        webError = error;
        console.warn(`[深分页不可用] ${account.expectedName}: ${errorText(error)}`);
      }
    }
  } else {
    try {
      sdkResult = await fetchWithSdk(account);
    } catch (error) {
      sdkError = error;
      console.warn(`[SDK 不可用] ${account.expectedName}: ${errorText(error)}，尝试 m.weibo.cn`);
    }
    if (!sdkResult || sdkResult.posts.filter((post) => !existingIds.has(post.id)).length < remaining) {
      await randomDelay();
      try {
        mobileResult = await fetchWithMobile(account, { startPage: 1, remaining, existingIds });
      } catch (error) {
        mobileError = error;
        console.warn(`[m.weibo.cn 不可用] ${account.expectedName}: ${errorText(error)}`);
      }
    }
  }

  // 先放 SDK / 移动端结果，再放 searchProfile 与深分页的新增结果。
  const postsById = new Map();
  for (const post of sdkResult?.posts || []) postsById.set(String(post.id), post);
  for (const post of mobileResult?.posts || []) postsById.set(String(post.id), post);
  for (const post of profileResult?.posts || []) {
    if (!existingIds.has(String(post.id)) && !postsById.has(String(post.id))) {
      postsById.set(String(post.id), post);
    }
  }
  for (const post of webResult?.posts || []) {
    if (!existingIds.has(String(post.id)) && !postsById.has(String(post.id))) {
      postsById.set(String(post.id), post);
    }
  }
  const sourceMode = hasCookie ? 'cookie' : 'guest';
  for (const post of postsById.values()) post.sourceMode = sourceMode;

  const allPosts = [...postsById.values()].sort((a, b) => b.time.localeCompare(a.time));
  // 新增微博按时间倒序取最近的 remaining 条；重叠页旧微博一并带回，用于检测编辑。
  const newPosts = allPosts.filter((post) => !existingIds.has(post.id)).slice(0, remaining);
  const overlapPosts = allPosts.filter((post) => existingIds.has(post.id));
  const posts = [...overlapPosts, ...newPosts].sort((a, b) => b.time.localeCompare(a.time));

  if (!newPosts.length) {
    throw new Error(
      `${account.expectedName}未抓取到新的微博。SDK：${errorText(sdkError)}；m.weibo.cn：${errorText(mobileError)}；searchProfile：${errorText(profileError)}；深分页：${errorText(webError)}`
    );
  }
  await expandNormalizedLongTexts(posts);
  const oldest = newPosts.at(-1);
  const totalCount = existingCount + newPosts.length;
  const stoppedReason =
    totalCount < target
      ? profileResult?.stoppedReason ||
        webResult?.stoppedReason ||
        mobileResult?.stoppedReason ||
        sdkResult?.stoppedReason ||
        '接口分页结束'
      : null;
  const rateLimited = Boolean(
    mobileResult?.rateLimited || profileResult?.rateLimited || webResult?.rateLimited
  );
  console.log(
    `[抓取完成] ${account.expectedName}: 新增 ${newPosts.length} 条，累计 ${totalCount}/${target} 条` +
      (stoppedReason ? `；停止原因：${stoppedReason}` : '')
  );
  console.log(`[本轮最早一条] ${oldest.id}｜${oldest.time}｜${oldest.text.slice(0, 80)}`);
  return {
    profile: sdkResult?.profile || mobileResult?.profile,
    partial: totalCount < target,
    rateLimited,
    stoppedReason,
    nextPage: mobileResult?.nextPage || progress.nextPage || 1,
    profilePage: profileResult?.nextPage || progress.profilePage || null,
    webPage: webResult?.nextPage || webPage,
    mobileDone,
    oldestFetched: { id: oldest.id, time: oldest.time },
    posts,
  };
}

async function main() {
  const archive = JSON.parse(await readFile(DATA_URL, 'utf8'));
  const progress = await readProgress();
  const results = [];
  const runAt = new Date();
  const edits = [];

  for (const account of SELECTED_ACCOUNTS) {
    const existingPosts = archive[account.key]?.platforms?.weibo?.posts || [];
    const existingIds = new Set(existingPosts.map((post) => String(post.id)));

    if (LATEST_ONLY || RECHECK_LATEST > 0) {
      try {
        const latest = await fetchLatest(account, existingIds, RECHECK_LATEST);
        if (!latest.posts.length) {
          console.log(
            RECHECK_LATEST > 0
              ? `[回访为空] ${account.expectedName} 最新页没有可回访的微博`
              : `[无新增] ${account.expectedName} 最新页没有新微博`
          );
        } else {
          results.push({ account, result: latest });
        }
      } catch (error) {
        console.warn(`[增量失败] ${account.expectedName}: ${errorText(error)}`);
      }
      await randomDelay();
      continue;
    }

    if (existingPosts.length >= account.target) {
      console.log(`[跳过] ${account.expectedName} 已有 ${existingPosts.length} 条，达到目标 ${account.target}`);
      continue;
    }
    await randomDelay();
    const result = await fetchAccount(
      account,
      existingPosts.length,
      progress[account.uid] || {},
      existingIds
    );
    results.push({ account, result });
  }

  if (!results.length) {
    console.log(
      LATEST_ONLY
        ? '[无需写入] 最新页没有新增微博'
        : '[无需抓取] 所有选中账号均已达到目标条数'
    );
    // 没有新微博也刷新一次观测时间与“自动检查”事件（每天最多一条，避免频繁提交）
    const footprint = await updateFootprint({ runAt, edits });
    console.log(
      `[足迹] 事件 ${footprint.eventsTotal} 条（新增 ${footprint.eventsAdded}）｜timeline ${
        footprint.wroteTimeline ? '已更新' : '无变化'
      }｜status ${footprint.wroteStatus ? '已更新' : '无变化'}`
    );
    return;
  }

  await indexMediaDirectory(MEDIA_ROOT_URL, '/images/weibo/');
  console.log(`[媒体索引] 已建立 ${MEDIA_HASH_INDEX.size} 个内容 hash`);

  // 所有选中账号都成功且核验通过后才写文件，避免部分失败污染现有数据。
  for (const { account, result } of results) {
    const profile = archive[account.key];
    if (!profile?.platforms?.weibo) throw new Error(`缺少 ${account.key}.platforms.weibo`);
    const previous = profile.platforms.weibo;
    const existingById = new Map(
      (previous.posts || []).map((post) => [String(post.id), post])
    );
    const now = new Date().toISOString();
    const fetchedPosts = [];
    let newCount = 0;
    let editedCount = 0;
    for (const post of result.posts) {
      const before = existingById.get(String(post.id));
      const merged = await mergePostHistory(
        post,
        before,
        account,
        previous.fetchedAt,
        now
      );
      if (!before) newCount += 1;
      else if (merged.editHistory.length > (before.editHistory?.length || 0)) {
        editedCount += 1;
        edits.push({
          user: account.key,
          postId: String(post.id),
          url: post.url,
          text: post.text,
          imagesCount: post.images?.length || 0,
        });
      }
      fetchedPosts.push(merged);
    }

    // 回访模式只关心差异：没有新微博也没有编辑时，保持原有数据与 fetchedAt 不动。
    if (RECHECK_LATEST > 0 && !newCount && !editedCount) {
      console.log(
        `[回访无变化] ${account.expectedName} 最近 ${fetchedPosts.length} 条与本地一致（新增 0｜编辑 0）`
      );
      continue;
    }
    if (RECHECK_LATEST > 0) {
      console.log(`[回访结果] ${account.expectedName}: 新增 ${newCount} 条｜编辑 ${editedCount} 条`);
    }
    await localizeAccountMedia(account, fetchedPosts);

    const fetchedIds = new Set(fetchedPosts.map((post) => String(post.id)));
    const mergedPosts = [...fetchedPosts];
    for (const existing of previous.posts || []) {
      if (!fetchedIds.has(String(existing.id))) mergedPosts.push(existing);
    }
    mergedPosts.sort((a, b) => b.time.localeCompare(a.time));
    profile.platforms.weibo = {
      ...previous,
      uid: account.uid,
      total: mergedPosts.length,
      partial: result.partial,
      stoppedReason: result.stoppedReason,
      oldestFetched: {
        id: mergedPosts.at(-1).id,
        time: mergedPosts.at(-1).time,
      },
      fetchedAt: now,
      posts: mergedPosts,
    };
    if (!LATEST_ONLY && !RECHECK_LATEST) {
      progress[account.uid] = {
        nextPage: result.nextPage,
        profilePage: result.profilePage,
        webPage: result.webPage,
        mobileDone: result.mobileDone,
        fetchedCount: mergedPosts.length,
        oldestId: mergedPosts.at(-1).id,
        oldestTime: mergedPosts.at(-1).time,
        stoppedReason: result.stoppedReason,
        updatedAt: now,
      };
    }
  }

  const tempUrl = new URL(`${DATA_URL.pathname}.tmp`, DATA_URL);
  await writeFile(tempUrl, `${JSON.stringify(archive, null, 2)}\n`, 'utf8');
  await rename(tempUrl, DATA_URL);
  await writeFile(PROGRESS_URL, `${JSON.stringify(progress, null, 2)}\n`, 'utf8');
  console.log(`[写入完成] ${DATA_URL.pathname}，其他平台数据未改动`);
  console.log(`[进度已保存] ${PROGRESS_URL.pathname}`);

  // 同步 /activity 足迹：发博事件按 postId 去重，编辑事件追加，观测时间按天更新
  const footprint = await updateFootprint({ runAt, edits });
  console.log(
    `[足迹] 事件 ${footprint.eventsTotal} 条（新增 ${footprint.eventsAdded}）｜timeline ${
      footprint.wroteTimeline ? '已更新' : '无变化'
    }｜status ${footprint.wroteStatus ? '已更新' : '无变化'}`
  );
}

main().catch((error) => {
  console.error(`[失败] ${errorText(error)}`);
  console.error('未写入 platform_posts.json。可在环境变量 WEIBO_COOKIE 中提供自己的微博登录 Cookie 后重试。');
  process.exitCode = 1;
});
