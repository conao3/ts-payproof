# payproof public site

This directory is the static GitHub Pages site. Publish the repository's `master` branch from `/docs`. `.nojekyll` keeps the HTML, CSS, screenshots, and video files intact.

`index.html` explains the public problem, the permission workflow, and the product's use through six screenshots. The walkthrough uses synthetic companies and invoice data. The CAFC source links to its May 13, 2026 release; CAD 3.5 million is the reported recovery in one Quebec case, not construction-sector loss.

`slides/` contains the three-slide pitch (`Overview`, `Demo`, and `Summary`) with one narrated overview recording (`media/demo.mp4` with spoken audio). On slide 1, native media controls own keyboard input and the `Next` button advances to slide 2. On slides 2 and 3, Right advances, Left goes back, and Down restarts the current slide. It never automatically advances to another slide. The top-left `payproof` link returns to `../`.

All assets are relative to this directory, so the site works under a project path such as `/ts-payproof/`. No model key, database connection, or live application server is used by this site. The live application and local setup instructions are in the repository root.

## Preview

Serve this directory using any static HTTP server. Open `index.html` through that server, then follow the pitch link. Check desktop and narrow layouts, screenshot links, and slide playback before publishing.

## Validation

Run the repository's standard check:

```sh
nix develop --command vp run check
```

The public screenshots and overview recording are captures of payproof's synthetic demo workflow. The slides render through WebGPU where available and use Canvas2D when an adapter is unavailable. Both use local media only.
