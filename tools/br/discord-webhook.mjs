#!/usr/bin/env node
// Makes (or finds) one webhook on a channel of the community's Discord and keeps its URL in
// ~/.hbr-discord.json, the way tools/br/discord-setup.mjs keeps its three. The URL is a secret
// (anyone with it can post), so it goes to that file and never to stdout or the repo: the caller
// reads it from there into a repo secret or a Railway variable.
//
//     node tools/br/discord-webhook.mjs <channel name> <webhook name> <key>
//     e.g. node tools/br/discord-webhook.mjs hoenn-find-a-match "Play night" playNight
//
// Needs the bot's token (DISCORD_BOT_TOKEN or ~/.hbr-discord-token) and the guild id the setup
// wrote. Run again, it finds the webhook it made and changes nothing.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const API = "https://discord.com/api/v10";
const OUT = join(homedir(), ".hbr-discord.json");
const tokenFile = join(homedir(), ".hbr-discord-token");
const token = (process.env.DISCORD_BOT_TOKEN || (existsSync(tokenFile) ? readFileSync(tokenFile, "utf8") : "")).trim();
const [channelName, hookName, key] = process.argv.slice(2);
if (!token || !channelName || !hookName || !key) {
  console.error("usage: discord-webhook.mjs <channel name> <webhook name> <key>, with the bot token in DISCORD_BOT_TOKEN or ~/.hbr-discord-token");
  process.exit(2);
}
const saved = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : {};
if (!saved.guild) { console.error(`${OUT} has no guild: run discord-setup.mjs first`); process.exit(2); }

async function api(method, path, body) {
  for (;;) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json", "User-Agent": "DiscordBot (hbr-setup, 1)" },
      body: body && JSON.stringify(body),
    });
    if (res.status === 429) {
      const { retry_after = 1 } = await res.json().catch(() => ({}));
      await new Promise((r) => setTimeout(r, retry_after * 1000 + 100));
      continue;
    }
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status}`);
    return res.status === 204 ? null : res.json();
  }
}

const channels = await api("GET", `/guilds/${saved.guild}/channels`);
const c = channels.find((x) => x.name === channelName && x.type === 0);
if (!c) { console.error(`no text channel named ${channelName}`); process.exit(1); }
const hooks = await api("GET", `/channels/${c.id}/webhooks`);
const h = hooks.find((x) => x.name === hookName) ?? (await api("POST", `/channels/${c.id}/webhooks`, { name: hookName }));
writeFileSync(OUT, JSON.stringify({ ...saved, [key]: `https://discord.com/api/webhooks/${h.id}/${h.token}` }, null, 2) + "\n");
console.log(`${key}: webhook "${hookName}" on #${channelName}, saved to ${OUT}`);
