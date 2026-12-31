import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { AnimatePresence, motion } from "motion/react";
import { fade, springs } from "../../design/motion";
import { t } from "../../i18n";
import { createStore } from "../../lib/store";
import { isMac, isNative } from "../../platform/native";
import { Button, Group, Row } from "../../ui/controls";
import { ArrowSquareOut, CaretLeft, CaretRight, DownloadSimple, HardDrives, Plus, PushPin, TerminalWindow } from "../../ui/iconset";
import { useWidgetOptions } from "./store";
import { usePageWheel } from "./usePageWheel";
import "./ssh.css";

const MAX_PROFILES = 24;
const CHECK_EVERY = 30_000;
const onWindows = isNative && !isMac;

interface SshInput {
  label: string;
  host: string;
  port: number;
  user: string;
  identityFile: string | null;
}

interface SshProfile extends SshInput {
  id: string;
  group: string;
  pinned: boolean;
}

type Draft = Omit<SshProfile, "port" | "identityFile"> & { port: string; identityFile: string };
type Reachability = { id: string; reachable: boolean; latencyMs: number | null };
type LastCheck = { endpoint: string; value: Reachability };

const storedProfiles = createStore<SshProfile[]>([], { persist: "desktop-widget-ssh" });

function hostName(text: string): string | null {
  const host = text.trim();
  if (host.includes(":")) {
    const ip = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    if (!/^[a-f\d:.]+$/i.test(ip)) return null;
    try {
      const parsed = new URL("http://[" + ip + "]/");
      return parsed.hostname.slice(1, -1);
    } catch {
      return null;
    }
  }
  if (host.length > 253) return null;
  const labels = host.replace(/\.$/, "").split(".");
  return labels.every((part) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(part)) ? host : null;
}

function localKeyPath(path: string): boolean {
  if (new TextEncoder().encode(path).length > 1024 || /[%\u0000-\u001f\u007f-\u009f]/.test(path)) return false;
  const prefix = /^(?:[a-z]:|~)[\\/]/i.exec(path)?.[0];
  if (!prefix) return false;
  const relative = path.slice(prefix.length);
  return relative.length > 0 && !/^[\\/]|[:<>"|?*]/.test(relative);
}

function parseInput(raw: unknown): SshInput | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { label, host, port, user, identityFile } = raw as Record<string, unknown>;
  if (typeof label !== "string" || typeof host !== "string" || typeof user !== "string") return null;
  const target = hostName(host);
  const login = user.trim();
  const name = label.trim();
  const key = typeof identityFile === "string" ? identityFile.trim() : "";
  if (
    !target
    || typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535
    || !/^(?!-)[a-z\d_.-]{0,64}$/i.test(login)
    || name.length > 80 || /[\u0000-\u001f\u007f-\u009f]/.test(name)
    || (identityFile != null && typeof identityFile !== "string")
    || (key !== "" && !localKeyPath(key))
  ) return null;
  return { label: name || target, host: target, port, user: login, identityFile: key || null };
}

function profilesFrom(raw: unknown): SshProfile[] {
  if (!Array.isArray(raw)) return [];
  const profiles: SshProfile[] = [];
  const ids = new Set<string>();
  for (const saved of raw.slice(0, MAX_PROFILES)) {
    const profile = parseInput(saved);
    const id = saved?.id;
    if (!profile || typeof id !== "string" || !/^[a-z\d-]{1,64}$/i.test(id) || ids.has(id)) continue;
    ids.add(id);
    const group = typeof saved.group === "string" ? saved.group.trim().slice(0, 32) : "";
    profiles.push({ ...profile, id, group, pinned: saved.pinned === true });
  }
  return profiles;
}

function useProfiles(): SshProfile[] {
  const saved = storedProfiles.use();
  return useMemo(() => profilesFrom(saved), [saved]);
}

function endpoint({ host, port }: SshInput): string {
  return (host.includes(":") ? "[" + host + "]" : host) + ":" + port;
}

function sshTarget(profile: SshInput): string {
  return (profile.user ? profile.user + "@" : "") + endpoint(profile);
}

function statusText(result: Reachability | undefined): string {
  if (!result) return t("TCP-Status noch unbekannt");
  return result.reachable ? t("TCP-Port erreichbar") : t("TCP-Port nicht erreichbar");
}

