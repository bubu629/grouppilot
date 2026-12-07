import { Hono } from 'hono';
import { cors } from 'hono/cors';

type Bindings = {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  BOT_USERNAME: string;
  MINIAPP_URL: string;
};

type Variables = {
  tgUser: { id: number; first_name: string; last_name?: string; username?: string };
};

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
app.use('*', cors());

// 健康检查接口（部署后可直接在浏览器打开测试）
app.get('/', (c) => c.json({ ok: true, service: 'GroupPilot API', status: 'running' }));


const normalizeSpamText = (v: any) =>
  String(v ?? "")
    .replace(/[\u200B-\u200D\uFEFF\uFE0E\uFE0F]/g, "")
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .toLowerCase();

function getBannedList(grp: any): string[] {
  if (!grp?.anti_spam_enabled) return [];
  return String(grp.banned_keywords ?? "")
    .split(/[,，、\n\r]+/)
    .map((s: string) => normalizeSpamText(s))
    .filter(Boolean);
}

function isSpamHit(rawText: string, bannedList: string[]): boolean {
  if (!bannedList.length) return false;
  const cleaned = normalizeSpamText(rawText);
  return cleaned.length > 0 && bannedList.some((kw: string) => cleaned.includes(kw));
}

// 允许中文、英文、数字、空格及常见连接符 (. - _)；括号、Emoji、花体字一律拦截
const ALLOWED_NAME_REGEX = /^[\u4e00-\u9fa5a-zA-Z0-9\s.\-_]+$/;

// 匹配 Bio 中的网址、t.me、@用户名、常见域名
const BIO_LINK_REGEX =
  /(https?:\/\/|t\.me\/|telegram\.me\/|@[a-zA-Z0-9_]{4,}|\b[a-zA-Z0-9-]+\.(com|cn|net|org|xyz|top|vip|cc|me|tv|io|app)\b)/i;

// 放行自家域名，防误伤
const BIO_WHITELIST_DOMAINS = ["haovpn.xyz"];

const bioCheckCache = new Map<number, number>();
const BIO_CACHE_TTL_MS = 10 * 60 * 1000;

function hasIllegalNameSymbol(u: any): boolean {
  const fullName = `${u?.first_name || ""} ${u?.last_name || ""}`.trim();
  if (!fullName) return true;
  if (!ALLOWED_NAME_REGEX.test(fullName)) return true;

  // 有中文看汉字数（>6 踢出）；无中文看去空格总长度（>20 踢出）
  const hanMatches = fullName.match(/[\u4e00-\u9fa5]/g) || [];
  if (hanMatches.length > 0) {
    if (hanMatches.length > 6) return true;
  } else {
    const noSpaceLen = fullName.replace(/\s+/g, "").length;
    if (noSpaceLen > 20) return true;
  }

  return false;
}

function getBannedList(grp: any): string[] {
  if (!grp?.anti_spam_enabled) return [];
  return String(grp.banned_keywords ?? "")
    .split(/[,，、\n\r]+/)
    .map((s: string) => normalizeSpamText(s))
    .filter(Boolean);
}

function isSpamHit(rawText: string, bannedList: string[]): boolean {
  if (!bannedList.length) return false;
  const cleaned = normalizeSpamText(rawText);
  return cleaned.length > 0 && bannedList.some((kw: string) => cleaned.includes(kw));
}

// 允许中文、英文、数字、空格及常见连接符 (. - _)；括号、Emoji、花体字一律拦截
const ALLOWED_NAME_REGEX = /^[\u4e00-\u9fa5a-zA-Z0-9\s.\-_]+$/;

// 匹配 Bio 中的网址、t.me、@用户名、常见域名
const BIO_LINK_REGEX =
  /(https?:\/\/|t\.me\/|telegram\.me\/|@[a-zA-Z0-9_]{4,}|\b[a-zA-Z0-9-]+\.(com|cn|net|org|xyz|top|vip|cc|me|tv|io|app)\b)/i;

// 放行自家域名，防误伤
const BIO_WHITELIST_DOMAINS = ["haovpn.xyz"];

const bioCheckCache = new Map<number, number>();
const BIO_CACHE_TTL_MS = 10 * 60 * 1000;

function hasIllegalNameSymbol(u: any): boolean {
  const fullName = `${u?.first_name || ""} ${u?.last_name || ""}`.trim();
  if (!fullName) return true;
  if (!ALLOWED_NAME_REGEX.test(fullName)) return true;

  // 长度检测：防纯文字长广告名
  const noSpace = fullName.replace(/\s+/g, "");
  const hanMatches = noSpace.match(/[\u4e00-\u9fa5]/g) || [];
  if (hanMatches.length > 0) {
    // 含中文：最多 6 个汉字，且去空格总长不超过 12
    if (hanMatches.length > 6 || noSpace.length > 12) return true;
  } else {
    // 纯英文/数字：去空格总长不超过 20
    if (noSpace.length > 20) return true;
  }

  return false;
}

async function checkUserBio(
  botToken: string,
  userId: number,
  bannedList: string[],
  useCache = true
): Promise<"bio_link" | "bio_word" | null> {
  const now = Date.now();
  if (useCache && now - (bioCheckCache.get(userId) || 0) < BIO_CACHE_TTL_MS) {
    return null;
  }
  try {
    const res: any = await tgApi(botToken, "getChat", { chat_id: userId });
    const bio = String(res?.result?.bio || "").trim();
    if (bio) {
      const lowerBio = bio.toLowerCase();
      const isWhitelisted = BIO_WHITELIST_DOMAINS.some((d) => lowerBio.includes(d));
      if (!isWhitelisted && BIO_LINK_REGEX.test(bio)) return "bio_link";
      if (isSpamHit(bio, bannedList)) return "bio_word";
    }
    bioCheckCache.set(userId, now);
  } catch {}
  return null;
}

// 分级处罚：违禁词/Bio链接永久拉黑；仅特殊符号踢出并解封（允许改名重进）
async function punishUser(
  botToken: string,
  chatId: number,
  userId: number,
  reason: "hard" | "symbol"
) {
  await tgApi(botToken, "banChatMember", {
    chat_id: chatId,
    user_id: userId,
    revoke_messages: reason === "hard",
  }).catch(() => {});

  if (reason === "symbol") {
    await tgApi(botToken, "unbanChatMember", {
      chat_id: chatId,
      user_id: userId,
      only_if_banned: true,
    }).catch(() => {});
  }
}

async function logSpam(db: D1Database, groupId: number, userId: number, reason: string) {
  await db.prepare(
    "INSERT INTO spam_logs (id, group_id, telegram_id, reason, created_at) VALUES (?, ?, ?, ?, ?)"
  ).bind(crypto.randomUUID(), groupId, userId, reason, Date.now()).run().catch(() => {});
}


async function upsertGroupMember(db: D1Database, groupId: number, userId: number, role: string = "member", scheduleBioCheck = false) {
  const now = Date.now();
  const nextCheck = scheduleBioCheck && role === "member" ? now + 10 * 60 * 1000 : 0;
  const stage = scheduleBioCheck && role === "member" ? 1 : 0;
  await db.prepare(`
    INSERT INTO group_members (group_id, telegram_id, role, updated_at, bio_recheck_stage, next_bio_check_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(group_id, telegram_id) DO UPDATE SET
      role = excluded.role,
      updated_at = excluded.updated_at,
      bio_recheck_stage = CASE WHEN excluded.next_bio_check_at > 0 THEN excluded.bio_recheck_stage ELSE group_members.bio_recheck_stage END,
      next_bio_check_at = CASE WHEN excluded.next_bio_check_at > 0 THEN excluded.next_bio_check_at ELSE group_members.next_bio_check_at END
  `).bind(groupId, userId, role, now, stage, nextCheck).run().catch(() => {});
}


async function startJoinVerification(db: D1Database, botToken: string, chatId: number, user: any) {
  if (!user?.id || user.is_bot) return;
  const grp = await db.prepare("SELECT anti_spam_enabled FROM groups WHERE group_id = ?").bind(chatId).first<any>();
  if (!grp?.anti_spam_enabled) return;

  const expiresAt = Date.now() + 2 * 60 * 1000;
  const ins = await db.prepare(
    "INSERT OR IGNORE INTO pending_verifications (group_id, telegram_id, message_id, expires_at) VALUES (?, ?, 0, ?)"
  ).bind(chatId, user.id, expiresAt).run().catch(() => null);

  if (!ins?.meta?.changes) return;

  // 先静音，禁止发消息
  await tgApi(botToken, "restrictChatMember", {
    chat_id: chatId,
    user_id: user.id,
    permissions: { can_send_messages: false },
  }).catch(() => {});

  const safeName = String(user.first_name || "新成员").replace(/[<>&]/g, "");
  const msgRes: any = await tgApi(botToken, "sendMessage", {
    chat_id: chatId,
    text: `👋 欢迎 <a href="tg://user?id=${user.id}">${safeName}</a> 加入！\n请在 <b>2 分钟内</b> 点击下方按钮完成真人验证，超时将自动移出群聊。`,
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [[
        { text: "✅ 点击验证我是真人", callback_data: `verify:${chatId}:${user.id}` }
      ]]
    }
  }).catch(() => null);

  const msgId = msgRes?.result?.message_id || 0;
  if (msgId) {
    await db.prepare(
      "UPDATE pending_verifications SET message_id = ? WHERE group_id = ? AND telegram_id = ?"
    ).bind(msgId, chatId, user.id).run().catch(() => {});
  }
}

async function removeGroupMember(db: D1Database, groupId: number, userId: number) {
  await db.prepare("DELETE FROM group_members WHERE group_id = ? AND telegram_id = ?")
    .bind(groupId, userId).run().catch(() => {});
}

async function tgApi(botToken: string, method: string, payload: Record<string, any>) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.json<any>();
}

async function checkGroupMembership(botToken: string, groupId: number, userId: number) {
  const res = await tgApi(botToken, 'getChatMember', { chat_id: groupId, user_id: userId });
  if (!res.ok) return { isMember: false, isAdmin: false };
  const status = res.result?.status;
  return {
    isMember: ['creator', 'administrator', 'member', 'restricted'].includes(status),
    isAdmin: ['creator', 'administrator'].includes(status),
  };
}

async function verifyInitData(initData: string, botToken: string) {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  const authDate = Number(params.get('auth_date') || 0);
  if (!hash || !authDate || Math.floor(Date.now() / 1000) - authDate > 86400) return null;

  params.delete('hash');
  const checkStr = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const enc = new TextEncoder();
  const secretKey = await crypto.subtle.sign(
    'HMAC',
    await crypto.subtle.importKey('raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    enc.encode(botToken)
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    await crypto.subtle.importKey('raw', secretKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    enc.encode(checkStr)
  );
  const computed = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
  if (computed !== hash) return null;

  const userStr = params.get('user');
  return userStr ? JSON.parse(userStr) : null;
}

app.use('/api/*', async (c, next) => {
  const user = await verifyInitData(c.req.header('X-Telegram-Init-Data') || '', c.env.TELEGRAM_BOT_TOKEN);
  if (!user) return c.json({ ok: false, error: 'UNAUTHORIZED' }, 401);
  c.set('tgUser', user);

  const now = Date.now();
  await c.env.DB.prepare(`
    INSERT INTO users (telegram_id, username, first_name, last_name, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(telegram_id) DO UPDATE SET
      username = excluded.username,
      first_name = excluded.first_name,
      last_name = excluded.last_name,
      updated_at = excluded.updated_at
  `).bind(user.id, user.username || null, user.first_name, user.last_name || null, now, now).run();

  await next();
});

// ==================== 1. 活动报名 ====================
app.post('/api/events', async (c) => {
  const user = c.get('tgUser');
  const body = await c.req.json();
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, body.groupId, user.id);
  if (!isAdmin) return c.json({ ok: false, error: 'ADMIN_REQUIRED' }, 403);

  const id = crypto.randomUUID();
  const now = Date.now();
  await c.env.DB.prepare(`
    INSERT INTO events (id, group_id, creator_id, title, description, location, event_time, deadline_time, max_participants, allow_waitlist, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    id, body.groupId, user.id, body.title, body.description || '', body.location || '',
    body.eventTime, body.deadlineTime, body.maxParticipants || 0, body.allowWaitlist ? 1 : 0, now
  ).run();

  const startParam = `evt_${id.replace(/-/g, '')}`;
  const msg = await tgApi(c.env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
    chat_id: body.groupId,
    text: `📅 *新活动发布：${body.title}*\n📍 地点：${body.location || '群内通知'}\n👥 名额上限：${body.maxParticipants || '不限'}\n\n点击下方按钮一键报名 👇`,
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [[{ text: '✅ 立即报名 / 查看名单', url: `https://t.me/${c.env.BOT_USERNAME}?startapp=${startParam}` }]],
    },
  });

  if (msg.ok) {
    await c.env.DB.prepare(`UPDATE events SET tg_message_id = ? WHERE id = ?`).bind(msg.result.message_id, id).run();
  }
  return c.json({ ok: true, id });
});

