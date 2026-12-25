import { useContext, useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { content } from "../../design/motion";
import { navigate } from "../../notch/nav";
import { refreshVault, vault, vaultError, vaultStatus, type VaultExportFormat } from "../../platform/vault";
import { updateSettings } from "../../settings/store";
import { Button, Group, Row, Segmented, Switch } from "../../ui/controls";
import { SearchIndexContext } from "../settings/searchIndex";
import { PinEntry, unlockResult } from "./PinEntry";
import { HelloPrompt } from "./HelloPrompt";
import { errorText } from "./errors";
import { t } from "../../i18n";

type Flow =
  | null
  | { step: "unlock"; then: () => Promise<void> }
  | { step: "new" }
  | { step: "confirm"; first: string }
  | { step: "export" }
  | { step: "import-pass" };

/**
 * Settings → Tools → Vault. Weakening the protection (PIN off, new PIN) and importing/exporting
 * ask for the current PIN or Windows Hello; Rust enforces that, this only drives the dialog.
 */
export function VaultSettings() {
  const status = vaultStatus.use();
  const [flow, setFlow] = useState<Flow>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone: "ok" | "err" } | null>(null);
  const [helloSupported, setHelloSupported] = useState(false);
  const indexed = useContext(SearchIndexContext);

  useEffect(() => {
    void refreshVault();
    void vault.helloSupported().then(setHelloSupported, () => setHelloSupported(false));
    // The search's hidden copy goes when its field loses the focus: that is not leaving the page.
    if (!indexed) return () => void vault.lock();
  }, []);

  useEffect(() => {
    if (!confirmReset) return;
    const id = window.setTimeout(() => setConfirmReset(false), 3000);
    return () => window.clearTimeout(id);
  }, [confirmReset]);

  const run = async (action: () => Promise<void>) => {
    setNotice(null);
    try {
      await action();
    } catch (e) {
      if (vaultError(e) === "locked") setFlow({ step: "unlock", then: action });
      else setNotice({ text: errorText(vaultError(e)), tone: "err" });
    }
  };

  if (!status) return null;
  if (!status.hasPin) {
    return (
      <Group title={t("Tresor")} id="settings-vault">
        <Row icon="lock" label={t("Passwörter & 2FA")} hint={t("Noch nicht eingerichtet")}>
          <Button
            onClick={() => {
              updateSettings((s) => ({ tools: s.tools.map((x) => (x.id === "vault" ? { ...x, enabled: true } : x)) }));
              navigate("vault");
            }}
          >
            {t("Einrichten")}
          </Button>
        </Row>
      </Group>
    );
  }

  const formatImportSummary = (p: number, c: number, skipped: number) => {
    const base = t("Importiert: {p} Passwörter, {c} 2FA", { p, c });
    return skipped > 0 ? `${base} (${t("{n} übersprungen", { n: skipped })})` : base;
  };

  const startExport = () => {
    setNotice(null);
    const open = async () => setFlow({ step: "export" });
    if (!status.unlocked) setFlow({ step: "unlock", then: open });
    else void open();
  };

  const startImport = () => {
    void run(async () => {
      const res = await vault.importPick();
      if (!res) return;
      if (res.needsPassphrase) {
        setFlow({ step: "import-pass" });
        return;
      }
      setNotice({ text: formatImportSummary(res.addedPasswords, res.addedTotp, res.skipped), tone: "ok" });
    });
  };

  const activeFlow =
    flow?.step === "unlock" && status.hello ? (
      <HelloPrompt
        key="hello"
        compact
        onCancel={() => setFlow(null)}
        onUnlocked={async () => {
          const then = flow.then;
          setFlow(null);
          await run(then);
        }}
      />
    ) : flow?.step === "unlock" ? (
      <PinEntry
        key="unlock"
        compact
        title={t("Aktuellen PIN eingeben")}
        lockedFor={status.lockedFor}
        onCancel={() => setFlow(null)}
        onSubmit={async (pin) => {
          try {
            await vault.unlock(pin);
          } catch (e) {
            return unlockResult(vaultError(e));
          }
          const then = flow.then;
          setFlow(null);
          await run(then);
          return null;
        }}
      />
    ) : flow?.step === "new" ? (
      <PinEntry key="new" compact title={t("Neuer PIN")} onCancel={() => setFlow(null)} onSubmit={async (pin) => (setFlow({ step: "confirm", first: pin }), null)} />
    ) : flow?.step === "confirm" ? (
      <PinEntry
        key="confirm"
        compact
        title={t("Neuen PIN bestätigen")}
        onCancel={() => setFlow(null)}
        onSubmit={async (pin) => {
          if (pin !== flow.first) return t("PINs stimmen nicht überein");
          setFlow(null);
          await run(async () => {
            await vault.changePin(pin);
            setNotice({ text: t("PIN geändert"), tone: "ok" });
          });
          return null;
        }}
      />
    ) : flow?.step === "export" ? (
      <ExportPanel
        key="export"
        onCancel={() => setFlow(null)}
        onDone={(res) => {
          setFlow(null);
          if (res) setNotice({ text: t("Exportiert: {p} Passwörter, {c} 2FA", { p: res.passwords, c: res.totp }), tone: "ok" });
        }}
        onLocked={() => setFlow({ step: "unlock", then: async () => setFlow({ step: "export" }) })}
      />
    ) : flow?.step === "import-pass" ? (
      <ImportPassPanel
        key="import-pass"
        onCancel={() => {
          void vault.importCancel();
          setFlow(null);
        }}
        onDone={(res) => {
          setFlow(null);
          setNotice({ text: formatImportSummary(res.addedPasswords, res.addedTotp, res.skipped), tone: "ok" });
        }}
        onLocked={() => setFlow({ step: "unlock", then: async () => setFlow({ step: "import-pass" }) })}
      />
    ) : null;

  return (
    <Group title={t("Tresor")} id="settings-vault">
      {helloSupported && (
        <Row
          icon="fingerprint"
          label={t("Windows Hello")}
          hint={
            status.hello
              ? t("Ersetzt den PIN. Wird Windows Hello zurückgesetzt, sind die Einträge verloren.")
              : t("Gesicht, Finger oder Windows-PIN statt des eigenen PINs")
          }
        >
          <Switch label={t("Windows Hello")} checked={status.hello} onChange={(on) => void run(() => (on ? vault.helloEnable() : vault.helloDisable()))} />
        </Row>
      )}
      {!status.hello && (
        <>
          <Row icon="password" label={t("PIN für Passwörter")} hint={t("Vor Anzeigen und Kopieren")}>
            <Switch label={t("PIN für Passwörter")} checked={status.pinPasswords} onChange={(on) => void run(() => vault.options(on, status.pinTotp))} />
          </Row>
          <Row icon="shield_lock" label={t("PIN für 2FA-Codes")} hint={t("Vor Anzeigen und Kopieren")}>
            <Switch label={t("PIN für 2FA-Codes")} checked={status.pinTotp} onChange={(on) => void run(() => vault.options(status.pinPasswords, on))} />
          </Row>
          <Row icon="pin" label={t("PIN ändern")}>
            <Button onClick={() => setFlow({ step: "unlock", then: async () => setFlow({ step: "new" }) })}>{t("Ändern")}</Button>
          </Row>
        </>
      )}
      <Row icon="backup" label={t("Exportieren")} hint={t("Verschlüsselte Sicherung (Passwörter & 2FA), CSV oder 2FA-Links")}>
        <Button onClick={startExport} disabled={status.items.length === 0}>{t("Exportieren")}</Button>
      </Row>
      <Row icon="download" label={t("Importieren")} hint={t("Crest-Sicherung, Passwort-CSV, 2FA-Links oder Bitwarden/Aegis-JSON")}>
        <Button onClick={startImport}>{t("Importieren")}</Button>
      </Row>
      <Row icon="lock_reset" label={t("Tresor zurücksetzen")} hint={status.hello ? t("Löscht alle Einträge.") : t("PIN vergessen? Löscht alle Einträge.")}>
        <Button onClick={() => (confirmReset ? void vault.reset().then(refreshVault) : setConfirmReset(true))}>
          <span className={confirmReset ? "text-red" : undefined}>{confirmReset ? t("Wirklich alles löschen?") : t("Zurücksetzen")}</span>
        </Button>
      </Row>
      {notice && (
        <div className={`px-3 pb-2.5 text-caption ${notice.tone === "err" ? "text-orange" : "text-green"}`}>
          {notice.text}
        </div>
      )}
      <AnimatePresence initial={false}>
        {activeFlow && (
          <motion.div
            key="flow"
            className="overflow-hidden"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto", transition: content.enter }}
            exit={{ opacity: 0, height: 0, transition: content.exit }}
          >
            <AnimatePresence mode="popLayout" initial={false}>
              {activeFlow}
            </AnimatePresence>
          </motion.div>
        )}
      </AnimatePresence>
    </Group>
  );
}

