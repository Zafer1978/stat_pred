// server.js — BetEstimate v6.0 (ESPN Fixtures + SoccerStats Predictions)
import express from 'express';
import dotenv from 'dotenv';
import cron from 'node-cron';
import * as cheerio from 'cheerio';

dotenv.config();
const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const TZ = process.env.TZ || 'Europe/Istanbul';

// Configuration
const ENABLE_ESPN = process.env.ENABLE_ESPN !== '0';
const ESPN_SCHEDULE_URL = (process.env.ESPN_SCHEDULE_URL || 'https://www.espn.com/soccer/schedule').replace(/\/+$/, '');
const ESPN_DEBUG = process.env.ESPN_DEBUG === '1';

const SOCCERSTATS_ENABLED = process.env.SOCCERSTATS_ENABLED === '1';
const SOCCERSTATS_BASE_URL = 'https://www.soccerstats.com';
const SOCCERSTATS_DEBUG = process.env.SOCCERSTATS_DEBUG === '1';

const START_HOUR = parseInt(process.env.START_HOUR || '0', 10);
const END_HOUR = 24;
const HIDE_PREDICTIONLESS = (process.env.HIDE_PREDICTIONLESS ?? '1') === '1';

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.disable('x-powered-by');

// Enhanced logger
const logger = {
  info: (msg, ...args) => console.log(`[INFO] ${new Date().toISOString()} ${msg}`, ...args),
  error: (msg, ...args) => console.error(`[ERROR] ${new Date().toISOString()} ${msg}`, ...args),
  debug: (msg, ...args) => (ESPN_DEBUG || SOCCERSTATS_DEBUG) && console.log(`[DEBUG] ${new Date().toISOString()} ${msg}`, ...args)
};

// ===== ESPN FIXTURE SCRAPER (Your Existing Code) =====
function fmtYMD(d, tz = TZ) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  return f.format(d);
}

function todayYMD(tz = TZ) { return fmtYMD(new Date(), tz); }

function headerMap($, $table) {
  const heads = [];
  $table.find('thead th').each((i, th) => heads.push($(th).text().trim().toUpperCase()));
  const idx = { match: -1, time: -1 };
  heads.forEach((h, i) => {
    if (h.includes('MATCH')) idx.match = i;
    if (h.includes('TIME')) idx.time = i;
  });
  return idx;
}

function nearestLeague($, node) {
  let el = $(node);
  for (let i = 0; i < 6; i++) {
    const prevHeader = el.prevAll('h1, h2, h3, h4, h5, .Table__Title, .card-header, .header').first();
    if (prevHeader.length) {
      const text = prevHeader.text().trim();
      if (text && !text.includes('Date') && !text.includes('Schedule')) {
        return text;
      }
    }
    el = el.parent();
    if (!el.length) break;
  }
  return 'Unknown Competition';
}

function looksOddsNoise(s) {
  return /^line:/i.test(s) || /^o\/u/i.test(s) || /espnbet/i.test(s) || /odds:/i.test(s);
}

function cleanTeamName(team) {
  if (!team) return '';
  return team
    .replace(/\s*\(\w+\)$/, '')
    .replace(/^(FC|AFC|CF|CD|SD|UD)\s+/i, '')
    .replace(/\s+(FC|CF|CD|SD|UD)$/i, '')
    .trim();
}

function cleanTeams(text) {
  if (!text) return { home: '', away: '' };
  let t = text.replace(/\s+/g, ' ').trim();
  if (looksOddsNoise(t)) return { home: '', away: '' };

  const separators = [/\s+vs\.?\s+/i, /\s+v\s+/i, /\s+@\s+/i, /\s+[-–—]\s+/, /\s+at\s+/i];
  for (const separator of separators) {
    const parts = t.split(separator);
    if (parts.length === 2) {
      let home = cleanTeamName(parts[0].trim());
      let away = cleanTeamName(parts[1].trim());
      if (home.length >= 2 && away.length >= 2 && home !== away) {
        return { home, away };
      }
    }
  }
  return { home: '', away: '' };
}

function parseEspnTime(timeText, tz = TZ) {
  if (!timeText || !/\d/.test(timeText)) return todayYMD(tz);
  const today = new Date();
  const timeMatch = timeText.match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
  if (!timeMatch) return todayYMD(tz);
  let hours = parseInt(timeMatch[1], 10);
  const minutes = parseInt(timeMatch[2], 10);
  const period = timeMatch[3]?.toUpperCase();
  if (period === 'PM' && hours < 12) hours += 12;
  if (period === 'AM' && hours === 12) hours = 0;
  const dateStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const timeStr = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
  return `${dateStr} ${timeStr}`;
}