app.post('/api/events/:id/join', async (c) => {
  const user = c.get('tgUser');
  const eventId = c.req.param('id');
  const event = await c.env.DB.prepare(`SELECT * FROM events WHERE id = ?`).bind(eventId).first<any>();
  if (!event || event.status !== 'OPEN') return c.json({ ok: false, error: 'EVENT_CLOSED' }, 400);

  const { isMember } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, event.group_id, user.id);
  if (!isMember) return c.json({ ok: false, error: 'NOT_GROUP_MEMBER' }, 403);

  const row = await c.env.DB.prepare(
    `SELECT COUNT(*) as cnt FROM event_members WHERE event_id = ? AND status = 'CONFIRMED'`
  ).bind(eventId).first<{ cnt: number }>();

  const isFull = event.max_participants > 0 && (row?.cnt || 0) >= event.max_participants;
  if (isFull && !event.allow_waitlist) return c.json({ ok: false, error: 'EVENT_FULL' }, 400);

  const status = isFull ? 'WAITLIST' : 'CONFIRMED';
  const now = Date.now();
  await c.env.DB.prepare(`
    INSERT INTO event_members (event_id, telegram_id, status, joined_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(event_id, telegram_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at
  `).bind(eventId, user.id, status, now, now).run();

  return c.json({ ok: true, status });
});

app.post('/api/events/:id/cancel', async (c) => {
  const user = c.get('tgUser');
  const eventId = c.req.param('id');
  const now = Date.now();

  const current = await c.env.DB.prepare(
    `SELECT status FROM event_members WHERE event_id = ? AND telegram_id = ?`
  ).bind(eventId, user.id).first<{ status: string }>();

  if (!current || current.status === 'CANCELLED') return c.json({ ok: true });

  await c.env.DB.prepare(
    `UPDATE event_members SET status = 'CANCELLED', updated_at = ? WHERE event_id = ? AND telegram_id = ?`
  ).bind(now, eventId, user.id).run();

  if (current.status === 'CONFIRMED') {
    const nextWaiter = await c.env.DB.prepare(
      `SELECT telegram_id FROM event_members WHERE event_id = ? AND status = 'WAITLIST' ORDER BY joined_at ASC LIMIT 1`
    ).bind(eventId).first<{ telegram_id: number }>();

    if (nextWaiter) {
      await c.env.DB.prepare(
        `UPDATE event_members SET status = 'CONFIRMED', updated_at = ? WHERE event_id = ? AND telegram_id = ?`
      ).bind(now, eventId, nextWaiter.telegram_id).run();
    }
  }
  return c.json({ ok: true });
});

// ==================== 2. 红包中心 ====================
app.post('/api/red-packets', async (c) => {
  const user = c.get('tgUser');
  const body = await c.req.json();
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, body.groupId, user.id);
  if (!isAdmin) return c.json({ ok: false, error: 'ADMIN_REQUIRED' }, 403);

  const id = crypto.randomUUID();
  const now = Date.now();
  const expiresAt = now + 24 * 3600 * 1000;

  await c.env.DB.prepare(`
    INSERT INTO red_packets (id, group_id, creator_id, packet_type, reward_type, funding_mode, title, total_amount, remaining_amount, total_count, expires_at, created_at)
    VALUES (?, ?, ?, ?, 'POINTS', 'FREE_GRANT', ?, ?, ?, ?, ?, ?)
  `).bind(id, body.groupId, user.id, body.packetType, body.title, body.totalAmount, body.totalAmount, body.totalCount, expiresAt, now).run();

  const startParam = `pkt_${id.replace(/-/g, '')}`;
  const modeLabel = body.packetType === 'LUCKY' ? '拼手气' : '均分';
  await tgApi(c.env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
    chat_id: body.groupId,
    text: `🧧 *GroupPilot 群组红包*\n\n*${body.title}*\n• 总奖池：*${body.totalAmount} 社区积分*\n• 份数：*${body.totalCount} 个*（${modeLabel}）\n\n点击下方按钮立即开红包 👇`,
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [[{ text: '🧧 开红包 / 查看手气', url: `https://t.me/${c.env.BOT_USERNAME}?startapp=${startParam}` }]],
    },
  });

  return c.json({ ok: true, id });
});

app.post('/api/red-packets/:id/claim', async (c) => {
  const user = c.get('tgUser');
  const packetId = c.req.param('id');
  const now = Date.now();

  const packet = await c.env.DB.prepare(`SELECT * FROM red_packets WHERE id = ?`).bind(packetId).first<any>();
  if (!packet) return c.json({ ok: false, error: 'NOT_FOUND' }, 404);
  if (packet.status !== 'ACTIVE' || packet.expires_at <= now) return c.json({ ok: false, error: 'EXPIRED' }, 400);

  const { isMember } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, packet.group_id, user.id);
  if (!isMember) return c.json({ ok: false, error: 'NOT_GROUP_MEMBER' }, 403);

  const already = await c.env.DB.prepare(
    `SELECT id FROM red_packet_claims WHERE red_packet_id = ? AND telegram_id = ?`
  ).bind(packetId, user.id).first();
  if (already) return c.json({ ok: false, error: 'ALREADY_CLAIMED' }, 400);

  const remCount = packet.total_count - packet.claimed_count;
  if (remCount <= 0 || packet.remaining_amount <= 0) return c.json({ ok: false, error: 'SOLD_OUT' }, 400);

  let amount = packet.remaining_amount;
  if (remCount > 1) {
    if (packet.packet_type === 'EQUAL') {
      amount = Math.floor(packet.remaining_amount / remCount);
    } else {
      const max = Math.max(1, Math.floor((packet.remaining_amount / remCount) * 2) - 1);
      const buf = new Uint32Array(1);
      crypto.getRandomValues(buf);
      amount = (buf[0] % max) + 1;
    }
  }

  const isLast = remCount === 1;
  // 先单独执行乐观锁扣减红包池，确认抢占成功后再发积分
  const lockRes = await c.env.DB.prepare(`
    UPDATE red_packets
    SET remaining_amount = remaining_amount - ?, claimed_count = claimed_count + 1, status = ?
    WHERE id = ? AND status = 'ACTIVE' AND remaining_amount = ? AND claimed_count = ?
  `).bind(amount, isLast ? 'COMPLETED' : 'ACTIVE', packetId, packet.remaining_amount, packet.claimed_count).run();

  if (!lockRes.meta.changes) {
    return c.json({ ok: false, error: 'CONCURRENT_RETRY' }, 409);
  }

  try {
    await c.env.DB.prepare(`
      INSERT INTO red_packet_claims (id, red_packet_id, group_id, telegram_id, amount, claimed_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).bind(crypto.randomUUID(), packetId, packet.group_id, user.id, amount, now).run();
  } catch (e: any) {
    // 同一用户并发抢时触发唯一索引，回退红包池
    await c.env.DB.prepare(`
      UPDATE red_packets
      SET remaining_amount = remaining_amount + ?, claimed_count = claimed_count - 1, status = 'ACTIVE'
      WHERE id = ?
    `).bind(amount, packetId).run().catch(() => {});
    if (String(e?.message).includes('UNIQUE')) return c.json({ ok: false, error: 'ALREADY_CLAIMED' }, 400);
    throw e;
  }

  await c.env.DB.batch([
    c.env.DB.prepare(`
      INSERT INTO points_accounts (group_id, telegram_id, balance, total_earned, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(group_id, telegram_id) DO UPDATE SET
        balance = balance + excluded.balance, total_earned = total_earned + excluded.total_earned, updated_at = excluded.updated_at
    `).bind(packet.group_id, user.id, amount, amount, now),
    c.env.DB.prepare(`
      INSERT INTO points_ledger (id, group_id, telegram_id, delta, biz_type, biz_id, remark, created_at)
      VALUES (?, ?, ?, ?, 'PACKET_CLAIM', ?, ?, ?)
    `).bind(crypto.randomUUID(), packet.group_id, user.id, amount, packetId, `领取红包：${packet.title}`, now),
  ]);

  if (isLast) {
    const best = await c.env.DB.prepare(`
      SELECT u.first_name, c.amount FROM red_packet_claims c
      JOIN users u ON c.telegram_id = u.telegram_id
      WHERE c.red_packet_id = ? ORDER BY c.amount DESC LIMIT 1
    `).bind(packetId).first<{ first_name: string; amount: number }>();

    await tgApi(c.env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
      chat_id: packet.group_id,
      text: `🎉 *红包已抢完战报 · ${packet.title}*\n共 ${packet.total_count} 份（总计 ${packet.total_amount} 积分）已全部领完！\n👑 本轮手气最佳：*${best?.first_name}*（${best?.amount} 积分）`,
      parse_mode: 'Markdown',
    });
  }
  return c.json({ ok: true, amount, isCompleted: isLast });
});

// ==================== 3. 幸运抽奖 ====================
async function runRaffleDraw(db: D1Database, botToken: string, raffleId: string) {
  const now = Date.now();
  const lock = await db.prepare(`UPDATE raffles SET status = 'DRAWING' WHERE id = ? AND status = 'OPEN'`).bind(raffleId).run();
  if (!lock.meta.changes) return { ok: false, error: 'NOT_OPEN' };

  const raffle = await db.prepare(`SELECT * FROM raffles WHERE id = ?`).bind(raffleId).first<any>();
  const prizes = (await db.prepare(`SELECT * FROM raffle_prizes WHERE raffle_id = ? ORDER BY rank_order ASC`).bind(raffleId).all<any>()).results || [];
  const entries = (await db.prepare(`SELECT * FROM raffle_entries WHERE raffle_id = ?`).bind(raffleId).all<any>()).results || [];

  const pool = [...entries];
  for (let i = pool.length - 1; i > 0; i--) {
    const b = new Uint32Array(1);
    crypto.getRandomValues(b);
    const j = b[0] % (i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }

  const stmts: D1PreparedStatement[] = [];
  const winLines: string[] = [];
  let idx = 0;

  for (const p of prizes) {
    for (let k = 0; k < p.winner_quota && idx < pool.length; k++) {
      const w = pool[idx++];
      const code = `GP-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      stmts.push(db.prepare(`UPDATE raffle_entries SET is_winner = 1, prize_id = ?, claim_code = ? WHERE id = ?`).bind(p.id, code, w.id));

      if (p.prize_type === 'POINTS' && p.points_value > 0) {
        stmts.push(
          db.prepare(`
            INSERT INTO points_accounts (group_id, telegram_id, balance, total_earned, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(group_id, telegram_id) DO UPDATE SET
              balance = balance + excluded.balance, total_earned = total_earned + excluded.total_earned, updated_at = excluded.updated_at
          `).bind(raffle.group_id, w.telegram_id, p.points_value, p.points_value, now),
          db.prepare(`
            INSERT INTO points_ledger (id, group_id, telegram_id, delta, biz_type, biz_id, remark, created_at)
            VALUES (?, ?, ?, ?, 'RAFFLE_WIN', ?, ?, ?)
          `).bind(crypto.randomUUID(), raffle.group_id, w.telegram_id, p.points_value, raffleId, `抽奖中奖：${p.prize_name}`, now)
        );
      }
      const u = await db.prepare(`SELECT first_name FROM users WHERE telegram_id = ?`).bind(w.telegram_id).first<{ first_name: string }>();
      winLines.push(`🏆 *${p.prize_name}*：${u?.first_name || w.telegram_id}（核销码 \`${code}\`）`);
    }
  }

  stmts.push(db.prepare(`UPDATE raffles SET status = 'DRAWN', drawn_at = ? WHERE id = ?`).bind(now, raffleId));
  await db.batch(stmts);

  await tgApi(botToken, 'sendMessage', {
    chat_id: raffle.group_id,
    text: `🎰 *抽奖开奖结果 · ${raffle.title}*\n共 ${entries.length} 人参与，恭喜以下中奖群友：\n\n${winLines.join('\n') || '无人参与，本轮流局'}`,
    parse_mode: 'Markdown',
  });
  return { ok: true };
}

app.post('/api/raffles', async (c) => {
  const user = c.get('tgUser');
  const body = await c.req.json();
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, body.groupId, user.id);
  if (!isAdmin) return c.json({ ok: false, error: 'ADMIN_REQUIRED' }, 403);

  const id = crypto.randomUUID();
  const now = Date.now();
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(`
      INSERT INTO raffles (id, group_id, creator_id, title, description, trigger_type, draw_at, target_participants, entry_cost_points, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(id, body.groupId, user.id, body.title, body.description || '', body.triggerType, body.drawAt || null, body.targetParticipants || 0, body.entryCostPoints || 0, now),
  ];

  (body.prizes || []).forEach((p: any, i: number) => {
    stmts.push(
      c.env.DB.prepare(`
        INSERT INTO raffle_prizes (id, raffle_id, rank_order, prize_name, prize_type, points_value, winner_quota)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).bind(crypto.randomUUID(), id, i + 1, p.prizeName, p.prizeType || 'CUSTOM', p.pointsValue || 0, p.winnerQuota || 1)
    );
  });

  await c.env.DB.batch(stmts);

  const startParam = `rfl_${id.replace(/-/g, '')}`;
  const prizeSummary = (body.prizes || []).map((p: any) => `• ${p.prizeName} × ${p.winnerQuota}名`).join('\n');
  await tgApi(c.env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
    chat_id: body.groupId,
    text: `🎰 *群组幸运抽奖：${body.title}*\n\n*奖品清单：*\n${prizeSummary}\n\n点击下方按钮立即参与抽奖 👇`,
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [[{ text: '🎰 免费点击参与抽奖', url: `https://t.me/${c.env.BOT_USERNAME}?startapp=${startParam}` }]],
    },
  });
  return c.json({ ok: true, id });
});

