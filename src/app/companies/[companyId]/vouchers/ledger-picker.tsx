"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { cn } from "@/lib/utils";
import { searchLedgers, type LedgerChoice } from "./entry-model";

/**
 * The look of one cell input of the entry grid. On a narrow screen it is an ordinary bordered 44px control (the row is
 * a small card); once the grid is wide enough to be a table (container query `@2xl`) it is a borderless 36px cell of
 * that table, with an inset focus ring so a neighbouring cell is never overpainted. `scroll-mb-*` keeps a focused cell
 * clear of the sticky totals bar when the browser scrolls it into view.
 */
export const CELL_INPUT = cn(
  "border-input bg-card text-foreground placeholder:text-muted-foreground/80 block h-11 w-full scroll-mb-40 rounded-lg border px-3 text-sm outline-none transition-colors",
  "focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 aria-invalid:border-destructive",
  "@2xl:h-9 @2xl:rounded-none @2xl:border-0 @2xl:bg-transparent @2xl:px-2.5 @2xl:text-[13px]",
  "@2xl:focus-visible:bg-card @2xl:focus-visible:ring-2 @2xl:focus-visible:ring-ring @2xl:focus-visible:ring-inset",
  "@2xl:aria-invalid:bg-danger-soft @2xl:aria-invalid:ring-1 @2xl:aria-invalid:ring-destructive/60 @2xl:aria-invalid:ring-inset",
);

/** About the height of the list (`max-h-72` plus its border and margin). */
const LIST_HEIGHT = 300;

/**
 * A ledger picker with typeahead (the ARIA 1.2 combobox pattern with a list of options).
 *
 *  - Type to filter by name, code or group path; each option shows the ledger, its code and its group path.
 *  - ArrowDown / ArrowUp move through the list, Enter (or Tab) picks the highlighted ledger, Escape closes the list.
 *  - The list opens when you type, press ArrowDown or click; it never opens just because you tabbed past.
 *  - It opens upwards when there is no room below (near the bottom of the screen, above the totals bar).
 *  - The choice is the ledger's id; what is typed is only a search. Typing again clears the choice, so a name that
 *    does not match a ledger can never be saved by accident.
 */
