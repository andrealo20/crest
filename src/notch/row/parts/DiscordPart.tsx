import { useLayoutEffect, useRef, useState } from "react";
import { MicrophoneSlash, SpeakerSimpleSlash } from "../../../ui/iconset";
import type { DiscordCall } from "../../../platform/services";
import { Equalizer, RELEASE_CAPTURE_MS } from "../../../features/now-playing/Equalizer";
import { GuildIcon } from "../../../features/discord/DiscordView";
import { DISCORD_WIDTH, discordEqualizer, discordPartWidth, speakerView, type SpeakerView } from "../../../features/discord/speakers";
import { CAPTION_FONT, measureText } from "../measure";

export { DISCORD_WIDTH };

const EMPTY_VIEW: SpeakerView = { slots: [], extra: 0, next: null };

function sameView(a: SpeakerView, b: SpeakerView): boolean {
  if (a.extra !== b.extra || a.slots.length !== b.slots.length) return false;
  for (let i = 0; i < a.slots.length; i++) {
    if (a.slots[i]?.member.id !== b.slots[i]?.member.id || a.slots[i]?.member.avatar !== b.slots[i]?.member.avatar) return false;
  }
  return true;
}

/** Width for the currently visible Discord content (server icon or held speakers and badge), with no empty gap. */
export function discordWidth(showSpeakers: boolean, view?: Pick<SpeakerView, "slots" | "extra"> | null): number {
  return discordPartWidth(showSpeakers, view ?? null, (text) => measureText(text, CAPTION_FONT));
}

/** Tracks active and recently held speakers for the current voice channel, scheduling updates when a hold expires. */
export function useSpeakerView(call: DiscordCall | null, active: boolean, side = false): SpeakerView {
  const channelId = active && call ? call.channelId : null;
  const members = active && call ? call.members : null;
  const state = useRef<{ channelId: string | null; slots: SpeakerView["slots"] }>({ channelId: null, slots: [] });
  const [view, setView] = useState<SpeakerView>(EMPTY_VIEW);

  useLayoutEffect(() => {
    if (!channelId || !members) {
      state.current = { channelId: null, slots: [] };
      setView((prev) => (prev === EMPTY_VIEW ? prev : EMPTY_VIEW));
      return;
    }
    if (state.current.channelId !== channelId) {
      state.current = { channelId, slots: [] };
    }
    let timer: number | undefined;
    function update() {
      const now = Date.now();
      const current = speakerView(state.current.slots, members!, now, RELEASE_CAPTURE_MS, side);
      state.current = { channelId, slots: current.slots };
      setView((prev) => (sameView(prev, current) ? prev : current));
      if (current.next !== null) timer = window.setTimeout(update, Math.max(0, current.next - now));
    }
    update();
    return () => window.clearTimeout(timer);
  }, [channelId, members, side]);

  return active && call ? view : EMPTY_VIEW;
}

function SpeakerFaces({ call, view }: { call: DiscordCall; view: SpeakerView }) {
  const shown = view.slots.filter((slot): slot is NonNullable<typeof slot> => slot !== null);
  if (shown.length === 0) return <GuildIcon call={call} size={20} />;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {shown.map((slot) => (
        <span key={slot.member.id} className="flex h-5 w-5 shrink-0 items-center justify-center">
          <img src={slot.member.avatar} alt="" draggable={false} className="h-[18px] w-[18px] rounded-full object-cover ring-[1.5px] ring-green" />
        </span>
      ))}
      {view.extra > 0 && (
        <span className="shrink-0 rounded-full bg-green/20 px-1 text-caption font-medium leading-4 text-green" title={`+${view.extra}`}>
          +{view.extra}
        </span>
      )}
    </span>
  );
}

export function DiscordPart({
  call,
  paused,
  showSpeakers = false,
  side = false,
  view,
}: {
  call: DiscordCall;
  paused: boolean;
  showSpeakers?: boolean;
  side?: boolean;
  view?: SpeakerView;
}) {
  const internal = useSpeakerView(call, showSpeakers && !view, side);
  const activeView = view ?? internal;
  const eq = discordEqualizer(call, paused, showSpeakers);
  return (
    <span className={showSpeakers && !side ? "flex shrink-0 items-center gap-2" : "flex shrink-0 items-center gap-1"}>
      {showSpeakers ? <SpeakerFaces call={call} view={activeView} /> : <GuildIcon call={call} size={20} />}
      <span className="flex w-4 shrink-0 items-center justify-center">
        {call.deaf ? (
          <SpeakerSimpleSlash size={15} weight="fill" className="text-red" />
        ) : call.mute ? (
          <MicrophoneSlash size={15} weight="fill" className="text-red" />
        ) : (
          <Equalizer playing={eq.playing} tint={eq.tint} levels={false} />
        )}
      </span>
    </span>
  );
}
