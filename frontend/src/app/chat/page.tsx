'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import ReactMarkdown from 'react-markdown';
import { api, getToken, getUser, clearToken } from '@/lib/api';

interface Document {
  id: string;
  name: string;
  status: 'processing' | 'ready' | 'error';
  file_size: number;
  page_count: number;
  chunk_count: number;
  error_message?: string;
  created_at: string;
}

interface Source {
  documentId: string;
  documentName: string;
  pageNumber: number;
  excerpt: string;
  similarity: number;
}

interface Message {
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  sources?: Source[];
  streaming?: boolean;
}

interface Session {
  id: string;
  title: string;
  document_ids: string[];
  updated_at: string;
}

export default function ChatPage() {
  const router = useRouter();
  const [user, setUser] = useState<{ id: string; email: string } | null>(null);

  const [documents, setDocuments] = useState<Document[]>([]);
  const [selectedDocIds, setSelectedDocIds] = useState<Set<string>>(new Set());
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');

  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeSession, setActiveSession] = useState<Session | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);

  const [expandedSources, setExpandedSources] = useState<Set<number>>(new Set());

  const fileInputRef = useRef<HTMLInputElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const pollRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    if (!getToken()) {
      router.replace('/auth/login');
      return;
    }
    setUser(getUser());
    loadDocuments();
    loadSessions();
  }, [router]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // Poll for processing documents
  useEffect(() => {
    const hasProcessing = documents.some((d) => d.status === 'processing');
    if (hasProcessing) {
      pollRef.current = setTimeout(() => loadDocuments(), 3000);
    }
    return () => {
      if (pollRef.current) clearTimeout(pollRef.current);
    };
  }, [documents]);

  async function loadDocuments() {
    try {
      const docs = await api.getDocuments();
      setDocuments(docs);
    } catch {}
  }

  async function loadSessions() {
    try {
      const s = await api.getSessions();
      setSessions(s);
    } catch {}
  }

  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.type !== 'application/pdf') {
      setUploadError('Only PDF files are supported');
      return;
    }

    setUploading(true);
    setUploadError('');
    try {
      const doc = await api.uploadDocument(file);
      setDocuments((prev) => {
        const filtered = prev.filter((d) => d.name !== doc.name);
        return [{ ...doc, file_size: file.size, page_count: 0, chunk_count: 0 }, ...filtered];
      });
    } catch (err: any) {
      setUploadError(err.message || 'Upload failed');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function handleDeleteDocument(id: string) {
    if (!confirm('Delete this document? This cannot be undone.')) return;
    await api.deleteDocument(id);
    setDocuments((prev) => prev.filter((d) => d.id !== id));
    setSelectedDocIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }

  function toggleDocSelection(id: string) {
    setSelectedDocIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function startNewSession() {
    const docIds = [...selectedDocIds];
    const session = await api.createSession(undefined, docIds);
    setSessions((prev) => [session, ...prev]);
    setActiveSession(session);
    setMessages([]);
  }

  async function openSession(session: Session) {
    setActiveSession(session);
    setExpandedSources(new Set());
    try {
      const msgs = await api.getMessages(session.id);
      setMessages(msgs);
    } catch {
      setMessages([]);
    }
  }

  async function handleDeleteSession(id: string, e: React.MouseEvent) {
    e.stopPropagation();
    await api.deleteSession(id);
    setSessions((prev) => prev.filter((s) => s.id !== id));
    if (activeSession?.id === id) {
      setActiveSession(null);
      setMessages([]);
    }
  }

  async function sendMessage() {
    if (!input.trim() || !activeSession || sending) return;

    const userMessage: Message = { role: 'user', content: input.trim() };
    const assistantMessage: Message = { role: 'assistant', content: '', streaming: true };
    setMessages((prev) => [...prev, userMessage, assistantMessage]);
    setInput('');
    setSending(true);

    try {
      const res = await api.sendMessage(activeSession.id, userMessage.content);
      if (!res.body) throw new Error('No response body');

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const raw = line.slice(6).trim();
          if (!raw) continue;

          try {
            const event = JSON.parse(raw);
            if (event.type === 'delta') {
              setMessages((prev) => {
                const updated = [...prev];
                const last = { ...updated[updated.length - 1] };
                last.content += event.text;
                updated[updated.length - 1] = last;
                return updated;
              });
            } else if (event.type === 'sources') {
              setMessages((prev) => {
                const updated = [...prev];
                const last = { ...updated[updated.length - 1] };
                last.sources = event.sources;
                last.streaming = false;
                updated[updated.length - 1] = last;
                return updated;
              });
            } else if (event.type === 'done') {
              setMessages((prev) => {
                const updated = [...prev];
                const last = { ...updated[updated.length - 1] };
                last.streaming = false;
                updated[updated.length - 1] = last;
                return updated;
              });
            } else if (event.type === 'error') {
              setMessages((prev) => {
                const updated = [...prev];
                const last = { ...updated[updated.length - 1] };
                last.content = `Error: ${event.message}`;
                last.streaming = false;
                updated[updated.length - 1] = last;
                return updated;
              });
            }
          } catch {}
        }
      }

      // Refresh session list to update title
      loadSessions();
    } catch (err: any) {
      setMessages((prev) => {
        const updated = [...prev];
        const last = { ...updated[updated.length - 1] };
        last.content = `Error: ${err.message || 'Failed to send message'}`;
        last.streaming = false;
        updated[updated.length - 1] = last;
        return updated;
      });
    } finally {
      setSending(false);
    }
  }

  function logout() {
    clearToken();
    router.replace('/auth/login');
  }

  function formatSize(bytes: number) {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  }

  const readyDocs = documents.filter((d) => d.status === 'ready');

  return (
    <div className="flex h-screen overflow-hidden bg-gray-50">
      {/* Left sidebar: documents */}
      <aside className="w-72 flex-shrink-0 bg-white border-r border-gray-200 flex flex-col">
        {/* Header */}
        <div className="p-4 border-b border-gray-100">
          <div className="flex items-center justify-between mb-3">
            <span className="font-semibold text-gray-900 text-sm">DocChat</span>
            <button
              onClick={logout}
              className="text-xs text-gray-400 hover:text-gray-600"
            >
              Sign out
            </button>
          </div>
          <div className="text-xs text-gray-400 truncate">{user?.email}</div>
        </div>

        {/* Documents */}
        <div className="flex-1 overflow-y-auto p-3">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">
              Documents
            </span>
            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading}
              className="text-xs text-blue-600 hover:text-blue-700 font-medium disabled:opacity-50"
            >
              {uploading ? 'Uploading…' : '+ Upload PDF'}
            </button>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept="application/pdf"
            className="hidden"
            onChange={handleFileUpload}
          />

          {uploadError && (
            <p className="text-xs text-red-500 mb-2 px-1">{uploadError}</p>
          )}

          <div className="text-xs text-gray-400 mb-2 px-1">
            {selectedDocIds.size === 0
              ? 'Select docs to scope your chat, or leave all to search everything'
              : `${selectedDocIds.size} selected`}
          </div>

          {documents.length === 0 && (
            <div className="text-xs text-gray-400 text-center py-6">
              Upload a PDF to get started
            </div>
          )}

          <div className="space-y-1">
            {documents.map((doc) => (
              <div
                key={doc.id}
                className={`rounded-lg p-2 cursor-pointer group transition-colors ${
                  selectedDocIds.has(doc.id)
                    ? 'bg-blue-50 border border-blue-200'
                    : 'hover:bg-gray-50 border border-transparent'
                } ${doc.status !== 'ready' ? 'opacity-60' : ''}`}
                onClick={() => doc.status === 'ready' && toggleDocSelection(doc.id)}
              >
                <div className="flex items-start gap-2">
                  <div className="mt-0.5 flex-shrink-0">
                    {doc.status === 'ready' ? (
                      <div
                        className={`w-4 h-4 rounded border-2 flex items-center justify-center ${
                          selectedDocIds.has(doc.id)
                            ? 'bg-blue-600 border-blue-600'
                            : 'border-gray-300'
                        }`}
                      >
                        {selectedDocIds.has(doc.id) && (
                          <svg className="w-2.5 h-2.5 text-white" fill="currentColor" viewBox="0 0 12 12">
                            <path d="M10 3L5 8.5 2 5.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" fill="none"/>
                          </svg>
                        )}
                      </div>
                    ) : (
                      <div className={`w-4 h-4 rounded-full border-2 ${
                        doc.status === 'processing'
                          ? 'border-yellow-400 border-t-transparent animate-spin'
                          : 'border-red-400'
                      }`} />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-xs font-medium text-gray-800 truncate">{doc.name}</div>
                    <div className="text-xs text-gray-400">
                      {doc.status === 'processing' && 'Processing…'}
                      {doc.status === 'ready' && `${doc.page_count}p · ${formatSize(doc.file_size)}`}
                      {doc.status === 'error' && (
                        <span className="text-red-500">Error: {doc.error_message}</span>
                      )}
                    </div>
                  </div>
                  <button
                    onClick={(e) => { e.stopPropagation(); handleDeleteDocument(doc.id); }}
                    className="opacity-0 group-hover:opacity-100 text-gray-300 hover:text-red-500 transition-opacity text-xs"
                    title="Delete"
                  >
                    ×
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Chat sessions */}
        <div className="border-t border-gray-100 p-3 flex-shrink-0 max-h-64 overflow-y-auto">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">
              Chats
            </span>
            <button
              onClick={startNewSession}
              disabled={readyDocs.length === 0}
              className="text-xs text-blue-600 hover:text-blue-700 font-medium disabled:opacity-30"
              title={readyDocs.length === 0 ? 'Upload a document first' : ''}
            >
              + New chat
            </button>
          </div>

          {sessions.length === 0 && (
            <div className="text-xs text-gray-400 text-center py-2">No chats yet</div>
          )}

          <div className="space-y-0.5">
            {sessions.map((s) => (
              <div
                key={s.id}
                onClick={() => openSession(s)}
                className={`flex items-center justify-between rounded-lg px-2 py-1.5 cursor-pointer group text-xs transition-colors ${
                  activeSession?.id === s.id
                    ? 'bg-blue-50 text-blue-700'
                    : 'hover:bg-gray-50 text-gray-700'
                }`}
              >
                <span className="truncate flex-1">{s.title || 'New Chat'}</span>
                <button
                  onClick={(e) => handleDeleteSession(s.id, e)}
                  className="opacity-0 group-hover:opacity-100 ml-1 text-gray-300 hover:text-red-500"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        </div>
      </aside>

      {/* Main chat area */}
      <main className="flex-1 flex flex-col min-w-0">
        {!activeSession ? (
          <div className="flex-1 flex flex-col items-center justify-center text-center px-6">
            <div className="max-w-md">
              <h2 className="text-xl font-semibold text-gray-900 mb-2">
                Ask questions about your documents
              </h2>
              <p className="text-sm text-gray-500 mb-6">
                {readyDocs.length === 0
                  ? 'Upload a PDF using the sidebar to get started.'
                  : 'Select documents in the sidebar (or leave none selected to search all), then click "+ New chat".'}
              </p>
              {readyDocs.length > 0 && (
                <button
                  onClick={startNewSession}
                  className="bg-blue-600 text-white rounded-lg px-4 py-2 text-sm font-medium hover:bg-blue-700 transition-colors"
                >
                  Start a new chat
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            {/* Chat header */}
            <div className="bg-white border-b border-gray-200 px-6 py-3 flex items-center justify-between">
              <div>
                <div className="font-medium text-sm text-gray-900">
                  {activeSession.title || 'New Chat'}
                </div>
                <div className="text-xs text-gray-400">
                  {activeSession.document_ids?.length > 0
                    ? `Searching ${activeSession.document_ids.length} document${activeSession.document_ids.length !== 1 ? 's' : ''}`
                    : 'Searching all documents'}
                </div>
              </div>
            </div>

            {/* Messages */}
            <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
              {messages.length === 0 && (
                <div className="text-center text-sm text-gray-400 mt-8">
                  Ask a question about your documents
                </div>
              )}

              {messages.map((msg, i) => (
                <div
                  key={i}
                  className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
                >
                  <div
                    className={`max-w-2xl ${
                      msg.role === 'user'
                        ? 'bg-blue-600 text-white rounded-2xl rounded-tr-sm px-4 py-2.5 text-sm'
                        : 'bg-white border border-gray-200 rounded-2xl rounded-tl-sm px-4 py-3 text-sm shadow-sm'
                    }`}
                  >
                    {msg.role === 'user' ? (
                      <p className="whitespace-pre-wrap">{msg.content}</p>
                    ) : (
                      <div>
                        {msg.content ? (
                          <div className="prose prose-sm max-w-none prose-p:my-1 prose-ul:my-1 prose-li:my-0 prose-headings:mt-2 prose-headings:mb-1">
                            <ReactMarkdown>{msg.content}</ReactMarkdown>
                          </div>
                        ) : msg.streaming ? (
                          <div className="flex items-center gap-1">
                            <span className="w-1.5 h-1.5 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: '0ms' }} />
                            <span className="w-1.5 h-1.5 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: '150ms' }} />
                            <span className="w-1.5 h-1.5 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: '300ms' }} />
                          </div>
                        ) : null}

                        {msg.sources && msg.sources.length > 0 && (
                          <div className="mt-3 pt-2 border-t border-gray-100">
                            <button
                              onClick={() =>
                                setExpandedSources((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(i)) next.delete(i);
                                  else next.add(i);
                                  return next;
                                })
                              }
                              className="text-xs text-gray-400 hover:text-gray-600 flex items-center gap-1"
                            >
                              <svg
                                className={`w-3 h-3 transition-transform ${expandedSources.has(i) ? 'rotate-90' : ''}`}
                                fill="none"
                                stroke="currentColor"
                                viewBox="0 0 24 24"
                              >
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                              </svg>
                              {msg.sources.length} source{msg.sources.length !== 1 ? 's' : ''}
                            </button>

                            {expandedSources.has(i) && (
                              <div className="mt-2 space-y-2">
                                {msg.sources.map((src, j) => (
                                  <div
                                    key={j}
                                    className="text-xs bg-gray-50 rounded-lg p-2.5 border border-gray-100"
                                  >
                                    <div className="flex items-center justify-between mb-1">
                                      <span className="font-medium text-gray-700 truncate">
                                        {src.documentName}
                                      </span>
                                      <span className="text-gray-400 ml-2 flex-shrink-0">
                                        p.{src.pageNumber} · {Math.round(src.similarity * 100)}% match
                                      </span>
                                    </div>
                                    <p className="text-gray-500 leading-relaxed">{src.excerpt}</p>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              ))}
              <div ref={messagesEndRef} />
            </div>

            {/* Input */}
            <div className="bg-white border-t border-gray-200 p-4">
              <div className="flex gap-2 max-w-4xl mx-auto">
                <textarea
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      sendMessage();
                    }
                  }}
                  placeholder="Ask a question about your documents… (Enter to send, Shift+Enter for new line)"
                  rows={1}
                  disabled={sending}
                  className="flex-1 border border-gray-300 rounded-xl px-4 py-2.5 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50"
                  style={{ maxHeight: '120px' }}
                />
                <button
                  onClick={sendMessage}
                  disabled={!input.trim() || sending}
                  className="bg-blue-600 text-white rounded-xl px-4 py-2.5 text-sm font-medium hover:bg-blue-700 disabled:opacity-40 transition-colors flex-shrink-0"
                >
                  {sending ? (
                    <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                    </svg>
                  ) : (
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8" />
                    </svg>
                  )}
                </button>
              </div>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