app.post('/api/raffles/:id/enter', async (c) => {
  const user = c.get('tgUser');
  const raffleId = c.req.param('id');
  const raffle = await c.env.DB.prepare(`SELECT * FROM raffles WHERE id = ?`).bind(raffleId).first<any>();
  if (!raffle || raffle.status !== 'OPEN') return c.json({ ok: false, error: 'RAFFLE_CLOSED' }, 400);

  const { isMember } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, raffle.group_id, user.id);
  if (!isMember) return c.json({ ok: false, error: 'NOT_GROUP_MEMBER' }, 403);

  const now = Date.now();
  const cost = Number(raffle.entry_cost_points || 0);

  if (cost > 0) {
    const deduct = await c.env.DB.prepare(
      `UPDATE points_accounts SET balance = balance - ?, updated_at = ? WHERE group_id = ? AND telegram_id = ? AND balance >= ?`
    ).bind(cost, now, raffle.group_id, user.id, cost).run();
    if (!deduct.meta.changes) {
      return c.json({ ok: false, error: 'INSUFFICIENT_POINTS' }, 400);
    }
  }

  try {
    const stmts: D1PreparedStatement[] = [
      c.env.DB.prepare(`INSERT INTO raffle_entries (id, raffle_id, group_id, telegram_id, joined_at) VALUES (?, ?, ?, ?, ?)`).bind(
        crypto.randomUUID(), raffleId, raffle.group_id, user.id, now
      ),
      c.env.DB.prepare(`UPDATE raffles SET participant_count = participant_count + 1 WHERE id = ?`).bind(raffleId),
    ];
    if (cost > 0) {
      stmts.push(
        c.env.DB.prepare(`INSERT INTO points_ledger (id, group_id, telegram_id, delta, biz_type, biz_id, remark, created_at) VALUES (?, ?, ?, ?, 'RAFFLE_ENTER', ?, ?, ?)`).bind(
          crypto.randomUUID(), raffle.group_id, user.id, -cost, raffleId, `参与抽奖：${raffle.title}`, now
        )
      );
    }
    await c.env.DB.batch(stmts);
  } catch (e: any) {
    if (cost > 0) {
      await c.env.DB.prepare(
        `UPDATE points_accounts SET balance = balance + ?, updated_at = ? WHERE group_id = ? AND telegram_id = ?`
      ).bind(cost, now, raffle.group_id, user.id).run().catch(() => {});
    }
    if (String(e?.message).includes('UNIQUE')) return c.json({ ok: false, error: 'ALREADY_ENTERED' }, 400);
    throw e;
  }

  if (raffle.trigger_type === 'COUNT' && raffle.participant_count + 1 >= raffle.target_participants) {
    await runRaffleDraw(c.env.DB, c.env.TELEGRAM_BOT_TOKEN, raffleId);
  }
  return c.json({ ok: true });
});

app.post('/api/raffles/:id/draw', async (c) => {
  const user = c.get('tgUser');
  const raffleId = c.req.param('id');
  const raffle = await c.env.DB.prepare(`SELECT * FROM raffles WHERE id = ?`).bind(raffleId).first<any>();
  if (!raffle) return c.json({ ok: false, error: 'NOT_FOUND' }, 404);

  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, raffle.group_id, user.id);
  if (!isAdmin) return c.json({ ok: false, error: 'ADMIN_REQUIRED' }, 403);

  return c.json(await runRaffleDraw(c.env.DB, c.env.TELEGRAM_BOT_TOKEN, raffleId));
});


// ==================== 5. 前端查询接口（群列表、红包详情、抽奖详情） ====================
app.get("/api/groups", async (c) => {
  const user = c.get("tgUser");
  if (!user?.id) {
    return c.json({ ok: true, groups: [] });
  }

  // 1. 优先查本地 D1 关系表（< 20ms）
  const cached = await c.env.DB.prepare(`
    SELECT g.group_id, g.title, g.plan
    FROM group_members gm
    JOIN groups g ON gm.group_id = g.group_id
    WHERE gm.telegram_id = ? AND g.bot_active = 1
    ORDER BY g.updated_at DESC
    LIMIT 50
  `).bind(user.id).all<any>();

  if (cached.results && cached.results.length > 0) {
    return c.json({ ok: true, groups: cached.results });
  }

  // 2. 冷启动兜底：老用户首次打开时扫描一次并回填 D1，后续全部走缓存
  const rows = await c.env.DB.prepare(
    "SELECT group_id, title, plan FROM groups WHERE bot_active = 1 ORDER BY updated_at DESC LIMIT 30"
  ).all<any>();

  const allGroups = rows.results || [];
  const matched: any[] = [];
  const backfillStmts: D1PreparedStatement[] = [];
  const now = Date.now();

  await Promise.all(
    allGroups.map(async (g) => {
      try {
        const { isMember, isAdmin } = await checkGroupMembership(
          c.env.TELEGRAM_BOT_TOKEN,
          g.group_id,
          user.id
        );
        if (isMember || isAdmin) {
          matched.push(g);
          backfillStmts.push(
            c.env.DB.prepare(`
              INSERT INTO group_members (group_id, telegram_id, role, updated_at)
              VALUES (?, ?, ?, ?)
              ON CONFLICT(group_id, telegram_id) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at
            `).bind(g.group_id, user.id, isAdmin ? "admin" : "member", now)
          );
        }
      } catch {}
    })
  );

  if (backfillStmts.length > 0) {
    await c.env.DB.batch(backfillStmts).catch(() => {});
  }

  return c.json({ ok: true, groups: matched });
});

app.get("/api/red-packets/:id", async (c) => {
  const id = c.req.param("id");
  const packet = await c.env.DB.prepare("SELECT * FROM red_packets WHERE id = ? OR replace(id, \"-\", \"\") = ?").bind(id, id).first();
  if (!packet) return c.json({ ok: false, error: "NOT_FOUND" }, 404);
  const claims = await c.env.DB.prepare(`
    SELECT c.telegram_id, c.amount, c.claimed_at, u.first_name
    FROM red_packet_claims c
    LEFT JOIN users u ON c.telegram_id = u.telegram_id
    WHERE c.red_packet_id = ?
    ORDER BY c.amount DESC
  `).bind(packet.id).all();
  return c.json({ ok: true, packet, claims: claims.results || [] });
});

app.get("/api/raffles/:id", async (c) => {
  const id = c.req.param("id");
  const raffle = await c.env.DB.prepare("SELECT * FROM raffles WHERE id = ? OR replace(id, \"-\", \"\") = ?").bind(id, id).first();
  if (!raffle) return c.json({ ok: false, error: "NOT_FOUND" }, 404);
  const prizes = await c.env.DB.prepare("SELECT * FROM raffle_prizes WHERE raffle_id = ? ORDER BY rank_order ASC").bind(raffle.id).all();
  const winners = await c.env.DB.prepare(`
    SELECT e.telegram_id, e.claim_code, p.prize_name, u.first_name
    FROM raffle_entries e
    JOIN raffle_prizes p ON e.prize_id = p.id
    LEFT JOIN users u ON e.telegram_id = u.telegram_id
    WHERE e.raffle_id = ? AND e.is_winner = 1
  `).bind(raffle.id).all();
  return c.json({ ok: true, raffle, prizes: prizes.results || [], winners: winners.results || [] });
});


// ==================== 6. 活动详情、群组投票与群运营接口 ====================
app.get("/api/events/:id", async (c) => {
  const id = c.req.param("id");
  const event = await c.env.DB.prepare("SELECT * FROM events WHERE id = ? OR replace(id, \"-\", \"\") = ?").bind(id, id).first();
  if (!event) return c.json({ ok: false, error: "NOT_FOUND" }, 404);
  const members = await c.env.DB.prepare(`
    SELECT m.telegram_id, m.status, m.joined_at, u.first_name
    FROM event_members m
    LEFT JOIN users u ON m.telegram_id = u.telegram_id
    WHERE m.event_id = ? AND m.status != \x27CANCELLED\x27
    ORDER BY m.joined_at ASC
  `).bind(event.id).all();
  return c.json({ ok: true, event, members: members.results || [] });
});

