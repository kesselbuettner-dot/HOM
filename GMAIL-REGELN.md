# Gmail-Prüfung: Rückstand und Fortschritt

Stand: 19.12.2026

## Paketmeldungen

Ist „Posteingang aufräumen“ aktiv, legt HOM Versand- und Zustellmeldungen von Amazon, DHL, DPD, Hermes, UPS, FedEx, GLS und Deutscher Post bei jedem Lauf als gelesen unter `HOM-Paketstatus` ab, auch bei aktiven Mailregeln und auch bereits gelesene. Im Posteingang bleiben abholbereite Pakete, Verspätungen, Zustellprobleme, Retouren, Rechnungen, Antworten, Mails mit Anhang sowie markierte und wichtige Mails. Scheitert die Ablage, meldet HOM das und wendet die Mailregeln trotzdem an.

## Bekannte Absender ohne KI

HOM merkt sich je Absender, wie die KI seine Mails eingeordnet hat, Absender und Betreff nur als Prüfsumme. Nach drei übereinstimmenden Urteilen ohne ein einziges „Behalten“ ordnet HOM weitere Rundmails dieses Absenders selbst ein. Verschickt ein Absender Gemischtes, genügen zwei Urteile zum gleichen Betreff ohne Nummern. Als Starthilfe lernt HOM einmalig aus den Mails, die es nach einem KI-Urteil schon in den Papierkorb gelegt hat, hier sind zwei Urteile mehr nötig.

An die KI gehen weiterhin: neue Absender, Mails ohne Merkmal einer Rundmail, Betreffe, die nach Bestellung, Vertrag, Konto, Termin oder Zahlung klingen, und zur Kontrolle jede zehnte Mail. Urteilt die KI einmal „Behalten“, gilt der Absender nicht mehr als eindeutig. Rechnungen, Verträge, Antworten und Mails mit Anhang bleiben wie bisher schon vorher geschützt. Geänderte Erkennungshilfen löschen das Gelernte. Eine verschobene Mail, die ungelesen wieder im Posteingang liegt oder die die Vollprüfung dort findet, gilt als zurückgeholt und bleibt.

## Mailregeln

Die Prüfung bearbeitet pro Stapel bis zu 500 Nachrichten und bis zu 32 KI-Kandidaten. Bis zu vier geeignete Mails werden in einer KI-Anfrage geprüft; das gemeinsame Textbudget beträgt 16.000 Zeichen, je Mail höchstens 12.000. Jede Antwort muss eine eindeutige ID und einen Beleg aus genau dieser Mail enthalten. Unvollständige Zuordnungen brechen den Stapel ab, ohne daraus Mails zu verschieben. Rechnungen, persönliche Antworten, wichtige Markierungen, Anhänge sowie die eingestellten Code- und Paketnummer-Ausnahmen bleiben geschützt.

Ist für keine mögliche Werbe-/Newsletterkategorie eine Verschiebung erlaubt oder die Wartezeit noch nicht erreicht, entfällt die KI-Anfrage. Gutscheine und Zustellmails werden weiterhin gesondert geprüft. Die KI wird weiterhin seriell mit der Dokumentenprüfung verwendet, um das lokale Modell nicht durch Parallelaufrufe zu überlasten.

Bei aktivierter Automatik und verbleibendem Rückstand startet der nächste erfolgreiche Stapel nach fünf Sekunden. Nach Fehlern bleibt der reguläre Zwei-Minuten-Takt bestehen. KI-Fehler werden nach zehn Minuten erneut geprüft. Es wird nichts endgültig gelöscht.

Die Oberfläche zeigt das Einlesen des Posteingangs, anschließend den Anteil bereits geprüfter oder geschützter Mails, offene Mails, die Zahlen des aktuellen Stapels, den letzten gespeicherten Stand und Wartezeiten auf Dokumentenprüfungen. Der Fortschritt bezieht sich auf den jeweiligen Posteingangs-Schnappschuss und kann sich bei neuen Mails oder der täglichen Wiederprüfung verändern; es ist keine Zeitprognose.

Fortschritt wird kontobezogen in settings gespeichert. Erfolgreiche Verschiebungen werden mit Gmail-Nachrichten-ID, Kategorie und Zeitpunkt in mail_rule_moves gezählt. Der Gesamtzähler bleibt nach Neustarts und Regeländerungen erhalten und beginnt mit Einführung dieser Funktion; frühere Verschiebungen werden nicht nachträglich geschätzt. Bei einem Absturz zwischen Gmail-Verschiebung und Datenbankschreibvorgang kann der Zähler zu niedrig sein.

Validierung: Regressionstests prüfen Einzelbelege im Stapel, eindeutige Antwort-IDs, Aufbewahrung und Schutzangaben, Fortsetzung großer Rückstände, Neustartbeständigkeit der Zahlen sowie die Anzeige des Fortschritts.

Ungültige Stapelantworten werden sicher einzeln nachgeprüft. Einzelne Mails verwenden direkt das bewährte Einzelantwortformat. Live-Verbindungstest mit zwei synthetischen Mails: beide korrekt zugeordnet, Antwort in rund neun Sekunden; dies ist kein Durchsatzversprechen für lange echte Mails.

Für lange Mails bekommt die KI höchstens rund 6.000 Zeichen aus Anfang und Ende; ein Stapel ist zusätzlich auf rund 8.000 Eingabezeichen begrenzt. Die Vorprüfung wichtiger Inhalte und Schutzangaben erfolgt weiterhin über den vollständigen Mailtext. Die Begrenzung reduziert die Eingabelast der lokalen KI; lange oder unklare Mails können weiterhin eine Wiederholung erfordern.
