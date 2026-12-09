# OpenCode Voice

Deutsches Diktat für OpenCode Desktop V2 unter Windows. Dies ist ein unabhängiges Plugin und gehört nicht zum OpenCode-Projekt. Wähle in den Diktat-Einstellungen Groq, Mistral, Deepgram oder ElevenLabs und verwende einen API-Schlüssel. Groq startet bei neuer Auswahl mit Whisper Large V3 Turbo. Die Sprachdienste erhalten den Ton zur Erkennung und können Kosten berechnen.

- Beim Öffnen prüft das Menü den API-Zugang ohne Audio. **Verbindung testen** steht direkt neben dem Status und wiederholt die Prüfung.
- **Automatisches Senden** lässt sich direkt neben dem Mikrofon im Chat ein- oder ausschalten.
- **Automatisch ausweichen** verwendet bei eindeutiger Ablehnung den nächsten Dienst, dessen Schlüssel du einmal als kostenlos ohne automatische Abrechnung bestätigt hast. Bei unklarer Übertragung schickt das Plugin den Ton nicht von selbst nochmals ab. Der ausdrücklich gewählte Hauptdienst kann kostenpflichtig sein.
- **Maximale Aufnahmedauer:** `0` setzt keine eigene Zeitgrenze. Technische Größen- und Anbietergrenzen bleiben bestehen.
- Windows speichert die letzte Aufnahme verschlüsselt auf dem PC. Wenn **↻** erscheint, kannst du sie erneut erkennen lassen. Beim Wiederholen bleibt automatisches Absenden aus. Für die Formatprüfung muss `ffprobe.exe` (aus FFmpeg) im Windows-`PATH` liegen, bevor OpenCode startet.
- Browser-Diktat benötigt einen passenden Browser-Adapter, der `browser.dictation` bereitstellt.

Für einen lokalen Test den Plugin-Ordner in die globale `opencode.json(c)` eintragen, beispielsweise `"plugins": ["C:/Plugins/opencode-desktop-diktat"]`. Falls bereits ein Voice-Plugin eingetragen ist, dessen Eintrag vorher ersetzen. Zum Entfernen den Eintrag wieder herausnehmen.
