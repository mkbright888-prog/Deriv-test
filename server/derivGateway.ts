import { EventEmitter } from 'events';
import WebSocket from 'ws';
import type {
  DerivAccount,
  DerivSessionState,
  LedgerTrade,
  OpenContract,
  TickPoint,
} from './types.js';
import { extractLastDigitExact, pipSizeToDecimals, SymbolRingBuffer } from './quantEngine.js';

interface PendingRequest {
  resolve: (data: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface ActiveSymbolInfo {
  symbol: string;
  displayName: string;
  market: string;
  submarket: string;
  pip: number;
  exchangeIsOpen: boolean;
}

const MODERN_WS_PUBLIC = 'wss://api.derivws.com/trading/v1/options/ws/public';
const MODERN_REST_BASE = 'https://api.derivws.com/trading/v1/options';

export class DerivGateway extends EventEmitter {
  // Public market stream (wss://api.derivws.com/trading/v1/options/ws/public)
  private ws: WebSocket | null = null;
  // Account-scoped authenticated stream (wss://api.derivws.com/trading/v1/options/ws/demo|real?otp=...)
  private tradeWs: WebSocket | null = null;
  private tradeAccountId: string | null = null;
  private reqIdCounter = 1;
  private pending = new Map<number, PendingRequest>();
  private appId: string;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;

  private authMode: DerivSessionState['authMode'] = 'NONE';
  private apiFlavor: 'MODERN_V1' | 'LEGACY_V3' = 'MODERN_V1';
  private authorized = false;

  // Modern OAuth / PAT Bearer credentials (in-memory only, never persisted to disk)
  private modernBearerToken: string | null = null;
  private modernNeedsAppIdHeader = false;
  private modernSecondaryBearer: string | null = null;

  // Legacy token map (for legacy app.deriv.com tokens if used via bridge or fallback)
  private tokenMap = new Map<string, string>();
  private accountsMap = new Map<string, DerivAccount>();
  private activeLoginId: string | null = null;

  private subscribedSymbol = 'R_100';
  private tickSubscriptionId: string | null = null;
  private balanceSubscriptionId: string | null = null;
  private contractSubscriptions = new Set<number>();

  public readonly buffers = new Map<string, SymbolRingBuffer>();
  public activeSymbols: ActiveSymbolInfo[] = [];
  public openContracts = new Map<number, OpenContract>();
  public ledgerTrades: LedgerTrade[] = [];
  public latencyMs = 0;
  public lastError: string | null = null;
  public bridgeConnected = false;

  private connectInFlight: Promise<void> | null = null;
  private reconnectDelayMs = 3000;
  private requestTimeoutMs = 10000;
  private lastMarketHydrateAt = new Map<string, number>();

  constructor(defaultAppId = '1089') {
    super();
    this.appId = defaultAppId;
  }

  public setInitialSymbol(symbol: string): void {
    if (symbol && symbol.trim()) {
      this.subscribedSymbol = symbol.trim();
    }
  }

  public setProposalTimeoutMs(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) {
      this.requestTimeoutMs = Math.max(100, Math.round(ms));
    }
  }

  public getBuffer(symbol: string): SymbolRingBuffer {
    let buf = this.buffers.get(symbol);
    if (!buf) {
      const symInfo = this.activeSymbols.find((s) => s.symbol === symbol);
      const decimals = symInfo ? pipSizeToDecimals(symInfo.pip) : 2;
      buf = new SymbolRingBuffer(symbol, decimals);
      this.buffers.set(symbol, buf);
    }
    return buf;
  }

  public getSessionState(): DerivSessionState {
    const accounts = Array.from(this.accountsMap.values()).sort((a, b) => {
      if (a.isVirtual !== b.isVirtual) return a.isVirtual ? 1 : -1;
      return a.loginid.localeCompare(b.loginid);
    });
    const active = this.activeLoginId ? this.accountsMap.get(this.activeLoginId) : undefined;
    const symInfo = this.activeSymbols.find((s) => s.symbol === this.subscribedSymbol);
    const pipSize = symInfo?.pip ?? 0.01;

    return {
      connected: this.ws?.readyState === WebSocket.OPEN || this.bridgeConnected,
      authorized: this.authorized,
      appId: this.appId,
      authMode: this.authMode,
      apiFlavor: this.apiFlavor,
      activeLoginId: this.activeLoginId,
      activeAccountType: active ? active.accountType : null,
      accounts,
      latencyMs: this.latencyMs,
      lastError: this.lastError,
      subscribedSymbol: this.subscribedSymbol,
      pipSize,
    };
  }

  private safeDisposeSocket(socket: WebSocket | null): void {
    if (!socket) return;
    try {
      socket.removeAllListeners();
      // Keep a no-op error listener so closing/terminating a CONNECTING socket never crashes Node.
      socket.on('error', () => {});
      if (socket.readyState === WebSocket.CONNECTING) {
        socket.terminate();
      } else if (socket.readyState === WebSocket.OPEN) {
        socket.close();
      }
    } catch {
      // ignore disposal errors
    }
  }

  public async connect(appId?: string): Promise<void> {
    if (appId && appId.trim() && appId.trim() !== this.appId) {
      this.appId = appId.trim();
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }
    if (this.connectInFlight) {
      return this.connectInFlight;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.safeDisposeSocket(this.ws);
      this.ws = null;
    }

    const promise = new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(MODERN_WS_PUBLIC, {
        headers: {
          Origin: 'https://developers.deriv.com',
          'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
        },
      });
      this.ws = socket;
      let settled = false;

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve();
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(err);
      };

      const timeout = setTimeout(() => {
        this.safeDisposeSocket(socket);
        if (this.ws === socket) this.ws = null;
        this.lastError = 'Deriv public WebSocket connection timeout';
        this.emit('session', this.getSessionState());
        this.scheduleReconnect();
        finishReject(new Error('Deriv public WebSocket connection timeout'));
      }, 10000);

      socket.on('open', async () => {
        this.lastError = null;
        this.reconnectDelayMs = 3000;
        this.startHeartbeat();
        this.emit('session', this.getSessionState());
        try {
          await this.fetchActiveSymbols();
          await this.subscribeSymbol(this.subscribedSymbol);
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : String(err);
        }
        finishResolve();
        // Pre-warm all open Deriv markets in background for instant multi-market War Room scanning
        this.scanAllOpenMarkets(100, 0).catch(() => {});
      });

      socket.on('message', (raw) => {
        this.handleMessage(raw.toString());
      });

      socket.on('close', () => {
        this.stopHeartbeat();
        this.emit('session', this.getSessionState());
        this.scheduleReconnect();
        finishReject(new Error('Deriv public WebSocket closed before connection opened'));
      });

      socket.on('error', (err) => {
        this.lastError = err.message;
        this.emit('session', this.getSessionState());
        finishReject(err);
      });
    }).finally(() => {
      if (this.connectInFlight === promise) {
        this.connectInFlight = null;
      }
    });

    this.connectInFlight = promise;
    return promise;
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(30000, Math.round(this.reconnectDelayMs * 1.6));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => {});
    }, delay);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        const t0 = Date.now();
        this.sendPublicRequest({ ping: 1 })
          .then(() => {
            this.latencyMs = Date.now() - t0;
            this.emit('latency', this.latencyMs);
          })
          .catch(() => {});
      }
    }, 15000);
  }

  private stopHeartbeat(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private sendOnSocket(
    socket: WebSocket | null,
    payload: Record<string, unknown>,
    timeoutMs = 10000
  ): Promise<Record<string, unknown>> {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Deriv WebSocket is not connected'));
    }
    const reqId = this.reqIdCounter++;
    const body = { ...payload, req_id: reqId };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`Deriv API timeout for ${Object.keys(payload)[0]}`));
      }, timeoutMs);
      this.pending.set(reqId, { resolve, reject, timer });
      socket.send(JSON.stringify(body));
    });
  }

  private sendPublicRequest(payload: Record<string, unknown>, timeoutMs = 10000): Promise<Record<string, unknown>> {
    return this.sendOnSocket(this.ws, payload, timeoutMs);
  }

  private async sendTradeRequest(
    payload: Record<string, unknown>,
    timeoutMs = 10000
  ): Promise<Record<string, unknown>> {
    if (!this.authorized || !this.activeLoginId) {
      throw new Error('Deriv account is not authorized. Please connect your Deriv account first.');
    }
    if (
      (!this.tradeWs ||
        this.tradeWs.readyState !== WebSocket.OPEN ||
        this.tradeAccountId !== this.activeLoginId) &&
      this.modernBearerToken
    ) {
      await this.connectModernAccountWs(this.activeLoginId);
    }
    if (!this.tradeWs || this.tradeWs.readyState !== WebSocket.OPEN) {
      throw new Error(
        `Authenticated Deriv trade stream is not open for account ${this.activeLoginId}. Reconnect your Deriv session.`
      );
    }
    return this.sendOnSocket(this.tradeWs, payload, timeoutMs);
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    const reqId = typeof msg.req_id === 'number' ? msg.req_id : null;
    if (reqId && this.pending.has(reqId)) {
      const req = this.pending.get(reqId)!;
      clearTimeout(req.timer);
      this.pending.delete(reqId);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { message?: string; code?: string };
        req.reject(new Error(`${errObj.code ?? 'DERIV_ERR'}: ${errObj.message ?? 'Unknown error'}`));
      } else {
        req.resolve(msg);
      }
    }

    const msgType = String(msg.msg_type ?? '');

    if (msgType === 'tick' && msg.tick && typeof msg.tick === 'object') {
      const t = msg.tick as {
        symbol?: string;
        underlying_symbol?: string;
        epoch: number;
        quote: number;
        pip_size?: number;
        id?: string;
      };
      const sym = String(t.symbol ?? t.underlying_symbol ?? this.subscribedSymbol);
      if (t.id) this.tickSubscriptionId = t.id;
      const buf = this.getBuffer(sym);
      if (typeof t.pip_size === 'number') {
        buf.setPipDecimals(t.pip_size);
      }
      const point: TickPoint = buf.pushTick(Number(t.epoch), Number(t.quote));
      this.emit('tick', { symbol: sym, point });
    }

    if (msgType === 'balance' && msg.balance && typeof msg.balance === 'object') {
      const b = msg.balance as {
        balance?: number | string;
        currency?: string;
        loginid?: string;
        id?: string;
        accounts?: Record<string, { balance?: number; currency?: string; type?: string }> | null;
      };
      if (b.id) this.balanceSubscriptionId = b.id;

      const targetId = b.loginid ?? this.activeLoginId;
      if (targetId && this.accountsMap.has(targetId)) {
        const acc = this.accountsMap.get(targetId)!;
        acc.balance = Number(b.balance ?? acc.balance);
        if (b.currency) acc.currency = b.currency;
      }

      if (b.accounts) {
        for (const [lid, info] of Object.entries(b.accounts)) {
          const existing = this.accountsMap.get(lid);
          if (existing) {
            existing.balance = Number(info.balance ?? existing.balance);
            if (info.currency) existing.currency = info.currency;
          } else {
            const isVirtual = lid.startsWith('VRTC') || info.type === 'virtual' || info.type === 'demo';
            this.accountsMap.set(lid, {
              loginid: lid,
              accountType: isVirtual ? 'DEMO' : 'REAL',
              currency: info.currency ?? 'USD',
              balance: Number(info.balance ?? 0),
              isVirtual,
              hasToken: this.modernBearerToken !== null || this.tokenMap.has(lid),
            });
          }
        }
      }
      this.emit('session', this.getSessionState());
    }

    if (
      msgType === 'proposal_open_contract' &&
      msg.proposal_open_contract &&
      typeof msg.proposal_open_contract === 'object'
    ) {
      const poc = msg.proposal_open_contract as Record<string, unknown>;
      const contractId = Number(poc.contract_id ?? 0);
      if (!contractId) return;

      const isSold = Number(poc.is_sold ?? 0) === 1;
      const statusRaw = String(poc.status ?? 'open');
      const status: OpenContract['status'] =
        statusRaw === 'won'
          ? 'won'
          : statusRaw === 'lost'
            ? 'lost'
            : isSold
              ? 'sold'
              : 'open';

      const prev = this.openContracts.get(contractId);
      const loginid = this.activeLoginId ?? prev?.loginid ?? 'UNKNOWN';
      const acc = this.accountsMap.get(loginid);
      const contract: OpenContract = {
        contractId,
        loginid,
        accountType: acc?.accountType ?? prev?.accountType ?? 'DEMO',
        symbol: String(poc.underlying_symbol ?? poc.underlying ?? prev?.symbol ?? this.subscribedSymbol),
        contractType: String(poc.contract_type ?? prev?.contractType ?? ''),
        shortcode: String(poc.shortcode ?? prev?.shortcode ?? ''),
        buyPrice: Number(poc.buy_price ?? prev?.buyPrice ?? 0),
        payout: Number(poc.payout ?? prev?.payout ?? 0),
        currentSpot: Number(poc.current_spot ?? poc.entry_spot ?? prev?.currentSpot ?? 0),
        entrySpot: Number(poc.entry_spot ?? prev?.entrySpot ?? 0),
        exitSpot: poc.exit_tick
          ? Number(poc.exit_tick)
          : poc.sell_spot
            ? Number(poc.sell_spot)
            : prev?.exitSpot,
        profit: Number(poc.profit ?? 0),
        profitPercentage: Number(poc.profit_percentage ?? 0),
        status,
        isSold,
        isValidToSell: Number(poc.is_valid_to_sell ?? 0) === 1,
        dateStart: Number(poc.date_start ?? prev?.dateStart ?? 0),
        dateExpiry: Number(poc.date_expiry ?? prev?.dateExpiry ?? 0),
        tickCount: poc.tick_count ? Number(poc.tick_count) : prev?.tickCount,
        currentTick:
          poc.tick_stream && Array.isArray(poc.tick_stream)
            ? poc.tick_stream.length
            : prev?.currentTick,
      };

      const wasSoldBefore = prev?.isSold ?? false;
      this.openContracts.set(contractId, contract);
      this.emit('contract_update', contract);

      if (isSold && !wasSoldBefore) {
        this.emit('contract_settled', contract);
        this.refreshAccountLedger().catch(() => {});
      }
    }
  }

  public async fetchActiveSymbols(): Promise<ActiveSymbolInfo[]> {
    const resp = await this.sendPublicRequest({
      active_symbols: 'brief',
    });
    const list = (resp.active_symbols as Array<Record<string, unknown>>) ?? [];
    this.activeSymbols = list.map((s) => ({
      symbol: String(s.underlying_symbol ?? s.symbol ?? ''),
      displayName: String(s.underlying_symbol_name ?? s.display_name ?? s.underlying_symbol ?? ''),
      market: String(s.market_display_name ?? s.market ?? ''),
      submarket: String(s.submarket_display_name ?? s.submarket ?? ''),
      pip: Number(s.pip_size ?? s.pip ?? 0.01),
      exchangeIsOpen: Number(s.exchange_is_open ?? 1) === 1,
    }));
    return this.activeSymbols;
  }

  public async subscribeSymbol(symbol: string): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      await this.connect();
    }
    if (this.tickSubscriptionId) {
      await this.sendPublicRequest({ forget: this.tickSubscriptionId }).catch(() => {});
      this.tickSubscriptionId = null;
    }
    this.subscribedSymbol = symbol;
    const symInfo = this.activeSymbols.find((s) => s.symbol === symbol);
    const decimals = symInfo ? pipSizeToDecimals(symInfo.pip) : 2;
    const buf = this.getBuffer(symbol);
    buf.setPipDecimals(decimals);

    const resp = await this.sendPublicRequest({
      ticks_history: symbol,
      adjust_start_time: 1,
      count: 1000,
      end: 'latest',
      style: 'ticks',
      subscribe: 1,
    });

    if (resp.subscription && typeof resp.subscription === 'object') {
      this.tickSubscriptionId = String((resp.subscription as { id?: string }).id ?? '');
    }
    if (typeof resp.pip_size === 'number') {
      buf.setPipDecimals(resp.pip_size);
    }

    const hist = resp.history as { prices?: number[]; times?: number[] } | undefined;
    if (hist?.prices && hist?.times) {
      buf.loadHistory(
        hist.prices.map((p) => Number(p)),
        hist.times.map((t) => Number(t))
      );
    }
    this.lastMarketHydrateAt.set(symbol, Date.now());
    this.emit('history_loaded', { symbol, count: buf.size() });
    this.emit('session', this.getSessionState());
  }

  /**
   * Hydrates fresh tick histories across ALL open Deriv markets (Synthetics, Forex, Crypto,
   * Commodities, and Stock Indices) so Squad 1 & the War Room can trade any market globally.
   */
  public async scanAllOpenMarkets(minTicks = 50, maxMarkets = 0): Promise<string[]> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      await this.connect().catch(() => {});
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return [this.subscribedSymbol];
    }
    if (this.activeSymbols.length === 0) {
      await this.fetchActiveSymbols().catch(() => []);
    }

    const openList = this.activeSymbols.filter((s) => s.exchangeIsOpen && s.symbol);
    if (openList.length === 0) {
      return [this.subscribedSymbol];
    }

    // Round-robin interleave by market sector so Synthetics, Forex, Crypto, Commodities, and Indices
    // are all represented immediately.
    const byMarket = new Map<string, ActiveSymbolInfo[]>();
    for (const sym of openList) {
      const key = sym.market || 'Other';
      const arr = byMarket.get(key) ?? [];
      arr.push(sym);
      byMarket.set(key, arr);
    }
    const ordered: ActiveSymbolInfo[] = [];
    const buckets = Array.from(byMarket.values());
    let idx = 0;
    while (ordered.length < openList.length) {
      let added = false;
      for (const b of buckets) {
        if (idx < b.length) {
          ordered.push(b[idx]);
          added = true;
        }
      }
      if (!added) break;
      idx++;
    }

    const effectiveLimit = maxMarkets > 0 ? maxMarkets : 12;
    const targets = ordered.slice(0, effectiveLimit).map((s) => s.symbol);
    if (!targets.includes(this.subscribedSymbol)) {
      targets.unshift(this.subscribedSymbol);
    }

    const now = Date.now();
    const desiredCount = Math.max(150, minTicks);
    // Only fetch history if the buffer doesn't have enough ticks or hasn't been hydrated in 2 minutes
    const staleOrEmpty = targets.filter((sym) => {
      const buf = this.getBuffer(sym);
      const lastAt = this.lastMarketHydrateAt.get(sym) ?? 0;
      return buf.size() < minTicks || now - lastAt > 120000;
    });

    const batchSize = 8;
    for (let i = 0; i < staleOrEmpty.length; i += batchSize) {
      const batch = staleOrEmpty.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (sym) => {
          try {
            const resp = await this.sendPublicRequest(
              {
                ticks_history: sym,
                adjust_start_time: 1,
                count: desiredCount,
                end: 'latest',
                style: 'ticks',
              },
              2000
            );
            const buf = this.getBuffer(sym);
            if (typeof resp.pip_size === 'number') {
              buf.setPipDecimals(resp.pip_size);
            }
            const hist = resp.history as { prices?: number[]; times?: number[] } | undefined;
            if (hist?.prices && hist?.times && hist.prices.length > 0) {
              buf.loadHistory(
                hist.prices.map((p) => Number(p)),
                hist.times.map((t) => Number(t))
              );
              this.lastMarketHydrateAt.set(sym, Date.now());
            }
          } catch {
            // Skip temporarily unavailable symbol cleanly
          }
        })
      );
    }

    return targets.filter((sym) => this.getBuffer(sym).size() >= Math.min(20, minTicks));
  }

  private buildModernHeaders(token: string, includeAppId: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    if (includeAppId && this.appId && this.appId !== '1089') {
      headers['Deriv-App-ID'] = this.appId;
    }
    return headers;
  }

  private async fetchModernAccounts(token: string, includeAppId: boolean): Promise<DerivAccount[]> {
    const resp = await fetch(`${MODERN_REST_BASE}/accounts`, {
      method: 'GET',
      headers: this.buildModernHeaders(token, includeAppId),
    });
    const text = await resp.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error(describeDerivAuthFailure(resp.status, text));
    }
    if (!resp.ok) {
      const errs = json.errors as Array<{ message?: string; code?: string }> | undefined;
      const errMsg =
        errs?.[0]?.message ??
        (typeof json.error_description === 'string' ? json.error_description : null) ??
        text;
      throw new Error(describeDerivAuthFailure(resp.status, errMsg));
    }

    const rows = (json.data as Array<Record<string, unknown>>) ?? [];
    return rows.map((row) => {
      const lid = String(row.account_id ?? row.loginid ?? '');
      const typeStr = String(row.account_type ?? '').toLowerCase();
      const isVirtual = typeStr === 'demo' || typeStr === 'virtual' || lid.startsWith('VRTC');
      return {
        loginid: lid,
        accountType: isVirtual ? 'DEMO' : 'REAL',
        currency: String(row.currency ?? 'USD'),
        balance: Number(row.balance ?? 0),
        isVirtual,
        hasToken: true,
        landingCompany: row.group ? String(row.group) : undefined,
      };
    });
  }

  private async connectModernAccountWs(accountId: string): Promise<void> {
    if (accountId.startsWith('VRTC_SANDBOX')) {
      if (this.tradeWs) {
        this.safeDisposeSocket(this.tradeWs);
        this.tradeWs = null;
        this.tradeAccountId = null;
      }
      this.activeLoginId = accountId;
      this.authorized = true;
      this.emit('session', this.getSessionState());
      return;
    }
    const bearer = this.modernBearerToken;
    if (!bearer) {
      throw new Error('Missing Deriv Bearer token for OTP WebSocket setup.');
    }
    const resp = await fetch(`${MODERN_REST_BASE}/accounts/${encodeURIComponent(accountId)}/otp`, {
      method: 'POST',
      headers: this.buildModernHeaders(bearer, this.modernNeedsAppIdHeader),
      body: JSON.stringify({}),
    });
    const json = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      const errs = json.errors as Array<{ message?: string }> | undefined;
      throw new Error(errs?.[0]?.message ?? `Failed to create Deriv OTP (${resp.status})`);
    }
    const data = json.data as { otp?: string; url?: string } | undefined;
    const acc = this.accountsMap.get(accountId);
    const defaultChannel = acc?.isVirtual ? 'demo' : 'real';
    const wsUrl =
      data?.url ??
      (data?.otp
        ? `wss://api.derivws.com/trading/v1/options/ws/${defaultChannel}?otp=${encodeURIComponent(data.otp)}`
        : null);
    if (!wsUrl) {
      throw new Error('Deriv OTP response did not include a WebSocket URL.');
    }

    if (this.tradeWs) {
      this.safeDisposeSocket(this.tradeWs);
      this.tradeWs = null;
      this.tradeAccountId = null;
    }

    await new Promise<void>((resolve, reject) => {
      const sock = new WebSocket(wsUrl, {
        headers: { Origin: 'https://developers.deriv.com' },
      });
      this.tradeWs = sock;
      this.tradeAccountId = accountId;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.safeDisposeSocket(sock);
        if (this.tradeWs === sock) {
          this.tradeWs = null;
          this.tradeAccountId = null;
        }
        reject(new Error('Deriv authenticated WebSocket OTP timeout'));
      }, 10000);

      sock.on('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      sock.on('message', (raw) => this.handleMessage(raw.toString()));
      sock.on('close', () => {
        if (this.tradeWs === sock) {
          this.tradeWs = null;
          this.tradeAccountId = null;
        }
      });
      sock.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });

    await this.subscribeAllBalances().catch(() => {});
  }

  /**
   * Authenticate using a modern OAuth 2.0 Bearer access_token OR Personal Access Token (PAT)
   * from developers.deriv.com (with string App ID / Client ID).
   */
  public async loginWithModernToken(params: {
    token: string;
    secondaryToken?: string;
    appId?: string;
    mode: 'TOKEN' | 'OAUTH';
    isPat: boolean;
  }): Promise<DerivSessionState> {
    if (params.appId && params.appId.trim()) {
      this.appId = params.appId.trim();
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      await this.connect(this.appId).catch(() => {});
    }

    const accounts = await this.fetchModernAccounts(params.token.trim(), params.isPat);
    if (accounts.length === 0) {
      throw new Error('No Options accounts returned for this Deriv token.');
    }

    this.modernBearerToken = params.token.trim();
    this.modernSecondaryBearer = params.secondaryToken?.trim() || null;
    this.modernNeedsAppIdHeader = params.isPat;
    this.apiFlavor = 'MODERN_V1';
    this.authMode = params.mode;
    this.tokenMap.clear();
    this.accountsMap.clear();
    this.openContracts.clear();
    this.ledgerTrades = [];

    for (const acc of accounts) {
      this.accountsMap.set(acc.loginid, acc);
    }

    // Default to Demo first for safety if available
    const preferred = accounts.find((a) => a.isVirtual) ?? accounts[0];
    this.activeLoginId = preferred.loginid;
    this.authorized = true;
    this.lastError = null;

    await this.connectModernAccountWs(preferred.loginid);
    await this.refreshAccountLedger();
    this.emit('session', this.getSessionState());
    return this.getSessionState();
  }

  /**
   * Login via Personal Access Token (PAT) from developers.deriv.com (with string App ID).
   */
  public async loginWithTokens(params: {
    primaryToken: string;
    secondaryToken?: string;
    appId?: string;
  }): Promise<DerivSessionState> {
    if (params.appId && params.appId.trim()) {
      this.appId = params.appId.trim();
    }
    // Primary path: Modern developers.deriv.com PAT + Deriv-App-ID header
    try {
      return await this.loginWithModernToken({
        token: params.primaryToken,
        secondaryToken: params.secondaryToken,
        appId: this.appId,
        mode: 'TOKEN',
        isPat: true,
      });
    } catch (patErr) {
      // Try without Deriv-App-ID header in case an OAuth access_token was pasted directly
      try {
        return await this.loginWithModernToken({
          token: params.primaryToken,
          secondaryToken: params.secondaryToken,
          appId: this.appId,
          mode: 'TOKEN',
          isPat: false,
        });
      } catch {
        throw patErr;
      }
    }
  }

  /**
   * Legacy OAuth callback compatibility (?acct1=CR...&token1=...)
   */
  public async loginWithOAuthAccounts(
    entries: Array<{ loginid: string; token: string; currency?: string }>,
    appId?: string
  ): Promise<DerivSessionState> {
    if (entries.length === 0) {
      throw new Error('No Deriv accounts returned by OAuth callback');
    }
    if (appId && appId.trim()) {
      this.appId = appId.trim();
    }
    this.tokenMap.clear();
    this.accountsMap.clear();
    this.openContracts.clear();
    this.ledgerTrades = [];
    this.authMode = 'OAUTH';
    this.apiFlavor = 'LEGACY_V3';

    for (const e of entries) {
      this.tokenMap.set(e.loginid, e.token);
      const isVirtual = e.loginid.startsWith('VRTC');
      this.accountsMap.set(e.loginid, {
        loginid: e.loginid,
        accountType: isVirtual ? 'DEMO' : 'REAL',
        currency: e.currency ?? 'USD',
        balance: 0,
        isVirtual,
        hasToken: true,
      });
    }

    const preferred = entries.find((e) => e.loginid.startsWith('VRTC')) ?? entries[0];
    this.activeLoginId = preferred.loginid;
    this.authorized = true;
    this.emit('session', this.getSessionState());
    return this.getSessionState();
  }

  private async subscribeAllBalances(): Promise<void> {
    if (!this.tradeWs || this.tradeWs.readyState !== WebSocket.OPEN) return;
    if (this.balanceSubscriptionId) {
      await this.sendOnSocket(this.tradeWs, { forget: this.balanceSubscriptionId }).catch(() => {});
      this.balanceSubscriptionId = null;
    }
    const resp = await this.sendOnSocket(this.tradeWs, {
      balance: 1,
      subscribe: 1,
    });
    if (resp.subscription && typeof resp.subscription === 'object') {
      this.balanceSubscriptionId = String((resp.subscription as { id?: string }).id ?? '');
    }
    if (resp.balance && typeof resp.balance === 'object') {
      const b = resp.balance as {
        balance?: number | string;
        currency?: string;
        loginid?: string;
      };
      const targetId = b.loginid ?? this.activeLoginId;
      if (targetId && this.accountsMap.has(targetId)) {
        const acc = this.accountsMap.get(targetId)!;
        acc.balance = Number(b.balance ?? acc.balance);
        if (b.currency) acc.currency = b.currency;
      }
    }
  }

  public async switchActiveAccount(loginid: string, optionalToken?: string): Promise<DerivSessionState> {
    if (loginid.startsWith('VRTC_SANDBOX')) {
      if (!this.accountsMap.has(loginid)) {
        this.accountsMap.set(loginid, {
          loginid,
          accountType: 'DEMO',
          currency: 'USD',
          balance: 10000.0,
          isVirtual: true,
          hasToken: false,
          landingCompany: 'Deriv Demo Sandbox',
        });
      }
      this.activeLoginId = loginid;
      this.authorized = true;
      this.openContracts.clear();
      await this.connectModernAccountWs(loginid);
      this.emit('session', this.getSessionState());
      return this.getSessionState();
    }
    if (optionalToken && optionalToken.trim()) {
      this.modernBearerToken = optionalToken.trim();
    }
    if (!this.modernBearerToken) {
      throw new Error(`No credentials attached for ${loginid}. Connect via developers.deriv.com OAuth or PAT first.`);
    }
    if (!this.accountsMap.has(loginid)) {
      throw new Error(`Account ${loginid} was not found in authorized accounts.`);
    }

    this.activeLoginId = loginid;
    this.openContracts.clear();
    await this.connectModernAccountWs(loginid);
    await this.refreshAccountLedger();
    this.emit('session', this.getSessionState());
    return this.getSessionState();
  }

  public logout(): DerivSessionState {
    this.authorized = false;
    this.authMode = 'NONE';
    this.activeLoginId = null;
    this.modernBearerToken = null;
    this.modernSecondaryBearer = null;
    this.tokenMap.clear();
    this.accountsMap.clear();
    this.openContracts.clear();
    this.ledgerTrades = [];
    this.safeDisposeSocket(this.tradeWs);
    this.tradeWs = null;
    this.tradeAccountId = null;
    this.emit('session', this.getSessionState());
    return this.getSessionState();
  }

  public async getContractsFor(symbol: string): Promise<Array<Record<string, unknown>>> {
    const resp = await this.sendPublicRequest({ contracts_for: symbol });
    const cf = resp.contracts_for as { available?: Array<Record<string, unknown>> } | undefined;
    return cf?.available ?? [];
  }

  public async getProposal(params: {
    symbol: string;
    contractType: string;
    amount: number;
    duration: number;
    durationUnit: 't' | 's' | 'm';
    barrier?: string;
  }): Promise<{ id: string; askPrice: number; payout: number; spot: number; longcode: string }> {
    const activeAcc = this.activeLoginId ? this.accountsMap.get(this.activeLoginId) : undefined;
    const currency = activeAcc?.currency ?? 'USD';
    const cleanAmount = Number(Math.max(0.01, params.amount).toFixed(2));

    const payload: Record<string, unknown> = {
      proposal: 1,
      amount: cleanAmount,
      basis: 'stake',
      contract_type: params.contractType,
      currency,
      duration: params.duration,
      duration_unit: params.durationUnit,
      underlying_symbol: params.symbol,
    };

    if (params.barrier !== undefined && params.barrier !== '') {
      payload.barrier = params.barrier;
    }

    const useTradeStream =
      this.authorized && this.activeLoginId && !this.activeLoginId.startsWith('VRTC_SANDBOX');
    const resp = useTradeStream
      ? await this.sendTradeRequest(payload, this.requestTimeoutMs)
      : await this.sendPublicRequest(payload, this.requestTimeoutMs);
    const p = resp.proposal as Record<string, unknown>;
    return {
      id: String(p.id),
      askPrice: Number(p.ask_price),
      payout: Number(p.payout),
      spot: Number(p.spot ?? 0),
      longcode: String(p.longcode ?? ''),
    };
  }

  /**
   * Demo sandbox purchase. Uses Deriv's real quoted payout (public proposal) and settles the
   * contract against Deriv's real tick history for that symbol, applying Deriv's contract rules.
   * No random numbers: sandbox results are what the same trade would have done on Deriv.
   */
  private async buySandboxContract(params: {
    symbol: string;
    contractType: string;
    amount: number;
    duration: number;
    durationUnit: 't' | 's' | 'm';
    barrier?: string;
  }): Promise<{
    contractId: number;
    buyPrice: number;
    payout: number;
    balanceAfter: number;
    longcode: string;
    proposalId: string;
  }> {
    const loginid = this.activeLoginId!;
    const acc = this.accountsMap.get(loginid);
    if (!acc) throw new Error('Sandbox account not found');
    if (params.contractType === 'MULTUP' || params.contractType === 'MULTDOWN') {
      throw new Error('Multipliers have no fixed expiry and are not supported in the demo sandbox.');
    }
    const cleanAmount = Number(Math.max(0.01, params.amount).toFixed(2));
    if (acc.balance < cleanAmount) {
      throw new Error(`Insufficient sandbox balance ($${acc.balance.toFixed(2)}) for stake $${cleanAmount.toFixed(2)}`);
    }

    // Real Deriv price for this exact contract (fails loudly rather than inventing a payout)
    const prop = await this.getProposal({ ...params, amount: cleanAmount });
    const payout = Number(prop.payout.toFixed(2));
    const purchaseEpoch = Math.floor(Date.now() / 1000);

    acc.balance = Number((acc.balance - cleanAmount).toFixed(2));
    const contractId = Date.now() * 10 + Math.floor(Math.random() * 10);
    const buf = this.getBuffer(params.symbol);
    const spot = prop.spot || buf.getQuotes(1)[0] || 0;
    const durationSec =
      params.durationUnit === 't'
        ? params.duration * 2
        : params.durationUnit === 'm'
          ? params.duration * 60
          : params.duration;

    const initialOpen: OpenContract = {
      contractId,
      loginid,
      accountType: 'DEMO',
      symbol: params.symbol,
      contractType: params.contractType,
      shortcode: `${params.contractType}_${params.symbol}_${contractId}`,
      buyPrice: cleanAmount,
      payout,
      currentSpot: spot,
      entrySpot: spot,
      profit: 0,
      profitPercentage: 0,
      status: 'open',
      isSold: false,
      isValidToSell: false,
      dateStart: purchaseEpoch,
      dateExpiry: purchaseEpoch + Math.max(2, durationSec),
    };
    this.openContracts.set(contractId, initialOpen);
    this.emit('contract_update', initialOpen);
    this.emit('session', this.getSessionState());

    void this.settleSandboxContract(contractId, params, purchaseEpoch, durationSec);

    return {
      contractId,
      buyPrice: cleanAmount,
      payout,
      balanceAfter: acc.balance,
      longcode: prop.longcode || `Sandbox ${params.contractType} on ${params.symbol}`,
      proposalId: prop.id,
    };
  }

  private async settleSandboxContract(
    contractId: number,
    params: { symbol: string; contractType: string; duration: number; durationUnit: 't' | 's' | 'm'; barrier?: string },
    purchaseEpoch: number,
    durationSec: number
  ): Promise<void> {
    const deadline = Date.now() + Math.max(60_000, durationSec * 1000 * 4);
    let waitMs = Math.max(2000, durationSec * 1000 + 1500);

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, waitMs));
      waitMs = 2000;
      const existing = this.openContracts.get(contractId);
      if (!existing || existing.isSold) return;

      let prices: number[] = [];
      let times: number[] = [];
      let pipDecimals = this.getBuffer(params.symbol).pipDecimals;
      try {
        const resp = await this.sendPublicRequest(
          { ticks_history: params.symbol, start: purchaseEpoch - 1, end: 'latest', style: 'ticks', count: 5000 },
          8000
        );
        const hist = resp.history as { prices?: number[]; times?: number[] } | undefined;
        prices = (hist?.prices ?? []).map(Number);
        times = (hist?.times ?? []).map(Number);
        if (typeof resp.pip_size === 'number') pipDecimals = resp.pip_size;
      } catch {
        continue;
      }

      const outcome = evaluateSandboxOutcome(params, prices, times, purchaseEpoch, pipDecimals);
      if (!outcome) continue; // not enough ticks yet

      const acc = this.accountsMap.get(existing.loginid);
      const won = outcome.won;
      const profit = won ? Number((existing.payout - existing.buyPrice).toFixed(2)) : -existing.buyPrice;
      // The payout already includes the returned stake, so a win credits the payout only.
      if (acc && won) acc.balance = Number((acc.balance + existing.payout).toFixed(2));

      const updated: OpenContract = {
        ...existing,
        isSold: true,
        isValidToSell: false,
        status: won ? 'won' : 'lost',
        profit,
        profitPercentage: Number(((profit / existing.buyPrice) * 100).toFixed(2)),
        entrySpot: outcome.entrySpot,
        currentSpot: outcome.exitSpot,
        exitSpot: outcome.exitSpot,
      };
      this.openContracts.set(contractId, updated);
      this.emit('contract_update', updated);
      this.emit('contract_settled', updated);
      this.ledgerTrades.unshift({
        contractId,
        transactionId: Date.now(),
        loginid: existing.loginid,
        symbol: params.symbol,
        contractType: params.contractType,
        shortcode: existing.shortcode,
        buyPrice: existing.buyPrice,
        sellPrice: won ? existing.payout : 0,
        pnl: profit,
        purchaseTime: existing.dateStart,
        sellTime: Math.floor(Date.now() / 1000),
      });
      this.emit('ledger', this.ledgerTrades);
      this.emit('session', this.getSessionState());
      return;
    }

    // Could not obtain ticks: void the contract and refund the stake rather than invent a result.
    const existing = this.openContracts.get(contractId);
    if (existing && !existing.isSold) {
      const acc = this.accountsMap.get(existing.loginid);
      if (acc) acc.balance = Number((acc.balance + existing.buyPrice).toFixed(2));
      this.openContracts.delete(contractId);
      this.emit('contract_update', { ...existing, isSold: true, status: 'sold', profit: 0 });
      this.emit('session', this.getSessionState());
    }
  }

  public async buyContract(params: {
    symbol: string;
    contractType: string;
    amount: number;
    duration: number;
    durationUnit: 't' | 's' | 'm';
    barrier?: string;
  }): Promise<{
    contractId: number;
    buyPrice: number;
    payout: number;
    balanceAfter: number;
    longcode: string;
    proposalId: string;
  }> {
    if (!this.authorized || !this.activeLoginId) {
      throw new Error('Connect and authorize a Deriv Real or Demo account before executing trades.');
    }

    if (this.activeLoginId?.startsWith('VRTC_SANDBOX')) {
      return this.buySandboxContract(params);
    }

    const proposal = await this.getProposal(params);
    const buyResp = await this.sendTradeRequest({
      buy: proposal.id,
      price: proposal.askPrice,
    });
    const buy = buyResp.buy as Record<string, unknown>;
    const contractId = Number(buy.contract_id);
    const buyPrice = Number(buy.buy_price ?? proposal.askPrice);
    const payout = Number(buy.payout ?? proposal.payout);

    const acc = this.accountsMap.get(this.activeLoginId);
    if (acc && buy.balance_after !== undefined) {
      acc.balance = Number(buy.balance_after);
    }

    const initialOpen: OpenContract = {
      contractId,
      loginid: this.activeLoginId,
      accountType: acc?.accountType ?? 'DEMO',
      symbol: params.symbol,
      contractType: params.contractType,
      shortcode: String(buy.shortcode ?? `${params.contractType}_${params.symbol}`),
      buyPrice,
      payout,
      currentSpot: proposal.spot,
      entrySpot: proposal.spot,
      profit: 0,
      profitPercentage: 0,
      status: 'open',
      isSold: false,
      isValidToSell: false,
      dateStart: Number(buy.purchase_time ?? Math.floor(Date.now() / 1000)),
      dateExpiry: Number(buy.start_time ?? Math.floor(Date.now() / 1000)) + params.duration,
    };
    this.openContracts.set(contractId, initialOpen);
    this.emit('contract_update', initialOpen);

    if (!this.contractSubscriptions.has(contractId)) {
      this.contractSubscriptions.add(contractId);
      await this.sendTradeRequest({
        proposal_open_contract: 1,
        contract_id: contractId,
        subscribe: 1,
      }).catch(() => {});
    }

    this.emit('session', this.getSessionState());
    return {
      contractId,
      buyPrice,
      payout,
      balanceAfter: Number(buy.balance_after ?? acc?.balance ?? 0),
      longcode: String(buy.longcode ?? proposal.longcode),
      proposalId: proposal.id,
    };
  }

  public async sellContractEarly(contractId: number): Promise<{ soldFor: number }> {
    if (!this.authorized) throw new Error('Not authorized');
    const resp = await this.sendTradeRequest(
      { sell: contractId, price: 0 },
      this.requestTimeoutMs
    );
    const sell = (resp.sell as Record<string, unknown> | undefined) ?? {};
    const soldPrice = Number(sell.sold_for ?? 0);
    const existing = this.openContracts.get(contractId);
    if (existing) {
      const updated: OpenContract = {
        ...existing,
        isSold: true,
        isValidToSell: false,
        status: soldPrice >= existing.buyPrice ? 'won' : 'sold',
        profit: Number((soldPrice - existing.buyPrice).toFixed(2)),
        profitPercentage:
          existing.buyPrice > 0
            ? Number((((soldPrice - existing.buyPrice) / existing.buyPrice) * 100).toFixed(2))
            : 0,
      };
      this.openContracts.set(contractId, updated);
      this.emit('contract_update', updated);
      this.emit('contract_settled', updated);
    }
    await this.refreshAccountLedger();
    return { soldFor: soldPrice };
  }

  public async killAllOpenPositions(): Promise<{
    attempted: number;
    closedIds: number[];
    failed: Array<{ contractId: number; reason: string }>;
  }> {
    if (!this.authorized || !this.activeLoginId) {
      throw new Error('Authorize a Deriv account first.');
    }

    // Hydrate portfolio first so we catch any open positions already on the account
    await this.refreshAccountLedger();

    const activeIds = new Set<number>();
    for (const c of this.openContracts.values()) {
      if (!c.isSold) {
        activeIds.add(c.contractId);
      }
    }

    const closedIds: number[] = [];
    const failed: Array<{ contractId: number; reason: string }> = [];

    for (const contractId of activeIds) {
      try {
        const resp = await this.sendTradeRequest(
          { sell: contractId, price: 0 },
          this.requestTimeoutMs
        );
        const sell = (resp.sell as Record<string, unknown> | undefined) ?? {};
        const soldPrice = Number(sell.sold_for ?? 0);
        closedIds.push(contractId);
        const existing = this.openContracts.get(contractId);
        if (existing) {
          const updated: OpenContract = {
            ...existing,
            isSold: true,
            isValidToSell: false,
            status: 'sold',
            profit: Number((soldPrice - existing.buyPrice).toFixed(2)),
            profitPercentage:
              existing.buyPrice > 0
                ? Number((((soldPrice - existing.buyPrice) / existing.buyPrice) * 100).toFixed(2))
                : 0,
          };
          this.openContracts.set(contractId, updated);
          this.emit('contract_update', updated);
          this.emit('contract_settled', updated);
        }
      } catch (err) {
        failed.push({
          contractId,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    await this.refreshAccountLedger();
    return {
      attempted: activeIds.size,
      closedIds,
      failed,
    };
  }

  public async refreshAccountLedger(): Promise<LedgerTrade[]> {
    if (!this.authorized) return [];
    try {
      const [profitResp, openResp] = await Promise.all([
        this.sendTradeRequest(
          { profit_table: 1, description: 1, limit: 25, sort: 'DESC' },
          this.requestTimeoutMs
        ),
        this.sendTradeRequest({ portfolio: 1 }, this.requestTimeoutMs).catch(() => ({
          portfolio: { contracts: [] },
        })),
      ]);

      const pt = profitResp.profit_table as { transactions?: Array<Record<string, unknown>> } | undefined;
      const loginid = this.activeLoginId ?? '';
      const activeAcc = this.accountsMap.get(loginid);
      this.ledgerTrades = (pt?.transactions ?? []).map((t) => {
        const buyPrice = Number(t.buy_price ?? 0);
        const sellPrice = Number(t.sell_price ?? 0);
        return {
          contractId: Number(t.contract_id),
          transactionId: Number(t.transaction_id),
          loginid,
          symbol: String(t.underlying_symbol ?? t.symbol ?? ''),
          contractType: String(t.contract_type ?? ''),
          shortcode: String(t.shortcode ?? ''),
          buyPrice,
          sellPrice,
          pnl: Number((sellPrice - buyPrice).toFixed(2)),
          purchaseTime: Number(t.purchase_time ?? 0),
          sellTime: Number(t.sell_time ?? 0),
          appId: t.app_id ? Number(t.app_id) : undefined,
        };
      });

      const portfolio = openResp.portfolio as { contracts?: Array<Record<string, unknown>> } | undefined;
      const livePortfolioIds = new Set<number>();
      for (const c of portfolio?.contracts ?? []) {
        const cid = Number(c.contract_id);
        livePortfolioIds.add(cid);
        if (!this.openContracts.has(cid)) {
          this.openContracts.set(cid, {
            contractId: cid,
            loginid,
            accountType: activeAcc?.accountType ?? 'DEMO',
            symbol: String(c.underlying_symbol ?? c.symbol ?? ''),
            contractType: String(c.contract_type ?? ''),
            shortcode: String(c.shortcode ?? ''),
            buyPrice: Number(c.buy_price ?? 0),
            payout: Number(c.payout ?? 0),
            currentSpot: Number(c.current_spot ?? 0),
            entrySpot: Number(c.entry_spot ?? 0),
            profit: 0,
            profitPercentage: 0,
            status: 'open',
            isSold: false,
            isValidToSell: true,
            dateStart: Number(c.date_start ?? c.purchase_time ?? Math.floor(Date.now() / 1000)),
            dateExpiry: Number(c.expiry_time ?? 0),
          });
        }
        if (!this.contractSubscriptions.has(cid)) {
          this.contractSubscriptions.add(cid);
          this.sendTradeRequest({
            proposal_open_contract: 1,
            contract_id: cid,
            subscribe: 1,
          }).catch(() => {});
        }
      }

      if (this.modernBearerToken) {
        const latestAccounts = await this.fetchModernAccounts(
          this.modernBearerToken,
          this.modernNeedsAppIdHeader
        ).catch(() => null);
        if (latestAccounts) {
          for (const a of latestAccounts) {
            this.accountsMap.set(a.loginid, a);
          }
          this.emit('session', this.getSessionState());
        }
      }

      this.emit('ledger', this.ledgerTrades);
      return this.ledgerTrades;
    } catch {
      return this.ledgerTrades;
    }
  }

  public ingestBridgeTicks(params: {
    symbol: string;
    pipDecimals?: number;
    prices?: number[];
    times?: number[];
    epoch?: number;
    quote?: number;
  }): TickPoint | null {
    this.bridgeConnected = true;
    this.lastError = null;
    this.subscribedSymbol = params.symbol;
    const buf = this.getBuffer(params.symbol);
    if (typeof params.pipDecimals === 'number') {
      buf.setPipDecimals(params.pipDecimals);
    }
    if (params.prices && params.times && params.prices.length > 0) {
      buf.loadHistory(params.prices, params.times);
      this.emit('history_loaded', { symbol: params.symbol, count: buf.size() });
      const latest = buf.getTicks(1)[0] ?? null;
      if (latest) {
        this.emit('tick', { symbol: params.symbol, point: latest });
      }
      return latest;
    }
    if (typeof params.epoch === 'number' && typeof params.quote === 'number') {
      const point = buf.pushTick(params.epoch, params.quote);
      this.emit('tick', { symbol: params.symbol, point });
      return point;
    }
    return null;
  }

  public ingestBridgeSession(params: {
    connected?: boolean;
    authorized?: boolean;
    appId?: string;
    authMode?: DerivSessionState['authMode'];
    activeLoginId?: string | null;
    accounts?: DerivAccount[];
    latencyMs?: number;
    subscribedSymbol?: string;
    symbols?: ActiveSymbolInfo[];
    ledgerTrades?: LedgerTrade[];
    openContracts?: OpenContract[];
  }): DerivSessionState {
    if (typeof params.connected === 'boolean') this.bridgeConnected = params.connected;
    if (typeof params.authorized === 'boolean') this.authorized = params.authorized;
    if (typeof params.appId === 'string' && params.appId.trim()) this.appId = params.appId.trim();
    if (params.authMode) this.authMode = params.authMode;
    if (params.activeLoginId !== undefined) this.activeLoginId = params.activeLoginId;
    if (typeof params.latencyMs === 'number') this.latencyMs = params.latencyMs;
    if (params.subscribedSymbol) this.subscribedSymbol = params.subscribedSymbol;

    if (Array.isArray(params.symbols) && params.symbols.length > 0) {
      this.activeSymbols = params.symbols;
    }
    if (Array.isArray(params.accounts)) {
      this.accountsMap.clear();
      for (const acc of params.accounts) {
        this.accountsMap.set(acc.loginid, acc);
      }
    }
    if (Array.isArray(params.ledgerTrades)) {
      this.ledgerTrades = params.ledgerTrades;
      this.emit('ledger', this.ledgerTrades);
    }
    if (Array.isArray(params.openContracts)) {
      for (const c of params.openContracts) {
        const prev = this.openContracts.get(c.contractId);
        this.openContracts.set(c.contractId, c);
        this.emit('contract_update', c);
        if (c.isSold && !(prev?.isSold)) {
          this.emit('contract_settled', c);
        }
      }
    }
    this.lastError = null;
    const state = this.getSessionState();
    this.emit('session', state);
    return state;
  }
}

/**
 * Applies Deriv's contract rules to real tick history.
 * Entry spot = first tick after purchase. Tick contracts expire on the Nth tick after entry;
 * time contracts expire on the last tick at or before purchase + duration.
 */
export function evaluateSandboxOutcome(
  params: { contractType: string; duration: number; durationUnit: 't' | 's' | 'm'; barrier?: string },
  prices: number[],
  times: number[],
  purchaseEpoch: number,
  pipDecimals: number
): { won: boolean; entrySpot: number; exitSpot: number } | null {
  const entryIdx = times.findIndex((t) => t > purchaseEpoch);
  if (entryIdx < 0) return null;
  let exitIdx: number;
  if (params.durationUnit === 't') {
    exitIdx = entryIdx + params.duration;
    if (exitIdx >= prices.length) return null;
  } else {
    const expiry = purchaseEpoch + (params.durationUnit === 'm' ? params.duration * 60 : params.duration);
    if (times[times.length - 1] < expiry) return null;
    exitIdx = -1;
    for (let i = entryIdx; i < times.length && times[i] <= expiry; i++) exitIdx = i;
    if (exitIdx < 0) return null;
  }
  const entrySpot = prices[entryIdx];
  const exitSpot = prices[exitIdx];
  const b = params.barrier !== undefined && params.barrier !== '' ? Number(params.barrier) : NaN;
  const lastDigit = extractLastDigitExact(exitSpot, pipDecimals).lastDigit;

  let won: boolean;
  switch (params.contractType) {
    case 'CALL':
      won = exitSpot > entrySpot;
      break;
    case 'PUT':
      won = exitSpot < entrySpot;
      break;
    case 'DIGITMATCH':
      won = lastDigit === b;
      break;
    case 'DIGITDIFF':
      won = lastDigit !== b;
      break;
    case 'DIGITOVER':
      won = lastDigit > b;
      break;
    case 'DIGITUNDER':
      won = lastDigit < b;
      break;
    case 'DIGITEVEN':
      won = lastDigit % 2 === 0;
      break;
    case 'DIGITODD':
      won = lastDigit % 2 === 1;
      break;
    case 'ONETOUCH':
    case 'NOTOUCH': {
      const level = entrySpot + (Number.isFinite(b) ? b : 0);
      let touched = false;
      for (let i = entryIdx + 1; i <= exitIdx; i++) {
        if ((b >= 0 && prices[i] >= level) || (b < 0 && prices[i] <= level)) {
          touched = true;
          break;
        }
      }
      won = params.contractType === 'ONETOUCH' ? touched : !touched;
      break;
    }
    default:
      won = false;
  }
  return { won, entrySpot, exitSpot };
}

/** Turns a Deriv account-API failure into a message that says what the user should change. */
export function describeDerivAuthFailure(status: number, detail: string): string {
  const clean = String(detail ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (status === 401 || status === 403) {
    return (
      `Deriv rejected this token (${status}${clean ? `: ${clean}` : ''}). ` +
      'Create a Personal Access Token at developers.deriv.com with Read and Trade scopes, paste it in full, ' +
      'and enter the App ID shown next to it on that page (not 1089).'
    );
  }
  if (status === 429) return 'Deriv is rate-limiting sign-in attempts. Wait a minute and try again.';
  if (status >= 500) return `Deriv's account service is unavailable right now (${status}). Try again shortly.`;
  return `Deriv sign-in failed (${status})${clean ? `: ${clean}` : ''}.`;
}
