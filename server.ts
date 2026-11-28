import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import http from 'http';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { WebSocketServer, WebSocket } from 'ws';
import { DerivGateway } from './server/derivGateway.js';
import { getExternalMacroIntel } from './server/externalIntel.js';
import { getLLMRouterStatus } from './server/llmRouter.js';
import {
  getAllAgents,
  getEvolutionRules,
  getRecentAutopsies,
  getRecentTrades,
  getRecentWarRoomLogs,
} from './server/memoryDb.js';
import { buildPythonZipArchive, PYTHON_SYNDICATE_FILES } from './server/pythonExportBundle.js';
import { computeDigitsMetrics, computeOptionsMetrics } from './server/quantEngine.js';
import type { ContractEV } from './server/types.js';
import { BUILD_CHAT_TRANSCRIPT } from './server/buildChatTranscript.js';
import { WarRoomEngine } from './server/warRoomEngine.js';

const PORT = 3000;

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '1mb' }));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<WebSocket>();

  function broadcast(event: string, payload: unknown): void {
    const packet = JSON.stringify({ event, payload });
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(packet);
      }
    }
  }

  wss.on('error', () => {});
  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.on('error', () => {
      clients.delete(ws);
    });
    ws.on('close', () => clients.delete(ws));
  });

  const cleanAppId = (val?: string): string | null => {
    if (!val) return null;
    const trimmed = val.trim();
    if (!trimmed || trimmed === 'MY_DERIV_APP_ID') return null;
    return trimmed;
  };

  const pkceStore = new Map<
    string,
    { codeVerifier: string; clientId: string; redirectUri: string; createdAt: number }
  >();

  const defaultAppId = cleanAppId(process.env.DERIV_APP_ID) ?? cleanAppId(process.env.DERIV_OAUTH_APP_ID) ?? '1089';
  const deriv = new DerivGateway(defaultAppId);
  const warRoom = new WarRoomEngine(deriv, broadcast);

  deriv.setInitialSymbol(warRoom.riskConfig.defaultSymbol);
  deriv.setProposalTimeoutMs(warRoom.riskConfig.proposalTimeoutMs);

  // Connect Deriv public market stream immediately
  deriv.connect().catch((err) => {
    console.warn('Initial Deriv connection deferred:', err instanceof Error ? err.message : err);
  });

  // Stream live ticks & quant metrics to connected browsers
  let lastQuantBroadcast = 0;
  deriv.on('tick', ({ symbol, point }) => {
    const session = deriv.getSessionState();
    const buf = deriv.getBuffer(symbol);
    const activeAcc = session.accounts.find((a) => a.loginid === session.activeLoginId);
    const balance = activeAcc?.balance ?? 1000;

    broadcast('tick', { symbol, point });

    const now = Date.now();
    if (now - lastQuantBroadcast >= 250) {
      lastQuantBroadcast = now;
      broadcast('quant_snapshot', {
        digits: computeDigitsMetrics(buf),
        options: computeOptionsMetrics(
          buf,
          balance,
          warRoom.riskConfig.baseStakeUsd,
          warRoom.riskConfig.maxRiskPerTradePct
        ),
        recentTicks: buf.getTicks(80),
      });
    }
  });

  deriv.on('session', (session) => broadcast('session', session));
  deriv.on('latency', (latencyMs) => broadcast('latency', latencyMs));
  deriv.on('contract_update', (contract) => {
    broadcast('contract_update', {
      contract,
      openContracts: Array.from(deriv.openContracts.values()).sort(
        (a, b) => b.dateStart - a.dateStart
      ),
    });
  });
  deriv.on('ledger', (ledgerTrades) => broadcast('ledger', ledgerTrades));

  // Auto-Pilot execution loop timer
  let lastAutoRun = 0;
  setInterval(() => {
    if (!warRoom.riskConfig.autoTradeEnabled || warRoom.isRunning()) return;
    const intervalMs = Math.max(1, warRoom.riskConfig.autoLoopIntervalSec) * 1000;
    if (Date.now() - lastAutoRun < intervalMs) return;
    lastAutoRun = Date.now();
    warRoom
      .runWarRoomCycle({ executeIfApproved: true, source: 'AUTO' })
      .catch((err) => {
        broadcast('war_room_log', {
          id: `auto_err_${Date.now()}`,
          timestamp: Date.now(),
          phase: 'EXECUTION',
          agentId: 40,
          agentName: 'War Room Floor Boss',
          squadNumber: 9,
          provider: 'QUANT_FALLBACK',
          tone: 'VETO',
          message: `Auto-loop cycle paused: ${err instanceof Error ? err.message : String(err)}`,
        });
      });
  }, 2000);

  // --- REST API ROUTES ---

  app.get('/api/state', async (_req, res) => {
    const session = deriv.getSessionState();
    const buf = deriv.getBuffer(session.subscribedSymbol);
    const activeAcc = session.accounts.find((a) => a.loginid === session.activeLoginId);
    const balance = activeAcc?.balance ?? 1000;
    const macro = await getExternalMacroIntel().catch(() => ({
      fetchedAt: Date.now(),
      fearGreedValue: 50,
      fearGreedLabel: 'Neutral',
      macroBias: 'NEUTRAL' as const,
      headlines: [],
    }));

    res.json({
      session,
      symbols: deriv.activeSymbols.slice(0, 80),
      digits: computeDigitsMetrics(buf),
      options: computeOptionsMetrics(
        buf,
        balance,
        warRoom.riskConfig.baseStakeUsd,
        warRoom.riskConfig.maxRiskPerTradePct
      ),
      recentTicks: buf.getTicks(80),
      agents: getAllAgents(),
      rules: getEvolutionRules(undefined, 25),
      autopsies: getRecentAutopsies(15),
      warRoomLogs: getRecentWarRoomLogs(80),
      syndicateTrades: getRecentTrades(25),
      openContracts: Array.from(deriv.openContracts.values()).sort(
        (a, b) => b.dateStart - a.dateStart
      ),
      ledgerTrades: deriv.ledgerTrades,
      macro,
      llmProviders: getLLMRouterStatus(),
      riskConfig: warRoom.riskConfig,
      lastConsensus: warRoom.lastConsensus,
    });
  });

  app.post('/api/deriv/login/token', async (req, res) => {
    try {
      const { primaryToken, secondaryToken, appId } = req.body as {
        primaryToken?: string;
        secondaryToken?: string;
        appId?: string | number;
      };
      if (!primaryToken || !primaryToken.trim()) {
        res.status(400).json({ error: 'Deriv API / Personal Access Token is required.' });
        return;
      }
      const parsedAppId = appId !== undefined && String(appId).trim() ? String(appId).trim() : undefined;
      const session = await deriv.loginWithTokens({
        primaryToken: primaryToken.trim(),
        secondaryToken: secondaryToken?.trim() || undefined,
        appId: parsedAppId,
      });
      res.json({
        session,
        openContracts: Array.from(deriv.openContracts.values()),
        ledgerTrades: deriv.ledgerTrades,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/secrets-status', (_req, res) => {
    const geminiOk = Boolean(
      process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
    );
    const groqOk = Boolean(process.env.GROQ_API_KEY && process.env.GROQ_API_KEY.trim() !== '');
    const nvidiaOk = Boolean(process.env.NVIDIA_API_KEY && process.env.NVIDIA_API_KEY.trim() !== '');
    const derivAppId = cleanAppId(process.env.DERIV_APP_ID);
    const derivOAuthAppId = cleanAppId(process.env.DERIV_OAUTH_APP_ID);

    res.json({
      GEMINI_API_KEY: geminiOk ? 'SET' : 'MISSING',
      GROQ_API_KEY: groqOk ? 'SET' : 'MISSING',
      NVIDIA_API_KEY: nvidiaOk ? 'SET' : 'MISSING',
      DERIV_APP_ID: derivAppId ? 'SET' : 'DEFAULT_1089',
      DERIV_OAUTH_APP_ID: derivOAuthAppId ? 'SET' : 'MISSING',
    });
  });

  app.get('/api/deriv/oauth/url', (req, res) => {
    const customAppId =
      typeof req.query.appId === 'string' ? cleanAppId(req.query.appId) : null;
    const oauthAppId =
      customAppId ??
      cleanAppId(process.env.DERIV_OAUTH_APP_ID) ??
      cleanAppId(process.env.DERIV_APP_ID) ??
      '1089';

    const baseUrl =
      process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL'
        ? process.env.APP_URL.replace(/\/$/, '')
        : `${req.protocol}://${req.get('host')}`;
    const redirectUri = `${baseUrl}/auth/deriv/callback`;

    // Legacy numeric-only 1089 fallback vs Modern developers.deriv.com OAuth 2.0 + PKCE
    const isLegacyNumeric1089 = oauthAppId === '1089';
    if (isLegacyNumeric1089) {
      const params = new URLSearchParams({
        app_id: oauthAppId,
        l: 'EN',
        brand: 'deriv',
        redirect_uri: redirectUri,
      });
      res.json({
        url: `https://oauth.deriv.com/oauth2/authorize?${params.toString()}`,
        redirectUri,
        appId: oauthAppId,
        flow: 'LEGACY',
      });
      return;
    }

    // Prune expired PKCE states (>15 mins)
    const now = Date.now();
    for (const [k, v] of pkceStore.entries()) {
      if (now - v.createdAt > 15 * 60_000) pkceStore.delete(k);
    }

    const codeVerifier = crypto.randomBytes(48).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    const state = crypto.randomBytes(24).toString('hex');

    pkceStore.set(state, {
      codeVerifier,
      clientId: oauthAppId,
      redirectUri,
      createdAt: now,
    });

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: oauthAppId,
      redirect_uri: redirectUri,
      scope: 'trade',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    res.json({
      url: `https://auth.deriv.com/oauth2/auth?${params.toString()}`,
      redirectUri,
      appId: oauthAppId,
      flow: 'PKCE',
    });
  });

  const handleDerivOAuthCallback = async (req: express.Request, res: express.Response) => {
    try {
      if (req.query.error) {
        throw new Error(
          String(req.query.error_description || req.query.error || 'Deriv OAuth error')
        );
      }

      // 1. Modern OAuth 2.0 PKCE flow (?code=...&state=...)
      if (req.query.code) {
        const code = String(req.query.code);
        const state = req.query.state ? String(req.query.state) : '';
        const pkce = state ? pkceStore.get(state) : undefined;
        if (!pkce) {
          throw new Error('OAuth state expired or invalid. Please initiate Deriv sign-in again.');
        }
        pkceStore.delete(state);

        const body = new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: pkce.clientId,
          code,
          code_verifier: pkce.codeVerifier,
          redirect_uri: pkce.redirectUri,
        });

        const tokenResp = await fetch('https://auth.deriv.com/oauth2/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
        });
        const tokenJson = (await tokenResp.json().catch(() => ({}))) as {
          access_token?: string;
          error?: string;
          error_description?: string;
        };
        if (!tokenResp.ok || !tokenJson.access_token) {
          throw new Error(
            tokenJson.error_description ||
              tokenJson.error ||
              `OAuth token exchange failed (${tokenResp.status})`
          );
        }

        const session = await deriv.loginWithModernToken({
          token: tokenJson.access_token,
          appId: pkce.clientId,
          mode: 'OAUTH',
          isPat: false,
        });

        const count = session.accounts.length;
        res.send(`<!doctype html>
<html>
  <body style="background:#0a0e17;color:#e2e8f0;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;">
    <div style="text-align:center;">
      <p style="font-size:15px;font-weight:600;">Deriv OAuth connected (${count} account${count > 1 ? 's' : ''}).</p>
      <p style="font-size:12px;color:#94a3b8;">Returning to trading terminal...</p>
    </div>
    <script>
      if (window.opener) {
        window.opener.postMessage({ type: 'DERIV_OAUTH_SUCCESS' }, window.location.origin);
        window.close();
      } else {
        window.location.href = '/';
      }
    </script>
  </body>
</html>`);
        return;
      }

      // 2. Legacy OAuth callback (?acct1=...&token1=...)
      const entries: Array<{ loginid: string; token: string; currency?: string }> = [];
      let i = 1;
      while (req.query[`acct${i}`] && req.query[`token${i}`]) {
        entries.push({
          loginid: String(req.query[`acct${i}`]),
          token: String(req.query[`token${i}`]),
          currency: req.query[`cur${i}`] ? String(req.query[`cur${i}`]) : 'USD',
        });
        i++;
      }

      if (entries.length === 0) {
        throw new Error('No authorization code or Deriv accounts returned from OAuth callback.');
      }

      const appIdParam = cleanAppId(process.env.DERIV_OAUTH_APP_ID) ?? cleanAppId(process.env.DERIV_APP_ID) ?? undefined;
      await deriv.loginWithOAuthAccounts(entries, appIdParam);

      res.send(`<!doctype html>
<html>
  <body style="background:#0a0e17;color:#e2e8f0;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;">
    <div style="text-align:center;">
      <p style="font-size:15px;font-weight:600;">Deriv accounts authorized (${entries.length} wallet${entries.length > 1 ? 's' : ''}).</p>
      <p style="font-size:12px;color:#94a3b8;">Returning to trading terminal...</p>
    </div>
    <script>
      if (window.opener) {
        window.opener.postMessage({ type: 'DERIV_OAUTH_SUCCESS' }, window.location.origin);
        window.close();
      } else {
        window.location.href = '/';
      }
    </script>
  </body>
</html>`);
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).replace(/[<>"'&]/g, '');
      res.status(400).send(`<!doctype html>
<html>
  <body style="background:#0a0e17;color:#fca5a5;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;">
    <div style="text-align:center;max-width:420px;padding:24px;">
      <p style="font-size:15px;font-weight:600;">Deriv OAuth Connection Failed</p>
      <p style="font-size:13px;color:#94a3b8;">${msg}</p>
    </div>
    <script>
      if (window.opener) {
        window.opener.postMessage({ type: 'DERIV_OAUTH_ERROR', error: ${JSON.stringify(msg)} }, window.location.origin);
      }
    </script>
  </body>
</html>`);
    }
  };

  app.get(['/auth/deriv/callback', '/auth/deriv/callback/'], handleDerivOAuthCallback);

  app.post('/api/deriv/switch-account', async (req, res) => {
    try {
      const { loginid, token } = req.body as { loginid?: string; token?: string };
      if (!loginid) {
        res.status(400).json({ error: 'loginid is required.' });
        return;
      }
      const session = await deriv.switchActiveAccount(loginid, token);
      res.json({
        session,
        openContracts: Array.from(deriv.openContracts.values()),
        ledgerTrades: deriv.ledgerTrades,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/deriv/logout', (_req, res) => {
    const session = deriv.logout();
    res.json({ session });
  });

  app.post('/api/deriv/symbol', async (req, res) => {
    try {
      const { symbol } = req.body as { symbol?: string };
      if (!symbol) {
        res.status(400).json({ error: 'symbol is required.' });
        return;
      }
      await deriv.subscribeSymbol(symbol);
      const session = deriv.getSessionState();
      const buf = deriv.getBuffer(symbol);
      const activeAcc = session.accounts.find((a) => a.loginid === session.activeLoginId);
      res.json({
        session,
        digits: computeDigitsMetrics(buf),
        options: computeOptionsMetrics(
          buf,
          activeAcc?.balance ?? 1000,
          warRoom.riskConfig.baseStakeUsd,
          warRoom.riskConfig.maxRiskPerTradePct
        ),
        recentTicks: buf.getTicks(80),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/deriv/buy', async (req, res) => {
    try {
      const { contract, stake, symbol } = req.body as {
        contract: ContractEV;
        stake: number;
        symbol: string;
      };
      if (!contract || !symbol || !Number.isFinite(Number(stake))) {
        res.status(400).json({ error: 'Invalid trade payload.' });
        return;
      }
      const result = await warRoom.executeManualContract(contract, Number(stake), symbol);
      res.json({
        result,
        session: deriv.getSessionState(),
        openContracts: Array.from(deriv.openContracts.values()).sort(
          (a, b) => b.dateStart - a.dateStart
        ),
        ledgerTrades: deriv.ledgerTrades,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/deriv/sell', async (req, res) => {
    try {
      const { contractId } = req.body as { contractId?: number };
      if (!contractId) {
        res.status(400).json({ error: 'contractId is required.' });
        return;
      }
      const sellResult = await deriv.sellContractEarly(Number(contractId));
      res.json({
        sellResult,
        session: deriv.getSessionState(),
        openContracts: Array.from(deriv.openContracts.values()).sort(
          (a, b) => b.dateStart - a.dateStart
        ),
        ledgerTrades: deriv.ledgerTrades,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/deriv/kill-all', async (_req, res) => {
    try {
      const summary = await deriv.killAllOpenPositions();
      let updatedRisk = warRoom.riskConfig;
      if (warRoom.riskConfig.autoTradeEnabled) {
        updatedRisk = warRoom.updateRiskConfig({ autoTradeEnabled: false });
        broadcast('config_updated', updatedRisk);
      }
      res.json({
        summary,
        session: deriv.getSessionState(),
        openContracts: Array.from(deriv.openContracts.values()).sort(
          (a, b) => b.dateStart - a.dateStart
        ),
        ledgerTrades: deriv.ledgerTrades,
        riskConfig: updatedRisk,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/deriv/refresh-ledger', async (_req, res) => {
    const ledgerTrades = await deriv.refreshAccountLedger();
    res.json({
      ledgerTrades,
      openContracts: Array.from(deriv.openContracts.values()).sort(
        (a, b) => b.dateStart - a.dateStart
      ),
      session: deriv.getSessionState(),
    });
  });

  app.post('/api/bridge/ticks', (req, res) => {
    try {
      const { symbol, pipDecimals, prices, times, epoch, quote } = req.body as {
        symbol: string;
        pipDecimals?: number;
        prices?: number[];
        times?: number[];
        epoch?: number;
        quote?: number;
      };
      if (!symbol) {
        res.status(400).json({ error: 'symbol required' });
        return;
      }
      deriv.ingestBridgeTicks({ symbol, pipDecimals, prices, times, epoch, quote });
      const buf = deriv.getBuffer(symbol);
      const session = deriv.getSessionState();
      const activeAcc = session.accounts.find((a) => a.loginid === session.activeLoginId);
      res.json({
        digits: computeDigitsMetrics(buf),
        options: computeOptionsMetrics(
          buf,
          activeAcc?.balance ?? 1000,
          warRoom.riskConfig.baseStakeUsd,
          warRoom.riskConfig.maxRiskPerTradePct
        ),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/bridge/session', (req, res) => {
    try {
      const session = deriv.ingestBridgeSession(req.body ?? {});
      res.json({ session });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/bridge/record-trade', async (req, res) => {
    try {
      const { contractId, contract, buyPrice, payout, symbol } = req.body as {
        contractId: number;
        contract: ContractEV;
        buyPrice: number;
        payout: number;
        symbol: string;
      };
      const session = deriv.getSessionState();
      const activeAcc = session.accounts.find((a) => a.loginid === session.activeLoginId);
      const { recordExecutedTrade, appendWarRoomLogs } = await import('./server/memoryDb.js');
      const buf = deriv.getBuffer(symbol);
      const execMsg = {
        id: `bridge_exec_${contractId}`,
        timestamp: Date.now(),
        phase: 'EXECUTION' as const,
        agentId: 20,
        agentName: 'Execution Sniper',
        squadNumber: 5,
        provider: 'GROQ' as const,
        tone: 'ORDER' as const,
        message: `ORDER FILLED on ${activeAcc?.accountType ?? 'DERIV'} (${session.activeLoginId ?? 'Account'}) · #${contractId} · ${symbol} ${contract.label} · Stake $${Number(buyPrice).toFixed(2)} -> Payout $${Number(payout).toFixed(2)}`,
      };
      appendWarRoomLogs([execMsg]);
      recordExecutedTrade({
        contractId: Number(contractId),
        loginid: session.activeLoginId ?? 'UNKNOWN',
        accountType: activeAcc?.accountType ?? 'DEMO',
        symbol,
        contractType: contract.contractType,
        barrier: contract.barrier,
        stake: Number(buyPrice),
        payout: Number(payout),
        ticksJson: JSON.stringify(buf.getTicks(25).map((t) => t.formattedQuote)),
        digitsJson: JSON.stringify(buf.getDigits(60)),
        debateJson: JSON.stringify([execMsg]),
        votesJson: JSON.stringify(warRoom.lastConsensus?.votes ?? []),
      });
      broadcast('war_room_log', execMsg);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/war-room/run', async (req, res) => {
    try {
      const { symbol, executeIfApproved } = (req.body ?? {}) as {
        symbol?: string;
        executeIfApproved?: boolean;
      };
      const result = await warRoom.runWarRoomCycle({ symbol, executeIfApproved });
      res.json({
        result,
        agents: getAllAgents(),
        rules: getEvolutionRules(undefined, 25),
        session: deriv.getSessionState(),
        openContracts: Array.from(deriv.openContracts.values()).sort(
          (a, b) => b.dateStart - a.dateStart
        ),
        ledgerTrades: deriv.ledgerTrades,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/war-room/config', (req, res) => {
    const body = (req.body ?? {}) as Partial<typeof warRoom.riskConfig>;
    const prevSymbol = deriv.getSessionState().subscribedSymbol;
    const updated = warRoom.updateRiskConfig(body);
    deriv.setProposalTimeoutMs(updated.proposalTimeoutMs);
    if (body.defaultSymbol && updated.defaultSymbol !== prevSymbol) {
      deriv.subscribeSymbol(updated.defaultSymbol).catch(() => {});
    }
    broadcast('config_updated', updated);
    res.json({ riskConfig: updated });
  });

  app.post('/api/war-room/config/reset', (_req, res) => {
    const updated = warRoom.resetRiskConfig();
    deriv.setProposalTimeoutMs(updated.proposalTimeoutMs);
    broadcast('config_updated', updated);
    res.json({ riskConfig: updated });
  });

  app.get('/api/python/files', (_req, res) => {
    res.json({ files: PYTHON_SYNDICATE_FILES });
  });

  app.get('/api/python/download', async (_req, res) => {
    const zipBuffer = await buildPythonZipArchive();
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="deriv-40-agent-syndicate-python.zip"');
    res.send(zipBuffer);
  });

  app.get('/api/build-chat-transcript', (_req, res) => {
    res.json({ transcript: BUILD_CHAT_TRANSCRIPT });
  });

  // Vite integration in dev / static dist in prod
  let viteUpgradeHandler: ((req: http.IncomingMessage, socket: any, head: Buffer) => void) | undefined;
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.on('upgrade', (request, socket, head) => {
    const pathname = request.url?.split('?')[0];
    if (pathname === '/ws') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } else if (viteUpgradeHandler) {
      viteUpgradeHandler(request, socket, head);
    } else {
      socket.destroy();
    }
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Deriv 40-Agent Quant Syndicate running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
