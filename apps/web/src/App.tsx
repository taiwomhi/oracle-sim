import { useCallback, useEffect, useMemo, useState } from 'react'
import './liquidsense-v2.css'

type PriceSym = 'BTC' | 'ETH' | 'SOL'

type PriceItem = {
  symbol: string
  price: number
  feedId?: string
  publishTime?: number
  conf?: number
  expo?: number
}

type RadarItem = {
  wallet: string
  healthFactor: number
  collateralUsd: number
  collateralAdjUsd?: number
  debtUsd: number
}

type RadarTotals = {
  usersAnalyzed: number
  totalCollateralUsd: number
  totalDebtUsd: number
  belowThreshold: number
  liquidations: number
}

type WalletComputed = {
  healthFactor?: number
  riskScore?: number
  collateralUsd?: number
  collateralAdjUsd?: number
  debtUsd?: number
  timeToLiqLabel?: string
}

type WalletPosition = {
  symbol: string
  collateralEnabled: boolean
  aTokenUsd: number
  debtUsd: number
}

type WalletResp = {
  ok: boolean
  address: string
  found: boolean
  positions: WalletPosition[]
  computed: WalletComputed
}

type TabKey = 'radar' | 'checker' | 'shock' | 'safe'

const DEFAULT_API = (import.meta as any).env?.VITE_API_URL || 'https://considerate-success-production-8c54.up.railway.app'

function fmtUsd(n: number, maxFrac = 0) {
  const v = Number.isFinite(n) ? n : 0
  return '$' + v.toLocaleString('en-US', { maximumFractionDigits: maxFrac })
}

function shortAddr(addr: string) {
  if (!addr) return ''
  if (addr.length < 10) return addr
  return addr.slice(0, 6) + '...' + addr.slice(-4)
}

type RiskBand = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'SAFE'
function riskFromHF(hf: number): { band: RiskBand; dot: string; badgeClass: string; color: string } {
  if (hf < 1.05) return { band: 'CRITICAL', dot: 'var(--red)', badgeClass: 'ls-badge bc', color: 'var(--red)' }
  if (hf < 1.15) return { band: 'HIGH', dot: 'var(--orange)', badgeClass: 'ls-badge bh', color: 'var(--orange)' }
  if (hf < 1.3) return { band: 'MEDIUM', dot: 'var(--yellow)', badgeClass: 'ls-badge bm', color: 'var(--yellow)' }
  return { band: 'SAFE', dot: 'var(--green)', badgeClass: 'ls-badge bs', color: 'var(--green)' }
}

function scoreFromComputed(c: WalletComputed | undefined): { score: number; label: string; color: string; gaugePct: number } {
  const hf = c?.healthFactor
  // Prefer backend riskScore if present
  const rs = c?.riskScore
  if (typeof rs === 'number' && Number.isFinite(rs) && rs > 0) {
    // Convert 0..3-ish to 0..100 (clamp)
    const score = Math.max(0, Math.min(100, Math.round((rs / 3) * 100)))
    return scoreFromScore(score)
  }

  if (typeof hf === 'number' && Number.isFinite(hf)) {
    // Map hf to a 0..100 score (lower HF => worse)
    const score = Math.max(0, Math.min(100, Math.round(((2.0 - hf) / 1.3) * 100)))
    return scoreFromScore(score)
  }

  return scoreFromScore(50)
}

function scoreFromScore(score: number) {
  const s = Math.max(0, Math.min(100, Math.round(score)))
  if (s >= 75) return { score: s, label: 'SAFE — LOW RISK', color: 'var(--green)', gaugePct: 85 }
  if (s >= 50) return { score: s, label: 'MEDIUM RISK', color: 'var(--yellow)', gaugePct: 62 }
  if (s >= 30) return { score: s, label: 'HIGH RISK — ACT NOW', color: 'var(--orange)', gaugePct: 38 }
  return { score: s, label: 'CRITICAL — LIQUIDATION LIKELY', color: 'var(--red)', gaugePct: 18 }
}

async function jget<T>(url: string): Promise<T> {
  const r = await fetch(url)
  if (!r.ok) throw new Error(`http_${r.status}`)
  return (await r.json()) as T
}

