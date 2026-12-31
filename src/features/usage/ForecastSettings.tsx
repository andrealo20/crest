import { AnimatePresence, motion } from "motion/react";
import { fade } from "../../design/motion";
import { settings, updateSettings } from "../../settings/store";
import { Group, Row, Segmented, Switch } from "../../ui/controls";
import { t } from "../../i18n";
import { AGENT_ACTION_NOTICE_SECONDS, AGENT_COMPLETION_NOTICE_SECONDS, AGENT_LINGER_SECONDS, type UsageCards } from "./cards";

/** Settings → AI: quota forecasts and reset notices. */
export function ForecastSettings() {
  const { forecast, notifyReset } = settings.use().aiUsage;
  const set = (patch: Partial<Pick<UsageCards, "forecast" | "notifyReset">>) => updateSettings((cur) => ({ aiUsage: { ...cur.aiUsage, ...patch } }));
  return (
    <Group title={t("Kontingent-Prognose")}>
      <Row icon="trending_up" label={t("Prognose unter den Balken")} hint={t("Zeigt, wann das Limit im aktuellen Tempo erreicht wäre")}>
        <Switch label={t("Prognose unter den Balken")} checked={forecast} onChange={(v) => set({ forecast: v })} />
      </Row>
      <Row icon="event_repeat" label={t("Hinweis, wenn ein Limit zurückgesetzt wird")} hint={t("Braucht den Teil AI-Nutzung, nicht in den Ruhezeiten")}>
        <Switch label={t("Hinweis, wenn ein Limit zurückgesetzt wird")} checked={notifyReset} onChange={(v) => set({ notifyReset: v })} />
      </Row>
    </Group>
  );
}

export function AgentDisplaySettings() {
  const { agentActivityEnabled, agentLingerSeconds, agentCompletionNoticeSeconds, agentActionNoticeSeconds } = settings.use().aiUsage;
  const set = (patch: Partial<Pick<UsageCards, "agentActivityEnabled" | "agentLingerSeconds" | "agentCompletionNoticeSeconds" | "agentActionNoticeSeconds">>) =>
    updateSettings((cur) => ({ aiUsage: { ...cur.aiUsage, ...patch } }));
  const enabledLabel = t("Agentenstatus anzeigen");
  const lingerLabel = t("Anzeigedauer des Agenten in der Notch nach Aufgabenende");
  const completionLabel = t("Dauer der Aufgabenabschlussmeldung");
  const actionLabel = t("Dauer der Hinweise bei Rückfragen und Genehmigungen");
  return (
    <Group title={t("AI-Anzeige")}>
      <Row icon="smart_toy" label={enabledLabel}>
        <Switch label={enabledLabel} checked={agentActivityEnabled} onChange={(enabled) => set({ agentActivityEnabled: enabled })} />
      </Row>
      <AnimatePresence initial={false}>
        {agentActivityEnabled && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={fade}
            className="divide-y divide-separator overflow-hidden roomy:flex roomy:flex-col roomy:gap-0.5 roomy:divide-y-0"
          >
            <Row icon="timer" label={lingerLabel} hint={t("Dauerhaft: bis Crest neu gestartet wird.")}>
              <DurationChoice id="agent-linger-seconds" label={lingerLabel} value={agentLingerSeconds}
                choices={AGENT_LINGER_SECONDS} onChange={(seconds) => set({ agentLingerSeconds: seconds })} />
            </Row>
            <Row icon="notifications" label={completionLabel}>
              <DurationChoice id="agent-completion-notice-seconds" label={completionLabel} value={agentCompletionNoticeSeconds}
                choices={AGENT_COMPLETION_NOTICE_SECONDS} onChange={(seconds) => set({ agentCompletionNoticeSeconds: seconds })} />
            </Row>
            <Row icon="notification_important" label={actionLabel}>
              <DurationChoice id="agent-action-notice-seconds" label={actionLabel} value={agentActionNoticeSeconds}
                choices={AGENT_ACTION_NOTICE_SECONDS} onChange={(seconds) => set({ agentActionNoticeSeconds: seconds })} />
            </Row>
          </motion.div>
        )}
      </AnimatePresence>
    </Group>
  );
}

function DurationChoice<T extends number | "never">({ id, label, value, choices, onChange }: {
  id: string; label: string; value: T; choices: readonly T[]; onChange: (value: T) => void;
}) {
  return (
    <Segmented
      id={id}
      label={label}
      value={String(value)}
      options={choices.map((seconds) => ({ value: String(seconds), label: seconds === "never" ? t("Dauerhaft") : t("{n} Sek.", { n: seconds }) }))}
      onChange={(value) => {
        const seconds = choices.find((duration) => String(duration) === value);
        if (seconds !== undefined) onChange(seconds);
      }}
    />
  );
}
