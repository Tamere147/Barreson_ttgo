// Base PostgreSQL (Neon) : connexion et création des tables au démarrage.
import pg from 'pg';

// Une instruction par élément (plus simple à exécuter et à tester)
export const SCHEMA = [
  `create table if not exists users (
    id uuid primary key default gen_random_uuid(),
    email text unique,
    password_hash text,
    google_sub text unique,
    created_at timestamptz not null default now()
  )`,
  `create table if not exists devices (
    id text primary key,
    key_hash text not null,
    owner_id uuid references users(id) on delete set null,
    name text not null default 'Mon écran',
    version text,
    first_seen timestamptz not null default now(),
    last_seen timestamptz
  )`,
  `create table if not exists reset_codes (
    user_id uuid primary key references users(id) on delete cascade,
    code_hash text not null,
    expires_at timestamptz not null,
    attempts int not null default 0
  )`,
  `create index if not exists devices_owner_idx on devices (owner_id)`,
  // migration douce : version des jetons (incrémentée = toutes les sessions révoquées)
  `alter table users add column if not exists token_version int not null default 0`,
  // pages affichées, choisies dans l'appli (JSON), voir affichage.mjs
  `alter table devices add column if not exists affichage text`,
  // calage précis des paroles (PC -> téléphone du même compte), voir calage.mjs
  `create table if not exists lyric_timings (
    user_id uuid not null references users(id) on delete cascade,
    song_key text not null,
    fp text not null,
    dur_s int not null,
    data text not null,
    updated_at timestamptz not null default now(),
    primary key (user_id, song_key, fp, dur_s)
  )`,
  `create index if not exists lyric_timings_user_idx on lyric_timings (user_id, updated_at)`,
  // [barres-mémoire] barres de chaque morceau, partagées entre comptes (voir barres.mjs) ; l'envoyeur ne sert qu'aux
  // plafonds par compte (compte effacé : les barres restent, sans envoyeur)
  `create table if not exists song_bars (
    song_key text not null,
    dur_s int not null,
    data bytea not null,
    size int not null,
    listens int not null,
    coverage int not null,
    uploader uuid references users(id) on delete set null,
    updated_at timestamptz not null default now(),
    used_at timestamptz not null default now(),
    primary key (song_key, dur_s)
  )`,
  `create index if not exists song_bars_uploader_idx on song_bars (uploader, updated_at)`,
  `create index if not exists song_bars_used_idx on song_bars (used_at)`
];

/** Pool de connexions à partir de DATABASE_URL. */
export function createPool(connectionString, log = console) {
  const pool = new pg.Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000
  });
  // Neon coupe les connexions inactives : sans ce gestionnaire, le processus planterait
  pool.on('error', (err) => log.warn(`⚠️ Base : connexion perdue (${err.code || err.message})`));
  return pool;
}

/** Crée les tables si besoin. */
export async function initSchema(db) {
  for (const stmt of SCHEMA) await db.query(stmt);
}

/** Erreur Postgres « valeur déjà prise » (contrainte unique). */
export function isUniqueViolation(err) {
  return err && err.code === '23505';
}
