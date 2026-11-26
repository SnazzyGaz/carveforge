import React, { useState, useRef, useLayoutEffect, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { HelpCircle } from 'lucide-react';

export type TooltipTopic =
  | 'black_clip'
  | 'smooth'
  | 'stepover'
  | 'rest_machining'
  | 'tapered_ball_nose'
  | 'chipload'
  | 'clamps'
  | 'wcs_origin';

const TOPICS: Record<TooltipTopic, { title: string; body: string; svg: React.ReactNode }> = {
  black_clip: {
    title: 'Black-Point Zero-Plane Clip',
    body: 'Flattens noisy dark background pixels to a clean floor plane so your router does not waste hours cutting uneven dust at the bottom.',
    svg: (
      <svg viewBox="0 0 120 44" className="w-full h-11 rounded bg-slate-950 border border-slate-800">
        <path d="M4,34 L22,30 L32,33 L46,12 L64,8 L82,14 L92,31 L108,29 L116,33" fill="none" stroke="#64748b" strokeWidth="1.5" strokeDasharray="3 2" />
        <line x1="4" y1="28" x2="116" y2="28" stroke="#f59e0b" strokeWidth="1" strokeDasharray="2 2" />
        <path d="M4,36 L36,36 L46,12 L64,8 L82,14 L92,36 L116,36" fill="none" stroke="#38bdf8" strokeWidth="2" />
      </svg>
    ),
  },
  smooth: {
    title: 'Edge-Preserving De-Terracing',
    body: 'Eliminates stair-step contour lines from 8-bit images while keeping crisp relief ridges sharp.',
    svg: (
      <svg viewBox="0 0 120 44" className="w-full h-11 rounded bg-slate-950 border border-slate-800">
        <path d="M8,36 L22,36 L22,28 L38,28 L38,20 L54,20 L54,12 L72,12" fill="none" stroke="#f87171" strokeWidth="1.5" />
        <path d="M8,36 C26,34 42,16 72,12 C90,10 100,28 112,34" fill="none" stroke="#34d399" strokeWidth="2" />
      </svg>
    ),
  },
  stepover: {
    title: 'Finishing Stepover %',
    body: 'Distance between side-by-side passes as a % of tip diameter. 8–12% yields a smooth carved surface needing minimal sanding.',
    svg: (
      <svg viewBox="0 0 120 44" className="w-full h-11 rounded bg-slate-950 border border-slate-800">
        <path d="M8,34 Q22,20 36,34 Q50,20 64,34" fill="none" stroke="#f59e0b" strokeWidth="1.8" />
        <path d="M74,34 Q80,29 86,34 Q92,29 98,34 Q104,29 110,34" fill="none" stroke="#38bdf8" strokeWidth="2" />
        <text x="16" y="14" fill="#fbbf24" fontSize="8">35% (Rough)</text>
        <text x="72" y="14" fill="#38bdf8" fontSize="8">10% (Smooth)</text>
      </svg>
    ),
  },
  rest_machining: {
    title: 'Automatic Rest Machining',
    body: 'Simulates what the roughing bit left behind and skips already-cleared areas with the fine finishing bit — often cutting carve time by 40–70%.',
    svg: (
      <svg viewBox="0 0 120 44" className="w-full h-11 rounded bg-slate-950 border border-slate-800">
        <rect x="6" y="28" width="108" height="10" fill="#1e293b" />
        <path d="M6,28 L34,28 L34,14 L86,14 L86,28 L114,28" fill="none" stroke="#60a5fa" strokeWidth="2" />
        <path d="M32,14 L42,10 L78,10 L88,14" fill="none" stroke="#22d3ee" strokeWidth="2.5" />
        <text x="8" y="11" fill="#64748b" fontSize="7">Skipped</text>
        <text x="45" y="8" fill="#22d3ee" fontSize="7">Detail Only</text>
      </svg>
    ),
  },
  tapered_ball_nose: {
    title: 'Tapered Ball Nose (Relief Bit)',
    body: 'Combines a tiny R0.25–R0.5mm spherical tip for crisp carving with a sturdy tapered shank so the bit resists snapping in hardwood.',
    svg: (
      <svg viewBox="0 0 120 44" className="w-full h-11 rounded bg-slate-950 border border-slate-800">
        <polygon points="48,4 72,4 64,34 56,34" fill="#94a3b8" />
        <circle cx="60" cy="34" r="4" fill="#38bdf8" />
        <text x="76" y="16" fill="#cbd5e1" fontSize="7">5.2° Taper</text>
        <text x="76" y="36" fill="#38bdf8" fontSize="7">R0.5 Tip</text>
      </svg>
    ),
  },
  chipload: {
    title: 'Chipload & Bit Safety',
    body: 'Thickness of each chip sliced per flute. Too low burns wood and dulls carbide; too high deflects or snaps small bits.',
    svg: (
      <svg viewBox="0 0 120 44" className="w-full h-11 rounded bg-slate-950 border border-slate-800">
        <rect x="8" y="18" width="32" height="10" rx="2" fill="#f59e0b" opacity="0.4" />
        <rect x="42" y="18" width="38" height="10" rx="2" fill="#10b981" opacity="0.7" />
        <rect x="82" y="18" width="30" height="10" rx="2" fill="#ef4444" opacity="0.5" />
        <text x="12" y="14" fill="#fbbf24" fontSize="7">Rub/Burn</text>
        <text x="46" y="14" fill="#34d399" fontSize="7">Sweet Spot</text>
        <text x="86" y="14" fill="#f87171" fontSize="7">Snap!</text>
      </svg>
    ),
  },
  clamps: {
    title: 'Clamp Keep-Out Zones',
    body: 'Visual 3D no-fly zones over your physical hold-down clamps. Pre-Flight automatically flags any rapid or cut that would collide.',
    svg: (
      <svg viewBox="0 0 120 44" className="w-full h-11 rounded bg-slate-950 border border-slate-800">
        <rect x="10" y="26" width="100" height="12" fill="#475569" />
        <rect x="12" y="14" width="22" height="12" fill="#ef4444" opacity="0.65" stroke="#f87171" />
        <path d="M6,10 L42,10 L42,26" fill="none" stroke="#34d399" strokeWidth="2" />
        <text x="48" y="14" fill="#34d399" fontSize="7">Safe Z Clears Clamp</text>
      </svg>
    ),
  },
  wcs_origin: {
    title: 'Work Coordinate Origin (Zero)',
    body: 'Where you touch off X0, Y0, Z0 on your physical board. Top Front-Left is standard for wood relief plaques.',
    svg: (
      <svg viewBox="0 0 120 44" className="w-full h-11 rounded bg-slate-950 border border-slate-800">
        <rect x="24" y="12" width="72" height="24" fill="#334155" stroke="#94a3b8" />
        <circle cx="24" cy="36" r="4" fill="#f59e0b" />
        <circle cx="60" cy="24" r="3" fill="#38bdf8" opacity="0.7" />
        <text x="30" y="42" fill="#fbbf24" fontSize="7">Front-Left</text>
        <text x="65" y="26" fill="#38bdf8" fontSize="7">Center</text>
      </svg>
    ),
  },
};

export const InfoTooltip: React.FC<{ topic: TooltipTopic }> = ({ topic }) => {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const info = TOPICS[topic];

  const updatePosition = () => {
    const btn = btnRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const tipWidth = tipRef.current?.offsetWidth ?? 240;
    const tipHeight = tipRef.current?.offsetHeight ?? 140;
    const pad = 12;

    let left = rect.right + 10;
    if (left + tipWidth > window.innerWidth - pad) {
      left = Math.max(pad, rect.left - tipWidth - 10);
    }

    let top = rect.top + rect.height / 2 - tipHeight / 2;
    top = Math.max(pad, Math.min(window.innerHeight - tipHeight - pad, top));

    setPos({ top, left });
  };

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    updatePosition();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onReposition = () => updatePosition();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('scroll', onReposition, true);
    window.addEventListener('resize', onReposition);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('scroll', onReposition, true);
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <span
      className="relative inline-flex items-center ml-1 align-middle"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className="text-slate-400 hover:text-amber-400 transition-colors focus:outline-none"
        aria-label={info.title}
      >
        <HelpCircle className="w-3.5 h-3.5" />
      </button>
      {open &&
        createPortal(
          <div
            ref={tipRef}
            role="tooltip"
            style={
              pos
                ? { top: `${pos.top}px`, left: `${pos.left}px` }
                : { top: '-9999px', left: '-9999px' }
            }
            className="fixed z-[9999] w-60 p-2.5 rounded-lg bg-slate-900/95 border border-slate-700 shadow-2xl pointer-events-none"
          >
            <div className="text-xs font-semibold text-amber-300 mb-1.5">{info.title}</div>
            {info.svg}
            <p className="text-[11px] leading-snug text-slate-300 mt-1.5">{info.body}</p>
          </div>,
          document.body
        )}
    </span>
  );
};
