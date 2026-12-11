#!/bin/sh
set -e

echo "[entrypoint] Running DB migrations..."
node -e "
const { Client } = require('pg');
const fs = require('fs');

async function migrate() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const sql = fs.readFileSync('/app/dist/db/schema.sql', 'utf8');
  await client.query(sql);
  await client.end();
  console.log('[entrypoint] Migrations done');
}

migrate().catch(err => { console.error(err); process.exit(1); });
"

echo "[entrypoint] Starting backend..."
exec node dist/index.js
