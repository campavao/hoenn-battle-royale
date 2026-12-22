// node --test tools/br/play-night.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { due, post, wall, WINDOW } from "./play-night.mjs";

test("the window is Monday 7 to 10 pm in New York, posted at 6 pm", () => {
  assert.deepEqual(WINDOW, { weekday: 1, start: 19, end: 22, zone: "America/New_York", postHour: 18 });
});

test("due only on the window's weekday at the post hour, in both of New York's offsets", () => {
  assert.ok(due(new Date("2026-12-28T23:30:00Z")), "Monday 18:30 EST");
  assert.ok(due(new Date("2027-06-14T22:30:00Z")), "Monday 18:30 EDT");
  assert.ok(!due(new Date("2026-12-28T22:30:00Z")), "Monday 17:30 EST: the EDT cron's pass in winter");
  assert.ok(!due(new Date("2027-06-14T23:30:00Z")), "Monday 19:30 EDT: the EST cron's pass in summer");
  assert.ok(!due(new Date("2026-12-29T23:30:00Z")), "Tuesday");
  assert.ok(!due(new Date("2026-12-28T05:30:00Z")), "Monday 00:30 EST");
});

test("the post gives the hours in ET and in UTC for that day, and how to get in", () => {
  const winter = post(new Date("2026-12-28T23:30:00Z"));
  assert.equal(winter, "**Hoenn play night** is tonight: Monday, 7 pm to 10 pm ET (00:00 to 03:00 UTC).\nOpen Quick Play at https://hoenn-battle-royale.vercel.app and you are put in a room; it starts 60 seconds after the first trainer joins. Rooms waiting for trainers show up in #hoenn-open-rooms.");
  assert.match(post(new Date("2027-06-14T22:30:00Z")), /7 pm to 10 pm ET \(23:00 to 02:00 UTC\)/);
  assert.ok(!/@|campavao|Cam\b/.test(winter), "nobody is named or pinged");
});

test("wall reads the New York clock and its offset", () => {
  assert.deepEqual(wall(new Date("2026-12-28T23:30:00Z")), { weekday: 1, hour: 18, offsetMinutes: -300, y: 2026, m: 12, d: 28 });
  assert.equal(wall(new Date("2027-06-14T22:30:00Z")).offsetMinutes, -240);
});
