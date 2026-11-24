# brain für VS Code

Verbindet den Terminal-Agenten `brain` mit dem Editor. Die Erweiterung läuft in VS Code und in Editoren, die darauf aufbauen (VSCodium, Cursor, Windsurf).

## Was sie tut

- **Datei und Auswahl:** brain weiß, welche Datei vorn liegt, welche Zeilen markiert sind und welche Dateien offen sind.
- **Probleme:** brain kann die Fehler und Warnungen abfragen, die der Editor anzeigt.
- **Änderungen als Diff:** Schlägt brain eine Änderung vor, öffnet sich die Diff-Ansicht des Editors. Mit ✓ (*brain: Accept change*) oder ✗ (*brain: Reject change*) oben rechts wird entschieden; den Tab zu schließen zählt als „geschlossen“. Die Erweiterung schreibt nie selbst in eine Datei, sie meldet brain nur die Entscheidung. Die rechte Seite des Diffs lässt sich nicht bearbeiten.
- **Befehle:**
  - *brain: Start in terminal* (`Strg+Alt+Umschalt+B`, macOS `Cmd+Alt+Umschalt+B`) öffnet ein Terminal und startet dort `brain`.
  - *brain: Insert file reference* tippt `@pfad/zur/datei#L10-20` für die aktuelle Auswahl ins aktive Terminal.

## Bauen und installieren

Es gibt keinen Build-Schritt und keine Abhängigkeiten. In diesem Ordner:

```sh
npx @vscode/vsce package --allow-missing-repository --skip-license
code --install-extension brain-vscode-0.1.0.vsix
```

`npx` lädt das Paketierwerkzeug beim ersten Mal aus dem Netz. Die beiden Schalter ersparen die Rückfragen, weil hier weder ein Repository noch eine Lizenzdatei eingetragen ist. Nach der Installation das Fenster neu laden.

## Wie brain und die Erweiterung sich finden

- Jedes Editor-Fenster startet einen kleinen Server, der nur unter `127.0.0.1` erreichbar ist, auf einem freien Port.
- Port, Prozessnummer, ein zufälliges Token und die geöffneten Ordner stehen in `~/.brain/ide/<port>.json` (oder unter `BRAIN_CONFIG_DIR`, wenn gesetzt). Die Datei ist nur für den eigenen Benutzer lesbar und wird beim Schließen des Fensters entfernt.
- brain liest diese Dateien und verbindet sich mit dem Fenster, dessen Ordner zum Arbeitsverzeichnis passt. Wird brain über *brain: Start in terminal* gestartet, ist `BRAIN_IDE_PORT` gesetzt und genau dieses Fenster gemeint.
- Jede Anfrage braucht das Token; Anfragen, die nicht an `127.0.0.1:<port>` oder `localhost:<port>` adressiert sind, werden abgelehnt.

Liegt `brain` nicht im `PATH`, lässt sich der Startbefehl in den Benutzereinstellungen unter `brain.command` ändern.
