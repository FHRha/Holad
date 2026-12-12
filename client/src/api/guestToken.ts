const GUEST_TOKEN_KEY = 'holad_guest_token';

let guestTokenMemory: string | null = null;

export function getGuestToken(): string | null {
  if (guestTokenMemory) {
    return guestTokenMemory;
  }
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    const stored = window.sessionStorage.getItem(GUEST_TOKEN_KEY);
    if (stored) {
      guestTokenMemory = stored;
      return stored;
    }
  } catch {
    // Ignore sessionStorage access errors
  }
  return null;
}

export function setGuestToken(token: string | null): void {
  guestTokenMemory = token;
  if (typeof window === 'undefined') {
    return;
  }
  try {
    if (token) {
      window.sessionStorage.setItem(GUEST_TOKEN_KEY, token);
    } else {
      window.sessionStorage.removeItem(GUEST_TOKEN_KEY);
    }
  } catch {
    // Ignore sessionStorage access errors
  }
}

export function clearGuestToken(): void {
  setGuestToken(null);
}
