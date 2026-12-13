# OpenCode Extension: Desktop Dictation

Dictation for OpenCode Desktop V2 on Windows. The menu and messages follow OpenCode's language (English or German). The speech service detects the spoken language independently. This is an independent plugin. Choose Groq, Mistral, Deepgram or ElevenLabs in Dictation settings and provide an API key. New Groq selections default to Whisper Large V3 Turbo. Speech services receive audio to transcribe it and may charge for use.

- The settings menu checks API access without audio. Select **Test connection** to repeat the check.
- Toggle **Auto-send** next to the chat microphone. **Automatic fallback** uses only services you confirmed are free and only after an explicit rejection. Ambiguous uploads are never resent automatically.
- Set the maximum recording time to `0` for no custom time limit. Service and file-size limits still apply.
- Windows keeps the most recent recording encrypted on the PC. Select **↻** to retry when available. Retries never auto-send. The recording format check requires FFmpeg's `ffprobe.exe` on the Windows `PATH` when OpenCode starts.
- Browser dictation requires a compatible adapter providing `browser.dictation`.

To test locally, add the plugin folder to global `opencode.json(c)`, for example `"plugins": ["C:/Plugins/opencode-desktop-diktat"]`. Replace any existing Voice entry first. Remove the entry to uninstall.

![Desktop Dictation settings in English, with service and shortcut controls](https://github.com/ChrizzElabs/opencode-desktop-diktat/releases/download/v1.2.2/dictation-settings-en.png)

## Install from GitHub

```sh
opencode plugin add github:ChrizzElabs/opencode-desktop-diktat#v1.2.2
```

## Support

[Support ChrizzElabs on Ko-fi](https://ko-fi.com/chrizzelabs) with a voluntary contribution. Contributions do not unlock access or perks.

## License

[MIT](LICENSE). External dependencies retain their own licenses.
