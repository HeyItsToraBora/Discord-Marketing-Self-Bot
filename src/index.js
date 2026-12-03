require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Client, MessageAttachment } = require('discord.js-selfbot-v13');
const { writeReport } = require('./report');

// ---------- config ----------
function parseRoleIds(...values) {
  return [...new Set(
    values
      .flatMap((v) => String(v || '').split(','))
      .map((s) => s.trim())
      .filter(Boolean),
  )];
}

const cfg = {
  token: process.env.DISCORD_TOKEN?.trim(),
  guildId: process.env.GUILD_ID?.trim(),
  ownerId: process.env.BOT_OWNER_ID?.trim() || process.env.OWNER_ID?.trim(),
  optInRoleIds: parseRoleIds(process.env.OPTIN_ROLE_IDS, process.env.OPTIN_ROLE_ID),
  blockedRoleIds: parseRoleIds(process.env.BLOCKED_ROLE_IDS, process.env.BLOCKED_ROLE_ID),
  priorityRoleId: process.env.PRIORITY_ROLE_ID?.trim() || null,
  delayMs: Math.max(1, Number(process.env.DELAY_SECONDS || 30)) * 1000,
  messageFile: path.resolve(__dirname, '..', process.env.MESSAGE_FILE || 'message.txt'),
};
const missing = [];
if (!cfg.token) missing.push('token (DISCORD_TOKEN)');
if (!cfg.guildId) missing.push('guildId (GUILD_ID)');
if (!cfg.ownerId) missing.push('ownerId (BOT_OWNER_ID)');
if (!cfg.optInRoleIds.length) missing.push('optInRoleIds (OPTIN_ROLE_ID)');
if (missing.length) {
  console.error(`Missing required setting(s): ${missing.join(', ')}. Copy .env.example to .env and fill it in.`);
  process.exit(1);
}

const client = new Client();

// ---------- helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();
const hasAnyRole = (member, roleIds) => roleIds.some((id) => member.roles.cache.has(id));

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
  if (isCaptchaError(err)) return 'Discord requested a CAPTCHA';
  switch (err?.code) {
    case 50007: return 'DMs closed / user blocked you';
    case 10013: return 'Unknown user';
    case 40003: return 'Opening DMs too fast';
    case 20026: return 'Account flagged by Discord as spammy';
    default: return err?.message || String(err);
  }
}

function parseStartArgs(args) {
  let delaySec = null;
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
      const next = Number(args[++i]);
      if (!Number.isInteger(next) || next < 1) throw new Error('`delay` must be a whole number >= 1.');
      delaySec = next;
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
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1) throw new Error('`delay_seconds` must be a whole number >= 1.');
        delaySec = n;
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

    if (/^\d+$/.test(token)) {
      positional.push(Number(token));
      continue;
    }

    throw new Error(`Unknown argument: \`${raw}\``);
  }

  if (positional.length > 0 && delaySec === null) {
    if (positional[0] < 1) throw new Error('`delay_seconds` must be >= 1.');
    delaySec = positional[0];
  }
  if (positional.length > 1 && limit === null) {
    if (positional[1] < 1) throw new Error('`limit` must be >= 1.');
    limit = positional[1];
  }
  if (positional.length > 2) throw new Error('Too many positional arguments.');

  return { delaySec, limit, dryRun };
}

const HELP_TEXT = [
  '**DM Campaign Commands (owner DM only):**',
  '- `!campaign preview` — sends yourself the rendered message',
  '- `!campaign start [delay_seconds] [limit] [dry_run]` — starts sending (examples: `!campaign start`, `!campaign start delay=45 limit=10 dry_run=true`, `!campaign start 45 10 dry`)',
  '- `!campaign status` — shows progress',
  '- `!campaign stop` — stops after the current message and writes the report',
].join('\n');

// ---------- campaign ----------
let campaign = null; // current run state

