import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import sharp from 'sharp';

const DATA_URL = new URL('../src/data/platform_posts.json', import.meta.url);
const MEDIA_ROOT_URL = new URL('../public/images/weibo/', import.meta.url);
const LIMIT = Math.max(1, Math.min(20, Number(process.env.WEIBO_LIMIT) || 20));
const DESKTOP_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const ACCOUNTS = [
  { key: 'xufei', uid: '1232114604', expectedName: '许飞' },
  { key: 'lina', uid: '1690626497', expectedName: '厉娜' },
];

const randomDelay = () =>
  new Promise((resolve) => setTimeout(resolve, 1000 + Math.floor(Math.random() * 1001)));

const errorText = (error) => {
  const parts = [error?.code, error?.message].filter(Boolean);
  if (error?.context?.status) parts.push(`HTTP ${error.context.status}`);
  return parts.join(' | ') || String(error);
};

async function retry(label, task, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      console.warn(`[重试 ${attempt}/${attempts}] ${label}: ${errorText(error)}`);
      if (attempt < attempts) await randomDelay();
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
  return largeImage(value)?.replace('/large/', '/mw690/') || null;
}

async function localizeImage(remoteUrl, account, basename, force = false) {
  const filename = `${basename}.jpg`;
  const fileUrl = new URL(`${account.key}/${filename}`, MEDIA_ROOT_URL);
  const publicPath = `/images/weibo/${account.key}/${filename}`;

  if (!force) {
    try {
      const existing = await stat(fileUrl);
      if (existing.size > 0) return publicPath;
    } catch {
      // 文件不存在时继续下载。
    }
  }

  try {
    const input = await retry(
      `下载图片 ${filename}`,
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
      .resize({ width: 1200, height: 1600, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 78, mozjpeg: true })
      .toBuffer();
    await writeFile(fileUrl, output);
    console.log(`[图片保存] ${publicPath} ${(output.length / 1024).toFixed(1)} KB`);
    return publicPath;
  } catch (error) {
    console.warn(`[图片跳过] ${filename}: ${errorText(error)}`);
    return null;
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 350 + Math.floor(Math.random() * 350)));
  }
}

async function localizeImages(remoteUrls, account, basename, force = false) {
  const localPaths = [];
  for (let index = 0; index < remoteUrls.length; index += 1) {
    const path = await localizeImage(
      remoteUrls[index],
      account,
      `${basename}_${index + 1}`,
      force
    );
    if (path) localPaths.push(path);
  }
  return localPaths;
}

