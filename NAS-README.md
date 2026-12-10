# Hauskosten-Manager (HOM) auf UGREEN DXP2800

**Aktueller Stand:** Version 1.1 mit **eigener Loginseite**, „30 Tage angemeldet bleiben“, Abmeldung und unverändertem gemeinsamen Nutzer `hom`. Familienmitglieder haben nach dem Login **alle dieselben Rechte**. Vor einem Update immer Backup machen.

## Auf der UGREEN installieren oder aktualisieren

1. Für Updates das bestehende UGREEN-Docker-Projekt **hom** und sein Datenvolume `hom_data` verwenden. Die Zugangsdaten, Bind-Mounts, Volumes und Einstellungen für Paperless und Gmail bleiben in der vorhandenen NAS-Konfiguration.
2. Unter [GitHub Actions](https://github.com/kesselbuettner-dot/HOM/actions) den erfolgreichen Lauf **HOM - Docker Image veröffentlichen** für den gewünschten Commit prüfen. Der Lauf testet den Code und veröffentlicht `latest` sowie `sha-<vollständiger Commit-SHA>`.
3. Bei der einmaligen Umstellung im vorhandenen Dienst **app** `image: ghcr.io/kesselbuettner-dot/hom:latest` und `pull_policy: always` setzen. Wenn dieser Dienst bislang lokal gebaut wurde, seinen `build:`-Abschnitt entfernen. Die restliche Compose-Konfiguration beibehalten.
4. In UGREEN das Projekt neu bereitstellen. Compose ruft das Registry-Image ab. Für spätere Updates genügt nach grünem Build eine erneute Bereitstellung. Danach Anmeldung, Dokumentenvorschau und den Versandentwurf prüfen.
5. Für ein Rollback im Dienst **app** den festen `sha-...`-Tag einer bereits getesteten Version eintragen und erneut bereitstellen.

Status per SSH:
```bash
sudo docker ps --filter name=hom
curl -k -i --noproxy '*' --resolve villa-kunterbunt.net:443:127.0.0.1 https://villa-kunterbunt.net/
```
Ohne Anmeldung muss die Antwort `303 See Other` mit `Location: /login` sein.

## HTTPS-Zertifikat ohne Browserwarnung

Bislang verwendet Caddy `tls internal`. Die Verbindung ist damit verschlüsselt, aber Browser vertrauen der lokalen Aussteller-CA nicht automatisch. Der sichere Export des CA-Zertifikats und die Einrichtung unter Windows sind in **[HTTPS-LOGIN.md](HTTPS-LOGIN.md)** beschrieben. Dieses GitHub-Update allein kann die Zertifikatswarnung **nicht** beseitigen. Für eine allgemein vertrauenswürdige Lösung ohne CA-Installation ist später ein öffentliches ACME-Zertifikat über DNS-01 nötig (falls Ihr die Domain kontrolliert). Keine Router-Portfreigabe.

## HOM als App installieren

HOM unter der HTTPS-Adresse des NAS auf dem Handy öffnen. Auf Android in Chrome im Menü **App installieren** oder **Zum Startbildschirm hinzufügen** wählen. Auf dem iPhone in Safari im Teilen-Menü **Zum Home-Bildschirm** wählen und **Als Web-App öffnen** aktivieren, falls diese Option angeboten wird.

Das HOM-Symbol startet die bestehende Web-App mit derselben Anmeldung. HOM benötigt eine Verbindung zum NAS. Für die App-Installation ist keine Änderung an Docker Compose nötig.

## Dauerhafte Daten und Dateien

- Datenbank und Rechnungen bleiben im persistenten Volume `hom_data`, **nicht in GitHub**.
- Die aktive SQLite-Datenbank nicht über SMB einbinden. Nur Rechnungskopien/Exporte/Backups dürfen über SMB zugänglich sein.
- **Keine** `docker compose down -v`, keine „Volumes entfernen“-Option.
- Der öffentliche Quellcode und das öffentliche Docker-Image enthalten keinerlei reale Hausdaten oder Passwörter, sofern diese nicht manuell hineinkopiert werden.
- Die App ist **nur für das Heimnetz** vorgesehen und ist keine rechtlich geprüfte Nebenkosten-/Heizkostenabrechnungssoftware.

Für Änderungen an der Berechnungslogik und weitere Einschränkungen siehe [README.md](README.md).

## HOM im Browser aktualisieren

Unter **Hauseinstellungen** zeigt HOM Administratoren den installierten Stand im Vergleich zur veröffentlichten Version. Beim ersten Einbau muss der Update-Dienst einmal im vorhandenen UGREEN-Docker-Projekt gestartet werden. Danach läuft die Installation über **Update verfügbar → Update installieren**. Der Fortschritt zeigt den Download, den Neustart und die Betriebsbereitschaft an. Während des Neustarts die Seite geöffnet lassen. Nach erneuter Anmeldung oder nach einem Seitenneuladen liest HOM denselben Status vom Update-Dienst.

### Einmaliger Einbau in UGREEN

1. Die aktuell im UGREEN-Docker-Dialog verwendete YAML als `compose.yaml` neben der vorhandenen `.env` im NAS-Ordner ablegen. Das Projekt und die vorhandenen Volumes behalten. Vor der ersten Neubereitstellung das HOM-Datenvolume sichern.
2. Die Ergänzungen aus `compose-ugreen-web-update.yaml` in dieselbe YAML einarbeiten. Beim Dienst `app` die beiden Werte für `image` und `pull_policy` aus der Vorlage übernehmen und die zusätzliche Variable sowie den Socket-Mount ergänzen, den Dienst `updater` hinzufügen und die beiden Volumes unten ergänzen. Das vorhandene Netzwerk des App-Dienstes für den Updater verwenden. Die Vorlage verwendet `hom_internal`. Den Inhalt der so ergänzten `compose.yaml` auch im UGREEN-Dialog verwenden.
3. In der bereits vorhandenen `.env` `HOM_UPDATE_PROJECT_DIR` auf den absoluten NAS-Pfad des Compose-Ordners und `HOM_UPDATE_COMPOSE_FILES=compose.yaml` setzen. Den tatsächlichen Compose-Projektnamen als `HOM_UPDATE_PROJECT` eintragen, falls er von `hom` abweicht. Die bestehende `.env` mit Anmeldung, Paperless und Gmail beibehalten. Das bestehende Projekt einmal neu bereitstellen.

Wer in Compose mehrere Dateien gemeinsam lädt, kann stattdessen die Vorlagendatei als zweite Datei verwenden. In diesem Fall beide Namen in der verwendeten Reihenfolge in `HOM_UPDATE_COMPOSE_FILES` eintragen. Der Compose-Ordner wird mit demselben absoluten Pfad in den Updater eingebunden, damit relative Dateiquellen auch auf dem NAS gleich aufgelöst werden. Die App hat ausschließlich Zugriff auf den internen Update-Socket. Der Docker-Socket gehört zum Updater und dessen Dienst hat keinen veröffentlichten Port.

Der Dienst vergleicht die bereitgestellte Konfiguration und das Datenvolume mit der laufenden App. Bei Abweichungen die im Dialog verwendete YAML und die Datei im Compose-Ordner abgleichen. Der Download und die Image-Prüfung erfolgen vor dem Neustart. HOM ersetzt ausschließlich den Dienst `app`. Caddy, seine Zertifikate und die vorhandenen Volumes werden weiterverwendet.

### Wiederherstellung

Vor dem Wechsel sichert der Updater das vollständige App-Datenverzeichnis des gestoppten Containers im Volume `hom_update_state`. Das jeweilige Archiv heißt `daten-<Vorgangs-ID>.tar`. Scheitert der Start, versucht der Updater, das zuvor laufende Image wieder zu starten. Bereits ausgeführte Datenbankmigrationen werden dabei nicht automatisch zurückgesetzt.

Wenn eine Datenmigration rückgängig gemacht werden muss, HOM stoppen und den aktuellen Datenstand separat sichern. Das zum Vorgang gehörende Archiv in ein separates Volume mit erhaltenen Besitzern und Rechten entpacken. Dieses Volume mit dem zuvor laufenden HOM-Image verbinden und zunächst den Healthcheck sowie die Anmeldung prüfen. Das ursprüngliche Datenvolume bis zur Abnahme behalten. Die Archive im Update-Volume belegen Speicherplatz und sollten bei der NAS-Sicherungsplanung berücksichtigt werden.