function useReachability(profiles: readonly SshProfile[], paused: boolean) {
  const targets = useMemo(() => JSON.stringify(profiles.map(({ id, host, port }) => ({ id, host, port }))), [profiles]);
  const [checks, setChecks] = useState<Map<string, LastCheck>>(new Map());
  useEffect(() => {
    if (!onWindows || paused || targets === "[]") return;
    const batch: Pick<SshProfile, "id" | "host" | "port">[] = JSON.parse(targets);
    const addressById = new Map(batch.map(({ id, host, port }) => [id, host + ":" + port] as const));
    const controller = new AbortController();
    const { signal } = controller;
    // One visible card owns the shared 30s probe. Other instances receive the same
    // results, even when a new card opens in between two probes.
    const channel = new BroadcastChannel("crest:desktop-ssh");
    let latest: Map<string, LastCheck> | undefined;
    channel.onmessage = ({ data }) => {
      if (data instanceof Map) setChecks(data);
      else if (data === "hello" && latest) channel.postMessage(latest);
    };
    channel.postMessage("hello");
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      let delay = CHECK_EVERY;
      try {
        const results = await invoke<Reachability[]>("desktop_widget_ssh_probe", { targets: batch });
        if (!signal.aborted) {
          const next = new Map<string, LastCheck>();
          for (const result of results) {
            const endpoint = addressById.get(result.id);
            if (endpoint) next.set(result.id, { endpoint, value: result });
          }
          latest = next;
          setChecks(next);
          channel.postMessage(next);
        }
      } catch (cause) {
        // A profile edit can briefly overlap the previous batch.
        if (String(cause) === "ssh-busy") delay = 1200;
      } finally {
        if (!signal.aborted) timer = setTimeout(refresh, delay);
      }
    }
    if (navigator.locks) {
      void navigator.locks.request("crest:desktop-ssh", { signal }, async () => {
        if (signal.aborted) return;
        void refresh();
        await new Promise<void>((release) => signal.addEventListener("abort", () => release(), { once: true }));
      }).catch(() => { if (!signal.aborted) void refresh(); });
    } else {
      void refresh();
    }
    return () => {
      controller.abort();
      channel.close();
      clearTimeout(timer);
    };
  }, [targets, paused]);
  return checks;
}

function connectError(error: unknown): string {
  switch (String(error)) {
    case "ssh-unavailable": return t("Windows OpenSSH-Client nicht gefunden");
    case "ssh-invalid-profile": return t("Ungültiges SSH-Profil");
    default: return t("SSH-Verbindung konnte nicht geöffnet werden");
  }
}

export function DesktopSshWidget({ openSettings, instance, paused = false }: { openSettings: () => void; instance: string; paused?: boolean }) {
  const { title } = useWidgetOptions(instance);
  const profiles = useProfiles();
  const reachability = useReachability(profiles, paused);
  const sorted = useMemo(() => [...profiles].sort((a, b) =>
    Number(b.pinned) - Number(a.pinned) || a.group.localeCompare(b.group)), [profiles]);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => setError(""), 3200);
    return () => window.clearTimeout(timer);
  }, [error]);
  async function connect(profile: SshProfile) {
    if (!onWindows || opening !== null) return;
    setOpening(profile.id);
    setError("");
    try {
      const { label, host, port, user, identityFile } = profile;
      await invoke("desktop_widget_ssh_connect", { profile: { label, host, port, user, identityFile } });
    } catch (cause) {
      setError(connectError(cause));
    } finally {
      setOpening(null);
    }
  }

  return (
    <SshFace title={title} profiles={sorted} checks={reachability} openSettings={openSettings}
      connect={connect} opening={opening} error={error} />
  );
}

interface SshFaceProps {
  title: string;
  profiles: SshProfile[];
  checks: Map<string, LastCheck>;
  openSettings?: () => void;
  connect?: (profile: SshProfile) => void;
  opening?: string | null;
  error?: string;
}

