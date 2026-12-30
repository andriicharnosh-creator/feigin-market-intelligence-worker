/**
 * Feigin Electric — Market Intelligence Worker
 * Cron: 0 6 * * * (08:00 Warsaw = 06:00 UTC)
 * Co robi:
 *   1. Pobiera sygnały P1/P2 z ostatnich 24h z Mission Control API
 *   2. Generuje analizę przez Claude (Anthropic API)
 *   3. Przygotowuje digest w kolejce PENDING_APPROVAL; nie wysyła poczty.
 *   4. Poniedziałki: tygodniowy raport do zatwierdzenia.
 */

// Server-owned configuration only. No fallback to a historical deployment.
// An allowed origin is a configuration gate, not evidence that these API
// contracts are active or authorized in AWS. Verify before enabling a worker.
function approvedOrigin(env) {
  const value = env.FEIGIN_MI_API_ORIGIN;
  if (typeof value !== 'string' || value !== value.trim() || !value) throw new Error('MI_DESTINATION_REQUIRED');
  let url;
  try { url = new URL(value); } catch { throw new Error('MI_DESTINATION_DENIED'); }
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.feiginelectric.tech') ||
      url.username || url.password || url.port || url.search || url.hash ||
      url.pathname !== '/' || !(value === url.origin || value === url.origin + '/')) {
    throw new Error('MI_DESTINATION_DENIED');
  }
  return url.origin;
}
export function configurationIssues(env) {
  const missing = ['ANTHROPIC_KEY', 'MI_TRIGGER_TOKEN', 'MISSION_CONTROL_API_KEY'].filter(key => typeof env[key] !== 'string' || !env[key].trim());
  try { approvedOrigin(env); } catch { missing.push('FEIGIN_MI_API_ORIGIN'); }
  return missing;
}
async function internalRequest(env, path, options = {}) {
  const origin = approvedOrigin(env);
  if (typeof env.MISSION_CONTROL_API_KEY !== 'string' || !env.MISSION_CONTROL_API_KEY.trim()) throw new Error('MI_API_KEY_REQUIRED');
  return fetch(origin + path, { ...options, redirect:'error',
    headers: { ...options.headers, Authorization: 'Bearer ' + env.MISSION_CONTROL_API_KEY } });
}

// Źródła do monitorowania
const SOURCES = [
  // Regulacyjne
  { url: 'https://www.ure.gov.pl/pl/urzad/informacje-ogolne/aktualnosci/', name: 'URE Aktualności', type: 'regulatory' },
  { url: 'https://www.pse.pl/aktualnosci', name: 'PSE Aktualności', type: 'regulatory' },
  // Energetyczne
  { url: 'https://wysokienapiecie.pl/', name: 'WysokieNapiecie.pl', type: 'industry' },
  { url: 'https://gramwzielone.pl/', name: 'GramwZielone.pl', type: 'industry' },
  { url: 'https://www.cire.pl/', name: 'CIRE.pl', type: 'industry' },
  // Przetargi
  { url: 'https://ted.europa.eu/TED/search/search.do?FILTERS=analizator+energii,kompensacja+mocy+biernej,EMS+energia', name: 'TED Przetargi', type: 'tender' },
  // LinkedIn (public posts)
  { url: 'https://www.linkedin.com/search/results/content/?keywords=wyłączanie%20falownika%20napięcie&datePosted=past-week', name: 'LinkedIn Energy PL', type: 'social' },
];

const SIGNAL_TRACKS = ['problem_first', 'technology_first', 'opportunity_first'];
const SEARCH_QUERIES = [
  'dlaczego rachunki za energię rosną w zakładzie',
  'nie wiemy które urządzenia zużywają energię',
  'awarie maszyn przerwy zasilania przyczyny',
  'monitoring zużycia energii wielu obiektów',
  'fotowoltaika niska autokonsumpcja problem',
  'moc bierna kompensacja opłaty przemysł',
  'jakość energii harmoniczne zakłócenia',
  'przetarg monitoring energia audyt modernizacja'
];