app.post("/api/polls", async (c) => {
  const user = c.get("tgUser");
  const body = await c.req.json();
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, body.groupId, user.id);
  if (!isAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);

  const options = (body.options || []).map((s: string) => s.trim()).filter(Boolean);
  if (options.length < 2) return c.json({ ok: false, error: "NEED_AT_LEAST_2_OPTIONS" }, 400);

  const id = crypto.randomUUID();
  const now = Date.now();
  await c.env.DB.prepare(`
    INSERT INTO polls (id, group_id, creator_id, question, options_json, is_multiple, is_anonymous, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(id, body.groupId, user.id, body.question, JSON.stringify(options), body.isMultiple ? 1 : 0, body.isAnonymous ? 1 : 0, now).run();

  const startParam = "pol_" + id.replace(/-/g, "");
  const optText = options.map((o: string, i: number) => (i + 1) + ". " + o).join("\n");
  await tgApi(c.env.TELEGRAM_BOT_TOKEN, "sendMessage", {
    chat_id: body.groupId,
    text: "📊 *群组投票：" + body.question + "*\n\n" + optText + "\n\n" + (body.isMultiple ? "（多选" : "（单选") + (body.isAnonymous ? " · 匿名）" : "）") + "\n点击下方按钮参与投票 👇",
    parse_mode: "Markdown",
    reply_markup: {
      inline_keyboard: [[{ text: "📊 立即投票 / 查看结果", url: "https://t.me/" + c.env.BOT_USERNAME + "?startapp=" + startParam }]],
    },
  });
  return c.json({ ok: true, id });
});

app.get("/api/polls/:id", async (c) => {
  const id = c.req.param("id");
  const poll = await c.env.DB.prepare("SELECT * FROM polls WHERE id = ? OR replace(id, \"-\", \"\") = ?").bind(id, id).first<any>();
  if (!poll) return c.json({ ok: false, error: "NOT_FOUND" }, 404);
  const votes = await c.env.DB.prepare("SELECT option_index, COUNT(*) as cnt FROM poll_votes WHERE poll_id = ? GROUP BY option_index").bind(poll.id).all<any>();
  const counts: Record<number, number> = {};
  for (const v of votes.results || []) counts[v.option_index] = v.cnt;
  return c.json({ ok: true, poll: { ...poll, options: JSON.parse(poll.options_json || "[]") }, counts });
});

app.post("/api/polls/:id/vote", async (c) => {
  const user = c.get("tgUser");
  const pollId = c.req.param("id");
  const body = await c.req.json();
  const poll = await c.env.DB.prepare("SELECT * FROM polls WHERE id = ? OR replace(id, \"-\", \"\") = ?").bind(pollId, pollId).first<any>();
  if (!poll || poll.status !== "OPEN") return c.json({ ok: false, error: "POLL_CLOSED" }, 400);

  const { isMember } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, poll.group_id, user.id);
  if (!isMember) return c.json({ ok: false, error: "NOT_GROUP_MEMBER" }, 403);

  const indices: number[] = Array.isArray(body.optionIndices) ? body.optionIndices : [body.optionIndex];
  if (!indices.length) return c.json({ ok: false, error: "NO_OPTION_SELECTED" }, 400);
  if (!poll.is_multiple && indices.length > 1) return c.json({ ok: false, error: "SINGLE_CHOICE_ONLY" }, 400);

  const enc = new TextEncoder();
  const hashBuf = await crypto.subtle.digest("SHA-256", enc.encode(poll.id + ":" + user.id));
  const voterHash = Array.from(new Uint8Array(hashBuf)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const now = Date.now();

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare("DELETE FROM poll_votes WHERE poll_id = ? AND voter_hash = ?").bind(poll.id, voterHash),
  ];
  for (const idx of indices) {
    stmts.push(
      c.env.DB.prepare("INSERT INTO poll_votes (id, poll_id, option_index, voter_hash, created_at) VALUES (?, ?, ?, ?, ?)").bind(
        crypto.randomUUID(), poll.id, idx, voterHash, now
      )
    );
  }
  await c.env.DB.batch(stmts);
  return c.json({ ok: true });
});

app.get("/api/groups/:id/admin", async (c) => {
  const groupId = Number(c.req.param("id"));
  const authUser = c.get("tgUser");
  const { isAdmin: isGrpAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, authUser.id);
  if (!isGrpAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);
  const group = await c.env.DB.prepare("SELECT group_id, title, plan, plan_expires_at, welcome_enabled, welcome_text, anti_spam_enabled, ban_links, banned_keywords, force_channel_id, custom_footer, paid_join_stars, paid_join_days, custom_bot_username FROM groups WHERE group_id = ?").bind(groupId).first();
  if (!group) return c.json({ ok: false, error: "NOT_FOUND" }, 404);
  const leaderboard = await c.env.DB.prepare(`
    SELECT p.telegram_id, p.balance, p.total_earned, u.first_name
    FROM points_accounts p
    LEFT JOIN users u ON p.telegram_id = u.telegram_id
    WHERE p.group_id = ?
    ORDER BY p.balance DESC
    LIMIT 20
  `).bind(groupId).all();
  return c.json({ ok: true, group, leaderboard: leaderboard.results || [] });
});

app.post("/api/groups/:id/settings", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, user.id);
  if (!isAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);

  const body = await c.req.json();
  await c.env.DB.prepare("UPDATE groups SET welcome_enabled = ?, welcome_text = ?, updated_at = ? WHERE group_id = ?")
    .bind(body.welcomeEnabled ? 1 : 0, body.welcomeText || "", Date.now(), groupId).run();
  return c.json({ ok: true });
});


// ==================== 7. Telegram Stars Pro 订阅支付 ====================
app.post("/api/payments/pro-invoice", async (c) => {
  const user = c.get("tgUser");
  const body = await c.req.json();
  const groupId = Number(body.groupId);
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, user.id);
  if (!isAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);

  const isTest = body.mode === "TEST";
  const amount = isTest ? 1 : 100;
  const title = isTest ? "GroupPilot Pro 测试订阅" : "GroupPilot Pro 群组会员（30天）";
  const description = isTest ? "1 Star 真机支付闭环测试，支付后立即激活 Pro" : "解锁无限活动、多级抽奖、定时/满人自动开奖与专属标识";

  const res = await tgApi(c.env.TELEGRAM_BOT_TOKEN, "createInvoiceLink", {
    title,
    description,
    payload: "pro:" + groupId + ":" + (isTest ? 7 : 30),
    provider_token: "",
    currency: "XTR",
    prices: [{ label: title, amount }],
  });

  if (!res.ok) return c.json({ ok: false, error: res.description || "INVOICE_FAILED" }, 400);
  return c.json({ ok: true, invoiceUrl: res.result });
});


// ==================== 8. 免费刚需三件套：签到商城 / 反垃圾 / 定时播报 ====================
app.post("/api/groups/:id/checkin", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const { isMember } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, user.id);
  if (!isMember) return c.json({ ok: false, error: "NOT_GROUP_MEMBER" }, 403);

  const grpCfg = await c.env.DB.prepare("SELECT plan, force_channel_id FROM groups WHERE group_id = ?").bind(groupId).first<any>();
  if (grpCfg?.plan === "PRO" && grpCfg.force_channel_id) {
    const chCheck = await tgApi(c.env.TELEGRAM_BOT_TOKEN, "getChatMember", { chat_id: grpCfg.force_channel_id, user_id: user.id });
    const st = chCheck?.result?.status;
    if (!chCheck.ok || !["creator", "administrator", "member", "restricted"].includes(st)) {
      return c.json({ ok: false, error: "MUST_JOIN_CHANNEL:" + grpCfg.force_channel_id }, 403);
    }
  }
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

  const prev = await c.env.DB.prepare("SELECT streak FROM checkins WHERE group_id = ? AND telegram_id = ? AND checkin_date = ?")
    .bind(groupId, user.id, yesterday).first<any>();
  const streak = prev ? prev.streak + 1 : 1;
  const points = streak >= 7 ? 30 : streak >= 3 ? 20 : 10;
  const now = Date.now();

  // 先原子写入今日签到记录，防止并发连点重复加分
  const ins = await c.env.DB.prepare(
    "INSERT OR IGNORE INTO checkins (id, group_id, telegram_id, checkin_date, streak, points_awarded, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).bind(crypto.randomUUID(), groupId, user.id, today, streak, points, now).run();

  if (!ins.meta.changes) {
    return c.json({ ok: false, error: "ALREADY_CHECKED_IN_TODAY" }, 400);
  }

  await c.env.DB.batch([
    c.env.DB.prepare("INSERT INTO points_ledger (id, group_id, telegram_id, delta, biz_type, biz_id, created_at) VALUES (?, ?, ?, ?, 'CHECKIN', ?, ?)")
      .bind(crypto.randomUUID(), groupId, user.id, points, today, now),
    c.env.DB.prepare(`
      INSERT INTO points_accounts (group_id, telegram_id, balance, total_earned, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(group_id, telegram_id) DO UPDATE SET
        balance = balance + excluded.balance,
        total_earned = total_earned + excluded.total_earned,
        updated_at = excluded.updated_at
    `).bind(groupId, user.id, points, points, now),
  ]);

  return c.json({ ok: true, streak, points });
});

app.get("/api/groups/:id/store", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, user.id);
  const acct = await c.env.DB.prepare("SELECT balance FROM points_accounts WHERE group_id = ? AND telegram_id = ?")
    .bind(groupId, user.id).first<any>();
  const items = await c.env.DB.prepare("SELECT * FROM store_items WHERE group_id = ? ORDER BY created_at DESC")
    .bind(groupId).all();
  const myOrders = await c.env.DB.prepare("SELECT * FROM store_redemptions WHERE group_id = ? AND telegram_id = ? ORDER BY created_at DESC LIMIT 10")
    .bind(groupId, user.id).all();
  return c.json({ ok: true, isAdmin, balance: acct?.balance || 0, items: items.results || [], orders: myOrders.results || [] });
});

app.post("/api/groups/:id/store/items", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, user.id);
  if (!isAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);

  const body = await c.req.json();
  const grpPlan = await c.env.DB.prepare("SELECT plan FROM groups WHERE group_id = ?").bind(groupId).first<any>();
  if (grpPlan?.plan !== "PRO") {
    const cnt = await c.env.DB.prepare("SELECT COUNT(*) as c FROM store_items WHERE group_id = ?").bind(groupId).first<any>();
    if ((cnt?.c || 0) >= 3) return c.json({ ok: false, error: "PRO_REQUIRED_MAX_3_ITEMS" }, 403);
  }
  const id = crypto.randomUUID();
  await c.env.DB.prepare("INSERT INTO store_items (id, group_id, name, cost_points, stock, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, groupId, body.name, Math.max(1, Number(body.costPoints) || 100), Number(body.stock ?? -1), Date.now()).run();
  return c.json({ ok: true, id });
});

app.delete("/api/groups/:id/store/items/:itemId", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, user.id);
  if (!isAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);
  await c.env.DB.prepare("DELETE FROM store_items WHERE id = ? AND group_id = ?").bind(c.req.param("itemId"), groupId).run();
  return c.json({ ok: true });
});

app.post("/api/groups/:id/store/redeem", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const body = await c.req.json();
  const item = await c.env.DB.prepare("SELECT * FROM store_items WHERE id = ? AND group_id = ?").bind(body.itemId, groupId).first<any>();
  if (!item) return c.json({ ok: false, error: "ITEM_NOT_FOUND" }, 404);
  if (item.stock === 0) return c.json({ ok: false, error: "OUT_OF_STOCK" }, 400);

  const now = Date.now();
  // 原子扣减积分（余额不足直接失败，防并发刷负分）
  const deductRes = await c.env.DB.prepare(
    "UPDATE points_accounts SET balance = balance - ?, updated_at = ? WHERE group_id = ? AND telegram_id = ? AND balance >= ?"
  ).bind(item.cost_points, now, groupId, user.id, item.cost_points).run();
  if (!deductRes.meta.changes) {
    return c.json({ ok: false, error: "INSUFFICIENT_POINTS" }, 400);
  }

  // 原子扣减库存（若有限库存）
  if (item.stock > 0) {
    const stockRes = await c.env.DB.prepare(
      "UPDATE store_items SET stock = stock - 1 WHERE id = ? AND stock > 0"
    ).bind(item.id).run();
    if (!stockRes.meta.changes) {
      await c.env.DB.prepare(
        "UPDATE points_accounts SET balance = balance + ?, updated_at = ? WHERE group_id = ? AND telegram_id = ?"
      ).bind(item.cost_points, now, groupId, user.id).run();
      return c.json({ ok: false, error: "OUT_OF_STOCK" }, 400);
    }
  }

  // 原子锁定卡密（防并发领到同一张卡密，最多重试 3 次）
  let claimedCodeText = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const stockCode = await c.env.DB.prepare(
      "SELECT id, code_text FROM store_codes WHERE item_id = ? AND used_by = 0 LIMIT 1"
    ).bind(item.id).first<any>();
    if (!stockCode) break;
    const lockCode = await c.env.DB.prepare(
      "UPDATE store_codes SET used_by = ?, used_at = ? WHERE id = ? AND used_by = 0"
    ).bind(user.id, now, stockCode.id).run();
    if (lockCode.meta.changes) {
      claimedCodeText = stockCode.code_text;
      break;
    }
  }

  const redeemCode = claimedCodeText || ("GP-" + crypto.randomUUID().slice(0, 8).toUpperCase());
  await c.env.DB.batch([
    c.env.DB.prepare("INSERT INTO points_ledger (id, group_id, telegram_id, delta, biz_type, biz_id, created_at) VALUES (?, ?, ?, ?, 'REDEEM', ?, ?)")
      .bind(crypto.randomUUID(), groupId, user.id, -item.cost_points, item.id, now),
    c.env.DB.prepare("INSERT INTO store_redemptions (id, group_id, item_id, item_name, telegram_id, cost_points, redeem_code, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), groupId, item.id, item.name, user.id, item.cost_points, redeemCode, now),
  ]);

  if (claimedCodeText) {
    await tgApi(c.env.TELEGRAM_BOT_TOKEN, "sendMessage", {
      chat_id: user.id,
      text: "🎁 *积分商城自动发货成功*\n\n商品：" + item.name + "\n你的专属卡密：`" + redeemCode + "`",
      parse_mode: "Markdown",
    }).catch(() => {});
  }
  return c.json({ ok: true, redeemCode, autoDelivered: Boolean(claimedCodeText) });
});

app.post("/api/groups/:id/antispam", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, user.id);
  if (!isAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);

  const body = await c.req.json();
  await c.env.DB.prepare("UPDATE groups SET anti_spam_enabled = ?, ban_links = ?, banned_keywords = ?, updated_at = ? WHERE group_id = ?")
    .bind(body.enabled ? 1 : 0, body.banLinks ? 1 : 0, body.keywords || "", Date.now(), groupId).run();
  return c.json({ ok: true });
});

app.get("/api/groups/:id/broadcasts", async (c) => {
  const groupId = Number(c.req.param("id"));
  const rows = await c.env.DB.prepare("SELECT * FROM group_broadcasts WHERE group_id = ? ORDER BY created_at DESC").bind(groupId).all();
  return c.json({ ok: true, broadcasts: rows.results || [] });
});

app.post("/api/groups/:id/broadcasts", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, user.id);
  if (!isAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);

  const body = await c.req.json();
  const grpPlan = await c.env.DB.prepare("SELECT plan FROM groups WHERE group_id = ?").bind(groupId).first<any>();
  if (grpPlan?.plan !== "PRO") {
    const cnt = await c.env.DB.prepare("SELECT COUNT(*) as c FROM group_broadcasts WHERE group_id = ?").bind(groupId).first<any>();
    if ((cnt?.c || 0) >= 1) return c.json({ ok: false, error: "PRO_REQUIRED_MAX_1_BROADCAST" }, 403);
  }
  const id = crypto.randomUUID();
  const sent = await tgApi(c.env.TELEGRAM_BOT_TOKEN, "sendMessage", {
    chat_id: groupId,
    text: "📢 " + body.content,
  });
  const msgId = sent?.result?.message_id || 0;

  await c.env.DB.prepare("INSERT INTO group_broadcasts (id, group_id, content, interval_hours, last_sent_at, last_message_id, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)")
    .bind(id, groupId, body.content, Math.max(1, Number(body.intervalHours) || 24), Date.now(), msgId, Date.now()).run();
  return c.json({ ok: true, id });
});

app.delete("/api/groups/:id/broadcasts/:bid", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, user.id);
  if (!isAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);

  await c.env.DB.prepare("DELETE FROM group_broadcasts WHERE id = ? AND group_id = ?").bind(c.req.param("bid"), groupId).run();
  return c.json({ ok: true });
});


// ==================== 9. Pro 专享 8 大功能接口 ====================
app.post("/api/groups/:id/pro-config", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, user.id);
  if (!isAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);
  const grp = await c.env.DB.prepare("SELECT plan FROM groups WHERE group_id = ?").bind(groupId).first<any>();
  if (grp?.plan !== "PRO") return c.json({ ok: false, error: "PRO_REQUIRED" }, 403);

  const body = await c.req.json();
  await c.env.DB.prepare("UPDATE groups SET force_channel_id = ?, custom_footer = ?, paid_join_stars = ?, paid_join_days = ?, updated_at = ? WHERE group_id = ?")
    .bind(body.forceChannelId || "", body.customFooter || "", Number(body.paidJoinStars) || 0, Number(body.paidJoinDays) || 30, Date.now(), groupId).run();
  return c.json({ ok: true });
});

// Pro 1: 邀请裂变（生成专属链接 + 排行）
app.get("/api/groups/:id/invites", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const myLink = await c.env.DB.prepare("SELECT * FROM invite_links WHERE group_id = ? AND creator_id = ?").bind(groupId, user.id).first();
  const top = await c.env.DB.prepare(`
    SELECT i.creator_id, i.join_count, u.first_name
    FROM invite_links i LEFT JOIN users u ON i.creator_id = u.telegram_id
    WHERE i.group_id = ? ORDER BY i.join_count DESC LIMIT 10
  `).bind(groupId).all();
  return c.json({ ok: true, myLink, leaderboard: top.results || [] });
});

app.post("/api/groups/:id/invites", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const grp = await c.env.DB.prepare("SELECT plan FROM groups WHERE group_id = ?").bind(groupId).first<any>();
  if (grp?.plan !== "PRO") return c.json({ ok: false, error: "PRO_REQUIRED" }, 403);

  const existing = await c.env.DB.prepare("SELECT invite_url FROM invite_links WHERE group_id = ? AND creator_id = ?").bind(groupId, user.id).first<any>();
  if (existing) return c.json({ ok: true, inviteUrl: existing.invite_url });

  const res = await tgApi(c.env.TELEGRAM_BOT_TOKEN, "createChatInviteLink", {
    chat_id: groupId,
    name: "ref_" + user.id,
  });
  if (!res.ok) return c.json({ ok: false, error: res.description || "CREATE_LINK_FAILED" }, 400);
  const url = res.result.invite_link;
  await c.env.DB.prepare("INSERT INTO invite_links (id, group_id, creator_id, invite_url, join_count, created_at) VALUES (?, ?, ?, ?, 0, ?)")
    .bind(crypto.randomUUID(), groupId, user.id, url, Date.now()).run();
  return c.json({ ok: true, inviteUrl: url });
});

// Pro 2: 付费进群 Stars 订单
app.post("/api/groups/:id/paid-join-invoice", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const grp = await c.env.DB.prepare("SELECT plan, title, paid_join_stars, paid_join_days, custom_bot_token FROM groups WHERE group_id = ?").bind(groupId).first<any>();
  if (grp?.plan !== "PRO" || !grp.paid_join_stars) return c.json({ ok: false, error: "PAID_JOIN_NOT_ENABLED" }, 400);

  const activeToken = grp.custom_bot_token || c.env.TELEGRAM_BOT_TOKEN;
  const res = await tgApi(activeToken, "createInvoiceLink", {
    title: "VIP 进群通行证：" + grp.title,
    description: "支付后 Bot 将立即私发一次性专属进群链接（有效期 " + (grp.paid_join_days || 30) + " 天）",
    payload: "join:" + groupId + ":" + user.id,
    provider_token: "",
    currency: "XTR",
    prices: [{ label: "VIP 进群", amount: grp.paid_join_stars }],
  });
  if (!res.ok) return c.json({ ok: false, error: res.description || "INVOICE_FAILED" }, 400);
  return c.json({ ok: true, invoiceUrl: res.result });
});

// Pro 4: 多群联动（一键群发 + 跨群全局拉黑）
app.post("/api/pro/multi-broadcast", async (c) => {
  const user = c.get("tgUser");
  const body = await c.req.json();
  const proGroups = await c.env.DB.prepare("SELECT group_id FROM groups WHERE plan = 'PRO'").all<any>();
  let sentCount = 0;
  for (const g of proGroups.results || []) {
    const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, g.group_id, user.id);
    if (isAdmin) {
      await tgApi(c.env.TELEGRAM_BOT_TOKEN, "sendMessage", { chat_id: g.group_id, text: "📢 " + body.content }).catch(() => {});
      sentCount++;
    }
  }
  return c.json({ ok: true, sentCount });
});

app.post("/api/pro/global-ban", async (c) => {
  const user = c.get("tgUser");
  const body = await c.req.json();
  const targetId = Number(body.targetTelegramId);
  if (!targetId) return c.json({ ok: false, error: "INVALID_USER_ID" }, 400);

  const proGroups = await c.env.DB.prepare("SELECT group_id FROM groups WHERE plan = 'PRO'").all<any>();
  let bannedCount = 0;
  for (const g of proGroups.results || []) {
    const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, g.group_id, user.id);
    if (isAdmin) {
      await tgApi(c.env.TELEGRAM_BOT_TOKEN, "banChatMember", { chat_id: g.group_id, user_id: targetId }).catch(() => {});
      bannedCount++;
    }
  }
  await c.env.DB.prepare("INSERT OR REPLACE INTO global_blacklist (owner_id, banned_telegram_id, reason, created_at) VALUES (?, ?, ?, ?)")
    .bind(user.id, targetId, body.reason || "Global Ban", Date.now()).run();
  return c.json({ ok: true, bannedCount });
});

// Pro 5: 商城卡密批量导入
app.post("/api/groups/:id/store/items/:itemId/codes", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const itemId = c.req.param("itemId");
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, user.id);
  if (!isAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);
  const grp = await c.env.DB.prepare("SELECT plan FROM groups WHERE group_id = ?").bind(groupId).first<any>();
  if (grp?.plan !== "PRO") return c.json({ ok: false, error: "PRO_REQUIRED" }, 403);

  const body = await c.req.json();
  const codes: string[] = (body.codesText || "").split("\n").map((s: string) => s.trim()).filter(Boolean);
  if (!codes.length) return c.json({ ok: false, error: "NO_CODES" }, 400);

  const stmts = codes.map((codeText) =>
    c.env.DB.prepare("INSERT INTO store_codes (id, group_id, item_id, code_text) VALUES (?, ?, ?, ?)").bind(crypto.randomUUID(), groupId, itemId, codeText)
  );
  await c.env.DB.batch(stmts);
  return c.json({ ok: true, imported: codes.length });
});

// Pro 6: 数据一键导出 CSV
app.get("/api/groups/:id/export/leaderboard", async (c) => {
  const groupId = Number(c.req.param("id"));
  const authUser = c.get("tgUser");
  const { isAdmin: isGrpAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, authUser.id);
  if (!isGrpAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);
  const grp = await c.env.DB.prepare("SELECT plan FROM groups WHERE group_id = ?").bind(groupId).first<any>();
  if (grp?.plan !== "PRO") return c.json({ ok: false, error: "PRO_REQUIRED" }, 403);

  const rows = await c.env.DB.prepare(`
    SELECT p.telegram_id, u.first_name, p.balance, p.total_earned
    FROM points_accounts p LEFT JOIN users u ON p.telegram_id = u.telegram_id
    WHERE p.group_id = ? ORDER BY p.balance DESC
  `).bind(groupId).all<any>();

  const csv = ["telegram_id,name,balance,total_earned", ...(rows.results || []).map((r) => `${r.telegram_id},"${(r.first_name || "").replace(/"/g, "")}",${r.balance},${r.total_earned}`)].join("\n");
  const user = c.get("tgUser");
  const form = new FormData();
  form.append("chat_id", String(user.id));
  form.append("caption", "📊 群积分排行榜导出文件（CSV）");
  form.append("document", new Blob(["\uFEFF" + csv], { type: "text/csv" }), "leaderboard_" + groupId + ".csv");
  await fetch(`https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
  return c.json({ ok: true, sentToDm: true });
});


// ==================== 10. 自助广告位购买与展示 ====================
app.get("/api/ads/active", async (c) => {
  const now = Date.now();
  const top = await c.env.DB.prepare(
    "SELECT id, title, target_url, expires_at FROM ad_orders WHERE position = 'TOP' AND status = 'ACTIVE' AND expires_at > ? ORDER BY created_at DESC LIMIT 1"
  ).bind(now).first();
  const bottomRes = await c.env.DB.prepare(
    "SELECT id, title, target_url, expires_at FROM ad_orders WHERE position = 'BOTTOM' AND status = 'ACTIVE' AND expires_at > ? ORDER BY created_at DESC LIMIT 3"
  ).bind(now).all();
  const bottoms = bottomRes.results || [];
  return c.json({
    ok: true,
    top: top || null,
    bottoms,
    topFull: Boolean(top),
    bottomRemaining: Math.max(0, 3 - bottoms.length),
  });
});

app.post("/api/ads/invoice", async (c) => {
  const user = c.get("tgUser");
  const body = await c.req.json();
  const position = body.position === "BOTTOM" ? "BOTTOM" : "TOP";
  const isTest = body.mode === "TEST";
  const title = String(body.title || "").trim().slice(0, 36);
  const targetUrl = String(body.targetUrl || "").trim();

  if (!title || !/^https?:\/\//i.test(targetUrl)) {
    return c.json({ ok: false, error: "INVALID_TITLE_OR_URL" }, 400);
  }
  const nowCheck = Date.now();
  const activeCnt = await c.env.DB.prepare(
    "SELECT COUNT(*) as c FROM ad_orders WHERE position = ? AND status = 'ACTIVE' AND expires_at > ?"
  ).bind(position, nowCheck).first<any>();
  const maxLimit = position === "TOP" ? 1 : 3;
  if ((activeCnt?.c || 0) >= maxLimit) {
    return c.json({ ok: false, error: position === "TOP" ? "TOP_SLOT_FULL" : "BOTTOM_SLOTS_FULL_MAX_3" }, 400);
  }

  const days = isTest ? 1 : 7;
  const amount = isTest ? 1 : (position === "TOP" ? 50 : 30);
  const id = crypto.randomUUID();

  await c.env.DB.prepare(
    "INSERT INTO ad_orders (id, buyer_id, position, title, target_url, stars_amount, days, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)"
  ).bind(id, user.id, position, title, targetUrl, amount, days, Date.now()).run();

  const label = isTest ? "广告位 1 Star 测试（1天）" : (position === "TOP" ? "顶部黄金广告位（7天）" : "底部品牌广告位（7天）");
  const res = await tgApi(c.env.TELEGRAM_BOT_TOKEN, "createInvoiceLink", {
    title: "GroupPilot " + label,
    description: "广告标题：" + title + "，付款后立即全站生效展示",
    payload: "ad:" + id,
    provider_token: "",
    currency: "XTR",
    prices: [{ label, amount }],
  });

  if (!res.ok) return c.json({ ok: false, error: res.description || "INVOICE_FAILED" }, 400);
  return c.json({ ok: true, invoiceUrl: res.result, adId: id });
});


// ==================== 11. Pro 专属：接入自有 Bot（Stars 直收） ====================
app.post("/api/groups/:id/custom-bot", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, user.id);
  if (!isAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);

  const grp = await c.env.DB.prepare("SELECT plan FROM groups WHERE group_id = ?").bind(groupId).first<any>();
  if (grp?.plan !== "PRO") return c.json({ ok: false, error: "PRO_REQUIRED" }, 403);

  const body = await c.req.json();
  const botToken = String(body.botToken || "").trim();

  // 传空字符串视为解绑
  if (!botToken) {
    await c.env.DB.prepare("UPDATE groups SET custom_bot_token = '', custom_bot_username = '', updated_at = ? WHERE group_id = ?")
      .bind(Date.now(), groupId).run();
    return c.json({ ok: true, username: "" });
  }

  // 1. 校验 Token 有效性
  const me = await tgApi(botToken, "getMe", {});
  if (!me.ok || !me.result?.username) {
    return c.json({ ok: false, error: "INVALID_BOT_TOKEN" }, 400);
  }

  // 2. 自动为该自有 Bot 注册专属 Webhook
  const webhookUrl = new URL(c.req.url).origin + "/webhook/custom/" + groupId;
  const wh = await tgApi(botToken, "setWebhook", {
    url: webhookUrl,
    secret_token: c.env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ["message", "pre_checkout_query"],
  });
  if (!wh.ok) {
    return c.json({ ok: false, error: wh.description || "SET_WEBHOOK_FAILED" }, 400);
  }

  // 3. 保存到数据库
  await c.env.DB.prepare("UPDATE groups SET custom_bot_token = ?, custom_bot_username = ?, updated_at = ? WHERE group_id = ?")
    .bind(botToken, me.result.username, Date.now(), groupId).run();

  return c.json({ ok: true, username: me.result.username });
});

// Pro 自有 Bot 专属 Webhook（处理 Stars 支付确认与自动发一次性进群链接）
app.post("/webhook/custom/:groupId", async (c) => {
  if (c.req.header("X-Telegram-Bot-Api-Secret-Token") !== c.env.TELEGRAM_WEBHOOK_SECRET) {
    return c.text("Forbidden", 403);
  }
  const groupId = Number(c.req.param("groupId"));
  const grp = await c.env.DB.prepare("SELECT custom_bot_token FROM groups WHERE group_id = ?").bind(groupId).first<any>();
  if (!grp?.custom_bot_token) return c.json({ ok: false }, 404);

  const token = grp.custom_bot_token;
  const update: any = await c.req.json();

  if (update.pre_checkout_query) {
    await tgApi(token, "answerPreCheckoutQuery", {
      pre_checkout_query_id: update.pre_checkout_query.id,
      ok: true,
    });
    return c.json({ ok: true });
  }

  if (update.message?.successful_payment) {
    const payload: string = update.message.successful_payment.invoice_payload || "";
    if (payload.startsWith("join:")) {
      const linkRes = await tgApi(token, "createChatInviteLink", {
        chat_id: groupId,
        member_limit: 1,
      });
      if (linkRes.ok) {
        await tgApi(token, "sendMessage", {
          chat_id: update.message.chat.id,
          text: "🎟️ *VIP 进群支付成功！*\n\n这是你专属的一次性进群链接（仅限本人使用一次）：\n" + linkRes.result.invite_link,
          parse_mode: "Markdown",
        });
      }
    }
    return c.json({ ok: true });
  }

  return c.json({ ok: true });
});


// ==================== 12. Pro 群组数据统计看板（全维度 12 项） ====================
app.get("/api/groups/:id/stats", async (c) => {
  const groupId = Number(c.req.param("id"));
  const authUser = c.get("tgUser");
  const { isAdmin: isGrpAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, authUser.id);
  if (!isGrpAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);
  const today = new Date().toISOString().slice(0, 10);

  const [
    members,
    checkinsToday,
    checkinsTotal,
    ptsSum,
    invitesSum,
    pkts,
    rfls,
    evts,
    pols,
    orders,
    codesLeft,
    bcs,
  ] = await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) as c FROM points_accounts WHERE group_id = ?").bind(groupId).first<any>(),
    c.env.DB.prepare("SELECT COUNT(*) as c FROM checkins WHERE group_id = ? AND checkin_date = ?").bind(groupId, today).first<any>(),
    c.env.DB.prepare("SELECT COUNT(*) as c FROM checkins WHERE group_id = ?").bind(groupId).first<any>(),
    c.env.DB.prepare("SELECT COALESCE(SUM(total_earned), 0) as earned, COALESCE(SUM(balance), 0) as bal FROM points_accounts WHERE group_id = ?").bind(groupId).first<any>(),
    c.env.DB.prepare("SELECT COALESCE(SUM(join_count), 0) as s FROM invite_links WHERE group_id = ?").bind(groupId).first<any>(),
    c.env.DB.prepare("SELECT COUNT(*) as c FROM red_packets WHERE group_id = ?").bind(groupId).first<any>(),
    c.env.DB.prepare("SELECT COUNT(*) as c FROM raffles WHERE group_id = ?").bind(groupId).first<any>(),
    c.env.DB.prepare("SELECT COUNT(*) as c FROM events WHERE group_id = ?").bind(groupId).first<any>(),
    c.env.DB.prepare("SELECT COUNT(*) as c FROM polls WHERE group_id = ?").bind(groupId).first<any>(),
    c.env.DB.prepare("SELECT COUNT(*) as c, COALESCE(SUM(cost_points), 0) as spent FROM store_redemptions WHERE group_id = ?").bind(groupId).first<any>(),
    c.env.DB.prepare("SELECT COUNT(*) as c FROM store_codes WHERE group_id = ? AND used_by = 0").bind(groupId).first<any>(),
    c.env.DB.prepare("SELECT COUNT(*) as c FROM group_broadcasts WHERE group_id = ? AND enabled = 1").bind(groupId).first<any>(),
  ]);

  return c.json({
    ok: true,
    stats: {
      activeMembers: members?.c || 0,
      checkinsToday: checkinsToday?.c || 0,
      checkinsTotal: checkinsTotal?.c || 0,
      totalInvites: invitesSum?.s || 0,
      redPackets: pkts?.c || 0,
      raffles: rfls?.c || 0,
      events: evts?.c || 0,
      polls: pols?.c || 0,
      totalPointsIssued: ptsSum?.earned || 0,
      totalPointsSpent: orders?.spent || 0,
      totalRedemptions: orders?.c || 0,
      remainingCodes: codesLeft?.c || 0,
      activeBroadcasts: bcs?.c || 0,
      spamBlocked: (await c.env.DB.prepare("SELECT COUNT(*) as c FROM spam_logs WHERE group_id = ?").bind(groupId).first<any>())?.c || 0,
    },
    recentWinners: (await c.env.DB.prepare(`
      SELECT rw.id, rw.is_claimed, rw.telegram_id, u.first_name, rp.prize_name, rw.claim_code, r.title as raffle_title
      FROM raffle_entries rw
      JOIN raffles r ON rw.raffle_id = r.id
      LEFT JOIN raffle_prizes rp ON rw.prize_id = rp.id
      LEFT JOIN users u ON rw.telegram_id = u.telegram_id
      WHERE r.group_id = ? AND rw.claim_code IS NOT NULL
      ORDER BY rw.rowid DESC LIMIT 15
    `).bind(groupId).all()).results || [],
  });
});


app.get("/api/groups/:id/export/winners", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const authUser = c.get("tgUser");
  const { isAdmin: isGrpAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, authUser.id);
  if (!isGrpAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);
  const grp = await c.env.DB.prepare("SELECT plan FROM groups WHERE group_id = ?").bind(groupId).first<any>();
  if (grp?.plan !== "PRO") return c.json({ ok: false, error: "PRO_REQUIRED" }, 403);

  const rows = await c.env.DB.prepare(`
    SELECT r.title as raffle_title, rw.telegram_id, u.first_name, rp.prize_name, rw.claim_code
    FROM raffle_entries rw
    JOIN raffles r ON rw.raffle_id = r.id
    LEFT JOIN raffle_prizes rp ON rw.prize_id = rp.id
    LEFT JOIN users u ON rw.telegram_id = u.telegram_id
    WHERE r.group_id = ? AND rw.claim_code IS NOT NULL
    ORDER BY rw.rowid DESC
  `).bind(groupId).all<any>();

  const csv = [
    "raffle_title,telegram_id,name,prize_name,claim_code",
    ...(rows.results || []).map((r) =>
      `"${(r.raffle_title || "").replace(/"/g, "")}",${r.telegram_id},"${(r.first_name || "").replace(/"/g, "")}","${(r.prize_name || "").replace(/"/g, "")}",${r.claim_code}`
    ),
  ].join("\n");

  const form = new FormData();
  form.append("chat_id", String(user.id));
  form.append("caption", "🏆 抽奖中奖名单与核销码（CSV）");
  form.append("document", new Blob(["\uFEFF" + csv], { type: "text/csv" }), "winners_" + groupId + ".csv");
  await fetch(`https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
  return c.json({ ok: true, sentToDm: true });
});


app.get("/api/groups/:id/export/events", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const authUser = c.get("tgUser");
  const { isAdmin: isGrpAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, authUser.id);
  if (!isGrpAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);
  const grp = await c.env.DB.prepare("SELECT plan FROM groups WHERE group_id = ?").bind(groupId).first<any>();
  if (grp?.plan !== "PRO") return c.json({ ok: false, error: "PRO_REQUIRED" }, 403);

  const rows = await c.env.DB.prepare(`
    SELECT e.title as event_title, em.telegram_id, u.first_name, em.status, em.created_at
    FROM event_members em
    JOIN events e ON em.event_id = e.id
    LEFT JOIN users u ON em.telegram_id = u.telegram_id
    WHERE e.group_id = ?
    ORDER BY em.created_at DESC
  `).bind(groupId).all<any>();

  const csv = [
    "event_title,telegram_id,name,status,joined_at",
    ...(rows.results || []).map((r) =>
      `"${(r.event_title || "").replace(/"/g, "")}",${r.telegram_id},"${(r.first_name || "").replace(/"/g, "")}",${r.status},${new Date(r.created_at).toISOString()}`
    ),
  ].join("\n");

  const form = new FormData();
  form.append("chat_id", String(user.id));
  form.append("caption", "📅 群组活动报名与候补名单（CSV）");
  form.append("document", new Blob(["\uFEFF" + csv], { type: "text/csv" }), "events_" + groupId + ".csv");
  await fetch(`https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
  return c.json({ ok: true, sentToDm: true });
});


