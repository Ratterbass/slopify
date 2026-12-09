# TrueNAS custom Slopify build

This directory preserves the compiled server and web bundles recovered from the deployed image `local/slopify:0.1.218-truenas-fixed-quality.3`. Image metadata identifies upstream revision `107b5b45bd53396558b043610ffb401b03d02ad2` (`v0.1.218`), the base commit for this branch.

The deployed image included Last.fm and Koito scrobbling, library shuffle support and preferences, mobile playback layout and quality settings, and custom stream quality/original-file handling. Those bundles remain here as the historical reference. The corresponding source changes have now been reconstructed in `server/src` and `web/src`; the reconstruction was checked against the deployed bundles, though the browser bundle had no source map and the source is not byte-for-byte identical.

Build the reconstructed source version from the repository root:

```sh
docker build --target truenas-source \
  --build-arg SLOPIFY_VERSION=0.1.218-truenas-custom.2 \
  -t local/slopify:0.1.218-truenas-custom.2 .
```

To reproduce the exact recovered compiled bundles instead:

```sh
docker build --target truenas-custom \
  --build-arg SLOPIFY_VERSION=0.1.218-truenas-custom.1 \
  -t local/slopify:0.1.218-truenas-custom.1 .
```
