// PROTOTYPE (proto/review-compare-live): how the range bar's "Before" plays —
// one side after the other (round 1), both at once side by side, or a wipe —
// and, while a live compare runs, which side is heard. Shift+A swaps the
// audible side while it runs (a free key in shortcuts/defs.ts; a product
// version would catalogue it there).
import { useEffect } from 'react'
import {
  setAudibleSide, setCompareMode, setWipeSplit, toggleAudibleSide,
  useCompareLive, type CompareMode,
} from './reviewCompareLive'

const MODES: Array<[CompareMode, string]> = [['sequential', 'In turn'], ['side', 'Side by side'], ['wipe', 'Wipe']]

export function CompareControls() {
  const { mode, running, audible, split, notice, refused } = useCompareLive()
  useEffect(() => {
    if (!running) return
    const onKey = (e: KeyboardEvent): void => {
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable) && (t as HTMLInputElement).type !== 'range') return
      if (e.code === 'KeyA' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault(); e.stopPropagation(); toggleAudibleSide()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [running])
  // Compact: the bar is one row. The mode picker decides what "Before" plays;
  // the audible side and the wipe position show only while a live compare runs.
  return <span data-compare-controls="" style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flex: 'none' }}>
    <select aria-label="Compare mode" value={mode} title={notice ?? refused ?? 'How Before plays'}
      style={{ fontSize: 'inherit', background: 'transparent', color: 'inherit', border: 'none', maxWidth: 76 }}
      onChange={e => setCompareMode(e.target.value as CompareMode)}>
      {MODES.map(([m, label]) => <option key={m} value={m}>{label}</option>)}
    </select>
    {running && <button type="button" className="agent-range-bar-play"
      title="Which side is heard (Shift+A)" data-compare-audible={audible}
      onClick={() => setAudibleSide(audible === 'after' ? 'before' : 'after')}>
      {'\u266A '}{audible === 'after' ? 'After' : 'Before'}</button>}
    {running && mode === 'wipe' && <input type="range" min={0} max={1} step={0.01} value={split} aria-label="Wipe position"
      style={{ width: 60 }} onChange={e => setWipeSplit(Number(e.target.value))} />}
    {(notice ?? refused) !== null && <span role="status" title={notice ?? refused ?? ''} style={{ color: 'var(--warning, #d4a017)' }}>!</span>}
  </span>
}
