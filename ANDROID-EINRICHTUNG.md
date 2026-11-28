# Android-Ersteinrichtung für HOM

Die öffentliche Seite `/setup` bietet nach ausdrücklich bestätigtem Download die vorhandene HOM-Stamm-CA und eine Android-Anleitung an. Die CA-Datei wird aus `HOM_ROOT_CA_FILE` gelesen und über `HOM_ROOT_CA_SHA256` an den geprüften Fingerabdruck gebunden. Nur das DER-Zertifikat wird ausgeliefert, niemals Quelldateiinhalte oder private Schlüssel. Fehlende, abgelaufene, nicht selbstsignierte oder abweichende CAs sperren den Download.

Der separate Heimnetz-Zugang `http://192.168.2.189:8088/setup` dient ausschließlich dieser Ersteinrichtung, da ein noch nicht vertrauendes Android-Gerät die HTTPS-Seite nicht ohne Warnung öffnen kann. Auf diesem Port sind nur GET-Anfragen für Anleitung, Gestaltung und CA-Download sowie die Weiterleitung von `/` zugelassen. Login, API, Dokumente und andere App-Pfade bleiben gesperrt. Der Port wird nur an die LAN-Adresse des NAS gebunden, zusätzlich auf das Heimnetz begrenzt; keine Internet-Portfreigabe einrichten. Der CA-Fingerabdruck muss unabhängig von der HTTP-Seite geprüft werden.

Geprüfter SHA-256-Fingerabdruck:
`A7:EC:58:56:07:7E:76:FA:BF:B5:97:28:D5:37:FD:A9:54:FE:99:79:E0:A2:EF:D4:AE:56:41:47:91:FC:A0:A0`

Ein Download installiert keine CA. Android muss deren Installation auf dem Gerät ausdrücklich bestätigen. Eine CA-Vertrauensstellung kann sich auf andere Namen auswirken; die Seite erläutert das vor der Installation. Caddy erneuert die Serverzertifikate weiterhin selbstständig. Bei Austausch der CA müssen Export, Fingerabdruck und die Geräteinstallation erneut geprüft werden. Eine falsche DNS-Antwort wird durch die Installation nicht korrigiert.

Automatisierte Tests prüfen Zustimmung, DER-Inhalt und Fingerabdruck, Sperre falscher CAs und eingeschränkte Pfade. Der abschließende Android-Test erfordert das echte Handy und seine Installationsbestätigung.