async function runCampaign({ guild, channel, owner, startedBy, delayMs, dryRun, limit }) {
  const template = fs.readFileSync(cfg.messageFile, 'utf8').trim();
  if (!template) throw new Error(`Message file is empty: ${cfg.messageFile}`);

  if (!guild.me) await guild.members.fetchMe().catch(() => null);
  const members = await guild.members.fetch();
  const run = {
    guildId: guild.id, guildName: guild.name, startedBy, delayMs, dryRun,
    startedAt: new Date(), endedAt: null, endReason: 'completed',
    stats: { scanned: members.size, bots: 0, notOptedIn: 0 },
    blocked: [], targets: [], results: [], stopRequested: false,
  };
  campaign = run;

  for (const m of members.values()) {
    if (m.user.bot) { run.stats.bots++; continue; }
    const tag = m.user.tag;
    // Blocked roles take priority over opt-in roles
    if (hasAnyRole(m, cfg.blockedRoleIds)) { run.blocked.push({ id: m.id, tag }); continue; }
    if (!hasAnyRole(m, cfg.optInRoleIds)) { run.stats.notOptedIn++; continue; }
    run.targets.push({ id: m.id, tag, priority: !!(cfg.priorityRoleId && m.roles.cache.has(cfg.priorityRoleId)), member: m });
  }
  // priority role first, keep stable order otherwise
  run.targets.sort((a, b) => Number(b.priority) - Number(a.priority));
  if (limit) run.targets = run.targets.slice(0, limit);

  console.log(`[campaign] ${run.targets.length} targets (${run.targets.filter((t) => t.priority).length} priority), ${run.blocked.length} blocked, dryRun=${dryRun}`);

  for (let i = 0; i < run.targets.length; i++) {
    if (run.stopRequested) { run.endReason = 'stopped by owner'; break; }
    const t = run.targets[i];
    const base = { id: t.id, tag: t.tag, priority: t.priority, time: now() };

    if (dryRun) {
      run.results.push({ ...base, status: 'dry-run' });
      continue;
    }
    try {
      await t.member.send({ content: render(template, t.member, guild) });
      run.results.push({ ...base, status: 'sent' });
      console.log(`[${i + 1}/${run.targets.length}] sent -> ${t.tag}`);
    } catch (err) {
      const reason = failReason(err);
      run.results.push({ ...base, status: 'failed', reason });
      console.log(`[${i + 1}/${run.targets.length}] failed -> ${t.tag}: ${reason}`);
      if (isCaptchaError(err)) { run.endReason = 'Discord requested a CAPTCHA, stopped'; break; }
      if (err?.code === 20026) { run.endReason = 'Discord flagged the account as spammy, stopped'; break; }
    }
    if (i < run.targets.length - 1 && !run.stopRequested) await sleep(delayMs);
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

  const files = [new MessageAttachment(mdPath), new MessageAttachment(jsonPath)];
  try {
    if (channel) await channel.send({ content: reportText, files });
    else await owner.send({ content: reportText, files });
  } catch {
    const user = owner || await client.users.fetch(startedBy.split(' ')[0]).catch(() => null);
    await user?.send({ content: reportText, files }).catch(() => {});
  }
}

// ---------- client events ----------
client.once('ready', async () => {
  console.log(`Logged in as ${client.user.tag} (${client.user.id})`);
  console.log(`Loaded ${cfg.optInRoleIds.length} opt-in role(s) and ${cfg.blockedRoleIds.length} blocked role(s).`);
  const guild = await client.guilds.fetch(cfg.guildId).catch(() => null);
  if (!guild) {
    console.error('Account is not in GUILD_ID server.');
    return;
  }
  console.log(`Connected to ${guild.name}. Waiting for !campaign commands in DM from owner ${cfg.ownerId}.`);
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
        delayMs: parsed.delaySec ? parsed.delaySec * 1000 : cfg.delayMs,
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
      const etaMin = Math.round(((total - done) * campaign.delayMs) / 60000);
      return message.channel.send(`Progress: **${done}/${total}**. Sent ${sent}, failed ${failed}. About ${etaMin} min left.`);
    }

    if (sub === 'preview') {
      const template = fs.readFileSync(cfg.messageFile, 'utf8').trim();
      if (!template) return message.channel.send(`Message file is empty: ${cfg.messageFile}`);
      const guild = await client.guilds.fetch(cfg.guildId).catch(() => null);
      if (!guild) return message.channel.send('❌ Could not find the configured server (`GUILD_ID`).');
      const member = await guild.members.fetch(message.author.id).catch(() => null);
      if (!member) return message.channel.send("❌ You're not in the configured server (`GUILD_ID`).");
      try {
        await message.channel.send(render(template, member, guild));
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

client.login(cfg.token);
