require('dotenv').config();
const fs = require('fs');
const path = require('path');
const {
  Client, GatewayIntentBits, SlashCommandBuilder, PermissionFlagsBits,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, AttachmentBuilder, MessageFlags,
} = require('discord.js');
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
  optInRoleIds: parseRoleIds(process.env.OPTIN_ROLE_IDS, process.env.OPTIN_ROLE_ID),
  blockedRoleIds: parseRoleIds(process.env.BLOCKED_ROLE_IDS, process.env.BLOCKED_ROLE_ID),
  priorityRoleId: process.env.PRIORITY_ROLE_ID?.trim() || null,
  delayMs: Math.max(1, Number(process.env.DELAY_SECONDS || 30)) * 1000,
  messageFile: path.resolve(__dirname, '..', process.env.MESSAGE_FILE || 'message.txt'),
};
const missing = [];
if (!cfg.token) missing.push('token (DISCORD_TOKEN)');
if (!cfg.guildId) missing.push('guildId (GUILD_ID)');
if (!cfg.optInRoleIds.length) missing.push('optInRoleIds (OPTIN_ROLE_ID)');
if (missing.length) {
  console.error(`Missing required setting(s): ${missing.join(', ')}. Copy .env.example to .env and fill it in.`);
  process.exit(1);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });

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

const unsubscribeRow = () =>
  new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('optin:leave').setLabel('Unsubscribe').setStyle(ButtonStyle.Secondary),
  );

function failReason(err) {
  switch (err?.code) {
    case 50007: return 'DMs closed / bot blocked';
    case 10013: return 'Unknown user';
    case 40003: return 'Opening DMs too fast';
    case 20026: return 'Bot flagged by Discord as spammy';
    default: return err?.message || String(err);
  }
}

// ---------- campaign ----------
let campaign = null; // current run state

async function runCampaign({ guild, channel, startedBy, delayMs, dryRun, limit }) {
  const template = fs.readFileSync(cfg.messageFile, 'utf8').trim();
  if (!template) throw new Error(`Message file is empty: ${cfg.messageFile}`);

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
    if (run.stopRequested) { run.endReason = 'stopped by admin'; break; }
    const t = run.targets[i];
    const base = { id: t.id, tag: t.tag, priority: t.priority, time: now() };

    if (dryRun) {
      run.results.push({ ...base, status: 'dry-run' });
      continue;
    }
    try {
      await t.member.send({ content: render(template, t.member, guild), components: [unsubscribeRow()] });
      run.results.push({ ...base, status: 'sent' });
      console.log(`[${i + 1}/${run.targets.length}] sent -> ${t.tag}`);
    } catch (err) {
      const reason = failReason(err);
      run.results.push({ ...base, status: 'failed', reason });
      console.log(`[${i + 1}/${run.targets.length}] failed -> ${t.tag}: ${reason}`);
      if (err?.code === 20026) { run.endReason = 'Discord flagged the bot as spammy, stopped'; break; }
    }
    if (i < run.targets.length - 1 && !run.stopRequested) await sleep(delayMs);
  }

  run.endedAt = new Date();
  run.targets.forEach((t) => delete t.member);
  const { mdPath, jsonPath, summary } = writeReport(run);
  campaign = null;
  console.log(`[campaign] done. Report: ${mdPath}`);

  const embed = new EmbedBuilder()
    .setTitle(dryRun ? 'Dry run finished' : 'Campaign finished')
    .setColor(dryRun ? 0x5865f2 : 0x57f287)
    .addFields(
      { name: 'Result', value: summary.endReason, inline: true },
      { name: 'Duration', value: summary.duration, inline: true },
      { name: 'Targets', value: `${summary.targets} (${summary.priorityTargets} priority)`, inline: true },
      dryRun
        ? { name: 'Would send', value: String(summary.wouldSend), inline: true }
        : { name: 'Sent / Failed', value: `${summary.sent} / ${summary.failed} (${summary.successRate})`, inline: true },
      { name: 'Blocked skipped', value: String(summary.blockedSkipped), inline: true },
      { name: 'Not opted in', value: String(summary.notOptedIn), inline: true },
      { name: 'Not reached', value: String(summary.notReached), inline: true },
    )
    .setTimestamp();
  const files = [new AttachmentBuilder(mdPath), new AttachmentBuilder(jsonPath)];
  try {
    await channel.send({ embeds: [embed], files });
  } catch {
    const user = await client.users.fetch(startedBy.split(' ')[0]).catch(() => null);
    await user?.send({ embeds: [embed], files }).catch(() => {});
  }
}

// ---------- slash commands ----------
const commands = [
  new SlashCommandBuilder()
    .setName('optin-panel')
    .setDescription('Post the Subscribe / Unsubscribe panel in this channel')
    .addStringOption((o) => o.setName('text').setDescription('Panel text').setRequired(false))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder()
    .setName('campaign')
    .setDescription('DM campaign to opted-in members')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((s) => s.setName('start').setDescription('Start sending')
      .addIntegerOption((o) => o.setName('delay_seconds').setDescription('Seconds between messages (default from .env)').setMinValue(1))
      .addIntegerOption((o) => o.setName('limit').setDescription('Only message the first N targets').setMinValue(1))
      .addBooleanOption((o) => o.setName('dry_run').setDescription('Build the target list and report without sending')))
    .addSubcommand((s) => s.setName('stop').setDescription('Stop the running campaign (report is still generated)'))
    .addSubcommand((s) => s.setName('status').setDescription('Show progress'))
    .addSubcommand((s) => s.setName('preview').setDescription('DM yourself the message to check it')),
].map((c) => c.toJSON());

