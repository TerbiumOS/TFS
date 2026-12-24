# Vendored benchmark builds

These files are only used by `bench/index.html`; they are not part of the published package.

## `tfs-old.js`

The pre-optimization TFS web bundle (`dist/web/tfs.js`, global `window.tfs`) built from git commit
`a0489bf` ("major stability improvements & new archetexture"). It is the baseline "TFS original"
in the benchmark.

To rebuild it from that commit:

```sh
git worktree add ../tfs-old a0489bf
# link/install dependencies in ../tfs-old, then:
cd ../tfs-old && npx rspack build --configLoader=native
cp dist/web/tfs.js /path/to/TFS/bench/vendor/tfs-old.js
```

## `lightning-fs.min.js`

`@isomorphic-git/lightning-fs` version `4.10.5`, copied from the npm package tarball
(`dist/lightning-fs.min.js`), exposing the `window.LightningFS` global. Its license is in
`LICENSE.lightning-fs.txt`.

To refresh it:

```sh
npm pack @isomorphic-git/lightning-fs@4.10.5
# extract package/dist/lightning-fs.min.js into this directory
```
