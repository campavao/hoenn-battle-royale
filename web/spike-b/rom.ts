// Spike B's battles: the real ROM, asked to fight and nothing else.
//
// The page owns the overworld; this ROM stands parked in Littleroot behind it, hidden.
// A fight is the path a bot fight already takes (br_bot.c, the bot-fight driver): a
// TRAINER card puts the other side's party in gEnemyParty, a PLACE puts their ghost on
// our map, and a CHALLENGE starts an ordinary trainer battle. A wild battle is asked for
// in gBrWildAsk (br_wild.h): the map the page's marked spot is on, and the ROM rolls it
// from that map's own table. When the ROM is back on the field the battle is over, the
// page takes the screen back, and the ROM is put back where it was parked -- with the
// party and the bag the battle left (a catch, a used POTION, a level), so the trainer's
// team is theirs from battle to battle (carry.ts).
//
// The ROM is the player's own, picked on this page (import.ts) and patched the way the
// game patches it (loadRom). In dev, `?rom=<path>` or web/public/spike-rom/ (gitignored,
// never committed) can stand in for it.

import { Emulator, type GbaKey } from '../src/emu';
import { Mailbox, MAILBOX } from '../src/net/mailbox';
import { BR_CONT_FLAG, packSlot, reassembleSlots, unpackSlot, type BinarySlot } from '../src/net/slots';
import { PROTOCOL, type Dir, type Lines, type Msg, type PackedMon } from '../src/net/wire';
import { voice } from '../src/match/ticker';
import { loadCheckedRelease } from '../src/release';
import { isPrePatched, sha1Hex } from '../src/rom/emerald';
import { BattleReader, type ReaderCtx, type ReaderStats } from './battlereader';
import type { BattleEvent } from './shared/battlelog';
import { type PartySeen, BAG_AT, BAG_LEN, DEX2_AT, DEX2_LEN, KEY_AT, PARTY_LEN, SEEN1_AT, SEEN2_AT, SEEN_LEN, arrived, fameTeam, fieldOf, healed, partySettled, rekey, spillOf, teamOf, withMoney, withoutItem } from './carry';
import { startMenuTable } from '../src/touch';
import { FADE_COLOR_WORD, FADE_Y_WORD, fadeOf } from '../src/field';
import type { PatchWorkerRequest, PatchWorkerResponse } from '../src/patch/bps.worker';
import { CATCH_UP_SPEED, seatBstart, spectatePace } from '../src/match/spectate';
import { BAG_POSITION_POCKET } from '../src/ui/bag';
import { drainFavourites, emptyFavourites, hpAt, hpTaken, joinedSlot, withFavourites, withHeld, withHp, withMove } from './carry';
import type { SpMsg } from './shared/wire';
import { readTally, type MatchTally } from '../src/match/tally';
import type { FameMon } from '../src/ui/results';
import { MUSIC_ASKED, MUSIC_QUIET, MUS_HEAL, MUS_VS_TRAINER, type MusicAsk } from './music';

const ALL_KEYS: GbaKey[] = ['a', 'b', 'start', 'select', 'up', 'down', 'left', 'right'];
/** SaveBlock2's options halfword (include/global.h). */
const OPTIONS_AT = 0x14;
/** sizeof(struct BrTally) (include/br/br_tally.h). */
const TALLY_LEN = 52;

/** br_boot.h's BR_BOOT_MAP with BR_BOOT_FLAG_SAFARIKIT: a fresh game with no POKeMON, as
 *  a match starts, and the Safari's POKeBLOCKs for its battles. */
const BOOT_MAP_SAFARIKIT = 0x11;
/** EnterSafariMode's 30: what each round's opening throws from. */
const SAFARI_BALLS = 30;
/** SaveBlock1's POKeBLOCK case, 0x848 up to seen1 (0x988): the Safari battle's feed. */
const BLOCKS_AT = 0x848;
const BLOCKS_LEN = 0x988 - 0x848;
const ME = 0;
const FOE_SEAT = 31;
/** Whose a dropped bag is on the hidden ROM: a seat nobody here sits in. */
const DROP_SEAT = 30;
/** br_match.h's BR_PHASE_SAFARI and BR_PHASE_PLAY (gBrMatch.phase). */
const BR_PHASE_SAFARI = 1;
const BR_PHASE_PLAY = 2;
/** An event's first piece (web/src/match/events.ts's eventKey(0, 0)). */
const LEGEND_KEY = 0xb000;
/** br_loot.h: BR_LOOT_KEY_RELEASED is BR_LOOT_KEY_FREED (0x4000) | seat << 8 | n; the events'
 *  keys (BR_EVENT_KEY_BASE 0xB000 on) and nobody's (0x8000 on) never carry that bit alone. */
const RELEASED_KEY_BIT = 0x4000;
const isReleasedKey = (key: number) => (key & 0xc000) === RELEASED_KEY_BIT;
/** Event 0's trader (BR_EVENT_TRADER_KEY), and below it his claim key. */
const TRADER_KEY = 0xb00f;
/** struct BrNetlink's myId and recvFlags (br_netlink.h). */
const BT_MY_ID = 1, BT_RECV_FLAGS = 3;
/** Ours while a mirror runs: seat 0 is then the publisher's, a ghost with their look. */
const MIRROR_SEAT = 29;
/** global.h's ObjectEvent: 0x24 bytes, currentCoords at 0x10, facing in 0x18's low bits. */
const OBJECT_EVENT_SIZE = 0x24;
/** A facing (DIR_SOUTH..DIR_EAST) as a step. */
const STEP: Record<number, [number, number]> = { 1: [0, 1], 2: [0, -1], 3: [-1, 0], 4: [1, 0] };

/** A mon in a ball, as the room keeps it (shared/items.ts GroundMon): one of ours let go says
 *  the HP it left with, and is taken with that (carry.ts hpTaken); one of a beaten trainer's
 *  team (`fell`) is taken on 1 HP. */
export interface TeamRow { species: number; level: number; hp?: number; maxHp?: number; fell?: true }
// include/br/br_wild.h.
const WILD_ASKED = 1;
const WILD_DONE = 3;
const WILD_ASKED_SAFARI = 4;
/** br_wild.h's BR_WILD_ASKED_TEACH: arm the teach for the item in `species`. */
const WILD_ASKED_TEACH = 5;
/** include/constants/species.h: fillParty's mon when there is no first to copy. */
const SPECIES_ZIGZAGOON = 288;
/** br_wild.h's BR_WILD_ASKED_FISH: a hooked POKeMON, `species` the rod (BR_WILD_FISH_SAFARI
 *  in the opening). */
const WILD_ASKED_FISH = 7;
const WILD_FISH_SAFARI = 0x80;
// gBattleOutcome.
const LOST = 2;
/** gBattleOutcome's B_OUTCOME_CAUGHT. */
const CAUGHT_OUTCOME = 7;
// include/br/br_ring.h: BR_FOG_TICK_FRAMES.
const FOG_TICK = 240;
/** gBrRing's first ten bytes (active, phase, cx, cy, r, outside, applied, out,
 *  damageTimer) at the match's ring phase: fog everywhere (r = 0xFF, -1), or a ring so
 *  wide nothing is outside it (r = 127 sections). The phase is the level rung (br_levels.c
 *  BrLevels_Tick): the party lifted to it on the field, a wild one rolled at it. */
/** struct Weather's currWeather, and nextWeather after it (field_weather.h; GetCurrentWeather's own
 *  offset), past gWeatherPtr's pointer. */
const WEATHER_CURR = 0x6d0;
const ringBytes = (phase: number, fog: boolean) => [1, phase, 0, 0, fog ? 0xff : 0x7f, 0, 0, 0, FOG_TICK & 0xff, FOG_TICK >> 8];
const DREW = 3;
const ROM_BASE = 0x08000000;
/** Frames a screen off the field gets to begin its fade in (settled()). */
const FADE_IN_WAIT = 45;
/** How fast the hidden ROM runs a battle's start nobody sees (battle()). */
const HURRY_SPEED = 8;
/** Frames of a late watcher's catch-up the page hides, at most: about 5 s at CATCH_UP_SPEED. */
const CATCH_UP_HIDDEN = 2400;
/** `gBrBattle.hurry` (include/br/br_battle.h): no transition, a quick intro. */
const BATTLE_HURRY = 13;
/** `gBrBattle.autoText`: a battle's text turns its own pages, on a desktop too (Cam, 11-01:
 *  "dialogue boxes should automatically progress"). */
const BATTLE_AUTO_TEXT = 14;
/** `gBrBattle.menu` (include/br/br_battle.h): which choice menu is up, 0 for none. */
const BATTLE_MENU_AT = 8;
/** gBrLevels.lifting (br_levels.h): set while the ROM lifts the party to a new rung. */
const LEVELS_LIFTING = 3;
/** How long the last fight took to start: from the TRAINER card to the battle running. */
export let lastStart: { ms: number; frames: number } | null = null;

/** How a battle the page asked for went. `ok` false: the ROM never got into it (the page
 *  keeps the screen, and nothing showed). */
/** A battle's end. `released`: who a catch with a full party let go (BrLoot_Released's
 *  SPILL), for the page to lay beside the trainer. */
export interface Fought {
  ok: boolean; outcome: number; species: number; level: number; released?: TeamRow[];
  /** A bot's team as the fight left it (br_bot.c sends gEnemyParty under its seat): each
   *  slot's HP and most. */
  foe?: { hp: number; maxHp: number }[];
  /** What the bot spent of the items its card carried (br_bot.c SendSpent). */
  spent?: number[];
  /** A leader's team as the fight left it (gEnemyParty, the species and level it was fought at):
   *  what drops for whoever beat them. */
  team?: { sp: number; lv: number }[];
  /** The stuck-fight net stopped it (stuck.ts, `abort`): no winner, nothing changed. */
  stalled?: boolean;
}

/** A link battle's wire: our blocks out; theirs handed in by the page as they come. */
export interface DuelLink {
  send(seq: number, data: number[]): void;
  /** Called with a function the page hands each block from the other side to. */
  listen(take: ((seq: number, data: number[]) => void) | null): void;
}

/** Somebody else's battle, as the page hands it to a mirror (watch.ts): what their ROM
 *  published, in order, from its BSTART. */
/** The page has asked already: the ROM's BAG and party are gone through unseen. A screen that
 *  is the ROM's alone (an evolution, the SUMMARY) is shown when it settles. */
export type MenuWalk =
  | { to: 'use'; pocket: number; item: number; slot?: number; move?: number };

/** What a walk needs the page to ask. `forget`: a new move and four known, which goes, by the
 *  row; null keeps the four. `release`: a catch with a full party (a mon's 100 bytes), who gives
 *  way for it, by the slot; null keeps the party and lets it go. */
export const romAsks: {
  forget: ((slot: number, move: number) => Promise<number | null>) | null;
  release: ((mon: Uint8Array) => Promise<number | null>) | null;
} = { forget: null, release: null };

export interface MirrorFeed {
  /** The next message not yet handed to the ROM, or null. */
  peek(): SpMsg | null;
  shift(): void;
  /** The fight is over where it is fought: once the replay has what came before, it ends. */
  over(): boolean;
  /** Stop watching it, now. */
  stopped(): boolean;
  /** The trainer watched is the publisher's foe: the replay turned round, their back to us. */
  turned: boolean;
  /** Each side's look (the publisher's, their foe's), as their trainers walk. */
  skins: [number, number];
}

export interface Given { items: { id: number; n: number }[]; money: number; used: boolean }

