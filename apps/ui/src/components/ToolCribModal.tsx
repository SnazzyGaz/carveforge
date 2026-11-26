import React, { useState } from 'react';
import { Plus, Trash2, Wrench, X } from 'lucide-react';
import type { Tool, ToolKind } from '../engine/types';
import { NumericInput } from './NumericInput';

interface ToolCribModalProps {
  tools: Tool[];
  defaultToolIds: Set<string>;
  unit: 'mm' | 'in';
  onAddTool: (tool: Tool) => void;
  onDeleteTool: (id: string) => void;
  onClose: () => void;
}

type BitFormType = ToolKind['kind'];

const BitPreviewSVG: React.FC<{
  kind: BitFormType;
  diameterMm: number;
  fluteLengthMm: number;
  tipRadiusMm: number;
  sideAngleDeg: number;
  cornerRadiusMm: number;
  vAngleDeg: number;
}> = ({ kind, diameterMm, fluteLengthMm, tipRadiusMm, sideAngleDeg, cornerRadiusMm, vAngleDeg }) => {
  const cx = 60;
  const topY = 12;
  const shankBottom = 38;
  const tipY = 104;
  const halfW = Math.min(26, Math.max(8, diameterMm * 2.1));

  let cutterShape: React.ReactNode;
  if (kind === 'flat_endmill') {
    cutterShape = (
      <rect
        x={cx - halfW}
        y={shankBottom}
        width={halfW * 2}
        height={tipY - shankBottom}
        fill="#38bdf8"
        fillOpacity="0.28"
        stroke="#38bdf8"
        strokeWidth="2"
      />
    );
  } else if (kind === 'ball_nose') {
    const r = Math.min(halfW, 24);
    const arcTop = tipY - r;
    cutterShape = (
      <path
        d={`M ${cx - halfW} ${shankBottom} L ${cx - halfW} ${arcTop} A ${r} ${r} 0 0 0 ${cx + halfW} ${arcTop} L ${cx + halfW} ${shankBottom} Z`}
        fill="#38bdf8"
        fillOpacity="0.28"
        stroke="#38bdf8"
        strokeWidth="2"
      />
    );
  } else if (kind === 'tapered_ball_nose') {
    const tipR = Math.min(halfW * 0.45, Math.max(3, tipRadiusMm * 4.5));
    const taperSpread = Math.min(halfW, tipR + Math.tan((sideAngleDeg * Math.PI) / 180) * 60);
    cutterShape = (
      <path
        d={`M ${cx - taperSpread} ${shankBottom} L ${cx - tipR} ${tipY - tipR} A ${tipR} ${tipR} 0 0 0 ${cx + tipR} ${tipY - tipR} L ${cx + taperSpread} ${shankBottom} Z`}
        fill="#22d3ee"
        fillOpacity="0.3"
        stroke="#22d3ee"
        strokeWidth="2"
      />
    );
  } else if (kind === 'bull_nose') {
    const cr = Math.min(halfW * 0.75, Math.max(3, cornerRadiusMm * 3));
    cutterShape = (
      <path
        d={`M ${cx - halfW} ${shankBottom} L ${cx - halfW} ${tipY - cr} Q ${cx - halfW} ${tipY} ${cx - halfW + cr} ${tipY} L ${cx + halfW - cr} ${tipY} Q ${cx + halfW} ${tipY} ${cx + halfW} ${tipY - cr} L ${cx + halfW} ${shankBottom} Z`}
        fill="#38bdf8"
        fillOpacity="0.28"
        stroke="#38bdf8"
        strokeWidth="2"
      />
    );
  } else {
    const vHalf = Math.min(28, Math.max(8, Math.tan(((vAngleDeg * 0.5) * Math.PI) / 180) * 32));
    const vTop = tipY - 40;
    cutterShape = (
      <polygon
        points={`${cx - vHalf},${vTop} ${cx + vHalf},${vTop} ${cx},${tipY}`}
        fill="#f59e0b"
        fillOpacity="0.3"
        stroke="#f59e0b"
        strokeWidth="2"
      />
    );
  }

  return (
    <svg viewBox="0 0 120 120" className="w-28 h-28 rounded-xl bg-slate-950 border border-slate-800 shrink-0">
      {/* Collet / Shank */}
      <rect
        x={cx - halfW}
        y={topY}
        width={halfW * 2}
        height={shankBottom - topY}
        fill="#475569"
        stroke="#94a3b8"
        strokeWidth="1.5"
      />
      {/* Centerline */}
      <line x1={cx} y1={6} x2={cx} y2={114} stroke="#334155" strokeDasharray="3 3" strokeWidth="1" />
      {cutterShape}
      <text x="6" y="114" fill="#64748b" fontSize="8">
        Ø{diameterMm.toFixed(2)}mm • L{fluteLengthMm.toFixed(0)}mm
      </text>
    </svg>
  );
};

