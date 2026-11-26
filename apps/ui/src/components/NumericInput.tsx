import React, { useEffect, useRef, useState } from 'react';

interface NumericInputProps {
  /** Value always stored internally in millimeters */
  valueMm: number;
  onCommitMm: (newValueMm: number) => void;
  minMm?: number;
  maxMm?: number;
  /** Display divisor: 1 for mm, 25.4 for inches */
  unitDivisor?: number;
  decimals?: number;
  className?: string;
  ariaLabel?: string;
}

/**
 * Friction-free numeric input:
 * - Never clobbers typing mid-edit (commits on Enter or Blur).
 * - Click-and-drag highlights text cleanly instead of dragging text out of the box.
 * - Tabbing into the box selects all automatically; double-clicking selects all.
 */
export const NumericInput: React.FC<NumericInputProps> = ({
  valueMm,
  onCommitMm,
  minMm = 0.5,
  maxMm = 5000,
  unitDivisor = 1,
  decimals = 1,
  className = '',
  ariaLabel,
}) => {
  const formatDisplay = (mm: number) => {
    const scaled = mm / unitDivisor;
    const rounded = Number(scaled.toFixed(decimals));
    return String(rounded);
  };

  const [draft, setDraft] = useState<string>(() => formatDisplay(valueMm));
  const [focused, setFocused] = useState(false);
  const pointerDownRef = useRef(false);

  useEffect(() => {
    if (!focused) {
      setDraft(formatDisplay(valueMm));
    }
  }, [valueMm, unitDivisor, decimals, focused]);

  const commit = (raw: string) => {
    const parsed = parseFloat(raw.trim());
    if (!Number.isFinite(parsed)) {
      setDraft(formatDisplay(valueMm));
      return;
    }
    const mm = Math.min(maxMm, Math.max(minMm, parsed * unitDivisor));
    const cleanMm = Math.round(mm * 100) / 100;
    onCommitMm(cleanMm);
    setDraft(formatDisplay(cleanMm));
  };

  return (
    <input
      type="text"
      inputMode="decimal"
      draggable={false}
      aria-label={ariaLabel}
      value={draft}
      onDragStart={(e) => e.preventDefault()}
      onMouseDown={() => {
        pointerDownRef.current = true;
      }}
      onMouseUp={() => {
        pointerDownRef.current = false;
      }}
      onFocus={(e) => {
        setFocused(true);
        // Only auto-select all on keyboard Tab focus — never hijack mouse click-and-drag selection!
        if (!pointerDownRef.current) {
          e.currentTarget.select();
        }
      }}
      onDoubleClick={(e) => {
        e.currentTarget.select();
      }}
      onChange={(e) => {
        const v = e.target.value;
        if (/^-?\d*\.?\d*$/.test(v)) {
          setDraft(v);
        }
      }}
      onBlur={() => {
        pointerDownRef.current = false;
        setFocused(false);
        commit(draft);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          setDraft(formatDisplay(valueMm));
          setFocused(false);
          e.currentTarget.blur();
        }
      }}
      className={`select-text ${className}`}
    />
  );
};
