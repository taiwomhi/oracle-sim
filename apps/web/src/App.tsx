import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import './oracle-sim.css'

type PriceSym = 'BTC' | 'ETH' | 'SOL'

type WalletRow = {
  addr: string
  proto: 'Aave V3' | 'Compound' | 'Morpho'
  h: number
  col: number
  liq: number
}

type RiskBand = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'SAFE'

function fmtUsd(n: number, maxFrac = 0) {
  return '$' + n.toLocaleString('en-US', { maximumFractionDigits: maxFrac })
}

function shortAddr(addr: string) {
  if (addr.length < 10) return addr
  return addr.slice(0, 6) + '...' + addr.slice(-4)
}

function riskFromHF(hf: number): { band: RiskBand; colorVar: string; badgeClass: string } {
  if (hf < 1.05) return { band: 'CRITICAL', colorVar: 'var(--red)', badgeClass: 'b-crit' }
  if (hf < 1.15) return { band: 'HIGH', colorVar: 'var(--orange)', badgeClass: 'b-high' }
  if (hf < 1.3) return { band: 'MEDIUM', colorVar: 'var(--yellow)', badgeClass: 'b-med' }
  return { band: 'SAFE', colorVar: 'var(--green)', badgeClass: 'b-safe' }
}

// --- Background: Dropping lines canvas (ported 1:1) ---
function DroppingLines() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const lcEl = canvasRef.current
    if (!lcEl) return
    const lc = lcEl
    const lx = lc.getContext('2d')!

    function rsz() {
      lc.width = window.innerWidth
      lc.height = window.innerHeight
    }
    rsz()
    window.addEventListener('resize', rsz)

    const LC = [
      'rgba(41,121,255,',
      'rgba(0,229,255,',
      'rgba(29,233,182,',
      'rgba(213,0,249,',
      'rgba(255,109,0,',
    ]

    function mkL(n: number) {
      return Array.from({ length: n }, () => ({
        x: Math.random() * window.innerWidth,
        y: Math.random() * window.innerHeight - window.innerHeight,
        spd: Math.random() * 2.5 + 0.8,
        len: Math.random() * 90 + 30,
        op: Math.random() * 0.3 + 0.08,
        col: LC[Math.floor(Math.random() * LC.length)],
        w: Math.random() * 1.5 + 0.4,
      }))
    }

    let LS = mkL(130)
    let raf = 0

    function drawL() {
      lx.clearRect(0, 0, lc.width, lc.height)
      LS.forEach((l) => {
        l.y += l.spd
        if (l.y > lc.height + l.len) {
          l.y = -l.len
          l.x = Math.random() * lc.width
          l.spd = Math.random() * 2.5 + 0.8
        }
        const g = lx.createLinearGradient(l.x, l.y - l.len, l.x, l.y)
        g.addColorStop(0, l.col + '0)')
        g.addColorStop(0.4, l.col + l.op + ')')
        g.addColorStop(1, l.col + '0)')

        lx.beginPath()
        lx.moveTo(l.x, l.y - l.len)
        lx.lineTo(l.x, l.y)
        lx.strokeStyle = g
        lx.lineWidth = l.w
        lx.stroke()

        lx.beginPath()
        lx.arc(l.x, l.y, l.w * 1.5, 0, Math.PI * 2)
        lx.fillStyle = l.col + l.op * 1.5 + ')'
        lx.fill()
      })
      raf = requestAnimationFrame(drawL)
    }

    drawL()

    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', rsz)
    }
  }, [])

  return <canvas id="lines-canvas" ref={canvasRef} />
}