const INPUT_CLS = "h-8 w-full rounded-[8px] bg-fill-1 px-2.5 text-footnote text-label outline-none focus:bg-fill-2 placeholder:text-label-4";

function ExportPanel(props: {
  onCancel: () => void;
  onDone: (res: { passwords: number; totp: number } | null) => void;
  onLocked: () => void;
}) {
  const [format, setFormat] = useState<VaultExportFormat>("encrypted");
  const [pass, setPass] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async () => {
    setErr(null);
    if (format === "encrypted") {
      if (pass.length < 6) {
        setErr(t("Passwort muss mindestens 6 Zeichen haben"));
        return;
      }
      if (pass !== confirm) {
        setErr(t("Passwörter stimmen nicht überein"));
        return;
      }
    }
    setBusy(true);
    try {
      const res = await vault.exportFile(format, format === "encrypted" ? pass : undefined);
      props.onDone(res);
    } catch (e) {
      const code = vaultError(e);
      if (code === "locked") props.onLocked();
      else setErr(errorText(code));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-3 mb-3 flex flex-col gap-2.5 rounded-[10px] bg-fill-2 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-footnote font-medium text-label">{t("Exportieren")}</span>
        <Segmented<VaultExportFormat>
          id="vault-export-format"
          size="sm"
          label={t("Exportieren")}
          value={format}
          onChange={(f) => {
            setFormat(f);
            setErr(null);
          }}
          options={[
            { value: "encrypted", label: t("Verschlüsselt") },
            { value: "csv", label: t("Passwörter") + " (CSV)" },
            { value: "totp", label: "2FA (otpauth)" },
          ]}
        />
      </div>
      {format === "encrypted" ? (
        <div className="flex flex-col gap-2">
          <p className="text-caption text-label-3">{t("Enthält Passwörter und 2FA-Codes, verschlüsselt mit diesem Passwort.")}</p>
          <input
            type="password"
            value={pass}
            onChange={(e) => setPass(e.target.value)}
            placeholder={t("Backup-Passwort (mind. 6 Zeichen)")}
            autoComplete="new-password"
            className={INPUT_CLS}
          />
          <input
            type="password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && !busy && void submit()}
            placeholder={t("Backup-Passwort bestätigen")}
            autoComplete="new-password"
            className={INPUT_CLS}
          />
        </div>
      ) : (
        <p className="text-caption text-orange">
          {t("Unverschlüsselte Datei: sicher aufbewahren und nach dem Übertragen löschen.")}
        </p>
      )}
      {err && <p className="text-caption text-orange">{err}</p>}
      <div className="flex justify-end gap-2">
        <Button onClick={props.onCancel} disabled={busy}>{t("Abbrechen")}</Button>
        <Button primary onClick={() => void submit()} disabled={busy}>{t("Exportieren")}</Button>
      </div>
    </div>
  );
}

function ImportPassPanel(props: {
  onCancel: () => void;
  onDone: (res: { addedPasswords: number; addedTotp: number; skipped: number }) => void;
  onLocked: () => void;
}) {
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async () => {
    if (!pass) return;
    setErr(null);
    setBusy(true);
    try {
      const res = await vault.importDecrypt(pass);
      props.onDone(res);
    } catch (e) {
      const code = vaultError(e);
      if (code === "locked") props.onLocked();
      else setErr(errorText(code));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-3 mb-3 flex flex-col gap-2.5 rounded-[10px] bg-fill-2 p-3">
      <span className="text-footnote font-medium text-label">{t("Verschlüsselte Sicherung entsperren")}</span>
      <input
        type="password"
        value={pass}
        onChange={(e) => setPass(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && !busy && void submit()}
        placeholder={t("Backup-Passwort eingeben")}
        autoComplete="current-password"
        autoFocus
        className={INPUT_CLS}
      />
      {err && <p className="text-caption text-orange">{err}</p>}
      <div className="flex justify-end gap-2">
        <Button onClick={props.onCancel} disabled={busy}>{t("Abbrechen")}</Button>
        <Button primary onClick={() => void submit()} disabled={busy || !pass}>{t("Importieren")}</Button>
      </div>
    </div>
  );
}
