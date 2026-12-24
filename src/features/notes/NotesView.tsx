import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { AnimatePresence, motion } from "motion/react";
import { content, springs } from "../../design/motion";
import { locale, t } from "../../i18n";
import { HeaderActions, HeaderButton } from "../../notch/header";
import { requestSize } from "../../notch/size";
import { holdOpen } from "../../notch/useNotchState";
import { isMac, isNative } from "../../platform/native";
import { Broom, Check, Code, Eye, EyeSlash, ImageSquare, ListBullets, ListChecks, ListNumbers, NotePencil, Plus, Quotes, Trash, X } from "../../ui/iconset";
import { useToolText } from "../window/panel";
import { compressNoteImage } from "./image";
import { listEdit } from "./list";
import { applyMarkdownCommand, insertMarkdownImage, tabMarkdownEdit } from "./markdownEdit";
import { BODY_LIMIT, TITLE_LIMIT, activeNote, isEmptyNote, notePreview, sortNotes, type NoteItem } from "./model";
import { richLineStart, richToHtml, richToText, stripFormatting } from "./richHtml";
import { noteActions, notes } from "./store";

const EMPTY_SIZE = { w: 520, h: 240 };

type TipInfo = { label: string; hint?: string; x: number; y: number };
type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6 | null;
type HeadingCommand = "heading1" | "heading2" | "heading3" | "heading4" | "heading5" | "heading6" | "paragraph";
type PickedImage = { source: Blob | string; name: string };

