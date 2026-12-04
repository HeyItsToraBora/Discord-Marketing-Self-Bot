# Discord Role DM Self-Bot

A `discord.js-selfbot-v13` script that DMs your message from your Discord account to selected role members in a server, with:

- **Server ID**: reads members and roles from the server set in `GUILD_ID`
- **Owner-only DM control**: `!campaign` commands only work in a DM from `BOT_OWNER_ID` (either a DM to the self-bot account, or your own self-DM if `BOT_OWNER_ID` is the same account)
- **Opt-in roles**: comma-separated role IDs in `OPTIN_ROLE_ID` (or `OPTIN_ROLE_IDS`); members with any of these roles are messaged
- **Blocked roles**: comma-separated role IDs in `BLOCKED_ROLE_ID` (or `BLOCKED_ROLE_IDS`); takes priority over opt-in roles so members with any blocked role are always skipped
- **Priority roles**: comma-separated role IDs in `PRIORITY_ROLE_ID` (or `PRIORITY_ROLE_IDS`); included in the target list and messaged first (unless blocked)
- **Random delay**: random wait between finishing one DM and starting the next (`DELAY_MIN_SECONDS`–`DELAY_MAX_SECONDS`, default `10`–`30`s, or per campaign)
- **Multiple messages**: put multiple message variants in `message.txt` separated by `---` on its own line (one is chosen randomly per DM)
- **Full report** at the end (sent in your DM + saved to `reports/` as `.md` and `.json`)
- **Dry run**, **limit**, **stop**, **status** and **preview** commands
- **Optional CAPTCHA solving**: if `CAPTCHA_API_KEY` is set, Discord's hCaptcha is solved automatically (2captcha or CapMonster) and the DM is retried

> **Warning:** Using self-bots violates Discord's Terms of Service and can result in your account being suspended or banned.

## Setup

1. Install [Node.js 18+](https://nodejs.org).
2. Turn on Developer Mode (User Settings → Advanced), then right-click to copy the server ID, role IDs, and `BOT_OWNER_ID`.
3. In this folder:
   ```
   npm install
   copy .env.example .env      (on Mac/Linux: cp .env.example .env)
   ```
   Fill in `.env` (`DISCORD_EMAIL` and `DISCORD_PASSWORD`; `DISCORD_TOTP_KEY` only if 2FA is still enabled; `GUILD_ID`, `BOT_OWNER_ID`, `OPTIN_ROLE_ID`, etc.), then write your message(s) in `message.txt`.
4. Start it: `npm start`

On the first run the script logs in, then saves the resulting token to `.token` (gitignored). Later runs reuse that token. If Discord invalidates it at any point — at startup or while running — the script logs in again with email/password, saves the new token, and retries automatically.

## Usage (owner DM commands)

| Command | Where | What it does |
|---|---|---|
| `!campaign preview` | Owner DM | Sends the rendered message in the DM so you can check it |
| `!campaign start [delay] [limit] [dry_run]` | Owner DM | Starts sending. Examples: `!campaign start`, `!campaign start delay=10-30 limit=10 dry_run=true`, `!campaign start 10-30 10 dry` |
| `!campaign status` | Owner DM | Shows progress and time left |
| `!campaign stop` | Owner DM | Stops after the current message. The report is still made |
| `!campaign help` | Owner DM | Shows command usage |

Placeholders for `message.txt`: `{user}` (mention), `{username}` (display name), `{server}` (server name). To add multiple message variants, separate them with a line containing only `---`.

## Notes

- Members with DMs closed show up in the report as *failed: DMs closed / user blocked you*.
- Keep the delay reasonable (30s or more). If Discord flags the account as spammy (error 20026) or requests a CAPTCHA, the campaign stops automatically and the report says why.
- **New accounts get CAPTCHAs on DMs almost immediately.** No code fixes that trust score. Either warm the account up (verify phone/email, chat normally, wait a few days) or configure `CAPTCHA_API_KEY` so the bot can solve it. Using an established account is the other option, but it carries the selfbot ban risk.
- The cached `.token` file is reused between runs; delete it to force a fresh login. If Discord invalidates the token, the script regenerates and saves a new one without stopping a running campaign.
- Ctrl+C while a campaign is running stops it cleanly and still writes the report.