export interface RomBattles {
  /** Fight `name`'s party. Resolves when the ROM is back on the field. */
  /** `voice`: the foe's three lines, said in the fight (br_battle.c BrBattle_SetVoice). */
  fight(name: string, mons: PackedMon[], skin: number, onStart: () => void, fog?: boolean, voice?: Lines, items?: number[]): Promise<Fought>;
  /** The wild battle a marked spot on map (group, num) starts; `behavior` is the spot's
   *  metatile behaviour (water or land, and the backdrop). */
  wild(group: number, num: number, behavior: number, onStart: () => void, fog?: boolean): Promise<Fought>;
  /** The battle a POKeMON hooked off map (group, num) starts: the map's fishing table at
   *  `rod`'s odds (fish.ts's OLD_ROD..SUPER_ROD), on the water's backdrop `behavior`. */
  fish(group: number, num: number, behavior: number, rod: number, onStart: () => void, fog?: boolean): Promise<Fought>;
  /** Gym leader `n` (br_gym.c's order): their own battle, music and defeat text; won, the
   *  gym's TM and purse. Not ok when they would not fight (TATE&LIZA want two POKeMON). */
  boss(n: number, onStart: () => void, fog?: boolean): Promise<Fought>;
  /** A legendary an event put down (br_legend.c): stood before the hidden trainer as its
   *  own sprite, A on it, its cry, its legendary battle. The outcome says whether it was
   *  caught (7); anything else and it goes back where it stood. */
  legend(species: number, level: number, onStart: () => void, fog?: boolean): Promise<Fought>;
  /** An event's trader (br_event.c), stood before the hidden trainer: A on him, through
   *  his line, and the party menu on the page (`onStart`) to pick which one he gets for
   *  `species` at the rung. The species he was given, or 0 for none. */
  trade(species: number, onStart: () => void, slot?: number): Promise<number>;
  /** A link battle with another trainer (br_netlink.c): this ROM's side of it, the blocks
   *  out through `link.send` and theirs in through `link.recv`. `first` is the side that
   *  challenged (link id 0). Resolves when the ROM is back on the field. */
  duel(me: string, foe: string, skin: number, first: boolean, link: DuelLink, onStart: () => void, fog?: boolean, voice?: Lines): Promise<Fought>;
  /** The trainer we are fighting went out (left, or the fog took them): the fight is ours
   *  (BrNetlink_PeerOut). */
  foeOut(): void;
  /** The stuck-fight net (stuck.ts): the fight under way, or one asked for and still waiting its
   *  turn, ends with no winner. The hidden ROM is parked as after any fight, the team and bag
   *  as before it, the fight log ends, and the call resolves `{ ok: false, stalled: true }`.
   *  Does nothing on a ROM with no fight asked for. */
  abort(): void;
  /** The fight's own BAG and party are being walked behind the page's windows: HURRY_SPEED and
   *  quiet until `false`, or the fight's end. */
  unseen(on: boolean): void;
  /** A choice menu is up in the fight under way (gBrBattle.menu): from here the shot clock is the
   *  one that counts. False with no fight under way; true on a patch that cannot say. */
  menuUp(): boolean;
  /** The match is mine and I am still fighting (a wild one, a bot, a boss): the ROM's
   *  RESULT win (br_match.c sWinPending) leaves the fight at its next choice with the RUN
   *  that cannot fail, "You won the match!" (BR_RUN_OVER). A link fight ends by foeOut. */
  wonMatch(): void;
  /** The Safari's buzzer while one of its battles runs: the next choice is a RUN out
   *  (br_match.c's BrMatch_BuzzerClosing, BR_RUN_ROLL), so the drop is not kept waiting. */
  buzzer(): void;
  /** The match's ring phase (1 the first, as the host numbers them): the level rung every
   *  battle from now on starts at. */
  setPhase(phase: number): void;
  /** For the specs: a full team of six (a lift takes longest for six), made by the ROM: the rest
   *  are the first's species and level (a ZIGZAGOON with nobody), out of a bag on the ROM's own
   *  swap screen, taken all at once. Never bytes copied: a copy of an empty slot was a team of
   *  six to the page and of nobody to the ROM, once it counted again. */
  fillParty(): Promise<void>;
  /** For the specs: slot `slot`'s HP, on the team the page carries as well as in the ROM.
   *  A write straight into gPlayerParty between battles is lost to the next turn's `keep`. */
  setHp(slot: number, hp: number): Promise<void>;
  /** The Safari opening (br_zone.c): wild battles draw any first stage while it runs. */
  setSafari(on: boolean): void;
  /** ROYALe BALLs left to throw in this round's Safari (gNumSafariBalls, 30 a round). */
  safariBalls(): number;
  /** How many POKeMON I carry (gPlayerPartyCount): none until the Safari's first catch. */
  partyCount(): number;
  /** The first of the party still standing, "HP 26/40" (br_hud.c LeadHp); '' with
   *  nobody standing. */
  leadHp(): string;
  /** The party's first, by species; 0 with none. */
  leadSpecies(): number;
  /** The rod in the bag (gBrLevels.rod: the ladder's OLD, GOOD or SUPER ROD), 0 for none. */
  rod(): number;
  /** I won: Emerald's Hall of Fame with my team, the live winner's parade (br_match.c's
   *  RESULT for our own seat). Resolves when it is over (or never came up). */
  fame(onStart: () => void): Promise<boolean>;
  /** Somebody else won: Emerald's Hall of Fame with their team, under their name and
   *  sprite (br_hof.c, POK-417's FAME: "Everyone who is still in the game should see the
   *  hall of fame screen"). Resolves when it is over (or never came up). */
  paradeOf(mons: PackedMon[], name: string, skin: number, onStart: () => void): Promise<boolean>;
  /** The fog's bite between battles (br_ring.c Bleed): a tenth of each mon's max HP, at
   *  least 1, a fainted one's status cleared. How many are still standing. */
  bleed(): Promise<number>;
  /** gBrTally (POK-416): what the hidden battles have counted since boot, for MY STATS;
   *  null for a build without it. */
  tally(): MatchTally | null;
  /** The host's TEXT speed and ANIM (the live room's pace, br_match.c): set on the save
   *  before each battle, since every battle starts from the parked boot (FAST, none). */
  pace(textSpeed: 1 | 3 | 5, animations: boolean): void;
  /** BATTLE BACKDROP's OVER MAP (gBrSeeThrough, br_battle.h): `on` asks the ROM to paint
   *  the battle's backdrop in the key blue; true while it does (its count of frames). */
  seeThrough(on: boolean): boolean;
  /** This frame's picture, RGBA, into `out`; false when the core cannot hand it over. */
  picture(out: Uint8ClampedArray): boolean;
  /** The ring closed on the trainer in the middle of a battle: from the next turn's end
   *  that battle is fought in the fog. Nothing between battles. */
  fogNow(): void;
  /** The field's weather the next battle starts in (room.ts weatherAt), 0 for none. The hidden ROM
   *  stands in Littleroot; battle_util.c's switch-in reads GetCurrentWeather. */
  fieldWeather(w: number): void;
  /** gBattleWeather, for a spec. */
  battleWeather(): number;
  /** An item ball picked up: into the bag the ROM's own way (a match's GIVE, so a vitamin
   *  is used and a nugget sold as in a match). What went in, as the ROM filed it; `used`
   *  when it went on the team; null when it did not fit. */
  give(item: number, n: number): Promise<Given | null>;
  /** A TM or a held item off the ground, as a match's pickup takes it (br_loot.c): into
   *  the bag, then the party screen to teach it (the bag's GIVE screen to hold it) on
   *  the ROM's own field, from `onStart` until it is back. What it made of it, as give. */
  teach(item: number, onStart: () => void): Promise<Given | null>;
  /** What the trainer carries, as a bag left on the ground when they are out (POK-232):
   *  read in turn, after whatever was already going in. */
  spill(): Promise<{ items: { id: number; n: number }[]; money: number; mons: TeamRow[] }>;
  /** A fallen trainer's team, as the match opens it (br_loot.c): the bag set down before
   *  the hidden trainer, POKeMON chosen, and the ROM's own BAG screen (br_swap.h) with
   *  each of theirs made fresh at its species and level (MakeTaken, BrLevels_Settle).
   *  Ours on the left, theirs on the right, picks moved across. Resolves, back on the
   *  field, with the team left in the bag. `onStart` is when the screen is up, `onEnd` when
   *  the ROM is back on its own field (the page's to cover from then on). */
  team(mons: TeamRow[], name: string, onStart: () => void, onEnd?: () => void, pick?: { take: number; give?: number; all?: boolean }): Promise<TeamRow[]>;
  /** The START menu's row `action` (start_menu.c's MENU_ACTION_*: POKeMON 1, BAG 2, the
   *  trainer card 4), opened the way the match's PARTY button opens it (touch.ts): START,
   *  the cursor walked to the row, A -- all on the hidden field, the page keeping the
   *  screen until the row's own screen is up (`onStart`). Resolves back on the field, with
   *  whatever was used or moved kept: `up` false when the row would not open, and `said`
   *  what the hidden field told the player instead of a screen, for the page to say. */
  /** A row of the team's own, its screen walked unseen as far as `screen`. */
  reorder(a: number, b: number): Promise<void>;
  /** This one holds `item` now, 0 for nothing: what it held is not the bag's business here. */
  setHeld(slot: number, item: number): Promise<void>;
  /** This one knows `move` in `moveSlot`, its PP full: the page's write, as setHeld is. */
  setMove(slot: number, moveSlot: number, move: number, pp: number): Promise<void>;
  menu(action: number, onStart: () => void, onEnd: () => void, walk?: MenuWalk): Promise<{ up: boolean; said: string }>;
  /** Somebody else's battle, replayed on this ROM as the match's spectator replays it
   *  (br_spectate.c: a BSTART, its TURNs, a RESULT to finish), the trainer watched near
   *  the camera. `onStart` when the replay is on screen. Resolves back on the field (or
   *  when `feed` says stop), the hidden ROM put back as it was parked. */
  mirror(feed: MirrorFeed, onStart: () => void): Promise<void>;
  /** Where what this ROM publishes of its own battles goes (a BSTART, then its TURNs):
   *  to the relay, for whoever watches. */
  publish(to: ((m: SpMsg) => void) | null): void;
  /** Where my next battle is read to (battlereader.ts): the page sets it before the battle it
   *  starts, and the ROM's memory is read every frame of it, said as battlelog.ts events to
   *  `emit`, a third of a second at a time, ending with an `end`. It stands for one battle; null
   *  for none. Nothing on a patch without the symbols it reads. */
  logTo(to: { ctx: ReaderCtx; emit(events: BattleEvent[]): void } | null): void;
  /** What reading the last logged battle cost the page, per frame (battlereader.ts). */
  logStats(): ReaderStats | null;
  /** A screen the page put up (menu, team) closes now: B until it is back on the field
   *  (a challenge closes a menu in the match, br_netlink.c). */
  leave(): void;
  /** A new round: the team, bag and Pokédex the game booted with, after whatever is
   *  on the ROM now. */
  fresh(): Promise<void>;
  /** This one's four, as a mon just made has them: nobody's picks, each at its full PP. */
  dealMoves(slot: number, moves: { id: number; pp: number }[]): Promise<void>;
  /** A new match's seed (the national stand-ins on the routes are the match's). */
  reseed(seed: number): void;
  /** The match's seed, as a ball makes its mon from it (br_loot.c MakeTaken). */
  matchSeed(): number;
  /** The hour of the ROM's clock (gLocalTime), which an EEVEE evolves by. */
  localHour(): number;
  /** Money out of somebody's bag (br_loot.c's Take pays it). */
  addMoney(n: number): Promise<void>;
  /** One `item` out of the bag (a person wanted it); false when there is none. */
  take(item: number): Promise<boolean>;
  /** The money the trainer has. */
  money(): Promise<number>;
  /** The trainer's own (party, bag, Pokédex), as text for a reload to bring back. */
  save(): Promise<string>;
  /** Back from save()'s text. False when it would not read. */
  load(text: string): Promise<boolean>;
  /** A MART's sale: `n` of `item` into the bag the ROM's own way, `each` paid for every
   *  one that went in. How many did; 0 when they could not pay or nothing fitted. */
  buy(item: number, n: number, each: number): Promise<number>;
  /** The CENTER's heal (HealPlayerParty), on the team the next battle takes. */
  heal(): Promise<void>;
  /** What the team could do on the field now (room.ts FIELD_*). */
  field(): Promise<number>;
  /** The team as the results screen's hall of fame shows it. */
  fameTeam(): Promise<FameMon[]>;
  /** The same, now, from the team the last battle left (null before any): for the end of
   *  a battle, told before the battle's end is. */
  teamNow(): FameMon[] | null;
  /** The song for where the page's trainer is (music.ts), played by the hidden ROM
   *  between battles (br_music.h); null for none, and the ROM stands still between them. */
  music(ask: MusicAsk | null): void;
  /** A battle's song in place of the route's, while the page draws somebody's fight on the field
   *  (watch.ts): the player's ROM's own, played by its parked field's sound engine. Asked again
   *  until the ROM is singing; off, the route's comes back from the top. */
  fightSong(on: boolean): void;
  /** A sound of the field's (music.ts SE_*, MUS_* fanfares), played once by the hidden
   *  ROM on its field (gBrMusic.sound); nothing on a patch without it, or with no song. */
  sound(id: number): void;
  press(k: GbaKey): void;
  release(k: GbaKey): void;
  emu: Emulator;
}

function gen3(text: string): number[] {
  // A..Z, 0..9 and space: enough for a name card.
  const out: number[] = [];
  for (const ch of text.toUpperCase()) {
    const c = ch.charCodeAt(0);
    if (c >= 65 && c <= 90) out.push(0xbb + c - 65);
    else if (c >= 48 && c <= 57) out.push(0xa1 + c - 48);
    else out.push(0x00);
  }
  return out;
}

export interface RomFiles {
  emu: Emulator;
  rom: Uint8Array;
  sym: (name: string) => number;
  /** The same symbols as a table, for what names an address (emu/watchdog.ts). */
  table: ReadonlyMap<string, number>;
  /** The live game's version line: which ROM is in the tab, in seven characters, and
   *  STALE when br-version.json names another (app.ts buildLine). */
  version: string;
  /** The patched ROM's sha1, seven characters: what a room's battles run on (join's `r`). */
  romSha: string;
}

/** The player's ROM, patched, and its build's symbols. Dev: web/public/spike-rom/ when it
 *  is there. Otherwise the game's own way: the ROM the player picked on the main page
 *  (stored in this browser) with the published patch applied and checked. */
/** A dev sidecar's br-symbols.json, its hex strings as numbers. */
const asTable = (json: Record<string, string>) => new Map(Object.entries(json).map(([n, at]) => [n, Number(at)]));

/** `seen` gets the player's ROM as it lies on the device (retail, before the patch) as soon as
 *  there is one: the loading screen's ride is drawn from it. */