/** Crest-styled floating tooltip portaled to body, positioned strictly above the anchor without covering it. */
function FloatingTip({ tip }: { tip: TipInfo | null }) {
  if (typeof document === "undefined") return null;
  const maxX = typeof window !== "undefined" ? window.innerWidth - 72 : 520;
  const left = tip ? Math.max(72, Math.min(maxX, tip.x)) : 0;
  return createPortal(
    <AnimatePresence>
      {tip && (
        <div
          style={{ position: "fixed", left, top: Math.max(8, tip.y - 8), transform: "translate(-50%, -100%)" }}
          className="pointer-events-none z-50"
        >
          <motion.div
            role="tooltip"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0, transition: { duration: 0.12 } }}
            exit={{ opacity: 0, y: 2, transition: { duration: 0.08 } }}
            className="flex items-center gap-1.5 rounded-[8px] border border-separator bg-elevated/95 px-2 py-1 text-caption whitespace-nowrap text-label shadow-level2 backdrop-blur-md"
          >
            <span className="font-medium">{tip.label}</span>
            {tip.hint && <span className="text-label-3">{tip.hint}</span>}
          </motion.div>
        </div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

function useTooltip() {
  const [tip, setTip] = useState<TipInfo | null>(null);
  const show = (el: HTMLElement, label: string, hint?: string) => {
    const r = el.getBoundingClientRect();
    setTip({ label, hint, x: r.left + r.width / 2, y: r.top });
  };
  const hide = () => setTip(null);
  return { tip, show, hide };
}

/** Floating dropdown above the Heading button offering H1 through H6 and normal text. */
function HeadingMenu({
  anchor,
  active,
  onPick,
  onClose,
}: {
  anchor: { x: number; y: number } | null;
  active: HeadingLevel;
  onPick: (command: HeadingCommand) => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!anchor) return;
    const onPointer = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("mousedown", onPointer, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onPointer, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [anchor, onClose]);

  if (typeof document === "undefined") return null;
  const maxX = typeof window !== "undefined" ? window.innerWidth - 96 : 500;
  const left = anchor ? Math.max(96, Math.min(maxX, anchor.x)) : 0;

  const options: {
    cmd: HeadingCommand;
    level: HeadingLevel;
    label: string;
    hint: string;
    sampleClass: string;
  }[] = [
    { cmd: "heading1", level: 1, label: `${t("Überschrift")} 1`, hint: "#", sampleClass: "text-[16px] leading-[20px] font-bold" },
    { cmd: "heading2", level: 2, label: `${t("Überschrift")} 2`, hint: "##", sampleClass: "text-[14.5px] leading-[19px] font-semibold" },
    { cmd: "heading3", level: 3, label: `${t("Überschrift")} 3`, hint: "###", sampleClass: "text-[13.5px] leading-[18px] font-semibold" },
    { cmd: "heading4", level: 4, label: `${t("Überschrift")} 4`, hint: "####", sampleClass: "text-[12.5px] leading-[17px] font-semibold" },
    { cmd: "heading5", level: 5, label: `${t("Überschrift")} 5`, hint: "#####", sampleClass: "text-[11.5px] leading-[16px] font-semibold text-label-2" },
    { cmd: "heading6", level: 6, label: `${t("Überschrift")} 6`, hint: "######", sampleClass: "text-[10.5px] leading-[15px] font-semibold tracking-wide text-label-2" },
    { cmd: "paragraph", level: null, label: t("Normaler Text"), hint: "", sampleClass: "text-footnote font-normal text-label-2" },
  ];

  return createPortal(
    <AnimatePresence>
      {anchor && (
        <div
          ref={menuRef}
          style={{ position: "fixed", left, top: Math.max(8, anchor.y - 8), transform: "translate(-50%, -100%)" }}
          className="z-50"
        >
          <motion.div
            role="menu"
            aria-label={t("Überschrift")}
            initial={{ opacity: 0, y: 4, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1, transition: { duration: 0.12 } }}
            exit={{ opacity: 0, y: 2, scale: 0.97, transition: { duration: 0.08 } }}
            className="flex min-w-[164px] flex-col gap-0.5 rounded-[10px] border border-separator bg-elevated/95 p-1 text-label shadow-level3 backdrop-blur-md"
          >
            {options.map((opt) => {
              const selected = active === opt.level;
              return (
                <button
                  key={opt.cmd}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    onPick(opt.cmd);
                    onClose();
                  }}
                  className={`pressable flex w-full items-center justify-between gap-3 rounded-[7px] px-2 py-1 text-start transition-colors duration-100 outline-none focus-visible:ring-1 focus-visible:ring-label-3/50 ${
                    selected ? "bg-fill-2 text-label" : "hover:bg-fill-2/70"
                  }`}
                >
                  <span className={opt.sampleClass}>{opt.label}</span>
                  <span className="flex items-center gap-1 text-caption text-label-3">
                    {opt.hint && <span className="font-mono">{opt.hint}</span>}
                    {selected && <Check size={11} weight="bold" className="text-label" />}
                  </span>
                </button>
              );
            })}
          </motion.div>
        </div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

/** Opens Crest's native dedicated-thread image picker (holding the notch open) or falls back to a hidden file input in web demo. */
function useImagePicker() {
  const pickingRef = useRef(false);
  const pickNative = async (): Promise<PickedImage | null> => {
    if (pickingRef.current) return null;
    pickingRef.current = true;
    holdOpen(true);
    try {
      const picked = await invoke<[string, string] | null>("notes_pick_image");
      return picked ? { name: picked[0], source: picked[1] } : null;
    } catch {
      return null;
    } finally {
      holdOpen(false);
      pickingRef.current = false;
    }
  };
  return { pickNative };
}

/*
 *  ┌ Notes ───────────┐ ┌ Title …                 [👁] [🗑] ┐
 *  │ ┌──────────────┐ │ │ ────────────────────────────────── │
 *  │ │ Launch plan  │ │ │ WYSIWYG / Markdown body + photos   │
 *  │ │ Check closed…│ │ │                                    │
 *  │ └──────────────┘ │ │                                    │
 *  │   Ideas          │ │                                    │
 *  │ + New note       │ │ 12 words   [B I U S H▾ | • 1. ☑ 🖼️] │
 *  └──────────────────┘ └────────────────────────────────────┘
 * Multiple local notes with titles, images (with hover replace/remove), heading sizes dropdown, and Markdown preview toggle.
 */
export function NotesView() {
  const state = notes.use();
  const ordered = useMemo(() => sortNotes(state.notes), [state.notes]);
  const current = activeNote(state);
  const preview = state.preview !== false;
  const [saved, flash] = useSaved();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [focusTitleId, setFocusTitleId] = useState<string | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLElement>(null);
  const { tip, show: showTip, hide: hideTip } = useTooltip();

  const hasOpenNote = current !== null;
  useEffect(() => {
    requestSize("notes", hasOpenNote ? null : EMPTY_SIZE);
    return () => requestSize("notes", null);
  }, [hasOpenNote]);

  useEffect(() => {
    setConfirmDelete(false);
    hideTip();
  }, [current?.id]);

  useEffect(() => {
    if (!confirmDelete) return;
    const id = window.setTimeout(() => setConfirmDelete(false), 3000);
    return () => window.clearTimeout(id);
  }, [confirmDelete]);

  useEffect(() => {
    if (!focusTitleId || current?.id !== focusTitleId) return;
    titleRef.current?.focus();
    setFocusTitleId(null);
  }, [focusTitleId, current?.id]);

  const handleCreate = () => {
    const id = noteActions.create();
    if (id) setFocusTitleId(id);
  };

  const handleDeleteCurrent = () => {
    if (!current) return;
    hideTip();
    if (isEmptyNote(current) || confirmDelete) {
      setConfirmDelete(false);
      noteActions.remove(current.id);
    } else {
      setConfirmDelete(true);
    }
  };

  if (!current) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2.5 px-4 pb-2 text-center">
        <NotePencil size={24} className="text-label-4" />
        <span className="text-body text-label-3">{t("Keine Notizen")}</span>
        <button
          type="button"
          onClick={handleCreate}
          className="pressable pressable-fill mt-0.5 flex h-7 items-center gap-1.5 rounded-full bg-fill-2 px-3.5 text-footnote font-medium text-label outline-none focus-visible:ring-1 focus-visible:ring-label-3/50"
        >
          <Plus size={12} weight="bold" /> {t("Neue Notiz")}
        </button>
      </div>
    );
  }

  return (
    <div className="flex h-full gap-3 px-4 pt-1 pb-1">
      <FloatingTip tip={tip} />
      <HeaderActions>
        <HeaderButton label={t("Neue Notiz")} onClick={handleCreate}>
          <Plus size={14} weight="bold" />
        </HeaderButton>
      </HeaderActions>

      <NoteSidebar items={ordered} activeId={current.id} onSelect={noteActions.select} onCreate={handleCreate} onRemove={noteActions.remove} />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[12px] bg-fill-1">
          <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-separator/60 px-3">
            <input
              ref={titleRef}
              value={current.title}
              maxLength={TITLE_LIMIT}
              dir="auto"
              placeholder={t("Titel")}
              aria-label={t("Titel")}
              onChange={(e) => {
                noteActions.setTitle(current.id, e.target.value);
                flash();
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape") {
                  e.stopPropagation();
                  e.currentTarget.blur();
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  bodyRef.current?.focus();
                }
              }}
              className="min-w-0 flex-1 bg-transparent text-body font-medium text-label outline-none placeholder:font-normal placeholder:text-label-4"
            />
            <button
              type="button"
              aria-label={t("Markdown-Vorschau")}
              aria-pressed={preview}
              onMouseEnter={(e) => showTip(e.currentTarget, t("Markdown-Vorschau"), preview ? t("An") : t("Aus"))}
              onMouseLeave={hideTip}
              onFocus={(e) => showTip(e.currentTarget, t("Markdown-Vorschau"), preview ? t("An") : t("Aus"))}
              onBlur={hideTip}
              onClick={() => {
                hideTip();
                noteActions.setPreview(!preview);
              }}
              className={`pressable flex size-6 shrink-0 items-center justify-center rounded-full transition-colors duration-150 outline-none focus-visible:ring-1 focus-visible:ring-label-3/50 ${
                preview ? "bg-fill-2 text-label" : "text-label-4 hover:bg-fill-2 hover:text-label-2"
              }`}
            >
              {preview ? <Eye size={13} weight="bold" /> : <EyeSlash size={13} weight="bold" />}
            </button>
            <button
              type="button"
              aria-label={confirmDelete ? t("Löschen?") : t("Notiz löschen")}
              onMouseEnter={(e) => showTip(e.currentTarget, confirmDelete ? t("Löschen?") : t("Notiz löschen"))}
              onMouseLeave={hideTip}
              onFocus={(e) => showTip(e.currentTarget, confirmDelete ? t("Löschen?") : t("Notiz löschen"))}
              onBlur={hideTip}
              onClick={handleDeleteCurrent}
              className={`pressable flex h-6 shrink-0 items-center justify-center rounded-full text-caption transition-colors duration-150 outline-none ${
                confirmDelete
                  ? "border border-red/25 bg-red/15 px-2.5 font-medium text-red hover:bg-red/25 focus-visible:ring-1 focus-visible:ring-red/50"
                  : "w-6 text-label-4 hover:bg-fill-2 hover:text-label-2 focus-visible:ring-1 focus-visible:ring-label-3/50"
              }`}
            >
              {confirmDelete ? t("Löschen?") : <Trash size={13} weight="bold" />}
            </button>
          </div>
          {preview ? (
            <RichBody
              key={`rich-${current.id}`}
              noteId={current.id}
              value={current.body}
              images={current.images}
              bodyRef={bodyRef}
              saved={saved}
              showTip={showTip}
              hideTip={hideTip}
              onChange={(body) => {
                noteActions.setBody(current.id, body);
                flash();
              }}
              onAddImage={(imgId, dataUrl, nextBody) => {
                noteActions.addImage(current.id, imgId, dataUrl, nextBody);
                flash();
              }}
            />
          ) : (
            <RawMarkdownBody
              key={`raw-${current.id}`}
              noteId={current.id}
              value={current.body}
              bodyRef={bodyRef}
              saved={saved}
              showTip={showTip}
              hideTip={hideTip}
              onChange={(body) => {
                noteActions.setBody(current.id, body);
                flash();
              }}
              onAddImage={(imgId, dataUrl, nextBody) => {
                noteActions.addImage(current.id, imgId, dataUrl, nextBody);
                flash();
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/** Left column showing all saved notes with title, body preview, delete action, and "+ New note" footer. */
function NoteSidebar({
  items,
  activeId,
  onSelect,
  onCreate,
  onRemove,
}: {
  items: NoteItem[];
  activeId: string;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onRemove: (id: string) => void;
}) {
  return (
    <nav className="-ms-1 flex w-[150px] shrink-0 flex-col">
      <div className="flex-1 overflow-y-auto [scrollbar-width:none]">
        {items.map((item) => (
          <NoteRow key={item.id} item={item} active={item.id === activeId} onSelect={() => onSelect(item.id)} onRemove={() => onRemove(item.id)} />
        ))}
      </div>
      <button
        type="button"
        onClick={onCreate}
        className="pressable flex h-7 shrink-0 items-center gap-1.5 rounded-[8px] px-2 text-footnote text-label-3 outline-none hover:text-label-2 focus-visible:ring-1 focus-visible:ring-label-3/50"
      >
        <Plus size={12} weight="bold" /> {t("Neue Notiz")}
      </button>
    </nav>
  );
}

function NoteRow({ item, active, onSelect, onRemove }: { item: NoteItem; active: boolean; onSelect: () => void; onRemove: () => void }) {
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (!confirm) return;
    const id = window.setTimeout(() => setConfirm(false), 3000);
    return () => window.clearTimeout(id);
  }, [confirm]);

  const title = item.title.trim();
  const preview = notePreview(item);
  const empty = isEmptyNote(item);

  return (
    <motion.div layout="position" transition={springs.snappy} className="group relative">
      <button
        type="button"
        onClick={onSelect}
        aria-current={active ? "true" : undefined}
        className={`pressable relative flex w-full flex-col rounded-[8px] px-2 py-1.5 text-start outline-none focus-visible:ring-1 focus-visible:ring-label-3/50 ${
          active ? "text-label" : "text-label-3 hover:text-label-2"
        }`}
      >
        {active && <motion.span layoutId="active-note" className="absolute inset-0 rounded-[8px] bg-fill-2" transition={springs.snappy} />}
        <span dir="auto" className={`relative w-full truncate pe-5 text-body font-medium ${title ? "" : "text-label-3"}`}>
          {title || t("Ohne Titel")}
        </span>
        {preview && (
          <span dir="auto" className="relative w-full truncate text-caption text-label-3">
            {preview}
          </span>
        )}
      </button>
      <button
        type="button"
        aria-label={confirm ? t("Löschen?") : t("Notiz löschen")}
        onClick={(e) => {
          e.stopPropagation();
          if (empty || confirm) onRemove();
          else setConfirm(true);
        }}
        className={`pressable absolute top-1.5 end-1 flex h-[18px] items-center justify-center rounded-full text-caption transition-colors duration-150 outline-none ${
          confirm
            ? "border border-red/25 bg-red/15 px-1.5 font-medium text-red opacity-100 hover:bg-red/25 focus-visible:ring-1 focus-visible:ring-red/50"
            : "w-[18px] text-label-4 opacity-0 group-hover:opacity-100 hover:bg-fill-2 hover:text-label-2 focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-label-3/50"
        }`}
      >
        {confirm ? t("Löschen?") : <X size={11} weight="bold" />}
      </button>
    </motion.div>
  );
}

/** "Saved", shown for a moment after each change. */
function useSaved(): [boolean, () => void] {
  const [saved, setSaved] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return [
    saved,
    () => {
      setSaved(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setSaved(false), 1200);
    },
  ];
}

/** The bar under the note body: word count, horizontally scrollable WYSIWYG toolbar, and "Saved". */
function Foot({ text, saved, children }: { text: string; saved: boolean; children?: ReactNode }) {
  const words = useMemo(() => [...new Intl.Segmenter(locale(), { granularity: "word" }).segment(text)].filter((s) => s.isWordLike).length, [text]);
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 border-t border-separator/40 px-3 text-caption text-label-3">
      <span className="tabular shrink-0">
        {words} {words === 1 ? t("Wort") : t("Wörter")}
      </span>
      {children}
      <AnimatePresence>
        {saved && (
          <motion.span
            className="shrink-0"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1, transition: content.enter }}
            exit={{ opacity: 0, transition: { duration: 0.4 } }}
          >
            {t("Gespeichert")}
          </motion.span>
        )}
      </AnimatePresence>
    </div>
  );
}

type FormatState = {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikeThrough: boolean;
  heading: HeadingLevel;
  quote: boolean;
  code: boolean;
  list: "insertUnorderedList" | "insertOrderedList" | "check" | null;
};

const EMPTY_FORMAT: FormatState = {
  bold: false,
  italic: false,
  underline: false,
  strikeThrough: false,
  heading: null,
  quote: false,
  code: false,
  list: null,
};

/** Shared horizontally scrollable formatting toolbar with heading size dropdown, custom Crest tooltips, and native-safe image picker. */
function FormatToolbar({
  fmt,
  onCommand,
  onPickImage,
  showTip,
  hideTip,
}: {
  fmt: FormatState;
  onCommand: (command: string) => void;
  onPickImage: (picked: PickedImage) => void;
  showTip: (el: HTMLElement, label: string, hint?: string) => void;
  hideTip: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const { pickNative } = useImagePicker();
  const [headingMenu, setHeadingMenu] = useState<{ x: number; y: number } | null>(null);
  const mod = isMac ? "⌘" : "Ctrl+";
  const space = t("Leertaste");

  const handlePickImage = async () => {
    if (!isNative) {
      fileRef.current?.click();
      return;
    }
    const picked = await pickNative();
    if (picked) onPickImage(picked);
  };

  const btn = (command: string, label: string, hint: string, active: boolean, face: ReactNode, onClick?: (el: HTMLButtonElement) => void) => (
    <button
      key={command}
      type="button"
      aria-label={label}
      aria-pressed={active}
      aria-haspopup={command === "heading" ? "menu" : undefined}
      aria-expanded={command === "heading" ? headingMenu !== null : undefined}
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={(e) => {
        if (command === "heading" && headingMenu) return;
        showTip(e.currentTarget, label, hint || undefined);
      }}
      onMouseLeave={hideTip}
      onFocus={(e) => {
        if (command === "heading" && headingMenu) return;
        showTip(e.currentTarget, label, hint || undefined);
      }}
      onBlur={hideTip}
      onClick={(e) => {
        hideTip();
        if (onClick) onClick(e.currentTarget);
        else onCommand(command);
      }}
      className={`pressable grid h-5 min-w-5 shrink-0 place-items-center rounded-[5px] px-1 text-caption transition-colors duration-150 outline-none focus-visible:ring-1 focus-visible:ring-label-3/50 ${
        active ? "bg-fill-2 text-label" : "text-label-3 hover:bg-fill-2/60 hover:text-label-2"
      }`}
    >
      {face}
    </button>
  );

  const sep = (k: string) => <span key={k} aria-hidden className="mx-0.5 h-3 w-px shrink-0 bg-separator/60" />;

  return (
    <>
      <HeadingMenu
        anchor={headingMenu}
        active={fmt.heading}
        onPick={(cmd) => onCommand(cmd)}
        onClose={() => setHeadingMenu(null)}
      />
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) onPickImage({ source: f, name: f.name });
        }}
      />
      <div
        role="toolbar"
        aria-label={t("Textformatierung")}
        onScroll={() => {
          hideTip();
          setHeadingMenu(null);
        }}
        onWheel={(e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            e.currentTarget.scrollLeft += e.deltaY;
            e.preventDefault();
          }
        }}
        className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto py-0.5 [scrollbar-width:none]"
      >
        {btn("bold", t("Fett"), `${mod}B`, fmt.bold, <span className="font-bold">B</span>)}
        {btn("italic", t("Kursiv"), `${mod}I`, fmt.italic, <span className="italic">I</span>)}
        {btn("underline", t("Unterstrichen"), `${mod}U`, fmt.underline, <span className="underline">U</span>)}
        {btn("strikeThrough", t("Durchgestrichen"), `${mod}Shift+S`, fmt.strikeThrough, <span className="line-through">S</span>)}
        {btn(
          "heading",
          t("Überschrift"),
          `# .. ###### + ${space}`,
          fmt.heading !== null || headingMenu !== null,
          <span className="flex items-center gap-0.5 font-semibold">
            {fmt.heading ? `H${fmt.heading}` : "H"}
            <span className="text-[8px] opacity-60">▾</span>
          </span>,
          (el) => {
            if (headingMenu) {
              setHeadingMenu(null);
            } else {
              const r = el.getBoundingClientRect();
              setHeadingMenu({ x: r.left + r.width / 2, y: r.top });
            }
          },
        )}
        {sep("s1")}
        {btn("insertUnorderedList", t("Aufzählung"), `- + ${space}`, fmt.list === "insertUnorderedList", <ListBullets size={14} />)}
        {btn("insertOrderedList", t("Nummerierte Liste"), `1. + ${space}`, fmt.list === "insertOrderedList", <ListNumbers size={14} />)}
        {btn("check", t("Checkliste"), `[] + ${space} · ${mod}Enter ✓`, fmt.list === "check", <ListChecks size={14} />)}
        {sep("s2")}
        {btn("quote", t("Zitat"), `> + ${space}`, fmt.quote, <Quotes size={13} />)}
        {btn("code", t("Code"), `${mod}E`, fmt.code, <Code size={14} />)}
        {btn("image", t("Bild einfügen"), "", false, <ImageSquare size={14} />, () => void handlePickImage())}
        {btn("clear", t("Formatierung entfernen"), "", false, <Broom size={13} />)}
      </div>
    </>
  );
}

