# brain für VS Code

Verbindet den Terminal-Agenten `brain` mit dem Editor. Die Erweiterung läuft in VS Code und in Editoren, die darauf aufbauen (VSCodium, Cursor, Windsurf).

## Was sie tut

- **Chat-Fenster:** Wie bei Claude Code gibt es das Gehirn an drei Stellen: links in der Aktivitätsleiste, in der rechten Seitenleiste (Ctrl+Alt+B) und als Knopf oben rechts über jedem Editor, der den Chat als Tab öffnet. Jede dieser Stellen ist ein eigener Chat. Antworten erscheinen formatiert, während sie entstehen, und Werkzeugaufrufe als aufklappbare Karten. Freigaben und Fragen kommen als Knöpfe, mit dem Befehl oder der Änderung darüber. In der Eingabe schlägt `@` Dateien vor, `/` die Skills, und Ctrl+V fügt Bilder ein. Unter der Eingabe liegen:
  - **„+“** für Dateien vom Rechner, Kontext (`@`) und das Web an/aus.
  - **„/“** für die Skills.
  - **Das Modell mit dem Effort.**
  - **Das Mikrofon.**
  - **Der Modus** (Klick oder Shift+Tab).
  - **Die Markierung.**

  Was das Modell nicht kann, etwa Bilder lesen oder Sprache aufschreiben, wird nicht angeboten. Oben liegen frühere Gespräche, ein neues Gespräch und „im Terminal öffnen“. *brain: Open chat in new tab* öffnet einen weiteren Chat als Editor-Tab.

  Lädt die Seite neu (*Developer: Reload Webviews*, Tab in ein anderes Fenster gezogen), läuft brain ungestört weiter, auch mitten in einer Antwort: Der Chat zeigt wieder die fertigen Runden, die laufende Antwort samt Werkzeugaufrufen, die offenen Fragen und dass gearbeitet wird. Ein Gespräch, das in einem anderen Chat offen ist, steht nicht unter den früheren Gesprächen, denn zwei brains auf einem Gespräch würden sich gegenseitig überschreiben. Eine neue Frage holt sich den Fokus nur, wenn gerade nicht getippt wird, und dann nicht für einen ihrer Knöpfe: Enter oder Leertaste geben nichts frei, Tab oder ein Klick wählt. Endet brain, startet *Start again* es mit dem Gespräch neu, sofern es schon gespeichert ist; ältere *Start again*-Knöpfe gelten danach nicht mehr. Eine gestoppte Antwort ist als gestoppt markiert.
- **Datei und Auswahl:** brain weiß, welche Datei vorn liegt, welche Zeilen markiert sind und welche Dateien offen sind.
- **Probleme:** brain kann die Fehler und Warnungen abfragen, die der Editor anzeigt.
- **Änderungen als Diff:** Schlägt brain eine Änderung vor, öffnet sich die Diff-Ansicht des Editors. Mit ✓ (*brain: Accept change*) oder ✗ (*brain: Reject change*) oben rechts wird entschieden; den Tab zu schließen zählt als „geschlossen“. Die Erweiterung schreibt nie selbst in eine Datei, sie meldet brain nur die Entscheidung. Die rechte Seite des Diffs lässt sich nicht bearbeiten.
- **Befehle:**
  - *brain: Start in terminal* (`Strg+Alt+Umschalt+B`, macOS `Cmd+Alt+Umschalt+B`) öffnet ein Terminal und startet dort `brain`.
  - *brain: Insert file reference* tippt `@pfad/zur/datei#L10-20` für die aktuelle Auswahl ins aktive Terminal.

## Bauen und installieren

Die Erweiterung ist in TypeScript geschrieben (`src/`) und braucht zur Laufzeit nichts außer VS Code ab Version 1.85. Im Hauptordner von brain:

```sh
npm install
npm run package:vscode
code --install-extension vscode-extension/brain-vscode-0.1.0.vsix
```

- `npm run package:vscode` übersetzt brain und die Erweiterung (nach `out/`) und packt daraus `brain-vscode-0.1.0.vsix`.
- Das Paketierwerkzeug `@vscode/vsce` lädt `npx` beim ersten Mal aus dem Netz. Es braucht Node 22 oder neuer.
- Ohne Kommandozeile geht die Installation auch in VS Code selbst: Ansicht *Erweiterungen*, Menü `…`, *Aus VSIX installieren…*.
- Nach der Installation das Fenster neu laden.

## Entwicklung

- **Aufbau:**
  - `src/extension.ts` ist der Einstieg, den VS Code lädt.
  - `src/bridge.ts` enthält Server, Auswahl, Probleme, Diffs und Befehle.
  - `src/chat-view.ts` und `src/chat-session.ts` sind das Chat-Fenster auf der Seite der Erweiterung: die Webviews und das `brain`, das für jedes läuft (`--input-format stream-json --output-format stream-json --remote-questions`). `src/protocol.ts` beschreibt die Nachrichten zwischen Seite und Erweiterung.
  - `src/webview/` ist die Seite selbst: `chat.ts` (Gespräch und Eingabe), `popup.ts` (die Liste zum Auswählen über der Eingabe), `tools.ts` (die Karten der Werkzeugaufrufe), `question.ts` (die Karten der Fragen von brain), `microphone.ts` (die Spracheingabe), `markdown.ts`, `icons.ts` und `dom.ts`. Sie wird mit `tsconfig.webview.json` nach `out/web/` übersetzt, als Module für den Browser. Aussehen und Icon liegen in `media/`.
  - `src/values.ts` brauchen Erweiterung und Seite beide: Hilfen für Werte, die von außen kommen.
  - `src/requests.ts` liest und beantwortet Anfragen.
  - `src/references.ts` bildet `@datei#L10-20`.
- **Typen:** `src/editor-api.ts` beschreibt genau den Teil der VS-Code-API, den die Erweiterung nutzt. `extension.ts` übergibt das echte Modul `vscode`. Dabei prüft der Compiler gegen `@types/vscode` 1.85, dass es dazu passt.
- **Tests:** Die Tests von brain lassen die Erweiterung gegen einen Nachbau dieser API laufen (`test/support/fake-vscode.ts`). Sie zählen zur Testabdeckung von 100 %, die `npm run coverage` verlangt.

## Wie brain und die Erweiterung sich finden

- Jedes Editor-Fenster startet einen kleinen Server, der nur unter `127.0.0.1` erreichbar ist, auf einem freien Port.
- Port, Prozessnummer, ein zufälliges Token und die geöffneten Ordner stehen in `~/.brain/ide/<port>.json` (oder unter `BRAIN_CONFIG_DIR`, wenn gesetzt). Die Datei ist nur für den eigenen Benutzer lesbar und wird beim Schließen des Fensters entfernt.
- brain liest diese Dateien und verbindet sich mit dem Fenster, dessen Ordner zum Arbeitsverzeichnis passt. Wird brain über *brain: Start in terminal* gestartet, ist `BRAIN_IDE_PORT` gesetzt und genau dieses Fenster gemeint.
- Jede Anfrage braucht das Token; Anfragen, die nicht an `127.0.0.1:<port>` oder `localhost:<port>` adressiert sind, werden abgelehnt.

Liegt `brain` nicht im `PATH`, lässt sich der Startbefehl in den Benutzereinstellungen unter `brain.command` ändern.
