# OpenCode Extension: Desktop Dictation — Installation

For OpenCode Desktop V2 on Windows x64. See `SHA256SUMS.txt` for the download hashes. The setup follows the Windows display language (German or English; other languages fall back to English). After installation, the dictation interface follows the language selected in **OpenCode**.

## Windows setup

1. Exit OpenCode Desktop and stop its local background service (`opencode service stop`), so the plugin is not in use.
2. If replacing a GitHub installation, remove its exact plugin entry using `opencode plugin remove <spec>` (`opencode plugin list` shows the spec). If replacing an extracted archive, remove its path from the global `plugins` array in `opencode.json(c)`, or move its directory out of `plugins` if it was installed by directory discovery. Keep the old archive or folder for rollback.
3. Run `Desktop-Dictation-Setup-1.2.3-x64.exe` and open OpenCode Desktop again. In **Settings → Extensions → Plugins**, check that Desktop Dictation is active on the local server. Open the microphone settings and select your speech provider.

The setup uses OpenCode's global plugin discovery folder, normally `%USERPROFILE%\.config\opencode\plugins\opencode-desktop-diktat-setup`. If you run OpenCode with `OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME`, run setup with the same environment. Setup does not edit `opencode.json(c)` or OpenCode's data store. Existing dictation settings are associated with the same plugin ID. Use only one installation method at a time.

To reinstall, run the same setup again after stopping OpenCode. To uninstall, stop OpenCode and run `unins000.exe` in the plugin folder. Setup uses a file-based uninstaller and does not create an Installed Apps entry. Dictation settings are kept. To roll back, uninstall the setup, restore the previous plugin path or pinned GitHub tag, and start OpenCode again.

## TGZ archive

Extract `opencode-desktop-diktat-1.2.3.tgz` and add the resulting `package` directory (the one containing `package.json`) to the global `opencode.json(c)`, for example:

```jsonc
{
  "plugins": ["C:/Plugins/desktop-dictation-1.2.3/package"]
}
```

Keep any other existing entries. Remove this one to uninstall or change the path to switch versions. The CLI's `plugin add` accepts Git and npm specs; use the extracted directory for the local archive.

## CLI from GitHub

After the `v1.2.3` tag is published:

```sh
opencode plugin add github:ChrizzElabs/opencode-desktop-diktat#v1.2.3
```

Use the previous tag (for example `#v1.2.2`) to roll back. Restart the Desktop and its local service after switching installation methods.

Dictation supports Groq, Mistral, Deepgram and ElevenLabs. A speech service receives the audio needed for transcription and may charge for use. Windows recording validation needs `ffprobe.exe` (FFmpeg) on `PATH`. Browser dictation additionally requires an adapter implementing `browser.dictation`.