client.once('clientReady', async () => {
  console.log(`Logged in as ${client.user.tag}`);
  console.log(`Loaded ${cfg.optInRoleIds.length} opt-in role(s) (Subscribe assigns ${cfg.optInRoleIds[0]}) and ${cfg.blockedRoleIds.length} blocked role(s).`);
  const guild = await client.guilds.fetch(cfg.guildId).catch(() => null);
  if (!guild) { console.error('Bot is not in GUILD_ID server. Invite it first.'); return; }
  await guild.commands.set(commands);
  console.log(`Slash commands registered in ${guild.name}`);
});

client.on('interactionCreate', async (interaction) => {
  try {
    // ----- buttons (panel in server + unsubscribe in DMs) -----
    if (interaction.isButton() && interaction.customId.startsWith('optin:')) {
      const guild = await client.guilds.fetch(cfg.guildId);
      const member = await guild.members.fetch(interaction.user.id).catch(() => null);
      const ephemeral = interaction.inGuild() ? { flags: MessageFlags.Ephemeral } : {};
      if (!member) return interaction.reply({ content: "You're not in the server anymore.", ...ephemeral });
      if (interaction.customId === 'optin:join') {
        if (hasAnyRole(member, cfg.blockedRoleIds)) {
          return interaction.reply({ content: '❌ You cannot subscribe because you have a blocked role.', ...ephemeral });
        }
        await member.roles.add(cfg.optInRoleIds[0], 'Opted in to updates');
        return interaction.reply({ content: '✅ Subscribed. You can unsubscribe at any time.', ...ephemeral });
      }
      const rolesToRemove = cfg.optInRoleIds.filter((id) => member.roles.cache.has(id));
      if (rolesToRemove.length) {
        await member.roles.remove(rolesToRemove, 'Opted out of updates');
      }
      return interaction.reply({ content: "✅ Unsubscribed. You won't get more of these messages.", ...ephemeral });
    }

    if (!interaction.isChatInputCommand()) return;

    if (interaction.commandName === 'optin-panel') {
      const text = interaction.options.getString('text') || 'Want to get updates and offers in your DMs? Click **Subscribe**. You can unsubscribe at any time.';
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('optin:join').setLabel('Subscribe').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId('optin:leave').setLabel('Unsubscribe').setStyle(ButtonStyle.Secondary),
      );
      await interaction.channel.send({ embeds: [new EmbedBuilder().setDescription(text).setColor(0x5865f2)], components: [row] });
      return interaction.reply({ content: 'Panel posted.', flags: MessageFlags.Ephemeral });
    }

    if (interaction.commandName === 'campaign') {
      const sub = interaction.options.getSubcommand();

      if (sub === 'start') {
        if (campaign) return interaction.reply({ content: 'A campaign is already running. Use `/campaign status` or `/campaign stop`.', flags: MessageFlags.Ephemeral });
        const delaySec = interaction.options.getInteger('delay_seconds');
        const dryRun = interaction.options.getBoolean('dry_run') ?? false;
        const limit = interaction.options.getInteger('limit') ?? null;
        await interaction.reply({ content: `${dryRun ? 'Dry run' : 'Campaign'} starting… I'll post the report in this channel when it ends.`, flags: MessageFlags.Ephemeral });
        runCampaign({
          guild: interaction.guild,
          channel: interaction.channel,
          startedBy: `${interaction.user.id} (${interaction.user.tag})`,
          delayMs: delaySec ? delaySec * 1000 : cfg.delayMs,
          dryRun, limit,
        }).catch(async (err) => {
          campaign = null;
          console.error(err);
          await interaction.channel.send(`❌ Campaign failed: ${err.message}`).catch(() => {});
        });
        return;
      }

      if (sub === 'stop') {
        if (!campaign) return interaction.reply({ content: 'Nothing is running.', flags: MessageFlags.Ephemeral });
        campaign.stopRequested = true;
        return interaction.reply({ content: 'Stopping after the current message. The report will follow.', flags: MessageFlags.Ephemeral });
      }

      if (sub === 'status') {
        if (!campaign) return interaction.reply({ content: 'Nothing is running.', flags: MessageFlags.Ephemeral });
        const done = campaign.results.length;
        const total = campaign.targets.length;
        const sent = campaign.results.filter((r) => r.status === 'sent').length;
        const failed = campaign.results.filter((r) => r.status === 'failed').length;
        const etaMin = Math.round(((total - done) * campaign.delayMs) / 60000);
        return interaction.reply({
          content: `Progress: **${done}/${total}**. Sent ${sent}, failed ${failed}. About ${etaMin} min left.`,
          flags: MessageFlags.Ephemeral,
        });
      }

      if (sub === 'preview') {
        const template = fs.readFileSync(cfg.messageFile, 'utf8').trim();
        try {
          await interaction.user.send({ content: render(template, interaction.member, interaction.guild), components: [unsubscribeRow()] });
          return interaction.reply({ content: 'Preview sent to your DMs.', flags: MessageFlags.Ephemeral });
        } catch (err) {
          return interaction.reply({ content: `Couldn't DM you: ${failReason(err)}`, flags: MessageFlags.Ephemeral });
        }
      }
    }
  } catch (err) {
    console.error(err);
    const msg = { content: `Error: ${err.message}`, flags: MessageFlags.Ephemeral };
    if (interaction.replied || interaction.deferred) interaction.followUp(msg).catch(() => {});
    else interaction.reply(msg).catch(() => {});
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
