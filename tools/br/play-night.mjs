#!/usr/bin/env node
// The weekly play window's Discord post (the play data, 12-21: sessions peak 7 to 10 pm ET
// and Monday is the busiest weekday, but a room with two people in it is rare; a window
// everyone knows puts them in the same hour). .github/workflows/play-night.yml runs this on
// the window's evening and posts what it prints to #hoenn-find-a-match.
//
//     node tools/br/play-night.mjs            # the post, when it is the window's day at the post hour; else nothing
//     node tools/br/play-night.mjs --force    # the post, whatever the clock says
//     node tools/br/play-night.mjs --now 2026-12-28T23:40:00Z
//
// The window is WINDOW below, and only there: the workflow's crons bracket its post hour in
// both of New York's offsets, and `due` picks the one pass that is the hour.
import { fileURLToPath } from "node:url";

export const SITE = "https://hoenn-battle-royale.vercel.app";
/** Weekday as Date.getDay (0 Sunday), hours on the 24h clock, in `zone`. */
export const WINDOW = { weekday: 1, start: 19, end: 22, zone: "America/New_York", postHour: 18 };

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The wall clock in `zone` at `now`: weekday, hour, and the zone's offset from UTC in minutes. */
export function wall(now, zone = WINDOW.zone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", weekday: "short", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
      .formatToParts(now).filter((p) => p.type !== "literal").map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
  return {
    weekday: DAYS.findIndex((d) => d.startsWith(parts.weekday)),
    hour: +parts.hour,
    offsetMinutes: Math.round((asUtc - Math.floor(now.getTime() / 60000) * 60000) / 60000),
    y: +parts.year, m: +parts.month, d: +parts.day,
  };
}

/** True on the window's day in its zone, during the hour the post goes out. */
export function due(now = new Date()) {
  const w = wall(now);
  return w.weekday === WINDOW.weekday && w.hour === WINDOW.postHour;
}

const h12 = (h) => `${((h + 11) % 12) + 1} ${h < 12 ? "am" : "pm"}`;
const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);

/** The post for the window on `now`'s day: the hours in ET and in UTC, and how to be in it. */
export function post(now = new Date()) {
  const w = wall(now);
  const startUtc = Date.UTC(w.y, w.m - 1, w.d, WINDOW.start) - w.offsetMinutes * 60000;
  const endUtc = Date.UTC(w.y, w.m - 1, w.d, WINDOW.end) - w.offsetMinutes * 60000;
  return [
    `**Hoenn play night** is tonight: ${DAYS[WINDOW.weekday]}, ${h12(WINDOW.start)} to ${h12(WINDOW.end)} ET (${hhmm(startUtc)} to ${hhmm(endUtc)} UTC).`,
    `Open Quick Play at ${SITE} and you are put in a room; it starts 60 seconds after the first trainer joins. Rooms waiting for trainers show up in #hoenn-open-rooms.`,
  ].join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--now");
  const now = at >= 0 ? new Date(args[at + 1]) : new Date();
  if (args.includes("--force") || due(now)) process.stdout.write(post(now));
  else console.error(`not the post hour: ${now.toISOString()} is ${DAYS[wall(now).weekday]} ${wall(now).hour}:xx in ${WINDOW.zone}`);
}
