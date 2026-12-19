# Dokumente und Aufgaben in HOM

Paperless-ngx archiviert und OCR-verarbeitet die Scans. HOM prüft freigegebene Post nach dem Import und nach Änderungen. Garlic LLM liefert Vorschläge direkt über die OpenAI-kompatible API der PS4. Aufgaben, Fristen, Zahlungsbestätigungen und Änderungen stehen in HOM unter **Dokumente & Aufgaben** für Administratoren bereit.

## Prüfung und Ausgaben ab diesem Web-Update

1. **Hauseinstellungen → Lernzentrum → Bisherige Zuordnungen auswerten** liest manuell zugeordnete, aktuelle Rechnungen in Gruppen von 30 aus Paperless nach. Der Abgleich übernimmt keine automatischen Entscheidungen und bucht nichts. Er lässt sich wiederholen. Bereits erfasste Beispiele werden übersprungen. Explizites erneutes Auswerten kann vergessene Muster wieder anlegen. Ohne eindeutig belegte Nummer liefern Anbieter, lesbarer Empfänger, beschriftete Anschrift und Kostenart ausschließlich Vorschläge. Der Lernstand bleibt lokal.
2. **KI-Warteschlange** zeigt die mittlere Dauer der letzten bis zu 50 abgeschlossenen Prüfungen und eine Schätzung für offene Dokumente einschließlich fälliger technischer Wiederholungen. Ausfälle und Pausen können die Laufzeit erhöhen. Bis zu 20 fällige Zeitüberschreitungen und Verbindungsfehler lassen sich gezielt vormerken. Bei laufendem Betrieb kommt spätestens nach vier regulären Aufträgen ein fälliger Altfehler zum Zug, sofern keine ausdrücklich priorisierte Prüfung wartet. Unter **Dokumente & Aufgaben** gibt es Filter für technische Fehler und bezahlten Altbestand ohne offene Aufgaben.
3. **Rechnungen → Aus Paperless → Prüfen** führt zum Beleg. Für die Buchung muss er zugeordnet, erfolgreich geprüft und für die Ausgaben über Freigabe- und Kategorietag zugänglich sein. Die Schaltfläche **Als Ausgabe buchen** erzeugt genau eine Ausgabe. Mit **Entwurf bearbeiten** lassen sich unsichere Angaben kontrollieren. Für die Hausgemeinschaft stehen Fläche, Personen und gleiche Teile zur Wahl. Direktkosten gehen an den gewählten Haushalt. Personen brauchen zuerst eine Haushaltsauswahl. Lebensmittel sind als Kostenart verfügbar.
4. Eine **Buchungsregel** entsteht erst beim Buchen mit gesetztem Häkchen. Sie gilt für neue, höhere Paperless-IDs nach dem damaligen Archivstand mit passender Zuordnung, Anbieter, Kostenart und Mail-Eigentümer oder Scan-Vertragsmerkmal. Im Prüfmodus wartet HOM auf die Entscheidung „Archivieren“ oder die Aufgabenübernahme. Bei fehlendem Gesamtbetrag, unklarem Zahlungsstatus, abweichendem Ziel, Überschneidungen, Monatspauschalen, Zeiträumen außerhalb des aktuellen Jahres oder über 50 Prozent Betragsabweichung bleibt die automatische Buchung aus. Eine Buchung löst keine Zahlung aus und ändert den Zahlungsstatus nicht. Regeln lassen sich unter **Rechnungen** deaktivieren.
5. Einfache, vollständige Bestätigungen und eindeutig bezahlte oder per Lastschrift beglichene Standardrechnungen kann HOM lokal prüfen. Bei bestätigten wiederkehrenden Formaten dürfen sich nur die beschrifteten Felder für Nummer, Datum, Gesamtbetrag und Zeitraum ändern. HOM speichert dafür einen Fingerabdruck. Zusätzliche oder widersprüchliche Hinweise führen zur vollständigen Prüfung. Eine ausdrücklich einzeln gestartete Neuprüfung nutzt die vollständige Prüfung.
6. Unter **Dokumente aufräumen → Tags bei exakten Kopien zusammenführen** sind anfangs keine Tags erlaubt. Nur neutrale Sach-Tags ohne Paperless-Aktionen angeben. Bei exakt gleichen Originalen kann HOM ihre Tags vereinigen. Der Lauf prüft Eigentümer, Rechte, Notizen, Zusatzfelder und Verknüpfungen, liest die Dokumente nach dem Speichern erneut und vergleicht nochmals SHA-256. Bei Abweichung bleibt die Kopie erhalten. Bereits hinzugefügte Tags können bestehen bleiben. Die vorhandene Automatik muss aktiviert sein. Der Papierkorb wird weder geleert noch umgangen.
7. Die **Übersicht** zeigt offene Zahlungen in EUR, fällige Aufgaben, Prüfzeit und Lernstand für Administratoren. Die Monatsübersicht verwendet das Ende des Leistungszeitraums im gewählten Abrechnungsjahr und berücksichtigt Monatspauschalen. Ab drei vergleichbaren früheren Rechnungen weist HOM auf einen Anstieg über 50 Prozent gegenüber dem Mittel hin. Die Haushaltsauswahl zeigt den jeweiligen Anteil.