async function localizeAccountMedia(account, posts) {
  await mkdir(new URL(`${account.key}/`, MEDIA_ROOT_URL), { recursive: true });
  for (const post of posts) {
    const force = post.forceMedia === true;
    post.images = await localizeImages(post.images, account, post.id, force);
    if (post.video) {
      post.video = await localizeImage(post.video, account, `${post.id}_video`, force);
    }
    if (post.repost) {
      post.repost.images = await localizeImages(
        post.repost.images,
        account,
        `${post.id}_repost`,
        force
      );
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
  const changed = existing
    ? existing.contentHash
      ? existing.contentHash !== contentHash
      : existing.text !== post.text
    : false;
  const mediaChanged = existing?.mediaHash ? existing.mediaHash !== mediaHash : false;
  const oldSavedAt = existing?.savedAt || previousFetchedAt || now;
  const editHistory = Array.isArray(existing?.editHistory) ? [...existing.editHistory] : [];

  if (changed) {
    editHistory.push(await createHistorySnapshot(existing, account, oldSavedAt));
    console.log(`[发现编辑] ${account.expectedName} 微博 ${post.id}，已保存第 ${editHistory.length} 个历史版本`);
  }

  return {
    ...post,
    contentHash,
    mediaHash,
    savedAt: !existing || changed ? now : oldSavedAt,
    latestEditedAt: changed ? now : existing?.latestEditedAt || null,
    editHistory,
    forceMedia: mediaChanged,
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
  // SDK 的归一化模型暂未包含 m 站 pics 字段，保留原始页以补齐微博大图。
  const hooks = {
    onRaw: async (raw, meta) => {
      if (meta.endpoint !== 'api/container/getIndex') return;
      for (const card of raw.data?.cards || []) {
        if (card.mblog) rawById.set(String(card.mblog.idstr || card.mblog.id), card.mblog);
      }
    },
  };
  // fetchTransport 避免当前环境中 axios 代理导致的访客请求超时。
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

  const page = await retry(`${account.expectedName}时间线`, () =>
    sdk.tweets.listByUserId(account.uid, { count: LIMIT })
  );
  const tweets = [...page.tweets]
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, LIMIT);
  if (!tweets.length) throw new Error('时间线没有返回微博');

  for (let index = 0; index < tweets.length; index += 1) {
    if (!isLongText(tweets[index].text)) continue;
    await randomDelay();
    try {
      const full = await retry(`长微博 ${tweets[index].mblogId}`, () =>
        sdk.tweets.getByMblogId(tweets[index].mblogId)
      );
      tweets[index] = { ...tweets[index], text: full.text };
    } catch (error) {
      console.warn(`[长文保留摘要] ${tweets[index].mblogId}: ${errorText(error)}`);
    }
  }

  tweets.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  return {
    profile,
    partial: Boolean(page.partial),
    posts: tweets.map((tweet) =>
      normalizeSdkTweet(tweet, account.uid, rawById.get(String(tweet.id)))
    ),
  };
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
    .trim();
}

function normalizeRawTweet(raw, uid) {
  const images = rawImages(raw);
  const pageUrl = raw.page_info?.page_url;
  const isVideo = raw.page_info?.type === 'video' || raw.page_info?.object_type === 'video';
  const repost = raw.retweeted_status;
  return {
    id: String(raw.idstr || raw.mid || raw.id),
    time: formatTime(raw.created_at),
    url: `https://weibo.com/${uid}/${raw.bid || raw.mblogid}`,
    text: plainText(raw.raw_text || raw.text),
    likes: raw.attitudes_count || 0,
    images,
    video: isVideo ? largeImage(raw.page_info?.page_pic?.url || raw.page_info?.page_pic) : null,
    videoUrl: isVideo ? pageUrl || `https://weibo.com/${uid}/${raw.bid}` : null,
    repost: repost
      ? {
          id: String(repost.idstr || repost.mid || repost.id),
          author: repost.user?.screen_name || '原微博作者',
          text: plainText(repost.raw_text || repost.text),
          url: `https://weibo.com/${repost.user?.id || ''}/${repost.bid || repost.mblogid}`,
          images: rawImages(repost),
        }
      : null,
  };
}

async function fetchWithMobile(account) {
  const profileBody = await mobileJson(
    `https://m.weibo.cn/api/container/getIndex?type=uid&value=${account.uid}`,
    account.uid
  );
  const profile = profileBody.data?.userInfo;
  if (!profile) throw new Error('公开资料接口没有 userInfo');
  assertIdentity(profile, account);
  await randomDelay();

  const timelineBody = await mobileJson(
    `https://m.weibo.cn/api/container/getIndex?containerid=107603${account.uid}&page=1&count=${LIMIT}`,
    account.uid
  );
  const tweets = (timelineBody.data?.cards || [])
    .filter((card) => card.mblog)
    .map((card) => card.mblog)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, LIMIT);
  if (!tweets.length) throw new Error('m.weibo.cn 时间线没有返回微博');
  return {
    profile,
    partial: true,
    posts: tweets.map((tweet) => normalizeRawTweet(tweet, account.uid)),
  };
}

async function expandNormalizedLongTexts(posts) {
  if (!posts.some((post) => isLongText(post.text))) return;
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

async function fetchAccount(account) {
  let result;
  try {
    result = await fetchWithSdk(account);
    if (result.posts.length < LIMIT) {
      console.log(`[补足条数] SDK 首页仅 ${result.posts.length} 条，尝试 m.weibo.cn count=${LIMIT}`);
      await randomDelay();
      try {
        const mobileResult = await fetchWithMobile(account);
        if (mobileResult.posts.length > result.posts.length) result = mobileResult;
      } catch (error) {
        console.warn(`[保留 SDK 结果] ${errorText(error)}`);
      }
    }
  } catch (sdkError) {
    console.warn(`[SDK 不可用] ${account.expectedName}: ${errorText(sdkError)}，尝试 m.weibo.cn`);
    try {
      result = await fetchWithMobile(account);
    } catch (mobileError) {
      throw new Error(
        `${account.expectedName}抓取失败。SDK：${errorText(sdkError)}；m.weibo.cn：${errorText(mobileError)}`
      );
    }
  }
  await expandNormalizedLongTexts(result.posts);
  return result;
}

async function main() {
  const archive = JSON.parse(await readFile(DATA_URL, 'utf8'));
  const results = [];

  for (const account of ACCOUNTS) {
    await randomDelay();
    const result = await fetchAccount(account);
    console.log(
      `[抓取完成] ${account.expectedName}: ${result.posts.length}/${LIMIT} 条` +
        (result.partial ? '（公开访客接口仅开放首页）' : '')
    );
    results.push({ account, result });
  }

  // 两个账号都成功且核验通过后才写文件，避免部分失败污染现有数据。
  for (const { account, result } of results) {
    const profile = archive[account.key];
    if (!profile?.platforms?.weibo) throw new Error(`缺少 ${account.key}.platforms.weibo`);
    const previous = profile.platforms.weibo;
    const existingById = new Map(
      (previous.posts || []).map((post) => [String(post.id), post])
    );
    const now = new Date().toISOString();
    const mergedPosts = [];
    for (const post of result.posts) {
      mergedPosts.push(
        await mergePostHistory(
          post,
          existingById.get(String(post.id)),
          account,
          previous.fetchedAt,
          now
        )
      );
    }
    result.posts = mergedPosts;
    await localizeAccountMedia(account, result.posts);
    profile.platforms.weibo = {
      ...previous,
      uid: account.uid,
      total: result.posts.length,
      partial: result.partial,
      fetchedAt: now,
      posts: result.posts,
    };
  }

  const tempUrl = new URL(`${DATA_URL.pathname}.tmp`, DATA_URL);
  await writeFile(tempUrl, `${JSON.stringify(archive, null, 2)}\n`, 'utf8');
  await rename(tempUrl, DATA_URL);
  console.log(`[写入完成] ${DATA_URL.pathname}，其他平台数据未改动`);
}

main().catch((error) => {
  console.error(`[失败] ${errorText(error)}`);
  console.error('未写入 platform_posts.json。可在环境变量 WEIBO_COOKIE 中提供自己的微博登录 Cookie 后重试。');
  process.exitCode = 1;
});
