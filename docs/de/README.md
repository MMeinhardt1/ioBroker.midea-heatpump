![Logo](../../admin/midea-heatpump.png)

# ioBroker.midea-heatpump

**[English version](../../README.md)** · Changelog: siehe [README](../../README.md#changelog)

Adapter für Midea-Luft-Wasser-Wärmepumpen (M-Thermal-Protokoll) über Modbus – direkt per RS-485, per Modbus TCP oder als RTU-Telegramme über TCP (z. B. ESP32-Bridge mit `stream_server`).

## Unterstützte Modelle

| Modell                                                             | Status   |
| ------------------------------------------------------------------ | -------- |
| Midea MHC-V8WD2RN7 (R290, 8 kW, Monoblock, Zusatzheizung 3/6/9 kW) | getestet |

Eine automatische Modellerkennung ist über Modbus nicht möglich, das Modell wird in der Instanz-Konfiguration gewählt. Beim Start prüft der Adapter das Register „Unit capacity“ (123) und warnt, wenn es nicht zum gewählten Modell passt.

Weitere Modelle lassen sich ergänzen, siehe [DEVELOPMENT.md](../../DEVELOPMENT.md) (englisch).

## Funktionen

- **Sprechende Datenpunkte**: Temperaturen, Betrieb, Status-Bits, Einstellungen des Servicemenüs, Heizkurve. Ein Register erscheint genau einmal. Register ohne Zuordnung landen optional als Rohwert unter `Register.*`.
- **Robuste Abfrage**:
    - Messwerte (Register < 200) werden jeden Zyklus gelesen, Einstellungen (≥ 200) seltener.
    - Bleibt eine Antwort aus, wird die Anfrage wiederholt, ohne die Verbindung zu trennen. Neu verbunden wird erst nach 3 Anfragen in Folge ohne Antwort.
    - Zwischen zwei Anfragen liegt eine einstellbare Pause.
    - Vom Gerät abgelehnte Adressen („Illegal Data Address“) lernt der Adapter selbst und liest sie künftig nicht mehr (`info.invalidAddresses`).
- **Statistik** (bleibt bei einem Neustart erhalten):
    - Stromverbrauch je Betriebsart (Heizen/Warmwasser/Standby) aus einem geeichten Stromzähler
    - Wärme je Betriebsart aus einem Wärmemengenzähler, aufgeteilt nach Leistung bzw. Laufzeit
    - COP je Tag und Betriebsart
    - Tageswerte der internen Gerätezähler, getrennt unter `Tageswerte.WP intern`
    - Verdichterstarts und -laufzeit je Tag und Betriebsart, mittlere Laufzeit je Start
    - Heizstab: aktuelle Leistung, geschätzter Strom und Laufzeit je Tag
    - Desinfektionserkennung (die WP meldet nicht, ob eine Desinfektion läuft)
    - Soll-Vorlauf aus Heizkurve oder festem Sollwert, Spreizung Vorlauf/Rücklauf
- **Schnellabfrage des Wärmemengenzählers** (optional): Ein boolescher Datenpunkt wird gesetzt, solange die WP heizt oder Warmwasser macht, plus Nachlauf.
- **Schreiben** (nur wenn in der Konfiguration erlaubt):
    - Warmwasser-Soll
    - fester Soll-Vorlauf Zone 1 (Grenzen aus Reg. 203/204)
    - Warmwasser erzwingen
    - Warmwasser ein/aus
    - Zone 1 ein/aus
    - Heizkurve
    - Leisemodus und Leisemodus-Stufe
    - ECO-Modus
    - Klimakurve Zone 1
    - eigene Heizkurve (T1SetH1/2, T4H1/2)

    Werte außerhalb der Grenzen werden abgelehnt. Bitfelder werden frisch gelesen, ein Bit geändert und zurückgeschrieben. Nach jedem Schreiben wird das Register zurückgelesen und der Datenpunkt bestätigt.

## Kältekreis (`Kaeltekreis.*`)

Bei Modellen mit bekanntem Kältemittel (MHC-V8WD2RN7: R290) berechnet der Adapter aus den Drücken und Temperaturen
der Wärmepumpe den Zustand des Kältekreises, mit Stoffdaten aus CoolProp. Die Werte entstehen erst, wenn der
Verdichter 10 Minuten ohne Abtauen läuft, gemittelt über die letzten 5 Minuten (die Wärmepumpe liefert ganze Grad).
`Kaeltekreis.Gueltig` zeigt, ob die Werte aktuell sind.

| Datenpunkt                                    | Bedeutung                                                | Grundlage                                            |
| --------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------- |
| `T_Verfluessigung`, `T_Verdampfung`           | Verflüssigungs- und Verdampfungstemperatur               | Hoch- und Niederdruck                                |
| `Ueberhitzung`                                | Überhitzung am Verdichtereintritt                        | Th minus Verdampfungstemperatur                      |
| `Unterkuehlung`                               | Unterkühlung nach dem Verflüssiger                       | Verflüssigungstemperatur minus T2                    |
| `Heissgas_Ueberhitzung`                       | Heißgas-Überhitzung                                      | Tp minus Verflüssigungstemperatur                    |
| `Abstand_Verfluessiger`, `Abstand_Verdampfer` | Temperaturabstand der Wärmetauscher                      | Verflüssigung minus Vorlauf, Außen minus Verdampfung |
| `COP_geschaetzt`, `h1` bis `h4`               | Kreisprozess-COP und Enthalpien für das log-p-h-Diagramm | **Schätzung** mit Verdichter-Gütegrad 0,75           |
| `Guetegrad_Tp`                                | Verdichter-Gütegrad aus Tp                               | nur ab 45 Hz und zwischen 0,4 und 0,95               |

Der Heißgasfühler Tp sitzt außen am Rohr und zeigt bei Teillast zu wenig. Deshalb werden der Kreisprozess-COP und
h2 mit einem festen Gütegrad geschätzt statt aus Tp. Der Kreisprozess-COP betrifft nur das Kältemittel: Verluste
von Verdichtermotor und Inverter, Abtauen, Ventilator und Pumpen fehlen, der gemessene COP ist deshalb niedriger.
Über Wochen beobachtet deutet steigende Überhitzung bei sinkender Unterkühlung auf Kältemittelverlust hin, ein
wachsender Abstand am Verdampfer auf ein verschmutztes oder vereistes Außenregister.

## Konfiguration (Beispiel ESP-Bridge)

| Einstellung             | Wert                                               |
| ----------------------- | -------------------------------------------------- |
| Verbindungsart          | RTU über TCP                                       |
| IP / Port               | IP der Bridge, Port des stream_server (z. B. 5021) |
| Geräteadresse           | 1                                                  |
| Abfrageintervall        | 10 s                                               |
| Einstellungs-Intervall  | 300 s                                              |
| Antwort-Timeout         | 3000 ms                                            |
| Pause zwischen Anfragen | 250 ms                                             |
| Wiederholungen          | 1                                                  |
| Maximale Adresslücke    | 0                                                  |

Hinweis: Der stream_server nimmt pro Port in der Regel nur einen Client sinnvoll an. Der Modbus-Adapter darf dann nicht gleichzeitig auf denselben Port zugreifen.

## Umzug vom Node-RED-Flow

Das Skript `tools/migrate-from-flow.js` (ioBroker-JavaScript) überträgt die heutigen Tageswerte und die InfluxDB-Einstellungen mit denselben Aliasen von `0_userdata.0.Wärmepumpe.*` auf die Datenpunkte des Adapters. Grafana läuft dadurch unverändert weiter. Zuerst einmal mit `DRY_RUN = true` ausführen.

## Fehlersuche

Mit der Logstufe **debug** der Instanz siehst du:

- jede Modbus-Anfrage mit Antwortzeit (`FC03 104+16: ok in 87 ms`), ausgebliebene Antworten und Wiederholungen,
- eine Zusammenfassung je Abfragezyklus (`Cycle: 22/22 blocks ok, 5 values changed, 1450 ms, slowest answer 120 ms`),
- mit der Option _Rohwerte der Register ins Log schreiben_ zusätzlich jeden empfangenen Block als Rohzahlen.

Die Datenpunkte unter `info.*` (Anfragen, Timeouts, Wiederholungen, Zyklusdauer, längste Antwortzeit) gibt es immer.

## Installation

```bash
iob url https://github.com/MMeinhardt1/ioBroker.midea-heatpump
```

Danach in ioBroker Admin unter Adapter eine Instanz hinzufügen. Der Adapter ist noch nicht im offiziellen ioBroker-Repository gelistet.

## Lizenz

MIT, siehe [README](../../README.md#license).
