# Discord Opt-in DM Bot

A regular Discord bot (bot token, discord.js v14) that DMs your promo message to members who **opted in**, with:

- **Server ID**: works in the server set in `GUILD_ID`
- **Opt-in roles**: comma-separated role IDs in `OPTIN_ROLE_ID` (or `OPTIN_ROLE_IDS`); members with any of these roles are messaged, and clicking *Subscribe* assigns the first role in the list
- **Blocked roles**: comma-separated role IDs in `BLOCKED_ROLE_ID` (or `BLOCKED_ROLE_IDS`); takes priority over opt-in roles so members with any blocked role are always skipped and cannot subscribe
- **Priority role**: members with it are messaged first
- **Delay**: a set wait between messages (`DELAY_SECONDS`, or per campaign)
- **Unsubscribe button** under every DM
- **Full report** at the end (posted in the channel + saved to `reports/` as `.md` and `.json`)
- **Dry run**, **limit**, **stop**, **status** and **preview** commands

## Setup

1. Install [Node.js 18+](https://nodejs.org).
2. Go to https://discord.com/developers/applications, then **New Application**.
   - **Bot** tab: click **Reset Token** and copy it.
   - Same tab: turn on **Server Members Intent**.
3. **OAuth2 → URL Generator**: tick `bot` and `applications.commands`. Under bot permissions, tick
   `Manage Roles`, `Send Messages`, `Embed Links`, `Attach Files`. Open the URL and add the bot to your server.
4. In your server, create a role such as `Updates` (the opt-in role).
   In **Server Settings → Roles**, drag the bot's role **above** it so the bot can give and remove it.
5. Turn on Developer Mode (User Settings → Advanced), then right-click to copy the server ID and role IDs.
6. In this folder:
   ```
   npm install
   copy .env.example .env      (on Mac/Linux: cp .env.example .env)
   ```
   Fill in `.env`, then write your message in `message.txt`.
7. Start it: `npm start`

## Usage (admin slash commands)

| Command | What it does |
|---|---|
| `/optin-panel [text]` | Posts the Subscribe / Unsubscribe buttons in the current channel |
| `/campaign preview` | DMs the message to you so you can check it |
| `/campaign start [delay_seconds] [limit] [dry_run]` | Starts sending. `dry_run:true` builds the list and report without sending |
| `/campaign status` | Shows progress and time left |
| `/campaign stop` | Stops after the current message. The report is still made |

Placeholders for `message.txt`: `{user}` (mention), `{username}` (display name), `{server}` (server name).

## Notes

- Members with DMs closed show up in the report as *failed: DMs closed / bot blocked*.
- Keep the delay reasonable (30s or more). If Discord flags the bot as spammy (error 20026), the campaign stops automatically and the report says why.
- Ctrl+C while a campaign is running stops it cleanly and still writes the report.
