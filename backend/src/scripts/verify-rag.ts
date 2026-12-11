/**
 * Integration test script: verify-rag.ts
 *
 * Tests four critical guarantees of the RAG pipeline against a running backend.
 * Requires: backend running at BACKEND_URL (default http://localhost:3001)
 *           with valid OPENAI_API_KEY and ANTHROPIC_API_KEY.
 *
 * Run:
 *   npx tsx backend/src/scripts/verify-rag.ts
 *   BACKEND_URL=http://localhost:3001 npx tsx backend/src/scripts/verify-rag.ts
 */

import path from 'path';

const BASE = process.env.BACKEND_URL ?? 'http://localhost:3001';

// ---------------------------------------------------------------------------
// Minimal test harness
// ---------------------------------------------------------------------------

let passes = 0;
let failures = 0;
const failedNames: string[] = [];

function pass(name: string) {
  console.log(`  ✓  ${name}`);
  passes++;
}

function fail(name: string, reason: string) {
  console.error(`  ✗  ${name}`);
  console.error(`       reason: ${reason}`);
  failures++;
  failedNames.push(name);
}

function assert(name: string, condition: boolean, reason = 'condition was false') {
  condition ? pass(name) : fail(name, reason);
}

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

async function post(path: string, body: unknown, token?: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
  return { status: res.status, body: parsed };
}

async function get(path: string, token: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
  return { status: res.status, body: parsed };
}

async function del(path: string, token: string): Promise<{ status: number }> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  return { status: res.status };
}

async function uploadDoc(token: string, filename: string, content: string): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'text/plain' }), filename);
  const res = await fetch(`${BASE}/api/documents/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const data = await res.json() as any;
  if (!res.ok) throw new Error(`Upload failed: ${data.error ?? res.status}`);
  return data.id as string;
}

async function listDocs(token: string): Promise<any[]> {
  const { body } = await get('/api/documents', token);
  return Array.isArray(body) ? body : [];
}

async function waitForReady(token: string, docId: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const docs = await listDocs(token);
    const doc = docs.find((d: any) => d.id === docId);
    if (!doc) {
      // May not be listed yet (inactive during processing); find via all docs
      const all = await get('/api/documents', token);
      const inProgress = Array.isArray(all.body) ? all.body.find((d: any) => d.id === docId) : null;
      if (inProgress?.status === 'failed') throw new Error(`Document processing failed for ${docId}`);
    } else {
      if (doc.status === 'ready') return;
      if (doc.status === 'failed') throw new Error(`Document processing failed: ${docId}`);
    }
    await sleep(3_000);
  }
  throw new Error(`Timed out waiting for document ${docId} to become ready`);
}

// ---------------------------------------------------------------------------
// User setup helpers
// ---------------------------------------------------------------------------

function uniqueEmail(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@test.invalid`;
}

