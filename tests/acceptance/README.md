#!/usr/bin/env node
/**
 * Sanitized acceptance harness for the ranking final verification
 * (SKF-RANKING-FINAL-CHECKPOINT-03).
 *
 * Everything here is synthetic and loopback-only. It requires the disposable
 * local runtime that the reviewer builds from scratch:
 *
 *   PostgreSQL 127.0.0.1:55432   (disposable cluster, never live)
 *   PostgREST 127.0.0.1:55443    (disposable REST)
 *   App proxy 127.0.0.1:55444    (disposable REST for the app)
 *   Next app  127.0.0.1:3985     (disposable application server)
 *
 * Setup:
 *   1. node /tmp/opencode/setup-postgres.mjs      # disposable cluster
 *   2. node /tmp/opencode/setup-closure-db.mjs    # fixtures + staff + students
 *   3. cd SKF-Karate && npm run build
 *   4. node /tmp/opencode/run-closure-suite.mjs   # full closure acceptance
 *
 * Synthetic credentials are created by the setup script; nothing here reads a
 * real environment file, hosted endpoint, or production record.
 */