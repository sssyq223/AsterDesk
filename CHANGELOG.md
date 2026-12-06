# Changelog

## Unreleased

- Add Settings > Notifications with system sound, a custom local audio file,
  or None. Imported sounds support preview and survive moving the original file.

- Batch independent reads and searches through the Agent's isolated `exec`
  tool, with parallel calls, per-read outcomes and timings, bounded output,
  and cancellation that waits for cleanup. Root Agent reads/searches use this
  entry point exclusively. Script rows show source, output and nested calls;
  external reads share one invocation-only approval, while Full access stays
  automatic across scripts.

- Copy conversation links from the sidebar and paste them as readable title
  chips. Sent references open the original conversation, and agents can read
  its history through the existing file-permission flow without guessing the
  application data directory.

Published release notes remain in `packages/shared/src/changelog.ts` and its
shipped-locale catalogs.
