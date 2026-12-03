# brain für JetBrains-IDEs

Verbindet den Terminal-Agenten `brain` mit der IDE. Das Plugin läuft in PhpStorm, IntelliJ IDEA, WebStorm, PyCharm und den anderen IDEs auf der IntelliJ-Plattform, ab Version 2023.3. Es spricht genau das Protokoll der [Erweiterung für VS Code](../vscode-extension/README.md), brain merkt keinen Unterschied.

## Was es tut

- **Datei und Auswahl:** brain weiß, welche Datei vorn liegt, welche Zeilen markiert sind und welche Dateien offen sind.
- **Probleme:** brain kann die Fehler und Warnungen abfragen, die die IDE in geöffneten Dateien markiert hat.
- **Änderungen als Diff:** Schlägt brain eine Änderung vor, öffnet sich ein Diff-Fenster der IDE: links die Datei, wie die IDE sie hat (bei einer neuen Datei nichts), rechts der Vorschlag. Mit *Accept* oder *Reject* wird entschieden; das Fenster anders zu schließen (Escape, Schließen-Knopf) zählt als „geschlossen“. Das Plugin schreibt nie selbst in eine Datei, es meldet brain nur die Entscheidung. Keine Seite lässt sich bearbeiten: links steht eine Kopie der Datei, damit nichts an brain vorbei in ihr landet. Kein Knopf ist vorausgewählt, Enter im Diff nimmt also nichts an.
- **Aktionen** (im Menü *Tools → brain*):
  - *Start brain in Terminal* (`Strg+Alt+Umschalt+B`, macOS `Cmd+Alt+Umschalt+B`) öffnet einen Tab im Terminal der IDE und startet dort `brain`. Ein zweites Mal bringt denselben Tab nach vorn.
  - *Insert File Reference* tippt `@pfad/zur/datei#L10-20` für die aktuelle Auswahl ins Terminal, ohne Enter. Die Aktion steht auch im Kontextmenü des Editors.
- **Werkzeugfenster *brain*:** Das Gehirn in der rechten Werkzeugleiste öffnet ein Fenster mit Knöpfen für beide Aktionen; *Start brain in Terminal* steht zusätzlich in seiner Titelleiste.
- **Einstellung:** Liegt `brain` nicht im `PATH`, lässt sich der Startbefehl unter *Settings → Tools → brain* ändern. Die Einstellung gilt für die IDE, nicht für ein Projekt: Ein fremdes Projekt soll nicht bestimmen, was im Terminal läuft.

## Installieren

1. Das Plugin bauen (siehe unten) oder die fertige Datei `brain-jetbrains-0.1.0.zip` aus diesem Ordner nehmen.
2. In der IDE *Settings → Plugins* öffnen, auf das Zahnrad ⚙ klicken und *Install Plugin from Disk…* wählen.
3. `jetbrains-plugin/brain-jetbrains-0.1.0.zip` auswählen und die IDE neu starten, wenn sie danach fragt.

Das Plugin liegt nicht im JetBrains Marketplace. Es braucht nur die Plattform und das Terminal-Plugin, das jede dieser IDEs mitbringt.

## Bauen

Gebraucht wird ein JDK 17 (etwa Temurin). Gradle muss nicht installiert sein, der Gradle-Wrapper lädt es beim ersten Mal. Im Hauptordner von brain:

```sh
npm run package:jetbrains
```

Das führt in `jetbrains-plugin/` die Tests aus, prüft die Testabdeckung, baut das Plugin und das Programm für den Ende-zu-Ende-Test (siehe unten). Ohne npm geht es auch direkt:

```sh
cd jetbrains-plugin
./gradlew test koverVerify buildPlugin e2eJar   # unter Windows: gradlew.bat …
./gradlew verifyPlugin                           # Plugin Verifier gegen PhpStorm 2023.3.8 und 2026.3.0.1
```

- Das Ergebnis liegt in `build/distributions/brain-jetbrains-0.1.0.zip` und als Kopie in diesem Ordner.
- Beim ersten Bauen lädt Gradle PhpStorm 2023.3.8 (rund 700 MB): Gegen diese Version wird übersetzt, weil sie die älteste ist, die das Plugin erlaubt. `verifyPlugin` lädt zusätzlich PhpStorm 2026.3.0.1 (rund 1,2 GB).
- Die Aufgaben `runIde`, `testUi` und `testIdePerformance` sind abgeschaltet: Sie würden ein echtes IDE-Fenster starten.

## Wie brain und das Plugin sich finden

