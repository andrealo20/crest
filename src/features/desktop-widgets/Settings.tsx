import { useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { content, springs } from "../../design/motion";
import { t } from "../../i18n";
import { createStore } from "../../lib/store";
import { monitors as screens } from "../../notch/monitor";
import { isNative, noWinApis } from "../../platform/native";
import { Button, Group, Row, Segmented, Select, Slider, Switch, TextField } from "../../ui/controls";
import { CaretLeft, GearSix, Plus, Trash } from "../../ui/iconset";
import type { RowSymbol } from "../../ui/materialNames";
import { RemoveWidgetButton } from "./RemoveWidgetButton";
import { DesktopSshSettings } from "./ssh";
import {
  WIDGET_IDS, activeIds, addWidget, applyLayout, deleteLayout, desktopPrefs, desktopWidgets,
  kindOf, layouts, moveWidgetToMonitor, optionsFor, patchDesktop, patchWidget, saveLayout,
  setWidgetEnabled, widgetDimensions, widgetIdOf, widgetOptions, widgetPositions, widgetSizes, type WidgetId, type WidgetOptions,
} from "./store";
import { WidgetChoices } from "./WidgetChoices";
import { WidgetSample } from "./WidgetSample";

export const desktopShown = isNative && !noWinApis;
export const selectedDesktopWidget = createStore<string | null>(null);

/** Each instance can bring the existing settings window to its own controls. */
export function desktopLink(section: string) {
  if (!section.startsWith("desktop-")) return null;
  return widgetIdOf("desktop-widget-" + section.slice("desktop-".length)) ?? null;
}

function labels(): Record<WidgetId, string> {
  return {
    folder: t("Desktop-Sammelordner"),
    clock: t("Uhr"), calendar: t("Kalender"), weather: t("Wetter"),
    music: t("Musik"), system: t("Systemmonitor"), notes: t("Notizen"),
    photos: t("Fotos"), reminders: t("Erinnerungen"), ssh: "SSH",
  };
}

function instanceName(id: string, ids: string[], opts: WidgetOptions) {
  if (opts.title.trim()) return opts.title;
  const kind = kindOf(id);
  const name = labels()[kind];
  const same = ids.filter((key) => kindOf(key) === kind);
  const number = same.indexOf(id) + 1;
  return same.length > 1 && number ? `${name} ${number}` : name;
}

type Filter = "all" | "on" | "off";

export function DesktopWidgetsSettings({ indexing }: { indexing: boolean }) {
  const selected = selectedDesktopWidget.use();
  const panel = useRef<HTMLElement>(null);
  // Opening a widget near the bottom of the gallery should still reveal its header.
  useLayoutEffect(() => {
    if (panel.current?.parentElement) panel.current.parentElement.scrollTop = 0;
  }, [selected]);
  const [filter, setFilter] = useState<Filter>("all");
  const enabled = desktopWidgets.use();
  const options = widgetOptions.use();
  const active = activeIds(enabled);
  const names = labels();
  // Search indexes the whole catalogue, even while the visible gallery is filtered.
  if (indexing) return (
    <>
      <section id="settings-desktop-widgets">
        <h3>{t("Desktop-Widgets")}</h3>
        {WIDGET_IDS.map((kind) => <div key={kind} data-row><span data-row-label>{names[kind]}</span></div>)}
      </section>
      <DesktopSshSettings />
    </>
  );

  // Preserve each saved instance, and include types the user has never added.
  const inactive = Object.keys(enabled).filter((id) => enabled[id] === false && widgetIdOf("desktop-widget-" + id));
  const notAdded = WIDGET_IDS.flatMap((kind) => {
    const saved = inactive.filter((id) => kindOf(id) === kind);
    if (saved.length) return saved;
    return active.some((id) => kindOf(id) === kind) ? [] : [kind];
  });
  const catalog = WIDGET_IDS.map((kind) => active.find((id) => kindOf(id) === kind)
    ?? inactive.find((id) => kindOf(id) === kind) ?? kind);
  const ids = filter === "all" ? catalog : filter === "on" ? active : notAdded;
  const open = (id: string | null) => selectedDesktopWidget.set(id);
  const add = (id: string, opts?: WidgetOptions) => {
    if (enabled[id] === false) setWidgetEnabled(id, true);
    else id = addWidget(kindOf(id), opts);
    setFilter("on");
    open(id);
  };
  return (
    <AnimatePresence initial={false} mode="popLayout">
      <motion.section key={selected ?? "gallery"} ref={panel} className="flex min-w-0 flex-col gap-3"
        id="settings-desktop-widgets"
        initial={{ opacity: 0 }} animate={{ opacity: 1, transition: content.enter }}
        exit={{ opacity: 0, transition: content.exit }}>
        {selected ? (
          <WidgetEditor id={selected} enabled={enabled[selected]} options={optionsFor(selected, options)}
            onAdd={add} back={() => open(null)} />
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="px-1 text-body font-semibold text-label">{t("Desktop-Widgets")}</h3>
              <Segmented<Filter> id="desktop-gallery" label={t("Desktop-Widgets")} value={filter} onChange={setFilter}
                options={[
                  { value: "all", label: t("Widget-Galerie") },
                  { value: "on", label: t("Auf dem Desktop") + " " + active.length },
                  { value: "off", label: t("Nicht hinzugefügt") + " " + notAdded.length },
                ]} />
            </div>
            {ids.length === 0 ? (
              <div className="grid justify-items-center gap-3 py-10 text-body text-label-3">
                {filter === "off" ? t("Alle Widgets hinzugefügt") : t("Keine Widgets auf dem Desktop")}
                <Button icon={Plus} onClick={() => setFilter("all")}>{t("Galerie durchsuchen")}</Button>
              </div>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,174px),1fr))] gap-2.5">
                {ids.map((id) => {
                  const kind = kindOf(id);
                  const opts = optionsFor(id, options);
                  const label = filter === "all" ? names[kind] : instanceName(id, ids, opts);
                  const count = active.filter((key) => kindOf(key) === kind).length;
                  const action = filter === "on" ? t("Einstellungen") : t("Hinzufügen");
                  const Act = filter === "on" ? GearSix : Plus;
                  return (
                    <motion.div key={id} data-row layout="position" transition={springs.snappy}
                      className="relative min-w-0 overflow-hidden rounded-[14px] bg-fill-1 p-2 transition-colors duration-150 hover:bg-fill-2 material:rounded-[22px] contours:bg-elevated">
                      <WidgetSample kind={kind} options={opts} />
                      <button type="button" className="mt-2 flex w-full items-center gap-1.5 ps-1 pe-8 pb-1 text-start after:absolute after:inset-0" onClick={() => open(id)}>
                        <span data-row-label className="truncate text-body font-medium text-label">{label}</span>
                        {filter === "all" && count > 0 && (
                          <span className="shrink-0 text-caption text-label-3">{count === 1 ? t("Hinzugefügt") : "×" + count}</span>
                        )}
                      </button>
                      <button type="button" title={action} aria-label={action + " · " + label}
                        className="group pressable absolute end-1 bottom-1 grid size-8 place-items-center rounded-full text-label-2 hover:text-label"
                        onClick={() => filter === "on" ? open(id) : add(id)}>
                        <span className="grid size-6 place-items-center rounded-full bg-fill-2 group-hover:bg-fill-3 material:bg-secondary-container material:text-on-secondary-container">
                          <Act size={14} weight="bold" />
                        </span>
                      </button>
                    </motion.div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </motion.section>
    </AnimatePresence>
  );
}

function WidgetEditor({ id, enabled, options, onAdd, back }: {
  id: string; enabled: boolean | undefined; options: WidgetOptions;
  onAdd: (id: string, opts: WidgetOptions) => void; back: () => void;
}) {
  const kind = kindOf(id);
  const name = labels()[kind];
  const sizes = widgetSizes[kind];
  const sizeLabels = { s: t("Klein"), m: t("Mittel"), l: t("Groß") };
  const [draft, setDraft] = useState(options);
  const opts = enabled === undefined ? draft : options;
  const patch = (data: Partial<WidgetOptions>) => {
    if (enabled === undefined) setDraft((old) => ({ ...old, ...data }));
    else patchWidget(id, data);
  };
  const remove = () => {
    setWidgetEnabled(id, false);
    back();
  };
  const addLabel = t("Zum Desktop hinzufügen");
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <button className="pressable flex items-center gap-1 rounded-full px-2 py-1 text-footnote text-label-2 hover:bg-fill-1" onClick={back}>
          <CaretLeft size={13} weight="bold" className="rtl:-scale-x-100" />{t("Widget-Galerie")}
        </button>
        <h3 className="grow text-body font-semibold text-label">{name}</h3>
        {enabled ? (
          <RemoveWidgetButton key={id} folder={kind === "folder"} remove={remove}
            className="pressable flex h-8 items-center gap-1 rounded-full bg-fill-1 px-3 text-footnote text-red hover:bg-fill-2">
            <Trash size={13} />{kind === "folder" ? t("Sammelordner auflösen") : t("Widget entfernen")}
          </RemoveWidgetButton>
        ) : (
          <Button primary icon={Plus} onClick={() => onAdd(id, opts)}>{addLabel}</Button>
        )}
      </div>
      <WidgetSample kind={kind} options={opts} large />
      <Group>
        {sizes.length > 1 && <Row label={t("Größe")} icon="aspect_ratio"
          hint={widgetDimensions(kind, opts.size).label}>
          <Segmented id="desktop-size" label={t("Größe")} value={opts.size} onChange={(size) => patch({ size, collapsed: false })}
            options={sizes.map((value) => ({ value, label: sizeLabels[value] }))} />
        </Row>}
        <Row label={t("Name")} icon="label">
          <TextField value={opts.title} placeholder={name} onChange={(value) => patch({ title: value.slice(0, 64) })} />
        </Row>
        <Toggle icon="lock" label={t("Position sperren")} value={opts.locked} set={(locked) => patch({ locked })} />
      </Group>
      <WidgetChoices kind={kind} options={opts} patch={patch} />
      {kind === "ssh" && <DesktopSshSettings />}
    </>
  );
}

function Toggle({ icon, label, hint, value, set }: {
  icon: RowSymbol; label: string; hint?: string; value: boolean; set: (v: boolean) => void;
}) {
  return (
    <Row icon={icon} label={label} hint={hint}>
      <Switch checked={value} onChange={set} label={label} />
    </Row>
  );
}

export function DesktopAppearance() {
  const prefs = desktopPrefs.use();
  const themeLabel = t("Farbmodus");
  return (
    <Group id="settings-desktop-look" title={t("Flüssigglas")}>
      <Toggle icon="blur_circular" label={t("Live-Desktop-Hintergrund")}
        hint={t("Desktop-Symbole und animierte Hintergründe live übernehmen")}
        value={prefs.live} set={(live) => patchDesktop({ live })} />
      <Row label={themeLabel} icon="dark_mode">
        <Segmented id="desktop-theme" label={themeLabel} value={prefs.theme} onChange={(theme) => patchDesktop({ theme })}
          options={[
            { value: "auto", label: t("Systemeinstellung verwenden") },
            { value: "light", label: t("Hell") }, { value: "dark", label: t("Dunkel") },
          ]} />
      </Row>
      {([
        ["opacity", "opacity", t("Deckkraft"), 100, "%"],
        ["blur", "blur_on", t("Hintergrundunschärfe"), 30, " px"],
        ["highlight", "flare", t("Kantenlicht"), 100, "%"],
      ] as const).map(([key, icon, label, max, unit]) => (
        <Row key={key} label={label} icon={icon}>
          <div className="flex w-52 items-center gap-2">
            <Slider value={prefs[key]} min={0} max={max} label={label} valueText={prefs[key] + unit}
              onChange={(value) => patchDesktop({ [key]: value })} />
            <span className="tabular w-10 text-end text-caption text-label-2">{prefs[key]}{unit}</span>
          </div>
        </Row>
      ))}
      <Toggle icon="contrast" label={t("Automatisch abblenden")}
        hint={t("Farbsättigung verringern, wenn ein anderes Fenster aktiv ist")}
        value={prefs.fade} set={(fade) => patchDesktop({ fade })} />
    </Group>
  );
}

function Placement() {
  const enabled = desktopWidgets.use();
  const options = widgetOptions.use();
  const positions = widgetPositions.use();
  const monitors = screens.use();
  const ids = activeIds(enabled);
  if (monitors.length < 2 || ids.length === 0) return null;
  const choices = monitors.map((m, i) => ({ value: m.name, label: `${i + 1} · ${m.width} × ${m.height}` }));
  const primary = monitors.find((m) => m.primary)?.name ?? monitors[0].name;
  return (
    <Group title={t("Bildschirme")}>
      {ids.map((id) => (
        <Row key={id} icon="desktop_windows" label={instanceName(id, ids, optionsFor(id, options))}>
          <Select width="w-44" options={choices} onChange={(monitor) => moveWidgetToMonitor(id, monitor)}
            value={monitors.find((m) => m.name === positions[id]?.monitor)?.name ?? primary} />
        </Row>
      ))}
    </Group>
  );
}

export function DesktopLayout({ indexing }: { indexing: boolean }) {
  const prefs = desktopPrefs.use();
  const saved = layouts.use();
  const enabled = desktopWidgets.use();
  const [name, setName] = useState("");
  const [confirm, setConfirm] = useState("");
  const key = name.trim();
  const canSave = key !== "" && activeIds(enabled).length > 0 && !saved.some((item) => item.name === key);
  const save = () => {
    if (!canSave) return;
    saveLayout(key);
    setName("");
  };
  return (
    <>
      <Group id="settings-desktop-layout" title={t("Anordnung")}>
        <Toggle icon="grid_view" label={t("Am Raster ausrichten")}
          value={prefs.snap} set={(snap) => patchDesktop({ snap })} />
        <Toggle icon="lock" label={t("Alle Widgets sperren")}
          value={prefs.locked} set={(locked) => patchDesktop({ locked })} />
      </Group>
      {!indexing && <Placement />}
      <Group title={t("Gespeicherte Layouts")}>
        <Row icon="layers" label={t("Layout speichern")}
          hint={t("Positionen, Größen und Sperren der aktiven Widgets speichern")}>
          <div className="flex items-center gap-1.5">
            <TextField width="w-32" placeholder={t("Name")} value={name} onChange={(v) => setName(v.slice(0, 40))}
              onSubmit={save} invalid={key !== "" && saved.some((item) => item.name === key)} />
            <Button disabled={!canSave} onClick={save}>{t("Sichern")}</Button>
          </div>
        </Row>
        {saved.map((entry) => (
          <Row key={entry.name} label={entry.name} icon="grid_view">
            <div className="flex gap-2">
              {confirm === entry.name ? (
                <>
                  <Button onClick={() => setConfirm("")}>{t("Abbrechen")}</Button>
                  <Button onClick={() => { deleteLayout(entry.name); setConfirm(""); }}>{t("Löschen")}</Button>
                </>
              ) : (
                <>
                  <Button onClick={() => applyLayout(entry.name)}>{t("Übernehmen")}</Button>
                  <button className="pressable grid size-7 place-items-center rounded-full text-label-3 hover:bg-fill-2 hover:text-red"
                    aria-label={t("Löschen") + " · " + entry.name} onClick={() => setConfirm(entry.name)}><Trash size={14} /></button>
                </>
              )}
            </div>
          </Row>
        ))}
      </Group>
    </>
  );
}

export function DesktopGeneral() {
  const prefs = desktopPrefs.use();
  return (
    <Group id="settings-desktop-general" title={t("Systemleistung")}>
      <Toggle icon="fullscreen" label={t("Animationen im Vollbild pausieren")}
        hint={t("Geplante Erinnerungen bleiben aktiv")}
        value={prefs.pauseFullscreen} set={(pauseFullscreen) => patchDesktop({ pauseFullscreen })} />
      <Toggle icon="energy_savings_leaf" label={t("Energiesparmodus")}
        value={prefs.eco} set={(eco) => patchDesktop({ eco })} />
    </Group>
  );
}
