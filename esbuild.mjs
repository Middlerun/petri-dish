import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');
const harness = process.argv.includes('--harness');
const prod = process.argv.includes('--production');

/** Emits the markers VSCode's background problem-matcher looks for, in watch mode only. */
const reporter = {
  name: 'reporter',
  setup(build) {
    build.onStart(() => console.log('[watch] build started'));
    build.onEnd((result) => {
      for (const e of result.errors) {
        const l = e.location;
        console.error(`✘ [ERROR] ${e.text}` + (l ? `\n    ${l.file}:${l.line}:${l.column}:` : ''));
      }
      console.log('[watch] build finished');
    });
  },
};

const common = {
  bundle: true,
  sourcemap: !prod,
  minify: prod,
  logLevel: 'error',
  plugins: watch ? [reporter] : [],
};

const node = {
  ...common,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode'],
};

const webview = {
  ...common,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  loader: { '.vert': 'text', '.frag': 'text' },
};

// Scanning and layout still run on the extension host. They move into a worker in the
// next phase, at which point a third entry point is added here.
const configs = [
  { ...node, entryPoints: ['src/extension/extension.ts'], outfile: 'dist/extension.js' },
  { ...webview, entryPoints: ['src/webview/main.ts'], outfile: 'media/webview.js' },
];

if (harness) {
  const ctx = await esbuild.context({
    ...webview,
    entryPoints: ['harness/main.ts'],
    outfile: 'harness/bundle.js',
  });
  await ctx.watch();
  const { hosts, port } = await ctx.serve({ servedir: 'harness' });
  console.log(`harness: http://${hosts[0]}:${port}/`);
} else if (watch) {
  const ctxs = await Promise.all(configs.map((c) => esbuild.context(c)));
  await Promise.all(ctxs.map((c) => c.watch()));
} else {
  await Promise.all(configs.map((c) => esbuild.build(c)));
  console.log('build ok');
}