// Read only: retrieve actual public pages. A model must not invent sources.
async function retrievePublicSources() {
  const retrieved = [];
  for (const source of SOURCES) {
    try {
      const url = new URL(source.url);
      if (url.protocol !== 'https:') continue;
      const response = await fetch(url.toString(), { headers: { 'Accept': 'text/html,application/rss+xml,application/xml,text/plain' }, redirect: 'follow' });
      if (!response.ok) continue;
      const finalUrl = new URL(response.url);
      if (finalUrl.protocol !== 'https:') continue;
      const contentType = response.headers.get('content-type') || '';
      if (!/text\/html|text\/plain|application\/(rss\+xml|xml)|text\/xml/i.test(contentType)) continue;
      const raw = (await response.text()).slice(0, 120000);
      const body = raw.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/&(?:nbsp|amp|lt|gt|quot);/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 9000);
      if (body.length < 100) continue;
      retrieved.push({ id: retrieved.length + 1, url: finalUrl.toString(), name: source.name, retrieved_at: new Date().toISOString(), text: body });
    } catch (error) {
      console.warn('[MI] Source unavailable:', source.name);
    }
  }
  return { documents: retrieved, sources: { expected: SOURCES.length, checked:SOURCES.length, retrieved: retrieved.length, unavailable: SOURCES.length - retrieved.length, not_checked:0 } };
}


export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runMarketIntelligence(env).then(result => console.log('[MI] Scheduled receipt:', JSON.stringify(result))));
  },
  async fetch(request, env) {
    if (request.method === 'POST') {
      if (!isAuthorizedTrigger(request, env)) {
        return new Response('Unauthorized', { status: 401 });
      }
      const result = await runMarketIntelligence(env);
      return Response.json(result, { status: result.status === 'COMPLETE' ? 202 : result.status === 'PARTIAL' ? 207 : 503 });
    }
    return new Response('Feigin Market Intelligence Worker', { status: 200 });
  }
};