export function LedgerPicker({
  id,
  options,
  value,
  fallbackLabel,
  invalid,
  describedBy,
  dataLine,
  onSelect,
  onPicked,
  cell = "ledger",
  noun = "ledger",
  placeholder = "Type to find a ledger",
  emptyHint = "New ledgers are added in Accounts.",
}: {
  id: string;
  options: readonly LedgerChoice[];
  /** The chosen ledger's id, or "". */
  value: string;
  /** Name to show when `value` is not among `options` (an inactive ledger on a saved draft). */
  fallbackLabel: string;
  invalid: boolean;
  describedBy?: string;
  /** Marks the input for focus management by the grid. */
  dataLine: string;
  onSelect: (ledgerId: string) => void;
  /** Called after a ledger was picked from the list, so the grid can move on to the next cell. */
  onPicked: () => void;
  /** The cell name the grid's keyboard handling looks for ("ledger"); the invoice grid reuses this picker for items. */
  cell?: string;
  /** What the options are called in the texts ("ledger"). */
  noun?: string;
  /** The hint inside the empty field ("Type to find a ledger"). */
  placeholder?: string;
  /** What to do when nothing matches ("New ledgers are added in Accounts."). */
  emptyHint?: string;
}) {
  const listId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const selected = options.find((o) => o.id === value);
  const labelOf = (o: LedgerChoice | undefined) => (o ? o.name : value ? fallbackLabel : "");
  const [text, setText] = useState(labelOf(selected));
  const [open, setOpen] = useState(false);
  const [upwards, setUpwards] = useState(false);
  // -1: nothing is highlighted yet (the list was opened without typing); typing highlights the first match.
  const [active, setActive] = useState(-1);

  // Showing the whole list when the field holds a chosen ledger's own name makes it easy to pick a different one.
  const query = selected && text === selected.name ? "" : text;
  const results = searchLedgers(options, query);
  const current = active >= 0 ? results[Math.min(active, results.length - 1)] : undefined;
  const optionId = (ledgerId: string) => `${listId}-${ledgerId}`;
  const notInList = value !== "" && !selected;
  const currentId = open && current ? current.id : null;

  // Keep the highlighted option in view while moving through a long list with the arrow keys.
  useEffect(() => {
    if (!currentId) return;
    document.getElementById(`${listId}-${currentId}`)?.scrollIntoView({ block: "nearest" });
  }, [currentId, listId]);

  /**
   * Open downwards unless the list would run past the bottom of the screen and there is more room above. (The list is
   * drawn over the sticky totals bar, so the bar needs no allowance.)
   */
  function placeList() {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect) return;
    const below = window.innerHeight - rect.bottom;
    setUpwards(below < LIST_HEIGHT && rect.top > below);
  }

  function openList() {
    placeList();
    // With a ledger already chosen, start on it so Enter keeps it and the arrows move from it.
    setActive(query === "" ? results.findIndex((o) => o.id === value) : 0);
    setOpen(true);
  }

  function choose(option: LedgerChoice) {
    setText(option.name);
    setOpen(false);
    onSelect(option.id);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      // Alt+Arrow and the like belong to the browser; plain arrows (also Shift) drive the list.
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      if (!open) openList();
      else setActive((i) => Math.min(i + 1, Math.max(results.length - 1, 0)));
    } else if (event.key === "ArrowUp") {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      if (open) setActive((i) => Math.max(i - 1, 0));
    } else if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    } else if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && open && current) {
      event.preventDefault();
      choose(current);
      onPicked();
    } else if (event.key === "Tab" && open && current && value !== current.id && query.trim() !== "") {
      // Tab accepts the highlighted match of what was typed and moves on, as Enter does.
      choose(current);
    }
  }

  return (
    <div ref={wrapRef} className="relative">
      <input
        id={id}
        data-line={dataLine}
        data-cell={cell}
        role="combobox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={open && current ? optionId(current.id) : undefined}
        aria-invalid={invalid || notInList || (value === "" && text.trim() !== "" && !open) ? true : undefined}
        aria-describedby={describedBy}
        autoComplete="off"
        spellCheck={false}
        value={text}
        title={selected ? `${selected.name}: ${selected.path}` : undefined}
        placeholder={placeholder}
        className={CELL_INPUT}
        onChange={(event) => {
          setText(event.target.value);
          if (!open) placeList();
          setOpen(true);
          setActive(0);
          if (value !== "") onSelect("");
        }}
        onClick={() => {
          if (!open) openList();
        }}
        onFocus={(event) => event.currentTarget.select()}
        onBlur={() => {
          setOpen(false);
          // A chosen ledger always shows its own name again; text that matches nothing stays visible and flagged.
          if (selected) setText(selected.name);
        }}
        onKeyDown={onKeyDown}
      />
      {notInList ? (
        <p className="text-destructive px-1 pt-1 text-xs @2xl:px-2.5">
          This {noun} is no longer active. Choose another.
        </p>
      ) : null}
      {open ? (
        <ul
          id={listId}
          role="listbox"
          aria-label={`Matching ${noun}s`}
          className={cn(
            "bg-popover text-popover-foreground absolute left-0 z-30 max-h-72 w-full min-w-72 overflow-y-auto rounded-lg border p-1 shadow-md @2xl:min-w-80",
            upwards ? "bottom-full mb-1" : "top-full mt-1",
          )}
        >
          {results.length === 0 ? (
            <li role="presentation" className="text-muted-foreground px-3 py-2 text-sm">
              No {noun} matches &ldquo;{text.trim()}&rdquo;. {emptyHint}
            </li>
          ) : (
            results.map((option, index) => {
              const isActive = option.id === current?.id;
              return (
                <li
                  key={option.id}
                  id={optionId(option.id)}
                  role="option"
                  aria-selected={isActive}
                  // Keep the focus in the input: choosing with the mouse must not blur it first.
                  onMouseDown={(event) => event.preventDefault()}
                  // Only a real pointer movement (not the browser repeating one after the list scrolled) changes the highlight.
                  onMouseMove={(event) => {
                    if (!isActive && (event.movementX !== 0 || event.movementY !== 0)) setActive(index);
                  }}
                  onClick={() => {
                    choose(option);
                    onPicked();
                  }}
                  className={cn(
                    "flex cursor-pointer items-baseline justify-between gap-3 rounded-md border-l-2 border-transparent px-2.5 py-1.5 text-[13px]",
                    isActive && "border-primary bg-accent",
                  )}
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{option.name}</span>
                    <span className="text-muted-foreground block truncate text-xs">{option.path}</span>
                  </span>
                  {option.code ? (
                    <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{option.code}</span>
                  ) : null}
                </li>
              );
            })
          )}
        </ul>
      ) : null}
    </div>
  );
}
