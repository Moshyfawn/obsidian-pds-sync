# PDS Sync

Sync your Obsidian vault across devices through your [Atmosphere](https://atproto.com) account, end-to-end encrypted. Publish the notes you choose to the Atmosphere with [standard.site](https://standard.site).

- **Yours.** The vault lives privately in your Atmosphere account, with nothing in between.
- **Encrypted.** Notes, attachments, file names and folders are encrypted on your device. Your hosting provider sees only ciphertext.
- **Whole vault.** Notes, canvases, bases and attachments sync both ways, on desktop and mobile.
- **No lost edits.** Edits to different parts of a note merge. Overlapping edits keep both versions as a conflicted copy.
- **Optional publishing.** Tick one property and the note appears in your Leaflet, pckt or Sequoia publication. Comments, private links and other frontmatter stay private.

```yaml
---
title: Hello, world
atproto_publish: true
---
```

---

## Requirements

- Obsidian 1.13.4 or later.
- An Atmosphere account whose hosting provider supports personal spaces, such as an account hosted by Bluesky.

## Getting started

1. **Install.** Download `main.js` and `manifest.json` from the [latest release](https://github.com/Moshyfawn/obsidian-pds-sync/releases), put them in `<vault>/.obsidian/plugins/pds-sync/`, and enable **PDS Sync** in **Settings → Community plugins**.
2. **Sign in.** In **Settings → PDS Sync**, enter your Bluesky or other Atmosphere handle and select **Sign in**. Your browser opens, then returns you to Obsidian. On a phone, select **Open sign-in page** first.
3. **Connect the vault.** Next to **Remote vault**, select **Choose**, create a new vault, set a passphrase and save the recovery key.
4. **Add another device.** Install and sign in there, select **Choose** next to **Remote vault**, pick the same vault and enter your passphrase once.

Sync then runs on its own: when Obsidian opens, shortly after you edit, and every few minutes. **Sync now** is in the command palette, the status bar and **Settings → PDS Sync**.

> **Keep your recovery key.** Without it or your passphrase, nobody can decrypt your vault.

## Publishing

1. In **Settings → PDS Sync → Publishing**, turn on **Publish notes** and approve the extra access.
2. Pick your publication. Create one in Leaflet, pckt or Sequoia first.
3. Tick `atproto_publish` on a note, or choose **Publish to** your publication in its file menu. Untick it, or choose **Unpublish**, to take the post down.

**Copy public link** in the file menu copies a post's URL.

## Privacy

- **Network.** The plugin talks only to your PDS and its sign-in server, the sign-in page at `obsidian-pds-sync.2877686.xyz`, and the services that resolve your handle (Cloudflare DNS, your handle's domain, `plc.directory`). No analytics.
- **Plain mode.** You can turn encryption off. Your PDS host can then read the vault, but it still isn't public.
- **Config stays local.** `.obsidian/` never syncs.

## Develop

```sh
bun ci
bun run dev
bun test
```

Run the contract tests against a local PDS with `test/pds/up.sh`, then `PDS_URL=http://localhost:2583 bun run test:contract`.

## License

MIT
