import React, { useEffect, useRef, useState } from 'react';
import * as api from '../api';
import { getSupabaseClient } from '../supabase';

interface AuthGateProps {
  onAuthenticated: () => void | Promise<void>;
}

type Mode = 'login' | 'signup' | 'phone';

export const AuthGate: React.FC<AuthGateProps> = ({ onAuthenticated }) => {
  const [mode, setMode] = useState<Mode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [age, setAge] = useState('');
  const [university, setUniversity] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Supabase Auth (Google + phone one-time code)
  const [authConfig, setAuthConfig] = useState<api.AuthConfig | null>(null);
  const [googleBusy, setGoogleBusy] = useState(false);
  const [phone, setPhone] = useState('');
  const [otpSent, setOtpSent] = useState(false);
  const [otp, setOtp] = useState('');

  // First-time social / phone users must complete a profile before the account is created.
  const [pendingToken, setPendingToken] = useState<string | null>(null);
  const [pendingLabel, setPendingLabel] = useState<string>('');
  const [pendingName, setPendingName] = useState('');
  const handledCallback = useRef(false);

  const finishSupabaseLogin = async (
    accessToken: string,
    profile?: { displayName?: string; age?: number; university?: string },
    cfg?: api.AuthConfig,
  ) => {
    const activeConfig = cfg ?? authConfig;
    const result = await api.signInWithSupabase(accessToken, profile);
    if ('needsProfile' in result) {
      setPendingToken(accessToken);
      setPendingLabel(result.email || result.phone || '');
      if (result.suggestedName) setDisplayName(result.suggestedName);
      if (result.email) setEmail(result.email);
      return;
    }
    // The server session cookie is set. Drop the browser Supabase session so it is not left behind.
    if (activeConfig?.supabaseUrl && activeConfig.supabaseAnonKey) {
      void getSupabaseClient(activeConfig.supabaseUrl, activeConfig.supabaseAnonKey).auth.signOut({ scope: 'local' }).catch(() => undefined);
    }
    await onAuthenticated();
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const cfg = await api.fetchAuthConfig().catch(() => null);
      if (cancelled || !cfg?.enabled || !cfg.supabaseUrl || !cfg.supabaseAnonKey) return;
      setAuthConfig(cfg);

      // Returning from Google OAuth: supabase-js exchanges the ?code= parameter automatically.
      if (handledCallback.current) return;
      // Supabase may return the result in the query string or in the URL hash.
      const queryParams = new URLSearchParams(window.location.search);
      const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
      const callbackParams = queryParams.has('code') || queryParams.has('error') || hashParams.get('type') === 'pkce' || hashParams.has('access_token') || hashParams.has('error');
      if (!callbackParams) return;
      handledCallback.current = true;

      const supabase = getSupabaseClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
      const { data, error: sessionError } = await supabase.auth.getSession();
      if (cancelled) return;
      window.history.replaceState({}, document.title, window.location.pathname);

      if (sessionError || !data.session) {
        const description = queryParams.get('error_description') || hashParams.get('error_description');
        setError(description || 'Google sign in could not be completed. Please try again.');
        return;
      }
      setBusy(true);
      try {
        await finishSupabaseLogin(data.session.access_token, undefined, cfg);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Sign in failed. Please try again.');
      } finally {
        if (!cancelled) setBusy(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (mode === 'login') {
        await api.loginUser(email.trim(), password);
      } else {
        await api.signUpUser({
          email: email.trim(),
          password,
          displayName: displayName.trim(),
          age: Number(age),
          university: university.trim() || undefined
        });
      }
      await onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const handleGoogle = async () => {
    if (!authConfig?.supabaseUrl || !authConfig.supabaseAnonKey) return;
    setError(null);
    setGoogleBusy(true);
    try {
      const supabase = getSupabaseClient(authConfig.supabaseUrl, authConfig.supabaseAnonKey);
      const { error: oauthError } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: `${window.location.origin}/` },
      });
      if (oauthError) throw oauthError;
      // The browser redirects to Google; the callback is handled on return.
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Google sign in failed.');
      setGoogleBusy(false);
    }
  };

  const sendPhoneCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!authConfig?.supabaseUrl || !authConfig.supabaseAnonKey) return;
    const cleaned = phone.replace(/[^\d+]/g, '');
    if (!/^\+\d{8,15}$/.test(cleaned)) {
      setError('Enter your phone number with country code, for example +254712345678.');
      return;
    }
    setBusy(true);
    try {
      const supabase = getSupabaseClient(authConfig.supabaseUrl, authConfig.supabaseAnonKey);
      const { error: otpError } = await supabase.auth.signInWithOtp({ phone: cleaned });
      if (otpError) throw otpError;
      setPhone(cleaned);
      setOtpSent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send the code.');
    } finally {
      setBusy(false);
    }
  };

  const verifyPhoneCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!authConfig?.supabaseUrl || !authConfig.supabaseAnonKey) return;
    setBusy(true);
    try {
      const supabase = getSupabaseClient(authConfig.supabaseUrl, authConfig.supabaseAnonKey);
      const { data, error: verifyError } = await supabase.auth.verifyOtp({ phone, token: otp.trim(), type: 'sms' });
      if (verifyError) throw verifyError;
      if (!data.session) throw new Error('The code could not be verified. Please try again.');
      await finishSupabaseLogin(data.session.access_token);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed.');
    } finally {
      setBusy(false);
    }
  };

  const submitProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!pendingToken) return;
    setBusy(true);
    try {
      await finishSupabaseLogin(pendingToken, {
        displayName: displayName.trim(),
        age: Number(age),
        university: university.trim() || undefined,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create your account.');
    } finally {
      setBusy(false);
    }
  };

  const input =
    'w-full rounded-xl border border-[#3e133a] bg-[#140618] px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-[#db2777] focus:outline-none';

  const socialEnabled = Boolean(authConfig?.enabled && authConfig.supabaseUrl && authConfig.supabaseAnonKey);

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#070208] px-4 py-10 text-white">
      <div className="w-full max-w-md space-y-6">
        <div className="flex flex-col items-center space-y-2 text-center">
          <img src="/logo.svg" alt="TEKA" className="h-14 w-14" />
          <p className="font-serif text-3xl font-bold tracking-[0.3em]">TEKA</p>
          <p className="text-[11px] font-bold uppercase tracking-widest text-amber-300">
            Your vibe. Your people. Your choice.
          </p>
        </div>

        {pendingToken ? (
          <form onSubmit={submitProfile} className="space-y-3 rounded-2xl border border-[#3e133a] bg-[#0d0310] p-6 shadow-2xl">
            <h1 className="text-lg font-bold">Complete your profile</h1>
            <p className="text-xs text-slate-400">
              Signed in as <span className="text-slate-200">{pendingLabel || 'your account'}</span>. TEKA is for adults aged 18 and over.
            </p>
            <input className={input} placeholder="Display name" value={displayName} onChange={e => setDisplayName(e.target.value)} required maxLength={60} />
            <div className="grid grid-cols-2 gap-3">
              <input className={input} placeholder="Age (18+)" type="number" min={18} max={120} value={age} onChange={e => setAge(e.target.value)} required />
              <input className={input} placeholder="University (optional)" value={university} onChange={e => setUniversity(e.target.value)} maxLength={80} />
            </div>
            {error && <p role="alert" className="text-xs font-medium text-rose-400">{error}</p>}
            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-xl bg-gradient-to-r from-[#e11d6a] to-[#db2777] py-2.5 text-sm font-bold text-white shadow-lg hover:opacity-90 disabled:opacity-60 cursor-pointer"
            >
              {busy ? 'Please wait…' : 'Finish sign up'}
            </button>
          </form>
        ) : mode === 'phone' && socialEnabled ? (
          <form onSubmit={otpSent ? verifyPhoneCode : sendPhoneCode} className="space-y-3 rounded-2xl border border-[#3e133a] bg-[#0d0310] p-6 shadow-2xl">
            <h1 className="text-lg font-bold">Sign in with phone</h1>
            {!otpSent ? (
              <>
                <p className="text-xs text-slate-400">We will send a one-time code by SMS. Include your country code.</p>
                <input
                  className={input}
                  type="tel"
                  placeholder="+254712345678"
                  autoComplete="tel"
                  value={phone}
                  onChange={e => setPhone(e.target.value)}
                  required
                />
              </>
            ) : (
              <>
                <p className="text-xs text-slate-400">Enter the code sent to <span className="text-slate-200">{phone}</span>.</p>
                <input
                  className={input}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="6-digit code"
                  value={otp}
                  onChange={e => setOtp(e.target.value)}
                  required
                />
              </>
            )}
            {error && <p role="alert" className="text-xs font-medium text-rose-400">{error}</p>}
            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-xl bg-gradient-to-r from-[#e11d6a] to-[#db2777] py-2.5 text-sm font-bold text-white shadow-lg hover:opacity-90 disabled:opacity-60 cursor-pointer"
            >
              {busy ? 'Please wait…' : otpSent ? 'Verify code' : 'Send code'}
            </button>
            <button
              type="button"
              onClick={() => {
                setError(null);
                if (otpSent) {
                  setOtpSent(false);
                  setOtp('');
                } else {
                  setMode('login');
                }
              }}
              className="w-full text-center text-xs text-slate-400 hover:text-white cursor-pointer"
            >
              {otpSent ? 'Use a different number' : 'Back to email login'}
            </button>
          </form>
        ) : (
          <form onSubmit={submit} className="space-y-3 rounded-2xl border border-[#3e133a] bg-[#0d0310] p-6 shadow-2xl">
            <h1 className="text-lg font-bold">{mode === 'login' ? 'Log in' : 'Create your account'}</h1>

            {mode === 'signup' && (
              <>
                <input className={input} placeholder="Display name" value={displayName} onChange={e => setDisplayName(e.target.value)} required maxLength={60} />
                <div className="grid grid-cols-2 gap-3">
                  <input className={input} placeholder="Age (18+)" type="number" min={18} max={120} value={age} onChange={e => setAge(e.target.value)} required />
                  <input className={input} placeholder="University (optional)" value={university} onChange={e => setUniversity(e.target.value)} maxLength={80} />
                </div>
              </>
            )}

            <input className={input} type="email" placeholder="Email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} required />
            <input
              className={input}
              type="password"
              placeholder={mode === 'signup' ? 'Password (at least 10 characters)' : 'Password'}
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              value={password}
              onChange={e => setPassword(e.target.value)}
              required
              minLength={mode === 'signup' ? 10 : undefined}
            />

            {error && <p role="alert" className="text-xs font-medium text-rose-400">{error}</p>}

            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-xl bg-gradient-to-r from-[#e11d6a] to-[#db2777] py-2.5 text-sm font-bold text-white shadow-lg hover:opacity-90 disabled:opacity-60 cursor-pointer"
            >
              {busy ? 'Please wait…' : mode === 'login' ? 'Log in' : 'Create account'}
            </button>

            {socialEnabled && (
              <>
                <div className="flex items-center gap-3 pt-1 text-[11px] uppercase tracking-wider text-slate-500">
                  <span className="h-px flex-1 bg-[#3e133a]" />
                  or
                  <span className="h-px flex-1 bg-[#3e133a]" />
                </div>
                <button
                  type="button"
                  onClick={handleGoogle}
                  disabled={googleBusy || busy}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-[#3e133a] bg-white py-2.5 text-sm font-bold text-slate-800 hover:opacity-90 disabled:opacity-60 cursor-pointer"
                >
                  <svg viewBox="0 0 24 24" className="h-4 w-4" aria-hidden="true">
                    <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.76h3.56c2.08-1.92 3.28-4.74 3.28-8.09z" />
                    <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.56-2.76c-.99.66-2.25 1.06-3.72 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23z" />
                    <path fill="#FBBC05" d="M5.84 14.11A6.6 6.6 0 0 1 5.5 12c0-.73.13-1.44.34-2.11V7.05H2.18A11 11 0 0 0 1 12c0 1.77.42 3.45 1.18 4.95l3.66-2.84z" />
                    <path fill="#EA4335" d="M12 5.36c1.62 0 3.07.56 4.21 1.65l3.16-3.16C17.45 2.09 14.97 1 12 1A11 11 0 0 0 2.18 7.05l3.66 2.84C6.71 7.29 9.14 5.36 12 5.36z" />
                  </svg>
                  {googleBusy ? 'Redirecting…' : 'Continue with Google'}
                </button>
                <button
                  type="button"
                  onClick={() => { setMode('phone'); setError(null); }}
                  className="w-full rounded-xl border border-[#3e133a] bg-[#140618] py-2.5 text-sm font-semibold text-white hover:border-[#db2777] cursor-pointer"
                >
                  Continue with phone number
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => { setMode(mode === 'login' ? 'signup' : 'login'); setError(null); }}
              className="w-full text-center text-xs text-slate-400 hover:text-white cursor-pointer"
            >
              {mode === 'login' ? 'New to TEKA? Create an account' : 'Already a member? Log in'}
            </button>

            <p className="pt-1 text-center text-[11px] text-slate-500">
              TEKA is for adults aged 18 and over.
            </p>
          </form>
        )}
      </div>
    </div>
  );
};