export function isAuthorizedTrigger(request, env) {
  const expected = String(env.MI_TRIGGER_TOKEN || '').trim();
  const actual = String(request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  return Boolean(expected) && actual === expected;
}

function unavailable(reason, sources = { expected: SOURCES.length, checked:0, retrieved:0, unavailable:0, not_checked:SOURCES.length }) {
  return { status:'UNAVAILABLE', reason, signal_result:'UNKNOWN', sources, signals:{ accepted:0, saved:0, failed:0, rejected:0 }, approval_state:'NOT_REQUESTED' };
}
async function runMarketIntelligence(env) {
  const missing = configurationIssues(env);
  if (missing.length) {
    const result = unavailable('CONFIGURATION_UNAVAILABLE');
    console.warn('[MI] Configuration unavailable:', missing.join(','));
    return { ...result, missing };
  }
  const now = new Date();
  const isMonday = now.getUTCDay() === 1;
  const dateStr = now.toLocaleDateString('pl-PL', { timeZone: 'Europe/Warsaw' });

  // Qualify current destination read paths before spending on the model or
  // writing any signals. A failed read is not an empty source or successful run.
  let existingSignals, brief;
  try { existingSignals = await fetchExistingSignals(env); }
  catch { return unavailable('EXISTING_SIGNALS_UNAVAILABLE'); }
  try { brief = await fetchDailyBrief(env); }
  catch { return unavailable('BRIEF_UNAVAILABLE'); }

  const scan = await scanSourcesWithClaude(env, SEARCH_QUERIES);
  if (scan.status === 'UNAVAILABLE') {
    console.warn('[MI] Scan unavailable:', scan.reason);
    return unavailable(scan.reason, scan.sources);
  }

  const savedSignals = await saveSignals(env, scan.accepted);
  const failed = scan.accepted.length - savedSignals.length;
  const status = scan.status === 'PARTIAL' || failed ? 'PARTIAL' : 'COMPLETE';
  const result = {
    status,
    signal_result: status === 'PARTIAL' ? 'UNKNOWN' : savedSignals.length ? 'SIGNALS_FOUND' : 'NO_NEW_SIGNALS',
    sources:scan.sources,
    signals:{ accepted:scan.accepted.length, saved:savedSignals.length, failed, rejected:scan.rejected },
    approval_state:'NOT_REQUESTED'
  };
  if (status === 'PARTIAL') result.reason = failed ? 'SIGNAL_SAVE_PARTIAL' : scan.reason;
  const allSignals = [...existingSignals, ...savedSignals];
  const emailHtml = generateDigestEmail(allSignals, brief, dateStr, isMonday, result);
  try {
    await queueEmailApproval(env, {
      to: 'a.charnosh@feiginelectric.com',
      cc: ['g.przewozny@feiginelectric.com'],
      subject: isMonday
        ? `📡 Weekly Market Intelligence — ${dateStr}`
        : `📡 Daily Market Intelligence — ${dateStr}`,
      html: emailHtml,
    });
  } catch {
    // A lost response can mean a pending item was created. Never retry
    // automatically or claim delivery from an uncertain receipt.
    console.warn('[MI] Approval acknowledgement unavailable');
    return { ...result, status:'PARTIAL', reason:'APPROVAL_ACK_UNVERIFIED', signal_result:'UNKNOWN', approval_state:'UNKNOWN' };
  }
  console.log('[MI] Scan:', JSON.stringify({ status:result.status, sources:result.sources, signals:result.signals }));
  return { ...result, approval_state:'PENDING_APPROVAL' };
}

async function scanSourcesWithClaude(env, queries) {
  const { documents, sources } = await retrievePublicSources();
  if (!documents.length) return { status:'UNAVAILABLE', reason:'PUBLIC_SOURCES_UNAVAILABLE', sources };

  const prompt = `Jesteś analitykiem FEIGIN AI. Analizuj WYŁĄCZNIE dostarczone, faktycznie pobrane dokumenty.
Priorytet: pytania i nierozwiązane problemy klienta (problem_first).
Zachowaj także technology_first i opportunity_first. Zapytania pomocnicze: ${queries.join('; ')}.
Nie twórz firm, problemów, cytatów ani adresów URL. Nie traktuj samego artykułu branżowego jako potwierdzonego leada.
Zwróć WYŁĄCZNIE tablicę JSON (może być pusta). Każdy obiekt:
{"title":"...", "summary":"...", "source_id":1, "evidence_quote":"dosłowny krótki fragment dokumentu",
"signal_track":"problem_first|technology_first|opportunity_first",
"classification":"problem_klienta|regulacja|przetarg|konkurencja|marketing|trend",
"sector":"...", "technology_angle":"EMS|ECOD|SVG|APF|none",
"priority":"P1|P2|P3", "owner":"Sales", "next_step":"...", "commercial_hypothesis":"..."}
DOKUMENTY:
${documents.map(d => JSON.stringify(d)).join('\n')}`;

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 4000, messages: [{ role: 'user', content: prompt }] }),
    });
    if (!response.ok) throw new Error('Model request failed: ' + response.status);
    const data = await response.json();
    if (data.stop_reason === 'max_tokens') throw new Error('Model response truncated');
    if (typeof data.content?.[0]?.text !== 'string' || !data.content[0].text.trim()) throw new Error('Model response missing text');
    const raw = data.content[0].text.replace(/```json\n?|```/g, '').trim();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('Expected JSON array');
    const accepted = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const doc = documents.find(d => d.id === item.source_id);
      const quote = String(item.evidence_quote || '').trim().replace(/\s+/g, ' ');
      if (!doc || quote.length < 24 || !doc.text.includes(quote)) continue;
      if (!SIGNAL_TRACKS.includes(item.signal_track)) continue;
      const title = String(item.title || '').slice(0, 80);
      if (!title) continue;
      accepted.push({
        title, summary: String(item.summary || '').slice(0, 1000),
        source_name: doc.name, source_url: doc.url, retrieved_at: doc.retrieved_at,
        evidence_quote: quote, signal_track: item.signal_track,
        classification: item.classification || 'trend', sector: item.sector || '',
        technology_angle: item.technology_angle || 'none', evidence_strength: 'medium',
        confidence: 60, priority: item.priority || 'P3', is_actionable: false,
        owner: 'Sales', next_step: 'SALES_REVIEW: sprawdź podmiot, podstawę kontaktu i źródło przed wpisem do CRM',
        facts: quote, commercial_hypothesis: String(item.commercial_hypothesis || '').slice(0, 500),
        review_state: 'SALES_REVIEW',
        duplicate_key: [doc.url, quote.toLowerCase()].join('|').slice(0, 400),
      });
    }
    const rejected = parsed.length - accepted.length;
    return { status: sources.unavailable || rejected ? 'PARTIAL' : 'COMPLETE',
      reason: sources.unavailable ? 'PUBLIC_SOURCES_PARTIAL' : rejected ? 'CANDIDATES_REJECTED' : undefined,
      sources, rejected, accepted };
  } catch {
    console.warn('[MI] Verified source scan failed');
    return { status:'UNAVAILABLE', reason:'MODEL_SCAN_UNAVAILABLE', sources };
  }
}