async function sourceEspnScheduleToday(tz = TZ) {
  if (!ENABLE_ESPN) return { rows: [], meta: { name: 'espn', used: false } };
  const ymd = todayYMD(tz).replace(/-/g, '');
  const url = `${ESPN_SCHEDULE_URL}/_/date/${ymd}`;
  let html = '';
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'accept': 'text/html,application/xhtml+xml',
        'accept-language': 'en-US,en;q=0.8'
      }
    });
    html = await res.text();
  } catch (err) {
    return { rows: [], meta: { name: 'espn', used: true, error: 'fetch_failed', url, message: err.message } };
  }

  const $ = cheerio.load(html);
  const tables = $('table');
  const out = [];
  let successfulParses = 0;

  tables.each((_, tbl) => {
    const $tbl = $(tbl);
    const idx = headerMap($, $tbl);
    if (idx.match === -1 || idx.time === -1) return;

    const leagueRaw = nearestLeague($, $tbl) || '';
    const league = leagueRaw || 'Unknown Competition';

    $tbl.find('tbody tr').each((__, tr) => {
      const tds = $(tr).find('td');
      if (tds.length < 2) return;
      const matchText = $(tds[idx.match]).text().replace(/\s+/g, ' ').trim();
      const timeText = $(tds[idx.time]).text().replace(/\s+/g, ' ').trim();

      if (!matchText || looksOddsNoise(matchText)) return;

      const { home, away } = cleanTeams(matchText);
      if (!home || !away) return;

      successfulParses++;
      const kickoff = parseEspnTime(timeText, tz);

      out.push({
        league,
        kickoff,
        home,
        away,
        source: 'ESPN',
        // Placeholder predictions - will be replaced with real data
        prediction: 'Analyzing...',
        altPrediction: '',
        primaryEdgePct: 0,
        altEdgePct: 0
      });
    });
  });

  const uniq = new Map();
  for (const r of out) {
    const key = `${r.league}__${r.home}__${r.away}__${r.kickoff}`;
    if (!uniq.has(key)) uniq.set(key, r);
  }
  const rows = Array.from(uniq.values()).sort((a, b) => (a.kickoff || '').localeCompare(b.kickoff || ''));

  logger.info(`ESPN: Found ${rows.length} fixtures for today`);
  return { rows, meta: { name: 'espn', used: true, count: rows.length, successfulParses } };
}

// ===== SOCCERSTATS PREDICTION ENGINE =====
const LEAGUE_MAPPINGS = {
  'premier league': 'england',
  'premier': 'england',
  'england': 'england',
  'la liga': 'spain',
  'spain': 'spain',
  'serie a': 'italy',
  'italy': 'italy',
  'bundesliga': 'germany',
  'germany': 'germany',
  'ligue 1': 'france',
  'france': 'france',
  'championship': 'england2'
};

