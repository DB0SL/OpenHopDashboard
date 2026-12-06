# MeshCore-Repeater-Monitor

Das Read-only-Dashboard läuft als statische Website unter Apache. Ein Python-Dienst ruft openHop alle zehn Sekunden ab und stellt ausgewählte Kennzahlen als JSON bereit. Unter `data/` liegen der aktuelle Stand und der Verlauf. Die SQLite-Historie liegt separat unter `/var/lib/openhop-userdashboard`.

## Installation auf der openHop-VM

Die folgenden Befehle gelten für Debian oder Ubuntu mit Apache. Führe sie aus dem Stammverzeichnis dieses Projekts aus. Voraussetzungen sind Python 3.9 oder neuer und ein freier Port 80 beziehungsweise ein Apache, der diesen Port bereits bedient.

### 1. Dateien kopieren

```sh
sudo adduser --system --group --no-create-home openhop-dashboard
sudo install -d -m 0755 /var/www/openhop-userdashboard /opt/openhop-userdashboard
sudo install -d -o openhop-dashboard -g openhop-dashboard -m 0755 /var/www/openhop-userdashboard/data
sudo install -m 0644 www/index.html www/style.css www/dashboard.js www/repeater-map.js /var/www/openhop-userdashboard/
sudo cp -r www/vendor /var/www/openhop-userdashboard/
sudo install -m 0644 collector.py /opt/openhop-userdashboard/
sudo install -m 0644 deploy/openhop-userdashboard.conf /etc/apache2/sites-available/
sudo install -m 0644 deploy/openhop-userdashboard.service /etc/systemd/system/
```

Der Apache-VirtualHost bedient `openhop.db0sl.de` per HTTP auf Port 80. OPNsense nimmt den öffentlichen HTTPS-Zugriff entgegen und leitet ihn per HTTP an Apache weiter.

### 2. Den Datensammler konfigurieren und starten

Diese Befehle legen bei der ersten Einrichtung die Konfigurationsdatei an. Trage mit `sudoedit` einen gültigen openHop-API-Schlüssel ein. Bei einer Aktualisierung kannst du die vorhandene Konfigurationsdatei weiterverwenden.

```sh
sudo install -m 0600 deploy/collector.env.example /etc/openhop-userdashboard.env
sudoedit /etc/openhop-userdashboard.env
```