export async function loadRom(canvas: HTMLCanvasElement, say: (text: string) => void, pick: (emu: Emulator) => Promise<void>, devRom: string | null, seen: (rom: Uint8Array) => void = () => {}): Promise<RomFiles> {
  const emu = await Emulator.create(canvas);
  const devJson = (url: string) => fetch(url).then((r) => (r.ok && !r.headers.get('content-type')?.includes('html') ? r.json() : null), () => null) as Promise<Record<string, string> | null>;
  const dev = !import.meta.env.DEV || devRom ? null : await devJson('/spike-rom/br-symbols.json');
  if (dev) {
    const rom = new Uint8Array(await (await fetch('/spike-rom/rom.gba')).arrayBuffer());
    seen(rom);
    const romSha = (await sha1Hex(rom)).slice(0, 7);
    return { emu, rom, sym: (n) => Number(dev[n]), table: asTable(dev), version: `spike B · local build · rom ${romSha}`, romSha };
  }
  // No ROM on this device yet (or a dev `?rom=`, which always wins): ask for one.
  if (!emu.hasRom() || devRom) await pick(emu);
  seen(emu.readRom());
  // Dev: a local build stored as it is runs without a patch, on the sidecars
  // tools/br/dev-patch.sh writes next to it.
  if (import.meta.env.DEV && isPrePatched(emu.readRom())) {
    const sym = await devJson('/patch/br-symbols.json');
    if (!sym) { say('A local build needs tools/br/dev-patch.sh run first.'); throw new Error('no dev sidecars'); }
    const rom = emu.readRom();
    const romSha = (await sha1Hex(rom)).slice(0, 7);
    return { emu, rom, sym: (n) => Number(sym[n]), table: asTable(sym), version: `spike B · local build · rom ${romSha}`, romSha };
  }
  say('Applying the patch to your ROM…');
  const release = await loadCheckedRelease((patch) => applyPatch(emu.readRom(), patch));
  if (release.status !== 'ready') {
    say(`No patch published: ${release.reason}`);
    throw new Error(release.reason);
  }
  const symbols = release.symbols;
  const mine = (await sha1Hex(release.rom)).slice(0, 7);
  const want = (release.info.romSha1 ?? '').slice(0, 7);
  const build = !want || mine === want ? `rom ${mine}` : `rom ${mine} — STALE, build is ${want}`;
  return { emu, rom: release.rom, sym: (n) => symbols.get(n) ?? NaN, table: symbols, version: `spike B · patch ${release.info.patch} · shell ${release.info.shell.slice(0, 7)} · ${build}`, romSha: mine };
}

function applyPatch(source: Uint8Array, patch: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../src/patch/bps.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<PatchWorkerResponse>) => {
      worker.terminate();
      if (e.data.ok) resolve(e.data.result);
      else reject(new Error(e.data.error));
    };
    worker.onerror = (e) => {
      worker.terminate();
      reject(new Error(e.message || 'patch worker crashed'));
    };
    const request: PatchWorkerRequest = { source, patch };
    worker.postMessage(request, [source.buffer, patch.buffer]);
  });
}

/** `struct SaveBlock2` (include/global.h): the player's gender after the name. */
const SB2_GENDER = 8;

