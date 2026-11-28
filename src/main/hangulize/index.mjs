import { readFile } from 'node:fs/promises';

let loadPromise;

async function load() {
  const [hangulizeBytes, translitBytes] = await Promise.all([
    readFile(new URL('./hangulize.wasm', import.meta.url)),
    readFile(new URL('./furigana.translit.wasm', import.meta.url)),
  ]);
  await import('./wasm_exec.js');

  const hangulizeRuntime = new globalThis.Go();
  const translitRuntime = new globalThis.Go();
  const [hangulizeModule, translitModule] = await Promise.all([
    WebAssembly.instantiate(hangulizeBytes, hangulizeRuntime.importObject),
    WebAssembly.instantiate(translitBytes, translitRuntime.importObject),
  ]);

  // Go.run stays pending while the exported callbacks are available.
  hangulizeRuntime.run(hangulizeModule.instance).catch(console.error);
  translitRuntime.run(translitModule.instance).catch(console.error);
  await globalThis.hangulize.useTranslit('furigana', async (word) => globalThis.translit('furigana', word));
}

export async function hangulize(text) {
  loadPromise ??= load().catch((error) => {
    loadPromise = undefined;
    throw error;
  });
  await loadPromise;
  return globalThis.hangulize('jpn', text);
}