async function fetchExistingSignals(env) {
  const r = await internalRequest(env,'/api/market-intelligence/signals?status=NEW&limit=20');
  if (!r.ok) throw new Error('MI_EXISTING_SIGNALS_UNAVAILABLE');
  const records = await r.json();
  if (!Array.isArray(records) || records.some(s=>!s || typeof s !== 'object' || Array.isArray(s))) throw new Error('MI_EXISTING_SIGNALS_INVALID');
  return records;
}

async function saveSignals(env, signals) {
  const saved = [];
  for (const signal of signals) {
    try {
      const r = await internalRequest(env,'/api/market-intelligence/signals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signal),
      });
      if (r.ok) {
        const record = await r.json();
        if (record && typeof record === 'object' && !Array.isArray(record)) saved.push(record);
      }
    } catch {
      console.warn('[MI] Signal save unverified');
    }
  }
  return saved;
}

async function fetchDailyBrief(env) {
  const r = await internalRequest(env,'/api/briefing', { cache:'no-store' });
  if (!r.ok) throw new Error('MI_BRIEF_UNAVAILABLE');
  const brief = await r.json();
  if (!brief || typeof brief.date !== 'string' || !Array.isArray(brief.priorities) || brief.priorities.some(p=>!p || typeof p.text!=='string')) throw new Error('MI_BRIEF_INVALID');
  return brief;
}

