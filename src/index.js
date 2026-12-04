require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Client, MessageAttachment } = require('discord.js-selfbot-v13');
const { writeReport } = require('./report');
const { createCaptchaSolver } = require('./captcha');

// ---------- config ----------
function normalizeTotpSecret(raw) {
  let s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  const fromUri = s.match(/(?:^|[?&])secret=([^&\s]+)/i);
  if (fromUri) s = decodeURIComponent(fromUri[1]);
  s = s.replace(/[\s-]+/g, '').replace(/=+$/g, '').toUpperCase();
  return s || '';
}

function base32ToBuffer(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret) {
    const val = alphabet.indexOf(c);
    if (val === -1) {
      throw new Error('DISCORD_TOTP_KEY is not valid Base32 (A–Z and 2–7 only).');
    }
    bits += val.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  if (!bytes.length) throw new Error('DISCORD_TOTP_KEY is empty after decoding.');
  return Buffer.from(bytes);
}

function generateTotp(secret, epochMs = Date.now()) {
  const key = base32ToBuffer(secret);
  const counter = Buffer.alloc(8);
  counter.writeUInt32BE(Math.floor(epochMs / 1000 / 30), 4);
  const hmac = crypto.createHmac('sha1', key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(bin % 1_000_000).padStart(6, '0');
}

function parseRoleIds(...values) {
  return [...new Set(
    values
      .flatMap((v) => String(v || '').split(','))
      .map((s) => s.trim())
      .filter(Boolean),
  )];
}

function parseDelaySeconds(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

const minDelaySec = parseDelaySeconds(process.env.DELAY_MIN_SECONDS, 10);
const maxDelaySec = parseDelaySeconds(process.env.DELAY_MAX_SECONDS, 30);

const cfg = {
  token: (process.env.DISCORD_TOKEN || '').trim() || null,
  email: process.env.DISCORD_EMAIL?.trim(),
  password: process.env.DISCORD_PASSWORD,
  totpKey: normalizeTotpSecret(process.env.DISCORD_TOTP_KEY || process.env.TOTP_KEY) || null,
  guildId: process.env.GUILD_ID?.trim(),
  ownerId: process.env.BOT_OWNER_ID?.trim() || process.env.OWNER_ID?.trim(),
  optInRoleIds: parseRoleIds(process.env.OPTIN_ROLE_IDS, process.env.OPTIN_ROLE_ID),
  blockedRoleIds: parseRoleIds(process.env.BLOCKED_ROLE_IDS, process.env.BLOCKED_ROLE_ID),
  priorityRoleIds: parseRoleIds(process.env.PRIORITY_ROLE_IDS, process.env.PRIORITY_ROLE_ID),
  delayMinMs: Math.min(minDelaySec, maxDelaySec) * 1000,
  delayMaxMs: Math.max(minDelaySec, maxDelaySec) * 1000,
  messageFile: path.resolve(__dirname, '..', process.env.MESSAGE_FILE || 'message.txt'),
  tokenFile: path.resolve(__dirname, '..', process.env.TOKEN_FILE || '.token'),
  captchaKey: (process.env.CAPTCHA_API_KEY || process.env.CAPTCHA_KEY || '').trim() || null,
  captchaProvider: (process.env.CAPTCHA_PROVIDER || '2captcha').trim() || '2captcha',
  captchaTimeoutMs: parseDelaySeconds(process.env.CAPTCHA_TIMEOUT_SECONDS, 180) * 1000,
  captchaPollMs: parseDelaySeconds(process.env.CAPTCHA_POLL_SECONDS, 5) * 1000,
};
const missing = [];
if (!cfg.token) {
  if (!cfg.email) missing.push('email (DISCORD_EMAIL)');
  if (!cfg.password) missing.push('password (DISCORD_PASSWORD)');
}
if (!cfg.guildId) missing.push('guildId (GUILD_ID)');
if (!cfg.ownerId) missing.push('ownerId (BOT_OWNER_ID)');
if (!cfg.optInRoleIds.length && !cfg.priorityRoleIds.length) missing.push('optInRoleIds (OPTIN_ROLE_ID or PRIORITY_ROLE_ID)');
if (missing.length) {
  console.error(`Missing required setting(s): ${missing.join(', ')}. Copy .env.example to .env and fill it in.`);
  process.exit(1);
}

let captchaSolver = null;
if (cfg.captchaKey) {
  try {
    captchaSolver = createCaptchaSolver({
      apiKey: cfg.captchaKey,
      provider: cfg.captchaProvider,
      timeoutMs: cfg.captchaTimeoutMs,
      pollMs: cfg.captchaPollMs,
    });
  } catch (err) {
    console.error(`[captcha] ${err.message}`);
    process.exit(1);
  }
}

const client = new Client({
  ...(cfg.totpKey ? { TOTPKey: cfg.totpKey } : {}),
  ...(captchaSolver ? { captchaSolver, captchaRetryLimit: 3 } : {}),
});

// ---------- helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();
const hasAnyRole = (member, roleIds) => roleIds.some((id) => member.roles.cache.has(id));
const randomDelayMs = (minMs, maxMs) =>
  minMs >= maxMs ? minMs : Math.floor(minMs + Math.random() * (maxMs - minMs + 1));

function loadTemplates(filePath) {
  return fs.readFileSync(filePath, 'utf8')
    .split(/^\s*---\s*$/m)
    .map((part) => part.trim())
    .filter(Boolean);
}

function render(template, member, guild) {
  return template
    .replaceAll('{user}', `<@${member.id}>`)
    .replaceAll('{username}', member.displayName)
    .replaceAll('{server}', guild.name);
}

function isCaptchaError(err) {
  return Boolean(err?.captcha_key || err?.captcha_sitekey || String(err?.message || '').toLowerCase().includes('captcha'));
}

function failReason(err) {
  if (isCaptchaError(err)) {
    const message = String(err?.message || '');
    return /^captcha solver failed/i.test(message) ? message : 'Discord requested a CAPTCHA';
  }
  switch (err?.code) {
    case 50007: return 'DMs closed / user blocked you';
    case 10013: return 'Unknown user';
    case 40003: return 'Opening DMs too fast';
    case 20026: return 'Account flagged by Discord as spammy';
    default: return err?.message || String(err);
  }
}

// ---------- token cache / auto re-login ----------
function readCachedToken() {
  try {
    return fs.readFileSync(cfg.tokenFile, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

function saveToken(token) {
  if (!token) return;
  try {
    fs.writeFileSync(cfg.tokenFile, `${token.trim()}\n`, { mode: 0o600 });
  } catch (err) {
    console.error(`[auth] failed to save token to ${cfg.tokenFile}:`, err?.message || err);
  }
}

function clearCachedToken() {
  try {
    fs.unlinkSync(cfg.tokenFile);
  } catch {
    // ignore: file may not exist
  }
}

// Returns true (valid), false (definitely invalid) or null (could not check, e.g. offline).
async function validateToken(token) {
  if (!token) return false;
  try {
    const res = await fetch('https://discord.com/api/v9/users/@me', {
      headers: {
        Authorization: token,
        'User-Agent': client.options.http.headers['User-Agent'],
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) return false;
    return res.ok ? true : null;
  } catch (err) {
    console.warn(`[auth] could not validate token (${err?.message || err}); will try it anyway.`);
    return null;
  }
}

function isUnauthorized(err) {
  return err?.httpStatus === 401
    || err?.status === 401
    || err?.code === 40001
    || /^401: Unauthorized/i.test(String(err?.message || ''));
}

function isInvalidTokenError(err) {
  return isUnauthorized(err)
    || err?.code === 4004 // gateway close code TOKEN_INVALID
    || /token.*(invalid|expired)|invalid.*token/i.test(String(err?.message || ''));
}

let refreshPromise = null;
async function refreshToken(reason) {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    if (!cfg.email || !cfg.password) {
      throw new Error('Session is invalid and DISCORD_EMAIL/DISCORD_PASSWORD are not set.');
    }
    console.warn(`[auth] regenerating token (${reason})...`);
    const token = await passwordLoginToken(client, cfg.email, cfg.password, cfg.totpKey);
    if (!token) throw new Error('Discord did not return a new token.');
    saveToken(token);
    client.token = token;
    console.log('[auth] new token generated and saved.');
    return token;
  })().finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

async function withReauth(label, fn) {
  try {
    return await fn();
  } catch (err) {
    if (!isUnauthorized(err)) throw err;
    console.warn(`[auth] 401 while ${label}; regenerating token and retrying once...`);
    try {
      await refreshToken(label);
    } catch (refreshErr) {
      const fatal = new Error(`Session expired and re-login failed: ${refreshErr?.message || refreshErr}`);
      fatal.sessionExpired = true;
      fatal.cause = refreshErr;
      throw fatal;
    }
    return fn();
  }
}

// Logs the gateway in. If the token is rejected, regenerates it once and retries.
async function connectWithToken(token) {
  try {
    await client.login(token);
    return token;
  } catch (err) {
    if (!isInvalidTokenError(err)) throw err;
    console.warn(`[auth] Discord rejected the token at login (${err?.code || err?.httpStatus || err?.message}); regenerating a new one...`);
    clearCachedToken();
    // A failed login destroys the gateway manager; re-enable it before reconnecting.
    if (client.ws) client.ws.destroyed = false;
    const fresh = await refreshToken('token rejected at login');
    await client.login(fresh);
    return fresh;
  }
}

function parseDelayRange(raw) {
  const rangeMatch = String(raw).match(/^(\d+)-(\d+)$/);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    if (a < 1 || b < 1) throw new Error('Delay seconds must be >= 1.');
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error('`delay` must be a whole number >= 1 or a range like `10-30`.');
  return { min: n, max: n };
}

function parseStartArgs(args) {
  let delayMinSec = null;
  let delayMaxSec = null;
  let limit = null;
  let dryRun = false;
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    const token = raw.toLowerCase();

    if (token === 'dry' || token === 'dry_run' || token === 'dryrun' || token === '--dry-run' || token === '--dry') {
      dryRun = true;
      continue;
    }
    if (token === '--delay' || token === '--delay-seconds' || token === '-d') {
      const { min, max } = parseDelayRange(args[++i]);
      delayMinSec = min;
      delayMaxSec = max;
      continue;
    }
    if (token === '--limit' || token === '-l') {
      const next = Number(args[++i]);
      if (!Number.isInteger(next) || next < 1) throw new Error('`limit` must be a whole number >= 1.');
      limit = next;
      continue;
    }

    const eq = token.indexOf('=');
    if (eq !== -1) {
      const k = token.slice(0, eq);
      const v = token.slice(eq + 1);
      if (k === 'delay' || k === 'delay_seconds') {
        const { min, max } = parseDelayRange(v);
        delayMinSec = min;
        delayMaxSec = max;
        continue;
      }
      if (k === 'min_delay' || k === 'delay_min') {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1) throw new Error('`min_delay` must be a whole number >= 1.');
        delayMinSec = n;
        continue;
      }
      if (k === 'max_delay' || k === 'delay_max') {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1) throw new Error('`max_delay` must be a whole number >= 1.');
        delayMaxSec = n;
        continue;
      }
      if (k === 'limit') {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1) throw new Error('`limit` must be a whole number >= 1.');
        limit = n;
        continue;
      }
      if (k === 'dry' || k === 'dry_run' || k === 'dryrun') {
        if (v === 'true' || v === '1' || v === 'yes') dryRun = true;
        else if (v === 'false' || v === '0' || v === 'no') dryRun = false;
        else throw new Error('`dry_run` must be `true` or `false`.');
        continue;
      }
      throw new Error(`Unknown option: \`${raw}\``);
    }

    if (/^\d+(-\d+)?$/.test(token)) {
      positional.push(token);
      continue;
    }

    throw new Error(`Unknown argument: \`${raw}\``);
  }

  if (positional.length > 0 && delayMinSec === null && delayMaxSec === null) {
    const { min, max } = parseDelayRange(positional[0]);
    delayMinSec = min;
    delayMaxSec = max;
  }
  if (positional.length > 1 && limit === null) {
    const n = Number(positional[1]);
    if (!Number.isInteger(n) || n < 1) throw new Error('`limit` must be a whole number >= 1.');
    limit = n;
  }
  if (positional.length > 2) throw new Error('Too many positional arguments.');

  if (delayMinSec !== null && delayMaxSec === null) delayMaxSec = delayMinSec;
  if (delayMaxSec !== null && delayMinSec === null) delayMinSec = delayMaxSec;
  if (delayMinSec !== null && delayMinSec > delayMaxSec) {
    [delayMinSec, delayMaxSec] = [delayMaxSec, delayMinSec];
  }

  return { delayMinSec, delayMaxSec, limit, dryRun };
}

const HELP_TEXT = [
  '**DM Campaign Commands (owner DM only):**',
  '- `!campaign preview` — sends yourself the rendered message(s)',
  '- `!campaign start [delay] [limit] [dry_run]` — starts sending (examples: `!campaign start`, `!campaign start delay=10-30 limit=10 dry_run=true`, `!campaign start 10-30 10 dry`)',
  '- `!campaign status` — shows progress',
  '- `!campaign stop` — stops after the current message and writes the report',
].join('\n');

// ---------- campaign ----------
let campaign = null; // current run state

function makeReportAttachments(mdPath, jsonPath) {
  return [
    new MessageAttachment(fs.readFileSync(mdPath), path.basename(mdPath)),
    new MessageAttachment(fs.readFileSync(jsonPath), path.basename(jsonPath)),
  ];
}

async function sendReportMessage({ channel, owner, startedBy, reportText, mdPath, jsonPath }) {
  const fallbackUser = owner || await client.users.fetch(startedBy.split(' ')[0]).catch(() => null);
  const targets = [channel, fallbackUser].filter((t, idx, arr) => t && arr.indexOf(t) === idx);

  for (const target of targets) {
    try {
      await withReauth('sending report', () => target.send({ content: reportText, files: makeReportAttachments(mdPath, jsonPath) }));
      return;
    } catch (err) {
      console.error(`[campaign] failed to send report with attachments to ${target.id}:`, err?.message || err);
    }
  }

  // Fallback: send text-only report if file uploads fail
  for (const target of targets) {
    try {
      await withReauth('sending report', () => target.send({ content: `${reportText}\n\n_(Could not attach report files; saved locally as \`${path.basename(mdPath)}\`)_` }));
      return;
    } catch (err) {
      console.error(`[campaign] failed to send text-only report to ${target.id}:`, err?.message || err);
    }
  }
}

async function runCampaign({ guild, channel, owner, startedBy, delayMinMs, delayMaxMs, dryRun, limit }) {
  const templates = loadTemplates(cfg.messageFile);
  if (!templates.length) throw new Error(`Message file is empty: ${cfg.messageFile}`);

  if (!guild.members.me) await guild.members.fetchMe().catch(() => null);
  const members = await withReauth('fetching guild members', () => guild.members.fetch());
  const run = {
    guildId: guild.id, guildName: guild.name, startedBy, delayMinMs, delayMaxMs, dryRun,
    startedAt: new Date(), endedAt: null, endReason: 'completed',
    stats: { scanned: members.size, bots: 0, notOptedIn: 0 },
    blocked: [], targets: [], results: [], stopRequested: false,
  };
  campaign = run;

  for (const m of members.values()) {
    if (m.user.bot) { run.stats.bots++; continue; }
    const tag = m.user.tag;
    const isPriority = hasAnyRole(m, cfg.priorityRoleIds);
    const isOptIn = hasAnyRole(m, cfg.optInRoleIds);
    if (!isOptIn && !isPriority) { run.stats.notOptedIn++; continue; }
    // Remove anyone with a blocked role (blocked takes priority over opt-in and priority roles)
    if (hasAnyRole(m, cfg.blockedRoleIds)) { run.blocked.push({ id: m.id, tag }); continue; }
    run.targets.push({ id: m.id, tag, priority: isPriority, member: m });
  }
  // priority role first, keep stable order otherwise
  run.targets.sort((a, b) => Number(b.priority) - Number(a.priority));
  if (limit) run.targets = run.targets.slice(0, limit);

  console.log(`[campaign] ${run.targets.length} targets (${run.targets.filter((t) => t.priority).length} priority), ${run.blocked.length} blocked, ${templates.length} message(s), delay=${delayMinMs / 1000}-${delayMaxMs / 1000}s, dryRun=${dryRun}`);

  for (let i = 0; i < run.targets.length; i++) {
    if (run.stopRequested) { run.endReason = 'stopped by owner'; break; }
    const t = run.targets[i];
    const base = { id: t.id, tag: t.tag, priority: t.priority, time: now() };

    if (dryRun) {
      run.results.push({ ...base, status: 'dry-run' });
      continue;
    }
    const template = templates[Math.floor(Math.random() * templates.length)];
    try {
      await withReauth('sending DM', () => t.member.send({ content: render(template, t.member, guild) }));
      run.results.push({ ...base, status: 'sent' });
      console.log(`[${i + 1}/${run.targets.length}] sent -> ${t.tag}`);
    } catch (err) {
      const reason = failReason(err);
      run.results.push({ ...base, status: 'failed', reason });
      console.log(`[${i + 1}/${run.targets.length}] failed -> ${t.tag}: ${reason}`);
      if (err?.sessionExpired || isUnauthorized(err)) { run.endReason = 'session expired and token regeneration failed, stopped'; break; }
      if (isCaptchaError(err)) {
        if (!captchaSolver) console.log('[captcha] no solver configured; set CAPTCHA_API_KEY in .env to auto-solve.');
        run.endReason = 'Discord requested a CAPTCHA, stopped';
        break;
      }
      if (err?.code === 20026) { run.endReason = 'Discord flagged the account as spammy, stopped'; break; }
    }
    if (i < run.targets.length - 1 && !run.stopRequested) {
      const waitMs = randomDelayMs(delayMinMs, delayMaxMs);
      console.log(`[campaign] waiting ${(waitMs / 1000).toFixed(1)}s before next DM...`);
      await sleep(waitMs);
    }
  }

  run.endedAt = new Date();
  run.targets.forEach((t) => delete t.member);
  const { mdPath, jsonPath, summary } = writeReport(run);
  campaign = null;
  console.log(`[campaign] done. Report: ${mdPath}`);

  const reportText = [
    `**${dryRun ? 'Dry run finished' : 'Campaign finished'}**`,
    `Result: ${summary.endReason}`,
    `Duration: ${summary.duration}`,
    `Targets: ${summary.targets} (${summary.priorityTargets} priority)`,
    dryRun
      ? `Would send: ${summary.wouldSend}`
      : `Sent / Failed: ${summary.sent} / ${summary.failed} (${summary.successRate})`,
    `Blocked skipped: ${summary.blockedSkipped}`,
    `Not opted in: ${summary.notOptedIn}`,
    `Not reached: ${summary.notReached}`,
  ].join('\n');

  await sendReportMessage({ channel, owner, startedBy, reportText, mdPath, jsonPath });
}

// ---------- client events ----------
client.once('ready', async () => {
  console.log(`Logged in as ${client.user.tag} (${client.user.id})`);
  console.log(`Loaded ${cfg.optInRoleIds.length} opt-in role(s), ${cfg.priorityRoleIds.length} priority role(s), and ${cfg.blockedRoleIds.length} blocked role(s).`);
  const guild = await client.guilds.fetch(cfg.guildId).catch(() => null);
  if (!guild) {
    console.error('Account is not in GUILD_ID server.');
    return;
  }
  console.log(`Connected to ${guild.name}. Waiting for !campaign commands in DM from owner ${cfg.ownerId}.`);
});

client.on('error', (err) => {
  console.error('[client] error:', err?.message || err);
});

// Fired when Discord rejects the session while (re)connecting. Regenerate a token and try to reconnect.
client.on('invalidated', async () => {
  console.error('[auth] Discord invalidated the session; regenerating a token...');
  let token = null;
  try {
    token = await refreshToken('gateway session invalidated');
    if (client.ws) client.ws.destroyed = false;
    await client.login(token);
    console.log('[auth] gateway reconnected with the new token.');
  } catch (err) {
    // A failed login clears client.token; restore it so REST calls (campaign) keep working.
    if (token) client.token = token;
    console.error('[auth] could not reconnect the gateway (REST keeps using the refreshed token):', err?.message || err);
  }
});

client.on('messageCreate', async (message) => {
  try {
    const content = message.content?.trim();
    if (!content) return;
    const match = content.match(/^!campaign(?:\s+(.*))?$/i);
    if (!match) return;

    // Only allow the configured owner inside a DM
    if (message.author?.id !== cfg.ownerId) return;
    if (message.channel?.type !== 'DM') return;

    // If the selfbot runs on the owner's own account, restrict to self-DM (ignore DMs with friends)
    if (cfg.ownerId === client.user?.id) {
      if (!message.channel.recipient) await message.channel.fetch().catch(() => null);
      if (message.channel.recipient && message.channel.recipient.id !== cfg.ownerId) return;
    }

    const parts = (match[1] || '').trim().split(/\s+/).filter(Boolean);
    const sub = (parts[0] || 'help').toLowerCase();
    const args = parts.slice(1);

    if (sub === 'help') {
      return message.channel.send(HELP_TEXT);
    }

    if (sub === 'start') {
      if (campaign) {
        return message.channel.send('A campaign is already running. Use `!campaign status` or `!campaign stop`.');
      }
      let parsed;
      try {
        parsed = parseStartArgs(args);
      } catch (err) {
        return message.channel.send(`❌ ${err.message}\n\n${HELP_TEXT}`);
      }
      const guild = await client.guilds.fetch(cfg.guildId).catch(() => null);
      if (!guild) return message.channel.send('❌ Could not find the configured server (`GUILD_ID`).');

      await message.channel.send(`${parsed.dryRun ? 'Dry run' : 'Campaign'} starting… I'll send the report here when it ends.`);
      runCampaign({
        guild,
        channel: message.channel,
        owner: message.author,
        startedBy: `${message.author.id} (${message.author.tag})`,
        delayMinMs: parsed.delayMinSec ? parsed.delayMinSec * 1000 : cfg.delayMinMs,
        delayMaxMs: parsed.delayMaxSec ? parsed.delayMaxSec * 1000 : cfg.delayMaxMs,
        dryRun: parsed.dryRun,
        limit: parsed.limit,
      }).catch(async (err) => {
        campaign = null;
        console.error(err);
        await message.channel.send(`❌ Campaign failed: ${err.message}`).catch(() => {});
      });
      return;
    }

    if (sub === 'stop') {
      if (!campaign) return message.channel.send('Nothing is running.');
      campaign.stopRequested = true;
      return message.channel.send('Stopping after the current message. The report will follow.');
    }

    if (sub === 'status') {
      if (!campaign) return message.channel.send('Nothing is running.');
      const done = campaign.results.length;
      const total = campaign.targets.length;
      const sent = campaign.results.filter((r) => r.status === 'sent').length;
      const failed = campaign.results.filter((r) => r.status === 'failed').length;
      const avgDelayMs = (campaign.delayMinMs + campaign.delayMaxMs) / 2;
      const etaMin = Math.round(((total - done) * avgDelayMs) / 60000);
      return message.channel.send(`Progress: **${done}/${total}**. Sent ${sent}, failed ${failed}. About ${etaMin} min left.`);
    }

    if (sub === 'preview') {
      const templates = loadTemplates(cfg.messageFile);
      if (!templates.length) return message.channel.send(`Message file is empty: ${cfg.messageFile}`);
      const guild = await client.guilds.fetch(cfg.guildId).catch(() => null);
      if (!guild) return message.channel.send('❌ Could not find the configured server (`GUILD_ID`).');
      const member = await guild.members.fetch(message.author.id).catch(() => null);
      if (!member) return message.channel.send("❌ You're not in the configured server (`GUILD_ID`).");
      try {
        for (let i = 0; i < templates.length; i++) {
          const prefix = templates.length > 1 ? `**Message ${i + 1}/${templates.length}:**\n` : '';
          await message.channel.send(`${prefix}${render(templates[i], member, guild)}`);
        }
      } catch (err) {
        await message.channel.send(`Couldn't send preview: ${failReason(err)}`);
      }
      return;
    }

    return message.channel.send(`Unknown subcommand \`${sub}\`.\n\n${HELP_TEXT}`);
  } catch (err) {
    console.error(err);
    await message.channel?.send(`Error: ${err.message}`).catch(() => {});
  }
});

process.on('SIGINT', () => {
  if (campaign) {
    console.log('\nStopping… (press Ctrl+C again to force quit)');
    campaign.stopRequested = true;
    process.removeAllListeners('SIGINT');
  } else process.exit(0);
});

async function passwordLoginToken(client, email, password, totpSecret) {
  const initial = await client.api.auth.login.post({
    auth: false,
    versioned: true,
    data: { gift_code_sku_id: null, login_source: null, undelete: false, login: email, password },
  });

  if (initial?.token) return initial.token;
  if (!initial?.ticket) {
    const keys = initial && typeof initial === 'object' ? Object.keys(initial).join(', ') : String(initial);
    throw new Error(`Discord did not return a session token or 2FA ticket (response fields: ${keys || 'none'}).`);
  }

  // Secret-free diagnostics: tells us whether Discord still thinks MFA is enabled.
  const flags = ['mfa', 'totp', 'sms', 'webauthn', 'captcha', 'suspended', 'login_instance_id', 'ticket']
    .filter((key) => initial[key] !== undefined)
    .map((key) => {
      const value = initial[key];
      if (typeof value === 'boolean') return `${key}=${value}`;
      if (typeof value === 'string') return `${key}=${key === 'ticket' ? 'set' : value}`;
      return `${key}=set`;
    });
  console.warn(`[auth] Discord login response: ${flags.join(', ')}`);

  if (!totpSecret) throw new Error('TOTPKEY_MISSING');

  // Avoid submitting a code that expires while the request is in flight.
  const remainingSec = 30 - (Math.floor(Date.now() / 1000) % 30);
  if (remainingSec <= 2) await sleep((remainingSec + 1) * 1000);

  const code = generateTotp(totpSecret, Date.now());
  const totpBody = {
    gift_code_sku_id: null,
    login_source: null,
    code,
    ticket: initial.ticket,
  };
  if (initial.login_instance_id) totpBody.login_instance_id = initial.login_instance_id;

  const totp = await client.api.auth.mfa.totp.post({
    auth: false,
    versioned: true,
    data: totpBody,
  });
  if (totp?.token) return totp.token;
  throw new Error('Discord did not return a session token after 2FA.');
}

(async () => {
  try {
    if (cfg.totpKey) {
      if (/^\d{6}$/.test(cfg.totpKey)) {
        console.warn('DISCORD_TOTP_KEY looks like a 6-digit login code. Put the Base32 2FA setup key from Discord (Authenticator App → View Secret / Backup), not a code from the app.');
      }
      try {
        base32ToBuffer(cfg.totpKey);
      } catch (err) {
        console.warn(`[auth] DISCORD_TOTP_KEY is not valid Base32 (${err.message}); it is only needed if 2FA is enabled.`);
      }

      // Later REST MFA still uses this. Keep it in sync with Google Authenticator (local clock).
      client.authenticator.generate = (secret) =>
        generateTotp(normalizeTotpSecret(secret) || cfg.totpKey, Date.now());
    }
    // Try the explicit token, then a cached token, then email/password.
    const candidates = [];
    if (cfg.token) candidates.push({ source: 'DISCORD_TOKEN', token: cfg.token });
    const cached = readCachedToken();
    if (cached && cached !== cfg.token) candidates.push({ source: 'cached token', token: cached });

    let token = null;
    let source = null;
    for (const candidate of candidates) {
      const valid = await validateToken(candidate.token);
      if (valid !== false) {
        token = candidate.token;
        source = candidate.source;
        break;
      }
      console.warn(`[auth] ${candidate.source} is invalid or expired; discarding.`);
      if (candidate.source === 'cached token') clearCachedToken();
    }

    if (!token) {
      if (!cfg.email || !cfg.password) {
        throw new Error('No valid token available and DISCORD_EMAIL/DISCORD_PASSWORD are not set.');
      }
      console.log('[auth] logging in with email/password to generate a token...');
      token = await passwordLoginToken(client, cfg.email, cfg.password, cfg.totpKey);
      source = 'password login';
    }

    if (!token) {
      console.error('Login failed: Discord did not return a session token (check email/password or account verification).');
      process.exit(1);
    }

    token = await connectWithToken(token);
    saveToken(token);
    console.log(`[auth] logged in using ${source}; token cached in ${path.basename(cfg.tokenFile)}.`);
  } catch (err) {
    if (err?.message === 'TOTPKEY_MISSING' || err?.code === 'TOTPKEY_MISSING') {
      console.error('This account has 2FA enabled. Set DISCORD_TOTP_KEY in .env (your Base32 2FA secret key).');
    } else if (isCaptchaError(err) || err?.message === 'CAPTCHA_SOLVER_NOT_IMPLEMENTED') {
      console.error('Discord requested a CAPTCHA during login. Resolve verification in the official Discord client first.');
    } else if (/two-factor/i.test(err?.message || '')) {
      console.error(`Login failed: ${err.message}`);
      console.error('Discord still reports authenticator 2FA on this account (mfa=true, totp=true).');
      console.error('Disable it in Discord → User Settings → My Account → Remove 2FA (on the same account as DISCORD_EMAIL), then run again.');
      console.error('Alternatively set DISCORD_TOKEN in .env to a user token from the official Discord client.');
    } else {
      console.error('Login failed:', err?.message || err);
    }
    process.exit(1);
  }
})();
