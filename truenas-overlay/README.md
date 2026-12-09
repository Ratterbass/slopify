# TrueNAS custom bundle snapshot

This directory contains the deployed Slopify custom server and web bundles, recovered from `local/slopify:0.1.218-truenas-fixed-quality.3` on TrueNAS. The image metadata identifies upstream revision `107b5b45bd53396558b043610ffb401b03d02ad2` (`v0.1.218`), which is the base commit for this branch.

The customizations represented by the bundles include Last.fm and Koito scrobbling, library shuffle support and preferences, mobile playback layout/quality settings, and the custom stream quality/original-file handling. The checked-in files are compiled output: the container did not retain the modified TypeScript/React source, and the browser build has no source map. This snapshot makes the currently deployed image reproducible and versioned, but the custom bundle itself is not a source-level patch that can be cleanly rebased. Keep upstream updates on `main`; when recovering or rewriting the custom source changes, replace this snapshot with source commits and remove the overlay stage.

Build from the repository root:

```sh
docker build --target truenas-custom \
  --build-arg SLOPIFY_VERSION=0.1.218-truenas-custom.1 \
  -t local/slopify:0.1.218-truenas-custom.1 .
```