const exec = (command: string, value?: string) => document.execCommand(command, false, value);

/** The nearest element of that kind the caret is in, bounded to `root`. */
const insideIn = (root: HTMLElement | null, selector: string) => {
  const at = getSelection()?.anchorNode;
  const el = at instanceof Element ? at : at?.parentElement;
  const match = el?.closest(selector) ?? null;
  return match && root?.contains(match) ? match : null;
};

/** True when a collapsed caret sits at the very start of `li` (no text or image precedes it inside `li`). */
function atStartOfListItem(li: HTMLElement, sel: Selection): boolean {
  if (!sel.isCollapsed || !sel.anchorNode || !li.contains(sel.anchorNode)) return false;
  const r = document.createRange();
  r.setStart(li, 0);
  r.setEnd(sel.anchorNode, sel.anchorOffset);
  if (r.toString().replace(/\u200B/g, "").length > 0) return false;
  const frag = r.cloneContents();
  return !frag.querySelector("img, figure, ul, ol");
}

const ALLOWED_FORMATS = new Set(["formatBold", "formatItalic", "formatUnderline", "formatStrikeThrough", "formatIndent", "formatOutdent"]);

function unwrapElement(el: Element) {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) parent.insertBefore(el.firstChild, el);
  parent.removeChild(el);
}

