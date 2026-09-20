import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { buildIconTheme, type LanguageContribution } from '../src/shared/iconTheme.js';

/**
 * Dumps VSCode's built-in file icon theme (Seti) for the renderer harness, which has no
 * extension host to read it from. Uses the VSCode installed on this machine; pass another
 * app's `Resources/app` folder to use a different one.
 *
 *   npm run harness:icons
 */
const app = process.argv[2] ?? '/Applications/Visual Studio Code.app/Contents/Resources/app';
const extensions = path.join(app, 'extensions');
const out = path.join(process.cwd(), 'harness');

const languages: LanguageContribution[] = [];
for (const dir of await readdir(extensions)) {
  try {
    const pkg = JSON.parse(await readFile(path.join(extensions, dir, 'package.json'), 'utf8'));
    for (const language of pkg.contributes?.languages ?? []) {
      if (typeof language.id === 'string') languages.push(language);
    }
  } catch {
    /* not an extension */
  }
}

const themeDir = path.join(extensions, 'theme-seti', 'icons');
const raw = JSON.parse(await readFile(path.join(themeDir, 'vs-seti-icon-theme.json'), 'utf8'));
await mkdir(path.join(out, 'icons'), { recursive: true });
const copied = new Set<string>();
const theme = buildIconTheme(raw, languages, (relative) => {
  const name = path.basename(relative);
  copied.add(name);
  return `./icons/${name}`;
});
for (const name of copied) await copyFile(path.join(themeDir, name), path.join(out, 'icons', name));
await writeFile(path.join(out, 'icons.json'), JSON.stringify(theme));
console.log(
  `Seti: ${Object.keys(theme?.definitions ?? {}).length} icons, ${languages.length} languages -> harness/icons.json`,
);
