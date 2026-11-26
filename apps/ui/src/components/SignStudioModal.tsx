import React, { useMemo, useState } from 'react';
import { Sparkles, Type, X } from 'lucide-react';
import { generateTextSvg, type SignFontStyle } from '../engine/svgEngine';

interface SignStudioModalProps {
  onApply: (name: string, svgText: string, mode: 'vector_25d' | 'relief_puff') => void;
  onClose: () => void;
}

/**
 * Dedicated Text & Sign SVG Builder module with instant live preview —
 * keeps Tab 1 clean and lets users design custom wooden signs with zero friction!
 */
export const SignStudioModal: React.FC<SignStudioModalProps> = ({ onApply, onClose }) => {
  const [title, setTitle] = useState('WORKSHOP');
  const [subtitle, setSubtitle] = useState('EST. 2026');
  const [fontStyle, setFontStyle] = useState<SignFontStyle>('serif');
  const [includeBorder, setIncludeBorder] = useState(true);

  const previewSvg = useMemo(
    () => generateTextSvg(title, subtitle, includeBorder, fontStyle),
    [title, subtitle, includeBorder, fontStyle],
  );

  // Convert black fill/stroke to crisp warm cream for the dark modal preview only
  const darkModePreview = useMemo(
    () => previewSvg.replaceAll('#111111', '#f8fafc'),
    [previewSvg],
  );

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="max-w-lg w-full rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
          <h2 className="text-sm font-bold text-white flex items-center gap-2">
            <Type className="w-4 h-4 text-purple-400" />
            Sign & Vector Text Studio
          </h2>
          <button onClick={onClose} className="text-slate-400 hover:text-white cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {/* Live Instant Sign Preview */}
          <div
            className="w-full h-44 rounded-xl bg-gradient-to-br from-[#5a3922] to-[#3f2514] border border-amber-900/50 flex items-center justify-center p-3 shadow-inner"
            dangerouslySetInnerHTML={{ __html: darkModePreview }}
          />

          <div className="grid grid-cols-2 gap-3 text-xs">
            <label className="block">
              <span className="text-[11px] text-slate-400">Main Sign Text</span>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                onDragStart={(e) => e.preventDefault()}
                placeholder="e.g. GARAGE"
                className="mt-1 w-full bg-slate-950 border border-slate-700 focus:border-purple-400 focus:outline-none rounded-lg px-2.5 py-2 text-xs text-slate-100 select-text"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-slate-400">Subtitle (Optional)</span>
              <input
                type="text"
                value={subtitle}
                onChange={(e) => setSubtitle(e.target.value)}
                onDragStart={(e) => e.preventDefault()}
                placeholder="e.g. EST. 2026"
                className="mt-1 w-full bg-slate-950 border border-slate-700 focus:border-purple-400 focus:outline-none rounded-lg px-2.5 py-2 text-xs text-slate-100 select-text"
              />
            </label>
          </div>

          <div className="flex items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-1 flex-1">
              {(
                [
                  ['serif', 'Classic'],
                  ['sans', 'Modern'],
                  ['mono', 'Block'],
                  ['script', 'Script'],
                ] as Array<[SignFontStyle, string]>
              ).map(([style, lbl]) => (
                <button
                  key={style}
                  onClick={() => setFontStyle(style)}
                  className={`flex-1 py-1.5 rounded-lg border text-[11px] font-medium cursor-pointer ${
                    fontStyle === style
                      ? 'bg-purple-500/20 border-purple-400 text-purple-200'
                      : 'bg-slate-950 border-slate-700 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>

            <label className="flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer shrink-0">
              <input
                type="checkbox"
                checked={includeBorder}
                onChange={(e) => setIncludeBorder(e.target.checked)}
                className="accent-purple-400"
              />
              Rounded Border
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2.5 pt-1">
            <button
              onClick={() => {
                onApply(title.trim() || 'Sign', previewSvg, 'vector_25d');
                onClose();
              }}
              className="py-2.5 px-3 rounded-lg bg-purple-500 hover:bg-purple-400 text-slate-950 font-bold text-xs cursor-pointer"
            >
              Carve as 2.5D V-Carve / Pocket
            </button>
            <button
              onClick={() => {
                onApply(title.trim() || 'Sign', previewSvg, 'relief_puff');
                onClose();
              }}
              className="py-2.5 px-3 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/50 text-cyan-200 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              Add as 3D Puffed Relief
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