export const ToolCribModal: React.FC<ToolCribModalProps> = ({
  tools,
  defaultToolIds,
  unit,
  onAddTool,
  onDeleteTool,
  onClose,
}) => {
  const unitDiv = unit === 'in' ? 25.4 : 1;
  const decimals = unit === 'in' ? 3 : 2;

  const [kind, setKind] = useState<BitFormType>('tapered_ball_nose');
  const [name, setName] = useState('Custom R0.75mm Tapered Ball Nose');
  const [diameterMm, setDiameterMm] = useState(6.35);
  const [fluteLengthMm, setFluteLengthMm] = useState(25);
  const [stickoutMm, setStickoutMm] = useState(32);
  const [flutes, setFlutes] = useState(2);
  const [carbide, setCarbide] = useState(true);
  const [tipRadiusMm, setTipRadiusMm] = useState(0.75);
  const [sideAngleDeg, setSideAngleDeg] = useState(4.8);
  const [cornerRadiusMm, setCornerRadiusMm] = useState(1.0);
  const [vAngleDeg, setVAngleDeg] = useState(90);

  const handleSave = () => {
    const toolNumber = tools.reduce((m, t) => Math.max(m, t.tool_number), 0) + 1;
    let toolKind: ToolKind;
    if (kind === 'tapered_ball_nose') {
      toolKind = { kind: 'tapered_ball_nose', tip_radius_mm: tipRadiusMm, side_angle_deg: sideAngleDeg };
    } else if (kind === 'bull_nose') {
      toolKind = { kind: 'bull_nose', corner_radius_mm: cornerRadiusMm };
    } else if (kind === 'v_bit') {
      toolKind = { kind: 'v_bit', included_angle_deg: vAngleDeg };
    } else if (kind === 'ball_nose') {
      toolKind = { kind: 'ball_nose' };
    } else {
      toolKind = { kind: 'flat_endmill' };
    }

    onAddTool({
      id: `custom-${Date.now()}`,
      tool_number: toolNumber,
      name: name.trim() || `Custom Bit T${toolNumber}`,
      kind: toolKind,
      diameter_mm: diameterMm,
      flute_length_mm: fluteLengthMm,
      stickout_mm: Math.max(fluteLengthMm + 4, stickoutMm),
      flutes,
      carbide,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="max-w-2xl w-full max-h-[88vh] flex flex-col rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
          <h2 className="text-sm font-bold text-white flex items-center gap-2">
            <Wrench className="w-4 h-4 text-amber-400" />
            My Tool Crib — Add & Manage Custom CNC Bits
          </h2>
          <button onClick={onClose} className="text-slate-400 hover:text-white cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {/* Add New Bit Form */}
          <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-4 space-y-3.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider text-amber-300">
                Create Custom Bit ({unit})
              </span>
              <div className="flex gap-1">
                {[
                  ['1/4"', 6.35],
                  ['1/8"', 3.175],
                  ['6mm', 6.0],
                  ['3mm', 3.0],
                ].map(([lbl, mm]) => (
                  <button
                    key={lbl as string}
                    onClick={() => setDiameterMm(mm as number)}
                    className="text-[10px] px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
                  >
                    Ø {lbl}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex gap-4 items-start">
              <BitPreviewSVG
                kind={kind}
                diameterMm={diameterMm}
                fluteLengthMm={fluteLengthMm}
                tipRadiusMm={tipRadiusMm}
                sideAngleDeg={sideAngleDeg}
                cornerRadiusMm={cornerRadiusMm}
                vAngleDeg={vAngleDeg}
              />

              <div className="flex-1 space-y-2.5 text-xs">
                <div className="grid grid-cols-2 gap-2">
                  <label className="block">
                    <span className="text-[10px] text-slate-400">Bit Shape</span>
                    <select
                      value={kind}
                      onChange={(e) => {
                        const k = e.target.value as BitFormType;
                        setKind(k);
                        if (k === 'flat_endmill') setName('Custom Flat Endmill');
                        else if (k === 'ball_nose') setName('Custom Ball Nose');
                        else if (k === 'tapered_ball_nose') setName('Custom Tapered Ball Nose');
                        else if (k === 'bull_nose') setName('Custom Bull Nose');
                        else setName('Custom V-Bit');
                      }}
                      className="mt-0.5 w-full bg-slate-900 border border-slate-700 rounded px-2 py-1.5 text-xs text-slate-100"
                    >
                      <option value="tapered_ball_nose">Tapered Ball Nose (Relief)</option>
                      <option value="flat_endmill">Flat Endmill (Clearing/Cutout)</option>
                      <option value="ball_nose">Straight Ball Nose</option>
                      <option value="bull_nose">Bull Nose (Rounded Corner)</option>
                      <option value="v_bit">V-Bit (Engrave / Chamfer)</option>
                    </select>
                  </label>
                  <label className="block">
                    <span className="text-[10px] text-slate-400">Bit Name</span>
                    <input
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      className="mt-0.5 w-full bg-slate-900 border border-slate-700 focus:border-amber-400 focus:outline-none rounded px-2 py-1.5 text-xs text-slate-100 select-text"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <label className="block">
                    <span className="text-[10px] text-slate-400">Shank / Cut Ø ({unit})</span>
                    <NumericInput
                      valueMm={diameterMm}
                      onCommitMm={setDiameterMm}
                      minMm={0.5}
                      maxMm={50}
                      unitDivisor={unitDiv}
                      decimals={decimals}
                      className="mt-0.5 w-full bg-slate-900 border border-slate-700 focus:border-amber-400 focus:outline-none rounded px-2 py-1.5 font-mono text-xs text-slate-100"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[10px] text-slate-400">Cutting Length ({unit})</span>
                    <NumericInput
                      valueMm={fluteLengthMm}
                      onCommitMm={setFluteLengthMm}
                      minMm={3}
                      maxMm={100}
                      unitDivisor={unitDiv}
                      decimals={decimals}
                      className="mt-0.5 w-full bg-slate-900 border border-slate-700 focus:border-amber-400 focus:outline-none rounded px-2 py-1.5 font-mono text-xs text-slate-100"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[10px] text-slate-400">Flutes & Material</span>
                    <div className="mt-0.5 flex gap-1">
                      <select
                        value={flutes}
                        onChange={(e) => setFlutes(parseInt(e.target.value))}
                        className="w-1/2 bg-slate-900 border border-slate-700 rounded px-1.5 py-1.5 text-xs text-slate-100"
                      >
                        {[1, 2, 3, 4].map((f) => (
                          <option key={f} value={f}>{f}F</option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => setCarbide((c) => !c)}
                        className="w-1/2 rounded border border-slate-700 bg-slate-900 text-[10px] font-semibold text-amber-300 cursor-pointer"
                      >
                        {carbide ? 'Carbide' : 'HSS'}
                      </button>
                    </div>
                  </label>
                </div>

                {/* Shape-specific parameters */}
                {kind === 'tapered_ball_nose' && (
                  <div className="grid grid-cols-2 gap-2">
                    <label className="block">
                      <span className="text-[10px] text-cyan-300">Tip Radius R ({unit})</span>
                      <NumericInput
                        valueMm={tipRadiusMm}
                        onCommitMm={setTipRadiusMm}
                        minMm={0.1}
                        maxMm={6}
                        unitDivisor={unitDiv}
                        decimals={decimals}
                        className="mt-0.5 w-full bg-slate-900 border border-cyan-500/40 focus:border-cyan-400 focus:outline-none rounded px-2 py-1.5 font-mono text-xs text-slate-100"
                      />
                    </label>
                    <label className="block">
                      <span className="text-[10px] text-cyan-300">Side Taper Angle (deg)</span>
                      <NumericInput
                        valueMm={sideAngleDeg}
                        onCommitMm={setSideAngleDeg}
                        minMm={0.5}
                        maxMm={30}
                        unitDivisor={1}
                        decimals={1}
                        className="mt-0.5 w-full bg-slate-900 border border-cyan-500/40 focus:border-cyan-400 focus:outline-none rounded px-2 py-1.5 font-mono text-xs text-slate-100"
                      />
                    </label>
                  </div>
                )}

                {kind === 'bull_nose' && (
                  <label className="block w-1/2">
                    <span className="text-[10px] text-cyan-300">Corner Radius ({unit})</span>
                    <NumericInput
                      valueMm={cornerRadiusMm}
                      onCommitMm={setCornerRadiusMm}
                      minMm={0.1}
                      maxMm={10}
                      unitDivisor={unitDiv}
                      decimals={decimals}
                      className="mt-0.5 w-full bg-slate-900 border border-cyan-500/40 rounded px-2 py-1.5 font-mono text-xs text-slate-100"
                    />
                  </label>
                )}

                {kind === 'v_bit' && (
                  <label className="block w-1/2">
                    <span className="text-[10px] text-amber-300">Included V-Angle (deg)</span>
                    <NumericInput
                      valueMm={vAngleDeg}
                      onCommitMm={setVAngleDeg}
                      minMm={15}
                      maxMm={150}
                      unitDivisor={1}
                      decimals={0}
                      className="mt-0.5 w-full bg-slate-900 border border-amber-500/40 rounded px-2 py-1.5 font-mono text-xs text-slate-100"
                    />
                  </label>
                )}
              </div>
            </div>

            <button
              onClick={handleSave}
              className="w-full py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-4 h-4" /> Save Bit to My Tool Crib
            </button>
          </div>

          {/* Saved Tool List */}
          <div className="space-y-2">
            <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Saved Bits ({tools.length}) — Automatically Remembered in Browser
            </div>
            <div className="space-y-1.5">
              {tools.map((t) => (
                <div
                  key={t.id}
                  className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-950/70 border border-slate-800 text-xs"
                >
                  <div>
                    <span className="font-mono text-amber-300 mr-2">T{t.tool_number}</span>
                    <span className="font-medium text-slate-100">{t.name}</span>
                    <span className="text-[10px] text-slate-500 ml-2">
                      Ø{(t.diameter_mm / unitDiv).toFixed(decimals)}{unit} • L{(t.flute_length_mm / unitDiv).toFixed(decimals)}{unit} • {t.flutes}F
                    </span>
                  </div>
                  {!defaultToolIds.has(t.id) ? (
                    <button
                      onClick={() => onDeleteTool(t.id)}
                      className="text-slate-500 hover:text-red-400 cursor-pointer"
                      title="Delete custom bit"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  ) : (
                    <span className="text-[10px] text-slate-600">Built-in</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