- Jedes Projektfenster startet einen kleinen Server, der nur unter `127.0.0.1` erreichbar ist, auf einem freien Port.
- Port, Prozessnummer der IDE, ein zufälliges Token, der Name der IDE (etwa „PhpStorm“) und die Ordner des Projekts stehen in `~/.brain/ide/<port>.json`, oder unter `BRAIN_CONFIG_DIR`, wenn das in der Umgebung der IDE gesetzt ist. Die Datei ist nur für den eigenen Benutzer lesbar und wird beim Schließen des Projekts entfernt.
- brain liest diese Dateien und verbindet sich mit dem Fenster, dessen Ordner zum Arbeitsverzeichnis passt.
- Jedes Terminal, das die IDE in diesem Fenster öffnet, bekommt `BRAIN_IDE_PORT` gesetzt. brain verbindet sich dort von selbst und mit genau diesem Fenster. Aus einem anderen Terminal verbindet `brain --ide` oder `/ide`.
- Jede Anfrage braucht das Token; Anfragen, die nicht an `127.0.0.1:<port>` oder `localhost:<port>` adressiert sind, werden abgelehnt.

## Unterschiede zur VS-Code-Erweiterung

- **Diff im eigenen Fenster:** Die Erweiterung für VS Code zeigt den Diff in einem Editor-Tab, das Plugin in einem eigenen Fenster, das die IDE nicht blockiert. So weiß es sicher, wann der Diff zu ist, und *Accept* und *Reject* sind Knöpfe in diesem Fenster.
- **`BRAIN_IDE_PORT` in jedem Terminal des Fensters:** VS Code setzt die Variable nur im Terminal, das *Start in terminal* öffnet. Die IDE lässt sie ein Plugin nur für alle ihre Terminals setzen. Dafür verbindet sich brain in jedem Terminal des Projektfensters von selbst.
- **Probleme:** VS Code kennt die Probleme aller Dateien, die ein Sprachserver gemeldet hat. Die IDE analysiert nur Dateien, die in einem Editor offen sind, und erst, wenn sie damit fertig ist. Eine Datei, die nicht offen ist, hat für brain keine Probleme. Gemeldet werden Fehler (`error`), Warnungen (`warning`) und schwache Warnungen (`info`); als `code` steht die Inspektion dabei, die das Problem fand.
- **Ordner, die keiner sind:** `/open` mit einem Ordner beantwortet das Plugin mit 400 („is a folder, not a file“), die Erweiterung für VS Code mit dem Fehler des Editors (500).

## Entwicklung

- **Aufbau:**
  - `src/main/kotlin/brain/jetbrains/core/` ist das Plugin ohne IDE: Server (`HttpServer.kt`, `HttpRequest.kt`, `Exchange.kt`), Anfragen (`Requests.kt`, `Json.kt`), Lock-Datei (`LockFile.kt`), Auswahl und Warten auf Änderungen (`SelectionWatch.kt`), offene Diffs (`PendingDiffs.kt`), `@datei#L10-20` (`References.kt`) und alles zusammen in `Bridge.kt`.
  - `src/main/kotlin/brain/jetbrains/core/EditorApi.kt` beschreibt genau das, was das Plugin von der IDE braucht, wie `editor-api.ts` bei der VS-Code-Erweiterung.
  - `src/main/kotlin/brain/jetbrains/platform/` ist der dünne Adapter zur IntelliJ-Plattform: Er übersetzt nur zwischen der IDE und `EditorApi`.
  - `src/main/resources/META-INF/plugin.xml` meldet Start, Aktionen, Tastenkürzel, Einstellung und die Umgebung der Terminals an.
- **Kotlin:** Das Plugin ruft nur auf, was die Kotlin-Bibliothek von 2023.3 (Kotlin 1.9) kennt, und bringt keine eigene mit. JSON liest und schreibt es selbst, damit es nichts mitliefert, was die IDE in einer anderen Version hat.
- **Tests:** JUnit 5 in `src/test/kotlin/`. Sie lassen die echte `Bridge` mit echtem Server gegen eine nachgebaute IDE (`FakeEditor.kt`) laufen und sprechen HTTP Byte für Byte (`Raw.kt`), so wie die Tests der VS-Code-Erweiterung.

### Testabdeckung

`./gradlew koverVerify` verlangt 100 % der Zeilen und der Zweige. Ausgenommen ist nur das Paket `brain.jetbrains.platform`, der Adapter zur IDE:

