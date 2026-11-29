# DreamWeave character-creation preview set

DreamWeave hosts ONLY the `client_portal.dat` entries the character creator's paper doll reads, on its own
server, fetched on demand by the browser (doctrine: dreamweave-web#10). No world data and nothing else from
`portal.dat` is in it, and the generated set is never committed. Deploying it is owner-only.

## Regenerate

```
npx tsx tools/build-chargen-set.ts --portal /path/to/client_portal.dat --out /path/outside/the/repo
# or: npm run chargen-set -- --portal ... --out ...
```

- The input must be the pinned end-of-retail portal.dat (`DAT_PINS.portal` in
  `packages/renderer/src/dreamweave/files/pins.ts`); the tool refuses any other file (SHA-256 and size).
- `--out` must be outside this repository and outside any git work tree; the tool refuses otherwise.
  The tool wipes and rewrites `<out>/chargen/v1/`.
- What a build reads is not restated by the tool: it is `models/ChargenPrefetch.ts` (`chargenBaseIds`,
  `chargenOptionIds`, `chargenAppearanceIds`) over `chargenSources`, walked down by the client's own
  `DatClosure`. Every heritage + sex the CharGen offers, every option value, the view's animations and the
  selector strip icons are covered.
- Output is deterministic: two runs on the same machine and Node version write byte-identical files (stable ordering, gzip level 6, mtime 0, OS byte pinned). zlib's deflate output is not specified across versions, so a different Node build may write different (equally valid) bytes and a different set id. It can also move a file across the 4 KB big/small boundary (the classification uses the gzip size), which changes which files are in a pack and which are objects. The old set stays valid; the new one is simply another set.
- A type fence (`CHARGEN_ALLOWED_TYPES` in format.ts) makes the build fail if any reachable file is of another DAT file type, and the reader refuses an index naming one.
- A size report prints and is written to `<out>/report.json` (not part of the served tree).

## Output tree (the contract is `packages/renderer/src/dreamweave/chargenSet/format.ts`)

```
<out>/chargen/v1/pointer.json     set id, portal pin hash, CharGen hash, per heritage + sex pack hash + sizes
<out>/chargen/v1/p/<sha256>       one pack per heritage + sex: gzip of an ACPK
<out>/chargen/v1/o/<sha256>       one BIG file each, gzip, shared by every pack
```

Every name is the lower-case hex SHA-256 of the UNCOMPRESSED payload; every stored object is gzip, inflated
in the browser with `DecompressionStream` and verified against its hash.

A pack holds (a) every file the id computation itself reads (CharGen, palette sets, clothing tables, setups,
the chargen DidMapper), whatever its size, (b) every other file that heritage + sex can reach whose gzip size is
under 4 KB, and (c) the index, as UTF-8 JSON under the reserved ACPK id `0xFFFFFFFF`. The index maps
file id -> `{hash, size, big?, deps?}` for every reachable file of that heritage + sex; `deps` lists the BIG
files (gzip 4 KB or more) that id's closure needs, so a click's whole need is one parallel batch
(`bigFilesNeeded`). A big file is not in the pack: it comes from `o/<hash>`.

## Serving

Hosting is per PR #10 (pending merge); nothing here is deployed.

| path | Cache-Control |
|---|---|
| `chargen/v1/pointer.json` | `no-cache` |
| `chargen/v1/p/*`, `chargen/v1/o/*` | `public, max-age=31536000, immutable` |

- Serve `p/*` and `o/*` as `application/octet-stream` with NO `Content-Encoding`: the objects are already gzip and the client inflates them itself (a server-side `Content-Encoding: gzip` would make the browser inflate them first and the client's gunzip would fail).
- If the set is served from another origin than the page, send `Access-Control-Allow-Origin` for the page's origin on all three paths.

Names are content hashes, so a new set never overwrites an old object; upload `p/` and `o/` first and
`pointer.json` last. The browser must not request any of this before the player has consented (CLAUDE.md
hard rules).

## Checks

- `tests/verify-chargen-set-format.ts`: format round trip, tamper rejection, writer determinism (no dats).
- `tests/verify-chargen-set-coverage.ts`: LOCAL ONLY (skips without the dats; `ACJS_DAT_DIR=<dir with client_portal.dat>`).
  Builds the character model for every heritage + sex and option value over a strict resident DAT fed only
  from the generated set, and fails on any read of a missing file; a mutation case drops one dep from one
  index and expects the same check to fail.
