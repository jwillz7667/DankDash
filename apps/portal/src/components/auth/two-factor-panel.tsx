'use client';

/**
 * Two-factor enrollment (C-5). Three steps, all server-mediated:
 *
 *   1. **Confirm password.** `POST /api/portal/mfa/setup` re-authenticates
 *      with the current password; the API generates the TOTP secret
 *      server-side and returns an `otpauth://` URL plus the base32 key.
 *   2. **Scan.** The URL is rendered as a QR code in the browser (the
 *      `qrcode` library, SVG output shown as an image, so the secret never
 *      goes to a third-party QR service), with the key for manual entry.
 *   3. **Confirm code.** `POST /api/portal/mfa/confirm` activates the
 *      secret; the route handler swaps the new `amr: ['pwd','otp']`
 *      session into the cookie server-side. The panel then navigates to
 *      the dashboard.
 *
 * No `useSession`: the session update happens on the server, so the panel
 * needs no `SessionProvider`.
 */
import { useRouter } from 'next/navigation';
import { signOut } from 'next-auth/react';
import { toString as renderQrSvg } from 'qrcode';
import { useEffect, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { createLogger } from '../../lib/log.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Label } from '../ui/label.js';

export interface TwoFactorPanelProps {
  readonly email: string;
}

const MfaCodeSchema = z
  .string()
  .regex(/^\d{6}$/u, 'Enter the 6-digit code from your authenticator.');

const SetupResponseSchema = z.object({
  otpauthUrl: z.string().startsWith('otpauth://'),
  secretBase32: z.string().min(16),
  expiresAt: z.string(),
});

const ErrorEnvelopeSchema = z.object({
  error: z.object({ code: z.string(), message: z.string().optional() }),
});

type Enrollment = z.infer<typeof SetupResponseSchema>;

type Step =
  | { readonly kind: 'password' }
  | { readonly kind: 'scan'; readonly enrollment: Enrollment };

const log = createLogger('two-factor-panel');

async function postJson(path: string, body: unknown): Promise<Response> {
  return fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
}

async function errorCode(response: Response): Promise<string> {
  try {
    const parsed = ErrorEnvelopeSchema.safeParse(await response.json());
    return parsed.success ? parsed.data.error.code : `HTTP_${String(response.status)}`;
  } catch (error) {
    log.warn('two-factor error response was not JSON', { status: response.status, error });
    return `HTTP_${String(response.status)}`;
  }
}

function setupErrorMessage(code: string): string {
  switch (code) {
    case 'CURRENT_PASSWORD_INVALID':
      return 'That password didn’t match. Try again.';
    case 'MFA_ALREADY_ENROLLED':
      return 'Two-factor is already on for this account. Sign out and sign in with your code.';
    case 'RATE_LIMIT_EXCEEDED':
      return 'Too many attempts. Wait a few minutes and try again.';
    case 'UNAUTHENTICATED':
      return 'Your session ended. Sign in again to continue.';
    default:
      return 'We couldn’t start enrollment. Please try again.';
  }
}

function confirmErrorMessage(code: string): string {
  switch (code) {
    case 'MFA_ENROLLMENT_NOT_STARTED':
      return 'This setup key expired. Confirm your password to get a new one.';
    case 'RATE_LIMIT_EXCEEDED':
      return 'Too many attempts. Wait a few minutes and try again.';
    case 'SESSION_UPDATE_FAILED':
      return 'Two-factor is on. Please sign in again with your authenticator code.';
    case 'UNAUTHENTICATED':
      return 'Your session ended. Sign in again to continue.';
    default:
      return 'That code didn’t match. Check your authenticator and try again.';
  }
}

/** "JBSWY3DPEHPK3PXP" → "JBSW Y3DP EHPK 3PXP" for manual entry. */
export function formatSetupKey(secret: string): string {
  return secret.replace(/=+$/u, '').replace(/(.{4})(?=.)/gu, '$1 ');
}

function QrCode({ value }: { readonly value: string }): ReactNode {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    renderQrSvg(value, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }).then(
      (svg) => {
        if (active) setSrc(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
      },
      (error: unknown) => {
        log.error('QR code rendering failed', { error });
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [value]);

  if (failed) {
    return (
      <p className="text-sm text-muted">
        The QR code couldn’t be drawn. Enter the setup key below instead.
      </p>
    );
  }
  if (src === null) {
    return (
      <div className="h-48 w-48 animate-pulse rounded-xl bg-surface-muted" aria-hidden="true" />
    );
  }
  return (
    <img
      src={src}
      alt="QR code for your authenticator app"
      width={192}
      height={192}
      className="h-48 w-48 rounded-xl border border-outline bg-white p-2"
    />
  );
}

export function TwoFactorPanel({ email }: TwoFactorPanelProps): ReactNode {
  const router = useRouter();
  const [step, setStep] = useState<Step>({ kind: 'password' });
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const startEnrollment = async (): Promise<void> => {
    setError(null);
    if (password.length === 0) {
      setError('Enter your current password.');
      return;
    }
    setPending(true);
    try {
      const response = await postJson('/api/portal/mfa/setup', { currentPassword: password });
      if (!response.ok) {
        setError(setupErrorMessage(await errorCode(response)));
        return;
      }
      const parsed = SetupResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        log.error('MFA setup response was malformed');
        setError(setupErrorMessage('MALFORMED'));
        return;
      }
      setPassword('');
      setStep({ kind: 'scan', enrollment: parsed.data });
    } catch (err) {
      log.error('MFA setup request failed', { error: err });
      setError(setupErrorMessage('NETWORK'));
    } finally {
      setPending(false);
    }
  };

  const confirmEnrollment = async (): Promise<void> => {
    setError(null);
    const parsed = MfaCodeSchema.safeParse(code);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Invalid code.');
      return;
    }
    setPending(true);
    try {
      const response = await postJson('/api/portal/mfa/confirm', { code: parsed.data });
      if (!response.ok) {
        const failure = await errorCode(response);
        if (failure === 'MFA_ENROLLMENT_NOT_STARTED') {
          setStep({ kind: 'password' });
          setCode('');
        }
        setError(confirmErrorMessage(failure));
        return;
      }
      setInfo('Two-factor is on. Redirecting…');
      router.replace('/dashboard');
      router.refresh();
    } catch (err) {
      log.error('MFA confirm request failed', { error: err });
      setError(confirmErrorMessage('NETWORK'));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="space-y-6">
      {step.kind === 'password' ? (
        <form
          onSubmit={(event): void => {
            event.preventDefault();
            void startEnrollment();
          }}
          noValidate
          className="space-y-3"
        >
          <p className="text-sm text-secondary">
            Confirm your password to generate a setup key for your authenticator app (1Password,
            Authy, or Google Authenticator).
          </p>
          <div className="space-y-1.5">
            <Label htmlFor="currentPassword">Current password</Label>
            <Input
              id="currentPassword"
              name="currentPassword"
              type="password"
              autoComplete="current-password"
              autoFocus
              required
              value={password}
              onChange={(event): void => {
                setPassword(event.target.value);
              }}
            />
          </div>
          <Button type="submit" size="lg" className="w-full" disabled={pending}>
            {pending ? 'Checking…' : 'Continue'}
          </Button>
        </form>
      ) : (
        <form
          onSubmit={(event): void => {
            event.preventDefault();
            void confirmEnrollment();
          }}
          noValidate
          className="space-y-4"
        >
          <ol className="space-y-2.5 text-sm text-secondary">
            <li>1. Scan this QR code with your authenticator app.</li>
            <li>2. Enter the 6-digit code it shows to finish.</li>
          </ol>
          <div className="flex justify-center">
            <QrCode value={step.enrollment.otpauthUrl} />
          </div>
          <div className="space-y-1 text-center">
            <p className="text-xs text-muted">Can’t scan? Enter this key manually:</p>
            <code
              data-testid="mfa-setup-key"
              className="block select-all break-all font-mono text-sm font-semibold tracking-wider text-foreground"
            >
              {formatSetupKey(step.enrollment.secretBase32)}
            </code>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="mfaCode">6-digit code</Label>
            <Input
              id="mfaCode"
              name="mfaCode"
              type="text"
              inputMode="numeric"
              pattern="[0-9]{6}"
              maxLength={6}
              autoComplete="one-time-code"
              autoFocus
              required
              className="text-center font-tabular text-lg tracking-[0.4em]"
              value={code}
              onChange={(event): void => {
                setCode(event.target.value.replace(/\D/gu, ''));
              }}
            />
          </div>
          <Button type="submit" size="lg" className="w-full" disabled={pending}>
            {pending ? 'Verifying…' : 'Verify and finish'}
          </Button>
        </form>
      )}
      {error !== null && (
        <p
          role="alert"
          className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger"
        >
          {error}
        </p>
      )}
      {info !== null && (
        <p className="rounded-lg border border-moss-200 bg-moss-50 px-3 py-2 text-sm text-moss-800">
          {info}
        </p>
      )}
      <div className="flex items-center justify-between border-t border-outline-subtle pt-4 text-xs text-muted">
        <span>
          Signed in as <span className="font-medium text-secondary">{email}</span>
        </span>
        <button
          type="button"
          className="font-medium text-moss-700 hover:text-moss-800"
          onClick={(): void => {
            void signOut({ redirectTo: '/login' });
          }}
        >
          Sign out
        </button>
      </div>
    </div>
  );
}