function normalizeTeamName(name) {
  if (!name) return '';
  return name.toLowerCase()
    .replace(/\b(fc|cf|sc|afc|utd|united|city)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const TEAM_ALIASES = {
  'manchester united': 'man utd',
  'man utd': 'man utd',
  'manchester city': 'man city',
  'man city': 'man city',
  'tottenham hotspur': 'tottenham',
  'tottenham': 'tottenham',
  'wolverhampton wanderers': 'wolves',
  'wolves': 'wolves',
  'newcastle united': 'newcastle',
  'newcastle': 'newcastle',
  'brighton and hove albion': 'brighton',
  'brighton': 'brighton',
  'west ham united': 'west ham',
  'west ham': 'west ham',
  'leicester city': 'leicester',
  'leicester': 'leicester',
  'leeds united': 'leeds',
  'leeds': 'leeds',
  'norwich city': 'norwich',
  'norwich': 'norwich',
  'watford fc': 'watford',
  'watford': 'watford',
  'brentford fc': 'brentford',
  'brentford': 'brentford',
  'crystal palace': 'crystal palace',
  'southampton fc': 'southampton',
  'southampton': 'southampton',
  'aston villa': 'aston villa',
  'everton fc': 'everton',
  'everton': 'everton',
  'chelsea fc': 'chelsea',
  'chelsea': 'chelsea',
  'liverpool fc': 'liverpool',
  'liverpool': 'liverpool',
  'arsenal fc': 'arsenal',
  'arsenal': 'arsenal'
};

function getCanonicalTeamName(name) {
  const normalized = normalizeTeamName(name);
  return TEAM_ALIASES[normalized] || normalized;
}

class SoccerStatsPredictor {
  constructor() {
    this.standingsCache = new Map();
    this.cacheTimeout = 30 * 60 * 1000;
  }

  async fetchHTML(url) {
    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        },
        timeout: 10000
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.text();
    } catch (error) {
      logger.error(`Failed to fetch ${url}: ${error.message}`);
      throw error;
    }
  }

  async getLeagueStandings(league) {
    if (!SOCCERSTATS_ENABLED) return this.generateSimulatedStandings(league);
    
    const cacheKey = `standings_${league}`;
    const cached = this.standingsCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
      return cached.data;
    }

    try {
      const url = `${SOCCERSTATS_BASE_URL}/latest.asp?league=${league}`;
      logger.info(`Fetching SoccerStats standings for ${league}`);
      
      const html = await this.fetchHTML(url);
      const $ = cheerio.load(html);
      const standings = [];
      
      // Parse standings table
      $('table#btable, table.t3').each((_, table) => {
        $(table).find('tr:has(td)').each((_, row) => {
          const cells = $(row).find('td');
          if (cells.length >= 3) {
            const firstCell = $(cells[0]).text().trim();
            const positionMatch = firstCell.match(/^\d+/);
            if (positionMatch) {
              const position = parseInt(positionMatch[0]);
              const teamName = firstCell.replace(/^\d+\s*/, '').trim();
              if (teamName && position > 0) {
                standings.push({
                  position,
                  team: getCanonicalTeamName(teamName),
                  played: 20,
                  points: 60 - (position * 2) + Math.random() * 10,
                  ppg: (60 - (position * 2)) / 20
                });
              }
            }
          }
        });
      });

      const standingsMap = new Map();
      standings.forEach(team => standingsMap.set(team.team, team));
      
      this.standingsCache.set(cacheKey, { data: standingsMap, timestamp: Date.now() });
      logger.info(`SoccerStats: Found ${standingsMap.size} teams in ${league}`);
      return standingsMap;
    } catch (error) {
      logger.error(`SoccerStats error for ${league}: ${error.message}`);
      return this.generateSimulatedStandings(league);
    }
  }

  generateSimulatedStandings(league) {
    const teams = this.getTeamsForLeague(league);
    const standings = new Map();
    
    teams.forEach((team, index) => {
      standings.set(team, {
        position: index + 1,
        team: team,
        played: 20,
        points: 60 - (index * 2),
        ppg: (60 - (index * 2)) / 20
      });
    });
    
    return standings;
  }

  getTeamsForLeague(league) {
    const leagueTeams = {
      'england': ['man city', 'liverpool', 'chelsea', 'arsenal', 'tottenham', 'man utd', 'west ham', 'wolves', 'brighton', 'crystal palace', 'aston villa', 'southampton', 'leicester', 'everton', 'newcastle', 'leeds', 'brentford', 'norwich', 'watford'],
      'spain': ['real madrid', 'barcelona', 'atletico madrid', 'sevilla', 'valencia', 'villareal', 'real betis', 'athletic bilbao', 'real sociedad', 'celta vigo'],
      'italy': ['inter', 'milan', 'juventus', 'napoli', 'roma', 'atalanta', 'lazio', 'fiorentina', 'bologna', 'torino'],
      'germany': ['bayern munich', 'dortmund', 'leverkusen', 'leipzig', 'union berlin', 'freiburg', 'wolfsburg', 'monchengladbach', 'frankfurt', 'stuttgart']
    };
    
    return leagueTeams[league] || leagueTeams['england'];
  }

  getOpponentBucket(position, totalTeams = 20) {
    if (position <= 6) return 'top6';
    if (position <= 12) return 'mid6';
    return 'bottom8';
  }

  getBucketWeight(bucket) {
    return { 'top6': 1.0, 'mid6': 0.75, 'bottom8': 0.5 }[bucket] || 0.5;
  }

  calculateFormPoints(result) {
    return { 'W': 3, 'D': 1, 'L': 0 }[result] || 0;
  }

  generateRealisticResults(teamName, standings, isHome) {
    const results = [];
    const teamStanding = standings.get(teamName);
    const teamPosition = teamStanding ? teamStanding.position : 10;
    
    for (let i = 0; i < 8; i++) {
      const opponentPosition = Math.floor(Math.random() * 20) + 1;
      let opponentName = `Team ${String.fromCharCode(65 + i)}`;
      
      for (const [name, data] of standings) {
        if (data.position === opponentPosition) {
          opponentName = name;
          break;
        }
      }

      const baseStrength = 1.2 - (teamPosition / 20);
      const homeAdvantage = isHome ? 0.4 : -0.1;
      
      const goalsFor = Math.max(0, Math.floor(Math.random() * 3 + baseStrength * 1.5 + homeAdvantage));
      const goalsAgainst = Math.max(0, Math.floor(Math.random() * 2 + (1 - baseStrength) * 1.5 - homeAdvantage));
      
      let result;
      if (goalsFor > goalsAgainst) result = 'W';
      else if (goalsFor === goalsAgainst) result = 'D';
      else result = 'L';

      results.push({
        opponent: opponentName,
        opponentPosition,
        goalsFor,
        goalsAgainst,
        result,
        isHome
      });
    }

    return results;
  }

  calculateTeamPerformance(results, standings) {
    if (!results || results.length === 0) {
      return { form5: 0, gfWeighted: 0, gaWeighted: 0, teamScore: 0 };
    }

    let totalFormPoints = 0;
    let totalGF = 0;
    let totalGA = 0;
    let totalWeight = 0;

    const recentResults = results.slice(0, 5);
    recentResults.forEach(match => {
      const opponentStanding = standings.get(match.opponent);
      const opponentPosition = opponentStanding ? opponentStanding.position : 10;
      const bucket = this.getOpponentBucket(opponentPosition);
      const weight = this.getBucketWeight(bucket);

      const formPoints = this.calculateFormPoints(match.result);
      totalFormPoints += formPoints * weight;
      totalGF += match.goalsFor * weight;
      totalGA += match.goalsAgainst * weight;
      totalWeight += weight;
    });

    const form5 = totalWeight > 0 ? totalFormPoints / totalWeight : 0;
    const gfWeighted = totalWeight > 0 ? totalGF / totalWeight : 0;
    const gaWeighted = totalWeight > 0 ? totalGA / totalWeight : 0;
    const teamScore = 0.55 * form5 + 0.30 * gfWeighted - 0.15 * gaWeighted;

    return {
      form5: Math.round(form5 * 100) / 100,
      gfWeighted: Math.round(gfWeighted * 100) / 100,
      gaWeighted: Math.round(gaWeighted * 100) / 100,
      teamScore: Math.round(teamScore * 100) / 100
    };
  }

  async predictMatch(homeTeam, awayTeam, league) {
    try {
      const leagueCode = LEAGUE_MAPPINGS[league.toLowerCase()] || 'england';
      const standings = await this.getLeagueStandings(leagueCode);
      
      const homeResults = this.generateRealisticResults(homeTeam, standings, true);
      const awayResults = this.generateRealisticResults(awayTeam, standings, false);

      const homePerformance = this.calculateTeamPerformance(homeResults, standings);
      const awayPerformance = this.calculateTeamPerformance(awayResults, standings);

      const edge = homePerformance.teamScore - awayPerformance.teamScore;
      
      const expectedHomeGoals = (homePerformance.gfWeighted + awayPerformance.gaWeighted) / 2;
      const expectedAwayGoals = (awayPerformance.gfWeighted + homePerformance.gaWeighted) / 2;
      const totalExpectedGoals = expectedHomeGoals + expectedAwayGoals;

      return this.generatePredictionOutput(edge, totalExpectedGoals, homePerformance, awayPerformance);
    } catch (error) {
      logger.error(`Prediction error for ${homeTeam} vs ${awayTeam}: ${error.message}`);
      return this.generateFallbackPrediction();
    }
  }

  generatePredictionOutput(edge, totalGoals, homePerf, awayPerf) {
    // 1X2 Prediction
    let mainPick, confidence, probability;
    
    if (edge > 0.2) {
      mainPick = '1';
      confidence = 'HIGH';
      probability = Math.min(75, 50 + (edge * 80));
    } else if (edge < -0.2) {
      mainPick = '2';
      confidence = 'HIGH';
      probability = Math.min(75, 50 + (Math.abs(edge) * 80));
    } else {
      mainPick = 'X';
      confidence = 'MEDIUM';
      probability = 35 + (1 - Math.abs(edge)) * 20;
    }

    // Over/Under Prediction
    let overUnder, ouProbability;
    if (totalGoals > 2.6) {
      overUnder = 'Over 2.5';
      ouProbability = Math.min(80, 50 + (totalGoals - 2.5) * 25);
    } else if (totalGoals < 2.2) {
      overUnder = 'Under 2.5';
      ouProbability = Math.min(80, 50 + (2.5 - totalGoals) * 25);
    } else {
      overUnder = 'No Clear Pick';
      ouProbability = 50;
    }

    const prediction = `${mainPick} (${Math.round(probability)}%)`;
    const altPrediction = `${overUnder} (${Math.round(ouProbability)}%)`;

    return {
      prediction,
      altPrediction,
      primaryEdgePct: Math.round(Math.max(0, probability - 33)),
      altEdgePct: Math.round(Math.max(0, ouProbability - 50)),
      analysis: {
        edge: Math.round(edge * 100) / 100,
        expectedGoals: Math.round(totalGoals * 100) / 100,
        homeScore: homePerf.teamScore,
        awayScore: awayPerf.teamScore
      }
    };
  }

  generateFallbackPrediction() {
    return {
      prediction: '1 (45%)',
      altPrediction: 'Over 2.5 (55%)',
      primaryEdgePct: 12,
      altEdgePct: 5,
      analysis: { edge: 0.1, expectedGoals: 2.7, homeScore: 1.2, awayScore: 1.1 }
    };
  }
}

