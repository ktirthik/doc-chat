import express from 'express';
import cors from 'cors';
import fs from 'fs';
import { env } from './config/env';
import authRouter from './routes/auth';
import documentsRouter from './routes/documents';
import chatRouter from './routes/chat';

const app = express();

fs.mkdirSync(env.UPLOAD_DIR, { recursive: true });

app.use(cors({ origin: env.FRONTEND_URL, credentials: true }));
app.use(express.json());

app.use('/api/auth', authRouter);
app.use('/api/documents', documentsRouter);
app.use('/api/chat', chatRouter);

app.get('/health', (_req, res) => res.json({ ok: true }));

app.listen(env.PORT, () => {
  console.log(`Backend running on http://localhost:${env.PORT}`);
});
