'use client';

import { useState, useEffect, useRef, DragEvent } from 'react';
import { useRouter } from 'next/navigation';
import ReactMarkdown from 'react-markdown';
import {
  FileText,
  Upload,
  Trash2,
  ChevronDown,
  ChevronRight,
  X,
  LogOut,
  MessageSquare,
  FileSearch,
  Loader2,
  AlertCircle,
  BookOpen,
  Sparkles,
} from 'lucide-react';
import { api, getToken, getUser, clearToken } from '@/lib/api';

interface Doc {
  id: string;
  filename: string;
  version: number;
  status: 'processing' | 'ready' | 'failed';
  chunk_count: number;
  page_count: number;
  summary?: string;
  suggested_questions?: string[];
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

interface DeleteModal {
  id: string;
  filename: string;
}

type ActiveCitation = Citation & { docVersion?: number };

export default function ChatPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [docs, setDocs] = useState<Doc[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [dragActive, setDragActive] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [expandedSummaries, setExpandedSummaries] = useState<Set<string>>(new Set());
  const [deleteModal, setDeleteModal] = useState<DeleteModal | null>(null);
  const [activeCitation, setActiveCitation] = useState<ActiveCitation | null>(null);

  const fileRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!getToken()) { router.replace('/auth/login'); return; }
    setEmail(getUser()?.email ?? '');
    loadDocs();
    api
      .getMessages()
      .then((rows: any[]) =>
        setMessages(rows.map((r) => ({ role: r.role, content: r.content, citations: r.citations })))
      )
      .catch(() => {});
  }, [router]);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages]);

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

  async function handleFile(file: File) {
    setUploading(true);
    setUploadError('');
    try {
      await api.uploadDocument(file);
      await loadDocs();
    } catch (err: any) {
      setUploadError(err.message || 'Upload failed');
    } finally {
      setUploading(false);
    }
  }

  function onDragEnter(e: DragEvent) { e.preventDefault(); e.stopPropagation(); setDragActive(true); }
  function onDragLeave(e: DragEvent) { e.preventDefault(); e.stopPropagation(); setDragActive(false); }
  function onDragOver(e: DragEvent) { e.preventDefault(); e.stopPropagation(); }
  function onDrop(e: DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    const file = e.dataTransfer.files?.[0];
    if (file) handleFile(file);
  }

  async function confirmDelete() {
    if (!deleteModal) return;
    await api.deleteDocument(deleteModal.id);
    setDeleteModal(null);
    await loadDocs();
  }

  function toggleSelect(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }

  function toggleSummary(id: string) {
    setExpandedSummaries((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }

  function openCitation(c: Citation) {
    const doc = docs.find((d) => d.id === c.documentId);
    setActiveCitation({ ...c, docVersion: doc?.version });
  }

  async function send(text?: string) {
    const msg = (text ?? input).trim();
    if (!msg || sending) return;
    setMessages((prev) => [
      ...prev,
      { role: 'user', content: msg },
      { role: 'assistant', content: '', streaming: true },
    ]);
    setInput('');
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
    setSending(true);
    try {
      const data = await api.chat(msg, [...selected]);
      setMessages((prev) => [
        ...prev.slice(0, -1),
        { role: 'assistant', content: data.answer, citations: data.citations, streaming: false },
      ]);
    } catch (err: any) {
      setMessages((prev) => [
        ...prev.slice(0, -1),
        { role: 'assistant', content: `Something went wrong: ${err.message}`, streaming: false },
      ]);
    } finally {
      setSending(false);
    }
  }

  const ready = docs.filter((d) => d.status === 'ready');
  const suggestedQuestions = Array.from(
    new Set(ready.flatMap((d) => d.suggested_questions ?? []))
  ).slice(0, 5);

  return (
    <div className="flex h-screen overflow-hidden bg-gray-50">

      {/* LEFT SIDEBAR */}
      <aside className="w-72 flex-shrink-0 bg-white border-r border-gray-200 flex flex-col">
        <div className="p-4 border-b border-gray-100">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-blue-600 flex items-center justify-center">
                <FileText className="w-4 h-4 text-white" />
              </div>
              <span className="font-semibold text-sm text-gray-900">DocChat</span>
            </div>
            <button
              onClick={() => { clearToken(); router.replace('/auth/login'); }}
              className="text-gray-400 hover:text-gray-600 p-1 rounded transition-colors"
              title="Sign out"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
          <div className="text-xs text-gray-400 truncate mt-1.5">{email}</div>
        </div>

        {/* Upload zone */}
        <div className="p-3 border-b border-gray-100">
          <div
            onDragEnter={onDragEnter}
            onDragLeave={onDragLeave}
            onDragOver={onDragOver}
            onDrop={onDrop}
            onClick={() => !uploading && fileRef.current?.click()}
            className={`rounded-xl border-2 border-dashed p-4 text-center transition-all select-none ${
              uploading
                ? 'opacity-60 cursor-not-allowed border-gray-200'
                : dragActive
                ? 'border-blue-400 bg-blue-50 cursor-copy'
                : 'border-gray-200 hover:border-blue-300 hover:bg-gray-50 cursor-pointer'
            }`}
          >
            {uploading ? (
              <div className="flex flex-col items-center gap-1.5">
                <Loader2 className="w-6 h-6 text-blue-500 animate-spin" />
                <p className="text-xs text-gray-500">Uploading…</p>
              </div>
            ) : (
              <div className="flex flex-col items-center gap-1.5">
                <Upload className={`w-6 h-6 ${dragActive ? 'text-blue-500' : 'text-gray-400'}`} />
                <p className="text-xs font-medium text-gray-600">
                  {dragActive ? 'Drop to upload' : 'Drop a file or click to browse'}
                </p>
                <p className="text-xs text-gray-400">PDF · DOCX · TXT · MD</p>
              </div>
            )}
          </div>
          <input
            ref={fileRef}
            type="file"
            accept=".pdf,.txt,.md,.docx"
            className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; if (f) handleFile(f); e.target.value = ''; }}
          />
          {uploadError && (
            <p className="text-xs text-red-500 mt-2 flex items-start gap-1">
              <AlertCircle className="w-3 h-3 flex-shrink-0 mt-0.5" />
              {uploadError}
            </p>
          )}
        </div>

        {/* Document list */}
        <div className="flex-1 overflow-y-auto">
          <div className="px-3 py-2.5">
            <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2.5">
              Documents
              {selected.size > 0 && (
                <span className="ml-1 text-blue-500 normal-case font-normal">· {selected.size} selected</span>
              )}
            </p>

            {docs.length === 0 && (
              <div className="text-center py-8">
                <BookOpen className="w-8 h-8 text-gray-200 mx-auto mb-2" />
                <p className="text-xs text-gray-400">No documents yet</p>
              </div>
            )}

            <div className="space-y-0.5">
              {docs.map((d) => (
                <div key={d.id} className="rounded-lg border border-transparent hover:border-gray-100 hover:bg-gray-50 transition-colors">
                  <div className="flex items-center gap-2 px-2 py-2">
                    <input
                      type="checkbox"
                      checked={selected.has(d.id)}
                      onChange={() => d.status === 'ready' && toggleSelect(d.id)}
                      disabled={d.status !== 'ready'}
                      className="w-3.5 h-3.5 rounded border-gray-300 text-blue-600 disabled:opacity-30 flex-shrink-0 cursor-pointer"
                    />

                    <div
                      className={`flex-1 min-w-0 ${d.status === 'ready' ? 'cursor-pointer' : ''}`}
                      onClick={() => d.status === 'ready' && toggleSelect(d.id)}
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-medium text-gray-800 truncate leading-tight">{d.filename}</span>
                        <span className="text-xs text-gray-400 bg-gray-100 rounded px-1 py-0.5 flex-shrink-0 leading-tight">v{d.version}</span>
                      </div>
                      <div className="flex items-center gap-1 mt-0.5">
                        {d.status === 'processing' && (
                          <><Loader2 className="w-3 h-3 text-amber-500 animate-spin flex-shrink-0" /><span className="text-xs text-amber-600">Processing…</span></>
                        )}
                        {d.status === 'ready' && (
                          <span className="text-xs text-gray-400">{d.page_count}p · {d.chunk_count} chunks</span>
                        )}
                        {d.status === 'failed' && (
                          <><AlertCircle className="w-3 h-3 text-red-400 flex-shrink-0" /><span className="text-xs text-red-500">Failed</span></>
                        )}
                      </div>
                    </div>

                    {d.summary && d.status === 'ready' && (
                      <button
                        onClick={() => toggleSummary(d.id)}
                        className="text-gray-300 hover:text-blue-500 p-0.5 flex-shrink-0 transition-colors"
                        title="Toggle summary"
                      >
                        {expandedSummaries.has(d.id) ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                      </button>
                    )}

                    <button
                      onClick={(e) => { e.stopPropagation(); setDeleteModal({ id: d.id, filename: d.filename }); }}
                      className="text-gray-200 hover:text-red-400 p-0.5 flex-shrink-0 transition-colors"
                      title="Delete document"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {expandedSummaries.has(d.id) && d.summary && (
                    <div className="px-2 pb-2.5">
                      <p className="text-xs text-gray-600 leading-relaxed bg-blue-50 rounded-lg p-2.5 border border-blue-100">
                        {d.summary}
                      </p>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>

        {ready.length > 0 && (
          <div className="px-3 py-2.5 border-t border-gray-100">
            <p className="text-xs text-gray-400 leading-relaxed">
              {selected.size === 0
                ? 'Searching all documents. Tick to narrow.'
                : `Searching ${selected.size} of ${ready.length} document${ready.length === 1 ? '' : 's'}.`}
            </p>
          </div>
        )}
      </aside>

      {/* CENTER PANEL */}
      <main className="flex-1 flex flex-col min-w-0">
        <div className="bg-white border-b border-gray-200 px-5 py-3 flex items-center justify-between flex-shrink-0">
          <span className="text-sm text-gray-500">
            {ready.length === 0 ? 'No documents ready' : `${ready.length} document${ready.length === 1 ? '' : 's'} ready`}
            {selected.size > 0 && ` · ${selected.size} selected`}
          </span>
          {messages.length > 0 && (
            <button
              onClick={async () => { if (!confirm('Delete this entire conversation?')) return; await api.clearMessages(); setMessages([]); }}
              className="text-xs text-gray-400 hover:text-red-500 transition-colors"
            >
              Clear conversation
            </button>
          )}
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-5">
          {messages.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-full gap-6 text-center">
              <div>
                <MessageSquare className="w-10 h-10 text-gray-200 mx-auto mb-2" />
                <p className="text-sm font-medium text-gray-500">
                  {ready.length === 0 ? 'Upload a document to get started' : 'Ask anything about your documents'}
                </p>
              </div>

              {suggestedQuestions.length > 0 && (
                <div className="max-w-lg w-full">
                  <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-3 flex items-center justify-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5" />
                    Suggested questions
                  </p>
                  <div className="flex flex-col gap-2">
                    {suggestedQuestions.map((q, i) => (
                      <button
                        key={i}
                        onClick={() => send(q)}
                        disabled={sending}
                        className="text-left text-sm text-gray-700 bg-white border border-gray-200 rounded-xl px-4 py-2.5 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-800 transition-all disabled:opacity-50 shadow-sm"
                      >
                        {q}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-5 max-w-3xl mx-auto">
              {messages.map((m, i) => (
                <div key={i} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                  <div className={`text-sm ${
                    m.role === 'user'
                      ? 'bg-blue-600 text-white rounded-2xl rounded-tr-sm px-4 py-2.5 max-w-lg'
                      : 'bg-white border border-gray-200 rounded-2xl rounded-tl-sm px-5 py-4 shadow-sm w-full'
                  }`}>
                    {m.role === 'user' ? (
                      <p className="whitespace-pre-wrap">{m.content}</p>
                    ) : (
                      <>
                        {m.content ? (
                          <div className="text-sm text-gray-800 leading-relaxed">
                            <ReactMarkdown
                              components={{
                                p: ({ children }) => <p className="mb-2 last:mb-0">{children}</p>,
                                h1: ({ children }) => <h1 className="text-base font-semibold mb-2 mt-3 first:mt-0">{children}</h1>,
                                h2: ({ children }) => <h2 className="text-sm font-semibold mb-1.5 mt-3 first:mt-0">{children}</h2>,
                                h3: ({ children }) => <h3 className="text-sm font-medium mb-1 mt-2 first:mt-0">{children}</h3>,
                                ul: ({ children }) => <ul className="list-disc list-inside mb-2 space-y-0.5">{children}</ul>,
                                ol: ({ children }) => <ol className="list-decimal list-inside mb-2 space-y-0.5">{children}</ol>,
                                li: ({ children }) => <li className="text-sm">{children}</li>,
                                strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
                                em: ({ children }) => <em className="italic">{children}</em>,
                                blockquote: ({ children }) => <blockquote className="border-l-4 border-gray-200 pl-3 my-2 italic text-gray-600">{children}</blockquote>,
                                pre: ({ children }) => <pre className="bg-gray-50 rounded-lg p-3 my-2 overflow-x-auto text-xs">{children}</pre>,
                                code: ({ children }) => <code className="bg-gray-100 rounded px-1 py-0.5 text-xs font-mono">{children}</code>,
                                table: ({ children }) => (
                                  <div className="overflow-x-auto my-3">
                                    <table className="text-xs border-collapse w-full">{children}</table>
                                  </div>
                                ),
                                thead: ({ children }) => <thead className="bg-gray-50">{children}</thead>,
                                th: ({ children }) => <th className="border border-gray-200 px-3 py-1.5 text-left font-semibold">{children}</th>,
                                td: ({ children }) => <td className="border border-gray-200 px-3 py-1.5">{children}</td>,
                              }}
                            >
                              {m.content}
                            </ReactMarkdown>
                          </div>
                        ) : m.streaming ? (
                          <span className="flex items-center gap-2 text-gray-400">
                            <Loader2 className="w-4 h-4 animate-spin" />
                            Thinking…
                          </span>
                        ) : null}

                        {m.citations && m.citations.length > 0 && (
                          <div className="mt-3 pt-3 border-t border-gray-100 flex flex-wrap gap-1.5">
                            {m.citations.map((c, j) => {
                              const isActive =
                                activeCitation?.documentId === c.documentId &&
                                activeCitation?.pageNumber === c.pageNumber;
                              return (
                                <button
                                  key={j}
                                  onClick={() => openCitation(c)}
                                  className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-full border transition-all ${
                                    isActive
                                      ? 'bg-blue-600 text-white border-blue-600 shadow-sm'
                                      : 'bg-gray-50 text-gray-600 border-gray-200 hover:bg-blue-50 hover:border-blue-300 hover:text-blue-700'
                                  }`}
                                >
                                  <FileSearch className="w-3 h-3 flex-shrink-0" />
                                  {c.filename}, p.&nbsp;{c.pageNumber}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              ))}
              <div ref={endRef} />
            </div>
          )}
        </div>

        <div className="bg-white border-t border-gray-200 p-4 flex-shrink-0">
          <div className="flex gap-2 max-w-3xl mx-auto">
            <textarea
              ref={textareaRef}
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                e.target.style.height = 'auto';
                e.target.style.height = `${Math.min(e.target.scrollHeight, 160)}px`;
              }}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
              placeholder="Ask about your documents… (Enter to send, Shift+Enter for new line)"
              rows={1}
              disabled={sending}
              className="flex-1 border border-gray-300 rounded-xl px-4 py-2.5 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50 overflow-hidden"
              style={{ minHeight: '42px' }}
            />
            <button
              onClick={() => send()}
              disabled={!input.trim() || sending}
              className="bg-blue-600 text-white rounded-xl px-5 py-2.5 text-sm font-medium hover:bg-blue-700 disabled:opacity-40 transition-colors flex-shrink-0"
            >
              Send
            </button>
          </div>
        </div>
      </main>

      {/* RIGHT DRAWER (Source Inspector) */}
      {activeCitation && (
        <div className="w-80 flex-shrink-0 bg-white border-l border-gray-200 flex flex-col">
          <div className="px-4 py-3 border-b border-gray-100 flex items-center justify-between flex-shrink-0">
            <span className="text-sm font-semibold text-gray-800">Source Inspector</span>
            <button onClick={() => setActiveCitation(null)} className="text-gray-400 hover:text-gray-600 p-0.5 rounded transition-colors">
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-5">
            <div>
              <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">Document</p>
              <div className="bg-gray-50 rounded-xl p-3 space-y-2">
                <div className="flex items-start gap-2">
                  <FileText className="w-4 h-4 text-gray-400 flex-shrink-0 mt-0.5" />
                  <span className="text-sm font-medium text-gray-800 leading-tight break-words">{activeCitation.filename}</span>
                </div>
                <div className="flex items-center gap-2 pl-6 flex-wrap">
                  <span className="text-xs text-gray-500">Page {activeCitation.pageNumber}</span>
                  {activeCitation.docVersion !== undefined && (
                    <span className="text-xs bg-gray-200 text-gray-600 rounded px-1.5 py-0.5">v{activeCitation.docVersion}</span>
                  )}
                  <span className="text-xs text-emerald-600 bg-emerald-50 rounded px-1.5 py-0.5">
                    {Math.round(activeCitation.similarity * 100)}% match
                  </span>
                </div>
              </div>
            </div>

            <div>
              <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">Excerpt</p>
              <div className="border-l-4 border-blue-400 bg-blue-50 rounded-r-xl p-3.5">
                <p className="text-sm text-gray-700 leading-relaxed whitespace-pre-wrap">{activeCitation.excerpt}</p>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* DELETE CONFIRMATION MODAL */}
      {deleteModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm">
          <div className="bg-white rounded-2xl shadow-xl border border-gray-200 p-6 w-full max-w-sm mx-4">
            <div className="flex items-start gap-3 mb-4">
              <div className="w-9 h-9 rounded-full bg-red-100 flex items-center justify-center flex-shrink-0">
                <Trash2 className="w-5 h-5 text-red-600" />
              </div>
              <div className="min-w-0">
                <h2 className="font-semibold text-gray-900 text-sm">Delete document</h2>
                <p className="text-sm text-gray-500 mt-0.5 truncate font-medium">{deleteModal.filename}</p>
              </div>
            </div>
            <p className="text-sm text-gray-600 mb-5 leading-relaxed">
              This will permanently erase the file and all indexed data. This action cannot be undone.
            </p>
            <div className="flex gap-2">
              <button
                onClick={() => setDeleteModal(null)}
                className="flex-1 border border-gray-200 text-gray-700 rounded-xl py-2.5 text-sm font-medium hover:bg-gray-50 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={confirmDelete}
                className="flex-1 bg-red-600 text-white rounded-xl py-2.5 text-sm font-medium hover:bg-red-700 transition-colors"
              >
                Delete permanently
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
