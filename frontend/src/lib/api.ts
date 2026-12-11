const BASE_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';

export function getToken(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem('token');
}

export function setToken(token: string) {
  localStorage.setItem('token', token);
}

export function clearToken() {
  localStorage.removeItem('token');
  localStorage.removeItem('user');
}

export function getUser() {
  if (typeof window === 'undefined') return null;
  const u = localStorage.getItem('user');
  return u ? JSON.parse(u) : null;
}

export function setUser(user: { id: string; email: string }) {
  localStorage.setItem('user', JSON.stringify(user));
}

async function apiFetch(path: string, options: RequestInit = {}) {
  const token = getToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>),
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(`${BASE_URL}${path}`, { ...options, headers });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

// Auth
export const api = {
  register: (email: string, password: string) =>
    apiFetch('/api/auth/register', { method: 'POST', body: JSON.stringify({ email, password }) }),

  login: (email: string, password: string) =>
    apiFetch('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),

  me: () => apiFetch('/api/auth/me'),

  // Documents
  getDocuments: () => apiFetch('/api/documents'),

  uploadDocument: (file: File) => {
    const token = getToken();
    const form = new FormData();
    form.append('file', file);
    return fetch(`${BASE_URL}/api/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    }).then(async (res) => {
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || `Upload failed`);
      }
      return res.json();
    });
  },

  getDocument: (id: string) => apiFetch(`/api/documents/${id}`),

  deleteDocument: (id: string) => apiFetch(`/api/documents/${id}`, { method: 'DELETE' }),

  // Chat
  getSessions: () => apiFetch('/api/chat/sessions'),

  createSession: (title?: string, documentIds?: string[]) =>
    apiFetch('/api/chat/sessions', {
      method: 'POST',
      body: JSON.stringify({ title, documentIds }),
    }),

  updateSession: (id: string, data: { title?: string; documentIds?: string[] }) =>
    apiFetch(`/api/chat/sessions/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),

  deleteSession: (id: string) =>
    apiFetch(`/api/chat/sessions/${id}`, { method: 'DELETE' }),

  getMessages: (sessionId: string) => apiFetch(`/api/chat/sessions/${sessionId}/messages`),

  // Returns a raw Response for SSE streaming
  sendMessage: (sessionId: string, content: string): Promise<Response> => {
    const token = getToken();
    return fetch(`${BASE_URL}/api/chat/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ content }),
    });
  },
};
