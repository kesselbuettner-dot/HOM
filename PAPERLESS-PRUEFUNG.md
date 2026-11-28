# Vollständige Dokumentenprüfung mit Fortsetzung

Lange OCR-Texte werden vollständig in Abschnitten von höchstens 6.000 Zeichen mit 800 Zeichen Überlappung geprüft. Kein Mittelteil wird ausgelassen. Die Überlappung schützt Textstellen an Abschnittsgrenzen; die Originaldatei und der OCR-Text bleiben erhalten. Abschnittsergebnisse benötigen weiterhin die Bestätigung am vollständigen Dokument, bevor daraus verbindliche Zahlungs- oder andere Aufgaben übernommen werden.

Erfolgreich geprüfte Abschnitte werden lokal in `post_analysis_parts` gespeichert. Nach einem Timeout oder Neustart werden nur fehlende Abschnitte angefragt. Der Schlüssel bindet Ergebnisse an Dokumentinhalt und Metadaten, Prüfanweisungen, Modell, Prüftag und Verfahrensversion. Änderungen verhindern die Wiederverwendung alter Ergebnisse. Nach erfolgreicher Speicherung der Dokumentenanalyse werden die temporären Teilergebnisse entfernt. Zugriffsrechte und aktuelle Dokumentversion werden weiterhin vor Übernahme geprüft.

Alle unterschiedlichen belegten Fristen aus den Abschnitten werden übernommen; die frühere Begrenzung auf 25 entfällt. Die Warteschlange zeigt den aktuellen Abschnitt und dessen Laufzeit. Gmail und Dokumente teilen sich weiterhin die lokale KI, damit keine gleichzeitigen großen Anfragen den Dienst überlasten.

Geprüft durch Regressionstests: lückenlose Rekonstruktion des vollständigen OCR-Texts, Fristen an Abschnittsgrenzen und am Ende, Fortsetzung nach Timeout, Wiederverwendung nach Workflow-Neustart sowie Verwerfen bei geändertem OCR-Text. Ein erfolgreicher Abschnitt allein gilt nicht als abgeschlossenes Dokument.

Der Metadatenabgleich bearbeitet bis zu 100 Dokumente je Stapel mit einem Zeitbudget von 30 Sekunden zwischen Dokumenten. Eine laufende Inhaltsprüfung wird vollständig abgeschlossen. Bei weiterem Rückstand folgt automatisch nach fünf Sekunden der nächste Stapel; bei Fehlern bleibt der normale Wiederholungsabstand erhalten. Die Warteschlange zeigt dauerhaft gespeicherte Zahlen für übernommene Ergebnisse und neu abgeschlossene Prüfungen.
