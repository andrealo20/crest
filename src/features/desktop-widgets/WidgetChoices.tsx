import { useMemo, useState } from "react";
import { t } from "../../i18n";
import { navigate } from "../../notch/nav";
import { wallpapers } from "../../platform/services";
import { Button, Group, Row, Segmented, Select, Slider, Switch } from "../../ui/controls";
import { FolderOpen } from "../../ui/iconset";
import { allZones, cityName } from "../clocks/zones";
import { PlaceSearch } from "../weather/WeatherView";
import { folderIconSize, type WidgetId, type WidgetOptions } from "./store";

type Choices = { options: WidgetOptions; patch: (patch: Partial<WidgetOptions>) => void };

function ClockOptions({ options, patch }: Choices) {
  const zones = useMemo(() => allZones().map((value) => ({ value, label: cityName(value) }))
    .sort((a, b) => a.label.localeCompare(b.label)), []);
  return (
    <Group>
      <Row icon="schedule" label={t("Stil")}>
        <Segmented id="desktop-clock" label={t("Stil")} value={options.clockStyle} onChange={(clockStyle) => patch({ clockStyle })}
          options={[
            { value: "analog", label: t("Analog") }, { value: "digital", label: t("Digital") },
            { value: "flip", label: t("Klappzahlen") },
          ]} />
      </Row>
      <Row icon="public" label={t("Zeitzone")}>
        <Select width="w-44" value={options.zone} options={[{ value: "", label: t("Lokal") }, ...zones]}
          onChange={(zone) => patch({ zone })} />
      </Row>
    </Group>
  );
}

function WeatherOptions({ options, patch }: Choices) {
  const [searching, setSearching] = useState(false);
  return (
    <Group>
      <Row label={t("Stadt")} icon="location_on" hint={options.weather?.name || t("Wie in der Notch")}>
        <div className="flex gap-1.5">
          {options.weather && <Button onClick={() => { setSearching(false); patch({ weather: null }); }}>{t("Zurücksetzen")}</Button>}
          <Button onClick={() => setSearching(true)}>{t("Auswählen")}</Button>
        </div>
      </Row>
      {searching && (
        <div className="p-2">
          <PlaceSearch compact canCancel onDone={() => setSearching(false)}
            onPick={({ name, lat, lon }) => patch({ weather: { name, lat, lon } })} />
        </div>
      )}
    </Group>
  );
}

function PhotoOptions({ options, patch }: Choices) {
  const [failed, setFailed] = useState(false);
  const select = async () => {
    setFailed(false);
    try {
      const folder = await wallpapers.folder();
      if (folder) patch({ folder });
    } catch {
      setFailed(true);
    }
  };
  return (
    <Group>
      <Row icon="folder" label={t("Fotoquelle")}
        hint={options.folder || t("Hintergrundbildquelle verwenden")}>
        <div className="flex gap-1.5">
          {options.folder && <Button onClick={() => patch({ folder: "" })}>{t("Zurücksetzen")}</Button>}
          <Button icon={FolderOpen} onClick={() => void select()}>{t("Auswählen")}</Button>
        </div>
      </Row>
      {failed && <p role="status" className="px-3 py-2 text-caption text-red">{t("Das hat nicht geklappt, bitte noch einmal versuchen")}</p>}
      <Row icon="repeat" label={t("Diashow-Intervall")}>
        <Select width="w-32" value={String(options.interval)}
          options={[0, 10, 30, 60, 300, 900, 3600].map((seconds) => ({
            value: String(seconds), label: seconds > 0 ? (seconds < 60 ? seconds + " s" : seconds / 60 + " min") : t("Aus"),
          }))} onChange={(interval) => patch({ interval: Number(interval) })} />
      </Row>
    </Group>
  );
}

