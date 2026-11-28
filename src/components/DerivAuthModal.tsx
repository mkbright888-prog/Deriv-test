import React, { useEffect, useRef, useState } from 'react';
import { ExternalLink, KeyRound, ShieldCheck, X } from 'lucide-react';
import type { DerivSessionState } from '../types';

interface DerivAuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  session: DerivSessionState;
  targetAccountToAttach?: string | null;
  onSuccess: () => void;
}

export const DerivAuthModal: React.FC<DerivAuthModalProps> = ({
  isOpen,
  onClose,
  session,
  targetAccountToAttach,
  onSuccess,
}) => {
  const [mode, setMode] = useState<'TOKEN' | 'OAUTH'>('TOKEN');
  const [primaryToken, setPrimaryToken] = useState('');
  const [secondaryToken, setSecondaryToken] = useState('');
  const [appIdInput, setAppIdInput] = useState(String(session.appId || ''));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [oauthRedirectUri, setOauthRedirectUri] = useState('');
  const [oauthSlow, setOauthSlow] = useState(false);

  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const popupRef = useRef<Window | null>(null);

  const stopOAuthPolling = () => {
    setOauthSlow(false);
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    popupRef.current = null;
  };

  useEffect(() => {
    if (!isOpen) {
      stopOAuthPolling();
      setLoading(false);
      return;
    }
    setError(null);
    setLoading(false);
    setMode('TOKEN');
    setOauthRedirectUri(`${window.location.origin}/auth/deriv/callback`);

    // Sync server's configured developers.deriv.com App ID / Client ID
    fetch('/api/deriv/oauth/url')
      .then((r) => r.json())
      .then((d) => {
        if (d.appId && String(d.appId) !== '1089') {
          setAppIdInput(String(d.appId));
        } else if (session.appId && session.appId !== '1089') {
          setAppIdInput(session.appId);
        }
        if (d.redirectUri) setOauthRedirectUri(String(d.redirectUri));
      })
      .catch(() => {});

    return () => stopOAuthPolling();
  }, [isOpen, session.appId]);

  useEffect(() => {
    const handleMsg = (event: MessageEvent) => {
      // The callback page is served by this app, so only trust messages from our own origin.
      if (event.origin !== window.location.origin) {
        return;
      }
      if (event.data?.type === 'DERIV_OAUTH_SUCCESS') {
        stopOAuthPolling();
        setLoading(false);
        onSuccess();
        onClose();
      } else if (event.data?.type === 'DERIV_OAUTH_ERROR') {
        stopOAuthPolling();
        setLoading(false);
        setError(event.data.error || 'Deriv OAuth authorization failed.');
      }
    };
    window.addEventListener('message', handleMsg);
    return () => window.removeEventListener('message', handleMsg);
  }, [onClose, onSuccess]);

  if (!isOpen) return null;

  const handleClose = () => {
    stopOAuthPolling();
    setLoading(false);
    onClose();
  };

  const handleTokenSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!primaryToken.trim()) {
      setError('Enter your Deriv Personal Access Token (PAT) from developers.deriv.com.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      if (targetAccountToAttach) {
        const resp = await fetch('/api/deriv/switch-account', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            loginid: targetAccountToAttach,
            token: primaryToken.trim(),
          }),
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || 'Failed to attach token');
      } else {
        const resp = await fetch('/api/deriv/login/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            primaryToken: primaryToken.trim(),
            secondaryToken: secondaryToken.trim() || undefined,
            appId: appIdInput.trim() || undefined,
          }),
        });
        const data = await resp.json();
        if (!resp.ok) {
          throw new Error(data.error || 'Deriv token authorization failed');
        }
      }
      setPrimaryToken('');
      setSecondaryToken('');
      onSuccess();
      handleClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleOAuthLogin = async () => {
    const cleanId = appIdInput.trim();
    if (!cleanId) {
      setError('Enter your Deriv App ID / Client ID from developers.deriv.com.');
      return;
    }
    if (cleanId === '1089') {
      setError(
        'App ID 1089 is Deriv’s legacy testing ID and cannot redirect here. Paste your App ID / Client ID from developers.deriv.com.'
      );
      return;
    }

    stopOAuthPolling();
    setLoading(true);
    setError(null);
    try {
      const resp = await fetch(`/api/deriv/oauth/url?appId=${encodeURIComponent(cleanId)}`);
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Failed to build Deriv OAuth URL');
      const popup = window.open(data.url, 'deriv_oauth_popup', 'width=560,height=720');
      if (!popup) {
        setLoading(false);
        setError('Popup was blocked by your browser. Allow popups for this site and retry.');
        return;
      }

      popupRef.current = popup;
      const startedAt = Date.now();

      pollTimerRef.current = setInterval(async () => {
        try {
          const stateResp = await fetch('/api/state');
          if (stateResp.ok) {
            const stateData = await stateResp.json();
            if (stateData.session?.authorized) {
              stopOAuthPolling();
              setLoading(false);
              try {
                popup.close();
              } catch {
                // ignore cross-origin close error
              }
              onSuccess();
              onClose();
              return;
            }
          }
        } catch {
          // ignore transient poll error
        }

        if (popup.closed) {
          stopOAuthPolling();
          setLoading(false);
          setError('Deriv sign-in window was closed before authorization completed.');
          return;
        }

        if (Date.now() - startedAt > 20_000) {
          setOauthSlow(true);
        }

        if (Date.now() - startedAt > 90_000) {
          stopOAuthPolling();
          setLoading(false);
          setError('OAuth timed out. Verify your callback URL in developers.deriv.com or use PAT Token Login.');
        }
      }, 1200);
    } catch (err) {
      stopOAuthPolling();
      setLoading(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div className="w-full max-w-lg rounded-md border border-slate-700/80 bg-[#0F1523] shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="h-5 w-5 text-amber-400" />
            <h2 className="text-base font-semibold text-slate-100">
              {targetAccountToAttach
                ? `Attach Token for ${targetAccountToAttach}`
                : 'Connect Your Deriv Account'}
            </h2>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            aria-label="Close authentication modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-5">
          {!targetAccountToAttach && (
            <div className="mb-5 flex gap-1 rounded bg-[#0A0E17] p-1 border border-slate-800">
              <button
                type="button"
                onClick={() => {
                  stopOAuthPolling();
                  setLoading(false);
                  setError(null);
                  setMode('TOKEN');
                }}
                className={`flex-1 rounded px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
                  mode === 'TOKEN'
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Deriv PAT / Token Login
              </button>
              <button
                type="button"
                onClick={() => {
                  stopOAuthPolling();
                  setLoading(false);
                  setError(null);
                  setMode('OAUTH');
                }}
                className={`flex-1 rounded px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
                  mode === 'OAUTH'
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Deriv OAuth 2.0 Login
              </button>
            </div>
          )}

          {error && (
            <div className="mb-4 rounded border border-rose-500/40 bg-rose-950/40 px-3.5 py-2.5 text-xs text-rose-200 leading-relaxed">
              {error}
            </div>
          )}

          {mode === 'TOKEN' ? (
            <form onSubmit={handleTokenSubmit} className="space-y-4">
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label className="block text-xs font-medium text-slate-300">
                    {targetAccountToAttach
                      ? `Token for ${targetAccountToAttach}`
                      : 'Deriv Personal Access Token (PAT · trade scope)'}
                  </label>
                  <a
                    href="https://developers.deriv.com"
                    target="_blank"
                    rel="noreferrer"
                    className="text-[11px] font-medium text-amber-400 hover:underline whitespace-nowrap"
                  >
                    developers.deriv.com →
                  </a>
                </div>
                <div className="relative">
                  <KeyRound className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
                  <input
                    type="password"
                    value={primaryToken}
                    onChange={(e) => setPrimaryToken(e.target.value)}
                    placeholder="Paste PAT token from developers.deriv.com"
                    className="w-full rounded border border-slate-700 bg-[#0A0E17] py-2 pl-9 pr-3 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-amber-500 focus:outline-none"
                  />
                </div>
              </div>

              {!targetAccountToAttach && (
                <>
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-slate-300">
                      Deriv App ID (from developers.deriv.com PAT app)
                    </label>
                    <input
                      type="text"
                      value={appIdInput}
                      onChange={(e) => setAppIdInput(e.target.value)}
                      placeholder="e.g. your alphanumeric App ID from developers.deriv.com"
                      className="w-full rounded border border-slate-700 bg-[#0A0E17] px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-amber-500 focus:outline-none"
                    />
                    {(appIdInput.trim() === '' || appIdInput.trim() === '1089') && (
                      <p className="mt-1.5 text-[11px] text-amber-300/90">
                        1089 is Deriv&apos;s old public test ID. A token made on developers.deriv.com usually needs the
                        App ID shown beside it there; if sign-in is rejected, paste that App ID here.
                      </p>
                    )}
                  </div>
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-slate-300">
                      Secondary Token (Optional)
                    </label>
                    <input
                      type="password"
                      value={secondaryToken}
                      onChange={(e) => setSecondaryToken(e.target.value)}
                      placeholder="Optional second token"
                      className="w-full rounded border border-slate-700 bg-[#0A0E17] px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-amber-500 focus:outline-none"
                    />
                  </div>
                </>
              )}

              <p className="text-xs leading-relaxed text-slate-400">
                Uses Deriv’s Options REST + OTP WebSocket API (<span className="font-mono text-slate-300">api.derivws.com</span>) to load all linked Real and Demo accounts automatically. Tokens stay in server memory only.
              </p>

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={handleClose}
                  className="rounded border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 whitespace-nowrap"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={loading}
                  className="rounded bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50 whitespace-nowrap"
                >
                  {loading ? 'Authorizing...' : 'Authorize Account'}
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-4">
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label className="block text-xs font-medium text-slate-300">
                    Deriv OAuth App ID / Client ID (developers.deriv.com)
                  </label>
                  <a
                    href="https://developers.deriv.com"
                    target="_blank"
                    rel="noreferrer"
                    className="text-[11px] font-medium text-amber-400 hover:underline whitespace-nowrap"
                  >
                    Manage Apps →
                  </a>
                </div>
                <input
                  type="text"
                  value={appIdInput}
                  onChange={(e) => setAppIdInput(e.target.value)}
                  placeholder="Paste your developers.deriv.com App ID / Client ID"
                  className="w-full rounded border border-slate-700 bg-[#0A0E17] px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-amber-500 focus:outline-none"
                />
                <p className="mt-1.5 text-[11px] text-slate-400">
                  Uses OAuth 2.0 + PKCE (<span className="font-mono text-slate-300">auth.deriv.com</span>) with <span className="font-mono text-slate-300">trade</span> scope. Enable the <span className="font-mono text-slate-300">trade</span> scope on your OAuth app in developers.deriv.com.
                </p>
              </div>

              <div className="rounded border border-slate-800 bg-[#0A0E17] p-3 text-xs text-slate-400 space-y-1.5">
                <div className="font-medium text-slate-200">Redirect URI for developers.deriv.com App Registration</div>
                <div className="break-all font-mono text-[11px] text-amber-300">{oauthRedirectUri}</div>
                <p className="pt-1">
                  Add this exact callback URL in your OAuth App settings on developers.deriv.com. OAuth automatically authorizes all linked Real and Demo accounts.
                </p>
              </div>

              {loading && oauthSlow && (
                <div className="rounded border border-amber-500/40 bg-amber-950/30 p-3 text-[11px] leading-relaxed text-amber-100">
                  Still waiting for Deriv. Check the Deriv sign-in window: if it shows an error, the Redirect URI
                  above is not registered for this App ID, or the App ID is wrong. If you closed it, press Cancel
                  and use Token Login instead, which does not need a Redirect URI.
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={handleClose}
                  className="rounded border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 whitespace-nowrap"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleOAuthLogin}
                  disabled={loading}
                  className="inline-flex items-center gap-2 rounded bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50 whitespace-nowrap"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  {loading ? 'Waiting for Deriv...' : 'Sign In via Deriv OAuth'}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