// ==================== 13. 中奖核销 & 活动到场防鸽签到 ====================
app.post("/api/groups/:id/winners/:wid/claim", async (c) => {
  const user = c.get("tgUser");
  const groupId = Number(c.req.param("id"));
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, groupId, user.id);
  if (!isAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);
  await c.env.DB.prepare("UPDATE raffle_entries SET is_claimed = 1 WHERE id = ? AND group_id = ?").bind(c.req.param("wid"), groupId).run();
  return c.json({ ok: true });
});

app.post("/api/events/:id/members/:uid/checkin", async (c) => {
  const user = c.get("tgUser");
  const eventId = c.req.param("id");
  const targetUid = Number(c.req.param("uid"));
  const evt = await c.env.DB.prepare("SELECT group_id FROM events WHERE id = ?").bind(eventId).first<any>();
  if (!evt) return c.json({ ok: false, error: "EVENT_NOT_FOUND" }, 404);
  const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, evt.group_id, user.id);
  if (!isAdmin) return c.json({ ok: false, error: "ADMIN_REQUIRED" }, 403);
  await c.env.DB.prepare("UPDATE event_members SET checked_in = CASE WHEN checked_in = 1 THEN 0 ELSE 1 END WHERE event_id = ? AND telegram_id = ?")
    .bind(eventId, targetUid).run();
  return c.json({ ok: true });
});