export async function bootRom({ emu, rom, sym }: RomFiles, seed: number, skinOf: () => number = () => 0): Promise<RomBattles> {
  const startMenu = startMenuTable(rom, sym('gBrStartMenu'));
  await emu.startBytes(rom);
  const box = new Mailbox(emu, sym('gBrMailbox'));

  // Power-on, then the boot block: a fresh game in Littleroot (0,9) at 5,8, no POKeMON
  // (a match's trainers catch their first in the Safari), name "YOU".
  await frames(emu, 30);
  // No song until the page asks for one: Littleroot's would play on the hidden field.
  const musicAt = sym('gBrMusic');
  if (!Number.isNaN(musicAt)) emu.bytes(musicAt, 2).set([MUSIC_ASKED | MUSIC_QUIET, 0]);
  // The trainer's own look (MY LOOK), as /classic/ boots with it (app.ts writeBootBlock):
  // gBrMySkin draws their pictures -- the battle's, the Hall of Fame's, the card's, the
  // MAP's icon -- and the gender is May's back for the second look.
  const mySkinAt = sym('gBrMySkin');
  const writeLook = () => {
    const skin = Math.max(0, Math.min(255, skinOf() | 0));
    if (!Number.isNaN(mySkinAt)) emu.write(mySkinAt, skin, 8);
    const sb2 = emu.read(sym('gSaveBlock2Ptr'), 32);
    if (sb2) emu.write(sb2 + SB2_GENDER, skin % 2, 8);
  };
  const boot = [BOOT_MAP_SAFARIKIT, skinOf() % 2, 0, 9, 5, 0, 8, 0, ...gen3('YOU'), 0xff];
  if (!Number.isNaN(mySkinAt)) emu.write(mySkinAt, skinOf() & 0xff, 8);
  emu.bytes(box.base + MAILBOX.OFF_BOOT, boot.length).set(boot);
  await frames(emu, 400);
  const match = sym('gBrMatch');
  emu.write(match, 2, 8); // mid-match: fights are allowed
  // The page's match seed: the national stand-ins on the routes are this match's
  // (BrZone_NationalOn), as the spots the page deals are (bots/patches.ts).
  emu.write(match + 8, seed >>> 0, 32);
  emu.write(sym('gNumSafariBalls'), SAFARI_BALLS, 8);
  await frames(emu, 2);
  // Parked: every battle starts from here and comes back to it. Whatever a battle leaves
  // on the hidden field -- a whiteout's walk home, a story flag -- is undone, so the next
  // one is never refused (review of #157). The party, the bag (prize money too) and the
  // Pokédex are carried (carry.ts).
  const parked = emu.snapshot();
  if (!parked) throw new Error('the core would not save a state');

  const fightAt = sym('gBrBotFight');
  const menuCbAt = sym('gMenuCallback');
  const netAt = sym('gBrNetlink');
  const askAt = sym('gBrWildAsk');
  const mainFunc = sym('gBattleMainFunc');
  const outcomeAt = sym('gBattleOutcome');
  const catchAt = sym('gBrCatch');
  const pendingAt = sym('gBrPendingCatch');
  const ringAt = sym('gBrRing');
  const levelsAt = sym('gBrLevels');
  // gBrTally (POK-416), carried with the trainer like the levels: every battle ends in the
  // parked boot snapshot, which would put the counts back to the boot's.
  const tallyAt = sym('gBrTally');
  const tallyOf = (u: Uint8Array) => { const v = new DataView(u.buffer, u.byteOffset, u.byteLength); return readTally((a, bits) => (bits === 8 ? v.getUint8(a) : bits === 16 ? v.getUint16(a, true) : v.getUint32(a, true)), 0); };
  const romView = new DataView(rom.buffer, rom.byteOffset, rom.byteLength);
  const mainAt = sym('gMain');
  const seatAt = sym('gBrMySeat');
  const spectAt = sym('gBrSpectate');
  const overworldCb = sym('CB2_Overworld');
  const objectsAt = sym('gObjectEvents');
  const avatarAt = sym('gPlayerAvatar');
  const partyAt = sym('gPlayerParty');
  const countAt = sym('gPlayerPartyCount');
  const save1 = sym('gSaveBlock1Ptr');
  const ballsAt = sym('gNumSafariBalls');
  const save2 = sym('gSaveBlock2Ptr');
  // gBattleMoves[move].pp, a move's PP before PP UPs. Its stride is found from POUND,
  // KARATE CHOP and DOUBLESLAP's 35, 25 and 10 rather than assumed.
  const movesAt = sym('gBattleMoves');
  const MOVE_PP = 4;
  const romByte = (at: number) => rom[(at - 0x08000000) >>> 0] ?? 0; // the cartridge, not RAM
  const moveSize = [12, 9].find((n) => [35, 25, 10].every((pp, i) => romByte(movesAt + (i + 1) * n + MOVE_PP) === pp)) ?? 12;
  const basePp = (move: number) => romByte(movesAt + move * moveSize + MOVE_PP);
  /** The trainer's own: party, bag and Pokédex, copied out of the ROM, and back in. The
   *  save blocks move at every battle's start, so each is found through its pointer. */
  const kept = () => {
    const s1 = emu.read(save1, 32), s2 = emu.read(save2, 32);
    return {
      count: emu.read(countAt, 8),
      party: emu.bytes(partyAt, PARTY_LEN).slice(),
      bag: emu.bytes(s1 + BAG_AT, BAG_LEN).slice(),
      key: emu.read(s2 + KEY_AT, 32),
      dex: emu.bytes(s2 + DEX2_AT, DEX2_LEN).slice(),
      seen1: emu.bytes(s1 + SEEN1_AT, SEEN_LEN).slice(),
      seen2: emu.bytes(s1 + SEEN2_AT, SEEN_LEN).slice(),
      // The rung the party was lifted to, and the rod it holds for it (br_levels.c).
      levels: emu.bytes(levelsAt, 8).slice(),
      tally: Number.isNaN(tallyAt) ? new Uint8Array(TALLY_LEN) : emu.bytes(tallyAt, TALLY_LEN).slice(),
      // The Safari's POKeBLOCKs and ROYALe BALLs, thrown down a round's opening.
      blocks: emu.bytes(s1 + BLOCKS_AT, BLOCKS_LEN).slice(),
      balls: emu.read(ballsAt, 8),
    };
  };
  const keep = (k: ReturnType<typeof kept>) => {
    const s1 = emu.read(save1, 32), s2 = emu.read(save2, 32);
    emu.write(countAt, k.count, 8);
    emu.bytes(partyAt, PARTY_LEN).set(k.party);
    emu.bytes(s1 + BAG_AT, BAG_LEN).set(rekey(k.bag, k.key, emu.read(s2 + KEY_AT, 32)));
    emu.bytes(s2 + DEX2_AT, DEX2_LEN).set(k.dex);
    emu.bytes(s1 + SEEN1_AT, SEEN_LEN).set(k.seen1);
    emu.bytes(s1 + SEEN2_AT, SEEN_LEN).set(k.seen2);
    emu.bytes(levelsAt, 8).set(k.levels);
    if (!Number.isNaN(tallyAt)) emu.bytes(tallyAt, TALLY_LEN).set(k.tally);
    emu.bytes(s1 + BLOCKS_AT, BLOCKS_LEN).set(k.blocks);
    emu.write(ballsAt, k.balls, 8);
  };
  /** Before a pause that copies the party (`kept`): the ROM done with it. A rung's lift
   *  runs over several frames (six mons' stats, evolutions and learnsets) and every field
   *  of a mon is read and written with it decrypted in place, so a frame can end halfway.
   *  Copied then and put back, its encrypted block is plain bytes: a BAD EGG, its ball and
   *  POKeRUS read from noise (Cam 11-01). Cut off there, the rest of the team stayed down
   *  a rung. The emulator must be running. */
  const partyDone = async () => {
    let was: PartySeen | null = null;
    const done = () => {
      const party = emu.bytes(partyAt, PARTY_LEN), count = emu.read(countAt, 8);
      const settled = partySettled(was, party, count);
      was = { party: party.slice(), count };
      return settled && emu.read(levelsAt + LEVELS_LIFTING, 8) === 0;
    };
    if (!done() && !await until(emu, done, 600)) console.warn('spike: the party is still being written after 10 s');
  };
  const send = (msg: Parameters<typeof packSlot>[0]) => {
    for (const s of packSlot(msg)) box.push(s.type, s.payload);
  };
  /** What the ROM said since the last call, whole (romport.ts's drain): a base slot and
   *  its continuations, unframed. One that will not read is skipped. */
  const drain = (handle: (m: Msg) => void) => {
    const raw = box.poll();
    for (let i = 0; i < raw.length;) {
      const group: BinarySlot[] = [raw[i++]];
      while (i < raw.length && (raw[i].type & BR_CONT_FLAG) !== 0) group.push(raw[i++]);
      let m: Msg;
      try { const w = reassembleSlots(group); m = unpackSlot(w.type, w.payload); } catch { continue; }
      handle(m);
    }
  };

  const moneyOf = (k: ReturnType<typeof kept>) => (new DataView(k.bag.buffer, k.bag.byteOffset).getUint32(0, true) ^ k.key) >>> 0;
  const giveNow = async (item: number, n: number): Promise<Given | null> => {
    if (broken) return null;
    const before = kept();
    // br_loot.c's HandleGive: straight into AddBagItem when no bag of ours is waiting.
    lay();
    emu.resume();
    // Nothing of it is seen or heard: the frames it waits on go at HURRY_SPEED (Cam, 11-09, "delays when
    // picking up an item": a bag of eight rows was 0.8 s at the ROM's own speed on a desktop).
    hurryOn();
    send({ t: 'give', items: [{ id: item, n }] });
    await until(emu, () => box.pending() === 0, 60);
    await frames(emu, 1);
    await partyDone();
    hurryOff();
    emu.pause();
    const after = kept();
    // Back to parked with what it left, as after a battle: a refusal's NO ROOM box and
    // the frames it ran are not where the next battle starts.
    if (!repark(true)) broken = true;
    else keep(after);
    carried = last = after;
    const got = arrived(before, after);
    const used = after.party.some((b, i) => b !== before.party[i]);
    return got.items.length || got.money || used ? { ...got, used } : null;
  };

  // A battle of ours, as the ROM publishes it for a spectator (BrSpectate_Publishing).
  let publishTo: ((m: SpMsg) => void) | null = null;
  // ...and the battle read off the ROM's memory for a watcher, for the next battle only.
  let logOut: { ctx: ReaderCtx; emit(events: BattleEvent[]): void } | null = null;
  let lastLog: ReaderStats | null = null;
  // gSpeciesInfo's genderRatio (0x1C bytes a species, at 0x10), from the cartridge: 0xFF has none,
  // 0xFE is always female, 0 always male, else the personality's low byte against it.
  const speciesInfoAt = sym('gSpeciesInfo');
  const genderOf = (species: number, personality: number) => {
    const ratio = romByte(speciesInfoAt + species * 0x1c + 0x10);
    return ratio === 0xff ? 2 : ratio === 0xfe ? 1 : ratio === 0 ? 0 : (personality & 0xff) >= ratio ? 0 : 1;
  };
  const readerSyms = () => {
    const s = { mons: sym('gBattleMons'), partyIdx: sym('gBattlerPartyIndexes'), text: sym('gDisplayedStringBattle'), player: partyAt, enemy: sym('gEnemyParty'),
      count: sym('gBattlersCount'), mainFunc, flags: sym('gBattleTypeFlags'), positions: sym('gBattlerPositions'), move: sym('gCurrentMove'), menu: sym('gBrBattle') + BATTLE_MENU_AT, save2 };
    return [s.mons, s.partyIdx, s.text, s.player, s.enemy].every((a) => a !== undefined && !Number.isNaN(a)) ? s : null;
  };
  // ...and a duel's link blocks, to the trainer it is with: whichever drain hears them.
  let blocksTo: ((seq: number, data: number[]) => void) | null = null;
  // ...and a PICKUP the battle's own kick waits on (a legendary's claim): the drain above
  // runs first, so it hands them on.
  let pickupTo: ((m: Extract<Msg, { t: 'pickup' }>) => void) | null = null;
  const published = (m: Msg) => {
    if (m.t === 'bstart' || m.t === 'turn') publishTo?.({ t: m.t, battle: m.battle, data: m.data });
    else if (m.t === 'bt') blocksTo?.(m.seq, m.data);
    else if (m.t === 'pickup') pickupTo?.(m);
  };

  /** One battle: `kick` asks for it, `going` says the ROM took it, `over` that it is back
   *  on the field. The page gets the screen at the battle's first frame (onStart) and
   *  never before, so the hidden field never shows through. */
  let broken = false;
  let fighting = false;
  /** abort() counts up; a fight is aborted when it was asked for before the last one (onCore). */
  let abortGen = 0;
  let turnGen = 0;
  const aborted = () => abortGen !== turnGen;
  /** buzzer() set the Zone's phase under a battle: PLAY's again once it ends. */
  let buzzed = false;
  let phase = 1;
  /** The ring as the ROM should see it on its field or in a battle. */
  let seedNow = seed >>> 0;
  let safari = false;
  const lay = (fog = false, at = phase) => {
    emu.bytes(ringAt, 10).set(ringBytes(at, fog));
    emu.write(match + 8, seedNow, 32);
  };
  // The trainer a duel is with left before its turn on the ROM came.
  let foeLeft = false;
  let carried: ReturnType<typeof kept> | null = null;
  // The bag as it last stood, a lost battle's included: what a trainer who is out leaves
  // is what they had at the end, not the bag a loss puts the team back to (as BrMatch_Out
  // reads it, after the battle).
  let last: ReturnType<typeof kept> | null = null;
  // MY STATS' favourites, out of gBrTally's small tables after every battle (carry.ts drainFavourites).
  let favourites = emptyFavourites();
  // A screen the page opened (a menu row, a bag's team) asked to close.
  let leaving = false;
  const onField = () => ((emu.read(mainAt + 4, 32) & ~1) >>> 0) === overworldCb;
  /** The screen the ROM went to is drawn: no fade under way and none held. Off the field
   *  is not yet up -- Emerald fades its own (hidden) field out, then the new screen in from
   *  black -- and the page showing it then showed a bedroom and a black box (Cam's 10-31
   *  recording, 6:24). */
  const paletteAt = sym('gPaletteFade');
  const fade = () => fadeOf(emu.read(paletteAt + FADE_Y_WORD, 16), emu.read(paletteAt + FADE_COLOR_WORD, 16));
  /** Its fade in seen through: begun (a screen sets itself up, palettes dark, with no fade
   *  running for a few frames first) and done. One that never fades waits FADE_IN_WAIT. */
  // A screen's fades, and all that comes before the page shows it, run at HURRY_SPEED and
  // quiet: from a tap to the PARTY was 1.46 s (Cam, 2026-11-01, "there is always a delay").
  const hurryOn = () => { emu.setSpeed(HURRY_SPEED); quieten(true); };
  const hurryOff = () => { emu.setSpeed(1); quieten(false); };
  let unseenOn = false;
  const settled = async () => {
    if (Number.isNaN(paletteAt)) return;
    hurryOn();
    await until(emu, () => fade().active, FADE_IN_WAIT);
    await until(emu, () => { const f = fade(); return !f.active && f.y === 0; }, 90);
    hurryOff();
  };
  /** Any fade from here until the call it returns, where `when` says: at HURRY_SPEED and quiet. */
  const briskFades = (when: () => boolean = () => true) => {
    let on = false;
    const off = emu.onFrame(() => {
      const now = fade();
      const f = (now.active || now.y > 0) && when(); // and a screen held black while the next one loads
      if (f === on) return;
      on = f;
      if (f) hurryOn(); else hurryOff();
    });
    return () => { off(); if (on) hurryOff(); };
  };
  /** Until the screen the player is on is closed and the field has settled: B a few times
   *  a second once leave() asks for it. */
  const backOnField = async () => {
    let n = 0;
    const calm = briskFades();
    await until(emu, () => {
      if (leaving && !(n++ % 6)) { emu.press('b'); } else if (leaving && n % 6 === 3) emu.release('b');
      return onField();
    }, Infinity);
    calm();
    emu.release('b');
  };
  const taskFn = sym('Task_HandleChooseMonInput'), tasksAt = sym('gTasks');
  /** The page has the keys while it answers for the ROM: a press of the player's would be an answer. */
  let romDeaf = false;
  /** struct Task: 16 of them, 40 bytes, func first and isActive after it. */
  const choosing = () => {
    if (taskFn === undefined || tasksAt === undefined) return false;
    for (let i = 0; i < 16; i++) {
      if (emu.read(tasksAt + i * 40 + 4, 8) && ((emu.read(tasksAt + i * 40, 32) ^ taskFn) & ~1) === 0) return true;
    }
    return false;
  };
  /** gBrPartyScreen: a pointer in the ROM to the party screen's callback. */
  const partyScreen = () => {
    const at = sym('gBrPartyScreen');
    return at === undefined ? undefined : new DataView(rom.buffer, rom.byteOffset).getUint32(at - 0x08000000, true);
  };
  const screenIs = (cb: number | undefined) => cb !== undefined && ((emu.read(sym('gMain')! + 4, 32) ^ cb) & ~1) === 0;
  const walkMenu = async (walk: MenuWalk, onStart: () => void, onEnd: () => void) => {
    hurryOn();
    await pickLoop(walk.slot, walk.move, onStart, onEnd);
  };
  /** The ROM's BAG and party, unseen, until the field: who gets it, which move, and each line
   *  pressed past. A screen that is the ROM's alone is shown once it has come to rest. */
  const pickLoop = async (slot: number | undefined, move: number | undefined, onStart: () => void, onEnd: () => void) => {
    hurryOn();
    // These count the page's frames, which at HURRY_SPEED are eight of the ROM's: a line pressed past
    // every 30 was half a second of nothing on the player's screen (Cam, 11-02: "Why did that take
    // forever? Is this another hidden cutscene?": 4.1 s from a TM's who to the field).
    const LINE_EVERY = 6;
    const bagCb = sym('CB2_BagMenuRun');
    const partyCb = partyScreen();
    let sent = slot === undefined, moves = move ?? -1, n = 0, settledFor = 0, was = 0, showing = false;
    const forgetAt = sym('gBrForgetMove');
    let forgetting = false, script: GbaKey[] = [], pressedKey: GbaKey | null = null, aInBag = 0;
    const press = (k: GbaKey, every: number) => {
      if (n % every === 0) emu.press(k);
      else if (n % every === 3) emu.release(k);
    };
    await until(emu, () => {
      n++;
      if (onField()) return true;
      const inBag = screenIs(bagCb), inParty = screenIs(partyCb);
      if (!inBag && !inParty) {
        // A move to forget: the windows' to ask, and the ROM's screen walked on their answer.
        const forget = forgetAt === undefined ? 0 : emu.read(forgetAt, 16);
        if (forget && !forgetting && romAsks.forget && !fade().active) {
          forgetting = true;
          hurryOff();
          // The ROM's own forget screen closing, its lines after, are as unseen as the rest.
          // No move given up is the new one's row, the fifth, and A: Gen 3's forget screen has no
          // cancel. B there left its screen up, unseen and unanswered, under the page's (Cam, 11-16:
          // a TM's forget cancelled hung the screen). Its "stop trying to teach?" is pressed past below.
          void romAsks.forget(emu.read(partyMenuAt + 9, 8), forget).then((row) => { script = [...Array(row === null ? 4 : row).fill('down'), 'a']; n = 0; hurryOn(); });
        }
        if (forgetting) {
          if (script.length && n % 12 === 0 && !fade().active) { const k = script.shift()!; emu.press(k); pressedKey = k; n = 1; }
          else if (pressedKey && n === 4) { emu.release(pressedKey); pressedKey = null; }
          return false;
        }
        // An evolution, say: the ROM's alone, once it has come to rest.
        const cb = emu.read(sym('gMain')! + 4, 32);
        settledFor = cb === was && !fade().active ? settledFor + 1 : 0;
        was = cb;
        if (!showing && settledFor > 40) { showing = true; hurryOff(); onStart(); }
        return false;
      }
      if (forgetting) { forgetting = false; hurryOn(); }
      if (showing) { showing = false; onEnd(); hurryOn(); }
      settledFor = 0;
      if (inParty) {
        if (!sent && choosing() && !fade().active) {
          emu.write(partyMenuAt + 9, slot!, 8);
          sent = true;
          n = 0;
          emu.press('a');
        } else if (sent && moves >= 0 && n > 40) {
          // An ETHER's "restore which move?": down to it, and on with A below.
          if (moves > 0) press('down', 12);
          if (moves > 0 && n % 12 === 3) moves--;
          if (moves === 0) { press('a', 30); if (n % 30 === 3) moves = -1; }
        } else if (sent && moves < 0) press('a', LINE_EVERY);
      } else if (n > 12 && !fade().active && !emu.read(sym('gBrBag')!, 16)) {
        // A TM has its "Booted up a TM" and "Contains..." in the bag before it asks who: pressed
        // past, though not for ever. Back from the party, or an item the bag refused, B shuts it.
        if (!sent && aInBag < 40) {
          if (n % LINE_EVERY === 0) aInBag++;
          press('a', LINE_EVERY);
        } else press('b', LINE_EVERY);
      }
      return false;
    }, 3000);
    for (const k of ['a', 'b', 'down'] as GbaKey[]) emu.release(k);
    if (showing) onEnd();
    hurryOff();
  };
  /** The windows have a catch's answer: past the ROM's line and through its party, unseen, at
   *  HURRY_SPEED. False if it never got there. */
  const answerRelease = async (slot: number | null) => {
    hurryOn();
    const partyCb = partyScreen();
    const picks: GbaKey = slot === null ? 'b' : 'a';
    let n = 0, inParty = false;
    const press = (k: GbaKey, every: number) => {
      if (n % every === 0) emu.press(k);
      else if (n % every === 3) emu.release(k);
    };
    const done = await until(emu, () => {
      n++;
      if (!emu.read(catchAt, 8)) return true;
      if (screenIs(partyCb)) {
        if (!inParty) { inParty = true; emu.release('a'); n = 0; }
        // Pressed again until it is taken: the box closing is the task moving on.
        if (choosing() && !fade().active) {
          if (slot !== null) emu.write(partyMenuAt + 9, slot, 8);
          press(picks, 30);
        }
      } else if (!inParty) press('a', 12);
      return false;
    }, 1800);
    for (const k of ['a', 'b'] as GbaKey[]) emu.release(k);
    hurryOff();
    return done;
  };
  /** The parked field made to stand where `look` says, for the MAP's player icon
   *  (region_map.c InitMapBasedOnPlayerLocation): the section, and a spot on the parked
   *  map's own layout that its sum lands on the cell. Undone by the restore after. */
  const partyMenuAt = sym('gPartyMenu');
  // One thing at a time on the ROM: a battle asked for while an item goes in waits for it.
  let queue: Promise<unknown> = Promise.resolve();
  // FAST text and no battle scene, as br_boot.c parks the ROM.
  let paceBits = 2 | 0x400;
  // Turns under way: started and not yet ended (bleed, below, needs to know).
  let turning = 0;
  const inTurn = <T>(f: () => Promise<T>): Promise<T> => {
    const g = async () => { turning++; try { return await f(); } finally { turning--; } };
    const run = queue.then(g, g);
    queue = run.catch(() => undefined);
    return run;
  };

  // Route music (br_music.h): between turns the hidden ROM runs on, on its parked field,
  // and its sound engine plays the song the page asks for. A turn that uses the ROM stops
  // it and puts the parked state back first (the field it idled on is not where a battle
  // starts), carrying the sound engine across so the song goes on. After a battle, a
  // replay or the parade it starts again from the top, as Emerald's does.
  const sounds: [number, number][] = [];
  const carryAt = sym('gBrSoundCarry');
  if (!Number.isNaN(musicAt) && !Number.isNaN(carryAt))
    for (let at = carryAt - ROM_BASE; romView.getUint32(at, true); at += 8) sounds.push([romView.getUint32(at, true), romView.getUint32(at + 4, true)]);
  let tune: MusicAsk | null = null;
  let fightSong = false;
  let fightStep = 0;
  const fightHeader = sounds.length ? romView.getUint32(sym('gSongTable') - ROM_BASE + 8 * MUS_VS_TRAINER, true) : 0;
  // Running between turns; and run since the parked state was last put back.
  let singing = false;
  let idled = false;
  let turns = 0;
  const writeTune = () => {
    if (!tune) return;
    const want = [tune.asked, tune.how, tune.group, tune.num, tune.x & 0xff, (tune.x >> 8) & 0xff];
    const now = emu.bytes(musicAt, want.length);
    if (want.some((v, i) => now[i] !== v)) now.set(want);
  };
  /** Back to parked; `sound` carries the sound engine across, so the song goes on. */
  const repark = (sound: boolean): boolean => {
    const held = sound ? sounds.map(([at, n]) => emu.bytes(at, n).slice()) : [];
    if (!emu.restore(parked!)) return false;
    held.forEach((b, i) => emu.bytes(sounds[i][0], b.length).set(b));
    writeLook();
    return true;
  };
  const hush = () => {
    if (singing) emu.pause();
    singing = false;
    if (!idled) return;
    idled = false;
    if (!repark(true)) broken = true;
    else if (carried) keep(carried);
  };
  const sing = () => {
    if (broken || singing || turns || !tune || !sounds.length) return;
    writeTune();
    emu.resume();
    singing = idled = true;
  };
  /** A turn that runs the ROM: from the parked state, the song held meanwhile. A turn
   *  that ends some way other than its own put-back is put back before the next. */
  const onCore = <T>(f: () => Promise<T>): Promise<T> => {
    // An abort() made after this was asked for is for this one too, however long it waits.
    const asked = abortGen;
    return inTurn(async () => {
      turnGen = asked;
      return onTurn(f);
    });
  };
  const onTurn = async <T>(f: () => Promise<T>): Promise<T> => {
    turns++;
    hush();
    try { return await f(); } finally { turns--; idled = true; sing(); }
  };
  /** The volume the page last asked for (its MUTE), so a hurried start can go quiet and
   *  come back to it. Asked for while quiet, it waits: Sound on during a catching up was the
   *  song at eight times (POK-394). */
  let volume = 100;
  let quiet = false;
  const setVolume = emu.setVolume.bind(emu);
  emu.setVolume = (v: number) => { volume = v; if (!quiet) setVolume(v); };
  const quieten = (on: boolean) => { quiet = on; setVolume(on ? 0 : volume); };
  /** rom.fieldWeather's, for the next battle. gWeatherPtr is a const in the cart, pointing at it. */
  let weatherNext = 0;
  const weatherPtr = sym('gWeatherPtr') - 0x8000000;
  const weatherAt = (((rom[weatherPtr] | (rom[weatherPtr + 1] << 8) | (rom[weatherPtr + 2] << 16) | (rom[weatherPtr + 3] << 24)) >>> 0) + WEATHER_CURR);
  async function battle(fog: boolean, kick: () => void, going: () => boolean, over: () => boolean, onStart: () => void, after: () => Omit<Fought, 'ok'>, hurry = true): Promise<Fought> {
    if (broken) throw new Error('the parked ROM could not be restored');
    // Stopped by the stuck-fight net while it waited its turn: it never starts.
    if (aborted()) { logOut = null; return { ok: false, outcome: 0, species: 0, level: 0, stalled: true }; }
    // Every battle from one state would roll the same: a fresh draw each time.
    emu.write(sym('gRngValue'), (Math.random() * 2 ** 32) >>> 0, 32);
    emu.write(mainFunc, 0, 32);
    // The room's pace on SaveBlock2's options (0x14: text speed bits 0-2, battle scene
    // off bit 10), as BrMatch's start writes the live match's.
    const opts = emu.read(save2, 32) + OPTIONS_AT;
    emu.write(opts, (emu.read(opts, 16) & ~0x407) | paceBits, 16);
    // Fought in the fog (br_ring.h): a ring with fog everywhere, so the hidden ROM's own
    // map is outside it. The fog hurts each mon on the field a tenth at every turn's end
    // and can knock it out, as in every fog battle (BrRing_FogEndTurn, HBR-11). None: no
    // ring. The ROM asks the ring again each turn, so fogNow() reaches a battle under way.
    // The rung the fight starts at is the rung it ends at: a phase that moves meanwhile
    // lifts the party at the next thing on the ROM, not on the field the loss left
    // (lifted there, after the OUT, the team came back a bad egg).
    const at = phase;
    lay(fog, at);
    fighting = true;
    // Held every frame up to the switch-in: the ring's own ApplyWeather sets the hidden map's.
    const nextWeather = weatherNext;
    weatherNext = 0;
    const weatherOff = nextWeather ? emu.onFrame(() => emu.bytes(weatherAt, 2).set([nextWeather, nextWeather])) : () => undefined;
    emu.resume();
    // A frame on the new ring before the ask: br_main.c runs BrWild_Tick before
    // BrLevels_Tick, so a wild asked on the frame the rung moves rolls at the old one.
    await frames(emu, 2);
    const t0 = performance.now();
    let n = 0;
    const count = emu.onFrame(() => { n++; });
    // Whatever else the ROM says meanwhile is nobody's here (a duel takes its blocks first),
    // but the mon a catch with a full party let go (BrLoot_Released): nothing leaves the match.
    const released: TeamRow[] = [];
    // The HP of the one the windows chose to make room, read before the ROM puts the catch in its
    // slot (br_catch.c BrCatch_Apply): it goes down with it (Cam, 11-11).
    let goneHp: { hp: number; maxHp: number } | undefined;
    let foe: Fought['foe'];
    let spent: number[] | undefined;
    // The battle read for a watcher, from before it starts to its end (once only: a battle's own).
    const out = logOut;
    logOut = null;
    const syms = out ? readerSyms() : null;
    const reader = out && syms ? new BattleReader(emu, syms, { ...out.ctx, genderOf }, out.emit, () => performance.now()) : null;
    const readerOff = reader ? emu.onFrame(() => reader.frame()) : () => undefined;
    // The foe's team as the first menu finds it, whole and at the rung: the ROM zeroes gEnemyParty at the
    // fight's end, and a leader's team is what drops for whoever beat them (room.ts leaderDrops).
    let foeTeam: { sp: number; lv: number }[] | undefined;
    const foeOff = emu.onFrame(() => {
      if (foeTeam || !emu.read(sym('gBrBattle') + BATTLE_MENU_AT, 8)) return;
      // Six slots, the empty ones skipped: gEnemyPartyCount is not always set for a trainer's party.
      const t = teamOf(emu.bytes(sym('gEnemyParty'), PARTY_LEN), 6);
      if (t.length) foeTeam = t.map((m) => ({ sp: m.species, lv: m.level }));
    });
    const pub = emu.onFrame(() => drain((m) => {
      // Only BrLoot_Released's rows (BR_LOOT_KEY_FREED keys): br_legend.c's PutBack sends the
      // legendary back under my seat in the same shape, with the event's own key, and reading
      // that as a release laid a second one beside me after every run from it (#441).
      if (m.t === 'spill' && m.seat === ME && !m.bag) for (const r of m.mons) { if (isReleasedKey(r.key)) released.push({ species: r.species, level: r.level, ...goneHp }); }
      else if (m.t === 'party' && m.seat === FOE_SEAT) foe = m.mons.map((r) => ({ hp: r.hp, maxHp: r.maxHp }));
      else if (m.t === 'spent' && m.seat === FOE_SEAT) spent = m.items;
      else published(m);
    }));
    // The swirl is off the hidden field, nobody sees it, and the intro is quick (br_battle.c
    // BrBattle_HurryIntro): the first menu was 7.7 s after the step (Cam, 11-01).
    if (hurry) emu.write(sym('gBrBattle') + BATTLE_HURRY, 1, 8);
    emu.write(sym('gBrBattle') + BATTLE_AUTO_TEXT, 1, 8);
    kick();
    // The card and the ask run on the hidden field, which nobody sees: at HURRY_SPEED and
    // quiet, so the battle is up in a beat and not a second and a half later with the
    // player standing still (Cam, 10-31). Not a link battle: its blocks keep the other
    // side's time.
    if (hurry) { emu.setSpeed(HURRY_SPEED); quieten(true); }
    let shown = false;
    try {
      const took = await until(emu, () => going() || aborted(), 600);
      // Emerald's battle loop: set once the battle screen itself runs, after the swirl
      // that is drawn over the hidden ROM's own field.
      // A refused ask (DONE at once: no table for that spot) never draws a battle.
      shown = took && !aborted() && !over() && await until(emu, () => emu.read(mainFunc, 32) !== 0 || aborted(), 600) && !aborted();
      if (!shown && !aborted()) console.warn('spike: no battle', { took, ask: [...emu.bytes(askAt, 8)], fighting: emu.read(fightAt + 2, 8), callback2: emu.read(sym('gMain') + 4, 32).toString(16) });
    } finally {
      if (hurry) { emu.setSpeed(1); quieten(false); }
    }
    count();
    lastStart = { ms: performance.now() - t0, frames: n };
    let result: Fought = { ok: false, outcome: 0, species: 0, level: 0 };
    let stopped = false;
    // A catch with a full party: the windows, from the moment the battle has gone (br_catch.c
    // parks it there and asks back on the field), so the hidden field and its "Your party is
    // full." are nobody's to see (Cam, 11-02: new windows everywhere), nor the pad's to press.
    const asked = { answer: null as Promise<number | null> | null };
    const battleCb = sym('BattleMainCB2');
    const release = romAsks.release;
    const stopAsking = shown && release ? emu.onFrame(() => {
      if (!emu.read(catchAt, 8) || screenIs(battleCb)) return;
      stopAsking();
      romDeaf = true;
      for (const k of ALL_KEYS) emu.release(k);
      quieten(true);
      asked.answer = release(emu.bytes(pendingAt, 100).slice());
    }) : () => undefined;
    // However long it takes: a battle is never pulled out from under the player.
    if (shown) {
      onStart();
      // Seen from here, so at the game's own speed from here (Cam, 11-02: "once something is about
      // to paint onto the screen for the first time, the animation should be normal"). The quick
      // steps were for what nobody sees; the fades of its end are hurried again, and only those. A
      // ball opening and some moves fade the battle's palettes too, and went eight times as fast
      // for as long as the fade ran (Cam, 11-04: "a quick speed up there as the ball catches").
      let calm: () => void = () => undefined;
      let unarmed: () => void = () => undefined;
      if (hurry) {
        emu.write(sym('gBrBattle') + BATTLE_HURRY, 0, 8);
        unarmed = emu.onFrame(() => {
          if (!emu.read(sym('gBrBattle') + BATTLE_MENU_AT, 8)) return;
          unarmed();
          calm = briskFades(() => emu.read(sym('gBattleOutcome'), 8) !== 0);
        });
      }
      // ...but for the stuck-fight net (stuck.ts), which ends one that never reached its menu.
      await until(emu, () => over() || aborted(), Infinity);
      unarmed();
      calm();
      if (unseenOn) { unseenOn = false; hurryOff(); }
      weatherOff();
      if (buzzed) { emu.write(match, BR_PHASE_PLAY, 8); buzzed = false; }
      // The ring is the battle's: back on the field nothing of it is left to bleed the
      // hidden ROM's party while a catch prompt waits.
      fighting = false;
      lay(false, at);
      // Stopped: no winner, no result. The team and bag are `carried`, as they were before it.
      stopped = !over();
    }
    if (shown && !stopped) {
      result = { ok: true, ...after(), released, ...(foe ? { foe } : {}), ...(spent?.length ? { spent } : {}), ...(foeTeam ? { team: foeTeam } : {}) };
      // The end of the fight, said at once: a catch's prompt after it can take a while. Won or
      // caught, the page's trainer; lost, the foe's seat (none for a wild one); a run, nobody.
      if (reader && out) reader.finish(result.outcome === 1 || result.outcome === CAUGHT_OUTCOME ? out.ctx.me.seat : result.outcome === LOST ? out.ctx.foe.seat : 0);
      // A catch with a full party: back on its field the ROM asks which one makes room
      // (br_catch.c). The player answers it on the ROM's screen, as in a match.
      // Ten seconds with the prompt never put up (asked, byte 1, still 0) is a stall, not
      // a slow thumb.
      if (!await until(emu, () => emu.read(catchAt, 8) === 0 || emu.read(catchAt + 1, 8) !== 0, 600))
        console.warn('spike: a catch is still waiting for its prompt after 10 s', { catch: [...emu.bytes(catchAt, 8)], callback2: emu.read(sym('gMain') + 4, 32).toString(16) });
      // The windows ask and the ROM's own screen is walked on the answer. Lost on the way, the
      // player has the ROM's screen and the keys back rather than a trainer stood there for good.
      const slot = asked.answer ? await asked.answer : null;
      if (slot !== null && slot >= 0 && slot < 6) goneHp = hpAt(emu.bytes(partyAt, PARTY_LEN), slot);
      if (asked.answer && !await answerRelease(slot)) {
        console.warn('spike: a catch\'s answer did not get through', { catch: [...emu.bytes(catchAt, 8)], callback2: emu.read(sym('gMain') + 4, 32).toString(16) });
        romDeaf = false;
        onStart();
      }
      await until(emu, () => emu.read(catchAt, 8) === 0, Infinity);
      // A loss is a whiteout: in a match the trainer is out. Here the team goes back to
      // how it came in (the ring and elimination are the match's, later).
      await partyDone();
      const now = kept();
      if (!Number.isNaN(tallyAt)) {
        now.tally = drainFavourites(now.tally, favourites);
        emu.bytes(tallyAt, TALLY_LEN).set(now.tally);
      }
      last = now;
      if (result.outcome !== LOST && result.outcome !== DREW) carried = now;
      // The counts stand either way: a lost battle was still fought (MY STATS).
      else carried = { ...(carried ?? start), tally: now.tally };
    }
    if (stopped || (!result.ok && aborted())) result = { ok: false, outcome: 0, species: 0, level: 0, stalled: true };
    stopAsking();
    romDeaf = false;
    fighting = false;
    weatherOff();
    pub();
    foeOff();
    readerOff();
    if (reader) { reader.finish(0); lastLog = reader.stats; }
    await partyDone();
    emu.pause();
    // A ROM that could not be put back would start the next battle from whatever this
    // one left on its field: no more battles from it.
    if (!repark(false)) broken = true;
    else if (carried) keep(carried);
    return result;
  }

  // What a new round starts from: the parked game's own.
  const start = kept();

  return {
    emu,
    press: (k) => { if (!romDeaf) emu.press(k); },
    release: (k) => { if (!romDeaf) emu.release(k); },
    sound(id) {
      // Only while the song plays: a ROM standing still would play it when it next ran.
      // Nor while a battle's song is starting, silent anyway: the ROM takes one request at a time,
      // and one of the song's lost to this left the route's playing for the whole fight.
      if (fightSong && fightStep < 3) return;
      if (sounds.length && tune && singing && !turns) emu.write(musicAt + 10, id & 0xffff, 16);
    },
    fightSong(on) {
      if (!sounds.length) return;
      if (!on) {
        if (!fightSong) return;
        fightSong = false;
        fightStep = 0;
        // Nothing holds it now: BrMusic_Tick finds the wrong song playing and puts the route's on.
        emu.write(musicAt + 8, 0, 8);
        quieten(false);
        return;
      }
      if (!singing || turns) return;
      // Running tracks alone don't say it: the route's are running too.
      const songOn = (emu.read(sounds[1][0], 32) >>> 0) === fightHeader;
      if (fightStep === 3) {
        if (songOn) return;
        fightStep = 0;
      }
      fightSong = true;
      // br_music.c has no way to ask for a battle's song, but gBrMusic.sound is PlaySE, which starts
      // any song by its number on that song's player (sound.c). BrMusic_Tick would put the route's
      // straight back, in the same call: it reads a song just started as stopped, until the next
      // VBlank. So: a fanfare first, silent, whose task holds that off for its 160 frames; then the
      // song; then, with its tracks running, `waiting` up, which holds it for as long as it plays.
      const taken = emu.read(musicAt + 10, 16) === 0;
      if (fightStep === 0) {
        quieten(true);
        emu.write(musicAt + 10, MUS_HEAL, 16);
        fightStep = 1;
      } else if (fightStep === 1 && taken) {
        emu.write(musicAt + 10, MUS_VS_TRAINER, 16);
        fightStep = 2;
      } else if (fightStep === 2 && taken) {
        if (!songOn) fightStep = 0;
        else if (emu.read(sounds[1][0] + 4, 32) & 0xffff) {
          emu.write(musicAt + 8, 1, 8);
          quieten(false);
          fightStep = 3;
        }
      }
    },
    music(ask) {
      tune = ask;
      if (!sounds.length) return;
      if (turns) { if (ask) writeTune(); return; }
      if (!ask) { if (singing) emu.pause(); singing = false; return; }
      // Held through a fight song: a new song asked for would end it.
      if (singing) { if (!fightSong) writeTune(); }
      else sing();
    },
    fight(name, mons, skin, onStart, fog = false, lines, items) {
      // The path a bot fight takes: its card, its ghost beside us, its challenge. All three
      // go on the ring in one go, on purpose: the ROM reads the ring in order, so the card
      // is staged before the CHALLENGE that needs it (the fight is up in ~80 frames).
      return onCore(() => battle(fog, () => {
        // Its lines first: the intro after "would like to battle!", the win or lose at the end.
        if (lines) for (const m of voice(FOE_SEAT, lines)) send(m);
        // With what it may spend in there (POK-237): br_bot.c hands the AI four at most.
        send({ t: 'trainer', seat: FOE_SEAT, name, mons, ...(items?.length ? { items: items.slice(0, 4) } : {}) });
        send({ t: 'place', v: PROTOCOL, seat: FOE_SEAT, map: { group: 0, num: 9 }, x: 20, y: 8, f: 1, st: 'alive', sprite: String(skin) });
        send({ t: 'challenge', seat: FOE_SEAT, opponent: ME, nonce: 0 });
      }, () => emu.read(fightAt + 2, 8) === 1, () => emu.read(fightAt + 2, 8) === 0, onStart,
      () => ({ outcome: emu.read(outcomeAt, 8), species: 0, level: 0 })));
    },
    seeThrough(on) {
      const at = sym('gBrSeeThrough');
      if (Number.isNaN(at)) return false;
      emu.write(at, on ? 1 : 0, 8);
      return on && emu.read(at + 1, 8) > 0;
    },
    picture(out) {
      return emu.lcdPixels(out);
    },
    pace(textSpeed, animations) {
      paceBits = Math.max(0, [1, 3, 5].indexOf(textSpeed)) | (animations ? 0 : 0x400);
    },
    tally() {
      // The trainer's own counts, as the last battle left them (the ROM sits in the boot
      // snapshot between battles).
      return Number.isNaN(tallyAt) ? null : withFavourites(tallyOf((carried ?? kept()).tally), favourites);
    },
    bleed() {
      const bite = () => {
        if (broken) return 0;
        const n = emu.read(countAt, 8);
        let alive = 0;
        for (let i = 0; i < n; i++) {
          const at = partyAt + i * 100;
          let hp = emu.read(at + 86, 16);
          if (!hp) continue;
          hp -= Math.min(hp, Math.max(1, Math.floor(emu.read(at + 88, 16) / 10)));
          emu.write(at + 86, hp, 16);
          if (hp) alive++;
          else emu.write(at + 80, 0, 32); // a fainted mon has no status (Bleed)
        }
        return alive;
      };
      // A turn is under way (the ROM's BAG or party screen is up): a bite queued behind it
      // waited until it closed, so a trainer sitting in one never died in the fog (Cam, 11-16:
      // "There should never be a menu or situation that prevents you from taking fog
      // damage"). The bite goes on the party the screen is using now, and the turn keeps it
      // when it ends (kept()). With no turn under way it is a turn of its own, at once.
      if (turning) return Promise.resolve(bite());
      return inTurn(async () => {
        const alive = bite();
        if (!broken) carried = last = kept();
        return alive;
      });
    },
    duel(me, foe, skin, first, link, onStart, fog = false, lines) {
      return onCore(async () => {
        // Their blocks, held until our side of the link is open (HandleBt drops any that
        // land before), each said to the ROM once, from their seat.
        const inbox: { seq: number; data: number[] }[] = [];
        let heard = 0;
        link.listen((seq, data) => { if (seq > heard) { heard = seq; inbox.push({ seq, data }); } });
        blocksTo = (seq, data) => link.send(seq, data);
        const watch = emu.onFrame(() => {
          drain(published);
          // One block at a time, and only once the ROM has taken the last. It has one buffer and
          // one flag for the other side (br_netlink.c Deliver), so a second that lands before the
          // first is read replaces it, and each side then waits for ever for a block the other has
          // sent: the fight stood at the VS cards, or under its intro. Two arrive that close
          // whenever this page or the network falls behind for a moment.
          if (!inbox.length || !emu.read(netAt, 8) || box.pending()) return;
          if (emu.read(netAt + BT_RECV_FLAGS, 8) & (1 << (emu.read(netAt + BT_MY_ID, 8) ^ 1))) return;
          const b = inbox[0];
          // The fight's first block carries their name (TakePeerName): RIVAL otherwise.
          const slots = packSlot({ t: 'bt', seat: FOE_SEAT, seq: b.seq, data: b.data, ...(b.seq === 1 ? { name: foe } : {}) });
          for (const sl of slots) box.push(sl.type, sl.payload);
          inbox.shift();
        });
        try {
          return await battle(fog, () => {
            // Our name, as our link player says it (FillLinkPlayers reads the save).
            const s2 = emu.read(save2, 32);
            const name = [...gen3(me).slice(0, 7), 0xff];
            emu.bytes(s2, name.length).set(name);
            drain(() => undefined);
            // Their ghost on the cell the hidden trainer faces, then the challenge: ours
            // handed back to us when we challenged (link id 0), theirs to us when not.
            const s1 = emu.read(save1, 32);
            const self = objectsAt + emu.read(avatarAt + 5, 8) * OBJECT_EVENT_SIZE;
            const f = emu.read(self + 0x18, 8) & 15;
            const [dx, dy] = STEP[f] ?? [0, 1];
            const back = (({ 1: 2, 2: 1, 3: 4, 4: 3 } as Record<number, number>)[f] ?? 2) as Dir;
            send({ t: 'place', v: PROTOCOL, seat: FOE_SEAT, map: { group: emu.read(s1 + 4, 8), num: emu.read(s1 + 5, 8) },
              x: emu.read(self + 0x10, 16) + dx, y: emu.read(self + 0x12, 16) + dy, f: back, st: 'alive', sprite: String(skin) });
            if (lines) for (const m of voice(FOE_SEAT, lines)) send(m);
            send(first ? { t: 'challenge', seat: ME, opponent: FOE_SEAT, nonce: 0 } : { t: 'challenge', seat: FOE_SEAT, opponent: ME, nonce: 0 });
            if (foeLeft) send({ t: 'out', seat: FOE_SEAT });
          }, () => emu.read(netAt, 8) === 1,
          () => emu.read(netAt, 8) === 0 && ((emu.read(mainAt + 4, 32) & ~1) >>> 0) === overworldCb, onStart,
          () => ({ outcome: emu.read(netAt + 11, 8), species: 0, level: 0 }), false);
        } finally {
          watch();
          blocksTo = null;
          link.listen(null);
          foeLeft = false;
        }
      });
    },
    wonMatch() {
      if (fighting && !broken) send({ t: 'result', seat: ME, outcome: 'win' });
    },
    buzzer() {
      // The parked match is PLAY's; BrMatch_BuzzerClosing asks for the Zone's phase with
      // its clock at 0. Put back as the battle ends, before the field acts on it.
      if (!fighting || broken) return;
      emu.write(match, BR_PHASE_SAFARI, 8);
      emu.write(match + 1, 1, 8);
      emu.write(match + 12, 0, 16);
      buzzed = true;
    },
    foeOut() {
      // Before the duel's turn on the ROM has come (it waits behind whatever was going
      // in), it is said as the fight starts.
      if (fighting && !broken) send({ t: 'out', seat: FOE_SEAT });
      else foeLeft = true;
    },
    abort() { abortGen++; },
    unseen(on) {
      if (on === unseenOn || (on && (!fighting || broken))) return;
      unseenOn = on;
      if (on) hurryOn(); else hurryOff();
    },
    menuUp() {
      const at = sym('gBrBattle');
      // A patch with no such symbol cannot say, and the net would take every fight for stuck.
      if (Number.isNaN(at)) return true;
      return fighting && !broken && emu.read(at + BATTLE_MENU_AT, 8) !== 0;
    },
    setPhase(p) { phase = Math.max(1, Math.min(255, p | 0)); },
    setSafari(on) { safari = on; },
    safariBalls() { return (carried ?? start).balls; },
    partyCount() { return (carried ?? start).count; },
    leadHp() {
      const k = carried ?? start;
      for (let i = 0; i < k.count; i++) {
        const at = i * 100, hp = k.party[at + 86] | (k.party[at + 87] << 8);
        if (hp) return `HP ${hp}/${k.party[at + 88] | (k.party[at + 89] << 8)}`;
      }
      return '';
    },
    leadSpecies() {
      const k = carried ?? start;
      return k.count ? teamOf(k.party, 1)[0]?.species ?? 0 : 0;
    },
    rod() {
      const l = (carried ?? start).levels;
      return l[4] | (l[5] << 8);
    },
    async fillParty() {
      const k = carried ?? kept();
      if (k.count >= 6) return;
      const lead = teamOf(k.party, k.count)[0] ?? { species: SPECIES_ZIGZAGOON, level: 10 };
      const rest = Array.from({ length: 6 - k.count }, () => ({ species: lead.species, level: lead.level }));
      await (this as RomBattles).team(rest, 'SPEC', () => {}, () => {}, { take: 0, all: true });
    },
    setHp(slot: number, hp: number) {
      return inTurn(async () => {
        const k = carried ?? kept();
        const party = k.party.slice();
        new DataView(party.buffer, party.byteOffset, party.byteLength).setUint16(slot * 100 + 86, hp, true);
        const next = { ...k, party: party as typeof k.party };
        keep(next);
        carried = last = next;
      });
    },
    fieldWeather(w: number) { weatherNext = w; },
    battleWeather() { return emu.read(sym('gBattleWeather'), 16); },
    fogNow() {
      if (fighting && !broken && emu.read(ringAt + 4, 8) !== 0xff) lay(true);
    },
    spill() {
      return inTurn(async () => {
        const k = last ?? kept();
        return { ...spillOf(k.bag, k.key), mons: teamOf(k.party, k.count) };
      });
    },
    field() {
      return inTurn(async () => {
        const k = carried ?? kept();
        return fieldOf(k.party, k.count);
      });
    },
    teamNow() {
      return carried ? fameTeam(carried.party, carried.count) : null;
    },
    fameTeam() {
      return inTurn(async () => {
        const k = carried ?? kept();
        return fameTeam(k.party, k.count);
      });
    },
    heal() {
      return inTurn(async () => {
        if (broken) return;
        const k = carried ?? kept();
        const next = { ...k, party: healed(k.party, k.count, basePp) as typeof k.party };
        keep(next);
        carried = last = next;
      });
    },
    take(item) {
      return inTurn(async () => {
        if (broken) return false;
        const k = carried ?? kept();
        const bag = withoutItem(k.bag, k.key, item);
        if (!bag) return false;
        const next = { ...k, bag: bag as typeof k.bag };
        keep(next);
        carried = last = next;
        return true;
      });
    },
    addMoney(n) {
      return inTurn(async () => {
        if (broken || n <= 0) return;
        const k = carried ?? kept();
        const next = { ...k, bag: withMoney(k.bag, k.key, n) as typeof k.bag };
        keep(next);
        carried = last = next;
      });
    },
    team(mons, name, onStart, onEnd, pick) {
      return onCore(async () => {
        if (broken || !mons.length) return mons;
        leaving = false;
        lay();
        emu.resume();
        drain(() => undefined); // anything older is not this bag's
        // Ours as it stands, before the box: the one the windows give goes down on the HP it has,
        // and one of ours let go and taken back joins on the HP it went with (Cam, 11-11: "the
        // Mon you released should have the same health it was at"). The ROM makes both fresh.
        const before = emu.bytes(partyAt, PARTY_LEN).slice(), beforeCount = emu.read(countAt, 8);
        const given = pick?.give !== undefined && pick.give < beforeCount
          ? { species: teamOf(before.subarray(pick.give * 100, pick.give * 100 + 100), 1)[0]?.species, ...hpAt(before, pick.give), down: false }
          : undefined;
        // The bag where the hidden trainer faces, the team in it: the match's own SPILL,
        // under a seat that is nobody here.
        const s1 = emu.read(save1, 32);
        const self = objectsAt + emu.read(avatarAt + 5, 8) * OBJECT_EVENT_SIZE;
        const [dx, dy] = STEP[emu.read(self + 0x18, 8) & 15] ?? [0, 1];
        const x = emu.read(self + 0x10, 16) + dx, y = emu.read(self + 0x12, 16) + dy;
        const keys = mons.map((_, i) => (DROP_SEAT << 8) | i);
        send({
          t: 'spill', seat: DROP_SEAT, map: { group: emu.read(s1 + 4, 8), num: emu.read(s1 + 5, 8) },
          mons: mons.map((m, i) => ({ key: keys[i], x, y, species: m.species, level: m.level })),
          bag: { key: (DROP_SEAT << 8) | 0xff, x, y, items: [], money: 0, name: name.slice(0, 7) },
        });
        const taken = new Set<number>();
        const put: TeamRow[] = [];
        const watch = emu.onFrame(() => drain((m) => {
          if (m.t === 'pickup' && keys.includes(m.key)) taken.add(m.key);
          // One of ours put down for theirs (SettleBoxes): it stays with the bag, on its HP.
          else if (m.t === 'spill' && m.seat !== DROP_SEAT) for (const r of m.mons) {
            const mine = given && !given.down && r.species === given.species;
            if (mine) given.down = true;
            put.push({ species: r.species, level: r.level, ...(mine ? { hp: given.hp, maxHp: given.maxHp } : {}) });
          }
        }));
        const tap = async () => { emu.press('a'); await frames(emu, 4); emu.release('a'); };
        const off = () => ((emu.read(mainAt + 4, 32) & ~1) >>> 0) !== overworldCb;
        // A at the bag asks POKeMON or BAG (BrBagMenu_Choose), and the page has asked that
        // already: POKeMON, its first line, once the box hears keys (br_bagmenu.c's
        // BR_BAGMENU_DEAF_FRAMES, 20). Not on the ROM's BUSY: a menu says so only after
        // 120 frames of it (BR_BUSY_MENU_SETTLE), and the page gave up at 120, so a bag's
        // POKeMON opened nothing (Cam, 10-30). The screen is the page's until it is up.
        await frames(emu, 3);
        let up = false;
        for (let i = 0; i < 2 && !up; i++) {
          await tap();
          if ((up = await until(emu, off, 30))) break;
          await tap();
          up = await until(emu, off, 90);
        }
        if (!up) console.warn('spike: the team\'s screen did not open', { callback2: emu.read(mainAt + 4, 32).toString(16) });
        else if (pick) {
          // The page's windows asked: the screen does it and shuts, nobody sees it.
          const at = sym('gBrSwapPick')!;
          hurryOn();
          emu.write(at, pick.give === undefined ? 0 : 1 << pick.give, 8);
          emu.write(at + 1, pick.all ? (1 << mons.length) - 1 : 1 << pick.take, 8);
          await until(emu, onField, 300);
          await frames(emu, 60);
          hurryOff();
        } else {
          await settled();
          onStart();
          // B closes it; back on the field the box settles (SettleBoxes): a PICKUP for
          // each of theirs taken, a SPILL for any of ours put down.
          await backOnField();
          // Back on its field, which is not this world's (Cam's 10-31 recording: a house, a
          // well and "0 left 0:00" for a second after Done): the page takes the screen
          // before the box settles, as menu() does.
          onEnd?.();
          await frames(emu, 60);
        }
        watch();
        await partyDone();
        emu.pause();
        const now = kept();
        // The one taken, if it was somebody's let go: on the HP it went down with. One of a
        // beaten trainer's team: on 1 HP, as it fell (Kanto's rule; Cam, 11-14).
        const back = pick && taken.has(keys[pick.take]) ? mons[pick.take] : undefined;
        if (back && (back.hp !== undefined || back.fell)) {
          const at = joinedSlot(before, beforeCount, now.party, now.count);
          const hp = at < 0 ? null : hpTaken(back, hpAt(now.party, at).maxHp);
          if (hp !== null) now.party = withHp(now.party, at, hp) as typeof now.party;
        }
        if (!repark(true)) broken = true;
        else keep(now);
        carried = last = now;
        return [...mons.filter((_, i) => !taken.has(keys[i])), ...put];
      });
    },
    reorder(a, b) {
      return inTurn(async () => {
        if (broken) return;
        const k = carried ?? kept();
        const party = k.party.slice();
        const held = party.slice(a * 100, (a + 1) * 100);
        party.copyWithin(a * 100, b * 100, (b + 1) * 100);
        party.set(held, b * 100);
        const next = { ...k, party: party as typeof k.party };
        keep(next);
        carried = last = next;
      });
    },
    setHeld(slot, item) {
      return inTurn(async () => {
        if (broken) return;
        const k = carried ?? kept();
        const next = { ...k, party: withHeld(k.party, slot, item) as typeof k.party };
        keep(next);
        carried = last = next;
      });
    },
    setMove(slot, moveSlot, move, pp) {
      return inTurn(async () => {
        if (broken) return;
        const k = carried ?? kept();
        const next = { ...k, party: withMove(k.party, slot, moveSlot, move, pp) as typeof k.party };
        keep(next);
        carried = last = next;
      });
    },
    dealMoves(slot, moves) {
      return inTurn(async () => {
        if (broken) return;
        const k = carried ?? kept();
        let party: Uint8Array = k.party;
        for (let n = 0; n < 4; n++) party = withMove(party, slot, n, moves[n]?.id ?? 0, moves[n]?.pp ?? 0, false);
        const next = { ...k, party: party as typeof k.party };
        keep(next);
        carried = last = next;
      });
    },
    menu(action, onStart, onEnd, walk) {
      return onCore(async () => {
        if (broken || !startMenu) return { up: false, said: '' };
        leaving = false;
        lay();
        emu.resume();
        drain(() => undefined);
        if (walk?.to === 'use') {
          emu.write(sym('gBagPosition')! + BAG_POSITION_POCKET, walk.pocket, 8);
          emu.write(sym('gBrBag')!, walk.item, 16);
        }
        const watch = emu.onFrame(() => drain(() => undefined));
        // Page frames, eight of the ROM's each here: walking to a row was a third of a second a key.
        const tap = async (k: GbaKey) => { emu.press(k); await frames(emu, 2); emu.release(k); await frames(emu, 2); };
        let up = false;
        let back = true;
        let said = '';
        // A new rung lifts the party the moment the ROM runs, and START does nothing over it:
        // "this is taking four seconds... it just did not open" (Cam, 11-01, 12:20).
        hurryOn();
        await frames(emu, 2);
        await partyDone();
        const before = kept();
        // Walking START to the row is nobody's to see; settled() lets go of it, or below.
        await tap('start');
        // Taking keys once its handler is in gMenuCallback and its text is drawn.
        if (await until(emu, () => emu.read(menuCbAt, 32) === startMenu.input, 90)) {
          await frames(emu, 4);
          const count = emu.read(startMenu.count, 8);
          const rows = Array.from({ length: count }, (_, i) => emu.read(startMenu.actions + i, 8));
          const target = rows.indexOf(action);
          for (let i = 0; target >= 0 && i < count && emu.read(startMenu.cursor, 8) !== target; i++) {
            const cur = emu.read(startMenu.cursor, 8);
            const down = (target - cur + count) % count;
            await tap(down <= count - down ? 'down' : 'up');
          }
          if (target >= 0 && emu.read(startMenu.cursor, 8) === target) {
            await tap('a');
            up = !leaving && await until(emu, () => !onField(), 120);
          }
        }
        hurryOff();
        if (up) {
          if (walk) {
            await walkMenu(walk, onStart, onEnd);
          } else {
            await settled();
            onStart();
            await backOnField();
            // Out of the row's screen the game puts the START menu back up, on the hidden
            // field: the page takes the screen now, and B shuts the menu out of sight.
            onEnd();
          }
          // The row asked the field for a screen of its own and shut the menu: the
          // team's MOVES (party_menu.c's CursorCb_BrMoves) is the relearner once the field
          // is back (BrCatch_Tick). That one is the player's too, and what it taught stays.
          let again = false;
          for (;;) {
            // The START menu takes keys once its handler is back and its text drawn
            // (touch.ts's START_SETTLE_FRAMES).
            await until(emu, () => emu.read(menuCbAt, 32) === startMenu.input || !onField(), 120);
            if (onField()) break;
            again = true;
            await settled();
            onStart();
            await backOnField();
            onEnd();
          }
          if (emu.read(menuCbAt, 32) === startMenu.input) {
            await frames(emu, 12);
            await tap('b');
          } else back = again;
        }
        await frames(emu, 10);
        watch();
        await partyDone();
        emu.pause();
        // A row that acted on the field instead of coming back to the menu (an ESCAPE
        // ROPE, a rod, FLY or DIG off the team) did it on the hidden ROM's field, which
        // is not this world: none of it happened, nothing of it is spent.
        const now = back ? kept() : before;
        if (!repark(true)) broken = true;
        else keep(now);
        carried = last = now;
        leaving = false;
        return { up, said };
      });
    },
    mirror(feed, onStart) {
      return onCore(async () => {
        if (broken || !Number.isFinite(spectAt) || !Number.isFinite(seatAt)) return;
        lay();
        emu.resume();
        drain(() => undefined);
        // Both fighters as ghosts with their looks, for the replay's trainer pictures
        // (BrSpectate_SideSkin): the publisher in seat 0, theirs in FOE_SEAT, as their
        // ROM numbered them. The one we follow stands where the hidden trainer faces, so
        // the field's own follow rides it there rather than warping off to find it.
        emu.write(seatAt, MIRROR_SEAT, 8);
        const s1 = emu.read(save1, 32);
        const self = objectsAt + emu.read(avatarAt + 5, 8) * OBJECT_EVENT_SIZE;
        const [dx, dy] = STEP[emu.read(self + 0x18, 8) & 15] ?? [0, 1];
        const map = { group: emu.read(s1 + 4, 8), num: emu.read(s1 + 5, 8) };
        const near = { x: emu.read(self + 0x10, 16) + dx, y: emu.read(self + 0x12, 16) + dy };
        const far = { x: near.x + 6, y: near.y };
        send({ t: 'place', v: PROTOCOL, seat: 0, map, ...(feed.turned ? far : near), f: 1, st: 'alive', sprite: String(feed.skins[0]) });
        send({ t: 'place', v: PROTOCOL, seat: FOE_SEAT, map, ...(feed.turned ? near : far), f: 1, st: 'alive', sprite: String(feed.skins[1]) });
        // Side 1 followed: the replay turned round (WatchingSideOne).
        if (feed.turned) emu.write(spectAt + 8, FOE_SEAT, 8);
        emu.write(mainFunc, 0, 32);
        let shown = false, seen = false, hid = 0, ended = false, speed = 1, waited = 0, battle = -1;
        const pace = (to: number) => {
          speed = to;
          emu.setSpeed(to);
          // The inner one: quiet for the catching up, then what the page asked for (its MUTE).
          quieten(to === CATCH_UP_SPEED);
        };
        const tick = emu.onFrame(() => {
          drain(() => undefined);
          for (let m = feed.peek(); m; m = feed.peek()) {
            const slots = packSlot(m.t === 'bstart' ? seatBstart(m as Extract<Msg, { t: 'bstart' }>, [0, FOE_SEAT]) : m);
            if (MAILBOX.RING_SLOTS - box.pending() < slots.length) break;
            for (const sl of slots) box.push(sl.type, sl.payload);
            if (m.t === 'bstart') battle = m.battle;
            feed.shift();
          }
          if (!shown && emu.read(spectAt + 5, 8) && emu.read(mainFunc, 32) !== 0) shown = true;
          if (!shown) waited++;
          const want = shown ? spectatePace(emu.read(spectAt + 15, 8), () => false) : 1;
          if (want !== speed) pace(want);
          // A late watcher's catching up is nobody's to see: dropped into the fight as it
          // stands (Cam, 11-01, 13:59: "there's no way to just drop us in mid battle").
          if (shown && !seen && (want !== CATCH_UP_SPEED || ++hid > CATCH_UP_HIDDEN)) { seen = true; onStart(); }
          // The fight is over and everything of it is in: the replay finishes what it has.
          if (shown && !ended && battle >= 0 && feed.over() && !feed.peek() && box.pending() === 0) {
            ended = true;
            send({ t: 'result', seat: battle & 0xff, outcome: 'lose' });
          }
        });
        // Ten seconds and the replay never came up (a BSTART the ROM would not take, or
        // none at all): nothing to watch.
        await until(emu, () => feed.stopped() || (shown ? onField() && !emu.read(spectAt + 5, 8) : waited > 600 || (feed.over() && !feed.peek() && waited > 60)), Infinity);
        tick();
        if (speed !== 1) pace(1);
        await partyDone();
        emu.pause();
        if (!repark(false)) broken = true;
        else if (carried) keep(carried);
      });
    },
    fame(onStart) {
      return onCore(async () => {
        if (broken) return false;
        if (carried) keep(carried);
        lay();
        emu.resume();
        // br_match.h: BR_PHASE_PLAY, so the RESULT is a win and not an out's; DONE (5)
        // once the parade has run.
        emu.write(match, 2, 8);
        leaving = false;
        send({ t: 'result', seat: ME, outcome: 'win' });
        const up = await until(emu, () => { drain(() => undefined); return leaving || !onField(); }, 600);
        // leave(): cut short (the next round, or the next match, is starting).
        if (up && !leaving) {
          onStart();
          await until(emu, () => { drain(() => undefined); return leaving || emu.read(match, 8) === 5 || onField(); }, 60 * 120);
        }
        leaving = false;
        await partyDone();
        emu.pause();
        if (!repark(false)) broken = true;
        else if (carried) keep(carried);
        return up;
      });
    },
    paradeOf(mons, name, skin, onStart) {
      return onCore(async () => {
        if (broken || !mons.length) return false;
        if (carried) keep(carried);
        lay();
        emu.resume();
        // A FAME is heard only in a match (br_hof.c HandleFame), and DONE (5) says the
        // parade has run.
        emu.write(match, 2, 8);
        leaving = false;
        // The champion in a seat of their own, as a fight's foe is: present, in their
        // skin (the parade's trainer picture), their team its PARTY rows, then the FAME.
        send({ t: 'place', v: PROTOCOL, seat: FOE_SEAT, map: { group: 0, num: 9 }, x: 20, y: 8, f: 1, st: 'alive', sprite: String(skin) });
        send({ t: 'party', seat: FOE_SEAT, mons: mons.slice(0, 6) });
        send({ t: 'fame', seat: FOE_SEAT, name: name.slice(0, 7) });
        const up = await until(emu, () => { drain(() => undefined); return leaving || !onField(); }, 600);
        if (up && !leaving) {
          onStart();
          await until(emu, () => { drain(() => undefined); return leaving || emu.read(match, 8) === 5 || onField(); }, 60 * 120);
        }
        leaving = false;
        await partyDone();
        emu.pause();
        if (!repark(false)) broken = true;
        else if (carried) keep(carried);
        return up;
      });
    },
    publish(to) { publishTo = to; },
    logTo(to) { logOut = to; },
    logStats() { return lastLog; },
    leave() { leaving = true; },
    reseed(s) { seedNow = s >>> 0; },
    matchSeed: () => seedNow,
    localHour() { const at = sym('gLocalTime'); return at === undefined ? 12 : emu.read(at + 2, 8); },
    fresh() {
      return inTurn(async () => {
        if (broken) return;
        // A fresh team, but the counts go on (record() takes each round's difference).
        const k = { ...start, tally: (carried ?? kept()).tally };
        keep(k);
        carried = k;
        last = null;
      });
    },
    give(item, n) {
      return onCore(() => giveNow(item, n));
    },
    teach(item, onStart) {
      return onCore(async () => {
        if (broken) return null;
        const before = kept();
        leaving = false;
        lay();
        emu.resume();
        // Armed first: BrMoves_TeachSoon counts the bag, and opens when the GIVE adds one.
        emu.write(askAt + 4, item, 16);
        emu.write(askAt, WILD_ASKED_TEACH, 8);
        await until(emu, () => emu.read(askAt, 8) === WILD_DONE, 30);
        send({ t: 'give', items: [{ id: item, n: 1 }] });
        await until(emu, () => box.pending() === 0, 60);
        const up = await until(emu, () => { drain(() => undefined); return !onField(); }, 180);
        if (up) {
          await settled();
          onStart();
          // leave() backs out of it with B, like a menu.
          const quiet = emu.onFrame(() => drain(() => undefined));
          await backOnField();
          quiet();
        }
        leaving = false;
        await partyDone();
        emu.pause();
        const after = kept();
        if (!repark(true)) broken = true;
        else keep(after);
        carried = last = after;
        const got = arrived(before, after);
        const used = after.party.some((b, i) => b !== before.party[i]);
        return got.items.length || got.money || used ? { ...got, used } : null;
      });
    },
    money() {
      return inTurn(async () => moneyOf(carried ?? kept()));
    },
    save() {
      return inTurn(async () => {
        const k = carried ?? kept();
        const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
        return JSON.stringify({ count: k.count, key: k.key, party: b64(k.party), bag: b64(k.bag), dex: b64(k.dex), seen1: b64(k.seen1), seen2: b64(k.seen2), levels: b64(k.levels), tally: b64(k.tally), blocks: b64(k.blocks), balls: k.balls });
      });
    },
    load(text) {
      return inTurn(async () => {
        if (broken) return false;
        try {
          const j = JSON.parse(text);
          const un = (s: string, n: number) => {
            const u = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
            if (u.length !== n) throw new Error('size');
            return u;
          };
          const k = {
            count: j.count >>> 0, key: j.key >>> 0, party: un(j.party, PARTY_LEN), bag: un(j.bag, BAG_LEN),
            dex: un(j.dex, DEX2_LEN), seen1: un(j.seen1, SEEN_LEN), seen2: un(j.seen2, SEEN_LEN), levels: un(j.levels, 8),
            // A save from before the tally rode along: the counts start again.
            tally: typeof j.tally === 'string' ? un(j.tally, TALLY_LEN) : new Uint8Array(TALLY_LEN),
            blocks: typeof j.blocks === 'string' ? un(j.blocks, BLOCKS_LEN) : start.blocks,
            balls: typeof j.balls === 'number' ? j.balls & 0xff : start.balls,
          };
          keep(k);
          carried = last = k;
          return true;
        } catch { return false; }
      });
    },
    buy(item, n, each) {
      return onCore(async () => {
        if (broken || n <= 0 || moneyOf(carried ?? kept()) < n * each) return 0;
        const got = await giveNow(item, n);
        const took = got?.items.find((r) => r.id === item)?.n ?? 0;
        if (!took || broken) return 0;
        const k = carried ?? kept();
        const next = { ...k, bag: withMoney(k.bag, k.key, -took * each) as typeof k.bag };
        keep(next);
        carried = last = next;
        return took;
      });
    },
    trade(species, onStart, slot) {
      return onCore(async () => {
        if (broken) return 0;
        leaving = false;
        lay();
        emu.resume();
        drain(() => undefined);
        const s1 = emu.read(save1, 32);
        const self = objectsAt + emu.read(avatarAt + 5, 8) * OBJECT_EVENT_SIZE;
        const [dx, dy] = STEP[emu.read(self + 0x18, 8) & 15] ?? [0, 1];
        const x = emu.read(self + 0x10, 16) + dx, y = emu.read(self + 0x12, 16) + dy;
        send({ t: 'event', seat: DROP_SEAT, n: 0, mapsec: 0, key: LEGEND_KEY, trader: { map: { group: emu.read(s1 + 4, 8), num: emu.read(s1 + 5, 8) }, x, y, species } });
        let given = 0;
        // His claim (BR_EVENT_CLAIM_KEY): the room already said he is mine, so yes at once;
        // the PICKUP of his key naming a species is the trade done (BrLoot_SendHolds).
        const watch = emu.onFrame(() => drain((m) => {
          if (m.t !== 'pickup') return;
          if (m.key === TRADER_KEY - 1) send({ t: 'pickup', seat: emu.read(seatAt, 8), key: TRADER_KEY });
          else if (m.key === TRADER_KEY && m.item) given = m.item;
        }));
        // A on him (a frame for his sprite to stand), then through his one line to the menu.
        await frames(emu, 4);
        let n = 0;
        const up = await until(emu, () => {
          const k = n++ % 20;
          if (k === 0) emu.press('a'); else if (k === 4) emu.release('a');
          return !onField();
        }, 400);
        emu.release('a');
        if (up) {
          if (slot !== undefined) await pickLoop(slot, undefined, onStart, () => {});
          else {
            onStart();
            await backOnField();
          }
          // The claim, its answer and the swap, on the field after the menu.
          await until(emu, () => given !== 0, 90);
        } else console.warn('spike: the trader\'s menu did not open');
        watch();
        await partyDone();
        emu.pause();
        const now = kept();
        if (!repark(true)) broken = true;
        else keep(now);
        carried = last = now;
        return given;
      });
    },
    legend(species, level, onStart, fog = false) {
      let seen = false;
      let stop: (() => void) | null = null;
      return onCore(() => battle(fog, () => {
        drain(() => undefined);
        // Its piece where the hidden trainer faces, under an event's key (BR_EVENT_KEY_BASE),
        // which is what makes it stand as itself (BrLegend_Gfx) and A on it a challenge.
        const s1 = emu.read(save1, 32);
        const self = objectsAt + emu.read(avatarAt + 5, 8) * OBJECT_EVENT_SIZE;
        const [dx, dy] = STEP[emu.read(self + 0x18, 8) & 15] ?? [0, 1];
        const x = emu.read(self + 0x10, 16) + dx, y = emu.read(self + 0x12, 16) + dy;
        send({ t: 'spill', seat: DROP_SEAT, map: { group: emu.read(s1 + 4, 8), num: emu.read(s1 + 5, 8) }, mons: [{ key: LEGEND_KEY, x, y, species, level }] });
        // Its cry asks the room for it (BR_LEGEND_CLAIM_KEY): this page has already had the
        // room's yes, so the answer is ours at once. Then the battle, and back on the field.
        // battle()'s drain hears it (published): it runs before anything registered here.
        let asked = false;
        pickupTo = (m) => { if (m.key === (LEGEND_KEY | 0x0800)) { asked = true; send({ t: 'pickup', seat: emu.read(seatAt, 8), key: LEGEND_KEY }); } };
        stop = emu.onFrame(() => { if (!onField()) seen = true; });
        // A until its cry has asked: one press went unheard at times, and the legendary stood
        // there with no battle (Cam's 11-11 recording, KYOGRE in OLDALE: "spike: no battle"
        // twice). The bag's and the trader's A ask again too. Not once it has asked: the
        // battle's own first menu is next, and an A there would choose FIGHT.
        void (async () => {
          await frames(emu, 3);
          for (let n = 0; n < 15 && !asked && !seen && !aborted(); n++) {
            if (n) console.info('spike: legend A again', n);
            emu.press('a');
            await frames(emu, 4);
            emu.release('a');
            await frames(emu, 16);
          }
        })();
      }, () => emu.read(mainFunc, 32) !== 0, () => {
        return seen && onField();
      }, onStart, () => ({ outcome: emu.read(outcomeAt, 8), species, level }))).finally(() => { stop?.(); pickupTo = null; });
    },
    boss(n, onStart, fog = false) {
      // br_wild.h's BR_WILD_BOSS: the same ask, a leader for a map.
      return onCore(() => battle(fog, () => {
        emu.write(askAt + 1, 0xff, 8);
        emu.write(askAt + 2, n, 8);
        emu.write(askAt + 3, 0, 8);
        emu.write(askAt, WILD_ASKED, 8);
      }, () => emu.read(askAt, 8) !== WILD_ASKED, () => emu.read(askAt, 8) === WILD_DONE, onStart,
      () => ({ outcome: emu.read(askAt + 7, 8), species: 0, level: 0 })));
    },
    wild(group, num, behavior, onStart, fog = false) {
      // br_wild.h: the map, then ASKED; FIGHTING once it is under way, DONE when it is over.
      return onCore(() => battle(fog, () => {
        emu.write(askAt + 1, group, 8);
        emu.write(askAt + 2, num, 8);
        emu.write(askAt + 3, behavior, 8);
        // br_wild.h's ASKED_SAFARI: the opening's roll, any first stage.
        emu.write(askAt, safari ? WILD_ASKED_SAFARI : WILD_ASKED, 8);
      }, () => ![WILD_ASKED, WILD_ASKED_SAFARI].includes(emu.read(askAt, 8)), () => emu.read(askAt, 8) === WILD_DONE, onStart,
      () => ({ outcome: emu.read(askAt + 7, 8), species: emu.read(askAt + 4, 16), level: emu.read(askAt + 6, 8) })));
    },
    fish(group, num, behavior, rod, onStart, fog = false) {
      return onCore(() => battle(fog, () => {
        emu.write(askAt + 1, group, 8);
        emu.write(askAt + 2, num, 8);
        emu.write(askAt + 3, behavior, 8);
        emu.write(askAt + 4, rod | (safari ? WILD_FISH_SAFARI : 0), 16);
        emu.write(askAt, WILD_ASKED_FISH, 8);
      }, () => ![WILD_ASKED, WILD_ASKED_FISH].includes(emu.read(askAt, 8)), () => emu.read(askAt, 8) === WILD_DONE, onStart,
      () => ({ outcome: emu.read(askAt + 7, 8), species: emu.read(askAt + 4, 16), level: emu.read(askAt + 6, 8) })));
    },
  };
}

function frames(emu: Emulator, n: number): Promise<void> {
  return new Promise((done) => {
    let left = n;
    const off = emu.onFrame(() => {
      if (--left <= 0) { off(); done(); }
    });
  });
}

function until(emu: Emulator, ok: () => boolean, max: number): Promise<boolean> {
  return new Promise((done) => {
    let left = max;
    const off = emu.onFrame(() => {
      if (ok()) { off(); done(true); }
      else if (--left <= 0) { off(); done(false); }
    });
  });
}