export default function App() {
  const API = DEFAULT_API

  const [tab, setTab] = useState<TabKey>('radar')

  // Prices
  const [PX, setPX] = useState<Record<PriceSym, number>>({ BTC: 0, ETH: 0, SOL: 0 })
  const [PP, setPP] = useState<Record<PriceSym, number>>({ BTC: 0, ETH: 0, SOL: 0 })

  // Radar
  const [radar, setRadar] = useState<RadarItem[]>([])
  const [totals, setTotals] = useState<RadarTotals | null>(null)
  const [radarTs, setRadarTs] = useState<number | null>(null)
  const [radarErr, setRadarErr] = useState<string | null>(null)

  // Pagination
  const PER_PAGE = 10
  const [page, setPage] = useState(1)

  // Wallet checker
  const [addr, setAddr] = useState('')
  const [wallet, setWallet] = useState<WalletResp | null>(null)
  const [walletLoading, setWalletLoading] = useState(false)
  const [walletErr, setWalletErr] = useState<string | null>(null)

  const resetChecker = useCallback(() => {
    setWallet(null)
    setWalletErr(null)
    setWalletLoading(false)
    setAddr('')
  }, [])

  // Shock
  const [shockAsset, setShockAsset] = useState<PriceSym>('ETH')
  const [shockPct, setShockPct] = useState(-15)
  const [shockTotals, setShockTotals] = useState<RadarTotals | null>(null)
  const [shockLoading, setShockLoading] = useState(false)
  const [shockErr, setShockErr] = useState<string | null>(null)

  // Safe builder
  const [sbAsset, setSbAsset] = useState<'ETH' | 'WBTC' | 'USDC'>('ETH')
  const [sbCol, setSbCol] = useState('')
  const [sbDebt, setSbDebt] = useState('')
  const [sbRes, setSbRes] = useState<{ d7: number; d14: number; d30: number } | null>(null)

  // --- Fetch Pyth prices ---
  useEffect(() => {
    let stop = false

    async function tick() {
      try {
        const data = await jget<{ ok: boolean; prices: Record<string, PriceItem> }>(`${API}/pyth/prices`)
        if (!data?.prices) return

        const next: Record<PriceSym, number> = { ...PX }
        ;(['BTC', 'ETH', 'SOL'] as PriceSym[]).forEach((s) => {
          const it = data.prices[s]
          if (!it) return
          next[s] = Number(it.price) || 0
        })

        if (!stop) {
          setPP((prev) => ({ ...prev, ...PX }))
          setPX(next)
        }
      } catch {
        // ignore; keep last
      }
    }

    tick()
    const id = setInterval(tick, 10_000)
    return () => {
      stop = true
      clearInterval(id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [API])

  const fetchRadar = useCallback(
    async (opts?: { shock?: boolean }) => {
      const isShock = opts?.shock
      try {
        if (isShock) {
          setShockLoading(true)
          setShockErr(null)
        } else {
          setRadarErr(null)
        }

        const qp = new URLSearchParams({ limit: '50' })
        if (isShock) {
          qp.set('shockAsset', shockAsset)
          qp.set('shockPct', String(shockPct))
        }

        const data = await jget<{ ok: boolean; items: RadarItem[]; totals: RadarTotals; ts?: number }>(`${API}/aave/radar?${qp.toString()}`)

        if (isShock) {
          setShockTotals(data.totals)
        } else {
          setRadar(data.items || [])
          setTotals(data.totals)
          setRadarTs(data.ts || null)
          setPage(1)
        }
      } catch (e: any) {
        const msg = String(e?.message || e)
        if (isShock) setShockErr(msg)
        else setRadarErr(msg)
      } finally {
        if (isShock) setShockLoading(false)
      }
    },
    [API, shockAsset, shockPct],
  )

  useEffect(() => {
    fetchRadar()
  }, [fetchRadar])

  const onCheck = useCallback(async () => {
    const a = addr.trim()
    if (!a) return
    setWalletLoading(true)
    setWalletErr(null)
    try {
      const data = await jget<WalletResp>(`${API}/aave/wallet/${a}`)
      setWallet(data)
      setTab('checker')
    } catch (e: any) {
      setWalletErr(String(e?.message || e))
      setWallet(null)
    } finally {
      setWalletLoading(false)
    }
  }, [API, addr])

  const score = useMemo(() => scoreFromComputed(wallet?.computed), [wallet])

  const priceChip = (sym: PriceSym) => {
    const price = PX[sym] || 0
    const prev = PP[sym] || 0
    const chg = prev ? ((price - prev) / prev) * 100 : 0
    const priceText = price >= 1000 ? '$' + price.toLocaleString('en-US', { maximumFractionDigits: 0 }) : '$' + price.toFixed(2)
    const chgText = (chg >= 0 ? '+' : '') + chg.toFixed(2) + '%'

    return (
      <div className="ls-pc">
        <span className="ls-pc-s">{sym}</span>
        <span className="ls-pc-p">{priceText}</span>
        <span className={'ls-pc-c ' + (chg >= 0 ? 'up' : 'dn')}>{chgText}</span>
      </div>
    )
  }

  const slice = useMemo(() => {
    const start = (page - 1) * PER_PAGE
    return radar.slice(start, start + PER_PAGE)
  }, [radar, page])

  const radarTotalRows = radar.length
  const pageCount = Math.max(1, Math.ceil(radarTotalRows / PER_PAGE))

  const atRiskUsd = totals?.totalDebtUsd ? totals.totalDebtUsd : 0
  const critNow = useMemo(() => radar.filter((w) => w.healthFactor < 1.05).length, [radar])

  const onRadarRow = useCallback(
    (w: RadarItem) => {
      setAddr(w.wallet)
      void onCheck()
    },
    [onCheck],
  )

  const calcSafe = useCallback(() => {
    const col = Number(String(sbCol).replace(/[$,\s]/g, ''))
    const debt = Number(String(sbDebt).replace(/[$,\s]/g, ''))
    if (!Number.isFinite(col) || !Number.isFinite(debt) || col <= 0 || debt <= 0) {
      setSbRes(null)
      return
    }

    // A simple heuristic: target HF 1.45/1.65/1.95 with an 80% liquidation threshold factor.
    const lt = 0.8
    const needFor = (targetHF: number) => Math.max(0, (debt * targetHF) / lt - col)

    setSbRes({ d7: needFor(1.45), d14: needFor(1.65), d30: needFor(1.95) })
  }, [sbCol, sbDebt])

  return (
    <div className="ls-app">
      {/* TOPBAR */}
      <div className="ls-topbar">
        <div className="ls-logo" onClick={() => setTab('radar')} style={{ cursor: 'pointer' }}>
          <div className="ls-logo-mark">⚡</div>
          <div className="ls-logo-text">
            Liquid<span>Sense</span>
          </div>
        </div>

        <div className="ls-tb-right">
          <div className="ls-price-row">
            {priceChip('BTC')}
            {priceChip('ETH')}
            {priceChip('SOL')}
          </div>
          <div className="ls-live-badge">
            <div className="dot" />
            <img src="https://pyth.network/favicon.ico" alt="Pyth" />
            PYTH PRICE FEEDS
          </div>
        </div>
      </div>

      {/* PAGE */}
      <div className="ls-page">
        {/* RADAR */}
        <div className={'ls-sec ' + (tab === 'radar' ? 'on' : '')} id="s-radar">
          <div className="ls-stat-strip">
            <div className="ls-sbox">
              <div className="ls-sbox-lbl">TOTAL AT RISK</div>
              <div className="ls-sbox-val" style={{ color: 'var(--red)' }}>
                {fmtUsd(atRiskUsd, atRiskUsd >= 100_000 ? 0 : 2)}
              </div>
              <div className="ls-sbox-sub">{totals?.usersAnalyzed ?? 0} wallets scanned</div>
            </div>

            <div className="ls-sbox">
              <div className="ls-sbox-lbl">CRITICAL NOW</div>
              <div className="ls-sbox-val" style={{ color: 'var(--orange)' }}>
                {critNow}
              </div>
              <div className="ls-sbox-sub">health factor &lt; 1.05</div>
            </div>
          </div>

          <div className="ls-radar">
            <div className="ls-r-head">
              <span>WALLET</span>
              <span>HEALTH</span>
              <span>RISK</span>
            </div>

            {radarErr ? (
              <div style={{ padding: 14, fontSize: 12, color: 'var(--dim)' }}>Radar error: {radarErr}</div>
            ) : null}

            {slice.map((w) => {
              const r = riskFromHF(w.healthFactor)
              return (
                <div className="ls-r-row" key={w.wallet} onClick={() => onRadarRow(w)}>
                  <div className="ls-wi">
                    <div className="ls-rdot" style={{ background: r.dot, boxShadow: `0 0 6px ${r.dot}` }} />
                    <div>
                      <div className="ls-waddr">{shortAddr(w.wallet)}</div>
                      <div className="ls-wproto">Aave V3 · Base</div>
                    </div>
                  </div>

                  <div className="ls-hval" style={{ color: r.color }}>
                    {Number.isFinite(w.healthFactor) ? w.healthFactor.toFixed(3) : '—'}
                  </div>

                  <div className={r.badgeClass}>{r.band}</div>
                </div>
              )
            })}

            <div className="ls-pagi">
              <div className="ls-pagi-info">
                {radarTotalRows === 0
                  ? '0 results'
                  : `${(page - 1) * PER_PAGE + 1}–${Math.min(page * PER_PAGE, radarTotalRows)} of ${radarTotalRows}`} 
              </div>
              <div className="ls-pagi-btns">
                {[1, 2, 3].map((p) => (
                  <button key={p} className={'ls-pbtn ' + (p === page ? 'on' : '')} onClick={() => setPage(Math.min(pageCount, p))}>
                    {p}
                  </button>
                ))}
                <button className="ls-pbtn" onClick={() => setPage((p) => Math.min(pageCount, p + 1))}>
                  →
                </button>
              </div>
            </div>
          </div>

          <div style={{ padding: '0 2px', fontSize: 10, color: 'var(--dim)', fontFamily: 'Share Tech Mono, monospace' }}>
            {radarTs ? `last update: ${new Date(radarTs * 1000).toLocaleTimeString()}` : ''}
          </div>
        </div>

        {/* CHECKER */}
        <div className={'ls-sec ' + (tab === 'checker' ? 'on' : '')} id="s-checker">
          <div className="ls-card">
            <div className="ls-card-title">Wallet Health Check</div>
            <div className="ls-card-sub">Paste any address for instant liquidation risk score</div>

            <input
              className="ls-input"
              placeholder="0x... paste wallet address"
              value={addr}
              onChange={(e) => setAddr(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void onCheck()
              }}
            />
            <button className="ls-btn" onClick={() => void onCheck()} disabled={walletLoading}>
              ⚡ {walletLoading ? 'ANALYZING…' : 'ANALYZE RISK NOW'}
            </button>

            {walletErr ? <div style={{ marginTop: 10, fontSize: 12, color: 'var(--orange)' }}>Error: {walletErr}</div> : null}

            {wallet ? (
              <div className="ls-result">
                <div className="ls-score-c">
                  <div className="ls-score-lbl">HEALTH SCORE</div>
                  <div className="ls-score-n" style={{ color: score.color }}>
                    {score.score}
                  </div>
                  <div className="ls-score-st" style={{ color: score.color }}>
                    {wallet.found ? score.label : 'NO AAVE POSITION FOUND'}
                  </div>
                </div>

                <div className="ls-gauge">
                  <div className="ls-gauge-f" style={{ width: `${score.gaugePct}%` }} />
                </div>
                <div className="ls-gauge-lbls">
                  <span style={{ color: 'var(--red)' }}>CRITICAL</span>
                  <span style={{ color: 'var(--orange)' }}>HIGH</span>
                  <span style={{ color: 'var(--yellow)' }}>MED</span>
                  <span style={{ color: 'var(--green)' }}>SAFE</span>
                </div>

                <div className="ls-sg">
                  <div className="ls-si">
                    <div className="ls-si-l">COLLATERAL</div>
                    <div className="ls-si-v">{fmtUsd(wallet.computed?.collateralUsd ?? 0, 2)}</div>
                  </div>
                  <div className="ls-si">
                    <div className="ls-si-l">DEBT</div>
                    <div className="ls-si-v">{fmtUsd(wallet.computed?.debtUsd ?? 0, 2)}</div>
                  </div>
                  <div className="ls-si">
                    <div className="ls-si-l">HEALTH FACTOR</div>
                    <div className="ls-si-v" style={{ color: score.color }}>
                      {(wallet.computed?.healthFactor ?? 0).toFixed(3)}
                    </div>
                  </div>
                  <div className="ls-si">
                    <div className="ls-si-l">TIME TO LIQ</div>
                    <div className="ls-si-v" style={{ color: 'var(--orange)' }}>
                      {wallet.computed?.timeToLiqLabel || '—'}
                    </div>
                  </div>
                </div>

                <div className="ls-alert warn">
                  {wallet.found
                    ? `⚠ ${score.label}: Monitor collateral/debt. If prices move against you, HF can drop quickly.`
                    : `No Aave V3 position found for this address (or no debt). Try another wallet.`}
                </div>

                <button
                  className="ls-btn"
                  style={{ marginTop: 12, background: 'rgba(255,255,255,0.04)', borderColor: 'rgba(255,255,255,0.12)', color: 'var(--bright)' }}
                  onClick={resetChecker}
                >
                  Check Another Wallet
                </button>
              </div>
            ) : null}
          </div>
        </div>

        {/* SHOCK */}
        <div className={'ls-sec ' + (tab === 'shock' ? 'on' : '')} id="s-shock">
          <div className="ls-card">
            <div className="ls-card-title">Shock Simulator</div>
            <div className="ls-card-sub">Simulate Pyth price shocks on live Aave positions</div>

            <div className="ls-asset-tabs">
              {(['ETH', 'BTC', 'SOL'] as PriceSym[]).map((s) => (
                <div key={s} className={'ls-atab ' + (shockAsset === s ? 'on' : '')} onClick={() => setShockAsset(s)}>
                  {s}
                </div>
              ))}
            </div>

            <div className="ls-slider-top">
              <span style={{ color: 'var(--mid)', fontSize: 11 }}>Price Shock</span>
              <span className="ls-sval">{shockPct}%</span>
            </div>

            <input type="range" min={-30} max={0} value={shockPct} onChange={(e) => setShockPct(Number(e.target.value))} />

            <button className="ls-btn" onClick={() => void fetchRadar({ shock: true })} disabled={shockLoading}>
              {shockLoading ? 'SIMULATING…' : 'APPLY SHOCK'}
            </button>

            {shockErr ? <div style={{ marginTop: 10, fontSize: 12, color: 'var(--orange)' }}>Error: {shockErr}</div> : null}

            <div className="ls-shock-grid" style={{ marginTop: 14 }}>
              <div className="ls-shk">
                <div className="ls-shk-v" style={{ color: 'var(--red)' }}>
                  {shockTotals?.liquidations ?? '—'}
                </div>
                <div className="ls-shk-l">LIQUIDATIONS</div>
              </div>
              <div className="ls-shk">
                <div className="ls-shk-v" style={{ color: 'var(--orange)' }}>
                  {shockTotals ? fmtUsd(shockTotals.totalDebtUsd, 0) : '—'}
                </div>
                <div className="ls-shk-l">AT RISK</div>
              </div>
              <div className="ls-shk">
                <div className="ls-shk-v" style={{ color: 'var(--yellow)' }}>
                  {shockTotals?.belowThreshold ?? '—'}
                </div>
                <div className="ls-shk-l">BELOW THRESHOLD</div>
              </div>
            </div>

            <button className="ls-entropy-btn" onClick={() => setShockPct(-1 * (5 + Math.floor(Math.random() * 26)))}>
              🎲 Random Shock
            </button>
          </div>
        </div>

        {/* SAFE */}
        <div className={'ls-sec ' + (tab === 'safe' ? 'on' : '')} id="s-safe">
          <div className="ls-card">
            <div className="ls-card-title">Safe Position Builder</div>
            <div className="ls-card-sub">How much collateral to add to stay liquidation-safe</div>

            <div className="ls-input-grid">
              <div>
                <div className="ls-fl">COLLATERAL ASSET</div>
                <select className="ls-fs" value={sbAsset} onChange={(e) => setSbAsset(e.target.value as any)}>
                  <option>ETH</option>
                  <option>WBTC</option>
                  <option>USDC</option>
                </select>
              </div>
              <div>
                <div className="ls-fl">COLLATERAL (USD)</div>
                <input className="ls-fi" placeholder="$50,000" value={sbCol} onChange={(e) => setSbCol(e.target.value)} />
              </div>
            </div>

            <div>
              <div className="ls-fl">CURRENT DEBT (USD)</div>
              <input className="ls-fi" placeholder="$30,000" value={sbDebt} onChange={(e) => setSbDebt(e.target.value)} style={{ marginBottom: 10 }} />
            </div>

            <button className="ls-calc-btn" onClick={calcSafe}>
              🛡 CALCULATE SAFE POSITION
            </button>

            {sbRes ? (
              <div className="ls-scen">
                <div className="ls-sc-item">
                  <div className="ls-sc-d">7 DAYS</div>
                  <div className="ls-sc-a">+{fmtUsd(sbRes.d7, 0)}</div>
                  <div className="ls-sc-h">HF → 1.45</div>
                </div>
                <div className="ls-sc-item">
                  <div className="ls-sc-d">14 DAYS</div>
                  <div className="ls-sc-a">+{fmtUsd(sbRes.d14, 0)}</div>
                  <div className="ls-sc-h">HF → 1.65</div>
                </div>
                <div className="ls-sc-item">
                  <div className="ls-sc-d">30 DAYS</div>
                  <div className="ls-sc-a">+{fmtUsd(sbRes.d30, 0)}</div>
                  <div className="ls-sc-h">HF → 1.95</div>
                </div>
              </div>
            ) : null}

            <div style={{ marginTop: 10, fontSize: 10, color: 'var(--dim)', fontFamily: 'Share Tech Mono, monospace' }}>
              Assumption: liquidation threshold ~80%. Asset ({sbAsset}) is used for messaging only in this MVP.
            </div>
          </div>

          <div className="ls-card">
            <div className="ls-card-title">Yield vs Risk</div>
            <div className="ls-card-sub">Best lending rates with lowest liquidation risk</div>

            <table className="ls-yield-table">
              <thead>
                <tr>
                  <th>PROTOCOL</th>
                  <th>APY</th>
                  <th>RISK</th>
                  <th>CHAIN</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Aave V3</td>
                  <td className="ls-yield-apy">4.2%</td>
                  <td>
                    <span className="ls-badge bs">LOW</span>
                  </td>
                  <td style={{ color: 'var(--dim)', fontSize: 11 }}>Base</td>
                </tr>
                <tr>
                  <td>Compound V3</td>
                  <td className="ls-yield-apy">3.8%</td>
                  <td>
                    <span className="ls-badge bm">MED</span>
                  </td>
                  <td style={{ color: 'var(--dim)', fontSize: 11 }}>Ethereum</td>
                </tr>
                <tr>
                  <td>Morpho Blue</td>
                  <td className="ls-yield-apy">5.1%</td>
                  <td>
                    <span className="ls-badge bh">HIGH</span>
                  </td>
                  <td style={{ color: 'var(--dim)', fontSize: 11 }}>Base</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* BOTTOM TABS */}
      <div className="ls-bottom-tabs">
        <div className={'ls-tab ' + (tab === 'radar' ? 'active' : '')} onClick={() => setTab('radar')}>
          <div className="ls-tab-ico">🔴</div>
          <div className="ls-tab-lbl">RADAR</div>
        </div>
        <div className={'ls-tab ' + (tab === 'checker' ? 'active' : '')} onClick={() => setTab('checker')}>
          <div className="ls-tab-ico">💊</div>
          <div className="ls-tab-lbl">CHECKER</div>
        </div>
        <div className={'ls-tab ' + (tab === 'shock' ? 'active' : '')} onClick={() => setTab('shock')}>
          <div className="ls-tab-ico">⚡</div>
          <div className="ls-tab-lbl">SIMULATOR</div>
        </div>
        <div className={'ls-tab ' + (tab === 'safe' ? 'active' : '')} onClick={() => setTab('safe')}>
          <div className="ls-tab-ico">🛡</div>
          <div className="ls-tab-lbl">BUILDER</div>
        </div>
      </div>
    </div>
  )
}
