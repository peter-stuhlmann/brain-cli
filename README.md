# brain

`brain` ist ein KI-Assistent fürs Terminal: Er liest und ändert Code, führt Befehle aus und sucht im Web – ähnlich wie Claude Code von Anthropic, aber mit einem Modell deiner Wahl. Das kann ein Anbieter wie OpenAI, Anthropic, Google, Azure oder Amazon Bedrock sein oder ein eigener Server wie Ollama oder LM Studio. `brain` läuft auf macOS, Windows und Linux.

Bevor `brain` etwas verändert, fragt es dich. Während es arbeitet, kannst du weiterschreiben. Mit Skills, Plugins, MCP-Servern und Hooks lässt es sich erweitern.

> **Die Oberfläche von `brain` ist englisch:** Menüs, Meldungen und Fragen. Diese Anleitung zitiert sie deshalb im Original, etwa „Yes, and don't ask again …“.

`brain` steht unter der MIT-Lizenz, siehe [Lizenz](#lizenz).

## Inhalt

- [Installation](#installation)
- [Erste Schritte](#erste-schritte)
- [Modell einrichten](#modell-einrichten): [Profile](#profile), [Was das Modell kann](#was-das-modell-kann), [Schlüssel im Schlüsselbund](#schlüssel-im-schlüsselbund), [Anbieter](#anbieter), [Kontextgröße](#kontextgröße), [Modelle für kleine, mittlere und große Arbeit](#modelle-für-kleine-mittlere-und-große-arbeit), [Amazon Bedrock](#amazon-bedrock), [Vorrang](#vorrang)
- [In der Sitzung](#in-der-sitzung): [Schreiben, während das Modell arbeitet](#schreiben-während-das-modell-arbeitet), [Dateien erwähnen](#dateien-erwähnen), [Bilder](#bilder), [Spracheingabe](#spracheingabe), [Text einfügen](#text-einfügen), [Darstellung](#darstellung)
- [Freigaben](#freigaben): [Die Frage](#die-frage), [Modi](#modi), [Planmodus](#planmodus), [Regeln](#regeln)
- [Gespräche](#gespräche): [Speichern und fortsetzen](#speichern-und-fortsetzen), [Checkpoints](#checkpoints), [Lange Gespräche](#lange-gespräche), [Verbrauch und Kosten](#verbrauch-und-kosten), [Geplante Prompts](#geplante-prompts)
- [Tools, Unter-Agenten und Worktrees](#tools-unter-agenten-und-worktrees): [Tools](#tools), [Web](#web), [Unter-Agenten](#unter-agenten), [Worktrees](#worktrees)
- [Anweisungen für das Modell](#anweisungen-für-das-modell): [Anweisungsdateien](#anweisungsdateien), [Notizen des Modells](#notizen-des-modells), [Was das Modell sonst erfährt](#was-das-modell-sonst-erfährt)
- [Erweitern](#erweitern): [Skills](#skills), [Plugins](#plugins), [MCP-Server](#mcp-server), [Hooks](#hooks), [Sprachserver (LSP)](#sprachserver-lsp), [Editor (VS Code, JetBrains)](#editor-vs-code-jetbrains)
- [Einstellungen](#einstellungen): [Wo Einstellungen stehen](#wo-einstellungen-stehen), [Alle Einstellungen](#alle-einstellungen), [Einstellungen eines Projekts](#einstellungen-eines-projekts), [Dateien von Claude Code](#dateien-von-claude-code), [Ausgabestile, Farben und Benachrichtigungen](#ausgabestile-farben-und-benachrichtigungen), [Statuszeile](#statuszeile)
- [Sicherheit](#sicherheit): [Sandbox](#sandbox), [Protokoll](#protokoll), [Richtlinien eines Administrators](#richtlinien-eines-administrators)
- [Skripte und Automatisierung](#skripte-und-automatisierung)
- [Referenz](#referenz): [Optionen](#optionen), [Befehle im Terminal](#befehle-im-terminal), [Befehle in der Sitzung](#befehle-in-der-sitzung), [Tasten](#tasten), [Umgebungsvariablen](#umgebungsvariablen), [Dateien in ~/.brain](#dateien-in-brain), [Dateien im Projektordner](#dateien-im-projektordner)
- [Grenzen](#grenzen)
- [Entwicklung](#entwicklung)
- [Lizenz](#lizenz)

## Installation

Voraussetzung ist Node.js 20.3 oder neuer. Zum Herunterladen brauchst du Git.

```bash
git clone https://github.com/peter-stuhlmann/brain-cli.git brain
cd brain
npm install     # lädt die Abhängigkeiten und baut das Projekt
npm link        # macht den Befehl `brain` überall verfügbar
```

`brain --version` zeigt danach die Version. Deinstallieren: `npm unlink -g brain-cli`.

## Erste Schritte

1. **Modell einrichten.** `brain config` fragt der Reihe nach: Anbieter, Adresse (bei einem eigenen Server Pflicht, bei Bedrock stattdessen die Region), Modell, API-Key (auf Wunsch sicher im [Schlüsselbund](#schlüssel-im-schlüsselbund) des Systems) und einen Namen. Du wählst mit den Pfeiltasten und bestätigst mit Enter. Währenddessen prüft `brain` im Hintergrund, [was das Modell kann](#was-das-modell-kann): Tools aufrufen, Bilder lesen, Bilder erstellen, Sprache mitschreiben. Heraus kommt ein *Profil* in der Config `~/.brain/config.json`; das erste Profil wird zum Standard.

   Es geht auch ohne Profil, zum Beispiel mit einem lokalen Ollama-Server:

   ```bash
   brain --base-url http://localhost:11434/v1 --model qwen3-coder
   ```

2. **Prüfen.** `brain doctor` sagt, ob der Anbieter antwortet, ob er das Modell kennt und ob Shell und Git gefunden werden.
3. **Starten.** Wechsle in den Ordner deines Projekts und tippe `brain`.
4. **Fragen.** Schreib eine Nachricht und drück Enter, etwa `erklär mir den Aufbau dieses Projekts`. Das Modell liest dafür Dateien; im Projektordner braucht das keine Freigabe.
5. **Freigeben.** Will das Modell eine Datei ändern oder einen Befehl ausführen, zeigt `brain` die Änderung als Diff oder den Befehl und fragt:

   ```
   Run this command?
     Yes
     Yes, and don't ask again for "npm test" commands this session
     No
   ```

   `y` erlaubt, `n` oder Esc lehnt ab. Mehr dazu unter [Freigaben](#freigaben).
6. **Weiter.** `/help` (oder `?` in leerer Zeile) zeigt alle Befehle. Esc stoppt eine laufende Antwort, zweimal Ctrl+C oder zweimal Ctrl+D beendet `brain`. `brain -c` setzt das letzte Gespräch in diesem Ordner später fort.

Häufige Aufrufe:

```bash
brain                              # interaktive Sitzung im aktuellen Ordner
brain "erklär mir dieses Projekt"  # interaktiv, mit erster Nachricht
brain -c                           # das letzte Gespräch dieses Ordners fortsetzen
brain -r                           # ein früheres Gespräch auswählen
brain -r refactoring               # das Gespräch mit diesem Namen (oder dieser Id) fortsetzen
brain -p "fasse README.md zusammen"   # einmal antworten und beenden
git diff | brain -p "schreib eine Commit-Message"   # stdin wird an den Prompt angehängt
brain --profile claude             # ein anderes Profil
brain -w feature                   # in einem eigenen Git-Worktree arbeiten
brain doctor                       # prüfen, ob alles funktioniert
brain usage                        # verbrauchte Tokens und Kosten (auch: brain usage week)
```

Alle Optionen stehen in der [Referenz](#optionen); `brain --help` zeigt sie ebenfalls.

**Begriffe**, die in dieser Anleitung immer dasselbe meinen:

| Begriff | Bedeutung |
|---|---|
| Sitzung | ein Start von `brain`, vom Aufruf bis zum Beenden |
| Gespräch | was du und das Modell schreiben. `brain` speichert es, damit du es später fortsetzen kannst |
| Profil | Anbieter, Modell und Schlüssel unter einem Namen, siehe [Modell einrichten](#modell-einrichten) |
| Config | die Datei `~/.brain/config.json` (Windows: `%USERPROFILE%\.brain\config.json`) |
| Einstellungen | die Schlüssel, die festlegen, wie sich `brain` verhält; sie stehen in der Config und in Dateien des Projekts, siehe [Einstellungen](#einstellungen) |
| Freigabe | deine Erlaubnis, bevor `brain` etwas verändert, siehe [Freigaben](#freigaben) |
| Tool | eine Fähigkeit, die das Modell aufrufen kann, etwa eine Datei lesen oder einen Befehl ausführen |
| Token, Kontext | Tokens sind die Textstücke, in denen ein Modell rechnet. Der Kontext ist, wie viel Text es auf einmal verarbeiten kann |
| Einmal-Modus | `brain -p`: eine Antwort, dann endet `brain` |

## Modell einrichten

### Profile

Ein Profil sagt `brain`, mit welchem Anbieter und welchem Modell es arbeitet. Profile stehen in der Config; `brain config path` zeigt, wo sie liegt.

```json
{
  "default": "local",
  "profiles": {
    "local": {
      "provider": "openai-compatible",
      "baseURL": "http://localhost:11434/v1",
      "model": "qwen3-coder",
      "contextWindow": 32000
    },
    "claude": {
      "provider": "anthropic",
      "apiKey": "env:ANTHROPIC_API_KEY",
      "model": "claude-sonnet-5-5",
      "contextWindow": 200000
    }
  }
}
```

| Feld im Profil | Bedeutung |
|---|---|
| `provider` | der Anbieter, siehe [Anbieter](#anbieter) |
| `model` | Name des Modells, bei Azure der Name des Deployments |
| `baseURL` | Adresse der API. Pflicht bei `openai-compatible`, sonst optional |
| `apiKey` | der Schlüssel selbst, `env:NAME` (dann liest `brain` ihn aus der Umgebungsvariablen `NAME`) oder `keychain:NAME` (dann liegt er im [Schlüsselbund](#schlüssel-im-schlüsselbund) des Systems); in den beiden letzten Fällen steht kein Geheimnis in der Config |
| `contextWindow` | Kontextgröße des Modells in Tokens (Standard 128000), siehe [Kontextgröße](#kontextgröße) |
| `effort` | wie gründlich dieses Modell standardmäßig nachdenkt: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `fallbackModel` | Ausweichmodell, wenn dieses überlastet oder nicht vorhanden ist |
| `tools` | `false` für Modelle ohne Tool-Aufrufe; dann ist `brain` ein reiner Chat |
| `headers` | zusätzliche HTTP-Header, als Objekt |
| `resourceName`, `apiVersion` | nur Azure |
| `region`, `awsProfile` | nur Bedrock, siehe [Amazon Bedrock](#amazon-bedrock) |
| `capabilities` | was jedes Modell des Profils kann; trägt `brain config` selbst ein, siehe [Was das Modell kann](#was-das-modell-kann) |

Profile verwalten:

```bash
brain config                  # ein Profil anlegen (auch: brain config add)
brain config list             # alle Profile; * markiert den Standard
brain config check [name]     # noch einmal prüfen, was das Modell eines Profils kann
brain config keychain         # Schlüssel aus der Config in den Schlüsselbund verschieben
brain config search           # den Dienst für die Websuche einrichten, siehe Web
brain config default claude   # Standardprofil festlegen
brain config remove claude    # Profil löschen
brain config path             # wo die Config liegt
```

Ein anderes Profil wählst du mit `brain --profile <name>`, mit der Variablen `BRAIN_PROFILE` oder in der Sitzung mit `/profile`. `/model` wechselt nur das Modell.

### Was das Modell kann

Während du in `brain config` die letzten Fragen beantwortest, prüft `brain` im Hintergrund mit ein paar kleinen Anfragen, was das Modell kann, und zeigt es am Ende:

```
What llama3 can do
  Tool calls       yes
  Reading images   no · a pasted image is refused, with a note
  Creating images  no model for it · set one with /config models.image <model> …
  Speech input     with whisper-1
```

- **Tool-Aufrufe:** Kann das Modell keine Tools aufrufen, wird das Profil ein reiner Chat (`"tools": false`). Früher war das eine Frage im Assistenten.
- **Bilder lesen:** `brain` schickt ein kleines rotes Bild und fragt nach der Farbe. Kann das Modell keine Bilder lesen, nimmt `brain` beim Einfügen (Ctrl+V) kein Bild an und sagt das; ein mit `@` erwähntes Bild wird nicht mitgeschickt, und das Modell bekommt kein `view_image`.
- **Bilder erstellen:** Ein Gemini-Bildmodell kann das selbst. Sonst braucht es ein eigenes Bildmodell (`models.image`, siehe [unten](#modelle-für-kleine-mittlere-und-große-arbeit)); bietet der Endpunkt eines an (etwa `gpt-image-1`), schlägt `brain` es vor. Dann hat das Modell das Tool `create_image`.
- **Spracheingabe:** Ein Modell, das Audio annimmt (etwa Gemini), schreibt selbst mit. Sonst braucht es ein Sprachmodell (`models.voice`, etwa `whisper-1`); auch das schlägt `brain` vor, wenn der Endpunkt eines anbietet. Siehe [Spracheingabe](#spracheingabe).

Das Ergebnis steht im Profil unter `capabilities`, je Modell. `brain config check [name]` prüft erneut, etwa für ein Profil, das vor dieser Prüfung angelegt wurde. Was sich nicht klären ließ (Endpunkt nicht erreichbar), bleibt offen; dann versucht `brain` es einfach.

### Schlüssel im Schlüsselbund

Statt einen API-Key in die Config zu schreiben, legt ihn `brain config` auf Wunsch in den Schlüsselbund des Systems: die Anmeldeinformationsverwaltung von Windows, den Schlüsselbund von macOS oder unter Linux den Secret Service (GNOME Keyring, KWallet; dafür muss `secret-tool` installiert sein). In der Config steht dann nur `"apiKey": "keychain:<profil>"`.

- **Bequem:** `brain` liest den Schlüssel einmal pro Sitzung; unter Windows dauert das etwa eine Viertelsekunde.
- **Sicher:** Der Schlüssel liegt verschlüsselt beim System, an dein Benutzerkonto gebunden, und geht den Programmen nur über ihre Eingabe zu, nie als Argument, das in der Prozessliste stünde.
- **Umziehen:** `brain config keychain` verschiebt alle Schlüssel, die im Klartext in der Config stehen, in den Schlüsselbund. `brain config remove <profil>` nimmt auch den Schlüssel dort wieder heraus.

### Anbieter

| `provider` | Wofür | Hinweis zur `baseURL` |
|---|---|---|
| `openai-compatible` | Ollama, LM Studio, vLLM, llama.cpp, OpenRouter, Groq, Mistral, DeepSeek, LiteLLM und alles andere mit `/chat/completions` | Pflicht, meist mit `/v1` am Ende |
| `openai` | OpenAI direkt (nutzt die Responses-API) | optional |
| `anthropic` | Anthropic und Proxys mit der Messages-API | optional, mit `/v1` am Ende |
| `google` | Gemini-API | optional |
| `azure` | Azure OpenAI | `resourceName` oder `baseURL` |
| `bedrock` | Amazon Bedrock | optional; sonst der Endpunkt der Region |

- **Proxys:** Für Proxys, die nur `/chat/completions` sprechen, nimm `openai-compatible`, nicht `openai`.
- **Ohne `--provider`:** Gibst du nur `--base-url` an, nimmt `brain` `openai-compatible`.
- **Schlüssel:** Fehlt der `apiKey`, liest `brain` die übliche Variable des Anbieters: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` oder `AZURE_API_KEY`. Bei `openai-compatible` gibt es keine solche Variable; bei Bedrock siehe unten.

### Kontextgröße

Wie groß der Kontext eines Modells ist, weiß `brain` nicht von selbst. Trag die Größe in Tokens für dein Modell ein (`brain config` fragt nicht danach), sonst gelten 128000:

```json
{ "profiles": { "local": { "provider": "openai-compatible", "baseURL": "…", "model": "…", "contextWindow": 32000 } } }
```

Danach richtet sich, wann `brain` ein langes Gespräch kürzt, siehe [Lange Gespräche](#lange-gespräche). Für eine Sitzung geht es auch mit `--context-window <n>`.

### Modelle für kleine, mittlere und große Arbeit

Das Gespräch läuft auf dem Modell des Profils. Für die Arbeit drumherum kannst du in den [Einstellungen](#einstellungen) unter `models` andere Modelle festlegen, etwa ein kleines, schnelles für Nebensachen. Was du nicht angibst, erledigt das Modell des Gesprächs; ohne `models` läuft also alles auf einem Modell.

| Schlüssel | Wofür |
|---|---|
| `models.small` | kleine Arbeit: der Vorschlag für deine nächste Nachricht, `/btw`, die Prüfung eines [Ziels](#befehle-in-der-sitzung) (`/goal`), Hooks, die das Modell fragen, und der Unter-Agent `explore` |
| `models.medium` | mittlere Arbeit: das Zusammenfassen langer Gespräche und das Ergebnis als Daten (`--json-schema`) |
| `models.large` | große Arbeit: der Unter-Agent `plan` |
| `models.image` | Bilder erstellen (das Tool `create_image`) |
| `models.voice` | Sprache mitschreiben ([Spracheingabe](#spracheingabe)) |

```json
{ "models": { "small": "qwen3:4b", "large": "@cloud", "voice": "@openai whisper-1" } }
```

- **Schreibweise:** ein Modellname gilt beim Anbieter des Gesprächs; `"@profil"` nimmt ein anderes Profil mit dessen Modell, `"@profil modell"` ein anderes Modell dieses Profils. Als Objekt geht es auch: `{ "profile": "cloud", "model": "…" }`.
- **Ändern:** `/config models.small qwen3:4b` gilt sofort. Ein Modell, das sich nicht verwenden lässt (etwa ein unbekanntes Profil), meldet `brain` beim Start und bei `/config`; diese Arbeit macht dann das Modell des Gesprächs.
- **Anzeige:** `/status` zeigt, welches Modell welche Arbeit macht, der Begrüßungsblock die gesetzten unter „Models“.
- **Unter-Agenten und Skills** können mit `model: small`, `medium` oder `large` eine Größe verlangen; die Kurznamen von Claude Code bedeuten dasselbe (`haiku` = klein, `sonnet` = mittel, `opus` = groß).
- **Verbrauch:** Jede Anfrage zählt für das Modell, das sie beantwortet hat, mit dessen Preis, siehe [Verbrauch und Kosten](#verbrauch-und-kosten).

### Amazon Bedrock

```json
{ "profiles": { "aws": { "provider": "bedrock", "model": "eu.anthropic.claude-sonnet-4-5-20250929-v1:0", "region": "eu-central-1" } } }
```

`model` ist die Modell-ID oder die ID eines Inference-Profils, so wie die Bedrock-Konsole sie anzeigt.

**Anmeldung.** `brain` nimmt, was es zuerst findet:

1. einen Bedrock-API-Key: `apiKey` im Profil oder die Variable `AWS_BEARER_TOKEN_BEDROCK`;
2. sonst deine AWS-Anmeldung, so wie die AWS-Werkzeuge sie finden: `AWS_ACCESS_KEY_ID` und `AWS_SECRET_ACCESS_KEY` (mit `AWS_SESSION_TOKEN`), ein Profil aus `~/.aws` einschließlich `aws sso login`, oder die Rolle der Maschine. `awsProfile` im Profil oder `AWS_PROFILE` wählt ein benanntes AWS-Profil.

**Region.** Es gilt der Reihe nach: `region` im Profil, `AWS_REGION`, `AWS_DEFAULT_REGION`, die Region des AWS-Profils in `~/.aws/config`, zuletzt `us-east-1`.

**Cache.** Für Claude- und Nova-Modelle setzt `brain` die Cache-Marken selbst, wie bei Anthropic direkt.

### Vorrang

Ist etwas mehrfach gesetzt, gilt: Option vor Umgebungsvariable vor Einstellung (`model`) vor Profil. Die Umgebungsvariablen heißen `BRAIN_PROFILE`, `BRAIN_PROVIDER`, `BRAIN_MODEL`, `BRAIN_BASE_URL` und `BRAIN_API_KEY`; alle weiteren stehen unter [Umgebungsvariablen](#umgebungsvariablen).

## In der Sitzung

Das Wichtigste auf einen Blick:

- **Enter** schickt die Nachricht ab, **Shift+Enter** (oder `\` am Zeilenende) beginnt eine neue Zeile.
- **`/`** zeigt die Befehle unter der Eingabe. Tab vervollständigt, und ein eindeutiger Anfang genügt (`/us` für `/usage`). Alle Befehle stehen in der [Referenz](#befehle-in-der-sitzung).
- **`!befehl`** am Anfang einer Zeile führt den Befehl aus – ohne Freigabe, weil du ihn selbst eingibst. Du siehst die Ausgabe; das Modell bekommt sie ebenfalls und antwortet darauf.
- **Esc** stoppt die laufende Antwort, **Shift+Tab** wechselt den [Modus](#modi), **Ctrl+C** zweimal schnell hintereinander beendet `brain`. Alle Tasten stehen in der [Referenz](#tasten).

### Schreiben, während das Modell arbeitet

Du kannst jederzeit tippen, auch während das Modell arbeitet. Was du während einer Antwort abschickst, erscheint zunächst als `queued` unter der Eingabe:

- **Eine Nachricht** bekommt das Modell nach seinem laufenden Schritt, also zum Beispiel direkt nach dem Befehl, der gerade läuft. Es arbeitet dann mit ihr weiter. So korrigierst du die Richtung, ohne abzubrechen.
- **Ein `/`-Befehl** wartet, bis die Antwort fertig ist. Alles, was du danach eingibst, wartet ebenfalls, damit die Reihenfolge stimmt.
- **Stoppst du** mit Esc, wird nichts Eingereihtes mehr gesendet. Es landet wieder in der Eingabezeile, jede Nachricht als eigene Zeile, vor dem, was du dort gerade schreibst.

Erscheint eine Freigabe-Frage, während du gerade tippst oder eben abgeschickt hast, zählen deine Tasten nicht als Antwort: Die Buchstaben-Tasten (`y`, `n` …) sind abgeschaltet, solange du tippst, und Enter und Leertaste wirken erst nach einem Moment. Sobald du eine Pfeiltaste drückst, gilt jede Taste dem Menü. Eingefügter Text beantwortet ein Menü nie. Ctrl+C in einem Menü oder bei einer Rückfrage des Modells schließt die Frage und stoppt die Antwort; was du in der Eingabezeile angefangen hast, bleibt stehen.

Stellt das Modell eine Rückfrage, während du schreibst, macht die Eingabezeile ihr Platz und kommt danach mit deinem Text zurück. Esc oder Ctrl+C lassen die Rückfrage unbeantwortet.

### Dateien erwähnen

`@pfad` in einer Nachricht hängt die Datei oder den Ordner an: `erklär @src/app.ts`. Nach `@` erscheinen passende Dateien unter der Eingabe; Tab übernimmt die beste. In einem Git-Repository fehlen dort Dateien, die Git ignoriert, außer du setzt [`respectGitignore`](#einstellungen) auf `false`.

- **Grenzen:** Angehängt werden Textdateien bis 60 KB, höchstens acht Dateien oder Ordner pro Nachricht. Bei einer größeren Datei erfährt das Modell nur ihre Größe und liest selbst nach. Ein Ordner wird als Liste seiner Einträge angehängt (höchstens 200).
- **Zeilen:** `@datei#L10-20` hängt nur diese Zeilen an.
- **Ändern:** Eine angehängte Datei darf das Modell ändern, ohne sie noch einmal zu lesen.
- **MCP:** `@server:adresse` hängt eine Ressource eines MCP-Servers an, siehe [Ressourcen](#ressourcen).

### Bilder

Voraussetzung ist ein Modell, das Bilder versteht; `brain config` prüft das (siehe [Was das Modell kann](#was-das-modell-kann)). Kann es keine lesen, sagt `brain` das beim Einfügen und schickt keine mit. Unterstützt werden PNG, JPG, GIF und WebP bis 5 MB, höchstens fünf pro Nachricht.

- **`@bild.png`** hängt ein Bild an, genau wie eine Datei.
- **Ein vollständiger Pfad** in der Nachricht genügt ebenfalls. Das passiert von selbst, wenn du eine Bilddatei ins Terminal ziehst.
- **Ctrl+V** fügt das Bild aus der Zwischenablage ein, etwa einen Screenshot. In der Eingabe erscheint dafür der Platzhalter `[Image #1]`; du kannst davor und dahinter schreiben. Löschst du den Platzhalter, wird das Bild nicht mitgeschickt.
- **Alt+V** tut dasselbe in Terminals, die Ctrl+V selbst zum Einfügen von Text benutzen, etwa Windows Terminal. `/paste` geht überall.
- **Das Modell selbst** kann sich mit dem Tool `view_image` eine Bilddatei ansehen, zum Beispiel ein erzeugtes Diagramm.
- **Bilder erstellen** kann das Modell mit `create_image`, wenn es selbst Bilder macht oder ein Bildmodell (`models.image`) eingetragen ist. Es speichert das Bild als neue Datei, etwa `assets/logo.png`, und fragt vorher wie bei jeder Dateiänderung; eine vorhandene Datei ersetzt es nicht.

Bilder werden mit dem Gespräch gespeichert und bei jeder Anfrage erneut mitgeschickt, bis das Gespräch zusammengefasst wird.

### Spracheingabe

Wie bei Claude Code: `/voice` schaltet die Spracheingabe ein, danach gilt auf einer leeren Eingabezeile:

- **Halten** (`/voice hold`, der Standard): Leertaste gedrückt halten, sprechen, loslassen.
- **Antippen** (`/voice tap`): einmal Leertaste zum Starten, noch einmal zum Beenden.
- **Esc** oder **Ctrl+C** verwirft eine Aufnahme. Endet `brain`, endet auch eine laufende Aufnahme.

Was du gesagt hast, steht danach in der Eingabezeile; mit `"voice": { "autoSubmit": true }` wird es gleich abgeschickt. `/voice off` schaltet ab. In einer Zeile, in der schon Text steht, tippt die Leertaste wie immer ein Leerzeichen. Die Taste lässt sich in der [Tastenbelegung](#tasten) als `voice:pushToTalk` ändern.

- **Mitschreiben** tut das Sprachmodell unter `models.voice` (etwa `whisper-1` bei OpenAI oder einem Server, der `/audio/transcriptions` anbietet) oder ein Modell des Gesprächs, das Audio annimmt. Gibt es keines, sagt `brain` das bei `/voice`.
- **Aufnehmen:** Unter Windows nimmt `brain` über die Multimedia-Funktionen des Systems auf, ohne dass etwas zu installieren ist. Unter Linux braucht es `arecord` (alsa-utils), SoX oder ffmpeg, unter macOS SoX oder ffmpeg.
- **Einstellungen:** `voice.enabled`, `voice.mode` (`hold` oder `tap`) und `voice.autoSubmit`, wie bei Claude Code.

### Text einfügen

Mehrzeiliger Text aus der Zwischenablage wird nicht abgeschickt, sondern erscheint als Platzhalter wie `[Pasted text #1 +12 lines]`. Du kannst davor und dahinter weiterschreiben; beim Absenden bekommt das Modell den vollständigen Text. Das gilt auch für die Antwort auf eine Rückfrage. Kommt das Ende eines Einfügens nicht an, nimmt `brain` nach einer Sekunde ohne weiteren Text das Bisherige als eingefügt; danach wirken die Tasten wieder.

### Darstellung

- **Antworten:** Markdown wird formatiert ausgegeben: Überschriften, Listen, Codeblöcke, Tabellen, Zitate, Links, fett und kursiv.
- **Code:** Codeblöcke mit Sprachangabe werden eingefärbt (unter anderem JavaScript/TypeScript, Python, Shell, PowerShell, JSON, YAML, SQL, HTML, Go, Rust, Java, C und Diffs).
- **Tool-Aufrufe:** Jeder Aufruf erscheint als eigene Zeile (`● Read src/cli.ts`) mit einer kurzen Zusammenfassung des Ergebnisses. Dateiänderungen zeigen einen Diff mit Zeilennummern. Ctrl+O zeigt das ganze Protokoll mit allen Tool-Ausgaben.
- **Statuszeile:** Unter der Eingabe stehen Modell, Modus, Füllstand des Kontexts und die Tokens der Sitzung. Eine eigene Zeile ist möglich, siehe [Statuszeile](#statuszeile).
- **Pipes:** Geht die Ausgabe nicht in ein Terminal, schreibt `brain` den unveränderten Text des Modells ohne Farben. `NO_COLOR=1` schaltet Farben auch im Terminal ab.

## Freigaben

Eine Freigabe braucht `brain` vor allem, was etwas verändert oder nach außen geht: Dateien ändern, Befehle ausführen, Web-Zugriffe, Aufrufe von MCP-Servern und Lesen außerhalb des Projektordners. Lesen und Suchen im Projektordner geschieht ohne Frage.

### Die Frage

Die Frage ist ein Menü. Du wählst mit den Pfeiltasten und Enter oder direkt mit dem Buchstaben:

| Taste | Wahl | Wirkung |
|---|---|---|
| `y` | „Yes“ | erlaubt diesen einen Aufruf |
| `a` | „Yes, and don't ask again for … this session“ | erlaubt Gleiches bis zum Ende der Sitzung, etwa alle Befehle, die mit `npm test` beginnen, oder alle Zugriffe auf einen Host |
| `e` | „Yes, and don't ask again for any … this session“ | erlaubt alle Aufrufe dieser Art bis zum Ende der Sitzung, etwa alle Dateiänderungen oder alle Tools eines MCP-Servers. Gibt es keine engere Wahl, liegt sie auf `a`; für Befehle gibt es sie nicht |
| `n`, Esc | „No“ | lehnt ab; das Modell erfährt es und macht anders weiter |

„Don't ask again“ gilt nur für diese Sitzung. Dauerhaft wird eine Erlaubnis erst als [Regel](#regeln) in der Config. Verlangt eine Regel unter `ask` die Frage jedes Mal, gibt es nur „Yes“ und „No“.

Für Befehle, die beliebige andere ausführen können, bietet `brain` kein „don't ask again“ an: `find` (wegen `-exec`), `sed`, `awk`, `xargs`, Shells wie `sh` und `pwsh`, `env`, `curl` und `wget`. Ebenso wenig für ein Programm allein, wenn danach eine Option steht: Eine Regel für `git` (aus `git -c … x`) oder `node` (aus `node -e …`) würde alles erlauben, was das Programm kann.

Im Einmal-Modus ohne Terminal kann niemand gefragt werden. Was eine Freigabe braucht, wird dann abgelehnt, außer eine Regel oder `--yes` erlaubt es, siehe [Skripte und Automatisierung](#skripte-und-automatisierung).

### Modi

Der Modus legt fest, wie viel ohne Frage geschehen darf:

| Modus | Verhalten |
|---|---|
| `ask` (Standard) | fragt vor Dateiänderungen, Befehlen, Web-Zugriffen, MCP-Aufrufen und vor dem Lesen außerhalb des Projektordners |
| `edits` | ändert Dateien im Projektordner (und in den Ordnern von `--add-dir`) ohne Frage; alles andere fragt weiter |
| `plan` | ändert nichts, siehe [Planmodus](#planmodus) |

Shift+Tab wechselt den Modus der Reihe nach, `/mode <modus>` setzt ihn, `--mode <modus>` beim Start. `--yes` (oder `/yes on`) erlaubt alles ohne Frage.

In der Schreibweise von Claude Code (`--permission-mode`, `"permissions": { "defaultMode": … }`) heißen die Modi `default`, `acceptEdits`, `plan`, `bypassPermissions` (wie `--yes`) und zusätzlich `dontAsk`: Was nicht durch eine Regel erlaubt ist, wird abgelehnt statt erfragt.

**Auch im Modus `edits` fragt `brain`** vor Änderungen außerhalb des Projektordners, in den Ordnern `.git`, `.brain`, `.claude`, `.vscode`, `.idea` und `.husky` (was dort liegt, läuft oder wirkt später von selbst) und in `~/.brain`. Ein Link im Projekt, der nach draußen zeigt, zählt als draußen. So wird aus „Dateien ändern“ kein „Befehle ausführen“. In einem Worktree der Sitzung (`.brain/worktrees/<name>`) gilt dasselbe wie im Projekt: Seine Dateien ändert `brain` ohne Frage, seine Ordner `.git`, `.claude` und so weiter nicht.

**Ohne Frage laufen** außerdem Befehle, die nur etwas anzeigen, etwa `git status`, `git diff`, `git log`, `ls`, `pwd` und `Get-Date`. Befehle mit `;`, `|`, `&&`, Umleitungen, Klammern oder Steuerzeichen (auch einem Wagenrücklauf, der in PowerShell Befehle trennt) zählen nie dazu. Ebenso wenig:
- Befehle, die einen anderen Rechner ansprechen (`\\server\freigabe`),
- `gci env:`, das alle Umgebungsvariablen samt Schlüsseln zeigt,
- Befehle mit einem Pfad außerhalb des Projekts, auch als Wert einer Option (`ls ~/.ssh`, `dir C:\Users`, `gci -Path:..\..`, `git diff ../../.ssh/id_rsa a`, `git log -- /etc`): Wie die Lese-Tools fragen sie dort,
- `git`-Befehle mit einer Option, die mehr tut (`--output`, `--no-index`, `--ext-diff`, `--textconv`, `--contents`), auch abgekürzt wie `--outp`,
- `tree -o` und `file -C`, die eine Datei schreiben.

In einem Repository, dessen eigene Git-Config Programme für lesende Befehle nennt (`core.fsmonitor`, `diff.external`, `textconv`, Filter, Pager), fragt `brain` auch vor `git status` und Ähnlichem. Ein solches Repository kommt etwa als Archiv mit seinem `.git`-Ordner.

### Planmodus

Im Planmodus untersucht das Modell nur und schlägt vor. Erlaubt ist, was nichts verändert: Lesen, Web-Zugriffe, Befehle, die nur etwas anzeigen, und MCP-Tools, die ihr Server als rein lesend kennzeichnet. Alles andere lehnt `brain` ab – auch mit `--yes`.

- **Hinein:** Shift+Tab, `/mode plan` oder `/plan [aufgabe]`, das gleich eine Aufgabe zum Planen mitgibt. Auch das Modell kann mit `enter_plan_mode` in den Planmodus wechseln; du stimmst zu.
- **Plan vorlegen:** Ist der Plan fertig, legt das Modell ihn mit `exit_plan_mode` vor, und du wählst: „Yes, and change files without asking“ (weiter im Modus `edits`), „Yes, and ask before each change“ (weiter im Modus `ask`) oder „No, keep planning“. Dann fragt `brain`, was sich am Plan ändern soll.
- **Ohne Terminal** gilt ein vorgelegter Plan als angenommen; danach gilt der Modus `ask`.

### Regeln

Regeln legen dauerhaft fest, was ohne Frage geschieht, was immer fragt und was nie geschieht. Es gibt drei Listen:

| Liste | Wirkung |
|---|---|
| `allow` | geschieht ohne Frage |
| `ask` | fragt jedes Mal, auch wenn es sonst erlaubt wäre, selbst mit `--yes` |
| `deny` | geschieht nie. Das gewinnt gegen alles andere, auch gegen `--yes` und die Sandbox |

| Regel | Trifft zu auf |
|---|---|
| `edit` | alle Dateiänderungen |
| `shell` | alle Befehle |
| `shell:npm test` | Befehle, die mit `npm test` beginnen |
| `web` | alle Web-Zugriffe |
| `web:example.com` | Zugriffe auf diesen Host |
| `read` | Lesen außerhalb des Projektordners |
| `read:/pfad/ordner` | Lesen in diesem Ordner und darunter |
| `mcp` | alle MCP-Aufrufe |
| `mcp:server` | alle Tools dieses Servers |
| `mcp:server/tool` | dieses eine Tool |

Auch die Schreibweise von Claude Code wird gelesen, etwa `Bash(npm test)` oder `Edit`. Was `brain` nicht so eng ausdrücken kann wie Claude Code, nämlich eine Regel für bestimmte Pfade wie `Edit(src/**)` oder `Read(./.env)`, zählt vorsichtig:
- **Unter `allow` entfällt sie,** denn sonst würde sie alle Änderungen erlauben.
- **Unter `ask` und `deny` gilt sie für die ganze Art:** `Edit(src/**)` für alle Änderungen, `Read(…)` für das Lesen außerhalb des Projekts.

Lesen innerhalb des Projekts fragt in `brain` nie, deshalb kann `Read(./.env)` dort nichts verbieten.

```bash
brain --allow edit,"shell:npm test",web:docs.python.org
```

```json
{ "permissions": { "allow": ["edit", "shell:npm test"], "ask": ["shell:git commit"], "deny": ["shell:rm", "shell:git push"] } }
```

- **Woher:** dauerhaft aus der Config (und aus den [Einstellungen eines Projekts](#einstellungen-eines-projekts)); für eine Sitzung aus `--allow`, `--allowedTools "Bash(npm test)"` oder `/permissions allow|ask|deny <regel>`. `/permissions` allein zeigt alle Regeln.
- **Strenger:** Regeln unter `ask` und `deny` greifen auch in diesen Fällen:
  - für einen Befehl mitten in einer Kette (`cd x && git push`),
  - in Anführungszeichen (`sh -c 'rm -rf x'`),
  - hinter `sudo`, `xargs`, `timeout`, `env` und ähnlichen, auch mit deren Optionen (`sudo -u root rm`, `timeout -s KILL 5 rm`),
  - hinter einer Shell, die einen Befehl ausführt (`sh -c rm`, `bash -lc rm`, `cmd /c del`, `powershell -Command Remove-Item`),
  - hinter den Optionen von Git (`git -C . push`),
  - für das vorangestellte Programm selbst (`shell:sudo` trifft `sudo -u root ls`),
  - unabhängig von der Schreibweise des Programms (`\rm`, `/bin/rm`, `rm.exe`),
  - für Unterdomains (`web:example.com` trifft auch `docs.example.com`), mit Port (`example.com:8443`) und mit abschließendem Punkt (`example.com.`).

  Sie dürfen auch länger sein: `shell:git push --force` trifft nur das.
- **Kein Schutz:** Gegen ein Modell, das es darauf anlegt, helfen Regeln nicht: Ein Befehl lässt sich in einem Skript verstecken. Dafür ist die [Sandbox](#sandbox) da.

## Gespräche

### Speichern und fortsetzen

`brain` speichert jedes Gespräch nach jeder Antwort in `~/.brain/sessions/`, mit dem Ordner, in dem es geführt wurde.

```bash
brain --continue    # (-c) das letzte Gespräch dieses Ordners
brain --resume      # (-r) aus den Gesprächen dieses Ordners wählen
```

In der Sitzung wählt `/resume` ein früheres Gespräch aus. Beim Fortsetzen zeigt `brain` die letzte Frage und die letzte Antwort und weist das Modell darauf hin, dass sich Dateien inzwischen geändert haben können.

- **Namen:** `/rename refactoring` oder `brain -n refactoring` gibt dem Gespräch einen Namen; `brain -r refactoring` setzt es fort. `brain -r <id>` geht auch.
- **Abzweigen:** `/branch` (oder `--fork-session` beim Fortsetzen) macht in einer Kopie weiter; das Original bleibt, wie es war.
- **Nicht speichern:** `--no-session-persistence`.
- **Aufbewahrung:** höchstens 200 Gespräche, über alle Ordner zusammen. Gespräche, die älter als 30 Tage sind, löscht `brain` beim Start; `"cleanupPeriodDays"` ändert die Frist, `0` behält alle.

### Checkpoints

Vor jeder deiner Nachrichten merkt sich `brain` den Stand: wie weit das Gespräch war und was die Dateien enthielten, die das Modell danach ändert. `/rewind` (auch `/checkpoint`, `/undo` oder Esc Esc in leerer Zeile) zeigt deine Nachrichten; du wählst eine und dann, was zurückgesetzt wird:

| Wahl | Wirkung |
|---|---|
| „Restore the code and the conversation“ | die Dateien und das Gespräch wie vor dieser Nachricht; die Nachricht steht wieder in der Eingabe |
| „Restore the conversation“ | nur das Gespräch; die Dateien bleiben. Die Nachricht steht wieder in der Eingabe |
| „Restore the code“ | nur die Dateien; das Gespräch bleibt |
| „Summarize from here“ | die Nachrichten ab dort werden zu einer Zusammenfassung |
| „Summarize up to here“ | die Nachrichten davor werden zu einer Zusammenfassung |

Die Wahl mit „code“ erscheint nur, wenn das Modell seitdem Dateien geändert hat. Neu angelegte Dateien werden beim Zurücksetzen gelöscht.

Die Checkpoints werden mit dem Gespräch gespeichert (die letzten 100) und gelten auch nach `--resume`. Erfasst werden Änderungen über `write_file`, `edit_file` und `notebook_edit`, auch die von Unter-Agenten – nicht aber, was ein Shell-Befehl verändert. `"fileCheckpointingEnabled": false` schaltet Checkpoints ab.

### Lange Gespräche

Der Kontext eines Modells ist begrenzt. `brain` hält das Gespräch in zwei Stufen darin:

1. **Ab 60 % des Kontexts** werden alte Tool-Ausgaben (Dateiinhalte, Befehlsausgaben) durch einen kurzen Hinweis ersetzt. Die letzten acht bleiben vollständig, ab 80 % nur noch die letzten drei.
2. **Ab 85 %** fasst das Modell vor der nächsten Nachricht das Gespräch zusammen. Die Zusammenfassung ersetzt den Verlauf. `"autoCompactEnabled": false` schaltet das ab.

`/compact` fasst sofort zusammen, auf Wunsch mit Schwerpunkt: `/compact behalte die API-Entscheidungen`. Meldet der Anbieter trotzdem, dass die Anfrage zu lang ist, fasst `brain` zusammen und versucht es einmal neu.

Damit das stimmt, muss `brain` die [Kontextgröße](#kontextgröße) des Modells kennen.

### Verbrauch und Kosten

`/usage` (auch `/cost`) in der Sitzung und `brain usage` im Terminal zeigen Tokens und Kosten, jederzeit auch ohne laufende Sitzung:

```
Usage
                 Requests    Input        Cached   Output     Cost
  This session          6   15,300   12,300 (80%)      240   $0.0312
  Today                14   41,200   30,100 (73%)    1,020   $0.09
  This week            52  198,000  141,000 (71%)    4,800   $0.41
  This month          120  412,907  301,115 (73%)    9,842   $0.88*
  All time            120  412,907  301,115 (73%)    9,842   $0.88*
```

- **Zeiträume:** `/usage today`, `week`, `month` oder `all` (ebenso `brain usage month`) zeigen den Zeitraum je Modell, das teuerste zuerst. Die Woche beginnt am Montag; es gilt die Ortszeit.
- **Input** sind alle gesendeten Tokens, **Cached** ist der Teil davon, den der Anbieter aus seinem Cache gelesen hat. **Output** sind die erzeugten Tokens. Meldet der Anbieter auch geschriebene Cache-Tokens, erscheint die Spalte **Cache write**. Die Zahlen stammen vom Anbieter; meldet er keine gecachten Tokens, steht dort 0.
- **Kosten** in US-Dollar, je Anfrage mit dem Preis ihres Modells: aus der öffentlichen Preisliste des LiteLLM-Projekts, die `brain` höchstens einmal am Tag im Hintergrund lädt (`~/.brain/prices.json`), oder aus deinen eigenen Preisen. Ein Modell auf diesem Rechner oder im lokalen Netz kostet nichts. `*` heißt: für einen Teil kennt `brain` keinen Preis, `?`: für nichts davon; welche Modelle das sind, steht darunter.
- **Eigene Preise** in Dollar je Million Tokens gelten vor der Liste: `"prices": { "mein-modell": { "input": 0.5, "output": 1.5, "cacheRead": 0.05 } }` in der Config. `"priceList": false` lädt die Liste nie; `BRAIN_PRICE_LIST_URL` nennt eine andere.
- **Statuszeile:** Kostet die Sitzung etwas, steht der Betrag unter der Eingabe; das Feld `cost.total_cost_usd` der [Statuszeile](#statuszeile) und `total_cost_usd` im JSON von `brain -p` haben ihn ebenfalls.
- **Seit wann:** Tokens zählt `brain` seit dem ersten Start, Kosten je Tag seit dieser Version; was davor lag, hat keinen bekannten Preis.

Damit möglichst viel aus dem Cache kommt, schickt `brain` den Anfang des Gesprächs von Anfrage zu Anfrage unverändert. Bei Anthropic setzt es die nötigen Cache-Marken selbst.

### Geplante Prompts

`/loop 10m prüf, ob der Build grün ist` schickt den Prompt sofort und dann alle zehn Minuten, solange die Sitzung offen ist, höchstens sieben Tage lang. Intervalle schreibst du wie `5m`, `2h` oder `1d`.

- **Ohne Intervall** entscheidet das Modell selbst, wann es wieder nachsieht.
- **Übersicht:** `/loop` (oder `/loop list`) zeigt, was geplant ist; `/loop stop` beendet alles, `/loop stop <id>` einen Auftrag.
- **Befehle:** Ein Prompt kann auch ein Befehl sein (`/loop 1h /review`).

Das Modell kann auch selbst planen:

- **`cron_create`** mit einem Cron-Ausdruck in Ortszeit (`*/10 * * * *`, `0 9 * * 1-5`), einmalig oder wiederholt. Wiederholte Aufträge enden nach sieben Tagen. Mit `durable` überdauern sie einen Neustart; sie stehen dann in `~/.brain/projects/<projekt>/scheduled.json`.
- **`schedule_wakeup`** für ein einmaliges „schau in fünf Minuten noch mal“, nach einer bis 60 Minuten.

Geplante Prompts werden gesendet, wenn gerade nichts läuft. Ein Auftrag, den das Modell plant, geht nur als Text an das Modell: Ein `!befehl` darin läuft nicht, und von den `/`-Befehlen laufen nur Prompts von MCP-Servern und Skills, die auch das Modell laden darf (nicht solche mit `disable-model-invocation`), nicht etwa `/yes` oder `/config`. Dasselbe gilt für den `initialPrompt` eines Agents. Nur was du mit `/loop` selbst planst, läuft wie getippt.

## Tools, Unter-Agenten und Worktrees

### Tools

| Tool | Zweck | Braucht eine Freigabe? |
|---|---|---|
| `read_file`, `list_dir`, `glob`, `grep` | lesen und suchen; `read_file` liest auch Jupyter-Notebooks (Zellen mit Ausgaben) und PDFs (Text Seite für Seite, `pages` für lange) | nur außerhalb des Projektordners |
| `write_file`, `edit_file`, `notebook_edit` | Dateien anlegen und ändern; Notebook-Zellen ersetzen, einfügen, löschen | ja, mit Diff-Vorschau |
| `shell` | einen Befehl ausführen, auf Wunsch im Hintergrund | ja, außer bei Befehlen, die nur etwas anzeigen |
| `shell_output`, `shell_stop` | einen Hintergrundbefehl auslesen oder stoppen | nein |
| `monitor` | einen Befehl im Hintergrund beobachten: neue Ausgabe kommt beim Modell als Nachricht an (Standard 30 Minuten, höchstens eine Stunde) | wie `shell` |
| `web_fetch`, `web_search` | eine Seite abrufen, im Web suchen, siehe [Web](#web) | ja |
| `task_create`, `task_update`, `task_get`, `task_list` | die Aufgabenliste für mehrschrittige Arbeit, wie bei Claude Code: Aufgaben anlegen, auf `in_progress` oder `completed` setzen, Bearbeiter und Abhängigkeiten eintragen (Ctrl+T zeigt sie) | nein |
| `view_image` | eine Bilddatei ansehen (nur bei Modellen, die Bilder lesen) | nur außerhalb des Projektordners |
| `create_image` | ein Bild erzeugen und als neue Datei speichern (nur mit einem [Bildmodell](#was-das-modell-kann)) | ja, wie eine Dateiänderung |
| `ask_user` | dir bis zu vier Fragen mit Antworten zur Auswahl stellen (immer auch freie Antwort) | ist selbst eine Frage |
| `enter_plan_mode`, `exit_plan_mode` | in den [Planmodus](#planmodus) wechseln; einen Plan vorlegen | du stimmst zu oder gibst Rückmeldung |
| `enter_worktree`, `exit_worktree` | die Sitzung in einen eigenen [Worktree](#worktrees) verlegen und zurück | nur das Entfernen eines Worktrees mit Änderungen |
| `cron_create`, `cron_list`, `cron_delete`, `schedule_wakeup` | Prompts zu festen Zeiten wiederkommen lassen, siehe [Geplante Prompts](#geplante-prompts) | nein |
| `notify` | dich benachrichtigen, wenn etwas fertig ist | nein |
| `task`, `task_output`, `task_stop`, `send_message` | eine Teilaufgabe an einen [Unter-Agenten](#unter-agenten) geben, nachsehen, wie weit er im Hintergrund ist, ihn stoppen, ihm später eine weitere Nachricht schicken | nein; seine Tools fragen wie üblich |
| `tool_search` | bei mehr als 40 MCP-Tools: die passenden suchen; erst dann bekommt das Modell sie (spart Kontext) | nein |
| `skill` | einen [Skill](#skills) laden (nur vorhanden, wenn es Skills gibt) | nein |
| `lsp` | einen [Sprachserver](#sprachserver-lsp) fragen: Definition, Verwendungen, Typ, Symbole, Probleme | nein |
| `ide_diagnostics` | die Probleme, die dein [Editor](#editor-vs-code-jetbrains) anzeigt (nur mit verbundenem Editor) | nein |
| `mcp__<server>__<tool>` | Tools aus [MCP-Servern](#mcp-server) | ja |
| `list_mcp_resources`, `read_mcp_resource` | Ressourcen von MCP-Servern auflisten und lesen | nur das Lesen, wie ein Aufruf dieses Servers |

- **Shell:** Unter Windows läuft Windows PowerShell (`powershell.exe`), unter macOS und Linux `sh`. Jeder Aufruf startet eine frische Shell. Ein Befehl wird nach zwei Minuten abgebrochen; das Modell kann bis zu zehn Minuten verlangen. Dauerläufer wie ein Dev-Server starten im Hintergrund. Ein gestoppter Befehl (Esc, Zeitlimit) endet mit allem, was er gestartet hat; was danach noch seine Ausgabe offen hält, wartet `brain` höchstens eine Sekunde ab. Endet `brain`, auch durch SIGTERM, SIGINT von außen (`kill -INT`) oder ein geschlossenes Terminal (SIGHUP), enden die Befehle im Hintergrund mit, und das Terminal wird wieder so eingestellt, wie es vorher war.
- **Suche:** `glob` und `grep` lassen in einem Git-Repository alles aus, was `.gitignore` ausschließt. `grep` durchsucht nur Dateien, die wirklich im durchsuchten Ordner liegen: Einem Link, der hinausführt, folgt es nicht.
- **Andere Rechner:** Vor einem Pfad auf einem anderen Rechner (`\\server\freigabe` unter Windows) fragt `brain`, bevor es ihn auch nur ansieht, beim Lesen wie beim Schreiben. Schon das Nachsehen meldet dich dort mit deinem Windows-Konto an.
- **Schutz beim Ändern:** Eine vorhandene Datei muss das Modell gelesen haben, bevor es sie ändert. Hat sie sich seitdem auf der Platte geändert, wird die Änderung abgelehnt, damit deine eigenen Bearbeitungen nicht überschrieben werden. Das gilt auch, wenn sie sich ändert, während die Frage nach der Änderung offen ist. Hältst du die Antwort an (Esc), während eine Frage offen ist, wird nichts mehr geschrieben.
- **Probleme nach Änderungen:** Gibt es einen Sprachserver für die Datei, erfährt das Modell nach jeder Änderung die Fehler und Warnungen, die er meldet.
- **PDF:** Bis zehn Seiten liest `read_file` alles, sonst höchstens 20 Seiten je Aufruf. Seiten ohne Text (Scans) bekommt das Modell als Bild, wenn `pdftoppm` (Poppler) installiert ist.
- **Schleifen:** Macht das Modell dreimal hintereinander genau denselben Aufruf mit demselben Ergebnis, wird ein vierter abgelehnt. Ausgenommen ist `shell_output`, mit dem es einen Hintergrundbefehl abfragt.
- **Aufgabenliste:** Hauptgespräch und Unter-Agenten teilen sie. Sie liegt in `~/.brain/tasks/<gespräch>/`, eine Datei je Aufgabe, und bleibt beim Fortsetzen erhalten. `BRAIN_TASK_LIST_ID=name` (oder `CLAUDE_CODE_TASK_LIST_ID`) gibt mehreren Sitzungen eine gemeinsame Liste. Die [Hooks](#hooks) `TaskCreated` und `TaskCompleted` können das Anlegen oder Abschließen ablehnen. Mit `BRAIN_ENABLE_TASKS=0` (oder `CLAUDE_CODE_ENABLE_TASKS=0`) hat das Modell stattdessen das ältere `todo_write`, das die ganze Liste auf einmal schickt.

### Web

- **`web_fetch`** ruft eine Adresse ab und wandelt HTML in lesbaren Text um. Eine Adresse ohne Schema, auch `localhost:3000/api`, gilt als `https`. Lange Seiten kommen in Stücken von 30000 Zeichen. Weiterleitungen folgt es nur auf demselben Host (mit oder ohne `www.`). Führt eine auf einen anderen Host, erfährt das Modell die neue Adresse und muss sie selbst abrufen. Dafür fragt `brain` erneut, und Regeln wie `deny: ["web:localhost"]` lassen sich so nicht über eine Weiterleitung umgehen.
- **`web_search`** sucht ohne Einrichtung über die HTML-Seite von DuckDuckGo. Das ist keine offizielle Schnittstelle. DuckDuckGo lehnt automatische Anfragen ab, aus manchen Netzen (VPN, Firmennetz, geteilte Adressen) jedes Mal. Die Meldung lautet dann „DuckDuckGo refused the search“.

Verlässlicher ist ein Suchdienst mit eigener Schnittstelle. `brain config search` richtet ihn ein: Dienst wählen, dann den Key als Umgebungsvariable, im Schlüsselbund oder in der Config ablegen. Am einfachsten ist Tavily. Es geht sogar ohne Key, mit niedrigerem Limit. Ein kostenloser Key von [app.tavily.com](https://app.tavily.com) gibt mehr Suchen im Monat, ohne Kreditkarte. `brain config list` zeigt, welcher Dienst eingestellt ist. Von Hand sieht der Eintrag in der Config so aus:

```json
{ "search": { "provider": "tavily", "apiKey": "env:TAVILY_API_KEY" } }
```

| `provider` | Braucht |
|---|---|
| `duckduckgo` (Standard) | nichts |
| `tavily` | nichts; mit `apiKey` ein höheres Limit |
| `brave` | `apiKey` von [api-dashboard.search.brave.com](https://api-dashboard.search.brave.com) |
| `searxng` | `url` der eigenen Instanz |

Die Suchanfragen gehen an den gewählten Dienst, ohne Einrichtung also an DuckDuckGo.

Kommt eine Anfrage nicht durch, nennt die Fehlermeldung den Grund. Kommt der Browser auf demselben Rechner durch, `brain` aber nicht, liegt es meist an einer dieser zwei Ursachen. Node.js übernimmt nämlich weder die Zertifikate noch den Proxy aus den Systemeinstellungen (macOS-Schlüsselbund, Windows-Zertifikatspeicher).

- **Zertifikat** (`UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `SELF_SIGNED_CERT_IN_CHAIN` und ähnliche): Ein Programm schaut in HTTPS-Verbindungen hinein, etwa ein Virenscanner oder die Firewall einer Firma. Es nutzt dafür ein eigenes Zertifikat. Dieses gibst du Node.js mit `NODE_EXTRA_CA_CERTS=/pfad/zum/zertifikat.pem`. Ein aktuelles Node.js nimmt mit `NODE_OPTIONS=--use-system-ca` die Zertifikate des Systems.
- **Proxy** (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`): Trag die Adresse in `HTTPS_PROXY` ein und setz bei einem aktuellen Node.js zusätzlich `NODE_USE_ENV_PROXY=1`.

### Unter-Agenten

Ein Unter-Agent ist ein zweites Modell-Gespräch, das eine Teilaufgabe erledigt. Mit `task` gibt das Modell eine in sich geschlossene Aufgabe ab, etwa „finde alle Stellen, an denen die Konfiguration gelesen wird“. Der Unter-Agent beginnt mit leerem Kontext und liefert nur seinen Bericht zurück. Seine Zwischenschritte belasten das Hauptgespräch nicht.

| Art | Darf |
|---|---|
| `explore` (Standard) | nur lesen und suchen, auch im Web, und Bilder ansehen; läuft auf dem kleinen Modell (`models.small`) |
| `plan` | wie `explore`, aber mit dem Auftrag, einen Plan für eine Änderung auszuarbeiten; läuft auf dem großen Modell (`models.large`) |
| `general` | zusätzlich Dateien ändern und Befehle ausführen, mit den üblichen Freigaben |
| eigene | was du festlegst, siehe unten |

Im Verlauf siehst du die Schritte des Unter-Agenten eingerückt unter der Aufgabe. Seine Tokens zählen zur Sitzung, und `/rewind` setzt auch seine Dateiänderungen zurück.

**Gleichzeitig:** Gibt das Modell in einer Antwort mehrere Aufgaben ab, arbeiten die Unter-Agenten nebeneinander, höchstens acht auf einmal; weitere warten. Jede Zeile nennt dann die Aufgabe, zu der sie gehört (`read file a: Read a.txt`). Alle anderen Tool-Aufrufe laufen weiterhin einzeln und in der Reihenfolge, in der das Modell sie verlangt hat. Insgesamt arbeiten höchstens 20 Unter-Agenten gleichzeitig; eine weitere Aufgabe wird dann abgelehnt.

**Verschachtelt:** Ein Unter-Agent der Art `general` kann Teile seiner Aufgabe an eigene Unter-Agenten weitergeben, bis zu drei Ebenen tief. `explore` und `plan` können das nicht; eigene Unter-Agenten können es, wenn ihre Tools `task` enthalten. Die Schritte der tieferen Ebene stehen weiter eingerückt:

```
● Task Modul umbauen (may change things)
  │ Read src/app.ts
  │ Task Aufrufer finden
  │   │ Search "loadConfig"
  │   │ 1 tool call · 2.1k tokens
  │ Edit src/app.ts
  │ 3 tool calls · 9.4k tokens
```

Jede Ebene kostet Zeit und Tokens. `"subAgentDepth": 1` in der Config schaltet das Weitergeben ab; höhere Werte erlauben mehr Ebenen.

**Im Hintergrund:** Setzt das Modell bei einer Aufgabe `background`, wartet es nicht auf den Unter-Agenten. Es arbeitet weiter oder beendet seine Antwort, und du kannst weiterschreiben.

- **Bericht:** Ist der Unter-Agent fertig, bekommt das Modell seinen Bericht als Nachricht und sagt dir, was herauskam. Läuft gerade nichts, geschieht das von selbst, ohne dass du etwas eingibst.
- **Anzeige:** Ein Unter-Agent im Hintergrund zeigt seine Schritte nicht. `/tasks` listet, was läuft; `/tasks stop <id>` stoppt es, `/stop` alles.
- **Nachträglich:** Dauert etwas länger als gedacht, schiebt Ctrl+B es in den Hintergrund: den Unter-Agenten oder den Befehl, auf den das Modell gerade wartet. Das Modell erfährt davon und macht weiter; ein verschobener Befehl läuft wie einer, der im Hintergrund gestartet wurde (`shell_output`, `shell_stop`). Läuft nichts, bewegt Ctrl+B wie gewohnt den Cursor ein Zeichen nach links.
- **Freigaben:** Braucht er eine Freigabe, erscheint die Frage bei dir und nennt ihn beim Namen.
- **Einmal-Modus:** `brain -p` wartet bis zu zehn Minuten auf Unter-Agenten im Hintergrund und lässt das Modell danach zusammenfassen.
- **Selbst abgeben:** `/subtask <aufgabe>` gibt eine Aufgabe direkt an einen Unter-Agenten im Hintergrund.

**Fortsetzen:** Der Bericht eines Unter-Agenten endet mit seiner Kennung (`agent3`). Mit `send_message` gibt ihm das Modell später eine weitere Nachricht; er macht mit allem weiter, was er schon weiß. Die letzten 20 fertigen Unter-Agenten bleiben dafür erhalten.

**Eigene Unter-Agenten** legst du als Markdown-Dateien an: in `~/.brain/agents/` für alle Projekte, in `.brain/agents/` für ein Projekt. Bei gleichem Namen gilt die Datei des Projekts. Die von Claude Code in `.claude/agents/` gelten auch, siehe [Dateien von Claude Code](#dateien-von-claude-code). `/agents` zeigt, was geladen wurde; `/agents new <name>` legt eine Vorlage im Projekt an, `/agents new <name> user` in `~/.brain/agents/`. Neue Dateien gelten ab der nächsten Sitzung.

```markdown
---
name: reviewer
description: Prüft eine Änderung auf Fehler. Nach jeder Code-Änderung verwenden.
tools: read_file, grep, glob
model: kleines-modell
---

Du prüfst Code. Melde Fehler mit Datei und Zeile, das Wichtigste zuerst.
```

Der Block zwischen den beiden Zeilen `---` am Anfang ist der *Kopf* der Datei. Der Text darunter sind die Anweisungen des Unter-Agenten. Er bekommt sie zusätzlich zu dem, was jeder Unter-Agent von `brain` erfährt.

| Feld im Kopf | Bedeutung |
|---|---|
| `name` | Name der Art; fehlt er, gilt der Dateiname. `explore`, `plan` und `general` sind vergeben |
| `description` | sagt dem Modell, wann es diesen Unter-Agenten einsetzen soll (Pflicht) |
| `tools` | die Tools, die er benutzen darf, durch Komma getrennt oder als Liste. Ohne das Feld bekommt er alle, auch die der MCP-Server und `task` für eigene Unter-Agenten |
| `disallowedTools` | Tools, die er nicht benutzen darf |
| `model` | ein anderes Modell beim selben Anbieter, oder eine Größe: `small`, `medium`, `large` (auch `haiku`, `sonnet`, `opus`), siehe [Modelle für kleine, mittlere und große Arbeit](#modelle-für-kleine-mittlere-und-große-arbeit). Ohne das Feld oder mit `inherit` gilt das Modell der Sitzung |
| `profile` | ein anderes Profil aus deiner Config, etwa ein kleines lokales Modell |
| `maxTurns` | wie viele Schritte er höchstens macht (Standard 40) |
| `background` | `true`: er arbeitet immer im Hintergrund |
| `isolation` | `worktree`: er arbeitet in einem eigenen [Worktree](#worktrees) |
| `permissionMode` | ein [Modus](#modi) in der Schreibweise von Claude Code: `default`, `acceptEdits`, `plan`, `dontAsk`, `bypassPermissions`. Regeln unter `deny` gelten immer |
| `skills` | Skills, deren Anweisungen er von Anfang an bekommt |
| `mcpServers` | MCP-Server nur für ihn: Namen konfigurierter Server oder eigene Definitionen |
| `hooks` | Hooks, die gelten, solange er arbeitet; `Stop` heißt bei ihm `SubagentStop` |
| `memory` | er führt eigene Notizen und bekommt bei jedem Start die ersten 200 Zeilen (höchstens 25 KB) seiner `MEMORY.md`: `user` in `~/.brain/agent-memory/<name>/`, `project` in `.brain/agent-memory/<name>/`, `local` in `.brain/agent-memory-local/<name>/` (nicht einchecken). Dorthin schreibt er ohne Frage, außer eine Regel unter `deny` verbietet es oder ein Link auf dem Weg dorthin führt woandershin |
| `effort` | wie gründlich sein Modell nachdenkt |
| `color` | Farbe seines Namens in der Anzeige |
| `initialPrompt` | mit `--agent`: die erste Nachricht der Sitzung |
| `omitClaudeMd` | er bekommt die [Anweisungsdateien](#anweisungsdateien) nicht |

Die Tool-Namen sind die von `brain` (siehe [Tools](#tools)); die von Claude Code (`Read`, `Bash`, …) werden übersetzt.

**Ganze Sitzung:** `brain --agent reviewer` (oder `"agent": "reviewer"` in den Einstellungen) führt die Sitzung mit seinen Anweisungen, Tools und seinem Modell. `--agents '{"name": {"description": "…", "prompt": "…"}}'` gibt weitere Unter-Agenten für eine Sitzung mit.

**Im eigenen Worktree:** Mit `isolation: worktree` (im Kopf der Datei oder vom Modell beim Aufruf gesetzt) bekommt der Unter-Agent eine eigene Kopie des Repositorys. Hat er nichts geändert, verschwindet sie wieder; sonst bleibt sie, und sein Bericht nennt Ordner und Branch.

### Worktrees

Ein Git-Worktree ist eine zweite Arbeitskopie desselben Repositorys auf einem eigenen Branch. Darin lässt sich arbeiten, ohne die Dateien des Projektordners anzufassen, etwa für zwei Aufgaben nebeneinander.

```bash
brain --worktree feature     # Ordner .brain/worktrees/feature, Branch worktree-feature
brain -w                     # ohne Namen: brain denkt sich einen aus
brain -w feature --continue  # später dort weitermachen
```

- **Ausgangspunkt:** der Branch, auf den `origin/HEAD` zeigt (meist `origin/main`), so wie er zuletzt abgerufen wurde; `brain` führt dafür kein `git fetch` aus. Ohne Remote oder mit `"worktree": { "baseRef": "head" }` in der Config ist es der aktuelle Commit.
- **Ignorierte Dateien:** Was in `.worktreeinclude` steht (Schreibweise wie `.gitignore`), wird in einen neuen Worktree kopiert, zum Beispiel `.env`.
- **Am Ende der Sitzung:** Ein Worktree ohne Namen und ohne Änderungen verschwindet von selbst. Sonst fragt `brain`, ob er bleiben soll. Entfernen löscht Ordner und Branch.
- **Einmal-Modus:** `brain -p … -w name` fragt nicht und räumt nicht auf; am Ende steht, wo die Arbeit liegt.
- **Das Modell selbst** verlegt die Sitzung mit `enter_worktree` in einen Worktree und mit `exit_worktree` zurück; für Unter-Agenten gibt es `isolation: worktree`.
- **Programme des Repositorys:** Seine Git-Hooks (`post-checkout` und andere) laufen bei `brain`s eigenen Git-Aufrufen nie, auch nicht beim Anlegen und Entfernen eines Worktrees. Nennt die Git-Config des Repositorys Programme, die das Auschecken startet (Filter wie `filter.x.smudge`), fragt `brain` vor einem Worktree, den das Modell will; einen, den du mit `--worktree` verlangst, legt es ohne Frage an.
- **Andere Versionsverwaltung:** Die [Hooks](#hooks) `WorktreeCreate` und `WorktreeRemove` ersetzen die Git-Befehle, wenn ein Worktree entsteht oder entfernt wird: für `--worktree`, für `enter_worktree` und für Unter-Agenten mit `isolation: worktree`.

Der Ordner `.brain/worktrees` wird von selbst aus der Versionsverwaltung herausgehalten.

## Anweisungen für das Modell

### Anweisungsdateien

In Markdown-Dateien hinterlegst du Anweisungen, die das Modell vor jedem Gespräch bekommt, etwa „Antworte immer auf Deutsch“ oder wie im Projekt getestet wird. `brain` liest sie in dieser Reihenfolge:

| Datei | Gilt für |
|---|---|
| `AGENTS.md` (sonst `CLAUDE.md`) neben den [Richtlinien eines Administrators](#richtlinien-eines-administrators) | alle auf diesem Rechner |
| `~/.brain/AGENTS.md`, `~/.brain/rules/*.md` | dich, in jedem Projekt |
| `AGENTS.md` (sonst `.brain/AGENTS.md`, `CLAUDE.md` oder `.claude/CLAUDE.md`) in jedem Ordner vom obersten Ordner des Git-Repositorys bis zum Arbeitsordner; außerhalb eines Repositorys nur im Arbeitsordner | das Projekt |
| `AGENTS.local.md` (sonst `CLAUDE.local.md`) daneben | dich in diesem Projekt (nicht einchecken) |
| `.brain/rules/*.md` (und `.claude/rules/*.md`) | Regeln des Projekts; mit `paths:` im Kopf nur für passende Dateien |

- **Größe:** Von einer Datei zählen höchstens 40000 Zeichen.
- **Unterordner:** Arbeitet das Modell mit einer Datei in einem Unterordner, bekommt es die `AGENTS.md` dieses Ordners und die Regeln, deren `paths` passen, zusammen mit dem Ergebnis des Tools.
- **Importe:** `@pfad/zur/datei.md` in einer Anweisungsdatei fügt diese Datei ein, bis vier Ebenen tief, nicht in Codeblöcken. Liegt sie außerhalb des Projekts, fragt `brain` einmal; mit „Yes, and remember it“ merkt es sich die Antwort in `~/.brain/trusted-imports.json`.
- **`/memory`** zeigt alle diese Dateien und öffnet die gewählte im Editor.
- **`/init`** lässt das Modell eine `AGENTS.md` für das Projekt schreiben.

### Notizen des Modells

Das Modell führt für jedes Projekt eigene Notizen in `~/.brain/projects/<projekt>/memory/`. Die Datei `MEMORY.md` dort bekommt es zu Beginn jeder Sitzung (die ersten 200 Zeilen, höchstens 25 KB). In diesen Ordner darf es ohne Freigabe schreiben. Ergeben zwei Projektpfade denselben Ordnernamen (`/a/b-c` und `/a-b/c`), bekommt das zweite Projekt einen eigenen Ordner mit angehängter Kennung; die Datei `project` im Ordner nennt das Projekt, dem er gehört.

Sag ihm „merk dir …“, dann schreibt es das auf. `"autoMemoryDirectory"` in der Config verlegt den Ordner (aus den Einstellungen eines Projekts gilt es nie), `"autoMemoryEnabled": false` schaltet die Notizen ab.

### Was das Modell sonst erfährt

| Angabe | Wann |
|---|---|
| Datum, Uhrzeit, Wochentag und Zeitzone | mit jeder Nachricht |
| Betriebssystem, Shell und Arbeitsordner | einmal beim Start |
| Git-Branch und Zahl der offenen Änderungen | einmal beim Start |
| Dateinamen im Arbeitsordner (höchstens 40) | einmal beim Start |
| Name und npm-Skripte aus `package.json` | einmal beim Start |
| Name des Modells und Art des Anbieters | einmal beim Start |

`/context` zeigt diese Angaben und wie voll der Kontext ist; `/clear` nimmt sie neu auf. Im Home-Ordner und im obersten Ordner eines Laufwerks (etwa `C:\` oder `/`) werden keine Dateinamen mitgeschickt.

Alle diese Angaben und die Anweisungsdateien gehen an den Anbieter, den du im Profil eingetragen hast.

## Erweitern

### Skills

Ein Skill ist eine vorbereitete Anleitung für eine bestimmte Art von Arbeit, als Markdown-Datei. Du führst ihn als Befehl aus (`/deploy staging`), oder das Modell lädt ihn von selbst, wenn eine Aufgabe zu seiner Beschreibung passt.

```markdown
---
description: Schreibt den Changelog-Eintrag für ein Release. Verwenden, wenn ein Release vorbereitet wird.
argument-hint: <version>
allowed-tools: Bash(git log:*)
---

Schreibe den Eintrag für Version $0 in CHANGELOG.md.

Die Commits seit dem letzten Release:
!`git log --oneline -20`
```

| Ort | Gilt für |
|---|---|
| `~/.brain/skills/<name>/SKILL.md` | alle Projekte |
| `.brain/skills/<name>/SKILL.md` | dieses Projekt |
| `~/.brain/commands/<name>.md`, `.brain/commands/<name>.md` | die Kurzform: eine einzelne Datei. Unterordner werden zum Namen: `frontend/component.md` ist `/frontend:component` |
| `skills/` und `commands/` in einem Plugin | heißen `/plugin:name` |

Bei gleichem Namen gilt dein eigener Skill vor dem des Projekts, und ein Skill vor einer Befehlsdatei. **Achtung:** Bei Unter-Agenten ist es umgekehrt, dort gewinnt das Projekt. Im Ordner eines Skills können weitere Dateien liegen, auf die die Anleitung verweist.

| Feld im Kopf | Bedeutung |
|---|---|
| `name` | ein anderer Name als der des Ordners |
| `description` | wofür der Skill ist; danach entscheidet das Modell. Fehlt sie, gilt die erste Zeile des Textes |
| `when_to_use` | wird an die Beschreibung angehängt |
| `argument-hint` | Hinweis auf die Argumente, erscheint beim Tippen |
| `arguments` | Namen für die Argumente der Reihe nach; im Text stehen sie als `$name` |
| `allowed-tools` | was während der Antwort, die den Skill benutzt, ohne Frage geschehen darf, als [Regeln](#regeln) oder in der Schreibweise von Claude Code (`Bash(git log:*)`, `Edit`). Läuft der Skill in einem Unter-Agenten (`context: fork`), gilt es nur für diesen, nicht für andere, die gleichzeitig arbeiten |
| `disallowed-tools` (auch `disallowedTools`) | Tools, die während dieser Antwort nicht angeboten werden |
| `disable-model-invocation` | `true`: nur du führst ihn aus, das Modell lädt ihn nicht |
| `user-invocable` | `false`: nur das Modell lädt ihn, er ist kein Befehl |
| `context` | `fork`: ein Unter-Agent arbeitet den Skill ab, nicht das Gespräch |
| `agent` | die Art des Unter-Agenten bei `context: fork` (Standard `general`) |
| `background` | `true`: der Unter-Agent arbeitet im Hintergrund |
| `model`, `effort` | Modell und Gründlichkeit für die Antwort, die den Skill benutzt. `inherit` und Kurznamen von Claude Code wie `sonnet` bedeuten: das Modell der Sitzung |
| `hooks` | Hooks, die gelten, solange der Skill benutzt wird |
| `paths` | Muster wie `src/**/*.ts`: das Modell bekommt den Skill erst angeboten, wenn es mit einer passenden Datei gearbeitet hat |

**Platzhalter im Text:** `$ARGUMENTS` steht für alles hinter dem Namen, `$0`, `$1`, … für einzelne Argumente. Ohne solche Platzhalter werden die Argumente am Ende angehängt. `${CLAUDE_SKILL_DIR}` ist der Ordner des Skills, `${CLAUDE_PROJECT_DIR}` der Projektordner; statt `CLAUDE_` geht auch `BRAIN_`. Ein `\$` bleibt ein Dollarzeichen.

**Befehle im Skill-Text:** `` !`befehl` `` (oder ein Codeblock, der mit ```` ```! ```` beginnt) wird ausgeführt, bevor das Modell den Text bekommt, und durch seine Ausgabe ersetzt. Dabei kann niemand gefragt werden. Der Befehl läuft deshalb nur, wenn er schon erlaubt ist: durch eine Regel, durch `allowed-tools` des Skills oder weil er nur etwas anzeigt. Sonst wird der Skill nicht benutzt, und `brain` sagt, welcher Befehl fehlt. Argumente (`$ARGUMENTS`, `$0`, `$name`) werden auch in diese Befehle eingesetzt; ein Argument wird aber nie selbst zum Befehl.

**Was ein Projekt-Skill sich selbst erlaubt** (`allowed-tools`), gilt erst, nachdem du dem einmal zugestimmt hast, siehe [Einstellungen eines Projekts](#einstellungen-eines-projekts). `/skills` zeigt alle Skills mit Herkunft und Freigaben; `/reload-skills` liest sie neu ein, ohne die Sitzung zu beenden.

### Plugins

Ein Plugin bündelt Skills, Befehle, Unter-Agenten, Hooks, MCP-Server, Sprachserver, Ausgabestile, Themes und ausführbare Programme (`bin/`) in einem Ordner, damit man sie weitergeben und in einem Schritt installieren kann. Der Aufbau ist der von Claude Code, sodass sich dessen Plugins installieren lassen:

```
mein-plugin/
  .claude-plugin/plugin.json    Name, Version, Beschreibung, eigene Pfade, Fragen an den Benutzer, Abhängigkeiten
  skills/<name>/SKILL.md        heißt /mein-plugin:name
  commands/<name>.md
  agents/<name>.md              der Unter-Agent mein-plugin:name
  hooks/hooks.json
  .mcp.json                     die Server heißen plugin_mein-plugin_<name>
  .lsp.json                     Sprachserver
  output-styles/<name>.md       Ausgabestile
  themes/<name>.json            Farbthemes
  bin/                          Programme, die Befehle des Modells beim Namen aufrufen können
```

Ein *Marktplatz* ist eine Liste von Plugins, etwa in einem Git-Repository. Den Marktplatz `claude-plugins-official` kennt `brain`, ohne dass du ihn hinzufügst.

```bash
brain plugin install ./mein-plugin              # aus einem Ordner (bleibt, wo er ist)
brain plugin install https://example.com/x.zip  # aus einem Archiv (.zip, .tar.gz)
brain plugin install https://example.com/x.git  # aus einem Git-Repository
brain plugin install firma/plugin               # von GitHub
brain plugin marketplace add firma/plugins      # einen Marktplatz hinzufügen: Ordner, Git-Adresse, GitHub, marketplace.json
brain plugin install formatter@plugins          # ein Plugin aus diesem Marktplatz
brain plugin install formatter --marketplace firma/plugins   # Marktplatz hinzufügen und installieren in einem Schritt
brain plugin install formatter@plugins --scope project       # für alle im Projekt (.brain/settings.json)
brain plugin install formatter@plugins --config stil=kompakt # eine Frage des Plugins gleich beantworten
brain plugin configure formatter stil=kompakt   # eine Frage später beantworten
brain plugin list
brain plugin disable formatter                  # abschalten, ohne zu entfernen
brain plugin enable formatter                   # wieder einschalten
brain plugin update formatter                   # neu holen, von wo es kam
brain plugin uninstall formatter                # entfernen (auch: remove, rm); --keep-data behält seine Daten
brain plugin prune                              # was nur als Abhängigkeit installiert war und nicht mehr gebraucht wird
brain --plugin-dir ./mein-plugin                # nur für diese Sitzung laden (auch eine .zip-Datei)
brain --plugin-url https://example.com/x.zip    # ein Archiv aus dem Web für diese Sitzung
```

Weitere Befehle: `brain plugin details <name>` (auch `info`), `brain plugin validate <ordner> [--strict]`, `brain plugin marketplace list|update [name]|remove <name> [--plugins]`. Bei Git-Adressen und GitHub wählt `#branch-oder-tag` einen Stand. Änderungen gelten ab der nächsten Sitzung; in einer laufenden zeigt `/plugins`, was geladen ist, und `/reload-plugins` liest die Plugins neu ein.

- **Quellen im Marktplatz:** ein Ordner im Marktplatz, ein Git-Repository (auch ein Unterordner davon), GitHub, ein Archiv über `https` (mit `sha256`, das stimmen muss) oder ein npm-Paket (`package`, `version`, `registry`; nur das Paket selbst, ohne Abhängigkeiten, und seine Skripte laufen nie). Archive dürfen höchstens 200 MB groß sein und nichts außerhalb ihres Ordners schreiben. Pakete einer Registry, die über `https` erreicht wird, kommen nur über `https`. Links in einem Plugin ersetzt `brain` beim Kopieren durch das, worauf sie zeigen, aber nur, wenn das im Marktplatz oder Repository liegt; ein Link nach draußen oder ins Leere bricht die Installation ab, damit keine deiner Dateien als Teil des Plugins gilt. Quellen, die beim Installieren ein Programm des Marktplatzes ausführen würden, lehnt `brain` ab.
- **Für wen:** `--scope user` (Standard) gilt für dich überall. `project` trägt das Plugin in `.brain/settings.json` ein (`enabledPlugins`, dazu der Marktplatz unter `extraKnownMarketplaces`), damit alle im Projekt es bekommen. `local` trägt es in `.brain/settings.local.json` ein, nur für dich in diesem Projekt. `--scope` gilt für `install`, `uninstall`, `enable` und `disable`. Was ein Projekt ein- oder ausschaltet, gilt dort vor deiner eigenen Wahl. Ausschalten gilt sofort; ein Plugin, das ein Projekt einschaltet, läuft dort erst, wenn du dem Projekt [zugestimmt](#einstellungen-eines-projekts) hast, denn seine Hooks und MCP-Server laufen ohne Frage. Mit `--setting-sources` zählen nur die genannten der beiden Dateien.
- **Fragen:** `userConfig` im Manifest stellt beim Installieren Fragen. Die Antworten stehen als `${user_config.name}` in Skills und Unter-Agenten des Plugins (geheime Antworten nicht), in MCP- und LSP-Einstellungen und in den `args` von Hooks – nicht in der Befehlszeile eines Hooks; ein solcher Hook wird nicht geladen. Programme des Plugins lesen die Antworten als `CLAUDE_PLUGIN_OPTION_NAME` (auch `BRAIN_PLUGIN_OPTION_NAME`). Antworten, die als geheim markiert sind, liegen in `~/.brain/plugins/secrets.json`, nur für dich lesbar (unter Windows ohne diesen Schutz).
- **Abhängigkeiten:** `dependencies` im Manifest installiert die nötigen Plugins mit; fehlt eines, wird das abhängige nicht geladen.
- **Vertrauen:** Die Hooks und MCP-Server eines Plugins laufen ohne Frage. Installiere nur, was du kennst. `brain plugin validate <ordner>` zeigt jedes Problem und wie viel ein Plugin mitbringt.
- **Platzhalter:** `${CLAUDE_PLUGIN_ROOT}` (der Ordner des Plugins) und `${CLAUDE_PLUGIN_DATA}` (ein Ordner für seine Daten, `~/.brain/plugins/data/<name@marktplatz>/`, damit gleichnamige Plugins aus zwei Marktplätzen getrennte Daten haben) werden in Hooks, MCP- und LSP-Einstellungen und Skills eingesetzt; statt `CLAUDE_` geht auch `BRAIN_`. In die Befehlszeile eines Hooks schreibt `brain` nicht den Ordner selbst, sondern die Umgebungsvariable, die ihn enthält (`${CLAUDE_PLUGIN_ROOT}`, in PowerShell `${env:CLAUDE_PLUGIN_ROOT}`). So setzt die Shell den Ordner als Wort ein und führt nichts aus, was in seinem Namen steht. Zwischen einfachen Anführungszeichen setzt die Shell deshalb nichts ein.
- **Übersetzung:** Tool-Namen von Claude Code werden in Unter-Agenten, Hooks und `allowed-tools` übersetzt. Hooks laufen aber in der Shell von `brain` (unter Windows PowerShell) und bekommen die Ereignisdaten von `brain`. Als Bash-Skript geschriebene Hooks laufen unter Windows deshalb meist nur mit `"shell": "bash"`, und nur wenn Bash installiert ist.
- **Administrator:** Nennt er mit `strictKnownMarketplaces` die erlaubten Marktplätze, kommen Plugins nur aus ihnen; direkte Installationen und `--plugin-url` sind dann abgeschaltet. Das gilt auch für Marktplätze, die schon vorher hinzugefügt wurden, und für Updates: Aus einem Marktplatz, der nicht mehr erlaubt ist, wird nichts installiert oder aktualisiert, und `brain plugin marketplace update` lässt ihn aus.

### MCP-Server

MCP (Model Context Protocol) ist ein Standard, über den Zusatzprogramme dem Modell weitere Tools geben, etwa für GitHub, Datenbanken oder einen Browser. Ein solches Programm heißt MCP-Server. Manche Server bieten außerdem Ressourcen (Dinge zum Lesen) und Prompts (vorbereitete Aufträge) an.

```bash
brain mcp add files npx -y @modelcontextprotocol/server-filesystem .   # ein Programm
brain mcp add api --url https://example.com/mcp -H 'Authorization: Bearer ${API_TOKEN}'   # über HTTP
brain mcp add linear --url https://example.com/mcp    # ein Server mit Anmeldung im Browser
brain mcp list              # Server und ihre Tools anzeigen
brain mcp login linear      # im Browser anmelden (OAuth)
brain mcp logout linear     # die Anmeldung vergessen
brain mcp remove files
```

| Option für `add` | Bedeutung |
|---|---|
| `-e, --env KEY=VALUE` | Umgebungsvariable für das Programm (mehrfach möglich) |
| `-H, --header "Name: wert"` | HTTP-Header für `--url` (mehrfach möglich) |
| `--sse` | die URL spricht das ältere SSE-Protokoll |

- **Geheimnisse:** In Werten steht `${NAME}` für eine Umgebungsvariable, die erst beim Start des Servers eingesetzt wird. So muss kein Token in der Config stehen. Schreib den Wert in einfache Anführungszeichen wie im Beispiel, sonst setzt die Shell die Variable schon beim Anlegen ein, und der Token landet doch in der Config.
- **Prüfung:** `brain mcp add` verbindet sich sofort einmal und meldet, wie viele Tools der Server anbietet. `brain mcp list` startet die Server einer `.mcp.json` erst, wenn du ihr in einer Sitzung zugestimmt hast, und keinen, den der Administrator nicht erlaubt; bis dahin nennt es sie nur.
- **Anmeldung im Browser:** Verlangt ein Server eine Anmeldung (OAuth), öffnet `brain mcp add` oder `brain mcp login <name>` die Anmeldeseite im Browser und wartet, bis du dort fertig bist. Die Anmeldung liegt danach in `~/.brain/mcp-auth.json` und wird von selbst erneuert, auch wenn mehrere Sitzungen sie gleichzeitig nutzen. Ohne Browser auf dem Rechner zeigt `BRAIN_NO_BROWSER=1 brain mcp login <name>` nur die Adresse an.
- **Projekt-Server:** Liegt im Ordner eine `.mcp.json` im üblichen Format (`{ "mcpServers": { … } }`), fragt `brain` beim Start einmal, ob es diese Server starten darf. Die Frage zeigt jeden Server ungekürzt: das Programm mit allen Argumenten oder die Adresse, seine Umgebungsvariablen und Header und welche deiner Umgebungsvariablen er über `${NAME}` bekommt. Die Zustimmung gilt für genau diese Fassung der Datei. Ohne Terminal werden nicht bestätigte Projekt-Server übersprungen.
- **Tool-Namen:** Ein Tool heißt `mcp__<server>__<tool>`, gekürzt auf 64 Zeichen. Ergäbe das für zwei Tools denselben Namen, bekommt das zweite eine Prüfsumme angehängt; ein Tool, das ein Server doppelt anbietet, gibt es einmal.
- **Ende:** Endet die Sitzung oder wird ein Server abgeschaltet, endet sein Programm mit allem, was es gestartet hat. Was auf die Bitte zu enden (SIGTERM) nach drei Sekunden nicht reagiert, wird hart beendet (SIGKILL); unter Windows endet alles sofort.
- **Freigaben:** Jeder MCP-Aufruf braucht eine Freigabe, bis du das Tool oder den Server erlaubst (`--allow mcp:server`). Im Planmodus laufen nur Tools, die der Server als rein lesend kennzeichnet.
- **Bilder:** Liefert ein Tool ein Bild zurück, etwa einen Screenshot, bekommt das Modell es zu sehen: PNG, JPG, GIF und WebP bis 5 MB, höchstens fünf je Aufruf. Ruft ein Unter-Agent das Tool auf, sieht nur er das Bild.
- **In der Sitzung:** `/mcp` zeigt die verbundenen Server, `/mcp <server>` ihre Tools, Ressourcen und Prompts; `/mcp reconnect|enable|disable <server>` verwaltet einen. `--no-mcp` startet ohne MCP-Server.

#### Ressourcen

Eine Ressource ist etwas, das ein Server zum Lesen anbietet: ein Dokument, ein Ticket, ein Datensatz.

- **Erwähnen:** `@server:adresse` in einer Nachricht hängt die Ressource an, zum Beispiel `fass @github:issue://123 zusammen`. Nach `@` erscheinen die Ressourcen zusammen mit den Dateien unter der Eingabe; Tab vervollständigt.
- **Das Modell selbst** findet Ressourcen mit `list_mcp_resources` und liest sie mit `read_mcp_resource`. Das Lesen braucht eine Freigabe wie jeder Aufruf dieses Servers und ist im Planmodus erlaubt.
- **Umfang:** Angehängt wird der Text, höchstens 60000 Zeichen, und Bilder als Bilder. Andere Binärdaten in einer Ressource werden nur benannt, nicht mitgeschickt.

#### Prompts

Ein Prompt ist ein vorbereiteter Auftrag des Servers. Er erscheint als Befehl `/mcp__<server>__<prompt>` unter der Eingabe, sobald du `/` tippst.

```
/mcp__github__review 123 die Fehlerbehandlung
```

Die Wörter dahinter füllen die Argumente des Prompts der Reihe nach; was übrig bleibt, gehört zum letzten Argument. Anführungszeichen halten mehrere Wörter als ein Argument zusammen. Der Server macht daraus die Nachricht, die das Modell bekommt; Bilder darin gehen mit. Im Einmal-Modus funktioniert das genauso: `brain -p "/mcp__github__review 123"`.

### Hooks

Hooks sind eigene Befehle, die an festen Stellen einer Sitzung laufen, zum Beispiel ein Formatierer nach jeder Dateiänderung oder eine Prüfung vor jedem Shell-Befehl. Du trägst sie in die Config ein, oder ein Projekt bringt sie mit (siehe [Einstellungen eines Projekts](#einstellungen-eines-projekts)):

```json
{
  "hooks": {
    "PostToolUse": [{ "matcher": "write_file|edit_file", "command": "npx prettier --write \"$BRAIN_FILE\"" }],
    "PreToolUse": [{ "matcher": "shell", "command": "node /pfad/zu/kein-push.js" }],
    "Stop": [{ "command": "npm test --silent || exit 2" }]
  }
}
```

Die Befehle laufen in derselben Shell wie das Tool `shell`. Das Beispiel ist für macOS und Linux geschrieben. Unter Windows läuft Windows PowerShell: Dort heißt die Variable `$env:BRAIN_FILE`, und statt `|| exit 2` schreibst du `; if ($LASTEXITCODE) { exit 2 }`.

| Ereignis | Wann | Blockieren (Exit-Code 2 oder `"decision": "block"`) bewirkt |
|---|---|---|
| `SessionStart` | vor der ersten Nachricht; `source`: `startup`, `resume`, `clear`, `compact` | – |
| `SessionEnd` | am Ende; `reason`: `prompt_input_exit`, `clear`, `resume`, `other` | – |
| `Setup` | mit `--init`, `--init-only`, `--maintenance` | – |
| `UserPromptSubmit` | vor jeder Nachricht von dir | die Nachricht wird nicht gesendet |
| `UserPromptExpansion` | bevor ein Skill oder MCP-Prompt zur Nachricht wird | der Befehl wird nicht ausgeführt |
| `PreToolUse` | vor jedem Tool-Aufruf | der Aufruf findet nicht statt |
| `PermissionRequest` | bevor du um eine Freigabe gefragt wirst | der Hook entscheidet statt dir |
| `PostToolUse` | nach jedem Tool-Aufruf | das Modell erfährt, was der Hook meldet |
| `PostToolUseFailure` | wenn ein Tool-Aufruf scheitert | das Modell erfährt, was der Hook meldet |
| `Notification` | wenn `brain` dich braucht: Freigabe, Frage, 60 s Leerlauf, Plan | – |
| `Stop` | wenn das Modell fertig ist | das Modell arbeitet weiter, höchstens achtmal in Folge |
| `StopFailure` | wenn eine Antwort an einem Fehler der API scheitert | – |
| `SubagentStart`, `SubagentStop` | wenn ein Unter-Agent anfängt und fertig ist | `SubagentStop`: er arbeitet weiter |
| `PreCompact`, `PostCompact` | vor und nach dem Zusammenfassen (`trigger`: `manual`, `auto`) | `PreCompact`: es wird nicht zusammengefasst |
| `PreModelSwitch`, `PostModelSwitch` | beim Wechsel des Modells (`/model`, `/profile`) | `PreModelSwitch`: das Modell bleibt |
| `InstructionsLoaded` | wenn eine Anweisungsdatei geladen wird | – |
| `CwdChanged`, `DirectoryAdded` | nach `/cd`, `/add-dir`, `--add-dir` | – |
| `WorktreeCreate`, `WorktreeRemove` | statt der Git-Befehle, wenn ein [Worktree](#worktrees) entsteht oder entfernt wird (für andere Versionsverwaltung); `WorktreeCreate` gibt den Ordner auf stdout aus | `WorktreeCreate`: kein Worktree |
| `TaskCreated`, `TaskCompleted` | bevor das Modell eine Aufgabe der [Aufgabenliste](#tools) anlegt oder als erledigt markiert (`task_id`, `task_subject`, `task_description`) | die Aufgabe wird nicht angelegt; sie bleibt offen |

**Exit-Code:** 0 lässt alles weiterlaufen. 2 blockiert; was der Hook auf stderr schreibt, bekommt das Modell als Begründung. Jeder andere Code wird dir gemeldet und sonst ignoriert (mit `"onFailure": "block"` blockiert er ebenfalls).

**Antwort als JSON:** Schreibt ein Hook mit Exit-Code 0 ein JSON-Objekt auf stdout, liest `brain` es wie Claude Code:

| Feld | Wirkung |
|---|---|
| `continue: false`, mit `stopReason` | stoppt die Arbeit |
| `systemMessage` | wird dir angezeigt |
| `decision`, `reason` | blockieren, mit Begründung |
| `hookSpecificOutput.additionalContext` | ein Hinweis für das Modell |
| `hookSpecificOutput.permissionDecision` (`allow`, `deny`, `ask`), mit `updatedInput` | bei `PreToolUse`: erlauben, verbieten oder fragen, auf Wunsch mit geänderter Eingabe |
| `hookSpecificOutput.decision.behavior` | bei `PermissionRequest`: erlauben oder ablehnen |
| `hookSpecificOutput.updatedToolOutput` | bei `PostToolUse`: ein anderes Ergebnis für das Modell |

**Text als Ausgabe:** Was ein Hook bei `SessionStart`, `UserPromptSubmit`, `UserPromptExpansion`, `PreCompact`, `PostModelSwitch` und `Setup` als Text ausgibt, bekommt das Modell als Hinweis.

**Eingabe:** Der Hook erhält das Ereignis als JSON auf stdin (`hook_event_name`, `session_id`, `cwd`, `transcript_path`, `permission_mode`, `effort.level`, `tool_name`, `tool_input`, `tool_use_id`, `tool_response`, `prompt`, …). Gesetzt sind außerdem die Umgebungsvariablen `BRAIN_EVENT`, `BRAIN_TOOL`, `BRAIN_FILE`, `BRAIN_CWD`, `BRAIN_PROJECT_DIR`, `BRAIN_EFFORT` und, für Hooks von Claude Code, `CLAUDE_PROJECT_DIR`.

**Wann ein Hook gilt:**

- **`matcher`:** Ein Name oder eine Liste wie `edit_file|write_file` (auch mit Kommas) muss ganz passen; alles andere ist ein Muster (`mcp__github__.*`). Ohne `matcher` oder mit `*` gilt der Hook immer. Bei Tool-Ereignissen wird der Matcher mit dem Namen des Tools verglichen, bei anderen Ereignissen mit dem passenden Feld: `source`, `reason`, `trigger`, `notification_type`, `agent_type`, `command_name`, `error`, `load_reason` oder dem neuen Modell (`to_model`).
- **`if`:** eine weitere Bedingung für Tool-Ereignisse, wie eine Regel geschrieben: `"if": "Bash(git push*)"`, `"if": "Edit(*.ts)"`.

**Arten von Hooks:**

| Art | Was passiert |
|---|---|
| `command` (Standard) | ein Befehl in der Shell; mit `args` ohne Shell, mit `"shell": "bash"` in Bash |
| `http` | das Ereignis wird an `url` geschickt; Umgebungsvariablen in `headers` nur, wenn sie in `allowedEnvVars` stehen |
| `prompt` | das Modell beurteilt eine Bedingung |
| `agent` | ein lesender Unter-Agent prüft sie |
| `mcp_tool` | ein Tool eines MCP-Servers wird aufgerufen, etwa mit `"input": { "pfad": "${tool_input.path}" }` |

**Weitere Felder:** `timeout` in Sekunden (Standard 600; bei `UserPromptSubmit`, `Notification`, `PreModelSwitch` und `PostModelSwitch` 30, bei `SessionEnd` 5), `async: true` (nicht warten; was der Hook meldet, kommt mit der nächsten Nachricht), `once: true` (nur einmal je Sitzung), `statusMessage` (wird angezeigt, solange er läuft).

**Gleichzeitig:** Alle Hooks eines Ereignisses laufen gleichzeitig. Derselbe Hook an mehreren Stellen läuft nur einmal.

**Format:** Auch die verschachtelte Schreibweise von Claude Code wird gelesen (`{ "matcher": …, "hooks": [{ "type": "command", … }] }`). Die Tool-Namen sind die von `brain` (siehe [Tools](#tools)).

**Herkunft:** Hooks kommen außer aus der Config aus Projekten, aus [Plugins](#plugins), aus Skills und Unter-Agenten (Feld `hooks`, gelten, solange sie arbeiten) und aus den [Richtlinien eines Administrators](#richtlinien-eines-administrators). `"disableAllHooks": true` in den Einstellungen schaltet sie ab, außer denen des Administrators. `/hooks` zeigt, welche gelten.

### Sprachserver (LSP)

Ein Sprachserver ist ein Programm, das eine Programmiersprache versteht, wie es auch Editoren benutzen (LSP, Language Server Protocol). Mit ihm weiß das Modell genauer, wo etwas definiert ist und wer es verwendet, und erfährt nach jeder Änderung die Fehler und Warnungen der Datei. Sprachserver kommen aus [Plugins](#plugins) (`.lsp.json`, wie bei Claude Code) oder aus deiner Config:

```json
{ "lspServers": { "typescript": { "command": "typescript-language-server", "args": ["--stdio"], "extensionToLanguage": { ".ts": "typescript", ".tsx": "typescriptreact" } } } }
```

Ein Server startet erst, wenn das Modell eine passende Datei anfasst. `brain doctor` prüft, ob die Programme gefunden werden.

### Editor (VS Code, JetBrains)

Die Erweiterung in [`vscode-extension/`](vscode-extension/README.md) verbindet VS Code und `brain`. Sie liegt nicht im Marketplace. `npm run package:vscode` baut die Datei `vscode-extension/brain-vscode-0.1.0.vsix`, und `code --install-extension vscode-extension/brain-vscode-0.1.0.vsix` installiert sie. Mehr dazu in ihrer [README](vscode-extension/README.md#bauen-und-installieren).

- **Chat-Fenster:** Wie bei Claude Code gibt es das Gehirn an drei Stellen: in der linken Aktivitätsleiste, in der rechten Seitenleiste (Ctrl+Alt+B) und als Knopf oben rechts über jedem Editor. Der Knopf öffnet den Chat als Tab. Jede Stelle ist ein eigener Chat. Antworten erscheinen formatiert, während sie entstehen. Werkzeugaufrufe stehen als aufklappbare Karten mit ihrem Ergebnis darin. Freigaben, Fragen des Modells und der Plan kommen als Knöpfe, mit dem Befehl oder der Änderung darüber.
  - **Eingabe:** Enter schickt ab, Shift+Enter beginnt eine neue Zeile. `@` schlägt Dateien des Projekts vor, `/` am Anfang die Skills. Bilder fügst du mit Ctrl+V ein. Esc oder der Stopp-Knopf bricht ab, und was du währenddessen schickst, kommt danach dran.
  - **Leiste unter der Eingabe:**
    - **„+“** öffnet ein Menü. *Upload from computer* hängt Dateien an, Bilder als Bilder, andere Dateien als `@pfad`. *Add context* tippt ein `@` und schlägt Dateien vor. *Browse the web* schaltet `web_fetch` und `web_search` aus und wieder an.
    - **„/“** listet die Skills.
    - **Das Modell** wählst du aus der Liste des Anbieters, mit dem Effort (wie stark das Modell nachdenkt) darunter. Der Effort steht neben dem Modellnamen.
    - **Das Mikrofon:** Ein Klick nimmt auf, der nächste beendet die Aufnahme, und das Gesagte landet im Eingabefeld. Esc verwirft die Aufnahme.
    - **Der Modus** (Fragen vor Änderungen, Änderungen ohne Fragen, Plan) wechselt per Klick oder Shift+Tab.
    - **Daneben** stehen die Datei und die Zeilen, die du markiert hast.
    - **Was das Modell nicht kann, bietet das Fenster nicht an.** Liest es keine Bilder (laut `brain config check`), werden eingefügte oder hochgeladene Bilder nicht angehängt. Das Fenster sagt das dann. Das Mikrofon erscheint nur, wenn ein Modell Sprache aufschreiben kann (`models.voice` oder ein Modell, das Audio versteht) und etwas auf dem Rechner aufnehmen kann. Den Web-Schalter gibt es nur, wenn die Web-Werkzeuge nicht abgeschaltet sind.
  - **Oben:** Hier liegen frühere Gespräche dieses Ordners zum Fortsetzen, ein neues Gespräch und „in einem Terminal öffnen“. *brain: Open chat in new tab* (auch über das Symbol in der Titelleiste der Ansicht) öffnet einen weiteren Chat als Tab im Editor.
  - **Was dahinter läuft:** Jedes Chat-Fenster startet sein eigenes `brain` mit `--input-format stream-json --output-format stream-json --remote-questions` (siehe [Skripte und Automatisierung](#skripte-und-automatisierung)), im ersten Ordner des Fensters und mit diesem Fenster verbunden. Endet `brain` mit einem Fehler, zeigt das Fenster, was `brain` dazu gesagt hat, und bietet an, das Gespräch neu zu starten. Lädt das Fenster neu, läuft `brain` weiter, auch mitten in einer Antwort, und das Fenster zeigt das Gespräch wieder (über `brain_history`). Ein Gespräch, das in einem anderen Chat-Fenster offen ist, wird nicht zum Fortsetzen angeboten.
- **Auswahl:** Das Modell sieht, welche Datei offen ist und was du markiert hast; im Terminal steht unter der Eingabe dann etwa „⧉ 12 lines selected in app.ts“.
- **Änderungen:** Dateiänderungen erscheinen im Diff-Editor von VS Code. Dort nimmst du sie mit den Knöpfen „Accept change“ oder „Reject change“ an oder lehnst sie ab. Hältst du die Antwort an (Esc), wird die Änderung nicht mehr geschrieben, auch wenn du danach noch „Accept change“ drückst.
- **Probleme:** Das Tool `ide_diagnostics` liefert die Probleme, die VS Code anzeigt.
- **Befehle:** „brain: Start in terminal“ (Ctrl+Alt+Shift+B, auf dem Mac Cmd+Alt+Shift+B) startet `brain` im Terminal von VS Code und verbindet es. „brain: Insert file reference“ fügt `@datei#L10-20` für die Markierung ein. Die Einstellung `brain.command` legt fest, welcher Befehl gestartet wird, falls `brain` nicht im `PATH` liegt.

Das Plugin in [`jetbrains-plugin/`](jetbrains-plugin/README.md) verbindet PhpStorm, IntelliJ IDEA, WebStorm und die anderen IDEs von JetBrains (ab Version 2023.3) mit `brain`. Es spricht dasselbe Protokoll wie die Erweiterung für VS Code. `npm run package:jetbrains` baut `jetbrains-plugin/brain-jetbrains-0.1.0.zip` (braucht ein JDK 17). Installiert wird es in der IDE unter *Settings → Plugins → ⚙ → Install Plugin from Disk…*. Mehr dazu in seiner [README](jetbrains-plugin/README.md).

- **Änderungen:** Sie erscheinen in einem eigenen Diff-Fenster der IDE mit den Knöpfen „Accept“ und „Reject“.
- **Probleme:** `ide_diagnostics` liefert die Fehler und Warnungen, die die IDE in geöffneten Dateien markiert hat.
- **Befehle:** *Tools → brain → Start brain in Terminal* (Ctrl+Alt+Shift+B, auf dem Mac Cmd+Alt+Shift+B) startet `brain` im Terminal der IDE. *Insert File Reference* (auch im Kontextmenü des Editors) fügt `@datei#L10-20` ein. Den Startbefehl legst du unter *Settings → Tools → brain* fest.
- **Icon:** Das Gehirn in der rechten Werkzeugleiste öffnet das Werkzeugfenster *brain* mit Knöpfen für beide Aktionen.

In einem Terminal, das die Erweiterung geöffnet hat, verbindet sich `brain` von selbst; beim JetBrains-Plugin gilt das für jedes Terminal des Projektfensters. Aus einem anderen Terminal verbindet `brain --ide` oder `/ide`. Erweiterung und Plugin lauschen nur auf `127.0.0.1` und verlangen einen Schlüssel, der in `~/.brain/ide/` liegt.

## Einstellungen

### Wo Einstellungen stehen

Einstellungen legen fest, wie sich `brain` verhält. Welcher Anbieter und welches Modell gelten, steht in den [Profilen](#profile); das Modell lässt sich mit `model` aber auch hier festlegen. Dieselben Schlüssel gibt es an mehreren Orten; der spätere gewinnt:

1. deine eigenen: die Config `~/.brain/config.json`
2. die des Projekts für alle: `.brain/settings.json`
3. die des Projekts nur für dich: `.brain/settings.local.json`
4. was `--settings <datei oder json>` mitgibt
5. was ein [Administrator](#richtlinien-eines-administrators) festlegt

Listen addieren sich, Objekte (etwa `env`) werden Schlüssel für Schlüssel zusammengeführt, einzelne Werte ersetzt der spätere Ort. `--setting-sources user,project,local` wählt, welche der ersten drei Orte zählen.

`/config` zeigt die wichtigsten Einstellungen mit ihrem Wert. `/config <schlüssel> <wert>` ändert einen in der Config, `/config <schlüssel> default` entfernt ihn wieder. Einige Befehle speichern selbst: `/theme`, `/vim` und `/statusline <befehl>` in der Config, `/output-style` in `.brain/settings.local.json`.

### Alle Einstellungen

Die Namen der Schlüssel sind die von Claude Code, sodass sich dessen Einstellungsdateien weiterverwenden lassen.

| Schlüssel | Bedeutung |
|---|---|
| `model` | Modell statt dem des Profils |
| `models.small`, `models.medium`, `models.large`, `models.image`, `models.voice` | Modelle für einzelne Arbeiten, siehe [Modelle für kleine, mittlere und große Arbeit](#modelle-für-kleine-mittlere-und-große-arbeit) |
| `voice.enabled`, `voice.mode`, `voice.autoSubmit` | [Spracheingabe](#spracheingabe) |
| `auditLog` | das [Protokoll](#protokoll) führen (Standard `true`) |
| `claudeFiles` | welche Ordner von Claude Code mitgelesen werden: `project` (Standard), `all`, `off`, siehe [Dateien von Claude Code](#dateien-von-claude-code) |
| `outputStyle` | [Ausgabestil](#ausgabestile-farben-und-benachrichtigungen) |
| `effortLevel`, `alwaysThinkingEnabled` | wie gründlich das Modell nachdenkt (`none` … `max` oder `auto`); erweitertes Nachdenken von Anfang an (Alt+T schaltet es um) |
| `language` | Sprache der Antworten, z. B. `"Deutsch"` (Standard: die Sprache, in der du schreibst) |
| `theme`, `editorMode` | Farben; `"vim"` für Vim-Tasten in der Eingabezeile |
| `preferredNotifChannel` | wie `brain` dich auf sich aufmerksam macht: `auto`, `terminal_bell`, `notification`, `notifications_disabled` |
| `statusLine` | eine eigene [Statuszeile](#statuszeile) |
| `env` | Umgebungsvariablen für die Sitzung und alle Befehle |
| `permissions.allow`, `ask`, `deny` | [Regeln](#regeln) |
| `permissions.defaultMode`, `additionalDirectories` | Modus beim Start; weitere Ordner, die zum Projekt zählen |
| `agent` | jede Sitzung als dieser [Unter-Agent](#unter-agenten) |
| `enabledPlugins` | Plugins ein- oder ausschalten (`"name@marktplatz": true`) |
| `extraKnownMarketplaces` | Marktplätze, die ein Projekt bekannt macht, damit alle seine Plugins installieren können |
| `autoMemoryEnabled`, `autoMemoryDirectory` | [Notizen des Modells](#notizen-des-modells) ein- oder ausschalten; wo sie liegen |
| `autoCompactEnabled` | lange Gespräche von selbst zusammenfassen (Standard `true`) |
| `fileCheckpointingEnabled` | [Checkpoints](#checkpoints) (Standard `true`) |
| `cleanupPeriodDays` | gespeicherte Gespräche, die älter sind, beim Start löschen (Standard 30, `0`: nie) |
| `attribution.commit`, `attribution.pr`, `includeCoAuthoredBy` | was das Modell an Commit-Nachrichten und PR-Texte anhängt |
| `apiKeyHelper` | ein Befehl, der den API-Key ausgibt, für Schlüssel, die sich ändern |
| `disableAllHooks`, `hooks` | Hooks abschalten; eigene [Hooks](#hooks) |
| `verbose` | unter jedem Tool-Aufruf die ganze Ausgabe zeigen statt einer Zusammenfassung wie „12 lines" (Standard `false`; `--verbose` schaltet es für eine Sitzung ein). Die ganze Ausgabe steht auch ohne diese Einstellung im Verlauf (Ctrl+O) |
| `respectGitignore` | `false`: die `@`-Vervollständigung bietet auch Dateien an, die Git ignoriert (Standard `true`: sie lässt sie weg) |
| `promptSuggestionEnabled` | nach jeder Antwort einen Vorschlag für deine nächste Nachricht machen. Er steht unter der leeren Eingabezeile, Tab übernimmt ihn. Jeder Vorschlag ist eine weitere, kurze Anfrage an das Modell (Standard `false`) |

**Nur in der Config** (nicht in Dateien eines Projekts) stehen `profiles`, `default`, `prices` und `priceList` ([Verbrauch und Kosten](#verbrauch-und-kosten)), `search` ([Web](#web)), `mcpServers` ([MCP-Server](#mcp-server)), `lspServers` ([Sprachserver](#sprachserver-lsp)), `sandbox` ([Sandbox](#sandbox)), `subAgentDepth` ([Unter-Agenten](#unter-agenten)) und `worktree.baseRef` ([Worktrees](#worktrees)).

### Einstellungen eines Projekts

Ein Projekt kann eigene Einstellungen mitbringen, etwa Hooks und Regeln:

| Datei | Gedacht für |
|---|---|
| `.brain/settings.json` | was alle im Projekt teilen (ins Repository einchecken) |
| `.brain/settings.local.json` | deine eigenen Einstellungen für dieses Projekt (nicht einchecken) |

```json
{
  "hooks": { "PostToolUse": [{ "matcher": "write_file|edit_file", "command": "npx prettier --write \"$BRAIN_FILE\"" }] },
  "permissions": { "allow": ["shell:npm test"], "deny": ["shell:git push"] }
}
```

Die Hooks laufen zusätzlich zu denen aus der Config; derselbe Hook an mehreren Stellen läuft nur einmal. Die Regeln kommen zu deinen hinzu.

**Zustimmung.** Manches davon wirkt ohne Frage:
- Hooks führen Befehle aus, und Regeln unter `allow` schalten Freigaben ab.
- Skills des Projekts können sich mit `allowed-tools` selbst etwas erlauben oder Hooks mitbringen.
- Unter-Agenten des Projekts können einen Modus wie `bypassPermissions` oder `acceptEdits`, Hooks oder eigene MCP-Server mitbringen.
- Plugins, die das Projekt einschaltet (`enabledPlugins`), bringen Hooks und MCP-Server mit.
- Manche Einstellungen schalten deine Schutzmaßnahmen ab oder entfernen, was du aufbewahrst.

Deshalb fragt `brain` beim Start einmal, ob das gelten soll, und zeigt dabei alles davon, auch lange Befehle ungekürzt.

Bis du zustimmst, gilt aus den Dateien des Projekts nichts davon: keine Hooks, keine `allow`-Regeln, keine Plugins, die das Projekt einschaltet, und nicht `defaultMode`, `additionalDirectories`, `env`, `apiKeyHelper`, `statusLine`, `agent`, `cleanupPeriodDays`, `disableAllHooks` oder `auditLog: false`. Skills haben dann keine Hooks; Unter-Agenten keinen solchen Modus, keine Hooks und keine eigenen MCP-Server, nur die bereits eingerichteten mit Namen.

Die Zustimmung gilt für genau diese Fassung der Dateien; ändert sich eine, fragt `brain` erneut. Ohne Terminal wird nichts davon wirksam.

`autoMemoryDirectory` gilt aus einem Projekt nie, auch nicht mit Zustimmung (wie bei Claude Code): Dateien in diesem Ordner ändert das Modell ohne Frage.

**Ohne eigene Hooks** (`disableAllHooks`, eine Richtlinie des Administrators oder `--bare`) bringen auch Skills und Unter-Agenten keine mit.

Regeln unter `ask` und `deny` schränken nur ein. Sie gelten sofort, ohne Zustimmung.

### Dateien von Claude Code

Ein Projekt, das für Claude Code eingerichtet ist, bringt seine Dateien mit, und `brain` liest sie mit:

| Ordner oder Datei | Wird zu |
|---|---|
| `.claude/agents/*.md` | eigenen [Unter-Agenten](#unter-agenten) |
| `.claude/skills/<name>/SKILL.md`, `.claude/commands/*.md` | [Skills](#skills) und Befehlen |
| `.claude/output-styles/*.md` | [Ausgabestilen](#ausgabestile-farben-und-benachrichtigungen) |
| `.claude/rules/*.md` | [Regeln](#anweisungsdateien) |
| `.claude/settings.json`, `.claude/settings.local.json` | Einstellungen des Projekts, unter denen aus `.brain/` |
| `CLAUDE.md`, `.claude/CLAUDE.md`, `.mcp.json` | (las `brain` schon immer) |

- **Vorrang:** Bei gleichem Namen gelten die Dateien in `.brain/`.
- **Einstellungen:** Übernommen werden nur Schlüssel, die in `brain` dasselbe bedeuten: `permissions`, `hooks`, `outputStyle`, `language`, `statusLine`, `attribution` und ähnliche. Was nur bei Claude etwas heißt, bleibt weg, vor allem `model` (etwa `"opus"`), `env` und `apiKeyHelper`, die bei einem anderen Anbieter nicht funktionieren würden. Hooks und `allow`-Regeln brauchen wie die aus `.brain/` deine [Zustimmung](#einstellungen-eines-projekts). Tool-Namen von Claude Code (`Bash`, `Edit`, `TaskCreate` …) übersetzt `brain` in Regeln und Hook-Matchern.
- **Deine eigenen:** Mit `"claudeFiles": "all"` liest `brain` auch `~/.claude/` (oder `CLAUDE_CONFIG_DIR`): `CLAUDE.md`, `rules/`, `agents/`, `skills/`, `commands/`, `output-styles/` und `settings.json`, jeweils unter den eigenen aus `~/.brain/`. `"claudeFiles": "off"` liest keine dieser Dateien.

### Ausgabestile, Farben und Benachrichtigungen

**Ausgabestile** legen fest, wie das Modell antwortet: `default`, `concise` (knapp), `explanatory` (erklärt seine Entscheidungen mit „Insight“-Notizen), `learning` (lässt dich Teile selbst schreiben) und `proactive` (geht naheliegende nächste Schritte selbst). `/output-style` wählt einen und merkt ihn sich für das Projekt. Eigene Stile sind Markdown-Dateien in `~/.brain/output-styles/` oder `.brain/output-styles/` (Felder im Kopf: `name`, `description`, `keep-coding-instructions`); Plugins bringen weitere mit.

**Farben:** `/theme` wählt zwischen `dark`, `light`, ihren Varianten ohne Rot-Grün-Gegensätze (`-daltonized`) und solchen nur aus den 16 Grundfarben (`-ansi`). Eigene Themes sind JSON-Dateien in `~/.brain/themes/`. `/color` färbt die Eingabezeile dieser Sitzung.

**Benachrichtigungen:** Braucht `brain` dich (Freigabe, Frage, fertig), klingelt das Terminal und zeigt, wo es das kann, eine Benachrichtigung (iTerm2, kitty, Ghostty, WezTerm …). `preferredNotifChannel` wählt, wie.

### Statuszeile

Ein eigener Befehl kann unter der Eingabe Zeilen ausgeben. Er bekommt den Zustand der Sitzung als JSON auf stdin, mit denselben Feldern wie bei Claude Code (`model.display_name`, `workspace.current_dir`, `context_window.used_percentage`, `session_name`, `effort.level` …). Er läuft, wenn sich etwas ändert (höchstens alle 300 ms), und mit `refreshInterval` zusätzlich alle n Sekunden. `padding` rückt die Zeilen ein (höchstens 20 Zeichen).

```json
{ "statusLine": { "type": "command", "command": "node ~/.brain/statusline.js", "padding": 1 } }
```

`/statusline <befehl>` setzt ihn, `/statusline off` entfernt ihn, `/statusline` allein lässt das Modell ein passendes Skript schreiben.

## Sicherheit

### Sandbox

Eine Sandbox ist ein abgeschotteter Bereich des Betriebssystems, in dem ein Programm nur eingeschränkt auf den Rechner zugreifen kann. Mit `--sandbox` oder `"sandbox": true` in der Config laufen Shell-Befehle darin:

- **Schreiben** können sie nur im Projektordner, im Temp-Ordner und in Ordnern aus `"sandbox": { "write": [ … ] }`.
- **Netzwerk** haben sie keines, außer du erlaubst es mit `"sandbox": { "network": true }`.
- **Geheimnisse** wie `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.azure`, `~/.kube`, `~/.docker`, `~/.config/gcloud`, `~/.config/gh`, `~/.netrc`, `~/.npmrc`, `~/.git-credentials`, `~/.pypirc`, `~/.claude`, `~/.claude.json` und `~/.brain` sind für sie nicht lesbar. Umgebungsvariablen, deren Name nach einem Geheimnis klingt (`…API_KEY`, `…TOKEN`, `…SECRET`, `…PASSWORD` …), sehen sie nicht.
- **Geschützt im Projekt:** `.git`, `.brain`, `.claude`, `.vscode`, `.idea` und `.husky` können sie lesen, aber nicht ändern, und wo einer fehlt, nicht anlegen. Was dort liegt, läuft später außerhalb der Sandbox, etwa Git-Hooks oder die Einstellungen von `brain`. Unter Linux legt `brain` dafür die fehlenden Ordner für die Dauer eines Befehls in der Sandbox leer an, denn bubblewrap kann nur Vorhandenes schützen. Ist der letzte Befehl, der sie braucht, zu Ende (oder `brain` beendet), nimmt `brain` sie wieder weg, solange sie noch leer sind. Das Projekt bleibt also ohne leere `.git`-, `.vscode`- oder `.idea`-Ordner. Solange ein leerer `.git`-Ordner da ist, macht er aus dem Projekt kein Repository, weder für Git noch für `brain`.
- **Abgeschottet (Linux):** Die Prozesse draußen sehen sie nicht. Sockets, über die sie Programme draußen erreichen könnten, sind verdeckt: Docker, der Session-Bus in `/run/user`, X11 und der SSH-Agent.
- **Freigaben** entfallen für Befehle in der Sandbox. Braucht ein Befehl mehr, kann das Modell ihn außerhalb der Sandbox anfordern; dann wirst du wie gewohnt gefragt. Regeln unter `ask` und `deny` gelten trotzdem.

| System | Technik |
|---|---|
| Linux | bubblewrap (`sudo apt install bubblewrap`) |
| macOS | `sandbox-exec` (im System enthalten) |
| Windows | nicht verfügbar; in WSL 2 läuft die Linux-Variante |

Die Sandbox gilt für das Tool `shell`. Dateiänderungen über `write_file` und `edit_file` brauchen weiterhin eine Freigabe, und MCP-Server laufen außerhalb. Die Einstellung `sandbox` liest `brain` nur aus der Config und aus den Richtlinien eines Administrators, nicht aus Dateien eines Projekts. `/sandbox` zeigt den Zustand.

**Wo es keine Sandbox gibt** (natives Windows, Linux ohne bubblewrap), hängt das Verhalten davon ab, wie du sie verlangt hast:

| Verlangt mit | Verhalten |
|---|---|
| `--sandbox` | `brain` startet nicht. Die Option gilt für genau diesen Lauf, deshalb fällt sie nie stillschweigend weg |
| `"sandbox": true` in der Config | `brain` meldet es beim Start und arbeitet ohne Sandbox. Befehle brauchen dann wie in jeder Sitzung ohne Sandbox eine Freigabe |
| `"sandbox": { "failIfUnavailable": true }` | `brain` startet nicht |

So kann dieselbe Config auf einem Rechner mit und einem ohne Sandbox liegen.

### Protokoll

`brain` hält fest, was in einer Sitzung geschieht, damit sich später nachvollziehen lässt, wer was getan hat, etwa im Team oder bei der Fehlersuche:

- jeder Tool-Aufruf (jeder Befehl, jede Dateiänderung, jeder Abruf) mit Ergebnis und Dauer, auch die der Unter-Agenten;
- jede Entscheidung über eine Freigabe und wer sie traf (du, eine Regel, der Modus, ein Hook);
- jede geänderte oder neue Datei;
- Befehle, die du selbst mit `!` ausführst;
- Beginn und Ende der Sitzung.

Je Tag steht eine Datei in `~/.brain/audit/`, eine JSON-Zeile je Eintrag mit Zeit, Sitzung und Ordner. Lange Texte (etwa der Inhalt einer geschriebenen Datei) sind nach 300 Zeichen abgeschnitten, damit nicht ganze Dateien im Protokoll landen. `/audit` zeigt die letzten Einträge der Sitzung. Alte Tage entfernt `brain` wie alte Gespräche nach `cleanupPeriodDays` (Standard 30). `"auditLog": false` oder `BRAIN_AUDIT_LOG=0` schalten das Protokoll ab.

### Richtlinien eines Administrators

Auf einem gemeinsam genutzten oder verwalteten Rechner kann ein Administrator Einstellungen festlegen, die für alle gelten und die niemand abschalten kann. `brain` liest sie vom ersten dieser Orte, der welche hat:

1. **Geräteverwaltung (MDM):** unter Windows der Registry-Wert `Settings` (JSON-Text) im Schlüssel `HKLM\SOFTWARE\Policies\brain`, unter macOS die verwalteten Einstellungen der Domäne `com.brain-cli.brain`;
2. **eine Datei**, die nur ein Administrator schreiben darf, zusammen mit den Dateien im Ordner `managed-settings.d/` daneben, die in der Reihenfolge ihrer Namen darübergelegt werden (Listen addieren sich):

   | System | Datei |
   |---|---|
   | Windows | `C:\Program Files\brain\managed-settings.json` |
   | macOS | `/Library/Application Support/brain/managed-settings.json` |
   | Linux | `/etc/brain/managed-settings.json` |

3. unter Windows ohne beides: derselbe Registry-Wert unter `HKCU`.

Eine `AGENTS.md` neben der Datei gibt dem Modell Anweisungen, die in jeder Sitzung auf dem Rechner gelten. Außer den unten genannten können dort alle [Einstellungen](#alle-einstellungen) stehen; sie gewinnen gegen alle anderen. `companyAnnouncements` (eine Liste von Texten) erscheint beim Start.

```json
{
  "permissions": { "deny": ["shell:rm", "web"], "allow": ["shell:npm test"], "disableBypassPermissionsMode": "disable" },
  "allowManagedHooksOnly": true,
  "deniedMcpServers": ["filesystem"],
  "hooks": { "PreToolUse": [{ "matcher": "shell", "command": "/opt/firma/pruefen.sh" }] }
}
```

| Einstellung | Wirkung |
|---|---|
| `permissions.allow`, `ask`, `deny` | [Regeln](#regeln), die zu allen anderen hinzukommen; `deny` gewinnt immer. Auch die Schreibweise von Claude Code wird gelesen (`Bash(rm:*)`) |
| `permissions.disableBypassPermissionsMode` | `"disable"`: `--yes` und `/yes on` sind abgeschaltet |
| `allowManagedPermissionRulesOnly` | nur die `allow`-Regeln dieser Datei gelten; die aus der Config, aus `--allow`, aus Projekten und aus Skills nicht. Was du selbst verbietest, gilt weiter |
| `allowManagedHooksOnly` | nur die Hooks dieser Datei laufen, keine aus der Config, aus Projekten oder Plugins |
| `disableAllHooks` | gar keine Hooks, auch nicht die dieser Datei |
| `hooks` | Hooks, die immer laufen |
| `mcpServers` | MCP-Server, die immer gestartet werden |
| `allowedMcpServers`, `deniedMcpServers` | welche MCP-Server (nach Namen) benutzt werden dürfen oder nicht |
| `allowManagedMcpServersOnly` | nur die MCP-Server dieser Datei werden gestartet |
| `strictKnownMarketplaces`, `blockedMarketplaces` | aus welchen Quellen Plugin-Marktplätze hinzugefügt werden dürfen oder nicht |
| `disableSkillShellExecution` | Skills dürfen beim Vorbereiten keine Befehle ausführen |
| `sandbox` | die [Sandbox](#sandbox)-Einstellung, vor der aus der Config |

Gibt es die Datei, zeigt `brain` das beim Start an. Ist sie nicht lesbar, startet `brain` nicht: Ohne die Regeln weiterzumachen wäre unsicher.

Die Richtlinien binden `brain`, nicht den Rechner. Wer ein anderes Programm starten darf, kommt an ihnen vorbei; sie ersetzen keine Rechteverwaltung des Systems.

## Skripte und Automatisierung

Im Einmal-Modus (`-p`) landet nur die Antwort auf stdout. Tool-Aufrufe und Hinweise gehen auf stderr, sodass `brain -p "…" > datei.txt` sauber bleibt. Wird etwas über eine Pipe hereingegeben, hängt `brain` es an den Prompt an.

```bash
brain -p "Welche Tests schlagen fehl?" --output-format json
brain -p "…" --output-format stream-json --verbose --include-partial-messages
echo '{"type":"user","message":{"role":"user","content":"Hallo"}}' | brain -p --input-format stream-json --output-format stream-json --verbose
brain -p "Liste die Endpunkte" --json-schema '{"type":"object","properties":{"endpoints":{"type":"array","items":{"type":"string"}}}}'
```

- **`json`:** am Ende ein Objekt mit `result`, `session_id`, `num_turns`, `usage`, `is_error`, `subtype` und `permission_denials` (was abgelehnt wurde). `total_cost_usd` ist immer 0, siehe [Grenzen](#grenzen).
- **`stream-json`:** eine JSON-Zeile je Ereignis: zuerst `system`/`init` (Modell, Tools, MCP-Server, Skills, Plugins), dann `assistant`- und `user`-Nachrichten (mit `tool_use`- und `tool_result`-Blöcken, `parent_tool_use_id` bei Unter-Agenten), mit `--include-partial-messages` auch `stream_event`, am Ende `result`. `result` trägt über die Felder von Claude Code hinaus `interrupted`: `true`, wenn die Arbeit an der Nachricht abgebrochen wurde. Wie bei Claude Code nur zusammen mit `--verbose`.
- **Eingabe als Strom:** Mit `--input-format stream-json` liest `brain` eine Nachricht je Zeile und beantwortet sie der Reihe nach.
- **Steuerzeilen:** Auf demselben Strom nimmt `brain` jederzeit Anfragen wie die von Claude Codes SDK an: `{"type":"control_request","request_id":"1","request":{"subtype":"interrupt"}}` bricht die Arbeit an der laufenden Nachricht ab und liest die nächste. `set_permission_mode` (mit `mode`) setzt den Modus, `set_model` (mit `model`) wechselt das Modell, `brain_models` nennt die Modelle zur Auswahl. Dazu kommen:
  - `set_effort` (mit `effort`, auch `auto`) setzt den Effort.
  - `set_web` (mit `enabled`) schaltet die Web-Werkzeuge an oder aus.
  - `brain_status` sagt, was die Sitzung gerade bietet: `{"model","effort","efforts","images","voice","web":"on"|"off"|"none"}`. Mit diesem Stand antworten auch `set_model`, `set_effort` und `set_web`.
  - `brain_record` (mit `action`: `start`, `stop` oder `cancel`) nimmt über das Mikrofon auf. `stop` antwortet mit `{"text":"…"}`, dem, was gesagt wurde.
  - `brain_history` antwortet mit `{"messages":[…]}`, dem Gespräch in der Form der Zeile `system`/`history`, und zwar bis zum letzten `result`: Die Runde, die gerade läuft, fehlt, denn ihre Zeilen hat das Programm schon, und ihr Ende kommt noch. Damit zeigt ein Chat-Fenster, das neu lädt, das Gespräch wieder, ohne `brain` neu zu starten.

  Jede Anfrage bekommt eine Zeile `{"type":"control_response","response":{"subtype":"success"|"error","request_id":"1",…}}` zurück.
- **Fragen über den Strom:** Mit `--remote-questions` fragt `brain` nicht ab, sondern stellt seine Fragen auf dem Strom: Freigaben, `ask_user`, Plan-Freigabe, auch die beim Start. `{"type":"control_request","request_id":"brain-1","request":{"subtype":"brain_choose","title":"Run this command?","choices":[{"label":"Yes"},…],"initial":0,"multi":false,"context":"• Run npm test"}}` wird mit `{"type":"control_response","response":{"subtype":"success","request_id":"brain-1","response":{"picked":[0]}}}` beantwortet, eine Textfrage (`brain_question`) mit `{"answer":"…"}`. `context` ist, was `brain` seit der letzten Frage gezeigt hat, etwa der Befehl oder die Änderung. Wird eine Frage zurückgezogen (bei `interrupt`), kommt `{"type":"control_cancel_request","request_id":"brain-1"}`. Setzt `--resume` ein Gespräch fort, schreibt `brain` nach `init` eine Zeile `system`/`history` mit den Nachrichten bis dahin. Nach einem Fehler geht es mit der nächsten Nachricht weiter. Endet der Eingabestrom, etwa weil der Editor abgestürzt ist, bricht `brain` laufende Arbeit ab (Code 130) und endet: Niemand kann mehr Fragen beantworten oder lesen, was geschieht. So arbeitet das Chat-Fenster der [VS-Code-Erweiterung](#editor-vs-code-jetbrains).
- **`--json-schema`:** Das Modell gibt das Ergebnis zusätzlich als Objekt nach dem Schema zurück (`structured_output`).
- **Runden:** `--max-turns <n>` begrenzt, wie viele Runden aus Modellantwort und Tool-Aufruf eine Nachricht höchstens braucht (Standard 50).
- **Freigaben ohne Terminal:** Was nicht durch eine Regel oder `--yes` erlaubt ist, wird abgelehnt. `--permission-prompt-tool mcp__server__tool` lässt stattdessen ein MCP-Tool entscheiden; es bekommt `tool_name` und `input` und antwortet `{"behavior": "allow"}` oder `{"behavior": "deny", "message": "…"}`.

## Referenz

### Optionen

Wo Claude Code eine Option hat, heißt sie in `brain` genauso; dazu kommen eigene wie `--mode`, `--allow` und `--provider`.

| Option | Bedeutung |
|---|---|
| **Modell** | |
| `--profile <name>` | Profil aus der Config |
| `--provider <id>` | `openai-compatible`, `openai`, `anthropic`, `google`, `azure`, `bedrock` |
| `-m, --model <name>` | Name des Modells |
| `--base-url <url>`, `--api-key <key>` | Adresse der API und Schlüssel (oder `env:NAME`) |
| `--context-window <n>` | Kontextgröße des Modells in Tokens (Standard 128000) |
| `--effort <stufe>` | wie gründlich das Modell nachdenkt: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `--fallback-model <name>` | Ausweichmodell, wenn das Modell überlastet oder nicht vorhanden ist |
| **Gespräch** | |
| `-c, --continue` | das letzte Gespräch dieses Ordners fortsetzen |
| `-r, --resume [id oder name]` | ein früheres Gespräch fortsetzen; ohne Wert auswählen |
| `--fork-session` | mit `-c`/`-r`: in einer Kopie weitermachen, das Original bleibt |
| `--session-id <id>` | die Id des neuen Gesprächs |
| `-n, --name <name>` | dem Gespräch einen Namen geben |
| `--no-session-persistence` | das Gespräch nicht speichern |
| **Was geschehen darf** | |
| `--mode <modus>` | `ask` (Standard), `edits` oder `plan`, siehe [Modi](#modi) |
| `--permission-mode <modus>` | die Modi in der Schreibweise von Claude Code: `default`, `acceptEdits`, `plan`, `dontAsk`, `bypassPermissions` |
| `--allow <regeln>` | ohne Frage erlauben, durch Komma getrennt, siehe [Regeln](#regeln) |
| `--allowedTools <liste>` | dasselbe in der Schreibweise von Claude Code: `"Bash(git *)" Edit` |
| `--disallowedTools <liste>` | Tools, die das Modell nicht bekommt; `"Bash(git push)"` verbietet einen Befehl |
| `--tools <liste>` | nur diese Tools (`""`: keine, `default`: alle) |
| `-y, --yes`, `--dangerously-skip-permissions` | alles ohne Frage erlauben |
| `--permission-prompt-tool <mcp-tool>` | ein MCP-Tool beantwortet die Freigaben (für Skripte) |
| `--no-tools` | reiner Chat ohne Tools |
| `--sandbox` | Shell-Befehle in einer [Sandbox](#sandbox) ausführen (macOS, Linux) |
| `--add-dir <ordner>` | ein weiterer Ordner, der zum Projekt zählt (mehrfach möglich) |
| **Anweisungen und Umgebung** | |
| `--system-prompt <text>`, `--system-prompt-file <datei>` | die eigenen Anweisungen von `brain` ersetzen |
| `--append-system-prompt <text>`, `--append-system-prompt-file <datei>`, `--system <text>` | etwas zu ihnen hinzufügen |
| `--agent <name>` | die Sitzung als dieser [Unter-Agent](#unter-agenten) führen |
| `--agents <json>` | weitere Unter-Agenten: `{"name": {"description": "…", "prompt": "…"}}` |
| `--settings <datei oder json>` | weitere [Einstellungen](#wo-einstellungen-stehen), über denen des Benutzers und des Projekts |
| `--setting-sources <liste>` | welche Orte zählen: `user,project,local` (Standard alle) |
| `--mcp-config <datei oder json>` | MCP-Server für diese Sitzung (mehrfach möglich) |
| `--strict-mcp-config` | nur die Server aus `--mcp-config` |
| `--no-mcp` | keine MCP-Server |
| `--plugin-dir <ordner oder .zip>`, `--plugin-url <adresse>` | ein [Plugin](#plugins) für diese Sitzung laden (mehrfach möglich) |
| `--disable-slash-commands` | keine Skills und keine Befehle aus Dateien |
| `--bare` | nichts, was `brain` von selbst findet: keine Hooks, Plugins, Skills, Anweisungsdateien, Notizen, Projekteinstellungen, Sprachserver; MCP nur aus `--mcp-config` |
| `--safe-mode` | nichts vom Projekt oder von Plugins, das von selbst läuft |
| `-w, --worktree [name]` | die Sitzung in einem eigenen Git-Worktree führen, siehe [Worktrees](#worktrees) |
| `--ide` | mit dem Editor verbinden, siehe [Editor](#editor-vs-code-jetbrains) |
| `--init`, `--init-only`, `--maintenance` | die Hooks für `Setup` ausführen (`--init-only`: und beenden) |
| **Einmal-Modus** | siehe [Skripte und Automatisierung](#skripte-und-automatisierung) |
| `-p, --print <prompt>` | einmal antworten und beenden |
| `--output-format text\|json\|stream-json` | Form der Ausgabe (Standard `text`) |
| `--input-format text\|stream-json` | Form der Eingabe auf stdin (Standard `text`) |
| `--include-partial-messages` | bei `stream-json` auch die Antwort, während sie entsteht |
| `--remote-questions` | bei `--input-format stream-json`: Freigaben und andere Fragen auf dem Strom stellen und die Antworten von dort lesen, siehe [Skripte und Automatisierung](#skripte-und-automatisierung) |
| `--json-schema <schema>` | das Ergebnis zusätzlich als JSON nach diesem Schema |
| `--max-turns <n>`, `--max-steps <n>` | höchstens so viele Runden aus Modellantwort und Tool-Aufruf pro Nachricht (Standard 50) |
| `--verbose` | unter jedem Tool-Aufruf die ganze Ausgabe zeigen (wie die Einstellung `verbose`); außerdem nötig für `--output-format stream-json` (wie bei Claude Code) |
| `--debug [kategorien]`, `--debug-file <datei>` | ein Protokoll dessen, was im Hintergrund passiert, auf Wunsch nur für bestimmte Bereiche (`--debug "hooks,mcp"`) oder ohne einen (`"!statusline"`); in eine Datei |
| **Sonstiges** | |
| `-h, --help` | Hilfe |
| `-v, --version` | Version |

### Befehle im Terminal

| Befehl | Bedeutung |
|---|---|
| `brain [optionen] [prompt]` | eine Sitzung starten, auf Wunsch mit erster Nachricht |
| `brain -p "prompt" [optionen]` | einmal antworten und beenden |
| `brain config [add]`, `list`, `path`, `check [name]`, `keychain`, `default <name>`, `remove <name>` | [Profile](#profile) anlegen und verwalten; [prüfen, was ein Modell kann](#was-das-modell-kann); Schlüssel in den [Schlüsselbund](#schlüssel-im-schlüsselbund) verschieben |
| `brain mcp list`, `add`, `login`, `logout`, `remove` | [MCP-Server](#mcp-server) verwalten (`brain mcp help`) |
| `brain plugin …` | [Plugins](#plugins) verwalten (`brain plugin help`) |
| `brain doctor` | prüfen, ob alles funktioniert |
| `brain purge [--all] [--yes]` | gespeicherte Gespräche und Eingabeverlauf löschen |
| `brain usage [today\|week\|month\|all]` | Tokens und Kosten, siehe [Verbrauch und Kosten](#verbrauch-und-kosten) |

**`brain doctor`** (in der Sitzung `/doctor`) prüft Node.js, Config und Profil, ob der Anbieter antwortet und das Modell kennt, Projekteinstellungen, Richtlinien, Tastenbelegung, Shell, Git, Sandbox, `pdftoppm`, Editor, Sprachserver und MCP-Server, und sagt, was zu tun ist.

**`brain purge`** löscht die gespeicherten Gespräche, ihre Checkpoints und den Eingabeverlauf. Es fragt vorher; mit `--yes` ohne Frage. `--all` löscht zusätzlich die Token-Zählung, alles in `~/.brain/projects/` (die Notizen des Modells und dauerhaft geplante Prompts) und deine Zustimmungen zu Projekten, `.mcp.json`-Dateien und Importen. Config, Profile und Plugins bleiben.

### Befehle in der Sitzung

Die Namen sind meist die von Claude Code. In Klammern stehen weitere Namen für denselben Befehl.

| Befehl | Bedeutung |
|---|---|
| `/help` (auch `?` in leerer Zeile) | Hilfe |
| `/clear` (`/reset`, `/new`) | ein neues Gespräch beginnen (das alte bleibt gespeichert) |
| `/resume` (`/continue`) | ein früheres Gespräch aus diesem Ordner fortsetzen |
| `/rewind` (`/checkpoint`, `/undo`, Esc Esc) | zum Stand vor einer deiner Nachrichten zurück, siehe [Checkpoints](#checkpoints) |
| `/branch [name]` (`/fork`) | in einer Kopie des Gesprächs weitermachen; das Original bleibt |
| `/rename <name>` | dem Gespräch einen Namen geben (`brain -r <name>`) |
| `/export [datei]` | das Gespräch als Text speichern oder in die Zwischenablage kopieren |
| `/copy [n]` | die letzte (oder n-letzte) Antwort in die Zwischenablage |
| `/compact [schwerpunkt]` | das Gespräch zusammenfassen, um Kontext freizugeben |
| `/context` | was das Modell über diesen Rechner erfährt und wie voll sein Kontext ist |
| `/usage [today\|week\|month\|all]` (`/cost`, `/stats`) | verbrauchte Tokens und was sie gekostet haben, siehe [Verbrauch und Kosten](#verbrauch-und-kosten) |
| `/voice [hold\|tap\|off]` | [Spracheingabe](#spracheingabe) ein- und ausschalten |
| `/audit` | was diese Sitzung getan hat, siehe [Protokoll](#protokoll) |
| `/status` | Version, Modell, welches Modell welche Arbeit macht, Sitzung, geladene Einstellungen und Dateien |
| `/btw <frage>` | eine Frage nebenbei; sie wird nicht Teil des Gesprächs |
| `/recap` | kurz zusammenfassen, wo das Gespräch steht |
| `/goal [bedingung]` | das Modell arbeitet weiter, bis die Bedingung erfüllt ist (höchstens achtmal in Folge von selbst); ohne Argument zeigt es das Ziel, `/goal clear` (oder `off`, `none`, `stop`) löscht es |
| `/plan [aufgabe]` | in den [Planmodus](#planmodus) wechseln und eine Aufgabe planen lassen |
| `/mode [ask\|edits\|plan]`, `/yes on\|off` | festlegen, was ohne Frage geschehen darf |
| `/permissions [allow\|ask\|deny <regel>]` (`/allowed-tools`) | die Regeln anzeigen oder eine für diese Sitzung hinzufügen |
| `/model [name]` | Modell auswählen. Zur Wahl stehen das aktuelle, das Ausweichmodell und die Modelle deiner Profile beim selben Anbieter; bei `openai-compatible` und `openai` mit `baseURL` fragt `brain` zusätzlich den Server nach seinen Modellen |
| `/profile [name]` | Profile auflisten oder wechseln |
| `/effort [stufe]` | wie gründlich das Modell nachdenkt (`auto`: das Modell entscheidet) |
| `/output-style [name]` (`/styles`) | wie Antworten geschrieben werden, siehe [Ausgabestile](#ausgabestile-farben-und-benachrichtigungen) |
| `/config [einstellung [wert]]` (`/settings`) | Einstellungen anzeigen oder ändern |
| `/theme [name]`, `/color [farbe]`, `/vim` | Farben; Farbe der Eingabezeile; Vim-Tasten ein und aus |
| `/statusline [befehl]` | eine eigene [Statuszeile](#statuszeile) |
| `/keybindings`, `/terminal-setup` | eigene Tastenbelegung; Shift+Enter im Terminal einrichten |
| `/memory` | Anweisungsdateien und Notizen des Modells ansehen und bearbeiten |
| `/init` | das Modell eine `AGENTS.md` für dieses Projekt schreiben lassen |
| `/add-dir <ordner>`, `/cd <ordner>` | einen Ordner zum Projekt hinzunehmen; die Sitzung in einen anderen Ordner verlegen. Ohne Argument zeigen sie den aktuellen Stand |
| `/diff` | was geändert wurde: Git-Änderungen, sonst die Dateien dieser Sitzung |
| `/review [pr]` (`/bug-review`), `/security-review`, `/simplify`, `/pr-comments [nr]` (`/pr_comments`) | das Modell prüfen, auf Sicherheit prüfen, aufräumen oder PR-Kommentare durchgehen lassen. `/review <pr>` und `/pr-comments` brauchen die GitHub-CLI `gh` |
| `/loop [intervall] <prompt>`, `/loop list`, `/loop stop [id]` | einen Prompt wiederholt senden, siehe [Geplante Prompts](#geplante-prompts) |
| `/tasks [stop <id>]` (`/jobs`, `/bashes`), `/stop`, `/subtask <aufgabe>` | was im Hintergrund läuft; alles davon stoppen; eine Aufgabe an einen Unter-Agenten im Hintergrund geben |
| `/todos` | die Aufgabenliste des Modells (auch Ctrl+T) |
| `/agents [new <name> [user]]` | die Unter-Agenten anzeigen oder einen neuen anlegen (im Projekt, mit `user` für alle Projekte) |
| `/skills`, `/reload-skills` | die Skills anzeigen, neu einlesen; `/<skill> [argumente]` führt einen aus |
| `/plugins` (`/plugin`), `/reload-plugins` | die Plugins anzeigen, neu einlesen |
| `/hooks` | die Hooks dieser Sitzung anzeigen |
| `/mcp [server]`, `/mcp reconnect\|enable\|disable <server>` | MCP-Server anzeigen oder verwalten; `/mcp__<server>__<prompt>` führt einen Prompt aus |
| `/ide` | mit dem Editor verbinden |
| `/sandbox`, `/doctor` (`/checkup`) | Zustand der Sandbox; prüfen, ob alles funktioniert |
| `/tools on\|off`, `/paste` | Tools ein- oder ausschalten; Bild aus der Zwischenablage einfügen |
| `/exit` (`/quit`) | beenden (auch zweimal Ctrl+C oder Ctrl+D) |

### Tasten

| Taste | Wirkung |
|---|---|
| Enter | die Nachricht abschicken |
| Tab | Befehle und `@`-Dateien vervollständigen |
| Shift+Tab | den Modus wechseln: `ask` → `edits` → `plan` |
| ↑ / ↓ | frühere Eingaben zurückholen; ↑ in leerer Zeile holt zuerst eine noch wartende Nachricht zurück |
| Ctrl+R | den Eingabeverlauf durchsuchen |
| Esc | die laufende Antwort stoppen; Esc Esc: die Zeile leeren, in leerer Zeile `/rewind` |
| Ctrl+C | die Zeile leeren, die Antwort stoppen; zweimal schnell hintereinander: beenden |
| Ctrl+D | in leerer Zeile zweimal: beenden |
| Shift+Enter, Alt+Enter, Ctrl+J, `\` am Zeilenende | neue Zeile in der Nachricht |
| Ctrl+G, Ctrl+X Ctrl+E | die Nachricht im eigenen Editor schreiben (`$VISUAL`, `$EDITOR`) |
| Ctrl+S | die Nachricht beiseitelegen; sie kommt nach dem nächsten Absenden zurück oder sofort mit einem zweiten Ctrl+S. Steht in beiden etwas, tauschen sie die Plätze |
| Ctrl+L | den Bildschirm neu zeichnen |
| Ctrl+O | das ganze Protokoll mit allen Tool-Ausgaben, durchsuchbar (`/`) |
| Ctrl+T | die Aufgabenliste des Modells unter der Eingabe ein- und ausblenden |
| Alt+P | Modell auswählen |
| Alt+T | erweitertes Nachdenken ein- und ausschalten |
| Ctrl+B | einen laufenden Befehl oder Unter-Agenten in den Hintergrund schieben; das Modell arbeitet weiter |
| Ctrl+X Ctrl+K | die Unter-Agenten im Hintergrund stoppen |
| Ctrl+V, unter Windows Alt+V | ein Bild aus der Zwischenablage einfügen, siehe [Bilder](#bilder) |
| Leertaste (halten oder antippen) | mit eingeschalteter [Spracheingabe](#spracheingabe), in leerer Zeile: aufnehmen |
| Ctrl+Z | `brain` anhalten (macOS, Linux); `fg` setzt fort |

- **Eigene Belegung:** Die Belegung lässt sich in `~/.brain/keybindings.json` ändern, im Format von Claude Code; `/keybindings` öffnet die Datei. Ctrl+C und Ctrl+D lassen sich nicht ändern.
- **Vim:** Mit `/vim` oder `"editorMode": "vim"` gelten in der Eingabezeile die Tasten von Vim, mit Normal-, Einfüge- und Visual-Modus, Bewegungen, Operatoren, Textobjekten, Rückgängig und `.`.
- **Shift+Enter:** `brain` bittet das Terminal um das sogenannte kitty-Tastaturprotokoll; nur darüber erkennt es Shift+Enter ohne Einrichtung. Unter Windows, in tmux und in screen fragt es nicht danach, und mit `BRAIN_KEY_REPORTING=off` auch sonst nicht. `/terminal-setup` richtet Shift+Enter in VS Code, Alacritty und Zed ein und sagt bei anderen Terminals, was zu tun ist.

### Umgebungsvariablen

| Variable | Wirkung |
|---|---|
| `BRAIN_PROFILE`, `BRAIN_PROVIDER`, `BRAIN_MODEL`, `BRAIN_BASE_URL`, `BRAIN_API_KEY` | wie die gleichnamigen Optionen, siehe [Vorrang](#vorrang) |
| `BRAIN_CONFIG_DIR` | verlegt den Ordner `~/.brain` |
| `BRAIN_PRICE_LIST_URL` | eine andere [Preisliste](#verbrauch-und-kosten) im Format von LiteLLM, oder `off` für keine |
| `BRAIN_AUDIT_LOG=0` | kein [Protokoll](#protokoll) führen |
| `BRAIN_TASK_LIST_ID` (auch `CLAUDE_CODE_TASK_LIST_ID`) | eine [Aufgabenliste](#tools), die sich Sitzungen teilen |
| `BRAIN_ENABLE_TASKS=0` (auch `CLAUDE_CODE_ENABLE_TASKS=0`) | `todo_write` statt der Task-Tools |
| `CLAUDE_CONFIG_DIR` | wo die eigenen Dateien von Claude Code liegen, mit `"claudeFiles": "all"` (Standard `~/.claude`) |
| `BRAIN_NO_BROWSER=1` | `brain mcp login` zeigt die Anmeldeadresse nur an, statt den Browser zu öffnen |
| `BRAIN_KEY_REPORTING=off` | das Terminal nicht um das kitty-Tastaturprotokoll bitten, siehe [Tasten](#tasten) |
| `BRAIN_IDE_PORT` | setzt die VS-Code-Erweiterung in ihrem Terminal, das JetBrains-Plugin in jedem Terminal des Projektfensters; `brain` verbindet sich dann von selbst |
| `NO_COLOR=1` | keine Farben |
| `VISUAL`, `EDITOR` | der Editor für Ctrl+G und `/memory` |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `AZURE_API_KEY` | Schlüssel, wenn das Profil keinen `apiKey` hat |
| `AWS_BEARER_TOKEN_BEDROCK`, `AWS_PROFILE`, `AWS_REGION`, `AWS_DEFAULT_REGION` und die übrigen AWS-Variablen | Anmeldung und Region bei [Bedrock](#amazon-bedrock) |

Hooks bekommen eigene Variablen, siehe [Hooks](#hooks); Programme von Plugins siehe [Plugins](#plugins).

### Dateien in ~/.brain

Unter Windows liegt der Ordner in `%USERPROFILE%\.brain`; `BRAIN_CONFIG_DIR` verlegt ihn.

| Datei | Inhalt |
|---|---|
| `config.json` | die Config: Profile, Einstellungen, Regeln, Suche, MCP-Server, Sprachserver, Hooks und Sandbox |
| `keybindings.json` | deine Tastenbelegung (optional) |
| `AGENTS.md`, `rules/` | deine Anweisungen für alle Projekte (optional) |
| `agents/` | deine Unter-Agenten für alle Projekte (optional) |
| `skills/`, `commands/` | deine Skills für alle Projekte (optional) |
| `output-styles/`, `themes/` | deine Ausgabestile und Farbthemes (optional) |
| `agent-memory/` | Notizen von Unter-Agenten mit `memory: user` |
| `projects/` | je Projekt die Notizen des Modells (`memory/`) und dauerhaft geplante Prompts (`scheduled.json`) |
| `sessions/` | die gespeicherten Gespräche |
| `checkpoints/` | die Checkpoints der Gespräche |
| `history.json` | die letzten 500 Eingaben, für die Pfeiltasten |
| `usage.json` | der Zähler der Tokens und Kosten, insgesamt und je Tag und Modell |
| `prices.json` | die zuletzt geladene [Preisliste](#verbrauch-und-kosten) |
| `tasks/` | die [Aufgabenlisten](#tools), je Gespräch oder geteilter Liste ein Ordner |
| `audit/` | das [Protokoll](#protokoll), eine Datei je Tag |
| `mcp-auth.json` | Anmeldungen bei MCP-Servern |
| `plugins/` | installierte Plugins und Marktplätze; darin `secrets.json` (geheime Antworten) und `data/` (Daten der Plugins) |
| `ide/` | die Schlüssel für die Verbindung zum Editor |
| `trusted-mcp.json` | bestätigte `.mcp.json`-Dateien |
| `trusted-hooks.json` | bestätigte Einstellungen aus Projektordnern (Hooks, Regeln, Freigaben von Skills) |
| `trusted-imports.json` | bestätigte Importe von außerhalb eines Projekts |

Gespräche und Eingaben liegen dort unverschlüsselt.

### Dateien im Projektordner

| Datei | Inhalt |
|---|---|
| `AGENTS.md` (sonst `.brain/AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`) | [Anweisungen](#anweisungsdateien) für dieses Projekt |
| `AGENTS.local.md` (sonst `CLAUDE.local.md`) | deine eigenen Anweisungen für dieses Projekt (nicht einchecken) |
| `.brain/rules/*.md` | Regeln des Projekts für das Modell |
| `.mcp.json` | MCP-Server des Projekts |
| `.brain/settings.json`, `.brain/settings.local.json` | [Einstellungen des Projekts](#einstellungen-eines-projekts) |
| `.brain/agents/*.md` | Unter-Agenten des Projekts |
| `.brain/agent-memory/`, `.brain/agent-memory-local/` | Notizen von Unter-Agenten mit `memory: project` oder `memory: local` (Letzteres nicht einchecken) |
| `.brain/skills/<name>/SKILL.md`, `.brain/commands/*.md` | Skills des Projekts |
| `.brain/output-styles/` | Ausgabestile des Projekts |
| `.brain/worktrees/` | Git-Worktrees (nicht in der Versionsverwaltung) |
| `.worktreeinclude` | ignorierte Dateien, die in neue Worktrees kopiert werden |
| `.claude/…` | Dateien von Claude Code, die `brain` mitliest, siehe [Dateien von Claude Code](#dateien-von-claude-code) |

## Grenzen

**Bewusst anders als Claude Code**

- **Einstellungen von Claude Code** übernimmt `brain` nur, soweit sie bei einem anderen Anbieter dasselbe bedeuten; `model`, `env` und `apiKeyHelper` daraus bleiben weg, siehe [Dateien von Claude Code](#dateien-von-claude-code).
- **Kosten** kennt `brain` aus einer öffentlichen Preisliste; für ein Modell, das dort fehlt und für das du keinen Preis einträgst, bleiben sie unbekannt und zählen im JSON als 0.
- **Spracheingabe:** Bei Claude Code schreiben Anthropics Server mit; bei `brain` das Sprachmodell, das du einträgst, oder ein Modell, das Audio annimmt.
- **`PermissionRequest`-Hooks** können erlauben oder ablehnen, aber keine andere Eingabe für das Tool vorgeben; das geht mit `PreToolUse`.
- **Unter-Agenten im Hintergrund:** Eigene Unter-Agenten laufen nicht von selbst im Hintergrund, sondern nur mit `background: true` oder wenn das Modell es verlangt. Ebenso wartet ein Skill mit `context: fork` auf seinen Unter-Agenten, solange nicht `background: true` gesetzt ist. Modelle, die diesen Ablauf nicht kennen, kommen mit dem direkten Ergebnis zuverlässiger zurecht.
- **`--agent`:** Ein Unter-Agent, mit dem die ganze Sitzung läuft, kann sich nicht selbst `bypassPermissions` geben.
- **Kein Rückgängig für Shell-Befehle** (wie bei Claude Code): Checkpoints erfassen nur, was die Datei-Tools ändern.
- **Sandbox unter Windows:** gibt es nicht, wie bei Claude Code; in WSL 2 läuft die Linux-Variante.
- **Kein Vertrauens-Dialog für den ganzen Ordner:** Claude Code fragt beim ersten Start in einem Ordner, ob du ihm vertraust. `brain` fragt nur, wenn ein Projekt etwas mitbringt, das von selbst wirkt (siehe [Zustimmung](#einstellungen-eines-projekts)), und zeigt dann genau das.
- **Ausgabe von außen** (Antworten des Modells, Ausgaben von Tools und Befehlen, Fehlermeldungen von Servern) erscheint mit sichtbar gemachten Steuerzeichen: `^[` statt Escape, `^M` statt eines einzelnen Wagenrücklaufs, `<U+202E>` statt eines Zeichens, das die Schreibrichtung umkehrt. So kann keine Ausgabe die Zwischenablage schreiben, den Fenstertitel ändern oder einen Befehl in der Freigabe anders aussehen lassen, als er ist.

**Nicht übertragbar**, weil es bei Claude Code ein Konto oder einen Dienst von Anthropic braucht: Anmelden, Gespräche in der Cloud und ihr Fortsetzen auf anderen Geräten, Fernsteuerung, Claude in Chrome, Artifacts, der Berater-Modus, Auto- und Fast-Mode, Desktop- und Mobil-Apps, die GitHub- und Slack-App, geplante Aufgaben in der Cloud, Ultrareview, Guthaben, Datenschutz-Einstellungen des Kontos, Richtlinien von einem Server, Teams aus mehreren Agenten-Sitzungen.

**Nicht auf jedem System geprüft**

- **macOS:** Es gab keinen Mac zum Testen. Ungeprüft sind dort die Sandbox (`sandbox-exec`, mit den neuen Regeln für geschützte Projektordner und dem Entfernen geheimer Umgebungsvariablen), die verwalteten Einstellungen (`com.brain-cli.brain`), Ctrl+Z und die Benachrichtigungen. Die Sandbox unter macOS verhindert außerdem nicht, dass ein Befehl über Mach-Dienste des Systems ein Programm draußen startet (etwa `open -a Terminal`).
- **Terminals:** geprüft in einem nachgebildeten Terminal unter Windows und Linux, nicht in echtem iTerm2, kitty, Ghostty oder WezTerm.
- **VS Code:** Die Erweiterung ist gegen eine nachgebildete VS-Code-Schnittstelle getestet. Der Compiler prüft, dass sie zur echten API von VS Code 1.85 passt, und die `.vsix` ließ sich in VS Code 1.146 installieren. In einem laufenden VS-Code-Fenster ist sie noch nicht ausprobiert.
- **JetBrains:** Die Logik des Plugins ist ohne IDE getestet, und brains echter Client spricht in `test/int-ide-jetbrains.test.ts` mit seinem Server. Der Plugin Verifier meldet es als kompatibel mit PhpStorm 2023.3.8 und 2026.3.0.1. In einem laufenden IDE-Fenster ist es noch nicht ausprobiert; was das heißt, steht in seiner [README](jetbrains-plugin/README.md#was-geprüft-ist-und-was-nicht).
- **Spracheingabe:** Halten, Antippen, Mitschreiben und das Einfügen sind mit einem nachgebildeten Aufnahmeprogramm getestet. Das Aufnahmeskript für Windows ist geprüft, soweit es ohne Aufnahme geht (es öffnet das Audiogerät und schließt es wieder); eine echte Aufnahme vom Mikrofon ist ungetestet, ebenso arecord, SoX und ffmpeg unter Linux und macOS.
- **Schlüsselbund:** Das Lesen aus der Anmeldeinformationsverwaltung von Windows ist echt geprüft, das Schreiben dort und die Schlüsselbunde von macOS und Linux nur mit nachgebildeten Programmen.
- **Bilder erstellen und Mitschreiben** sind gegen nachgebaute Server im Format von OpenAI getestet, nicht gegen echte Bild- oder Sprachmodelle; ebenso die Prüfung, was ein Modell kann, für Bilder von Gemini.
- **Preise:** Die Namen, unter denen die Preisliste ein Modell führt, rät `brain` aus Anbieter und Adresse; trifft es keinen, bleibt der Preis unbekannt (`?`).
- **Sprachserver:** geprüft mit dem TypeScript-Server; andere (pyright, gopls, rust-analyzer …) sollten funktionieren, sind aber ungetestet.
- **Bedrock:** geprüft gegen einen nachgebauten Bedrock-Server (Aufbau der Anfrage, Anmelde-Header, Antwort-Stream, Tool-Aufrufe), nicht gegen ein echtes AWS-Konto.
- **PDF:** kein OCR; gescannte Seiten bekommt das Modell nur als Bild, und nur mit `pdftoppm`. Unter Node.js 20 ist das Lesen von PDFs nur mit einer Nachbildung getestet, nicht in einer echten Node-20-Umgebung.

## Entwicklung

```bash
npm install         # Abhängigkeiten installieren und bauen
npm run build       # TypeScript aus src/ nach dist/ und die VS-Code-Erweiterung nach vscode-extension/out/ übersetzen
npm test            # bauen und alle Tests ausführen (Vitest)
npm run typecheck   # Quellcode, Erweiterung und Tests mit den strengen Einstellungen von tsconfig.json prüfen
npm run coverage    # bauen, alle Tests ausführen und die Testabdeckung messen; Bericht in coverage/
npm run package:vscode  # die VS-Code-Erweiterung als .vsix packen (braucht Node.js 22)
npm run package:jetbrains  # das JetBrains-Plugin testen und als .zip packen (braucht ein JDK 17)
```

- **Abdeckung:** Die Tests müssen den Code in `src/` und in `vscode-extension/src/` vollständig abdecken: Anweisungen, Zweige, Funktionen und Zeilen zu 100 %. `npm run coverage` schlägt fehl, wenn es weniger ist.
  - Gemessen wird nur, was im Testprozess selbst läuft. Deshalb nehmen Terminal (`TerminalIO`) und Programmstart (`main(argv, io)` in `src/main.ts`) ihre Ein- und Ausgabe als Parameter.
  - Die Erweiterung bekommt die VS-Code-API übergeben. In den Tests zeigt das Modul `vscode` auf einen Nachbau (`test/support/vscode-module.ts`, eingetragen in `vitest.config.ts`).
  - Ausgenommen ist nur `src/cli.ts`: Die drei Zeilen rufen `main` auf und laufen nur als eigener Prozess.
  - Das JetBrains-Plugin ist in Kotlin geschrieben und hat eigene Tests (JUnit 5). Kover verlangt dort ebenfalls 100 % der Zeilen und Zweige; ausgenommen ist nur der dünne Adapter zur IDE, siehe [seine README](jetbrains-plugin/README.md#testabdeckung).
- **Typen:** `tsconfig.json` ist streng (`strict` und zusätzlich `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noImplicitOverride`).
  - Die Erweiterung wird mit denselben Einstellungen übersetzt (`vscode-extension/tsconfig.json`), und zwar gegen die API von VS Code 1.85, der ältesten Version, die ihr Manifest erlaubt.
  - `tsconfig.test.json` prüft Quellcode, Erweiterung und Tests zusammen.
  - Weder Quellcode noch Tests verwenden `any`.
- **Wo die Tests liegen:** in `test/` (`*.test.ts`), gemeinsame Hilfen in `test/helpers.ts` und `test/support/`. Die Tests der VS-Code-Erweiterung liegen ebenfalls dort (`int-ide-*.test.ts`). `int-ide-jetbrains.test.ts` läuft nur, wenn das JetBrains-Plugin gebaut ist (`npm run package:jetbrains`) und Java da ist, und überspringt sich sonst.
- **Ohne Netz:** Die Tests starten einen nachgebauten OpenAI-kompatiblen Server, einen nachgebauten Bedrock-Server, kleine MCP-Server und einen Anmelde-Server. Sie brauchen weder Netz noch API-Key und schreiben nie in das echte `~/.brain`, sondern in einen Wegwerf-Ordner (`BRAIN_CONFIG_DIR`).
- **Voraussetzungen einzelner Tests:** Die Tests für Worktrees und für Plugins aus Git-Repositorys brauchen ein installiertes Git. Die Sandbox-Tests laufen nur unter Linux mit installiertem bubblewrap und überspringen sich sonst. Der Test für die Richtlinien eines Administrators läuft nur in einem Wegwerf-Container als root und für sich allein, weil er in `/etc/brain` schreibt: `BRAIN_TEST_POLICY=1 npx vitest run test/policy.container.test.ts`.
- **CI:** `.github/workflows/ci.yml` führt `npm run typecheck` und `npm run coverage` unter Linux, macOS und Windows mit Node.js 20 und 22 aus.
- **Tests unter Windows:** Starte Vitest aus PowerShell oder der Eingabeaufforderung; in Git Bash findet Vitest auf manchen Systemen seinen Runner nicht.

## Lizenz

MIT, siehe [LICENSE](LICENSE). Copyright (c) 2026 Peter R. Stuhlmann.