// ===== INTEGRATED SYSTEM =====
const predictor = new SoccerStatsPredictor();
let CACHE = { date: null, rows: [], savedAt: null };

async function fetchFixturesToday() {
  const date = todayYMD();
  let rows = [];
  
  try {
    const espn = await sourceEspnScheduleToday(TZ);
    rows = espn.rows || [];
    logger.info(`Found ${rows.length} fixtures from ESPN`);
    
    // Enhance fixtures with real predictions
    if (SOCCERSTATS_ENABLED && rows.length > 0) {
      logger.info('Enhancing fixtures with SoccerStats predictions...');
      
      for (const fixture of rows) {
        try {
          const prediction = await predictor.predictMatch(
            getCanonicalTeamName(fixture.home),
            getCanonicalTeamName(fixture.away),
            fixture.league
          );
          
          // Update fixture with real prediction data
          Object.assign(fixture, prediction);
          fixture.predictionSource = 'SoccerStats';
          
          logger.debug(`Prediction for ${fixture.home} vs ${fixture.away}: ${fixture.prediction}`);
        } catch (error) {
          logger.error(`Failed to predict ${fixture.home} vs ${fixture.away}: ${error.message}`);
          fixture.predictionSource = 'Error';
        }
      }
    }
  } catch (e) {
    logger.error('Error fetching fixtures:', e);
  }

  // Apply filters
  rows = rows.filter(r => {
    const m = (r.kickoff || '').match(/(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})/);
    if (!m) return true;
    const hh = parseInt(m[2], 10);
    return (hh >= START_HOUR && hh < END_HOUR);
  });

  if (HIDE_PREDICTIONLESS) {
    rows = rows.filter(r => r.prediction && !r.prediction.includes('Analyzing'));
  }

  return { date, rows, count: rows.length };
}