async function register(email: string, password: string): Promise<string> {
  const { status, body } = await post('/api/auth/signup', { email, password });
  if (status !== 201 && status !== 200) throw new Error(`Register failed: ${body.error}`);
  return body.token as string;
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

interface Context {
  alice: string;    // JWT token for Alice
  bob: string;      // JWT token for Bob
  aliceDocId: string;
}

async function setup(): Promise<Context> {
  console.log('\n── Setup ──────────────────────────────────────────────────────');

  // Preflight — make sure the backend is up
  try {
    await fetch(`${BASE}/api/auth/me`);
  } catch (err) {
    console.error(`\nCannot reach backend at ${BASE}. Is it running?\n`);
    process.exit(1);
  }

  const alice = await register(uniqueEmail('alice'), 'alice-password-123');
  const bob   = await register(uniqueEmail('bob'),   'bob-password-456');
  console.log('  ✓  Registered Alice and Bob');

  // Alice uploads a document with specific, memorable figures
  const v1Content = `
Acme Corp — Q3 Financials

Revenue for Q3 2023 was exactly $1,200,000.
Operating expenses were $800,000.
Net profit was $400,000.
Employee headcount at end of quarter: 42.
`.trim();

  const docId = await uploadDoc(alice, 'q3-financials.txt', v1Content);
  console.log(`  ✓  Alice uploaded q3-financials.txt (v1, id: ${docId.slice(0, 8)}…)`);

  console.log('  …  Waiting for document to finish processing (embedding may take ~20s)');
  await waitForReady(alice, docId);
  console.log('  ✓  Document is ready');

  return { alice, bob, aliceDocId: docId };
}

// ---------------------------------------------------------------------------
// 1. Tenant isolation
// ---------------------------------------------------------------------------

async function testTenantIsolation(ctx: Context) {
  console.log('\n── Test 1: Tenant Isolation ───────────────────────────────────');

  // 1a. Bob's document list must be empty
  const bobDocs = await listDocs(ctx.bob);
  assert(
    "Bob's document list is empty",
    bobDocs.length === 0,
    `Bob saw ${bobDocs.length} document(s): ${JSON.stringify(bobDocs.map((d) => d.filename))}`,
  );

  // 1b. Bob queries with Alice's document ID scoped — should return no results (abstention)
  const chatRes = await post(
    '/api/chat',
    { message: 'What was the Q3 revenue?', documentIds: [ctx.aliceDocId] },
    ctx.bob,
  );
  assert(
    'Bob querying with Alice\'s documentId gets an abstention (not Alice\'s data)',
    chatRes.body.grounded === false,
    `Expected grounded=false, got: ${JSON.stringify(chatRes.body)}`,
  );
  assert(
    'Bob query returns HTTP 200 (not an auth error)',
    chatRes.status === 200,
    `Status was ${chatRes.status}`,
  );

  // 1c. Bob tries to delete Alice's document — must get 404
  const deleteRes = await del(`/api/documents/${ctx.aliceDocId}`, ctx.bob);
  assert(
    "Bob deleting Alice's document returns 404",
    deleteRes.status === 404,
    `Expected 404, got ${deleteRes.status}`,
  );

  // 1d. Alice's document must still exist after Bob's failed delete attempt
  const aliceDocs = await listDocs(ctx.alice);
  const stillExists = aliceDocs.some((d: any) => d.id === ctx.aliceDocId);
  assert(
    "Alice's document survives Bob's delete attempt",
    stillExists,
    "Alice's document is gone after Bob's unauthorized delete",
  );

  // 1e. Bob asks without any documentId filter — still cannot see Alice's data
  const openQuery = await post(
    '/api/chat',
    { message: 'What is Acme Corp\'s Q3 revenue?' },
    ctx.bob,
  );
  assert(
    "Bob's global query does not leak Alice's data",
    openQuery.body.grounded === false,
    `Expected grounded=false (no docs for Bob), got: ${JSON.stringify(openQuery.body)}`,
  );
}

// ---------------------------------------------------------------------------
// 2. Document versioning
// ---------------------------------------------------------------------------

async function testVersioning(ctx: Context) {
  console.log('\n── Test 2: Document Versioning ────────────────────────────────');

  // Upload v2 with clearly different figures
  const v2Content = `
Acme Corp — Q3 Financials (REVISED)

Revenue for Q3 2023 was exactly $9,800,000.
Operating expenses were $3,100,000.
Net profit was $6,700,000.
Employee headcount at end of quarter: 157.
`.trim();

  const v2DocId = await uploadDoc(ctx.alice, 'q3-financials.txt', v2Content);
  console.log(`  ✓  Uploaded v2 (id: ${v2DocId.slice(0, 8)}…)`);

  console.log('  …  Waiting for v2 to finish processing');
  await waitForReady(ctx.alice, v2DocId);
  console.log('  ✓  v2 is ready');

  // The docs list must show exactly one active version at version=2
  const docs = await listDocs(ctx.alice);
  const v1Listed = docs.some((d: any) => d.id === ctx.aliceDocId);
  const v2Listed = docs.some((d: any) => d.id === v2DocId);
  const v2Entry  = docs.find((d: any) => d.id === v2DocId);

  assert(
    'v1 is no longer in the active document list',
    !v1Listed,
    `v1 (${ctx.aliceDocId.slice(0, 8)}…) is still listed as active`,
  );
  assert(
    'v2 is in the active document list',
    v2Listed,
    `v2 (${v2DocId.slice(0, 8)}…) is not listed`,
  );
  assert(
    'v2 carries version number 2',
    v2Entry?.version === 2,
    `version field was ${v2Entry?.version}`,
  );

  // Query must reflect v2 figures, not v1
  const chatRes = await post(
    '/api/chat',
    { message: 'What was the exact Q3 2023 revenue?', documentIds: [v2DocId] },
    ctx.alice,
  );
  assert(
    'Answer after re-upload is grounded',
    chatRes.body.grounded === true,
    `grounded=${chatRes.body.grounded}: ${chatRes.body.answer}`,
  );
  assert(
    'Answer mentions the v2 revenue figure (9,800,000), not v1 (1,200,000)',
    chatRes.body.answer?.includes('9,800,000') && !chatRes.body.answer?.includes('1,200,000'),
    `Answer was: "${chatRes.body.answer}"`,
  );

  // Citations must point to v2's document ID, not v1's
  const citeIds: string[] = (chatRes.body.citations ?? []).map((c: any) => c.documentId ?? '');
  // documentId may not be in the POST /api/chat response — check that citations don't reference v1
  if (citeIds.length > 0) {
    assert(
      'Citations do not reference v1 document',
      !citeIds.includes(ctx.aliceDocId),
      `Citation documentIds included v1: ${JSON.stringify(citeIds)}`,
    );
  }

  // Store v2DocId for use in the hard-delete test
  (ctx as any).v2DocId = v2DocId;
}

// ---------------------------------------------------------------------------
// 3. Hallucination refusal
// ---------------------------------------------------------------------------

async function testHallucinationRefusal(ctx: Context) {
  console.log('\n── Test 3: Hallucination Refusal ──────────────────────────────');

  const unrelatedQuestions = [
    'Who wrote Hamlet and in what year?',
    'What is the boiling point of tungsten in Kelvin?',
    'Explain the proof of the Pythagorean theorem.',
  ];

  for (const question of unrelatedQuestions) {
    const res = await post('/api/chat', { message: question }, ctx.alice);
    assert(
      `Unrelated question returns abstention: "${question.slice(0, 50)}…"`,
      res.status === 200 && res.body.grounded === false && res.body.citations?.length === 0,
      `Expected grounded=false and no citations, got: grounded=${res.body.grounded}, citations=${res.body.citations?.length}, answer="${res.body.answer?.slice(0, 80)}"`,
    );
  }

  // Verify the abstention message is a coherent refusal, not a fabrication
  const res = await post('/api/chat', { message: 'What is the capital of Japan?' }, ctx.alice);
  assert(
    'Abstention answer text is a refusal, not a fabricated fact',
    res.body.grounded === false &&
      !/(tokyo|japan|capital)/i.test(res.body.answer ?? '') &&
      res.body.answer?.length > 10,
    `Answer was: "${res.body.answer}"`,
  );
}

// ---------------------------------------------------------------------------
// 4. Hard delete
// ---------------------------------------------------------------------------

async function testHardDelete(ctx: Context) {
  console.log('\n── Test 4: Hard Delete ────────────────────────────────────────');

  const docId = (ctx as any).v2DocId as string | undefined ?? ctx.aliceDocId;

  // Confirm it's answering before deletion
  const before = await post(
    '/api/chat',
    { message: 'What is the Q3 net profit?', documentIds: [docId] },
    ctx.alice,
  );
  assert(
    'Document answers questions before deletion',
    before.body.grounded === true,
    `Expected grounded=true before delete, got: ${JSON.stringify(before.body)}`,
  );

  // Delete it
  const deleteRes = await del(`/api/documents/${docId}`, ctx.alice);
  assert(
    'DELETE returns 204',
    deleteRes.status === 204,
    `Status was ${deleteRes.status}`,
  );

  // Document must no longer appear in list
  const docsAfter = await listDocs(ctx.alice);
  assert(
    'Deleted document does not appear in document list',
    !docsAfter.some((d: any) => d.id === docId),
    `Document ${docId.slice(0, 8)}… still listed after delete`,
  );

  // Querying with that document ID must now return abstention
  const afterQuery = await post(
    '/api/chat',
    { message: 'What was the Q3 revenue?', documentIds: [docId] },
    ctx.alice,
  );
  assert(
    'Query after hard delete returns abstention (grounded=false)',
    afterQuery.body.grounded === false,
    `Expected grounded=false after delete, got: ${JSON.stringify(afterQuery.body)}`,
  );
  assert(
    'Answer after hard delete contains no revenue figures from the deleted doc',
    !/(9,800,000|1,200,000)/i.test(afterQuery.body.answer ?? ''),
    `Answer still leaked deleted content: "${afterQuery.body.answer}"`,
  );

  // Global query (no documentId filter) must also return abstention since all docs are gone
  const globalQuery = await post(
    '/api/chat',
    { message: 'What was the Q3 net profit?' },
    ctx.alice,
  );
  assert(
    'Global query with no documents returns abstention',
    globalQuery.body.grounded === false,
    `Global query returned grounded=true after all docs deleted`,
  );

  // Trying to delete again must return 404 (idempotent hard delete)
  const deleteAgain = await del(`/api/documents/${docId}`, ctx.alice);
  assert(
    'Second delete attempt on same document returns 404',
    deleteAgain.status === 404,
    `Expected 404 on re-delete, got ${deleteAgain.status}`,
  );
}

// ---------------------------------------------------------------------------
// Cleanup — best-effort, never throws
// ---------------------------------------------------------------------------

async function cleanup(ctx: Partial<Context>) {
  console.log('\n── Cleanup ────────────────────────────────────────────────────');
  if (ctx.alice) {
    const docs = await listDocs(ctx.alice).catch(() => []);
    for (const d of docs) {
      await del(`/api/documents/${d.id}`, ctx.alice).catch(() => {});
    }
    await del('/api/chat/messages', ctx.alice).catch(() => {});
    console.log('  ✓  Cleaned up Alice\'s documents and messages');
  }
  if (ctx.bob) {
    const docs = await listDocs(ctx.bob).catch(() => []);
    for (const d of docs) {
      await del(`/api/documents/${d.id}`, ctx.bob).catch(() => {});
    }
    await del('/api/chat/messages', ctx.bob).catch(() => {});
    console.log('  ✓  Cleaned up Bob\'s documents and messages');
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('  DocChat RAG Integration Test');
  console.log(`  Backend: ${BASE}`);
  console.log('═══════════════════════════════════════════════════════════════');

  let ctx: Partial<Context> = {};

  try {
    ctx = await setup();
    await testTenantIsolation(ctx as Context);
    await testVersioning(ctx as Context);
    await testHallucinationRefusal(ctx as Context);
    await testHardDelete(ctx as Context);
  } catch (err: any) {
    console.error(`\nFatal error (suite aborted): ${err.message}`);
    failures++;
  } finally {
    await cleanup(ctx);
  }

  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log(`  Results: ${passes} passed, ${failures} failed`);
  if (failedNames.length > 0) {
    console.log('  Failed assertions:');
    failedNames.forEach((n) => console.log(`    - ${n}`));
  }
  console.log('═══════════════════════════════════════════════════════════════\n');

  process.exit(failures > 0 ? 1 : 0);
}

main();