## Lernzentrum und feste Regeln

Unter **Hauseinstellungen → Lernzentrum** sehen Administratoren die seit diesem Update gesammelten Beispiele. Dort lässt sich das Mitlernen pausieren oder ein einzelnes Muster vergessen. Vorhandene Belegzuordnungen und feste Regeln bleiben dabei erhalten. HOM speichert die Muster lokal in der HOM-Datenbank. Garlic wird dafür nicht trainiert.

- **Zuordnung speichern** zählt als Beispiel für eine geprüfte Scanrechnung, wenn Absender, Rechnungsnummer und eine eindeutige Vertrags- oder Kundennummer im Text belegt sind. Eine Vertragsnummer hat Vorrang. Pro Rechnungsnummer zählt nur ein Beispiel. Automatische Zuordnungen zählen nicht.
- Nach drei übereinstimmenden Beispielen ordnet HOM neue, erfolgreich geprüfte Scans mit demselben Merkmal automatisch zu. Ein abweichendes Ziel stoppt die Automatik für dieses Muster. Der Mailimport bleibt an die Eigentümerzuordnung in Paperless gebunden.
- **Für künftige Scans merken** legt sofort eine feste Regel an. Feste Regeln und bereits gespeicherte Zuordnungen haben Vorrang. Erst eine separat aktivierte Buchungsregel kann aus einer Zuordnung eine Ausgabe erzeugen.
- **Prüfhinweise** erscheinen bei wiederholten Aufgabenentscheidungen oder Korrekturen von Zahlungsfeldern beim gleichen Absender und Dokumenttyp. Sie verändern keine Beträge, Fristen, Zahlungsstatus oder Freigaben.

Unter **Dokumente aufräumen** zeigt HOM bei aktivierter Automatik die Zahl der geprüften, verschobenen und übersprungenen Kopien. Ab diesem Update werden die Gründe für übersprungene Kopien je Lauf mitgezählt. Pro Stunde verschiebt HOM bis zu 20 verifizierte Kopien in den Paperless-Papierkorb. Es vergleicht SHA-256 der Originaldateien und prüft Metadaten und Verknüpfungen. Ähnliche OCR-Texte reichen dafür nicht aus.

## Nicht relevante Dokumente und Paperless-Papierkorb

Die KI bewertet bei jeder Prüfung, ob ein Dokument wichtig ist. Wichtig sind Rechnungen, Verträge, Versicherungen, Bank, Behörden, Steuern, Gesundheit, Arbeit, Schule und alles mit Alltagsbezug. Als unwichtig gelten Grundrisse, Baupläne und Zeichnungen, Tabellen oder Listen ohne Anschreiben, Seiten ohne wesentlichen Inhalt und Werbung. HOM übernimmt die Einstufung „unwichtig“ nur, wenn die KI sich sicher ist, das Dokument keine Rechnung, kein Vertrag, keine Versicherung, kein Bescheid und keine Mahnung ist und weder Aufgabe, Zahlung noch Kündigung erkannt wurde. Lange Dokumente gelten nur als unwichtig, wenn jeder Abschnitt so eingestuft wurde.

Bei Dokumenten mit mehr als acht Abschnitten (rund 42.000 Zeichen) liest die KI nur Anfang, Ende und alle Abschnitte mit Stichwörtern wie Rechnung, Frist, Kündigung, Vertrag, Zahlung, Versicherung oder Bescheid. HOM kennzeichnet sie als „Nur teilweise geprüft“ und verschiebt sie nie automatisch in den Papierkorb.

Schreiben sortiert die KI nie selbst aus, ebenso wenig Angebote, Lieferscheine, Auftragsbestätigungen, Protokolle und Kreditunterlagen. Was jemand einmal mit „Doch relevant“ markiert hat, rührt die KI nicht mehr an. Schlägt das Zurückholen aus dem Papierkorb fehl, zeigt HOM den Grund und verschiebt nichts mehr, bis es wieder klappt. Das Dienstkonto braucht dafür in Paperless das Recht, Dokumente zu löschen.

