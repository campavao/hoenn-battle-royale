// The way in for a player with no ROM stored yet. What they see first is the main menu
// itself (lobby.ts mainMenuRows), every tile there, with PICK YOUR ROM under it: the game
// is right here, it only needs the cartridge (Cam, 11-21: the old screen was a wall of
// words and read as one). A tile asks for the ROM in a sentence or two; DISCORD works as it
// is. A file dropped anywhere on the page is taken too.
// Dev only: `?rom=<absolute path>` pulls a local file through Vite's /@fs/ route, so a
// headless browser can drive the page without a file picker (the e2e specs).

import type { Emulator } from '../src/emu';
import { checkEmerald, isPrePatched } from '../src/rom/emerald';
import { explainRom, romProblem, unpackRom } from '../src/rom/romfile';
import { seen } from './seen';
import { howToRead, markHowToDue } from '../src/ui/howto-due';
import { TEXT_RED } from '../src/ui/emerald';
import { menuScreen, noticeScreen } from '../src/ui/screens';
import type { DrawnScreen } from '../src/ui/stage';
import { DISCORD_INVITE } from '../src/match/lobby';
import { mainMenuRows, pageStage } from './lobby';

/** The dev `?rom=` path, or null (never in a production build). */
export function devRomParam(): string | null {
  return import.meta.env.DEV ? new URLSearchParams(location.search).get('rom') : null;
}

/** Asks for the player's ROM until a good one is picked, and stores it on this device. */
export async function importRom(emu: Emulator): Promise<void> {
  const devRom = devRomParam();
  // A dev `?rom=` is a test, not a newcomer.
  if (!devRom) markHowToDue(localStorage);
  const stage = pageStage();
  const input = document.getElementById('rom-input') as HTMLInputElement;
  /** Why the last file was not one: said under the question, in red. */
  let error = '';
  const pick = () => input.click();
  // One step first: what a tile says before there is a ROM to play it on.
  const ask: DrawnScreen = noticeScreen(() => ({
    title: 'ONE STEP FIRST',
    // What a good file is, in the terms a file picker shows (the newcomer funnel, 12-21: most
    // rejections were the wrong size, a save or a trimmed copy picked for the game).
    lines: [
      { text: 'HOENN BATTLE ROYALE plays on your own POKEMON EMERALD (U) ROM. Pick it once: it stays in this browser on this device and is never uploaded.' },
      { text: 'A good file is the US Pokemon Emerald game, exactly 16 MB (16,777,216 bytes), ending in .gba, or a .zip with that file inside.', id: 'import-good' },
      { text: 'Not a .sav save file, not a trimmed or patched copy, and not Ruby, Sapphire, FireRed or LeafGreen.' },
      { text: error, id: 'import-error', color: TEXT_RED },
    ],
    buttons: [
      { label: 'PICK ROM', id: 'pick-rom-ask', onPress: pick },
      { label: 'BACK', id: 'pick-rom-back', onPress: () => stage.pop() },
    ],
    onBack: () => stage.pop(),
  }));
  const landing: DrawnScreen = menuScreen(() => ({
    title: 'HOENN BATTLE ROYALE',
    // The menu as it will be: no pictures yet, they are cut from the ROM (art/pictures.ts).
    rows: mainMenuRows('up').map((r) => ({
      label: r.label,
      id: r.id?.replace(/^lobby-/, 'landing-'),
      onPress: r.action.kind === 'discord' ? () => window.open(DISCORD_INVITE, '_blank', 'noopener') : () => { seen('ask'); stage.push(ask); },
      ...(r.action.kind === 'howto' && !howToRead(localStorage) ? { badge: true } : {}),
    })),
    rowsId: 'landing-rows',
    tiles: true,
    note: 'Free, in your browser. Bring your own POKEMON EMERALD (U) ROM to play.',
    noteId: 'import-note',
    buttons: [{ label: 'PICK YOUR ROM', id: 'pick-rom', onPress: pick }],
    containers: [{ id: 'dropzone', cls: 'dropzone' }],
  }));
  stage.show(landing);
  // A test's `?rom=` is not a newcomer (seen.ts also keeps quiet under a test driver).
  if (!devRom) seen('landing');
  const dragover = (e: DragEvent) => e.preventDefault();
  let drop: ((e: DragEvent) => void) | null = null;
  const bytes = await new Promise<Uint8Array>((resolve) => {
    const handle = async (file: File) => {
      error = '';
      stage.redraw();
      // The same file picked again after a no still fires `change`.
      input.value = '';
      const fail = (why: string) => {
        error = why;
        // Said in red on the ask, wherever the file came from.
        if (stage.current !== ask) stage.push(ask);
        else stage.redraw();
      };
      // Most copies are zipped (romfile.ts): the .gba inside is taken.
      const unpacked = await unpackRom(new Uint8Array(await file.arrayBuffer()));
      if (!unpacked.ok) { seen('bad-archive'); fail(unpacked.reason); return; }
      const got = unpacked.bytes;
      // A local build: dev runs it without a patch (loadRom).
      if (import.meta.env.DEV && isPrePatched(got)) { resolve(got); return; }
      const result = await checkEmerald(got);
      if (!result.ok) { seen(`bad-${romProblem(got, result) ?? 'changed'}`); fail(explainRom(got, result, unpacked.from ?? file.name)); return; }
      seen('rom');
      resolve(got);
    };
    input.addEventListener('change', () => { const f = input.files?.[0]; if (f) void handle(f); });
    // Picked before this listener existed (app.ts says why it matters on a slow line).
    if (input.files?.[0]) void handle(input.files[0]);
    if (devRom) {
      void fetch(`/@fs/${devRom}`)
        .then(async (r) => handle(new File([await r.arrayBuffer()], 'dev.gba')))
        .catch((e) => { error = `dev ROM: ${String(e)}`; stage.redraw(); });
    }
    drop = (e: DragEvent) => { e.preventDefault(); const f = e.dataTransfer?.files[0]; if (f) void handle(f); };
    addEventListener('dragover', dragover);
    addEventListener('drop', drop);
  });
  removeEventListener('dragover', dragover);
  if (drop) removeEventListener('drop', drop);
  stage.hide();
  await emu.importRom(bytes);
}