| Datei | Was sie tut |
| --- | --- |
| `BrainService.kt` | hält die `Bridge` eines Projekts, meldet ihr Cursor, Auswahl, Tabs und Ordner und stoppt sie, wenn das Projekt schließt |
| `BrainStartup.kt` | startet den Dienst, sobald ein Projekt offen ist |
| `IdeEditor.kt` | `EditorApi` auf der Plattform: Editoren, Markierungen der Analyse, Dateien öffnen, Diffs, Meldungen |
| `IdeTerminals.kt` | Tabs im Terminal der IDE öffnen, finden und beschreiben |
| `BrainDiffDialog.kt` | das Diff-Fenster mit *Accept* und *Reject* |
| `BrainTerminalCustomizer.kt` | setzt `BRAIN_IDE_PORT` in den Terminals des Fensters |
| `BrainActions.kt` | die beiden Aktionen |
| `BrainToolWindow.kt` | das Werkzeugfenster *brain* mit seinen Knöpfen |
| `BrainSettings.kt` | die Einstellung für den Startbefehl und ihre Seite |
| `Edt.kt` | Aufgaben auf dem Thread der Oberfläche ausführen |

Warum: Diese Klassen rufen nur die IntelliJ-Plattform auf und laufen nur in einer gestarteten IDE. Was zu entscheiden ist (welche Anfrage was bedeutet, wann sich die Auswahl geändert hat, welcher Diff wie ausging, welche Schwere ein Problem hat, welcher Befehl startet, welcher Text ins Terminal kommt), steht im Kern und ist vollständig getestet. Der Adapter wird gegen die echte Plattform von PhpStorm 2023.3.8 übersetzt, und der Plugin Verifier prüft ihn gegen PhpStorm 2023.3.8 und 2026.3.0.1.

### Ende-zu-Ende-Test

`./gradlew e2eJar` baut `build/e2e/brain-jetbrains-e2e.jar`: die echte `Bridge` auf der nachgebauten IDE als eigenes Programm (`src/test/kotlin/brain/jetbrains/e2e/E2eMain.kt`). Der Test `test/int-ide-jetbrains.test.ts` im Hauptordner startet es und lässt brains echten Client (`IdeLink`, `findIdes`) damit sprechen: Lock-Datei finden, verbinden, Auswahl und ihre Änderungen, Probleme, Datei öffnen, Diff annehmen, ablehnen und zurücknehmen, Fenster schließen. Ohne das gebaute Programm oder ohne Java überspringt er sich.

## Was geprüft ist und was nicht

Geprüft:

- Der Kern mit 73 Tests, Abdeckung 100 % der Zeilen und Zweige (Kover).
- brains echter Client gegen den Server des Plugins, in 7 Tests unter Windows.
- Der Plugin Verifier meldet das Plugin als kompatibel mit PhpStorm 2023.3.8 (Build 233) und PhpStorm 2026.3.0.1 (Build 263). Er meldet keine Verwendung interner API.

Nicht geprüft:

- **In einer laufenden IDE ist das Plugin noch nicht ausprobiert,** weder in PhpStorm noch in einer anderen. Ungeprüft ist damit alles im Adapter: ob das Diff-Fenster so aussieht und sich so verhält wie beschrieben, ob die Ereignisse von Cursor und Tabs ankommen, ob die Probleme aus der Analyse vollständig sind, ob Terminal-Tab und Tastenkürzel funktionieren.
- **Terminal in neuen IDEs:** In PhpStorm 2026.3 meldet der Verifier, dass der Weg, auf dem das Plugin einen Terminal-Tab öffnet (`createLocalShellWidget`), entfernt werden soll, und dass der Weg für `BRAIN_IDE_PORT` (`LocalTerminalCustomizer`) veraltet ist. Beide gibt es dort noch; einen gemeinsamen Ersatz, den auch 2023.3 kennt, gibt es nicht. Fehlt der erste Weg eines Tages, sagt *Start brain in Terminal*, was stattdessen zu tun ist. Ob beide mit dem neuen Terminal von 2025.2 und später zusammenarbeiten, ist offen.
- **macOS und Linux:** Der Kern und der Ende-zu-Ende-Test liefen nur unter Windows. Die Rechte der Lock-Datei (nur für den eigenen Benutzer) werden unter Linux und macOS gesetzt, sind aber dort nicht getestet.
- **Remote-Entwicklung** (JetBrains Gateway, Dev Containers) wird nicht unterstützt: Server und Lock-Datei liegen auf dem Rechner, auf dem die IDE-Oberfläche läuft.
