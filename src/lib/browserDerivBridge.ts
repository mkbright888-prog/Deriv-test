import type {
  ActiveSymbolInfo,
  ContractEV,
  DerivAccount,
  LedgerTrade,
  OpenContract,
} from '../types';

type PendingReq = {
  resolve: (data: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class BrowserDerivBridge {
  private ws: WebSocket | null = null;
  private reqId = 1;
  private pending = new Map<number, PendingReq>();
  private appId = '1089';
  private tickSubId: string | null = null;
  private balanceSubId: string | null = null;
  private contractSubs = new Set<number>();

  public connected = false;
  public authorized = false;
  public activeLoginId: string | null = null;
  public tokenMap = new Map<string, string>();
  public accountsMap = new Map<string, DerivAccount>();
  public activeSymbols: ActiveSymbolInfo[] = [];
  public openContracts = new Map<number, OpenContract>();
  public ledgerTrades: LedgerTrade[] = [];
  public subscribedSymbol = 'R_100';
  public pipDecimals = 2;
  public latencyMs = 0;

  private lastTickPush = 0;
  private onUpdateCallback: (() => void) | null = null;

  public setOnUpdate(cb: () => void): void {
    this.onUpdateCallback = cb;
  }

  public async connect(appId = '1089'): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.appId === appId) {
      return;
    }
    this.appId = appId;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(`wss://api.derivws.com/trading/v1/options/ws/public`);
      this.ws = socket;
      const timer = setTimeout(() => reject(new Error('Browser Deriv WS timeout')), 10000);

      socket.onopen = async () => {
        clearTimeout(timer);
        this.connected = true;
        try {
          const t0 = performance.now();
          await this.send({ ping: 1 });
          this.latencyMs = Math.round(performance.now() - t0);
          await this.fetchActiveSymbols();
          await this.subscribeSymbol(this.subscribedSymbol);
          await this.syncSessionToServer();
        } catch {
          // non-fatal
        }
        resolve();
      };

      socket.onmessage = (evt) => {
        this.handleMessage(String(evt.data));
      };

      socket.onclose = () => {
        clearTimeout(timer);
        this.connected = false;
        this.authorized = false;
      };

      socket.onerror = () => {
        clearTimeout(timer);
        reject(new Error('Failed to connect directly to Deriv WebSocket'));
      };
    });
  }

  private send(payload: Record<string, unknown>, timeoutMs = 10000): Promise<Record<string, unknown>> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Browser Deriv WebSocket is not connected'));
    }
    const req_id = this.reqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(req_id);
        reject(new Error(`Timeout waiting for ${Object.keys(payload)[0]}`));
      }, timeoutMs);
      this.pending.set(req_id, { resolve, reject, timer });
      this.ws!.send(JSON.stringify({ ...payload, req_id }));
    });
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
      const p = this.pending.get(reqId)!;
      clearTimeout(p.timer);
      this.pending.delete(reqId);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { code?: string; message?: string };
        p.reject(new Error(`${errObj.code ?? 'DERIV_ERR'}: ${errObj.message ?? 'Error'}`));
      } else {
        p.resolve(msg);
      }
    }

    const mtype = String(msg.msg_type ?? '');
    if (mtype === 'tick' && msg.tick && typeof msg.tick === 'object') {
      const t = msg.tick as { symbol: string; epoch: number; quote: number; pip_size?: number; id?: string };
      if (t.id) this.tickSubId = t.id;
      if (typeof t.pip_size === 'number') this.pipDecimals = t.pip_size;

      const now = Date.now();
      if (now - this.lastTickPush >= 350) {
        this.lastTickPush = now;
        fetch('/api/bridge/ticks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            symbol: t.symbol,
            pipDecimals: this.pipDecimals,
            epoch: Number(t.epoch),
            quote: Number(t.quote),
          }),
        }).catch(() => {});
      }
    }

    if (mtype === 'balance' && msg.balance && typeof msg.balance === 'object') {
      const b = msg.balance as {
        balance?: number | string;
        currency?: string;
        loginid?: string;
        id?: string;
        accounts?: Record<string, { balance?: number; currency?: string; type?: string }>;
      };
      if (b.id) this.balanceSubId = b.id;
      if (b.loginid && this.accountsMap.has(b.loginid)) {
        const acc = this.accountsMap.get(b.loginid)!;
        acc.balance = Number(b.balance ?? acc.balance);
      }
      if (b.accounts) {
        for (const [lid, info] of Object.entries(b.accounts)) {
          const existing = this.accountsMap.get(lid);
          if (existing) {
            existing.balance = Number(info.balance ?? existing.balance);
            if (info.currency) existing.currency = info.currency;
          } else {
            const isVirtual = lid.startsWith('VRTC') || info.type === 'virtual';
            this.accountsMap.set(lid, {
              loginid: lid,
              accountType: isVirtual ? 'DEMO' : 'REAL',
              currency: info.currency ?? 'USD',
              balance: Number(info.balance ?? 0),
              isVirtual,
              hasToken: this.tokenMap.has(lid),
            });
          }
        }
      }
      this.syncSessionToServer().catch(() => {});
    }

    if (mtype === 'proposal_open_contract' && msg.proposal_open_contract && typeof msg.proposal_open_contract === 'object') {
      const poc = msg.proposal_open_contract as Record<string, unknown>;
      const contractId = Number(poc.contract_id ?? 0);
      if (!contractId) return;
      const isSold = Number(poc.is_sold ?? 0) === 1;
      const statusRaw = String(poc.status ?? 'open');
      const status: OpenContract['status'] =
        statusRaw === 'won' ? 'won' : statusRaw === 'lost' ? 'lost' : isSold ? 'sold' : 'open';
      const prev = this.openContracts.get(contractId);
      const lid = this.activeLoginId ?? prev?.loginid ?? 'UNKNOWN';
      const acc = this.accountsMap.get(lid);
      const contract: OpenContract = {
        contractId,
        loginid: lid,
        accountType: acc?.accountType ?? prev?.accountType ?? 'DEMO',
        symbol: String(poc.underlying ?? prev?.symbol ?? this.subscribedSymbol),
        contractType: String(poc.contract_type ?? prev?.contractType ?? ''),
        shortcode: String(poc.shortcode ?? prev?.shortcode ?? ''),
        buyPrice: Number(poc.buy_price ?? prev?.buyPrice ?? 0),
        payout: Number(poc.payout ?? prev?.payout ?? 0),
        currentSpot: Number(poc.current_spot ?? poc.entry_spot ?? prev?.currentSpot ?? 0),
        entrySpot: Number(poc.entry_spot ?? prev?.entrySpot ?? 0),
        exitSpot: poc.exit_tick ? Number(poc.exit_tick) : poc.sell_spot ? Number(poc.sell_spot) : prev?.exitSpot,
        profit: Number(poc.profit ?? 0),
        profitPercentage: Number(poc.profit_percentage ?? 0),
        status,
        isSold,
        isValidToSell: Number(poc.is_valid_to_sell ?? 0) === 1,
        dateStart: Number(poc.date_start ?? prev?.dateStart ?? 0),
        dateExpiry: Number(poc.date_expiry ?? prev?.dateExpiry ?? 0),
      };
      this.openContracts.set(contractId, contract);
      this.syncSessionToServer([contract]).catch(() => {});
      if (isSold) {
        this.refreshLedger().catch(() => {});
      }
    }
  }

  public async fetchActiveSymbols(): Promise<void> {
    const resp = await this.send({ active_symbols: 'brief' });
    const list = (resp.active_symbols as Array<Record<string, unknown>>) ?? [];
    this.activeSymbols = list.slice(0, 80).map((s) => ({
      symbol: String(s.underlying_symbol ?? s.symbol ?? ''),
      displayName: String(s.underlying_symbol_name ?? s.display_name ?? s.underlying_symbol ?? ''),
      market: String(s.market_display_name ?? s.market ?? ''),
      submarket: String(s.submarket_display_name ?? s.submarket ?? ''),
      pip: Number(s.pip_size ?? s.pip ?? 0.01),
      exchangeIsOpen: Number(s.exchange_is_open ?? 1) === 1,
    }));
  }

  public async subscribeSymbol(symbol: string): Promise<void> {
    if (this.tickSubId) {
      await this.send({ forget: this.tickSubId }).catch(() => {});
      this.tickSubId = null;
    }
    this.subscribedSymbol = symbol;
    const resp = await this.send({
      ticks_history: symbol,
      adjust_start_time: 1,
      count: 1000,
      end: 'latest',
      style: 'ticks',
      subscribe: 1,
    });
    if (resp.subscription && typeof resp.subscription === 'object') {
      this.tickSubId = String((resp.subscription as { id?: string }).id ?? '');
    }
    if (typeof resp.pip_size === 'number') {
      this.pipDecimals = Number(resp.pip_size);
    }
    const hist = resp.history as { prices?: number[]; times?: number[] } | undefined;
    if (hist?.prices && hist?.times) {
      await fetch('/api/bridge/ticks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol,
          pipDecimals: this.pipDecimals,
          prices: hist.prices.map(Number),
          times: hist.times.map(Number),
        }),
      });
    }
    await this.syncSessionToServer();
  }

  public async loginWithTokens(
    primaryToken: string,
    secondaryToken?: string,
    appId = '1089'
  ): Promise<void> {
    await this.connect(appId);
    this.tokenMap.clear();
    this.accountsMap.clear();

    if (secondaryToken && secondaryToken.trim()) {
      const secResp = await this.send({ authorize: secondaryToken.trim() });
      const secAuth = secResp.authorize as Record<string, unknown>;
      const secLid = String(secAuth.loginid);
      this.tokenMap.set(secLid, secondaryToken.trim());
    }

    await this.authorizeSingle(primaryToken.trim());
    await this.subscribeBalances();
    await this.refreshLedger();
    await this.syncSessionToServer();
    this.onUpdateCallback?.();
  }

  private async authorizeSingle(token: string): Promise<void> {
    const resp = await this.send({ authorize: token });
    const auth = resp.authorize as Record<string, unknown>;
    const loginid = String(auth.loginid);
    this.tokenMap.set(loginid, token);
    this.activeLoginId = loginid;
    this.authorized = true;

    const list = (auth.account_list as Array<Record<string, unknown>>) ?? [];
    for (const item of list) {
      const lid = String(item.loginid);
      const isVirtual = Number(item.is_virtual ?? 0) === 1 || lid.startsWith('VRTC');
      const existing = this.accountsMap.get(lid);
      this.accountsMap.set(lid, {
        loginid: lid,
        accountType: isVirtual ? 'DEMO' : 'REAL',
        currency: String(item.currency ?? existing?.currency ?? 'USD'),
        balance: existing?.balance ?? 0,
        isVirtual,
        hasToken: this.tokenMap.has(lid),
        email: String(auth.email ?? ''),
        fullname: String(auth.fullname ?? ''),
      });
    }

    const isVirtual = Number(auth.is_virtual ?? 0) === 1 || loginid.startsWith('VRTC');
    this.accountsMap.set(loginid, {
      loginid,
      accountType: isVirtual ? 'DEMO' : 'REAL',
      currency: String(auth.currency ?? 'USD'),
      balance: Number(auth.balance ?? 0),
      isVirtual,
      hasToken: true,
      email: String(auth.email ?? ''),
      fullname: String(auth.fullname ?? ''),
    });
  }

  private async subscribeBalances(): Promise<void> {
    if (this.balanceSubId) {
      await this.send({ forget: this.balanceSubId }).catch(() => {});
      this.balanceSubId = null;
    }
    const resp = await this.send({ balance: 1, account: 'all', subscribe: 1 });
    if (resp.subscription && typeof resp.subscription === 'object') {
      this.balanceSubId = String((resp.subscription as { id?: string }).id ?? '');
    }
    const b = resp.balance as {
      balance?: number | string;
      loginid?: string;
      accounts?: Record<string, { balance?: number; currency?: string; type?: string }>;
    } | undefined;
    if (b?.loginid && this.accountsMap.has(b.loginid)) {
      this.accountsMap.get(b.loginid)!.balance = Number(b.balance ?? 0);
    }
    if (b?.accounts) {
      for (const [lid, info] of Object.entries(b.accounts)) {
        const existing = this.accountsMap.get(lid);
        if (existing) {
          existing.balance = Number(info.balance ?? existing.balance);
          if (info.currency) existing.currency = info.currency;
        }
      }
    }
  }

  public async switchAccount(loginid: string, attachToken?: string): Promise<void> {
    if (attachToken && attachToken.trim()) {
      this.tokenMap.set(loginid, attachToken.trim());
    }
    const tok = this.tokenMap.get(loginid);
    if (!tok) {
      throw new Error(`Attach an API token for ${loginid} to execute trades on this account.`);
    }
    await this.authorizeSingle(tok);
    for (const [lid, acc] of this.accountsMap.entries()) {
      acc.hasToken = this.tokenMap.has(lid);
    }
    this.openContracts.clear();
    await this.subscribeBalances();
    await this.refreshLedger();
    await this.syncSessionToServer();
    this.onUpdateCallback?.();
  }

  public async refreshLedger(): Promise<void> {
    if (!this.authorized) return;
    try {
      const resp = await this.send({ profit_table: 1, description: 1, limit: 25, sort: 'DESC' });
      const pt = resp.profit_table as { transactions?: Array<Record<string, unknown>> } | undefined;
      const loginid = this.activeLoginId ?? '';
      this.ledgerTrades = (pt?.transactions ?? []).map((t) => {
        const buyPrice = Number(t.buy_price ?? 0);
        const sellPrice = Number(t.sell_price ?? 0);
        return {
          contractId: Number(t.contract_id),
          transactionId: Number(t.transaction_id),
          loginid,
          symbol: String(t.underlying_symbol ?? ''),
          contractType: String(t.contract_type ?? ''),
          shortcode: String(t.shortcode ?? ''),
          buyPrice,
          sellPrice,
          pnl: Number((sellPrice - buyPrice).toFixed(2)),
          purchaseTime: Number(t.purchase_time ?? 0),
          sellTime: Number(t.sell_time ?? 0),
        };
      });
      await this.syncSessionToServer();
    } catch {
      // ignore
    }
  }

  public async buyContract(contract: ContractEV, stake: number, symbol: string): Promise<{
    contractId: number;
    buyPrice: number;
    payout: number;
  }> {
    if (!this.authorized || !this.activeLoginId) {
      throw new Error('Authorize a Deriv Real or Demo account first.');
    }
    const acc = this.accountsMap.get(this.activeLoginId);
    const propPayload: Record<string, unknown> = {
      proposal: 1,
      amount: Number(stake.toFixed(2)),
      basis: 'stake',
      contract_type: contract.contractType,
      currency: acc?.currency ?? 'USD',
      duration: contract.duration,
      duration_unit: contract.durationUnit,
      symbol,
    };
    if (contract.barrier !== undefined && contract.barrier !== '') {
      propPayload.barrier = contract.barrier;
    }

    const propResp = await this.send(propPayload);
    const prop = propResp.proposal as Record<string, unknown>;
    const buyResp = await this.send({ buy: String(prop.id), price: Number(prop.ask_price) });
    const buy = buyResp.buy as Record<string, unknown>;
    const contractId = Number(buy.contract_id);

    if (acc && buy.balance_after !== undefined) {
      acc.balance = Number(buy.balance_after);
    }

    if (!this.contractSubs.has(contractId)) {
      this.contractSubs.add(contractId);
      await this.send({
        proposal_open_contract: 1,
        contract_id: contractId,
        subscribe: 1,
      }).catch(() => {});
    }

    const buyPrice = Number(buy.buy_price ?? prop.ask_price);
    const payout = Number(buy.payout ?? prop.payout);

    await fetch('/api/bridge/record-trade', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contractId, contract, buyPrice, payout, symbol }),
    }).catch(() => {});
    await this.syncSessionToServer();
    return { contractId, buyPrice, payout };
  }

  public async sellContractEarly(contractId: number): Promise<void> {
    await this.send({ sell: contractId, price: 0 });
    await this.refreshLedger();
  }

  public logout(): void {
    this.authorized = false;
    this.activeLoginId = null;
    this.tokenMap.clear();
    this.accountsMap.clear();
    this.openContracts.clear();
    this.ledgerTrades = [];
    this.syncSessionToServer().catch(() => {});
  }

  private async syncSessionToServer(updatedContracts?: OpenContract[]): Promise<void> {
    await fetch('/api/bridge/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        connected: this.connected,
        authorized: this.authorized,
        appId: this.appId,
        authMode: this.authorized ? 'TOKEN' : 'NONE',
        activeLoginId: this.activeLoginId,
        accounts: Array.from(this.accountsMap.values()),
        latencyMs: this.latencyMs,
        subscribedSymbol: this.subscribedSymbol,
        symbols: this.activeSymbols,
        ledgerTrades: this.ledgerTrades,
        openContracts: updatedContracts ?? Array.from(this.openContracts.values()),
      }),
    }).catch(() => {});
  }
}

export const browserDerivBridge = new BrowserDerivBridge();
