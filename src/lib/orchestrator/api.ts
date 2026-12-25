import { OAuth2Client } from 'google-auth-library';
import { NextResponse } from 'next/server';
import { requireAdminIdentity } from '@/lib/admin-auth';
import { BusyError, NotFoundError } from './engine';
import { ConfigError, emulatorUrl } from './runtime';
import { SpecError } from './spec';
import { errorText, ProviderError } from './types';

type Handler = (actor: string) => Promise<unknown>;

function statusOf(error: unknown): number {
  if (error instanceof SpecError || error instanceof ProviderError || error instanceof SyntaxError) return 400;
  if (error instanceof NotFoundError) return 404;
  if (error instanceof BusyError) return 409;
  if (error instanceof ConfigError) return 503;
  return 502;
}

/** Każda trasa orkiestratora, także odczyt, wymaga administratora: inwentarz ujawnia adresy i zasoby. */
export async function adminRoute(request: Request, handler: Handler, successStatus = 200): Promise<NextResponse> {
  try {
    let actor = 'emulator@localhost';
    if (!emulatorUrl()) {
      const auth = await requireAdminIdentity(request);
      if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
      actor = auth.email;
    }
    return NextResponse.json(await handler(actor), { status: successStatus });
  } catch (error) {
    return NextResponse.json({ error: errorText(error) }, { status: statusOf(error) });
  }
}

const oauth = new OAuth2Client();

/** Cloud Scheduler: token OIDC konta OSA_SCHEDULER_SERVICE_ACCOUNT z audience OSA_SCHEDULER_AUDIENCE. */
export async function schedulerRoute(request: Request, handler: Handler): Promise<NextResponse> {
  const account = process.env.OSA_SCHEDULER_SERVICE_ACCOUNT?.trim().toLowerCase();
  const audience = process.env.OSA_SCHEDULER_AUDIENCE?.trim();
  if (!account || !audience) return NextResponse.json({ error: 'Brak OSA_SCHEDULER_SERVICE_ACCOUNT lub OSA_SCHEDULER_AUDIENCE.' }, { status: 503 });
  const token = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!token) return NextResponse.json({ error: 'Brak tokenu.' }, { status: 401 });
  try {
    const payload = (await oauth.verifyIdToken({ idToken: token, audience })).getPayload();
    if (payload?.email_verified !== true || payload.email?.toLowerCase() !== account) return NextResponse.json({ error: 'Niedozwolone konto.' }, { status: 403 });
  } catch {
    return NextResponse.json({ error: 'Nieprawidłowy token.' }, { status: 401 });
  }
  try {
    return NextResponse.json(await handler(account));
  } catch (error) {
    return NextResponse.json({ error: errorText(error) }, { status: statusOf(error) });
  }
}
