# Changelog

## Unreleased

- Improve Windows notification header artwork with a tightly framed PNG and
  explicit native identity registration, keeping window/taskbar icons unchanged
  and retaining header-only notification layout.

- Clear Windows taskbar attention when returning to AsterDesk without consuming
  other conversations’ unread records. Retire permission, question and plan
  notification banners when their request is answered or viewed, preventing
  stale approval reminders and repeated alerts.

- Restore Windows taskbar unread numbers in neutral black, including the `99+`
  cap, and acknowledge the loaded conversation when its window regains focus,
  without requiring another sidebar click. Notifications use a concise
  conversation title and header-only application branding; audio still follows
  Windows.

- Copy conversation links from the sidebar and paste them as readable title
  chips. Sent references open the original conversation, and agents can read
  its history through the existing file-permission flow without guessing the
  application data directory.

Published release notes remain in `packages/shared/src/changelog.ts` and its
shipped-locale catalogs.