Als nicht relevant markierte Dokumente (von Hand, über ein Lernmuster oder durch die KI) verschiebt HOM in den **Paperless-Papierkorb**, nie endgültig. „Doch relevant“ holt sie zurück. Dokumente mit bestätigter Zahlung oder mit einer HOM-Ausgabe verknüpft bleiben in Paperless. Voraussetzung ist dieselbe Freigabe wie für Duplikate (`HOM_PAPERLESS_DUPLICATE_TRASH=1`); mit `HOM_PAPERLESS_IRRELEVANT_TRASH=0` lässt sich nur dieser Teil abschalten. Paperless leert den Papierkorb nach der dort eingestellten Frist (Standard 30 Tage); danach ist ein Zurückholen nicht mehr möglich.

## Auf dem NAS einrichten

1. Bestehendes HOM-Datenvolume sichern. Die zur Installation passende aktualisierte Compose-Datei mit den bestehenden Werten, Netzwerken und Volumes verwenden. Die App braucht vom Container aus Zugriff auf die vorhandenen Paperless- und Garlic-Adressen. Die Compose-Dateien öffnen dafür keine zusätzlichen Ports.
2. Paperless wie in [Paperless-Sicherheit](PAPERLESS-SICHERHEIT.md) einrichten und in HOM den Privatzugriffstest mit einem tatsächlich existierenden vertraulichen Dokument durchführen.
3. Ein eigenes Tag für den Dokumentenposteingang anlegen, etwa `HOM-Post`. Ein Paperless-Eingangsworkflow kann geeignete Scans mit dem Posteingangs-Tag und `HOM-Freigabe` versehen sowie dem technischen Dienstkonto Dokument-Leserechte geben. Personenbezogene Post, die HOM nicht verarbeiten soll, aus diesem Workflow ausnehmen. Die bereits freigegebenen Hauskosten-Kategorien steuern weiterhin die Belegauswahl in Rechnungen und Tarifen.
4. Die folgenden ergänzenden Werte in der lokalen Projekt-`.env` setzen und den HOM-Container aktualisieren. Den exakten Modelleintrag könnt Ihr über Garlics `/v1/models` prüfen. Für Original-Links bei Bedarf zusätzlich `HOM_PAPERLESS_BROWSER_URL` auf die im Browser erreichbare Paperless-Adresse setzen.

| Variable | Wert |
| --- | --- |
| `HOM_POST_ENABLED` | `1` schaltet den Posteingang ein |
| `HOM_POST_TAG_ID` | Numerische ID von `HOM-Post`, verschieden vom Freigabe-Tag |
| `HOM_GARLIC_URL` | LAN-Adresse und tatsächlicher Port der PS4, optional mit `/v1` |
| `HOM_GARLIC_API_KEY` | Lokaler Garlic-API-Schlüssel |
| `HOM_GARLIC_MODEL` | Standard `Qwen3.5-9B`, bei Bedarf exakte API-Modell-ID eintragen |
| `HOM_POST_INTERVAL_SECONDS` | Standard 60 Sekunden |
| `HOM_GARLIC_TIMEOUT_MS` | Optional, wirkt nur auf Mails (180.000 bis 290.000 Millisekunden). Dokumente und Entwürfe haben fest 290.000 |

Paperless-Token und Garlic-Schlüssel bleiben serverseitig in der lokalen Konfiguration. Verwendet HTTPS mit vertrauenswürdigem Zertifikat, falls der jeweilige Dienst es anbietet. Für Garlic über HTTP die PS4 auf einem geschützten LAN halten und den Zugriff auf den benötigten NAS-Dienst beschränken. `HOM_GARLIC_URL` akzeptiert private IPv4-Adressen, Loopback und interne einteilige Hostnamen.

## Prüfen und bearbeiten

- **Jetzt abgleichen** startet einen Hintergrundlauf. Alle Dokumente mit beiden Tags, die das Dienstkonto lesen darf, werden erfasst. Mit einem einzelnen Testscan lässt sich der Ablauf vor der Freigabe des gesamten Posteingangs prüfen.
- **Prüfanweisungen** verwaltet die deutschen Systemanweisungen je Dokumentenart. Die Prüfung bereits bearbeiteter Dokumente lässt sich unter **Erneut prüfen** gezielt wiederholen.
- Die Analyse prüft unter anderem Datumsformat und OCR-Belegstellen, Betrag, Währung und Empfänger. Relative Fristen, uneindeutige Beträge, ungültiges KI-JSON und sehr lange OCR-Texte erfordern je nach Fehler eine Wiederholung oder manuelle Prüfung. Die eingebaute OCR-Textgrenze beträgt 16.000 Zeichen.
- In der Dokumentansicht lassen sich Aufgaben und Zahlungsdaten bearbeiten, Prüfungen bestätigen und bereits ausgeführte Zahlungen erfassen. Eine bestätigte Zahlung schließt die Zahlungsaufgabe. Andere Schritte bleiben offen, bis sie separat erledigt sind.
- Der Archivstatus bezieht sich auf das vorhandene Paperless-Dokument. Die Metadatenprüfung erwartet Titel, Datum, Korrespondent und Dokumententyp. Der Archivstatus gilt als vollständig, sobald Paperless dazu eine gespeicherte Datei meldet. Paperless bleibt über das Dienstkonto schreibgeschützt. HOM speichert keine PDF-Dateien, vollständigen OCR-Texte oder OCR-Belegzitate für diesen Workflow.

