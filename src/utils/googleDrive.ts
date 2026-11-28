import { initializeApp, getApps } from 'firebase/app';
import { getAuth, signInWithPopup, GoogleAuthProvider, onAuthStateChanged, User } from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApps()[0];
const auth = getAuth(app);

const provider = new GoogleAuthProvider();
provider.addScope('https://www.googleapis.com/auth/drive.file');

let cachedAccessToken: string | null = null;
let isSigningIn = false;

export const initDriveAuth = (
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthFailure?: () => void
) => {
  return onAuthStateChanged(auth, async (user: User | null) => {
    if (user) {
      if (cachedAccessToken) {
        if (onAuthSuccess) onAuthSuccess(user, cachedAccessToken);
      } else if (!isSigningIn) {
        if (onAuthFailure) onAuthFailure();
      }
    } else {
      cachedAccessToken = null;
      if (onAuthFailure) onAuthFailure();
    }
  });
};

export const signInWithGoogleDrive = async (): Promise<{ user: User; accessToken: string }> => {
  isSigningIn = true;
  try {
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Failed to get Google OAuth access token');
    }
    cachedAccessToken = credential.accessToken;
    return { user: result.user, accessToken: cachedAccessToken! };
  } finally {
    isSigningIn = false;
  }
};

export const getDriveAccessToken = async (): Promise<string | null> => {
  return cachedAccessToken;
};

export async function fetchFullBuildTranscript(
  logs?: Array<{ agentId: number; agentName: string; phase: string; timestamp: number; message: string; tone: string }>
): Promise<string> {
  let baseTranscript = '';
  try {
    const resp = await fetch('/api/build-chat-transcript');
    if (resp.ok) {
      const data = await resp.json() as { transcript?: string };
      baseTranscript = data.transcript || '';
    }
  } catch {
    // fallback if API unreachable
  }

  if (!baseTranscript) {
    baseTranscript = `# DERIV 40-AGENT QUANT SYNDICATE & EXECUTION TERMINAL
## Complete System Build & Development Chat History (Start to End)
**Target File Name:** Deriv syndicate chat
**User:** mkangara02@gmail.com
**Platform:** Google AI Studio Build

### Development Summary
Complete record of prompts, architectural milestones, risk parameters, multi-market scaling, and self-learning mechanics.
`;
  }

  if (logs && logs.length > 0) {
    const runtimeLogSection = [
      '\n\n---',
      '### ACTIVE RUNTIME 40-AGENT WAR ROOM FLOOR TRANSCRIPTS & LIVE TRADES',
      `Snapshot captured at: ${new Date().toISOString()}`,
      '---\n',
      ...logs.map(
        (l) =>
          `[${new Date(l.timestamp).toISOString().slice(11, 19)} UTC] Agent ${l.agentId} (${l.agentName}) [${l.phase}/${l.tone}]: ${l.message}`
      ),
    ].join('\n');
    return baseTranscript + runtimeLogSection;
  }

  return baseTranscript;
}

export async function saveChatToGoogleDrive(
  logs?: Array<{ agentId: number; agentName: string; phase: string; timestamp: number; message: string; tone: string }>
): Promise<{ fileId: string; name: string }> {
  let token = await getDriveAccessToken();
  if (!token) {
    const res = await signInWithGoogleDrive();
    token = res.accessToken;
  }

  const transcript = await fetchFullBuildTranscript(logs);

  const metadata = {
    name: 'Deriv syndicate chat',
    mimeType: 'text/markdown',
  };

  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('file', new Blob([transcript], { type: 'text/markdown' }));

  // Search existing file first to update in place or create new
  try {
    const searchRes = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent("name='Deriv syndicate chat' and trashed=false")}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    const searchJson = (await searchRes.json()) as { files?: Array<{ id: string }> };
    const existingFile = searchJson.files?.[0];

    if (existingFile) {
      const updateRes = await fetch(
        `https://www.googleapis.com/upload/drive/v3/files/${existingFile.id}?uploadType=multipart`,
        {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${token}` },
          body: form,
        }
      );
      if (updateRes.ok) {
        const data = (await updateRes.json()) as { id: string; name: string };
        return { fileId: data.id, name: data.name };
      }
    }
  } catch {
    // fall back to create
  }

  const resp = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
    },
    body: form,
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Google Drive export error (${resp.status}): ${errText}`);
  }

  const data = (await resp.json()) as { id: string; name: string };
  return { fileId: data.id, name: data.name };
}

export async function autoSaveChatToGoogleDrive(
  logs?: Array<{ agentId: number; agentName: string; phase: string; timestamp: number; message: string; tone: string }>
): Promise<{ fileId: string; name: string } | null> {
  const token = await getDriveAccessToken();
  if (!token) return null;

  try {
    const transcript = await fetchFullBuildTranscript(logs);
    const searchRes = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent("name='Deriv syndicate chat' and trashed=false")}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    const searchJson = (await searchRes.json()) as { files?: Array<{ id: string }> };
    const existingFile = searchJson.files?.[0];

    const metadata = {
      name: 'Deriv syndicate chat',
      mimeType: 'text/markdown',
    };

    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('file', new Blob([transcript], { type: 'text/markdown' }));

    if (existingFile) {
      const updateRes = await fetch(
        `https://www.googleapis.com/upload/drive/v3/files/${existingFile.id}?uploadType=multipart`,
        {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${token}` },
          body: form,
        }
      );
      if (updateRes.ok) {
        const data = (await updateRes.json()) as { id: string; name: string };
        return { fileId: data.id, name: data.name };
      }
    }

    const createRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    if (!createRes.ok) return null;
    const data = (await createRes.json()) as { id: string; name: string };
    return { fileId: data.id, name: data.name };
  } catch {
    return null;
  }
}