function FolderOptions({ options, patch }: Choices) {
  const { pixels, limit } = folderIconSize(options);
  const names = t("Symbolnamen anzeigen");
  const collapsed = t("Sammelordner einklappen");
  return (
    <Group>
      <Row icon="category" label={t("Sortieren nach")}>
        <Select width="w-36" value={options.sort} onChange={(sort) => patch({ sort })}
          options={[
            { value: "manual", label: t("Manuell") }, { value: "name", label: t("Name") },
            { value: "modified", label: t("Änderungsdatum") },
            { value: "created", label: t("Erstellungsdatum") },
          ]} />
      </Row>
      <Row label={t("Symbolgröße")} icon="grid_view">
        <div className="flex w-52 items-center gap-2">
          <Slider label={t("Symbolgröße")} value={pixels} min={24} max={limit} step={2} onChange={(iconSize) => patch({ iconSize })} />
          <span className="tabular w-10 text-end text-caption text-label-2">{pixels} px</span>
        </div>
      </Row>
      <Row icon="label" label={names}>
        <Switch label={names} checked={options.showNames} onChange={(showNames) => patch({ showNames })} />
      </Row>
      <Row icon="layers" label={collapsed}>
        <Switch label={collapsed} checked={options.collapsed} onChange={(value) => patch({ collapsed: value })} />
      </Row>
    </Group>
  );
}

export function WidgetChoices({ kind, options, patch }: Choices & { kind: WidgetId }) {
  switch (kind) {
    case "folder": return <FolderOptions options={options} patch={patch} />;
    case "clock": return <ClockOptions options={options} patch={patch} />;
    case "weather": return <WeatherOptions options={options} patch={patch} />;
    case "photos": return <PhotoOptions options={options} patch={patch} />;
    case "calendar": return (
      <Group>
        <Row icon="calendar_month" label={t("Kalenderkonten")}>
          <Button onClick={() => navigate("settings", "calendar")}>{t("Einstellungen")}</Button>
        </Row>
      </Group>
    );
    case "reminders": return (
      <Group>
        <Row icon="check_circle" label={t("To-Dos")}>
          <Button onClick={() => navigate("todos")}>{t("Aufgaben öffnen")}</Button>
        </Row>
      </Group>
    );
    case "music": return (
      <Group>
        <Row icon="lyrics" label={t("Songtext")}>
          <Switch checked={options.lyrics} onChange={(lyrics) => patch({ lyrics })} label={t("Songtext")} />
        </Row>
      </Group>
    );
    case "notes": return (
      <Group>
        <Row icon="palette" label={t("Farbe")}>
          <Select width="w-36" value={options.noteColor} onChange={(noteColor) => patch({ noteColor })}
            options={[
              { value: "glass", label: t("Glas") }, { value: "yellow", label: t("Gelb") },
              { value: "green", label: t("Grün") }, { value: "blue", label: t("Blau") }, { value: "pink", label: t("Rosa") },
            ]} />
        </Row>
        <Row icon="format_size" label={t("Schriftgröße")}>
          <div className="flex w-52 items-center gap-2">
            <Slider label={t("Schriftgröße")} value={options.noteSize} min={11} max={24} onChange={(noteSize) => patch({ noteSize })} />
            <span className="tabular w-10 text-end text-caption text-label-2">{options.noteSize} px</span>
          </div>
        </Row>
      </Group>
    );
    case "system": return (
      <Group title={t("Messwerte")}>
        {([
          ["cpu", "memory", "CPU"], ["ram", "storage", t("Speicher")], ["gpu", "developer_board", "GPU"],
          ["disk", "dns", t("Datenträger")], ["battery", "battery_full", t("Akku")], ["network", "wifi", t("Netzwerk")],
        ] as const).map(([id, icon, label]) => {
          const checked = options.metrics.includes(id);
          return (
            <Row key={id} icon={icon} label={label}>
              <fieldset className="flex disabled:opacity-40" disabled={checked && options.metrics.length === 1}>
                <Switch checked={checked} label={label} onChange={(enabled) => patch({
                  metrics: enabled ? [...options.metrics, id] : options.metrics.filter((key) => key !== id),
                })} />
              </fieldset>
            </Row>
          );
        })}
      </Group>
    );
    case "ssh": return null; // Shared profile editor underneath the per-widget controls.
  }
}