function generateDigestEmail(signals, brief, dateStr, isWeekly, receipt) {
  const p1 = signals.filter(s => s.priority === 'P1');
  const p2 = signals.filter(s => s.priority === 'P2');
  const p3 = signals.filter(s => s.priority === 'P3');
  const actionable = signals.filter(s => s.is_actionable);

  const signalHtml = (list, color) => list.slice(0, 5).map(s => `
    <div style="border-left:3px solid ${color};padding:10px 14px;margin:8px 0;background:#f9f9f9;border-radius:0 4px 4px 0">
      <div style="font-weight:700;color:#1a1a18;margin-bottom:4px">${s.title}</div>
      <div style="color:#555;font-size:13px;line-height:1.5">${s.summary}</div>
      ${s.next_step ? `<div style="color:#cc0000;font-size:12px;margin-top:6px;font-weight:600">→ ${s.next_step}</div>` : ''}
      <div style="font-size:11px;color:#888;margin-top:4px">
        ${s.sector || ''} · Confidence: ${s.confidence}% · ${s.owner || 'CEO'}
        ${s.source_url ? ` · <a href="${s.source_url}" style="color:#cc0000">Źródło</a>` : ''}
      </div>
    </div>`).join('');

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family:Arial,sans-serif;max-width:680px;margin:0 auto;color:#1a1a18">
  <div style="background:#1a1a18;padding:20px 28px;border-bottom:3px solid #cc0000">
    <div style="color:#fff;font-size:11px;font-family:monospace;letter-spacing:.1em;text-transform:uppercase">Feigin Electric</div>
    <div style="color:#cc0000;font-size:20px;font-weight:700;margin-top:4px">
      ${isWeekly ? '📡 Weekly Market Intelligence' : '📡 Daily Market Intelligence'}
    </div>
    <div style="color:#888;font-size:12px;margin-top:4px">${dateStr}</div>
  </div>

  <div style="padding:20px 28px">
    <p>Stan skanu: <strong>${receipt.status}</strong> · źródła ${receipt.sources.retrieved}/${receipt.sources.expected} · wynik ${receipt.signal_result} · zapisy potwierdzone ${receipt.signals.saved}/${receipt.signals.accepted}. Nie oznacza braku sygnałów poza tym zakresem.</p>
    <!-- KPI -->
    <div style="display:flex;gap:12px;margin-bottom:24px;flex-wrap:wrap">
      <div style="background:#fff5f5;border:1px solid #fcc;padding:12px 16px;border-radius:6px;text-align:center;min-width:100px">
        <div style="font-size:24px;font-weight:700;color:#cc0000">${p1.length}</div>
        <div style="font-size:11px;color:#888;margin-top:2px">P1 Pilne</div>
      </div>
      <div style="background:#fff8e1;border:1px solid #fde68a;padding:12px 16px;border-radius:6px;text-align:center;min-width:100px">
        <div style="font-size:24px;font-weight:700;color:#d48000">${p2.length}</div>
        <div style="font-size:11px;color:#888;margin-top:2px">P2 Ważne</div>
      </div>
      <div style="background:#f0fff4;border:1px solid #bbf7d0;padding:12px 16px;border-radius:6px;text-align:center;min-width:100px">
        <div style="font-size:24px;font-weight:700;color:#15803d">${p3.length}</div>
        <div style="font-size:11px;color:#888;margin-top:2px">P3 Obserwuj</div>
      </div>
      <div style="background:#eff6ff;border:1px solid #bfdbfe;padding:12px 16px;border-radius:6px;text-align:center;min-width:100px">
        <div style="font-size:24px;font-weight:700;color:#1d4ed8">${actionable.length}</div>
        <div style="font-size:11px;color:#888;margin-top:2px">Akcjonowalne</div>
      </div>
    </div>

    ${brief ? `
    <!-- Brief -->
    <div style="background:#f8f8f6;border-radius:6px;padding:14px 16px;margin-bottom:20px">
      <div style="font-size:11px;font-family:monospace;color:#888;text-transform:uppercase;margin-bottom:8px">📋 Stan Operacyjny · ${brief.date}</div>
      ${brief.priorities?.slice(0,3).map(p => `<div style="font-size:13px;color:#333;margin:4px 0">• ${p.text}</div>`).join('') || ''}
    </div>` : ''}

    ${p1.length ? `
    <h3 style="color:#cc0000;border-bottom:2px solid #cc0000;padding-bottom:6px">🔴 P1 — Wymaga natychmiastowej reakcji</h3>
    ${signalHtml(p1, '#cc0000')}` : ''}

    ${p2.length ? `
    <h3 style="color:#d48000;border-bottom:1px solid #fde68a;padding-bottom:6px;margin-top:24px">🟡 P2 — Ważne sygnały</h3>
    ${signalHtml(p2, '#d48000')}` : ''}

    ${p3.length ? `
    <h3 style="color:#15803d;border-bottom:1px solid #bbf7d0;padding-bottom:6px;margin-top:24px">🟢 P3 — Obserwuj</h3>
    ${signalHtml(p3, '#15803d')}` : ''}

    <div style="margin-top:28px;padding-top:16px;border-top:1px solid #eee;font-size:11px;color:#aaa">
      Generowane automatycznie przez Feigin MI Worker ·
      ${dateStr}
    </div>
  </div>
</body>
</html>`;
}

export async function queueEmailApproval(env, { to, cc, subject, html }) {
  const body = {
    state: 'PENDING_APPROVAL',
    channel: 'EMAIL',
    source: 'MARKET_INTELLIGENCE_WORKER',
    from: 'Feigin MI <mi@feiginelectric.pl>',
    to: Array.isArray(to) ? to : [to],
    subject,
    html
  };
  if (cc?.length) body.cc = cc;
  const r = await internalRequest(env,'/api/market-intelligence/outbound-approvals', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`approval queue rejected item: ${r.status}`);
  console.log('[MI] Outbound pending approval:', r.status, subject);
}