function makeImgId(): string {
  return `i${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function imageFromClipboard(e: ClipboardEvent): File | null {
  for (const item of Array.from(e.clipboardData.items ?? [])) {
    if (item.type.startsWith("image/")) {
      const f = item.getAsFile();
      if (f) return f;
    }
  }
  for (const file of Array.from(e.clipboardData.files ?? [])) {
    if (file.type.startsWith("image/")) return file;
  }
  return null;
}

function imageFromDrop(e: DragEvent): File | null {
  for (const file of Array.from(e.dataTransfer.files ?? [])) {
    if (file.type.startsWith("image/")) return file;
  }
  return null;
}

function buildImageFigure(ref: string, dataUrl: string, alt: string): HTMLElement {
  const fig = document.createElement("figure");
  fig.className = "note-img-wrap";
  fig.contentEditable = "false";
  fig.setAttribute("data-note-img", ref);
  fig.setAttribute("data-note-alt", alt);
  const img = document.createElement("img");
  img.src = dataUrl;
  img.alt = alt;
  const actions = document.createElement("span");
  actions.className = "note-img-actions";
  actions.innerHTML =
    `<button type="button" class="note-img-btn" data-note-img-replace="1" aria-label="replace"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 6.5A5.5 5.5 0 0 0 3.7 4.2L2.5 5.5"/><path d="M2.5 2.5v3h3"/><path d="M2.5 9.5a5.5 5.5 0 0 0 9.8 2.3l1.2-1.3"/><path d="M13.5 13.5v-3h-3"/></svg></button>` +
    `<button type="button" class="note-img-btn note-img-del" data-note-img-del="1" aria-label="remove"><svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>`;
  fig.append(img, actions);
  return fig;
}