// ==================== 4. Webhook & Cron ====================
// 查询本群 Telegram 原生 Stars Giveaway 记录
app.get("/api/groups/:id/native-giveaways", async (c) => {
  const groupId = Number(c.req.param("id"));
  const rows = await c.env.DB.prepare(
    "SELECT * FROM native_giveaways WHERE group_id = ? ORDER BY created_at DESC LIMIT 20"
  ).bind(groupId).all<any>();
  const stats = await c.env.DB.prepare(
    "SELECT COUNT(*) as total_count, COALESCE(SUM(prize_star_count), 0) as total_stars FROM native_giveaways WHERE group_id = ?"
  ).bind(groupId).first<any>();
  return c.json({ ok: true, items: rows.results || [], stats: stats || { total_count: 0, total_stars: 0 } });
});

// 小程序内置意见反馈 -> 自动私聊转发给开发者
app.post("/api/feedback", async (c) => {
  const user = c.get("tgUser");
  const body = await c.req.json();
  const text = String(body.text || "").trim();
  if (!text) return c.json({ ok: false, error: "EMPTY_TEXT" }, 400);

  const groupId = body.groupId || "未选择群组";
  const groupTitle = body.groupTitle || "";
  const who = user?.username ? `@${user.username}` : (user?.first_name || "Unknown");
  const msg = `📩 收到 GroupPilot 新反馈\n👤 用户：${who} (ID: ${user?.id || "N/A"})\n👥 群组：${groupTitle} (${groupId})\n💬 内容：\n${text}`;

  const res = await tgApi(c.env.TELEGRAM_BOT_TOKEN, "sendMessage", {
    chat_id: 7162563887,
    text: msg,
  });
  if (!res.ok) return c.json({ ok: false, error: res.description || "SEND_FAILED" }, 500);
  return c.json({ ok: true });
});

