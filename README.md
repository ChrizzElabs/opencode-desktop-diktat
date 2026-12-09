# OpenCode Voice

Diktat für OpenCode Desktop V2 unter Windows. Menü und Meldungen folgen der OpenCode-Sprache (Deutsch oder Englisch); der Sprachdienst erkennt die gesprochene Sprache unabhängig davon. Dies ist ein unabhängiges Plugin. Wähle in den Diktat-Einstellungen Groq, Mistral, Deepgram oder ElevenLabs und verwende einen API-Schlüssel. Groq startet bei neuer Auswahl mit Whisper Large V3 Turbo. Die Sprachdienste erhalten den Ton zur Erkennung und können Kosten berechnen.

- Beim Öffnen prüft das Menü den API-Zugang ohne Audio. **Verbindung testen** steht direkt neben dem Status und wiederholt die Prüfung.
- **Automatisches Senden** lässt sich direkt neben dem Mikrofon im Chat ein- oder ausschalten.
- **Automatisch ausweichen** verwendet bei eindeutiger Ablehnung den nächsten Dienst, dessen Schlüssel du einmal als kostenlos ohne automatische Abrechnung bestätigt hast. Bei unklarer Übertragung schickt das Plugin den Ton nicht von selbst nochmals ab. Der ausdrücklich gewählte Hauptdienst kann kostenpflichtig sein.
- **Maximale Aufnahmedauer:** `0` setzt keine eigene Zeitgrenze. Technische Größen- und Anbietergrenzen bleiben bestehen.
- Windows speichert die letzte Aufnahme verschlüsselt auf dem PC. Wenn **↻** erscheint, kannst du sie erneut erkennen lassen. Beim Wiederholen bleibt automatisches Absenden aus. Für die Formatprüfung muss `ffprobe.exe` (aus FFmpeg) im Windows-`PATH` liegen, bevor OpenCode startet.
- Browser-Diktat benötigt einen passenden Browser-Adapter, der `browser.dictation` bereitstellt.

Für einen lokalen Test den Plugin-Ordner in die globale `opencode.json(c)` eintragen, beispielsweise `"plugins": ["C:/Plugins/opencode-desktop-diktat"]`. Falls bereits ein Voice-Plugin eingetragen ist, dessen Eintrag vorher ersetzen. Zum Entfernen den Eintrag wieder herausnehmen.

## English

Dictation for OpenCode Desktop V2 on Windows. The menu and messages follow OpenCode's language (English or German). The speech service detects the spoken language independently. This is an independent plugin. Choose Groq, Mistral, Deepgram or ElevenLabs in Dictation settings and provide an API key. New Groq selections default to Whisper Large V3 Turbo. Speech services receive audio to transcribe it and may charge for use.

- The settings menu checks API access without audio. Select **Test connection** to repeat the check.
- Toggle **Auto-send** next to the chat microphone. **Automatic fallback** uses only services you confirmed are free and only after an explicit rejection. Ambiguous uploads are never resent automatically.
- Set the maximum recording time to `0` for no custom time limit. Service and file-size limits still apply.
- Windows keeps the most recent recording encrypted on the PC. Select **↻** to retry when available. Retries never auto-send. The recording format check requires FFmpeg's `ffprobe.exe` on the Windows `PATH` when OpenCode starts.
- Browser dictation requires a compatible adapter providing `browser.dictation`.

To test locally, add the plugin folder to global `opencode.json(c)`, for example `"plugins": ["C:/Plugins/opencode-desktop-diktat"]`. Replace any existing Voice entry first. Remove the entry to uninstall.
