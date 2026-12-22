// Issue #441 (player feedback, 25 Nov): run from a legendary and a second one lay in a ball
// beside you, while the first stood again where it was -- one RUN, two KYOGRE. The ROM puts
// the legendary back on any end but a catch (br_legend.c PutBack, a SPILL under my seat with
// the event's key); the page's battle drain read every such SPILL as a mon a full-party catch
// let go (BrLoot_Released) and laid it beside me. Run from it: one KYOGRE in the match,
// standing where it stood, and nothing at my feet.
import { expect, test } from '@playwright/test';
import { giveTeam, type Craft } from './craft';
import { romExists, romHashParam, romPath } from './symbols';

test.skip(!romExists(), `no ROM at ${romPath()} -- set HBR_ROM or place pokeemerald.gba at the repo root, then run tools/br/dev-patch.sh`);

/* eslint-disable @typescript-eslint/no-explicit-any */
const KYOGRE = 404;
// Quick enough that RUN always gets away from a level 30 wild (Gen 3: faster or as fast escapes).
const MINE: Craft[] = [{ species: 65, name: 'ALAKAZAM', level: 30, moves: [45], hp: 200, stats: [200, 200, 200, 200, 200], personality: 1000 }];
const KEY = (1 << 21) + 3 * 16;

test('running from KYOGRE leaves one KYOGRE in the match, and none at my feet', async ({ page }) => {
  test.setTimeout(300_000);
  await page.goto(`/?rom=${romHashParam()}#solo&nobots&safari=0&fog=900&seed=6`);
  await page.locator('#intro-go').click({ timeout: 90_000 });
  await page.waitForFunction(() => { const s = (window as any).__spike; return !!s?.rom && !!s.link?.room.actor(s.link.me); }, undefined, { timeout: 120_000 });
  await page.waitForTimeout(3000);
  await giveTeam(page, MINE);
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => (window as any).__spike.rom.partyCount())).toBe(1);
  // Where Cam met it: OLDALE TOWN, beside the MART, as spikeb-legend-start stands it.
  await page.evaluate((mon) => {
    const s = (window as any).__spike, room = s.link.room, a = room.actor(s.link.me);
    const KEY = (1 << 21) + 3 * 16;
    room.spills.set(KEY, { key: KEY, map: 'MAP_OLDALE_TOWN', x: 13, y: 7, name: '', legend: true, bag: { items: [], money: 0, mons: [{ species: mon, level: 30 }] } });
    a.m = { ...a.m, spot: { map: 'MAP_OLDALE_TOWN', x: 13, y: 8 }, facing: 1 };
    a.calm = 0;
    room.picked.set(KEY, a.id);
    a.battling = true;
    s.startFor({ type: 'legend', tick: room.tick, id: a.id, key: KEY, species: mon, level: 30 });
  }, KYOGRE);
  await expect(page.locator('.bm-cell').first()).toBeVisible({ timeout: 120_000 });
  await page.waitForTimeout(500);
  const run = page.getByRole('button', { name: 'RUN', exact: true });
  const inBattle = () => page.evaluate(() => !!(window as any).__spike.battle);
  // RUN until the fight is over: a miss ("Can't escape!") brings the menu back for another go.
  for (let i = 0; i < 6 && (await inBattle()); i++) {
    if (await run.isVisible().catch(() => false)) await run.click();
    await page.waitForTimeout(6000);
  }
  await expect.poll(inBattle, { timeout: 60_000, message: 'the fight is over' }).toBe(false);
  await page.waitForTimeout(3000);
  const after = await page.evaluate((mon) => {
    const s = (window as any).__spike, room = s.link.room;
    const balls = [...room.spills.values()].filter((b: any) => b.bag?.mons?.some((m: any) => m.species === mon));
    return { result: s.lastResult as string, keys: balls.map((b: any) => b.key as number), picked: room.picked.get((1 << 21) + 3 * 16), count: s.rom.partyCount() as number };
  }, KYOGRE);
  console.log(`after RUN: ${JSON.stringify(after)}`);
  // It stands again where it stood (the one ball, its own key), free for the next trainer.
  expect(after.keys, 'one KYOGRE, in its own place').toEqual([KEY]);
  expect(after.picked, 'nobody holds its claim').toBeUndefined();
  expect(after.count, 'my team as it was').toBe(1);
});
