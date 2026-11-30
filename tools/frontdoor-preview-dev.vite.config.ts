/**
 * DreamWeave front door preview: the DEV server for
 * packages/renderer/src/dreamweave/frontdoor/preview/dev/index.html.
 *
 *   DW_CHARGEN_SET_DIR=/path/to/generated/out npx vite --config tools/frontdoor-preview-dev.vite.config.ts
 *   open http://localhost:3000/src/dreamweave/frontdoor/preview/dev/index.html
 *
 * The repo's own vite config plus ONE dev-only mapping: `/chargen/v1/*` is
 * served from `$DW_CHARGEN_SET_DIR/chargen/v1/*` (a tree written by
 * tools/build-chargen-set.ts, outside git), with the cache headers
 * docs/chargen-set.md specifies. Nothing of the set is copied into the repo
 * or into a build: this config only exists for `vite` serve.
 *
 * It listens on localhost only (vite's default). `--host` would serve the set,
 * and the repo's dev tree, to the whole network: use it only on a network you
 * trust, and only for a deliberate device test.
 */
import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { defineConfig, loadConfigFromFile, mergeConfig, type ConfigEnv, type Plugin } from 'vite';

function chargenSetDev(dir: string | undefined): Plugin {
  return {
    name: 'dw-chargen-set-dev',
    apply: 'serve',
    configureServer(server) {
      if (!dir) { server.config.logger.warn('[dw-chargen-set-dev] DW_CHARGEN_SET_DIR is not set: /chargen/v1/ will 404'); return; }
      const root = resolve(dir, 'chargen', 'v1');
      let realRoot: string;
      try { realRoot = realpathSync(root); } catch { server.config.logger.warn(`[dw-chargen-set-dev] ${root} does not exist: /chargen/v1/ will 404`); realRoot = root; }
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? '').split('?')[0];
        if (!url.startsWith('/chargen/v1/')) { next(); return; }
        const notFound = (): void => { res.statusCode = 404; res.end(); };
        let rel: string;
        try { rel = decodeURIComponent(url.slice('/chargen/v1'.length)); } catch { notFound(); return; }
        const file = resolve(root, '.' + rel);
        if (!file.startsWith(root + sep) || !existsSync(file)) { notFound(); return; }
        // Symlinks resolved: a link inside the set that points outside it is refused too.
        let real: string;
        try { real = realpathSync(file); } catch { notFound(); return; }
        if (!real.startsWith(realRoot + sep) || !statSync(real).isFile()) { notFound(); return; }
        res.setHeader('Content-Type', url.endsWith('.json') ? 'application/json' : 'application/octet-stream');
        res.setHeader('Cache-Control', url.endsWith('/pointer.json') ? 'no-cache' : 'public, max-age=31536000, immutable');
        res.setHeader('Content-Length', String(statSync(real).size));
        createReadStream(real).pipe(res);
      });
    },
  };
}

export default defineConfig(async (env: ConfigEnv) => {
  // The repo's own config, loaded the way vite loads it (it sits outside the tsconfig project: no static import).
  const loaded = await loadConfigFromFile(env, resolve(import.meta.dirname, '..', 'vite.config.ts'));
  if (!loaded) throw new Error('could not load vite.config.ts');
  return mergeConfig(loaded.config, { plugins: [chargenSetDev(process.env.DW_CHARGEN_SET_DIR)] });
});