function headingLevelOf(el: Element | null): HeadingLevel {
  if (!el) return null;
  const n = Number(el.tagName[0] === "H" && el.tagName.length === 2 ? el.tagName[1] : 0);
  return n >= 1 && n <= 6 ? (n as HeadingLevel) : null;
}

/**
 * WYSIWYG note body editor: H1/H2/H3 headings, bold, italic, underline, strikethrough, lists, checklist, quote, inline/fenced code, links, and local images.
 * Stored as plain-text Markdown (richHtml.ts) and remounted per note id (`key`).
 */
function RichBody({
  noteId,
  value,
  images,
  bodyRef,
  saved,
  showTip,
  hideTip,
  onChange,
  onAddImage,
}: {
  noteId: string;
  value: string;
  images?: Record<string, string>;
  bodyRef: RefObject<HTMLElement | null>;
  saved: boolean;
  showTip: (el: HTMLElement, label: string, hint?: string) => void;
  hideTip: () => void;
  onChange: (value: string) => void;
  onAddImage: (imgId: string, dataUrl: string, nextBody: string) => void;
}) {
  const scale = useToolText("notes");
  const [fmt, setFmt] = useState<FormatState>(EMPTY_FORMAT);
  const field = useRef<HTMLDivElement>(null);
  const replaceFileRef = useRef<HTMLInputElement>(null);
  const replacingFigureRef = useRef<HTMLElement | null>(null);
  const { pickNative } = useImagePicker();
  const latestOnChange = useRef(onChange);
  latestOnChange.current = onChange;
  const latestOnAddImage = useRef(onAddImage);
  latestOnAddImage.current = onAddImage;

  const look = () => {
    const root = field.current;
    const sel = getSelection();
    if (!root || !sel?.anchorNode || !root.contains(sel.anchorNode)) {
      setFmt(EMPTY_FORMAT);
      return;
    }
    const list = insideIn(root, "ul, ol");
    const listKind = !list ? null : list.tagName === "OL" ? "insertOrderedList" : list.hasAttribute("data-check") ? "check" : "insertUnorderedList";
    setFmt({
      bold: document.queryCommandState("bold"),
      italic: document.queryCommandState("italic"),
      underline: document.queryCommandState("underline"),
      strikeThrough: document.queryCommandState("strikeThrough"),
      heading: headingLevelOf(insideIn(root, "h1, h2, h3, h4, h5, h6")),
      quote: insideIn(root, "blockquote") !== null,
      code: insideIn(root, "code") !== null,
      list: listKind,
    });
  };

  const save = () => {
    if (!field.current) return;
    latestOnChange.current(richToText(field.current.innerHTML));
    look();
  };

  const ensureFocus = () => {
    const root = field.current;
    if (!root) return false;
    const sel = getSelection();
    if (!sel?.anchorNode || !root.contains(sel.anchorNode)) {
      root.focus();
      const range = document.createRange();
      range.selectNodeContents(root);
      range.collapse(false);
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
    return true;
  };

  const applyReplacementToFigure = async (fig: HTMLElement, picked: PickedImage) => {
    const dataUrl = await compressNoteImage(picked.source);
    if (!dataUrl || !field.current || !field.current.contains(fig)) return;
    const imgId = makeImgId();
    const ref = `note-img:${imgId}`;
    const alt = (picked.name || "").replace(/\.[^.]+$/, "").replace(/[\[\]\r\n]/g, "").trim();
    fig.setAttribute("data-note-img", ref);
    fig.setAttribute("data-note-alt", alt);
    const img = fig.querySelector("img");
    if (img) {
      img.src = dataUrl;
      img.alt = alt;
    }
    const nextBody = richToText(field.current.innerHTML);
    latestOnAddImage.current(imgId, dataUrl, nextBody);
    look();
  };

  const handleReplaceImage = async (fig: HTMLElement) => {
    hideTip();
    if (!isNative) {
      replacingFigureRef.current = fig;
      replaceFileRef.current?.click();
      return;
    }
    const picked = await pickNative();
    if (picked) await applyReplacementToFigure(fig, picked);
  };

  const insertImageFile = async (picked: PickedImage) => {
    const dataUrl = await compressNoteImage(picked.source);
    if (!dataUrl || !field.current) return;
    const imgId = makeImgId();
    const ref = `note-img:${imgId}`;
    const alt = (picked.name || "").replace(/\.[^.]+$/, "").replace(/[\[\]\r\n]/g, "").trim();

    ensureFocus();
    const root = field.current;
    const fig = buildImageFigure(ref, dataUrl, alt);
    const after = document.createElement("div");
    after.appendChild(document.createElement("br"));

    const block = insideIn(root, "div, p, h1, h2, h3, h4, h5, h6, blockquote, pre, ul, ol");
    if (block && block.parentNode === root) {
      root.insertBefore(fig, block.nextSibling);
      root.insertBefore(after, fig.nextSibling);
    } else {
      root.append(fig, after);
    }

    const sel = getSelection();
    if (sel) {
      const r = document.createRange();
      r.setStart(after, 0);
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
    }
    const nextBody = richToText(root.innerHTML);
    latestOnAddImage.current(imgId, dataUrl, nextBody);
    look();
  };

  const toggleInlineCode = () => {
    const root = field.current;
    if (!root) return;
    const existing = insideIn(root, "code");
    if (existing) {
      unwrapElement(existing);
      return;
    }
    const sel = getSelection();
    if (!sel?.rangeCount) return;
    const range = sel.getRangeAt(0);
    if (!root.contains(range.commonAncestorContainer)) return;
    const code = document.createElement("code");
    if (range.collapsed) {
      const node = document.createTextNode("\u200B");
      code.appendChild(node);
      range.insertNode(code);
      const next = document.createRange();
      next.setStart(node, 1);
      next.collapse(true);
      sel.removeAllRanges();
      sel.addRange(next);
    } else {
      code.textContent = range.toString();
      range.deleteContents();
      range.insertNode(code);
      const next = document.createRange();
      next.selectNodeContents(code);
      sel.removeAllRanges();
      sel.addRange(next);
    }
  };

  const run = (command: string) => {
    if (!ensureFocus()) return;
    const root = field.current!;
    const list = insideIn(root, "ul, ol");
    const checks = list?.matches("ul[data-check]") ? list : null;

    if (command === "bold" || command === "italic" || command === "underline" || command === "strikeThrough") {
      exec(command);
    } else if (/^heading[1-6]$/.test(command)) {
      const level = command.slice("heading".length);
      const wantTag = `H${level}`;
      const curHeading = insideIn(root, "h1, h2, h3, h4, h5, h6");
      exec("formatBlock", curHeading?.tagName === wantTag ? "div" : `h${level}`);
    } else if (command === "paragraph") {
      if (insideIn(root, "h1, h2, h3, h4, h5, h6, blockquote")) exec("formatBlock", "div");
    } else if (command === "quote") {
      exec("formatBlock", insideIn(root, "blockquote") ? "div" : "blockquote");
    } else if (command === "code") {
      toggleInlineCode();
    } else if (command === "clear") {
      exec("removeFormat");
      const code = insideIn(root, "code");
      if (code) unwrapElement(code);
      if (insideIn(root, "h1, h2, h3, h4, h5, h6, blockquote")) exec("formatBlock", "div");
    } else if (command === "check") {
      if (checks || list?.tagName !== "UL") exec("insertUnorderedList");
      if (!checks) insideIn(root, "ul")?.setAttribute("data-check", "");
    } else if (command === "insertUnorderedList" && checks) {
      checks.removeAttribute("data-check");
      checks.querySelectorAll(":scope > li[data-done]").forEach((li) => li.removeAttribute("data-done"));
    } else {
      exec(command);
    }
    save();
  };

  const tick = (li: Element) => {
    li.toggleAttribute("data-done");
    save();
  };

  const copy = (e: ClipboardEvent) => {
    const sel = getSelection();
    if (!sel?.rangeCount || sel.isCollapsed) return false;
    const range = sel.getRangeAt(0);
    const from = range.commonAncestorContainer;
    const box = document.createElement("div");
    const list = from instanceof HTMLUListElement || from instanceof HTMLOListElement ? box.appendChild(from.cloneNode(false)) : box;
    list.appendChild(range.cloneContents());
    e.preventDefault();
    e.clipboardData.setData("text/plain", richToText(box.innerHTML));
    return true;
  };

  useLayoutEffect(() => {
    const el = field.current!;
    bodyRef.current = el;
    const found = notes.get().notes.find((n) => n.id === noteId);
    el.innerHTML = richToHtml(found?.body ?? "", found?.images ?? images);
    const typed = (e: InputEvent) => {
      if (e.inputType.startsWith("format") && !ALLOWED_FORMATS.has(e.inputType)) return e.preventDefault();
      if (e.inputType.startsWith("insert") && el.innerText.length >= BODY_LIMIT) return e.preventDefault();
      const sel = getSelection();
      if (e.inputType !== "insertText" || e.data !== " " || !sel?.isCollapsed || insideIn(el, "li")) return;
      const line = insideIn(el, "div, h1, h2, h3, h4, h5, h6, blockquote");
      const before = document.createRange();
      before.setStart(line && line !== el ? line : el, 0);
      before.setEnd(sel.anchorNode!, sel.anchorOffset);
      const command = richLineStart(before.toString());
      if (!command) return;
      e.preventDefault();
      sel.setBaseAndExtent(before.startContainer, before.startOffset, before.endContainer, before.endOffset);
      exec("delete");
      run(command);
    };
    el.addEventListener("beforeinput", typed);
    return () => {
      el.removeEventListener("beforeinput", typed);
      if (bodyRef.current === el) bodyRef.current = null;
    };
  }, [noteId]);

  return (
    <>
      <input
        ref={replaceFileRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          const fig = replacingFigureRef.current;
          e.target.value = "";
          replacingFigureRef.current = null;
          if (f && fig) void applyReplacementToFigure(fig, { source: f, name: f.name });
        }}
      />
      <div className="relative flex min-h-0 flex-1">
        <div
          ref={field}
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline
          aria-label={t("Notiz")}
          dir="auto"
          spellCheck
          onInput={(e) => {
            if ((e.nativeEvent as InputEvent).inputType === "insertParagraph") insideIn(field.current, "li")?.removeAttribute("data-done");
            const code = insideIn(field.current, "code");
            if (code && code.textContent && code.textContent.length > 1 && code.textContent.includes("\u200B")) {
              code.textContent = code.textContent.replace(/\u200B/g, "");
              const sel = getSelection();
              if (sel) {
                const r = document.createRange();
                r.selectNodeContents(code);
                r.collapse(false);
                sel.removeAllRanges();
                sel.addRange(r);
              }
            }
            save();
          }}
          onKeyUp={look}
          onMouseUp={look}
          onFocus={look}
          onMouseOver={(e) => {
            const target = e.target instanceof Element ? e.target : null;
            const repBtn = target?.closest("[data-note-img-replace]") as HTMLElement | null;
            if (repBtn) {
              showTip(repBtn, t("Bild ersetzen"));
              return;
            }
            const delBtn = target?.closest("[data-note-img-del]") as HTMLElement | null;
            if (delBtn) {
              showTip(delBtn, t("Bild entfernen"));
            }
          }}
          onMouseOut={(e) => {
            const target = e.target instanceof Element ? e.target : null;
            const related = e.relatedTarget instanceof Element ? e.relatedTarget : null;
            const fromBtn = target?.closest("[data-note-img-replace], [data-note-img-del]");
            if (fromBtn && (!related || !fromBtn.contains(related))) hideTip();
          }}
          onClick={(e) => {
            const target = e.target instanceof Element ? e.target : null;
            const repBtn = target?.closest("[data-note-img-replace]");
            if (repBtn) {
              e.preventDefault();
              const fig = repBtn.closest("figure") as HTMLElement | null;
              if (fig) void handleReplaceImage(fig);
              return;
            }
            const delBtn = target?.closest("[data-note-img-del]");
            if (delBtn) {
              e.preventDefault();
              hideTip();
              delBtn.closest("figure")?.remove();
              save();
            }
          }}
          onMouseDown={(e) => {
            const target = e.target instanceof Element ? e.target : null;
            if (target?.closest("[data-note-img-del], [data-note-img-replace]")) {
              e.preventDefault();
              return;
            }
            const li = e.target instanceof HTMLLIElement && e.target.parentElement?.matches("ul[data-check]") ? e.target : null;
            if (!li) return;
            const box = li.getBoundingClientRect();
            const rtl = getComputedStyle(li).direction === "rtl";
            if ((rtl ? box.right - e.clientX : e.clientX - box.left) > 22 * scale) return;
            e.preventDefault();
            tick(li);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              e.currentTarget.blur();
              return;
            }
            if (e.nativeEvent.isComposing) return;
            const primary = isMac ? e.metaKey : e.ctrlKey;
            const key = e.key.toLowerCase();
            if (primary && !e.altKey) {
              if (e.shiftKey && key === "s") {
                e.preventDefault();
                return run("strikeThrough");
              }
              if (!e.shiftKey && key === "e") {
                e.preventDefault();
                return run("code");
              }
            }
            const li = insideIn(field.current, "li") as HTMLElement | null;
            if (e.key === "Enter" && primary && li?.parentElement?.matches("ul[data-check]")) {
              e.preventDefault();
              return tick(li);
            }
            if (e.key === "Backspace" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && li) {
              const sel = getSelection();
              if (sel && atStartOfListItem(li, sel)) {
                e.preventDefault();
                const parentList = li.parentElement;
                const isNested = Boolean(parentList?.parentElement?.closest("ul, ol"));
                if (isNested) {
                  exec("outdent");
                  if (field.current?.contains(li)) {
                    const r = document.createRange();
                    r.setStart(li, 0);
                    r.collapse(true);
                    sel.removeAllRanges();
                    sel.addRange(r);
                  }
                  const list = insideIn(field.current, "ul");
                  if (list?.parentElement?.closest("ul, ol")?.hasAttribute("data-check")) list.setAttribute("data-check", "");
                } else {
                  exec(parentList?.tagName === "OL" ? "insertOrderedList" : "insertUnorderedList");
                }
                save();
                return;
              }
            }
            if (e.ctrlKey || e.altKey || e.metaKey || e.key !== "Tab") return;
            e.preventDefault();
            if (li) {
              if (e.shiftKey && !li.parentElement?.parentElement?.closest("ul, ol")) return;
              exec(e.shiftKey ? "outdent" : "indent");
              const list = insideIn(field.current, "ul");
              if (list?.parentElement?.closest("ul, ol")?.hasAttribute("data-check")) list.setAttribute("data-check", "");
              save();
              return;
            }
            if (!e.shiftKey) {
              exec("insertText", "  ");
              save();
              return;
            }
            const sel = getSelection();
            if (sel?.isCollapsed && sel.anchorNode?.nodeType === Node.TEXT_NODE) {
              const node = sel.anchorNode as Text;
              const off = sel.anchorOffset;
              const before = node.data.slice(0, off);
              const rm = before.endsWith("  ") ? 2 : before.endsWith(" ") || before.endsWith("\t") ? 1 : 0;
              if (rm > 0) {
                const r = document.createRange();
                r.setStart(node, off - rm);
                r.setEnd(node, off);
                sel.removeAllRanges();
                sel.addRange(r);
                exec("delete");
                save();
              }
            }
          }}
          onCopy={copy}
          onCut={(e) => copy(e) && exec("delete")}
          onPaste={(e) => {
            const img = imageFromClipboard(e);
            if (img) {
              e.preventDefault();
              void insertImageFile({ source: img, name: img.name });
              return;
            }
            e.preventDefault();
            const room = BODY_LIMIT - e.currentTarget.innerText.length;
            if (room > 0) exec("insertText", e.clipboardData.getData("text/plain").slice(0, room));
          }}
          onDragOver={(e) => {
            if (Array.from(e.dataTransfer.types ?? []).includes("Files")) e.preventDefault();
          }}
          onDrop={(e) => {
            e.preventDefault();
            const img = imageFromDrop(e);
            if (img) void insertImageFile({ source: img, name: img.name });
          }}
          style={{ fontSize: `calc(var(--text-body) * ${scale})`, lineHeight: `calc(var(--text-body--line-height) * ${scale})` }}
          className="note-text min-h-0 min-w-0 flex-1 overflow-y-auto px-3 py-2 text-body break-words whitespace-pre-wrap text-label outline-none [scrollbar-width:none]"
        />
        {value === "" && (
          <span
            aria-hidden
            style={{ fontSize: `calc(var(--text-body) * ${scale})`, lineHeight: `calc(var(--text-body--line-height) * ${scale})` }}
            className="pointer-events-none absolute start-3 top-2 text-body text-label-4"
          >
            {t("Schnelle Notiz …")}
          </span>
        )}
      </div>
      <Foot text={stripFormatting(value)} saved={saved}>
        <FormatToolbar fmt={fmt} onCommand={run} onPickImage={(p) => void insertImageFile(p)} showTip={showTip} hideTip={hideTip} />
      </Foot>
    </>
  );
}

