# HOM im Browser aktualisieren

**Status:** Vorgemerkt für das nächste Update. Mit der Umsetzung erst beginnen, wenn Eric den aktuellen Stand auf dem UGREEN-NAS getestet und die Änderungen für das nächste Update freigegeben hat.

## Prüfung des aktuellen Stands

- Geprüft wurde `main` bei `57fff3c` (HOM 2.0, PR #12). [Tests](https://github.com/kesselbuettner-dot/HOM/actions/runs/47130074257) und [Docker-Veröffentlichung](https://github.com/kesselbuettner-dot/HOM/actions/runs/47130074230) waren für diesen Commit erfolgreich. Der auf dem NAS tatsächlich laufende Stand ist noch zu prüfen.
- Der vorhandene Workflow `.github/workflows/docker-publish.yml` veröffentlicht auf `main` das Image als `ghcr.io/kesselbuettner-dot/hom:latest` und mit einem Commit-Tag. Die NAS-Vorlagen verwenden `latest` und `pull_policy: always`. Ein neuer Registry-Stand ersetzt den laufenden Container dadurch erst bei einer erneuten Bereitstellung. In HOM selbst gibt es bisher keine Update-Prüfung und keinen Installationsknopf.
- Die Hauseinstellungen in `public/app.js` und die geschützten Admin-Routen in `server.js` sind die passenden Einstiegspunkte. `/healthz` und der Docker-Healthcheck sind vorhanden. Das Volume `hom_data` unter `/app/data` enthält die persistenten HOM-Daten. Caddy leitet HTTPS an den App-Container weiter.

## Arbeitsauftrag nach Freigabe

1. **Verfügbarkeit ermitteln.** In den Hauseinstellungen für Administratoren „Update verfügbar“ als anklickbare Schaltfläche zeigen, sobald das veröffentlichte Image vom tatsächlich laufenden Image für die NAS-Plattform abweicht. Dafür unveränderliche Image-Kennungen verwenden, weil der Tag `latest` auf beiden Seiten gleich bleibt. Bei fehlender Verbindung einen Prüfungsfehler anzeigen. Ohne verfügbares Update keinen Installationsknopf zeigen.
2. **Update per Klick ausführen.** Einen eigenständigen Update-Dienst beziehungsweise einen NAS-seitigen Compose-Aufruf vorsehen, der über einen geschützten Admin-Endpunkt ausschließlich das konfigurierte HOM-App-Image aktualisiert. Vor der Implementierung klären, wie die effektiv eingesetzte UGREEN-Compose-Konfiguration bereitgestellt wird, insbesondere bei im NAS-Dialog eingefügter YAML. Das ermittelte Image eindeutig festlegen, erst vollständig herunterladen und danach nur den HOM-App-Container ersetzen. Docker-Zugriff beim Update-Dienst belassen. Keine freien Image-Namen oder Befehle aus dem Browser akzeptieren.
3. **Fortschritt bis zur Betriebsbereitschaft anzeigen.** Nach dem Klick einen Ladebalken mit den Phasen „Wird geladen“, „HOM startet neu“ und „Update fertig“ zeigen. Den Status außerhalb des App-Prozesses speichern und nach einem Verbindungsabbruch erneut abfragen. „Fertig“ erst melden, wenn der neue Container erreichbar ist, der Healthcheck besteht und die erwartete Image-Kennung aktiv ist. Doppelklicks und parallele Updates abfangen. Bei einem Fehler eine verständliche Meldung anzeigen und einen Wiederherstellungsweg für Container und gegebenenfalls Datenmigration vorsehen.
4. **Auf dem UGREEN-NAS abnehmen.** Die vorhandene Konfiguration und das Datenvolume erhalten. Einen Wechsel zwischen zwei veröffentlichten Images prüfen, inklusive Anzeige auf Android, kurzem App-Ausfall, Seitenneuladen, Downloadfehler, fehlgeschlagenem Start und Zugriff mit einem Mitgliedskonto. Prüfen, ob für den ersten Einbau der Update-Funktion einmalig eine neue Compose-Konfiguration eingespielt werden muss.

## Start in Work

> Verwende im Repository `kesselbuettner-dot/HOM` das To-do `TODO-WEB-UPDATE.md` auf dem Branch `todo/hom-web-update`. Ich habe den bisherigen Stand getestet. Setze den Browser-Update-Knopf anhand dieser Datei und meiner weiteren Vorgaben um. Verwende den aktuellen Stand von `main` als Ausgangspunkt.
