// ═══════════════════════════════════════════════
// KI News Fetcher — läuft wöchentlich via GitHub Actions
// Holt KI-/Tech-/Entwickler-RSS-Feeds, filtert Finanzen/Politik/Polemik
// raus, bewertet + kategorisiert mit Gemini, speichert articles.json
//
// FIXES (2026-09-18):
//  - Echter Gemini-HTTP-Fehler wird jetzt geloggt (Status + Body)
//  - maxOutputTokens 300 -> 2048 (2.5-flash "thinking" gab sonst
//    leeren Text zurück -> alle Scores 0 -> leere Liste)
//  - Wenn die KI-Bewertung fehlschlägt, wird die vorhandene,
//    zuletzt GEFILTERTE articles.json BEHALTEN und NICHT durch
//    ungefilterte News ersetzt oder geleert.
//  - Optionaler ENV-Override GEMINI_MODEL (falls Modell deprecated)
// ═══════════════════════════════════════════════

const { writeFileSync, readFileSync, existsSync } = require('fs');

// ── Kategorien (werden von Gemini pro Artikel vergeben) ──
const CATEGORIES = {
  M: 'Neue Modelle',
  T: 'KI-Tools & Features',
  D: 'Softwareentwicklung',
  A: 'Automatisierung & Agenten',
  F: 'Forschung & Grundlagen',
};

// ── Quellen — deutschsprachige Tech-/KI-/Entwickler-Medien ──
// Bewusst KEINE Finanz-, Wirtschafts-, Politik- oder Marketing-Quellen.
const SOURCES = [
  { name: 'The Decoder',           url: 'https://the-decoder.de/feed/' },
  { name: 'Heise KI',              url: 'https://www.heise.de/thema/Kuenstliche-Intelligenz.xml' },
  { name: 'heise Developer',       url: 'https://www.heise.de/developer/rss/news-atom.xml' },
  { name: 'Heise Softwareentw.',   url: 'https://www.heise.de/thema/Softwareentwicklung.xml' },
  { name: 't3n KI',                url: 'https://t3n.de/tag/kuenstliche-intelligenz/rss.xml' },
  { name: 't3n Software-Entw.',    url: 'https://t3n.de/tag/software-entwicklung/rss.xml' },
  { name: 'Golem.de',              url: 'https://www.golem.de/rss.php?feed=ATOM1.0' },
  { name: 'MIT Tech Review DE',    url: 'https://www.technologyreview.de/feed/' },
  { name: 'Dev-Insider',           url: 'https://www.dev-insider.de/rss/news.xml' },
  { name: 'BigData-Insider',       url: 'https://www.bigdata-insider.de/rss/news.xml' },
  { name: 'Google Deutschland',    url: 'https://blog.google/intl/de-de/feed/' },
  { name: 'Microsoft DE',          url: 'https://news.microsoft.com/de-de/tag/agents/feed/' },
  { name: 'ZDNet DE',              url: 'https://www.zdnet.de/feed/' },
  { name: 'PC-Welt',               url: 'https://www.pcwelt.de/feed/' },
  { name: 'Dataconomy DE',         url: 'https://dataconomy.com/de/feed/' },
];

// ── KI-Relevanz-Filter ──
function isRelevant(art) {
  const title   = art.title.toLowerCase();
  const excerpt = art.excerpt.toLowerCase();
  const KI_KEYWORDS = [
    'künstliche intelligenz','maschinelles lernen','sprachmodell','chatbot','automatisierung',
    'generative ki','deep learning','neuronale',
    'ki-assistent','ki-agent','ki-tool','ki-plattform','ki-modell','ki-gestützt','ki-funktion',
    'chatgpt','gpt-4','gpt-5','copilot','gemini','llama','mistral','grok','claude','perplexity',
    'openai','anthropic','deepmind','hugging face','cohere','mistral ai','deepseek','qwen',
    'large language model','llm','generative ai','foundation model','transformer',
    'agentic','ai agent','ai tool','prompt','fine-tuning','open source modell','open-weight',
    'automation','rpa','n8n','zapier','make.com','workflow','mcp','vibe coding','coding-assistent',
    'cursor','codex','programmier','entwickler',
  ];
  if (/\bki\b/.test(title) || /\bai\b/.test(title)) return true;
  if (KI_KEYWORDS.some(kw => title.includes(kw))) return true;
  if (/\bki\b/.test(excerpt) || /\bai\b/.test(excerpt)) return true;
  if (KI_KEYWORDS.some(kw => excerpt.includes(kw))) return true;
  return false;
}