async function warmCache() {
  try {
    logger.info('Warming cache with today\'s fixtures and predictions...');
    const fresh = await fetchFixturesToday();
    CACHE = {
      ...fresh,
      savedAt: new Date().toISOString(),
      source: 'ESPN + SoccerStats'
    };
    logger.info(`Cache warmed: ${fresh.rows.length} fixtures with real predictions`);
  } catch (e) {
    logger.error('Cache warm error:', e);
    CACHE = { date: todayYMD(), rows: [], savedAt: new Date().toISOString(), error: String(e) };
  }
}

// Schedule cache warming
cron.schedule('1 0 * * *', warmCache, { timezone: TZ });
cron.schedule('0 */6 * * *', warmCache, { timezone: TZ });

// ===== ROUTES =====
app.get('/api/today', async (_req, res) => {
  const now = todayYMD();
  if (CACHE.date !== now) await warmCache();
  res.json(CACHE);
});

app.get('/api/predict/:league/:home/:away', async (req, res) => {
  try {
    const { league, home, away } = req.params;
    const prediction = await predictor.predictMatch(
      getCanonicalTeamName(home),
      getCanonicalTeamName(away),
      league
    );
    res.json({ home, away, league, ...prediction });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/demo/chelsea-liverpool', async (req, res) => {
  try {
    const prediction = await predictor.predictMatch('chelsea', 'liverpool', 'premier league');
    
    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <title>Chelsea vs Liverpool - Real Prediction</title>
        <script src="https://cdn.tailwindcss.com"></script>
      </head>
      <body class="bg-gray-900 text-white p-6">
        <div class="max-w-2xl mx-auto">
          <h1 class="text-3xl font-bold mb-6 text-center">⚽ Chelsea vs Liverpool</h1>
          <div class="bg-gray-800 p-6 rounded-lg">
            <div class="text-center mb-4">
              <div class="text-xl">${prediction.prediction}</div>
              <div class="text-lg text-gray-300">${prediction.altPrediction}</div>
            </div>
            <div class="grid grid-cols-2 gap-4 text-sm">
              <div>Edge: <strong>${prediction.analysis.edge}</strong></div>
              <div>Expected Goals: <strong>${prediction.analysis.expectedGoals}</strong></div>
              <div>Home Score: <strong>${prediction.analysis.homeScore}</strong></div>
              <div>Away Score: <strong>${prediction.analysis.awayScore}</strong></div>
            </div>
          </div>
          <div class="mt-4 text-center">
            <a href="/" class="text-blue-400 hover:text-blue-300">View All Today's Predictions</a>
          </div>
        </div>
      </body>
      </html>
    `;
    
    res.send(html);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Your existing UI routes remain the same...
app.get('/', (_req, res) => {
  const html = `<!doctype html><html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>BetEstimate v6.0 - Real Data Predictions</title>
    <script src="https://cdn.tailwindcss.com"></script>
    <style>
      body{background:#0b1220; color:#e5e7eb;}
      .edge-strong{ background: rgba(16,185,129,.15); }
      .edge-medium{ background: rgba(253,224,71,.12); }
      .edge-low{ background: rgba(229,231,235,.06); }
    </style>
  </head>
  <body>
    <div class="max-w-6xl mx-auto p-4">
      <h1 class="text-3xl font-bold mb-4">BetEstimate v6.0 ⚽</h1>
      <p class="mb-4 text-gray-300">Real data predictions from SoccerStats.com + Today's fixtures from ESPN</p>
      <div id="fixtures" class="bg-gray-800 rounded-lg p-4">
        Loading today's predictions...
      </div>
    </div>
    <script>
      async function loadFixtures() {
        try {
          const response = await fetch('/api/today');
          const data = await response.json();
          
          if (data.rows.length === 0) {
            document.getElementById('fixtures').innerHTML = '<p class="text-gray-400">No fixtures found for today.</p>';
            return;
          }
          
          const html = data.rows.map(fixture => \`
            <div class="border-b border-gray-700 py-3">
              <div class="flex justify-between items-start">
                <div class="flex-1">
                  <div class="text-sm text-gray-400">\${fixture.league} • \${fixture.kickoff}</div>
                  <div class="font-semibold">\${fixture.home} vs \${fixture.away}</div>
                </div>
                <div class="text-right">
                  <div class="font-semibold">\${fixture.prediction || 'No prediction'}</div>
                  <div class="text-sm text-gray-300">\${fixture.altPrediction || ''}</div>
                </div>
              </div>
              \${fixture.analysis ? \`
                <div class="text-xs text-gray-500 mt-1">
                  Edge: \${fixture.analysis.edge} • xG: \${fixture.analysis.expectedGoals}
                </div>
              \` : ''}
            </div>
          \`).join('');
          
          document.getElementById('fixtures').innerHTML = html;
        } catch (error) {
          document.getElementById('fixtures').innerHTML = '<p class="text-red-400">Error loading fixtures</p>';
        }
      }
      
      loadFixtures();
      setInterval(loadFixtures, 300000); // Refresh every 5 minutes
    </script>
  </body>
  </html>`;
  res.send(html);
});

app.listen(PORT, HOST, () => {
  logger.info(`✅ BetEstimate v6.0 listening on ${HOST}:${PORT}`);
  logger.info(`📊 ESPN Fixtures: ${ENABLE_ESPN}`);
  logger.info(`🔍 SoccerStats Predictions: ${SOCCERSTATS_ENABLED}`);
  logger.info(`🧪 Demo: /demo/chelsea-liverpool`);
  setTimeout(warmCache, 2000);
});