Setze `OPENHOP_API_KEY` auf den Schlüssel. Die voreingestellte URL spricht openHop über Loopback an. Falls openHop nur an der LAN-IP lauscht, setze `OPENHOP_STATS_URL=http://192.168.144.124:8000/api/stats`. Die Konfigurationsdatei liegt außerhalb des Apache-Dokumentenverzeichnisses.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now openhop-userdashboard.service
sudo systemctl status openhop-userdashboard.service
```

Der laufende Dienst erzeugt nach dem ersten erfolgreichen Abruf `live.json` und `history.json`. Das Diagramm zeigt Empfang und Weiterleitung aus Zählerdifferenzen. Nach einem Neustart von openHop und bei fehlenden Intervallen entstehen Lücken. Die 15-Minuten-Ansicht zeigt Zehn-Sekunden-Intervalle, die Stundenansicht Minutenintervalle und die Tagesansicht Fünf-Minuten-Intervalle. Zeitangaben verwenden die Zeitzone des Browsers.

### 3. Dashboard als Standardseite auf Port 80 aktivieren

Das Dashboard soll auf dieser VM der einzige aktive VirtualHost auf Port 80 sein. Dadurch liefert Apache die Seite bei jedem Hostnamen aus, auch bei Aufrufen über die LAN-IP. Aktiviere die Dashboard-Site und deaktiviere die Debian-Standardseite.

```sh
sudo a2ensite openhop-userdashboard
sudo a2dissite 000-default
sudo apache2ctl configtest && sudo systemctl reload apache2
sudo apache2ctl -S
curl -fsS -H 'Host: test.invalid' http://127.0.0.1/ | grep '<title>'
```

Der letzte Befehl soll `MeshCore · Repeater-Monitor` ausgeben. Falls `apache2ctl -S` weitere Sites auf Port 80 anzeigt, prüfe, ob sie auf dieser VM noch gebraucht werden. Für die Auslieferung des Dashboards bei sämtlichen Hostnamen soll der Dashboard-VirtualHost dort allein aktiv sein.

Das Dashboard erreichst du unter [https://openhop.db0sl.de/](https://openhop.db0sl.de/). Falls der Datensammler Daten vermisst, zeigt das Journal die Fehlerklasse beziehungsweise den HTTP-Status.

```sh
sudo journalctl -u openhop-userdashboard.service -n 40 --no-pager
```

## Vorhandene Installation aktualisieren

Führe auf der openHop-VM aus dem Projektverzeichnis das Update-Script aus.

```sh
sudo ./update.sh
```

Das Script installiert die statischen Dateien aus `www/`, den Datensammler und die mitgelieferten Apache- und systemd-Konfigurationen. Für geänderte Konfigurationsdateien legt es jeweils eine Sicherung mit dem Suffix `.previous` an. Es prüft die Apache-Konfiguration, startet den Datensammler neu und lädt Apache. Die API-Zugangsdaten stehen weiterhin unter `/etc/openhop-userdashboard.env`. Die erzeugten JSON-Dateien und die SQLite-Historie bleiben erhalten.

Falls Apache noch die Debian-Standardseite ausliefert, führe [Schritt 3](#3-dashboard-als-standardseite-auf-port-80-aktivieren) aus. Dort wird die Dashboard-Site für alle Hostnamen auf Port 80 aktiviert.

Lade [das Dashboard](https://openhop.db0sl.de/) im Browser neu, sobald der Dienst wieder Daten liefert.

## Welche Daten das Dashboard ausliefert

Die Startseite zeigt Funkstatus, Paketverlauf, lokales TX-Sendebudget, die CRC-Fehlerrate und die direkt gehörten Repeater mit ihren zuletzt direkt gemessenen RSSI- und SNR-Werten. Die Luftlinie wird aus dem Repeater-Standort und den über openHop bekannten Gegenstellen-Koordinaten berechnet. Bei fehlenden Koordinaten steht in der Spalte ein Strich. Die JSON-Datei enthält den Entfernungswert in Kilometern. Die CRC-Fehlerrate setzt die CRC-Fehler ins Verhältnis zur Summe aus empfangenen Paketen und CRC-Fehlern. „Zuletzt direkt“ zeigt das Alter der jüngsten direkt empfangenen Knotenankündigung je Repeater. Beim Dienststart wertet der Datensammler dafür bis zu 2.000 Adverts aus den letzten 24 Stunden der openHop-Pakethistorie aus. Danach hält er die Zeitstempel anhand neuer Direktkontakte in SQLite aktuell. Die Anzeige zeigt einen Strich, solange kein direkter Zeitstempel vorliegt. Unter „Knoten gesehen“ steht die Aufteilung nach Typ für die letzte Stunde. Das Aktivitätsdiagramm summiert die vollständig erfassten Intervalle des ausgewählten Zeitraums und kennzeichnet Lücken. Die Kachel „Letzte Advertisements“ zeigt bis zu zwölf empfangene MeshCore-Advertisements mit letzter beobachteter Empfangszeit, Knotenname, Knotentyp und dem kürzesten beobachteten Empfangsweg. Bei mehrfach empfangenen Advertisements steht der erste Empfang hinter der Zeitangabe als Zusatzinformation. Ein Klick auf einen Knotennamen mit Koordinaten öffnet dieselbe Karte und hebt den Knoten hervor. Der Datensammler speichert das Journal in der vorhandenen SQLite-Datei. Mehrfach empfangene Kopien eines Adverts werden zusammengefasst. Das Journal bleibt erhalten, wenn openHop alte Pakete aus seinem Puffer entfernt oder der Datensammler neu startet. Der Abrufstatus wechselt nach 35 Sekunden ohne frische Messung auf „Daten veraltet“.

## Repeater-Karte

Der Button „Karte“ öffnet eine OpenStreetMap-Ansicht mit den direkt gehörten Repeatern und dem eigenen Standort. Rote Ringe markieren 100, 150 und 200 km Entfernung vom eigenen Repeater. Beim Öffnen und bei Änderungen der verfügbaren Standorte umfasst der Kartenausschnitt alle eingetragenen Punkte und die Entfernungsringe. Die Positionen stammen aus openHop und werden für `live.json` auf höchstens vier Nachkommastellen gerundet. Die Tabelle zeigt auch direkt gehörte Repeater ohne gemeldeten Standort.

Die Kartenbibliothek Leaflet 1.9.4 wird lokal ausgeliefert. Der Browser lädt die Hintergrundkarte während der Benutzung direkt von `https://tile.openstreetmap.org`. Bei der Einbindung in eine Seite mit Content Security Policy muss der Browser diese Adresse für Bilder verwenden dürfen. Die Attribution ist in der Karte sichtbar.