function SshFace({ title, profiles, checks, openSettings, connect, opening, error }: SshFaceProps) {
  const pages = Math.ceil(profiles.length / 2);
  const [selected, setSelected] = useState(0);
  const page = Math.min(selected, Math.max(pages - 1, 0));
  const wheel = usePageWheel((step) => {
    if (pages > 1) setSelected((page + pages + step) % pages);
  });
  return (
    <section className="dw-ssh" aria-label={title || "SSH"} onWheel={wheel}>
      <header>
        <button type="button" className="pressable" onClick={openSettings} aria-label={t("SSH-Profile")}>
          <TerminalWindow size={17} weight="bold" /><span className="truncate">{title || "SSH"}</span>
        </button>
        {pages > 1 && <div className="dw-ssh-pages">
          <button type="button" aria-label={t("Zurück")} onClick={() => setSelected((page + pages - 1) % pages)}>
            <CaretLeft size={12} weight="bold" />
          </button>
          <span className="tabular">{page + 1} / {pages}</span>
          <button type="button" aria-label={t("Weiter")} onClick={() => setSelected((page + 1) % pages)}>
            <CaretRight size={12} weight="bold" />
          </button>
        </div>}
      </header>
      {profiles.length === 0 ? (
        <button className="dw-ssh-add pressable" type="button" onClick={openSettings}>
          <Plus size={19} />{t("SSH-Profile")} · {t("Hinzufügen")}
        </button>
      ) : (
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div className="dw-ssh-list" key={page} initial={{ y: 5, opacity: 0 }} animate={{ y: 0, opacity: 1 }}
            exit={{ y: -4, opacity: 0, pointerEvents: "none" }} transition={{ ...springs.snappy, opacity: fade }}>
            {profiles.slice(page * 2, page * 2 + 2).map((profile) => {
              const check = checks.get(profile.id);
              const status = check?.endpoint === profile.host + ":" + profile.port ? check.value : undefined;
              const details = [profile.group, sshTarget(profile)].filter(Boolean).join(" · ");
              return <button key={profile.id} type="button" disabled={!!connect && (!onWindows || opening != null)}
                className="dw-ssh-row pressable" onClick={() => connect?.(profile)}
                aria-label={[t("Verbinden"), profile.label, details, statusText(status)].join(" · ")}>
                <span className="dw-ssh-icon" data-online={status?.reachable}>
                  <HardDrives size={19} weight="duotone" />
                </span>
                <span className="dw-ssh-name">
                  <span>{profile.pinned && <PushPin size={12} weight="fill" />}<b className="truncate">{profile.label}</b></span>
                  <span className="dw-ssh-target" dir="ltr">{details}</span>
                </span>
                <span className="dw-ssh-latency tabular">{status?.latencyMs != null ? t("{n} ms", { n: status.latencyMs }) : "—"}</span>
                <ArrowSquareOut size={16} weight="bold" />
              </button>;
            })}
          </motion.div>
        </AnimatePresence>
      )}
      {error && <span className="dw-ssh-error" role="status">{error}</span>}
    </section>
  );
}

export function SshSample({ title }: { title: string }) {
  const profiles = ["Studio", "Cloud"].map((label, i) => ({
    id: label, label, host: "example.org", port: 22, user: "", identityFile: null, group: "", pinned: i === 0,
  }));
  const checks = new Map(profiles.map(({ id }, i) => [id, {
    endpoint: "example.org:22", value: { id, reachable: true, latencyMs: i === 0 ? 8 : 25 },
  }]));
  return <SshFace title={title} profiles={profiles} checks={checks} />;
}

function editDraft(profile?: SshProfile): Draft {
  return profile
    ? { ...profile, port: String(profile.port), identityFile: profile.identityFile ?? "" }
    : { id: crypto.randomUUID(), label: "", host: "", port: "22", user: "", identityFile: "", group: "", pinned: false };
}

function endpointKey(profile: SshInput): string {
  return profile.user + "@" + endpoint(profile).toLowerCase();
}

