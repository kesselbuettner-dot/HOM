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

## Dauerhafte Daten und Dateien

- Datenbank und Rechnungen bleiben im persistenten Volume `hom_data`, **nicht in GitHub**.
- Die aktive SQLite-Datenbank nicht über SMB einbinden. Nur Rechnungskopien/Exporte/Backups dürfen über SMB zugänglich sein.
- **Keine** `docker compose down -v`, keine „Volumes entfernen“-Option.
- Der öffentliche Quellcode und das öffentliche Docker-Image enthalten keinerlei reale Hausdaten oder Passwörter, sofern diese nicht manuell hineinkopiert werden.
- Die App ist **nur für das Heimnetz** vorgesehen und ist keine rechtlich geprüfte Nebenkosten-/Heizkostenabrechnungssoftware.

Für Änderungen an der Berechnungslogik und weitere Einschränkungen siehe [README.md](README.md).