app.post('/webhook', async (c) => {
  if (c.req.header('X-Telegram-Bot-Api-Secret-Token') !== c.env.TELEGRAM_WEBHOOK_SECRET) {
    return c.text('Forbidden', 403);
  }
  const update = await c.req.json();

  // 处理入群人机验证按钮点击
  if (update.callback_query?.data?.startsWith("verify:")) {
    const cq = update.callback_query;
    const parts = cq.data.split(":");
    const targetChatId = Number(parts[1]);
    const targetUserId = Number(parts[2]);

    if (cq.from?.id !== targetUserId) {
      await tgApi(c.env.TELEGRAM_BOT_TOKEN, "answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "⚠️ 这不是你的验证按钮",
        show_alert: true,
      }).catch(() => {});
      return c.json({ ok: true });
    }

    // 恢复正常发言权限
    await tgApi(c.env.TELEGRAM_BOT_TOKEN, "restrictChatMember", {
      chat_id: targetChatId,
      user_id: targetUserId,
      permissions: {
        can_send_messages: true,
        can_send_audios: true,
        can_send_documents: true,
        can_send_photos: true,
        can_send_videos: true,
        can_send_video_notes: true,
        can_send_voice_notes: true,
        can_send_polls: true,
        can_send_other_messages: true,
        can_add_web_page_previews: true,
      },
    }).catch(() => {});

    // 删掉验证消息，保持零刷屏
    if (cq.message?.message_id) {
      await tgApi(c.env.TELEGRAM_BOT_TOKEN, "deleteMessage", {
        chat_id: targetChatId,
        message_id: cq.message.message_id,
      }).catch(() => {});
    }

    await c.env.DB.prepare(
      "DELETE FROM pending_verifications WHERE group_id = ? AND telegram_id = ?"
    ).bind(targetChatId, targetUserId).run().catch(() => {});

    await tgApi(c.env.TELEGRAM_BOT_TOKEN, "answerCallbackQuery", {
      callback_query_id: cq.id,
      text: "✅ 验证通过，欢迎入群！",
    }).catch(() => {});

    return c.json({ ok: true });
  }
  const now = Date.now();

  if (update.my_chat_member) {
    const chat = update.my_chat_member.chat;
    const newStatus = update.my_chat_member.new_chat_member?.status;
    if (['group', 'supergroup'].includes(chat.type)) {
      const active = ['member', 'administrator'].includes(newStatus) ? 1 : 0;
      await c.env.DB.prepare(`
        INSERT INTO groups (group_id, title, bot_active, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(group_id) DO UPDATE SET title = excluded.title, bot_active = excluded.bot_active, updated_at = excluded.updated_at
      `).bind(chat.id, chat.title || 'Unnamed Group', active, now, now).run();
    }
  }

  // 监听 Telegram 原生 Stars Giveaway 创建
  if (update.message?.giveaway) {
    const gw = update.message.giveaway;
    const chatId = update.message.chat.id;
    const msgId = update.message.message_id;
    const stars = Number(gw.prize_star_count || 0);
    const winners = Number(gw.winner_count || 0);
    const selDate = Number(gw.winners_selection_date || 0) * 1000;

    await c.env.DB.prepare(
      `INSERT INTO native_giveaways (id, group_id, message_id, prize_star_count, winner_count, winners_selection_date, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`
    ).bind(crypto.randomUUID(), chatId, msgId, stars, winners, selDate, now).run();

    if (stars > 0) {
      await tgApi(c.env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
        chat_id: chatId,
        text: `🔥 群主已开启 Telegram 官方原生抽奖！\n⭐ 总奖池：${stars} Stars\n🎁 中奖名额：${winners} 人\n请点击上方官方抽奖卡片参与，开奖后 GroupPilot 将自动播报战报！`,
      }).catch(() => {});
    }
  }

  // 监听 Telegram 原生 Stars Giveaway 官方开奖结果
  if (update.message?.giveaway_winners) {
    const gw = update.message.giveaway_winners;
    const chatId = update.message.chat.id;
    const stars = Number(gw.prize_star_count || 0);
    const winnerCount = Number(gw.winner_count || 0);
    const winnersList = (gw.winners || []).map((w: any) => ({
      id: w.id,
      name: w.username ? `@${w.username}` : (w.first_name || String(w.id)),
    }));

    const existing = await c.env.DB.prepare(
      "SELECT id FROM native_giveaways WHERE group_id = ? AND status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1"
    ).bind(chatId).first<any>();

    if (existing) {
      await c.env.DB.prepare(
        "UPDATE native_giveaways SET status = 'COMPLETED', winners_json = ?, completed_at = ? WHERE id = ?"
      ).bind(JSON.stringify(winnersList), now, existing.id).run();
    } else {
      await c.env.DB.prepare(
        `INSERT INTO native_giveaways (id, group_id, message_id, prize_star_count, winner_count, status, winners_json, created_at, completed_at)
         VALUES (?, ?, ?, ?, ?, 'COMPLETED', ?, ?, ?)`
      ).bind(crypto.randomUUID(), chatId, gw.giveaway_message_id || null, stars, winnerCount, JSON.stringify(winnersList), now, now).run();
    }

    if (winnersList.length > 0) {
      const namesStr = winnersList.map((w: any) => w.name).join('、');
      await tgApi(c.env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
        chat_id: chatId,
        text: `🎉 官方原生抽奖已开奖！\n⭐ 奖池：${stars > 0 ? stars + ' Stars' : 'Telegram 官方奖品'}\n🏆 恭喜中奖者：${namesStr}\n真实 Stars 已由 Telegram 官方直接发放至账户！`,
      }).catch(() => {});
    }
  }

  
    // 0. 入群审批拦截（若群开启了入群审批，直接拒绝）
  if (update.chat_join_request?.from?.id && update.chat_join_request?.chat?.id) {
    const chatId = update.chat_join_request.chat.id;
    const u = update.chat_join_request.from;
    if (!u.is_bot) {
      const grp = await c.env.DB.prepare(
        "SELECT anti_spam_enabled, banned_keywords FROM groups WHERE group_id = ?"
      ).bind(chatId).first<any>();
      if (grp?.anti_spam_enabled) {
        const bannedList = getBannedList(grp);
        const identity = `${u.first_name || ""}${u.last_name || ""}${u.username || ""}`;
        const hit =
          isSpamHit(identity, bannedList) ||
          hasIllegalNameSymbol(u) ||
          Boolean(await checkUserBio(c.env.TELEGRAM_BOT_TOKEN, u.id, bannedList, false));
        if (hit) {
          await tgApi(c.env.TELEGRAM_BOT_TOKEN, "declineChatJoinRequest", {
            chat_id: chatId,
            user_id: u.id,
          }).catch(() => {});
          return c.json({ ok: true });
        }
      }
    }
  }

  // 1. 入群状态变更拦截
  if (update.chat_member?.new_chat_member?.user && update.chat_member?.chat?.id) {
    const chatId = update.chat_member.chat.id;
    const u = update.chat_member.new_chat_member.user;
    const status = update.chat_member.new_chat_member.status;
    if (!u.is_bot) {
      if (["creator", "administrator", "member", "restricted"].includes(status)) {
        const role = ["creator", "administrator"].includes(status) ? "admin" : "member";
        await upsertGroupMember(c.env.DB, chatId, u.id, role, role === "member");
        const oldStatus = update.chat_member.old_chat_member?.status;
        if (role === "member" && ["left", "kicked"].includes(oldStatus)) {
          const grpCfg = await c.env.DB.prepare(
            "SELECT anti_spam_enabled, banned_keywords FROM groups WHERE group_id = ?"
          ).bind(chatId).first<any>();
          if (grpCfg?.anti_spam_enabled) {
            const bannedList = getBannedList(grpCfg);
            const nameStr = `${u.first_name || ""} ${u.last_name || ""} ${u.username || ""}`.trim();
            if (isSpamHit(nameStr, bannedList)) {
              await punishUser(c.env.TELEGRAM_BOT_TOKEN, chatId, u.id, "hard");
              await logSpam(c.env.DB, chatId, u.id, "join_keyword");
              return c.json({ ok: true });
            }
            if (hasIllegalNameSymbol(u)) {
              await punishUser(c.env.TELEGRAM_BOT_TOKEN, chatId, u.id, "symbol");
              await logSpam(c.env.DB, chatId, u.id, "join_name_rule");
              return c.json({ ok: true });
            }
            if (await checkUserBio(c.env.TELEGRAM_BOT_TOKEN, u.id, bannedList, false)) {
              await punishUser(c.env.TELEGRAM_BOT_TOKEN, chatId, u.id, "hard");
              await logSpam(c.env.DB, chatId, u.id, "join_bio");
              return c.json({ ok: true });
            }
          }
          await startJoinVerification(c.env.DB, c.env.TELEGRAM_BOT_TOKEN, chatId, u);
        }
      } else if (["left", "kicked"].includes(status)) {
        await removeGroupMember(c.env.DB, chatId, u.id);
      }
    }
    if ((status === "member" || status === "restricted") && !u.is_bot) {
      const grp = await c.env.DB.prepare(
        "SELECT anti_spam_enabled, banned_keywords FROM groups WHERE group_id = ?"
      ).bind(chatId).first<any>();
      if (grp?.anti_spam_enabled) {
        const bannedList = getBannedList(grp);
        const identity = `${u.first_name || ""}${u.last_name || ""}${u.username || ""}`;
        let punishReason: "hard" | "symbol" | null = null;
        if (isSpamHit(identity, bannedList)) {
          punishReason = "hard";
        } else if (await checkUserBio(c.env.TELEGRAM_BOT_TOKEN, u.id, bannedList, false)) {
          punishReason = "hard";
        } else if (hasIllegalNameSymbol(u)) {
          punishReason = "symbol";
        }
        if (punishReason) {
          await punishUser(c.env.TELEGRAM_BOT_TOKEN, chatId, u.id, punishReason);
          await logSpam(c.env.DB, chatId, u.id, punishReason);
          return c.json({ ok: true });
        }
      }
    }
  }

  // 2. 发言复查（正文防外链 + 违禁词 + 改名/改 Bio 复查）
  const activeMsg = update.message || update.edited_message;
  if (activeMsg && activeMsg.chat?.id && activeMsg.from?.id && !activeMsg.from.is_bot && !activeMsg.new_chat_members) {
    const chatId = activeMsg.chat.id;
    const sender = activeMsg.from;
    const { isAdmin } = await checkGroupMembership(c.env.TELEGRAM_BOT_TOKEN, chatId, sender.id).catch(() => ({ isAdmin: false }));
    await upsertGroupMember(c.env.DB, chatId, sender.id, isAdmin ? "admin" : "member");
    if (!isAdmin) {
      const grp = await c.env.DB.prepare(
        "SELECT anti_spam_enabled, ban_links, banned_keywords FROM groups WHERE group_id = ?"
      ).bind(chatId).first<any>();

      if (grp?.anti_spam_enabled) {
        const bannedList = getBannedList(grp);
        const msgBody = `${activeMsg.text || ""} ${activeMsg.caption || ""}`.trim();
        const combined = `${msgBody}${sender.first_name || ""}${sender.last_name || ""}${sender.username || ""}`;

        let punishReason: "hard" | "symbol" | null = null;
        let logReason = "";

        if (isSpamHit(combined, bannedList)) {
          punishReason = "hard";
          logReason = "keyword";
        } else if (await checkUserBio(c.env.TELEGRAM_BOT_TOKEN, sender.id, bannedList, true)) {
          punishReason = "hard";
          logReason = "bio";
        } else if (hasIllegalNameSymbol(sender)) {
          punishReason = "symbol";
          logReason = "symbol";
        }

        if (punishReason) {
          await punishUser(c.env.TELEGRAM_BOT_TOKEN, chatId, sender.id, punishReason);
          if (activeMsg.message_id) {
            await tgApi(c.env.TELEGRAM_BOT_TOKEN, "deleteMessage", {
              chat_id: chatId,
              message_id: activeMsg.message_id,
            }).catch(() => {});
          }
          await logSpam(c.env.DB, chatId, sender.id, logReason);
          return c.json({ ok: true });
        }

        // 正文外链、t.me 与 @广告 拦截（仅删帖并记日志，避免误封正常群友）
        if (grp.ban_links && msgBody) {
          const lowerBody = msgBody.toLowerCase();
          const isWhitelisted = BIO_WHITELIST_DOMAINS.some((d) => lowerBody.includes(d));
          const hasEntityLink = (activeMsg.entities || activeMsg.caption_entities || []).some((e: any) =>
            ["url", "text_link", "mention"].includes(e.type)
          );
          if (!isWhitelisted && (BIO_LINK_REGEX.test(msgBody) || hasEntityLink)) {
            if (activeMsg.message_id) {
              await tgApi(c.env.TELEGRAM_BOT_TOKEN, "deleteMessage", {
                chat_id: chatId,
                message_id: activeMsg.message_id,
              }).catch(() => {});
            }
            await logSpam(c.env.DB, chatId, sender.id, "msg_link");
            return c.json({ ok: true });
          }
        }
      }
    }
  }

  // 3. 系统入群消息兜底 + 清理进群提示
  if (update.message?.new_chat_members) {
    const chatId = update.message.chat.id;
    const grp = await c.env.DB.prepare(`SELECT welcome_enabled, welcome_text, anti_spam_enabled, banned_keywords FROM groups WHERE group_id = ?`).bind(chatId).first<any>();
    const bannedList = getBannedList(grp);
    const validMembers: any[] = [];
    let bannedAny = false;

    for (const m of update.message.new_chat_members) {
      if (m.is_bot) {
        validMembers.push(m);
        continue;
      }
      let punishReason: "hard" | "symbol" | null = null;
      if (grp?.anti_spam_enabled) {
        const identity = `${m.first_name || ""}${m.last_name || ""}${m.username || ""}`;
        if (isSpamHit(identity, bannedList)) {
          punishReason = "hard";
        } else if (await checkUserBio(c.env.TELEGRAM_BOT_TOKEN, m.id, bannedList, false)) {
          punishReason = "hard";
        } else if (hasIllegalNameSymbol(m)) {
          punishReason = "symbol";
        }
      }
      if (punishReason && m.id) {
        bannedAny = true;
        await punishUser(c.env.TELEGRAM_BOT_TOKEN, chatId, m.id, punishReason);
        await logSpam(c.env.DB, chatId, m.id, punishReason);
      } else {
        validMembers.push(m);
      }
    }

    if (bannedAny && update.message?.message_id) {
      await tgApi(c.env.TELEGRAM_BOT_TOKEN, "deleteMessage", {
        chat_id: chatId,
        message_id: update.message.message_id,
      }).catch(() => {});
    }

    for (const vm of validMembers) {
      if (vm?.id && !vm.is_bot) {
        await upsertGroupMember(c.env.DB, chatId, vm.id, "member", true);
        const grpCfgNm = await c.env.DB.prepare(
          "SELECT anti_spam_enabled, banned_keywords FROM groups WHERE group_id = ?"
        ).bind(chatId).first<any>();
        if (grpCfgNm?.anti_spam_enabled) {
          const bannedListNm = getBannedList(grpCfgNm);
          const nameStrNm = `${vm.first_name || ""} ${vm.last_name || ""} ${vm.username || ""}`.trim();
          if (isSpamHit(nameStrNm, bannedListNm)) {
            await punishUser(c.env.TELEGRAM_BOT_TOKEN, chatId, vm.id, "hard");
            await logSpam(c.env.DB, chatId, vm.id, "join_keyword");
            continue;
          }
          if (hasIllegalNameSymbol(vm)) {
            await punishUser(c.env.TELEGRAM_BOT_TOKEN, chatId, vm.id, "symbol");
            await logSpam(c.env.DB, chatId, vm.id, "join_name_rule");
            continue;
          }
          if (await checkUserBio(c.env.TELEGRAM_BOT_TOKEN, vm.id, bannedListNm, false)) {
            await punishUser(c.env.TELEGRAM_BOT_TOKEN, chatId, vm.id, "hard");
            await logSpam(c.env.DB, chatId, vm.id, "join_bio");
            continue;
          }
        }
        await startJoinVerification(c.env.DB, c.env.TELEGRAM_BOT_TOKEN, chatId, vm);
      }
    }

    if (grp?.welcome_enabled && grp.welcome_text && validMembers.length > 0) {
      const names = validMembers.map((m: any) => m.first_name).filter(Boolean).join(', ');
      if (names) {
        await tgApi(c.env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
          chat_id: chatId,
          text: grp.welcome_text.replace('{name}', names),
        });
      }
    }
  }
  return c.json({ ok: true });
});

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledEvent, env: Bindings) {
    const now = Date.now();
    const dueRaffles = await env.DB.prepare(
      `SELECT id FROM raffles WHERE status = 'OPEN' AND trigger_type = 'TIME' AND draw_at <= ? LIMIT 20`
    ).bind(now).all<{ id: string }>();

    for (const r of dueRaffles.results || []) {
      await runRaffleDraw(env.DB, env.TELEGRAM_BOT_TOKEN, r.id);
    }

    await env.DB.prepare(
      `UPDATE red_packets SET status = 'EXPIRED' WHERE status = 'ACTIVE' AND expires_at <= ?`
    ).bind(now).run();

    const dueBroadcasts = await env.DB.prepare(
      `SELECT id, group_id, content, interval_hours, last_sent_at, last_message_id
       FROM group_broadcasts
       WHERE enabled = 1
         AND (COALESCE(last_sent_at, 0) + COALESCE(interval_hours, 1) * 60000) <= ?
       LIMIT 20`
    ).bind(now).all<{
      id: string;
      group_id: number | string;
      content: string;
      interval_hours: number;
      last_sent_at: number | null;
      last_message_id: number | null;
    }>();

    for (const b of dueBroadcasts.results || []) {
      if (b.last_message_id) {
        try {
          await tgApi(env.TELEGRAM_BOT_TOKEN, "deleteMessage", {
            chat_id: b.group_id,
            message_id: b.last_message_id,
          });
        } catch (err) {
          console.error("delete old broadcast failed:", b.id, err);
        }
      }

      const sent = await tgApi(env.TELEGRAM_BOT_TOKEN, "sendMessage", {
        chat_id: b.group_id,
        text: "📢 " + b.content,
      });
      const nextMsgId = sent?.result?.message_id ?? null;

      await env.DB.prepare(
        `UPDATE group_broadcasts
         SET last_sent_at = ?, last_message_id = ?
         WHERE id = ?`
      ).bind(now, nextMsgId, b.id).run();
    }

    // 清理超时未点击验证的新人（软踢出 + 删除验证消息）
    const expiredVerifies = await env.DB.prepare(
      "SELECT group_id, telegram_id, message_id FROM pending_verifications WHERE expires_at <= ? LIMIT 20"
    ).bind(now).all<any>();

    for (const pv of expiredVerifies.results || []) {
      await punishUser(env.TELEGRAM_BOT_TOKEN, pv.group_id, pv.telegram_id, "symbol");
      if (pv.message_id) {
        await tgApi(env.TELEGRAM_BOT_TOKEN, "deleteMessage", {
          chat_id: pv.group_id,
          message_id: pv.message_id,
        }).catch(() => {});
      }
      await logSpam(env.DB, pv.group_id, pv.telegram_id, "verify_timeout");
      await removeGroupMember(env.DB, pv.group_id, pv.telegram_id);
      await env.DB.prepare(
        "DELETE FROM pending_verifications WHERE group_id = ? AND telegram_id = ?"
      ).bind(pv.group_id, pv.telegram_id).run().catch(() => {});
    }

    // 延迟二次复查新人 Bio（专治进群后偷偷改 Bio 挂链接的潜水号：进群 10 分钟 + 1 小时各查一次）
    const dueBioChecks = await env.DB.prepare(`
      SELECT gm.group_id, gm.telegram_id, gm.bio_recheck_stage, g.banned_keywords, g.anti_spam_enabled
      FROM group_members gm
      JOIN groups g ON gm.group_id = g.group_id
      WHERE gm.next_bio_check_at > 0
        AND gm.next_bio_check_at <= ?
        AND gm.role = 'member'
        AND g.anti_spam_enabled = 1
      LIMIT 15
    `).bind(now).all<any>();

    for (const row of dueBioChecks.results || []) {
      const bannedList = getBannedList(row);
      const hit = await checkUserBio(env.TELEGRAM_BOT_TOKEN, row.telegram_id, bannedList, false);
      if (hit) {
        await punishUser(env.TELEGRAM_BOT_TOKEN, row.group_id, row.telegram_id, "hard");
        await logSpam(env.DB, row.group_id, row.telegram_id, "delayed_" + hit);
        await removeGroupMember(env.DB, row.group_id, row.telegram_id);
      } else if (row.bio_recheck_stage === 1) {
        // 第 1 次（10分钟）通过，安排 50 分钟后（即进群满 1 小时）做第 2 次复查
        await env.DB.prepare(
          "UPDATE group_members SET bio_recheck_stage = 2, next_bio_check_at = ? WHERE group_id = ? AND telegram_id = ?"
        ).bind(now + 50 * 60 * 1000, row.group_id, row.telegram_id).run().catch(() => {});
      } else {
        // 两次复查均安全，关闭后续检查
        await env.DB.prepare(
          "UPDATE group_members SET bio_recheck_stage = 3, next_bio_check_at = 0 WHERE group_id = ? AND telegram_id = ?"
        ).bind(row.group_id, row.telegram_id).run().catch(() => {});
      }
    }
  },
};
