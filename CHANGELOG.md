# Changelog

## Unreleased

- Restore Windows taskbar unread numbers in neutral black, including the `99+` cap, and make
  task notifications easier to recognize with a larger application image and
  a concise conversation title. Notification audio still follows Windows.

- Copy conversation links from the sidebar and paste them as readable title
  chips. Sent references open the original conversation, and agents can read
  its history through the existing file-permission flow without guessing the
  application data directory.

Published release notes remain in `packages/shared/src/changelog.ts` and its
shipped-locale catalogs.