// --- Section 3: replacement components ---
function YieldRiskTable() {
  const rows = [
    { proto: 'Aave V3', apy: 4.8, risk: 'LOW', rec: 'Best baseline' },
    { proto: 'Compound V3', apy: 5.4, risk: 'MED', rec: 'Good yield, watch HF' },
    { proto: 'Morpho Blue', apy: 7.1, risk: 'HIGH', rec: 'Higher yield, higher liquidation risk' },
  ]

  return (
    <table className="proto-table" style={{ marginTop: 6 }}>
      <tbody>
        <tr>
          <td style={{ color: 'var(--t3)', fontSize: 11, letterSpacing: '0.12em' }}>PROTOCOL</td>
          <td style={{ color: 'var(--t3)', fontSize: 11, letterSpacing: '0.12em', textAlign: 'right' }}>APY</td>
        </tr>
        {rows.map((r) => (
          <tr key={r.proto}>
            <td>
              <div style={{ fontWeight: 700, color: 'var(--t2)' }}>{r.proto}</div>
              <div style={{ fontSize: 11, color: 'var(--t3)', marginTop: 4 }}>
                Risk: {r.risk} · {r.rec}
              </div>
            </td>
            <td style={{ textAlign: 'right', fontFamily: "'JetBrains Mono',monospace", fontWeight: 700, color: 'var(--t1)' }}>{r.apy.toFixed(1)}%</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function SafePositionReadout({ PX }: { PX: Record<PriceSym, number> }) {
  const [, force] = useState(0)

  useEffect(() => {
    const on = () => force((x) => x + 1)
    window.addEventListener('sp:update', on)
    return () => window.removeEventListener('sp:update', on)
  }, [])

  const asset = ((window as any).__sp_asset || 'ETH') as PriceSym
  const amt = Number((window as any).__sp_amt || 0)
  const debt = Number((window as any).__sp_debt || 0)

  const price = Number(PX[asset] || 0)
  const colUsd = amt * price

  // Simple MVP assumptions: future drawdowns + target max LTV
  const scenarios = [
    { d: 7, drop: 0.1, maxLtv: 0.5 },
    { d: 14, drop: 0.15, maxLtv: 0.45 },
    { d: 30, drop: 0.25, maxLtv: 0.4 },
  ]

  const approxLt = 0.8
  const hfNow = debt > 0 ? (colUsd * approxLt) / debt : 999
  const hfEthDrop10 = debt > 0 ? hfNow * 0.9 : 999

  const dangerPct = Math.max(0, Math.min(100, (debt && colUsd ? (debt / colUsd) * 100 : 0)))
  const safePct = 50

  return (
    <>
      <div className="stat-box" style={{ marginBottom: 12 }}>
        <div className="sb-lbl">DANGER ZONE vs SAFE ZONE</div>
        <div className="sb-sub" style={{ marginTop: 6 }}>
          If {asset} drops 10% → est. HF becomes <span style={{ fontFamily: "'JetBrains Mono',monospace", color: hfEthDrop10 < 1.1 ? 'var(--orange)' : 'var(--green)' }}>{hfEthDrop10 === 999 ? '—' : hfEthDrop10.toFixed(3)}</span>
        </div>
        <div style={{ marginTop: 8 }}>
          <div style={{ height: 10, borderRadius: 6, overflow: 'hidden', background: 'rgba(255,255,255,0.08)' }}>
            <div style={{ width: `${safePct}%`, height: '100%', background: 'rgba(0,230,118,0.25)' }} />
            <div style={{ width: `${Math.max(0, 100 - safePct)}%`, height: '100%', background: 'rgba(255,23,68,0.18)' }} />
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--t3)', marginTop: 6 }}>
            <span>SAFE ≤ {safePct}% LTV</span>
            <span>Current: {dangerPct.toFixed(1)}%</span>
          </div>
        </div>
      </div>

      <div className="stats-grid" style={{ gridTemplateColumns: '1fr', gap: 12, marginBottom: 0 }}>
        {scenarios.map((s) => {
          const futureCol = colUsd * (1 - s.drop)
          const reqColForDebt = debt > 0 ? debt / s.maxLtv : 0
          const more = debt > 0 ? Math.max(0, reqColForDebt - futureCol) : 0
          return (
            <div className="stat-box" key={s.d}>
              <div className="sb-lbl">STAY SAFE FOR {s.d} DAYS</div>
              <div className="sb-sub" style={{ marginTop: 6 }}>
                Assumed drawdown: {(s.drop * 100).toFixed(0)}% · Target max LTV: {(s.maxLtv * 100).toFixed(0)}%
              </div>
              <div style={{ marginTop: 10, display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                <div>
                  <div className="sb-lbl">COLLATERAL (NOW)</div>
                  <div className="sb-val">{fmtUsd(colUsd || 0, 0)}</div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div className="sb-lbl">DEPOSIT MORE</div>
                  <div className="sb-val" style={{ color: more > 0 ? 'var(--orange)' : 'var(--green)' }}>
                    {debt > 0 ? fmtUsd(more, 0) : '—'}
                  </div>
                </div>
              </div>
              <div className="sb-sub" style={{ marginTop: 8 }}>
                {debt > 0 ? 'Based on your entered debt.' : 'Enter a debt amount to calculate required extra collateral.'}
              </div>
            </div>
          )
        })}
      </div>
    </>
  )
}

export default function App() {
  // Scroll container (kept for layout)
  const scrollWrapRef = useRef<HTMLDivElement | null>(null)

  // Prices (topbar)
  const [PX, setPX] = useState<Record<PriceSym, number>>({ BTC: 85000, ETH: 3200, SOL: 150 })
  const [PP, setPP] = useState<Record<PriceSym, number>>({ BTC: 85000, ETH: 3200, SOL: 150 })
  const [PM, setPM] = useState<Record<PriceSym, { conf?: number; publishTime?: number; stale: boolean }>>({
    BTC: { stale: false },
    ETH: { stale: false },
    SOL: { stale: false },
  })

  // Wallets and pagination (radar)
  const [allWallets, setAllWallets] = useState<WalletRow[]>([])
  const [page, setPage] = useState(1)
  const PER_PAGE = 10

  // Full checker
  const [checkAddr, setCheckAddr] = useState('')
  const [result, setResult] = useState<null | {
    short: string
    ts: string
    score: number
    colorVar: string
    status: string
    gauge: { widthPct: number; background: string }
    collateral: string
    debt: string
    liq: string
    time: string
    alertClass: string
    alertText: string
    hf?: number
    dropToLiqPct?: number
  }>(null)

  // (nav sections count removed)

  // Oracle shock simulator
  const [shockAsset, setShockAsset] = useState<PriceSym>('ETH')
  const [shockPct, setShockPct] = useState(-0.15)
  const [shockEnabled, setShockEnabled] = useState(false)
  const [radarTotals, setRadarTotals] = useState<null | { usersAnalyzed: number; liquidations: number; belowThreshold: number; totalCollateralUsd: number }>(null)

  const slice = useMemo(() => {
    const start = (page - 1) * PER_PAGE
    return allWallets.slice(start, start + PER_PAGE)
  }, [allWallets, page])

  const critCount = useMemo(() => allWallets.filter((w) => w.h < 1.05).length, [allWallets])

  const atRiskUsd = useMemo(() => {
    return allWallets.filter((w) => w.h < 1.3).reduce((s, w) => s + w.col, 0)
  }, [allWallets])


  const atRiskStr = useMemo(() => '$' + Math.round((atRiskUsd / 1e6) * 10) / 10 + 'M', [atRiskUsd])

  const pageInfoText = useMemo(() => {
    const start = (page - 1) * PER_PAGE
    const total = allWallets.length
    return `Showing ${start + 1}–${Math.min(start + PER_PAGE, total)} of ${total}`
  }, [allWallets.length, page])

  const sidebarTime = useMemo(() => {
    const d = new Date()
    return d.toLocaleTimeString('en-US', { hour12: false })
  }, [allWallets])

  const shockLabel = useMemo(() => {
    const pct = shockPct * 100
    const s = pct >= 0 ? `+${pct.toFixed(0)}%` : `${pct.toFixed(0)}%`
    return `${shockAsset} ${s}`
  }, [shockAsset, shockPct])

  // (Nav dots removed; keep scroll container without section tracking)

  const API = (import.meta as any).env?.VITE_API_URL || 'https://considerate-success-production-8c54.up.railway.app'

  // Prices fetch (from our API -> Pyth Hermes)
  const fetchPrices = useCallback(async () => {
    try {
      const r = await fetch(`${API}/pyth/prices?assets=BTC,ETH,SOL`)
      const d = await r.json()
      const p = d.prices || {}

      setPP((prev) => ({ ...prev, ...PX }))
      setPX((prev) => {
        const next = { ...prev }
        ;(['BTC', 'ETH', 'SOL'] as PriceSym[]).forEach((s) => {
          const row = p[s]
          if (row?.price != null) next[s] = Number(row.price)
        })
        return next
      })

      setPM((prev) => {
        const next = { ...prev }
        const now = Math.floor(Date.now() / 1000)
        ;(['BTC', 'ETH', 'SOL'] as PriceSym[]).forEach((s) => {
          const row = p[s]
          const pub = row?.publishTime != null ? Number(row.publishTime) : undefined
          const stale = pub != null ? now - pub > 60 : false
          next[s] = { conf: row?.conf != null ? Number(row.conf) : undefined, publishTime: pub, stale }
        })
        return next
      })
    } catch {
      // fallback: tiny random walk
      setPP((prev) => ({ ...prev, ...PX }))
      setPX((prev) => {
        const next = { ...prev }
        ;(['BTC', 'ETH', 'SOL'] as PriceSym[]).forEach((s) => {
          next[s] = next[s] * (1 + (Math.random() - 0.5) * 0.001)
        })
        return next
      })
      setPM((prev) => ({ ...prev, BTC: { ...prev.BTC, stale: true }, ETH: { ...prev.ETH, stale: true }, SOL: { ...prev.SOL, stale: true } }))
    }
  }, [PX, API])

  useEffect(() => {
    fetchPrices()
    const t = setInterval(fetchPrices, 5000)
    return () => clearInterval(t)
  }, [fetchPrices])

  // Wallets (real Aave V3 Base data via our API)
  const rebuildWallets = useCallback(async () => {
    try {
      const shockQ = shockEnabled ? `&shockAsset=${encodeURIComponent(shockAsset)}&shockPct=${encodeURIComponent(String(shockPct))}` : ''
      const r = await fetch(`${API}/aave/radar?threshold=1.15&limit=50${shockQ}`)
      const d = await r.json()
      const items = (d.items || []) as Array<{ wallet: string; healthFactor: number; collateralUsd: number; debtUsd: number }>

      if (d?.totals) {
        setRadarTotals({
          usersAnalyzed: Number(d.totals.usersAnalyzed || 0),
          liquidations: Number(d.totals.liquidations || 0),
          belowThreshold: Number(d.totals.belowThreshold || 0),
          totalCollateralUsd: Number(d.totals.totalCollateralUsd || 0),
        })
      }

      const wallets: WalletRow[] = items
        .map((it) => {
          const hf = Number(it.healthFactor)
          const eth = Number(PX.ETH || 3200)
          // Heuristic: for HF=1, liq ~ current; higher HF => liq further below current.
          const liq = hf > 0 ? eth / hf : eth

          return {
            addr: it.wallet,
            proto: 'Aave V3' as const,
            h: hf,
            col: Number(it.collateralUsd || 0),
            liq,
          }
        })
        .sort((a, b) => a.h - b.h)

      setAllWallets(wallets)
      setPage(1)
    } catch {
      // If the subgraph is temporarily unavailable, keep last state.
    }
  }, [API, PX.ETH, shockAsset, shockPct, shockEnabled])

  useEffect(() => {
    rebuildWallets()
    const t = setInterval(rebuildWallets, 15000)
    return () => clearInterval(t)
  }, [rebuildWallets])

  const doCheck = useCallback(async () => {
    const addr = (checkAddr || '').trim()
    if (!addr) return

    try {
      const r = await fetch(`${API}/aave/wallet/${addr}`)
      const d = await r.json()

      const hf = Number(d?.computed?.healthFactor)
      const score = Number(d?.computed?.riskScore)
      const col = Number(d?.computed?.collateralUsd)
      const debt = Number(d?.computed?.debtUsd)
      const time = String(d?.computed?.timeToLiqLabel || '—')

      if (!Number.isFinite(hf) || !Number.isFinite(score)) throw new Error('bad_response')

      const colorVar = hf < 1.05 ? 'var(--red)' : hf < 1.15 ? 'var(--orange)' : hf < 1.3 ? 'var(--yellow)' : 'var(--green)'

      const status =
        hf < 1.05
          ? '⚠ CRITICAL — LIQUIDATION IMMINENT'
          : hf < 1.15
            ? '⚡ HIGH RISK — ACT NOW'
            : hf < 1.3
              ? '⚠ ELEVATED RISK'
              : '✓ POSITION IS HEALTHY'

      const gaugeBg =
        hf < 1.05
          ? 'var(--red)'
          : hf < 1.15
            ? 'linear-gradient(90deg,var(--red),var(--orange))'
            : hf < 1.3
              ? 'linear-gradient(90deg,var(--orange),var(--yellow))'
              : 'linear-gradient(90deg,var(--yellow),var(--green))'

      let alertClass = 'alert-strip a-safe'
      let alertText = '✓ Position healthy.'

      if (hf < 1.05) {
        alertClass = 'alert-strip a-danger'
        alertText = '🚨 CRITICAL: Health Factor extremely low. Add collateral / reduce debt immediately.'
      } else if (hf < 1.15) {
        alertClass = 'alert-strip a-warn'
        alertText = '⚠ HIGH RISK: Health Factor close to liquidation. Consider reducing exposure.'
      }

      const dropToLiqPct = hf > 1 ? Math.max(0, Math.min(95, (1 - 1 / hf) * 100)) : 0

      setResult({
        short: shortAddr(addr),
        ts: new Date().toLocaleTimeString('en-US', { hour12: false }),
        score: Number(score.toFixed(0)),
        colorVar,
        status,
        gauge: { widthPct: score, background: gaugeBg },
        collateral: fmtUsd(Number.isFinite(col) ? col : 0, 0),
        debt: fmtUsd(Number.isFinite(debt) ? debt : 0, 0),
        liq: dropToLiqPct ? `~${dropToLiqPct.toFixed(1)}% price drop` : '—',
        time,
        alertClass,
        alertText,
        hf,
        dropToLiqPct,
      })
    } catch {
      setResult({
        short: shortAddr(addr),
        ts: new Date().toLocaleTimeString('en-US', { hour12: false }),
        score: 0,
        colorVar: 'var(--t3)',
        status: 'API ERROR',
        gauge: { widthPct: 0, background: 'var(--t3)' },
        collateral: '—',
        debt: '—',
        liq: '—',
        time: '—',
        alertClass: 'alert-strip a-warn',
        alertText: 'Could not fetch wallet data from API.',
      })
    }
  }, [API, checkAddr])

  const onFullKey = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') doCheck()
    },
    [doCheck],
  )

  const priceChip = (sym: PriceSym) => {
    const price = PX[sym]
    const prev = PP[sym]
    const chg = prev ? ((price - prev) / prev) * 100 : 0

    const priceText = price >= 1000 ? '$' + price.toLocaleString('en-US', { maximumFractionDigits: 0 }) : '$' + price.toFixed(2)
    const chgText = (chg >= 0 ? '+' : '') + chg.toFixed(3) + '%'

    const meta = PM[sym]
    const badge = meta?.stale ? 'STALE' : 'LIVE'
    const badgeClass = meta?.stale ? 'pc-badge stale' : 'pc-badge live'
    // keep meta in state for future use, but don't show extra proof details in the topbar
    void meta

    return (
      <div className="price-chip">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
          <div className="pc-sym">{sym}</div>
          <div className={badgeClass}>{badge}</div>
        </div>
        <div className="pc-price">{priceText}</div>
        <div className={'pc-chg ' + (chg >= 0 ? 'up' : 'dn')}>{chgText}</div>
        {/* proof details removed for cleaner topbar */}
      </div>
    )
  }

  const total = allWallets.length
  const start = (page - 1) * PER_PAGE

  return (
    <>
      <DroppingLines />

      {/* FIXED TOPBAR */}
      <div className="topbar">
        <div className="logo">
          <div className="logo-icon">⚡</div>
          LIQUID<em>SENSE</em>
        </div>
        <div className="pill pill-green">
          <span className="blink blink-g" />
          <img className="pyth-logo" src="https://pyth.network/favicon.ico" alt="Pyth Network" />
          PYTH LIVE
        </div>
        <div className="pill pill-red">
          <span className="blink blink-r" />
          <span id="danger-count">{critCount}</span>&nbsp;AT RISK
        </div>
        <div className="tb-right">
          {priceChip('BTC')}
          {priceChip('ETH')}
          {priceChip('SOL')}
        </div>
      </div>

      {/* NAV DOTS removed */}

      {/* SCROLL CONTAINER */}
      <div className="scroll-wrap" id="scroll-wrap" ref={scrollWrapRef}>
        {/* SECTION 1 */}
        <div className="section" id="sec-radar">
          {/* SECTION label removed */}
          <div className="sec-title">
            🔴 Live Liquidation <em style={{ color: 'var(--blue)' }}>Radar</em>
          </div>

          <div className="radar-grid" style={{ flex: 1, minHeight: 0 }}>
            {/* Feed */}
            <div className="card feed-card">
              <div className="feed-head">
                <div>
                  <div className="fh-title">WALLETS AT RISK</div>
                  <div className="fh-sub">AAVE V3 · BASE · POWERED BY PYTH NETWORK · LIVE</div>
                </div>
                <div className="crit-badge">
                  <div className="cb-num" id="crit-num">
                    {critCount}
                  </div>
                  <div className="cb-lbl">CRITICAL</div>
                </div>
              </div>

              <div className="feed-cols">
                <span>WALLET</span>
                <span>COLLATERAL</span>
                <span>HEALTH</span>
                <span>LIQ PRICE</span>
                <span>RISK</span>
              </div>

              <div className="feed-rows-wrap" id="feed-rows">
                {slice.length === 0 ? (
                  <div style={{ padding: 18, color: 'var(--t3)', fontSize: 12 }}>
                    No critical wallets found right now. Try the Shock Simulator to stress-test.
                  </div>
                ) : null}
                {slice.map((w) => {
                  const r = riskFromHF(w.h)
                  return (
                    <div className="feed-row" key={w.addr + w.proto}>
                      <div className="fr-info">
                        <div className="fr-dot" style={{ background: r.colorVar, boxShadow: `0 0 7px ${r.colorVar}` }} />
                        <div>
                          <div className="fr-addr">{w.addr}</div>
                          <div className="fr-proto">{w.proto}</div>
                        </div>
                      </div>
                      <div className="fr-col">{fmtUsd(w.col, 0)}</div>
                      <div className="fr-health" style={{ color: r.colorVar }}>
                        {w.h.toFixed(3)}
                      </div>
                      <div className="fr-liq">{fmtUsd(w.liq, 0)}</div>
                      <div className={'badge ' + r.badgeClass}>{r.band}</div>
                    </div>
                  )
                })}
              </div>

              <div className="pagination">
                <div className="page-info" id="page-info">
                  {pageInfoText}
                </div>
                <div className="page-btns">
                  <button className="page-btn" id="btn-prev" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page === 1}>
                    ← PREV
                  </button>
                  {[1, 2, 3, 4, 5].map((p) => (
                    <button key={p} className={'page-btn ' + (p === page ? 'active' : '')} id={`btn-p${p}`} onClick={() => setPage(p)}>
                      {p}
                    </button>
                  ))}
                  <button
                    className="page-btn"
                    id="btn-next"
                    onClick={() => setPage((p) => Math.min(5, p + 1))}
                    disabled={start + PER_PAGE >= total}
                  >
                    NEXT →
                  </button>
                </div>
              </div>
            </div>

            {/* Sidebar */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minHeight: 0 }}>
              <div className="card" style={{ ['--c-top' as any]: 'linear-gradient(90deg,var(--purple),var(--blue))', padding: 18 }}>
                <div style={{ fontSize: 9, letterSpacing: '0.2em', color: 'var(--t3)', marginBottom: 10 }}>PROTOCOL STATS</div>
                <div style={{ fontSize: 11, color: 'var(--t2)', lineHeight: 2.2 }}>
                  Total collateral:{' '}
                  <span style={{ color: 'var(--t1)', fontFamily: "'JetBrains Mono',monospace" }}>
                    {radarTotals?.totalCollateralUsd ? fmtUsd(radarTotals.totalCollateralUsd, 0) : '$—'}
                  </span>
                  <br />
                  At-risk value:{' '}
                  <span style={{ color: 'var(--orange)', fontFamily: "'JetBrains Mono',monospace" }} id="sidebar-atrisk">
                    {atRiskStr}
                  </span>
                  <br />
                  Critical wallets:{' '}
                  <span style={{ color: 'var(--red)', fontFamily: "'JetBrains Mono',monospace" }} id="sidebar-crit">
                    {critCount === 0 ? 'No critical wallets found' : `${critCount} wallets`}
                  </span>
                  <br />
                  Last updated:{' '}
                  <span style={{ color: 'var(--t3)', fontFamily: "'JetBrains Mono',monospace" }} id="sidebar-time">
                    {sidebarTime}
                  </span>
                </div>
              </div>

              <div className="card" style={{ ['--c-top' as any]: 'linear-gradient(90deg,var(--cyan),var(--blue))', padding: 18 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 }}>
                  <div style={{ fontSize: 9, letterSpacing: '0.2em', color: 'var(--t3)' }}>LIQUIDSENSE SHOCK SIMULATOR</div>
                  <div style={{ fontFamily: "'JetBrains Mono',monospace", color: shockEnabled ? 'var(--cyan)' : 'var(--t3)', fontSize: 11 }}>
                    {shockEnabled ? shockLabel : 'OFF'}
                  </div>
                </div>

                <div style={{ marginTop: 12, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                  <select className="w-select" style={{ flex: '0 0 auto', width: 140 }} value={shockAsset} onChange={(e) => setShockAsset(e.target.value as PriceSym)}>
                    <option value="ETH">ETH</option>
                    <option value="BTC">BTC</option>
                    <option value="SOL">SOL</option>
                  </select>

                  <input
                    type="range"
                    min={-0.3}
                    max={0.1}
                    step={0.01}
                    value={shockPct}
                    onChange={(e) => setShockPct(Number(e.target.value))}
                    style={{ flex: '1 1 220px' }}
                  />

                  <button className="page-btn" style={{ padding: '10px 12px' }} onClick={() => setShockEnabled((v) => !v)}>
                    {shockEnabled ? 'DISABLE' : 'APPLY'}
                  </button>
                </div>

                <div style={{ marginTop: 10, fontSize: 12, color: 'var(--t2)', lineHeight: 1.8 }}>
                  Est. liquidations under shock:{' '}
                  <span style={{ color: 'var(--red)', fontFamily: "'JetBrains Mono',monospace" }}>
                    {radarTotals ? radarTotals.liquidations : '—'}
                  </span>
                  <br />
                  Wallets below threshold:{' '}
                  <span style={{ color: 'var(--orange)', fontFamily: "'JetBrains Mono',monospace" }}>
                    {radarTotals ? radarTotals.belowThreshold : '—'}
                  </span>
                  <br />
                  Users analyzed:{' '}
                  <span style={{ color: 'var(--t3)', fontFamily: "'JetBrains Mono',monospace" }}>
                    {radarTotals ? radarTotals.usersAnalyzed : '—'}
                  </span>
                </div>

                <div style={{ marginTop: 10, fontSize: 11, color: 'var(--t3)' }}>
                  Powered by Pyth price feeds + Aave V3 Base subgraph. Use this to create a non-empty demo.
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* SECTION 2 */}
        <div className="section" id="sec-checker">
          <div className="checker-shell">
            {/* SECTION label removed */}
            <div className="sec-title" style={{ textAlign: 'center' }}>
              Wallet <em style={{ color: 'var(--cyan)' }}>Health Check</em>
            </div>

            <div className="card ck-card" style={{ marginBottom: 16 }}>
              <div className="ck-h">PASTE ANY WALLET ADDRESS</div>
              <div className="ck-s">
                Get an instant liquidation risk score powered by Pyth Network live price feeds. Works on Aave, Compound and Morpho Blue.
              </div>

              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 10 }}>
                <button
                  className="page-btn"
                  style={{ padding: '10px 12px' }}
                  onClick={() => {
                    const w = allWallets.find((x) => x.h < 1.15) || allWallets[0]
                    if (w) setCheckAddr(w.addr)
                  }}
                >
                  Risky wallet (demo)
                </button>
                <button
                  className="page-btn"
                  style={{ padding: '10px 12px' }}
                  onClick={() => {
                    const w = [...allWallets].sort((a, b) => b.h - a.h)[0]
                    if (w) setCheckAddr(w.addr)
                  }}
                >
                  Safe wallet (demo)
                </button>
                <button
                  className="page-btn"
                  style={{ padding: '10px 12px' }}
                  onClick={() => {
                    setShockAsset('ETH')
                    setShockPct(-0.15)
                    setShockEnabled(true)
                  }}
                >
                  Stress: -15% ETH
                </button>
              </div>
              <input
                className="w-input"
                id="w-input"
                placeholder="0x... paste wallet address"
                maxLength={42}
                value={checkAddr}
                onChange={(e) => setCheckAddr(e.target.value)}
                onKeyDown={onFullKey}
              />
              <select className="w-select" defaultValue="AAVE V3 — BASE">
                <option>AAVE V3 — BASE</option>
                <option>COMPOUND V3</option>
                <option>MORPHO BLUE</option>
              </select>
              <button className="analyze-btn" onClick={doCheck}>
                ⚡ ANALYZE RISK NOW
              </button>
            </div>

            <div className={'card result-card ' + (result ? 'show' : '')} id="result-card">
              <div className="rr-meta">
                <div className="rr-addr" id="rr-addr">
                  {result?.short || '—'}
                </div>
                <div className="rr-ts" id="rr-ts">
                  {result?.ts || '—'}
                </div>
              </div>

              <div className="score-center">
                <div className="score-lbl">HEALTH SCORE</div>
                <div className="score-num" id="rr-score" style={{ color: result ? result.colorVar : undefined }}>
                  {result?.score ?? '—'}
                </div>
                <div className="score-status" id="rr-status" style={{ color: result ? result.colorVar : undefined }}>
                  {result?.status || '—'}
                </div>
              </div>

              <div className="gauge-wrap">
                <div className="gauge-bar">
                  <div className="gauge-fill" id="g-fill" style={{ width: `${result?.gauge.widthPct ?? 0}%`, background: result?.gauge.background }} />
                </div>
                <div className="gauge-labels">
                  <span style={{ color: 'var(--red)' }}>CRITICAL</span>
                  <span style={{ color: 'var(--orange)' }}>HIGH</span>
                  <span style={{ color: 'var(--yellow)' }}>MED</span>
                  <span style={{ color: 'var(--green)' }}>SAFE</span>
                </div>
              </div>

              <div className="stats-grid">
                <div className="stat-box">
                  <div className="sb-lbl">COLLATERAL</div>
                  <div className="sb-val" id="sb-col">
                    {result?.collateral || '—'}
                  </div>
                  <div className="sb-sub">USD locked</div>
                </div>
                <div className="stat-box">
                  <div className="sb-lbl">DEBT</div>
                  <div className="sb-val" id="sb-debt">
                    {result?.debt || '—'}
                  </div>
                  <div className="sb-sub">total borrowed</div>
                </div>
                <div className="stat-box">
                  <div className="sb-lbl">LIQ PRICE</div>
                  <div className="sb-val" id="sb-liq">
                    {result?.liq || '—'}
                  </div>
                  <div className="sb-sub">ETH trigger</div>
                </div>
                <div className="stat-box">
                  <div className="sb-lbl">TIME TO LIQ</div>
                  <div className="sb-val" id="sb-time">
                    {result?.time || '—'}
                  </div>
                  <div className="sb-sub">at current rate</div>
                </div>
              </div>

              <div className={result?.alertClass || 'alert-strip'} id="alert-strip">
                {result?.alertText || '—'}
              </div>
            </div>

            {result ? (
              <button
                className="analyze-btn"
                style={{ marginTop: 12 }}
                onClick={() => {
                  setResult(null)
                  setCheckAddr('')
                  // try to bring focus back to the input
                  setTimeout(() => document.getElementById('w-input')?.focus(), 0)
                }}
              >
                CHECK ANOTHER WALLET
              </button>
            ) : null}
          </div>
        </div>

        {/* SECTION 3 (REPLACED) */}
        <div className="section" id="sec-stats">
          {/* SECTION label removed */}
          <div className="sec-title">
            Safe <em style={{ color: 'var(--orange)' }}>Builder</em>
          </div>

          <div className="stats-row">
            {/* A) SAFE POSITION BUILDER */}
            <div className="card b-card" style={{ ['--c-top' as any]: 'linear-gradient(90deg,var(--teal),var(--green))' }}>
              <div className="bc-h">SAFE POSITION BUILDER</div>
              <div className="bc-s">Quick safety buffer estimates (MVP)</div>

              <div className="stats-grid" style={{ gridTemplateColumns: '1fr 1fr', marginBottom: 12 }}>
                <div className="stat-box">
                  <div className="sb-lbl">COLLATERAL ASSET</div>
                  <select
                    className="w-select"
                    value={(window as any).__sp_asset || 'ETH'}
                    onChange={(e) => {
                      ;(window as any).__sp_asset = e.target.value
                      window.dispatchEvent(new Event('sp:update'))
                    }}
                    style={{ marginBottom: 0 }}
                  >
                    <option value="ETH">ETH</option>
                    <option value="BTC">BTC</option>
                    <option value="SOL">SOL</option>
                  </select>
                </div>
                <div className="stat-box">
                  <div className="sb-lbl">COLLATERAL AMOUNT</div>
                  <input
                    className="w-input"
                    placeholder="e.g. 2.5"
                    defaultValue={(window as any).__sp_amt || ''}
                    onChange={(e) => {
                      ;(window as any).__sp_amt = e.target.value
                      window.dispatchEvent(new Event('sp:update'))
                    }}
                    style={{ marginBottom: 0 }}
                  />
                </div>
              </div>

              <div className="stat-box" style={{ marginBottom: 12 }}>
                <div className="sb-lbl">CURRENT DEBT (USD) (OPTIONAL)</div>
                <input
                  className="w-input"
                  placeholder="e.g. 1500"
                  defaultValue={(window as any).__sp_debt || ''}
                  onChange={(e) => {
                    ;(window as any).__sp_debt = e.target.value
                    window.dispatchEvent(new Event('sp:update'))
                  }}
                  style={{ marginBottom: 0 }}
                />
              </div>

              <SafePositionReadout PX={PX} />
            </div>

            {/* B) YIELD VS RISK */}
            <div className="card b-card" style={{ ['--c-top' as any]: 'linear-gradient(90deg,var(--blue),var(--cyan))' }}>
              <div className="bc-h">YIELD VS RISK COMPARISON</div>
              <div className="bc-s">Rates: approximate for MVP</div>
              <YieldRiskTable />
            </div>
          </div>

          {/* FOOTER */}
          <div className="os-footer">
            <div className="os-footer-inner">
              <div className="os-footer-top">
                <div className="os-footer-brand">
                  <div className="os-footer-logo">LIQUIDSENSE</div>
                  <div className="os-footer-tag">
                    Powered by <img className="pyth-logo" src="https://pyth.network/favicon.ico" alt="Pyth Network" /> Pyth Network
                  </div>
                  <div className="os-footer-tag" style={{ maxWidth: 420 }}>
                    Real-time liquidation radar + wallet health checks.
                  </div>
                </div>

                <div className="os-footer-links">
                  <span>Twitter/X · Coming Soon</span>
                  <span>Telegram · Coming Soon</span>
                  <span>Discord · Coming Soon</span>
                  <a href="mailto:hello@oraclesim.xyz">Email · hello@oraclesim.xyz</a>
                </div>
              </div>

              <div className="os-footer-bottom">
                <span>© 2026 LiquidSense. All rights reserved.</span>
                <span style={{ fontFamily: "'JetBrains Mono',monospace" }}>hello@oraclesim.xyz</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </>
  )
}
