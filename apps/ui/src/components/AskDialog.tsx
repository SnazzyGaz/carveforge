import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';

export interface AskOptions {
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel?: string;
  /** Red styling for a risky choice. */
  danger?: boolean;
  /** The confirm button stays disabled until this exact text is typed. */
  requireText?: string;
}

export interface AskRequest extends AskOptions {
  resolve: (ok: boolean) => void;
}

/** In-app replacement for window.confirm / window.prompt: readable, styled, and never blocks the machine status feed. */
export function AskDialog({ req, onDone }: { req: AskRequest; onDone: () => void }) {
  const [typed, setTyped] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const canConfirm = !req.requireText || typed === req.requireText;

  useEffect(() => {
    (req.requireText ? inputRef.current : confirmRef.current)?.focus();
  }, [req]);

  const finish = (ok: boolean) => {
    req.resolve(ok);
    onDone();
  };

  return (
    <div
      className="fixed inset-0 z-[60] bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
      onKeyDown={(e) => {
        if (e.key === 'Escape') finish(false);
      }}
    >
      <div role="dialog" aria-modal="true" aria-labelledby="ask-title" className="max-w-lg w-full rounded-2xl bg-slate-900 border border-slate-700 p-6 shadow-2xl space-y-4">
        <div className="flex items-start justify-between gap-3">
          <h2 id="ask-title" className="text-base font-bold text-white flex items-center gap-2">
            {req.danger && <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />}
            {req.title}
          </h2>
          <button onClick={() => finish(false)} className="text-slate-400 hover:text-white cursor-pointer" aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="text-xs text-slate-300 leading-relaxed whitespace-pre-wrap max-h-[50vh] overflow-auto select-text">{req.body}</div>
        {req.requireText && (
          <label className="block text-xs text-slate-400 space-y-1.5">
            <span>
              To go ahead, type <code className="text-red-300 font-bold">{req.requireText}</code>
            </span>
            <input
              ref={inputRef}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && canConfirm) finish(true);
              }}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100 font-mono text-xs focus:outline-none focus:border-red-500"
              spellCheck={false}
              autoComplete="off"
            />
          </label>
        )}
        <div className="flex gap-2 justify-end">
          <button onClick={() => finish(false)} className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer">
            {req.cancelLabel ?? 'Cancel'}
          </button>
          <button
            ref={confirmRef}
            disabled={!canConfirm}
            onClick={() => finish(true)}
            className={`px-4 py-2 rounded-lg text-xs font-bold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
              req.danger ? 'bg-red-600 hover:bg-red-500 text-white' : 'bg-amber-500 hover:bg-amber-400 text-slate-950'
            }`}
          >
            {req.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export type AskFn = (o: AskOptions) => Promise<boolean>;

export default AskDialog;

// Keeps React in scope for older JSX transforms.
void React;