export function DesktopSshSettings() {
  const profiles = useProfiles();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [importing, setImporting] = useState(false);
  const [message, setMessage] = useState("");
  const [invalid, setInvalid] = useState(false);
  const setField = (key: Exclude<keyof Draft, "id" | "pinned">, content: string) => {
    setDraft((old) => old && { ...old, [key]: content });
    setInvalid(false);
  };

  function edit(profile?: SshProfile) {
    setMessage("");
    setInvalid(false);
    setDraft(editDraft(profile));
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    const port = /^\d{1,5}$/.test(draft.port.trim()) ? Number(draft.port) : NaN;
    const next = parseInput({ ...draft, port });
    if (!next || (profiles.length >= MAX_PROFILES && !profiles.some(({ id }) => id === draft.id))) {
      setInvalid(true);
      return;
    }
    const item = { ...next, id: draft.id, group: draft.group.trim(), pinned: draft.pinned };
    storedProfiles.set((saved) => {
      const current = profilesFrom(saved);
      if (current.some(({ id }) => id === item.id)) return current.map((old) => old.id === item.id ? item : old);
      return current.length < MAX_PROFILES ? [...current, item] : current;
    });
    setDraft(null);
  }

  function remove(id: string) {
    storedProfiles.set((saved) => profilesFrom(saved).filter((profile) => profile.id !== id));
    if (draft?.id === id) setDraft(null);
  }

  function togglePin(id: string) {
    storedProfiles.set((saved) => profilesFrom(saved).map((item) => item.id === id ? { ...item, pinned: !item.pinned } : item));
    setDraft((old) => old?.id === id ? { ...old, pinned: !old.pinned } : old);
  }

  async function importProfiles() {
    if (!onWindows || importing) return;
    setImporting(true);
    setMessage("");
    try {
      const imported = await invoke<SshInput[] | null>("desktop_widget_ssh_import");
      if (!imported) return;
      const existing = profilesFrom(storedProfiles.get());
      const occupied = new Set(existing.map(endpointKey));
      const additions: SshProfile[] = [];
      for (const candidate of imported) {
        const item = parseInput(candidate);
        if (!item || occupied.has(endpointKey(item))) continue;
        if (existing.length + additions.length >= MAX_PROFILES) break;
        occupied.add(endpointKey(item));
        additions.push({ ...item, id: crypto.randomUUID(), pinned: false, group: "" });
      }
      if (additions.length > 0) storedProfiles.set([...existing, ...additions]);
      setMessage(additions.length > 0 ? t("Importierte SSH-Profile: {n}", { n: additions.length }) : t("Keine neuen direkten Hosts gefunden"));
    } catch {
      setMessage(t("OpenSSH-Konfiguration konnte nicht gelesen werden"));
    } finally {
      setImporting(false);
    }
  }

  return (
    <Group title={t("SSH-Profile")} id="settings-desktop-ssh">
      <Row icon="terminal" label={t("SSH-Profil hinzufügen")}>
        <Button type="button" onClick={() => edit()} disabled={profiles.length >= MAX_PROFILES} icon={Plus}>{t("Hinzufügen")}</Button>
      </Row>
      <Row icon="folder" label={t("SSH-Konfiguration importieren")} hint={t("Importiert direkte Hosts aus der gewählten OpenSSH-Konfiguration.")}>
        <Button type="button" onClick={() => void importProfiles()} disabled={!onWindows || importing || profiles.length >= MAX_PROFILES} icon={DownloadSimple}>{t("Importieren")}</Button>
      </Row>
      {message && <p role="status" className="px-3 py-2 text-footnote text-label-2">{message}</p>}
      {profiles.map((profile) => (
        <Row key={profile.id} label={profile.label} hint={[profile.group, sshTarget(profile)].filter(Boolean).join(" · ")}>
          <div className="flex gap-1.5">
            <Button type="button" onClick={() => togglePin(profile.id)} icon={PushPin}>
              {profile.pinned ? t("Von oben lösen") : t("Oben anheften")}
            </Button>
            <Button type="button" onClick={() => edit(profile)}>{t("Bearbeiten")}</Button>
            <Button type="button" onClick={() => remove(profile.id)}>{t("Entfernen")}</Button>
          </div>
        </Row>
      ))}
      {draft && (
        <form onSubmit={save} className="space-y-2 px-3 pb-3 pt-2">
          <div className="grid grid-cols-2 gap-2">
            <SshField label={t("Name")} autoFocus value={draft.label} onChange={(v) => setField("label", v)} maxLength={80} />
            <SshField label={t("Gruppe")} value={draft.group} onChange={(v) => setField("group", v)} maxLength={32} />
            <SshField label={t("SSH-Host oder IP-Adresse")} value={draft.host} onChange={(v) => setField("host", v)} maxLength={255} required />
            <SshField label={t("Port")} value={draft.port} onChange={(v) => setField("port", v)} inputMode="numeric" maxLength={5} required />
            <SshField label={t("SSH-Benutzer (optional)")} value={draft.user} onChange={(v) => setField("user", v)} maxLength={64} />
            <div className="col-span-2">
              <SshField label={t("Schlüsseldatei (optional)")} value={draft.identityFile} onChange={(v) => setField("identityFile", v)} placeholder="~/.ssh/id_ed25519" maxLength={1024} />
            </div>
          </div>
          {invalid && <p role="status" className="text-caption text-red">{t("Ungültiges SSH-Profil")}</p>}
          <div className="flex justify-end gap-1.5">
            <Button type="button" onClick={() => setDraft(null)}>{t("Abbrechen")}</Button>
            <Button type="submit" primary>{t("Sichern")}</Button>
          </div>
        </form>
      )}
    </Group>
  );
}

function SshField({ label, value, onChange, ...props }: {
  label: string; value: string; onChange: (value: string) => void;
  autoFocus?: boolean; inputMode?: "numeric"; maxLength?: number; placeholder?: string; required?: boolean;
}) {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-caption text-label-2">
      {label}
      <input value={value} onChange={(event) => onChange(event.currentTarget.value)} {...props} autoComplete="off" spellCheck={false}
        className="h-8 min-w-0 rounded-lg bg-fill-2 px-2 text-footnote text-label outline-none focus-visible:ring-1 focus-visible:ring-primary" />
    </label>
  );
}