// ── Ausschluss-Filter: keine Finanzen, Börse, Politik, Polemik ──
const EXCLUDE_KEYWORDS = [
  // Finanzen & Börse
  'aktie','börse','börsengang','ipo','dax','nasdaq','dow jones','kursziel','aktienkurs','anleger',
  'investor','investition','finanzierungsrunde','finanzierung','milliardenbewertung','bewertet mit',
  'quartalszahlen','quartal','umsatz','gewinnwarnung','dividende','übernahme','fusion','kryptowährung',
  'bitcoin','bank','versicherung','fintech','rendite','marktkapitalisierung','blase',
  // Politik & Geopolitik
  'trump','biden','putin','xi jinping','regierung','bundesregierung','minister','wahl','wahlkampf',
  'partei','afd','cdu','spd','grüne','fdp','krieg','militär','rüstung','sanktion','zölle','zoll ',
  'handelsstreit','exportkontrolle','exportverbot','geopolitik','china-','ukraine','russland','israel',
  'gaza','nato','bundeswehr','pentagon','geheimdienst',
  // Polemik, Klagen, Skandale
  'klage','verklagt','gericht','prozess gegen','skandal','streit','vorwurf','vorwürfe','kritik an',
  'entlassung','entlassungen','stellenabbau','jobverlust','job-killer','kündigung',
  // Werbung / Veranstaltungshinweise
  'heise-angebot','anzeige','sponsored','rabatt','deal:','schnäppchen',
];
// Treffer nur am Wortanfang (damit z. B. "Datenbank" nicht wegen "bank" fliegt)
const EXCLUDE_RE = new RegExp('(^|[^a-z0-9äöüß])(' +
  EXCLUDE_KEYWORDS.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'i');
const MAX_AGE_DAYS = 21;
function isExcluded(art) {
  const text = (art.title + ' ' + art.excerpt).toLowerCase();
  return EXCLUDE_RE.test(text);
}

function isRecent(art) {
  return Date.now() - new Date(art.date).getTime() <= MAX_AGE_DAYS * 24 * 3600 * 1000;
}

// ── Fallback-Kategorie per Stichwort (falls Gemini ausfällt) ──
function guessCategory(art) {
  const t = (art.title + ' ' + art.excerpt).toLowerCase();
  if (/(agent|automatisier|automation|workflow|n8n|zapier|rpa|\bmcp\b)/.test(t)) return CATEGORIES.A;
  if (/(entwickler|programmier|coding|code|developer|github|api|sdk|framework|python|javascript)/.test(t)) return CATEGORIES.D;
  if (/(studie|forscher|forschung|paper|benchmark|fraunhofer|universität)/.test(t)) return CATEGORIES.F;
  if (/(modell|gpt-|gemini \d|claude|llama|mistral|deepseek|qwen|veröffentlicht|release)/.test(t)) return CATEGORIES.M;
  return CATEGORIES.T;
}

// ── Sprachfilter: nur deutsche Artikel ──
function isGerman(art) {
  const text = (art.title + ' ' + art.excerpt).toLowerCase();
  if (/[äöüß]/.test(text)) return true;
  const words = [' der ',' die ',' das ',' und ',' mit ',' für ',' ist ',' von ',' auf ',' ein ',' eine ',' wird ',' hat ',' zu ',' im ',' an ',' bei ',' über ',' wie ',' aber ',' auch ',' nur ',' sich ',' sind ',' dem ',' den ',' als ',' oder ',' wenn ',' neue ',' neues '];
  return words.some(w => text.includes(w));
}