## Sicherung und Testbetrieb

Der Dokumentenworkflow speichert Verknüpfungen, Analyseergebnisse, Aufgaben, Status und Historie im regulären HOM-SQLite-Volume. Für eine vollständige Sicherung das HOM-Datenvolume bei angehaltener App sichern. Der bestehende JSON-Export dient weiterhin der Hauskosten-Datensicherung. Paperless separat sichern.

Für die Inbetriebnahme anhand eines Testscans Import, KI-Ergebnis, Original-Link, Aufgabenstatus und einen erneuten Abgleich prüfen. Bei Testrechnungen die Zahlungsbestätigung ausschließlich nach Prüfung der Daten als manuellen Schritt testen. Die automatisierten Tests laufen mit simulierten HTTP-Antworten von Paperless und Garlic und einer isolierten SQLite-Datenbank.

## HOM 2.0 im Pilotbetrieb

Vor dem Einsatz auf dem NAS den aktuell installierten Image-Digest und die verwendete Compose-Datei festhalten. HOM kurz stoppen und das gesamte eingebundene Datenverzeichnis sichern, einschließlich SQLite, zugehöriger WAL-Dateien und Anhänge. Der JSON-Export der Hauskosten enthält den Posteingang nicht. Für die Abnahme eine Kopie des Datenverzeichnisses und freigegebene Testdokumente verwenden. Paperless-Schreibzugriff und ein separates Gmail-Testkonto erst für die jeweiligen Integrationsprüfungen einrichten.

| Variable | Wirkung |
| --- | --- |
| `HOM_POST_HUMAN_REVIEW=1` | Schaltet Prüfstapel, KI-Aufgaben und Dokumentregeln frei. Standardmäßig ist der Modus aus. |
| `HOM_POST_REVIEW_IDS=12,34` | Beschränkt den neuen Ablauf auf die angegebenen Paperless-IDs. Ein leerer Wert verwendet den neuen Ablauf für alle freigegebenen Dokumente. Historische Analysen werden dabei nicht pauschal in den Prüfstapel übernommen. Eine gezielte erneute Prüfung kann sie in den Stapel aufnehmen. |
| `HOM_POST_REVIEW_AUTO_PAY=1` | Erlaubt auch im neuen Ablauf die bisherige automatische Anlage eindeutig belegter Zahlungsaufgaben. Standardmäßig wird eine neue Zahlungsaufgabe als Vorschlag zur Auswahl angeboten. |

Die Archiventscheidung bestätigt das vorhandene Paperless-Dokument in HOM. Das zusätzliche Kontrollkästchen erlaubt die Rückschreibung gemäß den vorhandenen Paperless-Einstellungen für Titel und Rechnungsmetadaten. Rückmeldefehler erscheinen bei der Entscheidung. Im neuen Modus findet diese Rückschreibung erst nach der ausdrücklichen Archivbestätigung statt.

Für die Abnahme je ein Dokument archivieren, ohne Weiterbearbeitung abschließen und erneut prüfen. Einen bestätigten Altvorgang mit Zahlung, einen älteren laufenden Vertrag und einen Scan ohne OCR prüfen. Die Paperless-Freigabe eines Testdokuments zwischen Öffnen und Speichern entziehen. Einen Mailauftrag auswählen und für den Test die Modellverbindung unterbrechen. Nach Neustart und Wiederholung muss derselbe Auftrag bestehen bleiben. Einen bereits angelegten Gmail-Entwurf abgleichen, bearbeiten, speichern und den Versand der gespeicherten Fassung an die Testadresse bestätigen.

Aus einer gespeicherten Aufgabenkorrektur kann über „Als Regel vormerken“ ein inaktiver Entwurf erstellt werden. Jede Bearbeitung oder Änderung der Aktivierung erzeugt eine Version. Aktive Regeln werden bei der nächsten Dokumentprüfung nach Reihenfolge ausgewertet. Für dieselbe Aufgabenart gilt die erste passende Regel. Eine Änderung am aktiven Regelsatz führt bei der nächsten Prüfung zu einer neuen Analyse, falls HOM sonst ein altes Ergebnis wiederverwenden würde. Eine gezielte Nachprüfung wendet die neuen Regeln sofort auf das ausgewählte Dokument an.
