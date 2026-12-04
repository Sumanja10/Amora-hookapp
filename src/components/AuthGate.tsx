import React, { useState } from 'react';
import * as api from '../api';

interface AuthGateProps {
  onAuthenticated: () => void | Promise<void>;
}

export const AuthGate: React.FC<AuthGateProps> = ({ onAuthenticated }) => {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [age, setAge] = useState('');
  const [university, setUniversity] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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

  const input =
    'w-full rounded-xl border border-[#3e133a] bg-[#140618] px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-[#db2777] focus:outline-none';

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
      </div>
    </div>
  );
};