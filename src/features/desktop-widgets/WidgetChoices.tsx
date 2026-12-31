import { useMemo } from "react";
import { t } from "../../i18n";
import { Group, Row, Segmented, Select } from "../../ui/controls";
import { allZones, cityName } from "../clocks/zones";
import { type WidgetId, type WidgetOptions } from "./store";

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

export function WidgetChoices(props: Choices & { kind: WidgetId }) {
  return <ClockOptions {...props} />;
}