/** Raw Markdown source editor used when Markdown preview is toggled off. All toolbar buttons and image paste/drop work here too. */
function RawMarkdownBody({
  value,
  bodyRef,
  saved,
  showTip,
  hideTip,
  onChange,
  onAddImage,
}: {
  noteId: string;
  value: string;
  bodyRef: RefObject<HTMLElement | null>;
  saved: boolean;
  showTip: (el: HTMLElement, label: string, hint?: string) => void;
  hideTip: () => void;
  onChange: (value: string) => void;
  onAddImage: (imgId: string, dataUrl: string, nextBody: string) => void;
}) {
  const scale = useToolText("notes");
  const area = useRef<HTMLTextAreaElement>(null);

  const applyEdit = (edit: ReturnType<typeof applyMarkdownCommand>) => {
    const field = area.current;
    if (!field || !edit) return;
    field.focus();
    field.setSelectionRange(edit.from, edit.to);
    if (!document.execCommand(edit.insert ? "insertText" : "delete", false, edit.insert)) {
      field.setRangeText(edit.insert, edit.from, edit.to);
      onChange(field.value);
    }
    field.setSelectionRange(edit.start, edit.end);
  };

  const runCommand = (command: string) => {
    const field = area.current;
    if (!field) return;
    applyEdit(applyMarkdownCommand(field.value, field.selectionStart, field.selectionEnd, command));
  };

  const insertImageFile = async (picked: PickedImage) => {
    const dataUrl = await compressNoteImage(picked.source);
    const field = area.current;
    if (!dataUrl || !field) return;
    const imgId = makeImgId();
    const ref = `note-img:${imgId}`;
    const alt = (picked.name || "").replace(/\.[^.]+$/, "");
    const edit = insertMarkdownImage(field.value, field.selectionStart, field.selectionEnd, ref, alt);
    const nextBody = field.value.slice(0, edit.from) + edit.insert + field.value.slice(edit.to);
    onAddImage(imgId, dataUrl, nextBody);
    window.requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(edit.start, edit.end);
    });
  };

  return (
    <>
      <textarea
        ref={(el) => {
          area.current = el;
          bodyRef.current = el;
        }}
        value={value}
        maxLength={BODY_LIMIT}
        dir="auto"
        placeholder={t("Schnelle Notiz …")}
        onChange={(e) => onChange(e.target.value)}
        onPaste={(e) => {
          const img = imageFromClipboard(e);
          if (img) {
            e.preventDefault();
            void insertImageFile({ source: img, name: img.name });
          }
        }}
        onDragOver={(e) => {
          if (Array.from(e.dataTransfer.types ?? []).includes("Files")) e.preventDefault();
        }}
        onDrop={(e) => {
          e.preventDefault();
          const img = imageFromDrop(e);
          if (img) void insertImageFile({ source: img, name: img.name });
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            e.currentTarget.blur();
            return;
          }
          if (e.nativeEvent.isComposing) return;
          const primary = isMac ? e.metaKey : e.ctrlKey;
          const key = e.key.toLowerCase();
          if (primary && !e.altKey) {
            if (!e.shiftKey && key === "b") {
              e.preventDefault();
              return runCommand("bold");
            }
            if (!e.shiftKey && key === "i") {
              e.preventDefault();
              return runCommand("italic");
            }
            if (!e.shiftKey && key === "u") {
              e.preventDefault();
              return runCommand("underline");
            }
            if (e.shiftKey && key === "s") {
              e.preventDefault();
              return runCommand("strikeThrough");
            }
            if (!e.shiftKey && key === "e") {
              e.preventDefault();
              return runCommand("code");
            }
          }
          if (e.ctrlKey || e.altKey || e.metaKey) return;
          const field = e.currentTarget;
          const edit = listEdit(field.value, field.selectionStart, field.selectionEnd, e.key, e.shiftKey);
          if (edit) {
            e.preventDefault();
            applyEdit(edit);
            return;
          }
          if (e.key === "Tab") {
            e.preventDefault();
            applyEdit(tabMarkdownEdit(field.value, field.selectionStart, field.selectionEnd, e.shiftKey));
          }
        }}
        style={{ fontSize: `calc(var(--text-body) * ${scale})`, lineHeight: `calc(var(--text-body--line-height) * ${scale})` }}
        className="min-h-0 flex-1 resize-none bg-transparent px-3 py-2 font-mono text-body text-label outline-none [scrollbar-width:none] placeholder:font-sans placeholder:text-label-4"
      />
      <Foot text={stripFormatting(value)} saved={saved}>
        <FormatToolbar fmt={EMPTY_FORMAT} onCommand={runCommand} onPickImage={(p) => void insertImageFile(p)} showTip={showTip} hideTip={hideTip} />
      </Foot>
    </>
  );
}