// ── XML Parser ──
function extract(xml, tag) {
  const re = new RegExp(
    `<${tag}[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/${tag}>|<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'
  );
  const m = xml.match(re);
  return m ? (m[1] || m[2] || '').trim() : '';
}

function extractLink(xml) {
  const href = xml.match(/<link[^>]+href=["']([^"']+)["']/i);
  if (href) return href[1];
  const text = xml.match(/<link[^>]*>([^<]+)<\/link>/i);
  return text ? text[1].trim() : '';
}

function stripHtml(html) {
  return html.replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
}

function parseRSS(xml, source) {
  const items = [];
  const re = /<(item|entry)[^>]*>([\s\S]*?)<\/(item|entry)>/g;
  let match;
  while ((match = re.exec(xml)) && items.length < 10) {
    const c = match[2];
    const title = stripHtml(extract(c, 'title'));
    const link = extractLink(c);
    const desc = extract(c, 'description') || extract(c, 'summary') || extract(c, 'content');
    const date = extract(c, 'pubDate') || extract(c, 'published') || extract(c, 'updated');
    const imgM = c.match(/<img[^>]+src=["']([^"'> ]+)["']/i);
    const encEl = c.match(/<enclosure[^>]+url=["']([^"']+)["'][^>]+type=["']image/i);
    const mediaEl = c.match(/<media:thumbnail[^>]+url=["']([^"']+)["']/i) ||
                    c.match(/<media:content[^>]+url=["']([^"']+)["'][^>]+type=["']image/i);
    const image = (mediaEl && mediaEl[1]) || (encEl && encEl[1]) || (imgM && imgM[1]) || '';

    if (title && link) {
      items.push({
        title,
        link,
        image,
        excerpt: stripHtml(desc).slice(0, 250),
        date: date ? new Date(date).toISOString() : new Date().toISOString(),
        source: source.name,
        category: '',
        score: 0,
      });
    }
  }
  return items;
}

// ── RSS Fetcher ──
async function fetchFeed(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KINewsBot/1.0)' }
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } catch (e) {
    clearTimeout(timer);
    throw e;
  }
}

// ── Gemini Bewertung ──
// Gibt { scored, okBatches, failedBatches } zurück.
// scored: Artikel mit numerischem score (0-10) oder score=null wenn
// der Batch nicht bewertet werden konnte.
async function scoreWithGemini(articles) {
  const apiKey = process.env.GEMINI_API_KEY;

  // Kein Key -> als kompletter Fehlschlag behandeln (nichts wird bewertet)
  if (!apiKey) {
    console.error('⚠️ GEMINI_API_KEY fehlt — Bewertung nicht möglich.');
    return { scored: articles.map(a => ({ ...a, score: null })), okBatches: 0, failedBatches: 1 };
  }

  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

  const BATCH = 25;
  const scored = [];
  let okBatches = 0;
  let failedBatches = 0;

  for (let i = 0; i < articles.length; i += BATCH) {
    const batch = articles.slice(i, i + BATCH);
    const batchNr = Math.floor(i / BATCH) + 1;

    const liste = batch.map((a, idx) =>
      `${idx + 1}. "${a.title}"\n   ${a.excerpt.slice(0, 200)}`
    ).join('\n\n');

    const prompt = `Du bist Redakteur eines News-Feeds für einen KI-Kurs. Die Teilnehmenden lernen, was KI kann,
welche neuen Modelle und Tools es gibt und wie man KI in Softwareentwicklung und Automatisierung einsetzt.
Der Feed soll rein informativ und sachlich sein.

Bewerte jeden Artikel von 0 bis 10 und ordne ihn einer Kategorie zu.

HOHE Punktzahl (7–10) nur für:
- Neue KI-Modelle oder Modell-Updates (z. B. neue GPT-, Claude-, Gemini-, Llama-, Mistral-Versionen)
- Neue KI-Tools, Software, Apps oder neue Funktionen bestehender KI-Produkte
- KI in der Softwareentwicklung (Coding-Assistenten, Frameworks, APIs, SDKs, Open-Source-Projekte)
- Automatisierung, KI-Agenten, Workflows, Integrationen (z. B. MCP, n8n, Zapier)
- Verständlich erklärte Forschung, Benchmarks, Techniken (z. B. RAG, Fine-Tuning, Prompting)
- Praktische Anleitungen oder Erklärstücke, aus denen man etwas über KI lernen kann

0 Punkte (immer, auch wenn KI erwähnt wird) für:
- Finanzen, Börse, Aktien, Investitionen, Finanzierungsrunden, Unternehmensbewertungen, Umsätze, Übernahmen
- Politik, Geopolitik, Regierungen, Wahlen, Regulierungsstreit, Handelskonflikte, Militär
- Polemik, Meinungsstücke, Skandale, Klagen, Streit zwischen Personen/Firmen, Kontroversen
- Jobverlust-/Angst-Debatten, Clickbait, reine Unternehmens-PR ohne Informationswert
- Englischsprachige Artikel oder Artikel ohne echten KI-/Software-Bezug

Kategorien:
M = Neue Modelle
T = KI-Tools & Features
D = Softwareentwicklung
A = Automatisierung & Agenten
F = Forschung & Grundlagen

Artikel:
${liste}

Antworte NUR mit einer Zeile pro Artikel im Format "Punktzahl;Kategorie" (z. B. "8;M"),
in der gleichen Reihenfolge. Keine Erklärungen.`;

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 2048 },
        }),
      });

      // Echter HTTP-Fehler (z. B. abgelaufener Key, deprecated Modell): loggen, Batch als Fehler markieren
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.error(`  ⚠️ Gemini HTTP ${res.status} (Batch ${batchNr}): ${errText.slice(0, 300)}`);
        batch.forEach(a => scored.push({ ...a, score: null }));
        failedBatches++;
        if (i + BATCH < articles.length) await new Promise(r => setTimeout(r, 1500));
        continue;
      }

      const data = await res.json();
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
      // Format pro Zeile: "Punktzahl;Kategorie" (z. B. "8;M")
      const lines = text.trim().split('\n').map(l => l.trim()).filter(l => /^\d+/.test(l));

      if (lines.length === 0) {
        // Antwort ohne verwertbare Zahlen (z. B. leerer Text bei Token-Limit)
        const finish = data.candidates?.[0]?.finishReason || 'unbekannt';
        console.error(`  ⚠️ Gemini ohne Bewertungen (Batch ${batchNr}, finishReason=${finish})`);
        batch.forEach(a => scored.push({ ...a, score: null }));
        failedBatches++;
      } else {
        batch.forEach((a, idx) => {
          const [rawScore, rawCat] = (lines[idx] || '0').split(';');
          const score = parseInt(rawScore, 10) || 0;
          const category = CATEGORIES[(rawCat || '').trim().toUpperCase()] || guessCategory(a);
          scored.push({ ...a, score, category });
        });
        okBatches++;
        console.log(`  Batch ${batchNr} bewertet (${batch.length} Artikel)`);
      }
    } catch (e) {
      console.error(`  Batch Fehler (${batchNr}): ${e.message}`);
      batch.forEach(a => scored.push({ ...a, score: null }));
      failedBatches++;
    }

    if (i + BATCH < articles.length) await new Promise(r => setTimeout(r, 1500));
  }

  return { scored, okBatches, failedBatches };
}

// ── Hauptprogramm ──
async function main() {
  console.log(`\n🚀 KI News Fetcher gestartet — ${new Date().toLocaleString('de-DE')}`);
  console.log(`📡 ${SOURCES.length} Quellen werden geladen...\n`);

  const allArticles = [];
  let success = 0, failed = 0;

  for (const source of SOURCES) {
    try {
      const xml = await fetchFeed(source.url);
      const articles = parseRSS(xml, source);
      allArticles.push(...articles);
      console.log(`  ✓ ${source.name} (${articles.length} Artikel)`);
      success++;
    } catch (e) {
      console.log(`  ✗ ${source.name}: ${e.message}`);
      failed++;
    }
  }

  // Nur deutsche UND KI-relevante Artikel weiterverarbeiten
  const deutscheArtikel = allArticles.filter(isGerman).filter(isRecent).filter(isRelevant).filter(a => !isExcluded(a));

  console.log(`\n📊 Ergebnis: ${success} Quellen geladen, ${failed} fehlgeschlagen`);
  console.log(`📰 Insgesamt ${allArticles.length} Artikel gesammelt, davon ${deutscheArtikel.length} relevant (deutsch, aktuell, KI-Bezug, ohne Finanzen/Politik)`);
  console.log('\n🤖 Gemini bewertet die Artikel...\n');

  const { scored, okBatches, failedBatches } = await scoreWithGemini(deutscheArtikel);

  // Duplikate entfernen (gleicher Link oder sehr ähnlicher Titel)
  const seenLinks = new Set();
  const seenTitles = new Set();
  const deduped = scored.filter(a => {
    if (seenLinks.has(a.link)) return false;
    const titleKey = a.title.toLowerCase().replace(/[^a-z0-9äöüß]/g, '').slice(0, 40);
    if (seenTitles.has(titleKey)) return false;
    seenLinks.add(a.link);
    seenTitles.add(titleKey);
    return true;
  });

  // Nur echt bewertete Artikel (score ist eine Zahl) über der Schwelle
  const top = deduped
    .filter(a => typeof a.score === 'number' && a.score >= 6)
    .sort((a, b) => b.score - a.score || new Date(b.date) - new Date(a.date));

  // ══════════════════════════════════════════════════════════════
  // 🛟 Kernregel: Wenn die KI-Bewertung fehlgeschlagen ist oder keine
  // Artikel übrig bleiben, wird die VORHANDENE (letzte gute, gefilterte)
  // articles.json BEHALTEN. Sie wird niemals geleert und niemals durch
  // ungefilterte News ersetzt.
  // ══════════════════════════════════════════════════════════════
  const bewertungFehlgeschlagen = okBatches === 0; // kein einziger Batch erfolgreich

  if (bewertungFehlgeschlagen || top.length === 0) {
    console.warn(`\n⚠️ KI-Bewertung nicht verwertbar (ok=${okBatches}, fehler=${failedBatches}, brauchbare Artikel=${top.length}).`);

    let previous = null;
    try {
      if (existsSync('articles.json')) {
        previous = JSON.parse(readFileSync('articles.json', 'utf8'));
      }
    } catch (e) {
      console.error(`  Konnte vorhandene articles.json nicht lesen: ${e.message}`);
      previous = null;
    }

    if (previous && Array.isArray(previous.articles) && previous.articles.length > 0) {
      console.warn(`↩️  Behalte die letzte gute Version (${previous.articles.length} Artikel, Stand ${previous.updated}).`);
      console.log('⏭️  articles.json wird NICHT überschrieben.\n');
      return; // nichts schreiben -> Git-Commit-Schritt überspringt automatisch
    }

    console.error('❌ Keine vorherige gute articles.json vorhanden — Datei bleibt unverändert, um sie nicht zu leeren.\n');
    return;
  }

  // ── Normalfall: KI-Bewertung ok -> kuratierte Liste schreiben ──
  // Mischung über alle Kategorien sicherstellen
  const categories = Object.values(CATEGORIES);
  const selected = [];
  const used = new Set();

  for (const cat of categories) {
    const catArticles = top.filter(a => a.category === cat && !used.has(a.link)).slice(0, 8);
    catArticles.forEach(a => { selected.push(a); used.add(a.link); });
  }

  // Restliche Plätze mit besten verbleibenden füllen
  for (const a of top) {
    if (selected.length >= 40) break;
    if (!used.has(a.link)) { selected.push(a); used.add(a.link); }
  }

  const final = selected.slice(0, 40).sort((a, b) => b.score - a.score);

  console.log(`\n⭐ Top ${final.length} Artikel ausgewählt:`);
  final.forEach((a, i) => console.log(`  ${i + 1}. [${a.score}/10] [${a.category}] ${a.title.slice(0, 60)}`));

  writeFileSync('articles.json', JSON.stringify({
    updated: new Date().toISOString(),
    total_fetched: allArticles.length,
    articles: final,
  }, null, 2));

  console.log('\n✅ articles.json gespeichert!\n');
}

main().catch(e => { console.error(e); process.exit(1); });
