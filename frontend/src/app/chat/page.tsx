'use client';

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import ReactMarkdown from 'react-markdown';
import { api, getToken, getUser, clearToken } from '@/lib/api';

interface Doc {
  id: string;
  filename: string;
  version: number;
  status: 'processing' | 'ready' | 'failed';
  chunk_count: number;
  page_count: number;
}

interface Citation {
  documentId: string;
  filename: string;
  pageNumber: number;
  excerpt: string;
  similarity: number;
}

interface Message {
  role: 'user' | 'assistant';
  content: string;
  citations?: Citation[];
  streaming?: boolean;
}

export default function ChatPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [docs, setDocs] = useState<Doc[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const fileRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!getToken()) {
      router.replace('/auth/login');
      return;
    }
    setEmail(getUser()?.email ?? '');
    loadDocs();
    api
      .getMessages()
      .then((rows: any[]) =>
        setMessages(rows.map((r) => ({ role: r.role, content: r.content, citations: r.citations })))
      )
      .catch(() => {});
  }, [router]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  useEffect(() => {
    if (!docs.some((d) => d.status === 'processing')) return;
    const t = setTimeout(loadDocs, 3000);
    return () => clearTimeout(t);
  }, [docs]);

  async function loadDocs() {
    try {
      const rows: Doc[] = await api.getDocuments();
      setDocs(rows);
      setSelected((prev) => new Set([...prev].filter((id) => rows.some((r) => r.id === id))));
    } catch {}
  }

  async function onUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    setUploadError('');
    try {
      await api.uploadDocument(file);
      await loadDocs();
    } catch (err: any) {
      setUploadError(err.message || 'Upload failed');
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function onDelete(id: string) {
    if (!confirm('Permanently delete this document and everything extracted from it?')) return;
    await api.deleteDocument(id);
    await loadDocs();
  }

  function patchLast(fn: (m: Message) => Message) {
    setMessages((prev) => [...prev.slice(0, -1), fn(prev[prev.length - 1])]);
  }

  async function send() {
    const text = input.trim();
    if (!text || sending) return;
    setMessages((prev) => [...prev, { role: 'user', content: text }, { role: 'assistant', content: '', streaming: true }]);
    setInput('');
    setSending(true);
    try {
      const res = await api.sendMessage(text, [...selected]);
      if (!res.ok || !res.body) throw new Error((await res.json().catch(() => null))?.error || 'Request failed');
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          let ev: any;
          try {
            ev = JSON.parse(line.slice(6));
          } catch {
            continue;
          }
          if (ev.type === 'delta') patchLast((m) => ({ ...m, content: m.content + ev.text }));
          else if (ev.type === 'sources') patchLast((m) => ({ ...m, citations: ev.sources }));
          else if (ev.type === 'error') patchLast((m) => ({ ...m, content: `Error: ${ev.message}`, streaming: false }));
          else if (ev.type === 'done') patchLast((m) => ({ ...m, streaming: false }));
        }
      }
    } catch (err: any) {
      patchLast((m) => ({ ...m, content: `Error: ${err.message}`, streaming: false }));
    } finally {
      setSending(false);
    }
  }

  async function clearChat() {
    if (!confirm('Delete this entire conversation?')) return;
    await api.clearMessages();
    setMessages([]);
  }

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }

  const ready = docs.filter((d) => d.status === 'ready');

  return (
    <div className="flex h-screen overflow-hidden bg-gray-50">
      <aside className="w-72 flex-shrink-0 bg-white border-r border-gray-200 flex flex-col">
        <div className="p-4 border-b border-gray-100">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-sm">DocChat</span>
            <button
              onClick={() => {
                clearToken();
                router.replace('/auth/login');
              }}
              className="text-xs text-gray-400 hover:text-gray-600"
            >
              Sign out
            </button>
          </div>
          <div className="text-xs text-gray-400 truncate mt-1">{email}</div>
        </div>

        <div className="flex-1 overflow-y-auto p-3">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Documents</span>
            <button
              onClick={() => fileRef.current?.click()}
              disabled={uploading}
              className="text-xs text-blue-600 hover:text-blue-700 font-medium disabled:opacity-50"
            >
              {uploading ? 'Uploading…' : '+ Upload PDF'}
            </button>
          </div>
          <input ref={fileRef} type="file" accept=".pdf,.txt,.md,.docx" className="hidden" onChange={onUpload} />
          {uploadError && <p className="text-xs text-red-500 mb-2">{uploadError}</p>}
          <p className="text-xs text-gray-400 mb-2">
            {selected.size === 0 ? 'Searching all documents. Tick some to narrow it.' : `Searching ${selected.size} selected`}
          </p>
          {docs.length === 0 && <p className="text-xs text-gray-400 text-center py-6">Upload a PDF to get started</p>}

          <div className="space-y-1">
            {docs.map((d) => (
              <div
                key={d.id}
                onClick={() => d.status === 'ready' && toggle(d.id)}
                className={`rounded-lg p-2 group border ${
                  selected.has(d.id) ? 'bg-blue-50 border-blue-200' : 'border-transparent hover:bg-gray-50'
                } ${d.status === 'ready' ? 'cursor-pointer' : 'opacity-70'}`}
              >
                <div className="flex items-start gap-2">
                  <div className="flex-1 min-w-0">
                    <div className="text-xs font-medium text-gray-800 truncate">{d.filename}</div>
                    <div className="text-xs text-gray-400">
                      {d.status === 'processing' && 'Processing…'}
                      {d.status === 'ready' && `v${d.version} · ${d.page_count} pages`}
                      {d.status === 'failed' && <span className="text-red-500">Failed to process (is it a scanned PDF?)</span>}
                    </div>
                  </div>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      onDelete(d.id);
                    }}
                    className="opacity-0 group-hover:opacity-100 text-gray-300 hover:text-red-500 text-sm"
                    title="Delete permanently"
                  >
                    ×
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      </aside>

      <main className="flex-1 flex flex-col min-w-0">
        <div className="bg-white border-b border-gray-200 px-6 py-3 flex items-center justify-between">
          <div className="text-sm text-gray-500">{ready.length} document{ready.length === 1 ? '' : 's'} ready</div>
          {messages.length > 0 && (
            <button onClick={clearChat} className="text-xs text-gray-400 hover:text-red-500">
              Clear conversation
            </button>
          )}
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
          {messages.length === 0 && (
            <div className="text-center text-sm text-gray-400 mt-16">
              {ready.length === 0 ? 'Upload a PDF, then ask it a question.' : 'Ask a question about your documents.'}
            </div>
          )}
          {messages.map((m, i) => (
            <div key={i} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div
                className={`max-w-2xl text-sm ${
                  m.role === 'user'
                    ? 'bg-blue-600 text-white rounded-2xl rounded-tr-sm px-4 py-2.5'
                    : 'bg-white border border-gray-200 rounded-2xl rounded-tl-sm px-4 py-3 shadow-sm'
                }`}
              >
                {m.role === 'user' ? (
                  <p className="whitespace-pre-wrap">{m.content}</p>
                ) : (
                  <>
                    {m.content ? (
                      <ReactMarkdown>{m.content}</ReactMarkdown>
                    ) : m.streaming ? (
                      <span className="text-gray-400">Thinking…</span>
                    ) : null}
                    {m.citations && m.citations.length > 0 && (
                      <div className="mt-3 pt-2 border-t border-gray-100">
                        <button
                          onClick={() =>
                            setOpen((prev) => {
                              const next = new Set(prev);
                              next.has(i) ? next.delete(i) : next.add(i);
                              return next;
                            })
                          }
                          className="text-xs text-gray-500 hover:text-gray-700"
                        >
                          {open.has(i) ? '▾' : '▸'} {m.citations.length} source{m.citations.length === 1 ? '' : 's'}
                        </button>
                        {open.has(i) && (
                          <div className="mt-2 space-y-2">
                            {m.citations.map((c, j) => (
                              <div key={j} className="text-xs bg-gray-50 rounded-lg p-2.5 border border-gray-100">
                                <div className="flex justify-between mb-1">
                                  <span className="font-medium text-gray-700 truncate">{c.filename}</span>
                                  <span className="text-gray-400 ml-2 flex-shrink-0">p.{c.pageNumber}</span>
                                </div>
                                <p className="text-gray-500 leading-relaxed">{c.excerpt}</p>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          ))}
          <div ref={endRef} />
        </div>

        <div className="bg-white border-t border-gray-200 p-4">
          <div className="flex gap-2 max-w-4xl mx-auto">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
              placeholder="Ask about your documents… (Enter to send)"
              rows={1}
              disabled={sending}
              className="flex-1 border border-gray-300 rounded-xl px-4 py-2.5 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50"
            />
            <button
              onClick={send}
              disabled={!input.trim() || sending}
              className="bg-blue-600 text-white rounded-xl px-4 py-2.5 text-sm font-medium hover:bg-blue-700 disabled:opacity-40"
            >
              Send
            </button>
          </div>
        </div>
      </main>
    </div>
  );
}
