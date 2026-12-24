# TFS

The drop in Filer replacement you’ve been waiting for. Completely Typed and Built with TypeScript

## Usage

Initializing TFS is slightly different than Filer. Below are the instructions on how to get TFS running.

First, either get the static files from the [github releases](https://github.com/TerbiumOS/TFS/releases) or you can download TFS via the npm package at `@terbiumos/tfs`. 

If your working with Vite, Express, etc to host the files you can import the web compiled files for TFS via the `tfsPath` import

```js
import { tfsPath } from "@terbiumos/tfs";
// tfsPath is the path of the web folder of the TFS files
```

Aditionally, All of the classes are also typed and can be imported as such if needed:

```js
import { FSType } from "@terbiumos/tfs";
// Types for tfs.fs
```

If you do not wish to host the files and use it directly in your code you can import the TFS class directly however you **MUST** use `@terbiumos/tfs/browser` for this import:

```js
import { TFS } from "@terbiumos/tfs/browser";

const { fs } = await tfs.init();
```

The TFS Object consists of: FS, Path, Shell, and Buffer.
The Buffer utility is actually the same as Filer and is powered by the [Ferros Buffer Library](https://github.com/feross/buffer) with the same exact syntax as node:buffer and Filer.Buffer

To load TFS conviently, simply run:

```js
const tfs = await tfs.init()
```

If you need a specific module from TFS, you can desctructure the object for the one that you need

```js
const { fs } = await tfs.init()
```

If your working in a non asyncronous workspace or a service worker, you can use `tfs.initSw()` to initialize the TFS object on window (or in service worker contexts, self) automatically:

Or if you do not wish to use one of the following methods to initialize TFS, you can also use the constructor as normal;

```js
const handle = await navigator.storage.getDirectory();
const tfs = new tfs(handle);
```

The TFS Shell works slightly different than the Filer Shell, it is already instantiated so you do not need to create a new instance of the Shell and you can directly call it as:

```js
const shell = tfs.shell
```

```js
const shell = tfs.fs.shell
```

however, if your lazy or are using some kind of compatability layer and still want the 1 to 1 support, TFS provides `tfs.sh` as a uninitialized shell however this isnt recommended.

As for the actual FS Usage, it remains the same as [Filer](https://github.com/filerjs/filer?tab=readme-ov-file#api-reference) which targets a [node:fs](https://nodejs.org/api/fs.html) like syntax

## Metadata Storage

TFS stores permission metadata in a compact binary `.TSD` index. The index is hidden from TFS directory listings and is initialized before `TFS.init()` resolves. Existing `.TFS_STORE` JSON files are migrated on first use, marked as migrated in the TSD header, and removed after the new index is safely written.

Permission updates are kept in memory and written to `.TSD` in a single coalesced flush about 250ms after the last change, so file writes no longer wait on a full metadata rewrite. A change is only guaranteed on disk after that flush.

For async performance tests, use `window.tfs.fs.promises.writeFile`, `readFile`, and `unlink`. The callback-style methods intentionally return `void` and must be measured through their callbacks.

## Benchmarks

`bench/index.html` is a detailed benchmark/stress suite comparing four implementations on the same scenarios:

- **Native OPFS** (File System Access API handles, resolving the parent directory on every call)
- **TFS current** (`dist/web/tfs.js`, built from the current sources)
- **TFS original** (web bundle built from git commit `a0489bf`, before the performance work)
- **LightningFS 4.10.5** (`@isomorphic-git/lightning-fs`, IndexedDB-backed)

Build first (`npm run build`), then run `npm run bench` (a tiny static server for the repo root on port 8765; pass another port with `node bench/serve.mjs 9000`) and open `http://localhost:8765/bench/`. OPFS requires a secure context (`localhost` is one). Press **Run benchmark**; results stream in as each scenario finishes and can be exported with **Download JSON**.

The suite runs 23 scenarios across small/large writes (256 B, 1 KB, 64 KB, 1 MB, nested paths), appends, write+read round trips, concurrent batches (10 and 50 files), reads (1 KB/64 KB/1 MB), stat file/directory, readdir (300 and 1000 entries), readdir+stat, unlink, batch unlink, mkdir, rmdir, and a mixed session. Every scenario x implementation gets a fresh isolated root (`tfs-bench/<scenario>/{native,tfs-current,tfs-old}` and IndexedDB `tfs-bench-lightning-<scenario>`), so earlier scenarios cannot skew later metadata timings. Warmup iterations are discarded, and each result reports median, p95, p99, mean, min, max, std dev and ops/s; the summary table shows medians plus ratios (current/native, old/native, lightning/native, current/old).

Useful query parameters: `?n=500` (base measured iterations, default 200), `?warmup=20`, and `?only=write-1kb,append-1kb,mixed-session` (comma-separated scenario IDs). Heavy scenarios cap their iteration count (for example 1 MB writes, readdir-1000, batch writes) so a run stays reasonable.

Notes on fairness:

- TFS keeps permission metadata in memory and coalesces `.TSD` writes (~250 ms) or on `flushMetadata()` / page hide; a TFS write resolving does not mean the `.TSD` metadata has reached disk.
- LightningFS serves metadata from its in-memory CacheFS and debounces its superblock write by 500 ms, so its `stat`/`readdir`/`mkdir`/`rmdir` timings do not reflect durable metadata writes. It also has no `appendFile`, so its append scenario is `readFile` + `writeFile`.
- The vendored builds are documented in `bench/vendor/README.md`.

## Contributing

Contributions are always welcome! Feel free to make a PR to help advance this project even further as its not just intended for Terbium use but also for use in projects that already rely on Filer for storage

If you find a security vulnerability, please contact security@terbiumon.top and **DO NOT** report it in the github issues space.

Also, Please make sure that the CI passes before you create your PR as it makes life easier for everyone/

## Credits

Libraries Used

- [Ferros Buffer Library](https://github.com/feross/buffer) - MIT License
- [Minimatch](https://github.com/isaacs/minimatch) - ISC License
- [stack-trace](https://github.com/felixge/node-stack-trace) - MIT License

Made with ❤️ By the Terbium Development Team

&copy; Copyright 2026 TerbiumOS Development

Licensed Under the [Apache 2.0 License](./LICENSE)
